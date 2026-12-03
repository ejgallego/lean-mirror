import type { EditorState } from "@codemirror/state";
import type { EditorServiceRuntime } from "@leanprover/editor-platform";

import type { DemoDocuments, AuthoredSnapshot } from "./demoDocuments.js";
import type { DemoSession, DemoSessionApi, RustMainUpdateResult } from "./demoSession.js";
import type { DemoUi, RegenerationMode } from "./demoUi.js";
import { buildEmbeddedLeanDocument, embeddedLeanHostFingerprint } from "./embeddedLean.js";
import type { createEmbeddedLeanProjection } from "./embeddedLeanProjection.js";
import { loadRegenerationMode, saveRegenerationMode } from "./runtimeSupport.js";
import { SourcePersistence } from "./sourcePersistence.js";

const autoRegenerationDelayMs = 1400;

interface RustMainWorkflowOptions {
  session(): DemoSession;
  isDisposed(): boolean;
  currentUri(): string | null;
  currentLanguageId(): string | null;
  currentState(): EditorState | null;
  notifySaved(): void;
  requestRestart(reason: string, shouldRestart?: () => boolean): void;
  documents: DemoDocuments;
  sessionApi: DemoSessionApi;
  runtime: EditorServiceRuntime;
  projection: Pick<ReturnType<typeof createEmbeddedLeanProjection>, "update" | "clear">;
  ui: Pick<DemoUi, "logEvent" | "setStatus" | "setExtractionState" | "setRegenerateState" |
    "setRegenerateAction" | "setRegenerationMode" | "setRegenerationModeAction" | "setDocumentSyncState">;
}

/** Coordinate source receipts, extraction freshness, and Anneal regeneration. */
export function createRustMainWorkflow(options: RustMainWorkflowOptions) {
  let persistence: SourcePersistence<RustMainUpdateResult> | null = null;
  let rustMainAutoRegenerateTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSavedSource: string | null = null;
  let generatedLeanWorkspace: { uri: string | undefined; rustFingerprint: string } | null = null;
  let rustMainExtractionFresh: boolean | null = null;
  let rustMainRegenerationInFlight = false;
  let regenerationMode = loadRegenerationMode();
  let suppressedAutoRegenerationSource: string | null = null;

  function recordGeneratedWorkspace(generated: DemoSession, source: string): void {
    generatedLeanWorkspace = {
      uri: generated.embeddedLeanDocumentUri,
      rustFingerprint: generated.rustMainGeneratedFingerprint ?? embeddedLeanHostFingerprint(source),
    };
    if (generatedLeanWorkspace.uri !== options.session().embeddedLeanDocumentUri) {
      // The old Lean session cannot check the projection now written by the backend.
      options.projection.clear();
    }
  }

  function canRegenerateCurrentRust(): boolean {
    return Boolean(
      options.session().canRegenerate &&
        options.session().rustMainDocumentUri &&
        options.currentUri() === options.session().rustMainDocumentUri &&
        rustMainExtractionFresh === false &&
        !rustMainRegenerationInFlight,
    );
  }

  function clearAutoRegenerationTimer(): void {
    if (!rustMainAutoRegenerateTimer) {
      return;
    }
    clearTimeout(rustMainAutoRegenerateTimer);
    rustMainAutoRegenerateTimer = null;
    setRegenerateControlState();
  }

  function setRegenerateControlState(): void {
    const staticMockup = options.currentLanguageId() === "lean4" && !options.session().canRegenerate;
    if (staticMockup) options.ui.setExtractionState("Static mock-up", "pending");
    else if (rustMainExtractionFresh !== null && !rustMainRegenerationInFlight) {
      options.ui.setExtractionState(rustMainExtractionFresh ? "Fresh" : "Stale", rustMainExtractionFresh ? "fresh" : "stale");
    }
    const canRegenerate = canRegenerateCurrentRust();
    const autoQueued = Boolean(rustMainAutoRegenerateTimer);
    const enabled = regenerationMode === "manual" && canRegenerate;
    const label = rustMainRegenerationInFlight
      ? "Regenerating"
      : autoQueued
        ? "Queued"
        : "Regenerate";
    options.ui.setRegenerateState({
      busy: rustMainRegenerationInFlight,
      enabled,
      label,
      title: staticMockup ? "Rust and Lean are paired by hand in this static mock-up." : options.session().canRegenerate
        ? "Regenerate the Anneal workspace from the current Rust source."
        : "Regeneration is only available for manifest-backed Anneal demos.",
    });
  }

  function scheduleAutoRegeneration(source: string): void {
    if (
      regenerationMode !== "auto" ||
      !canRegenerateCurrentRust() ||
      source === suppressedAutoRegenerationSource
    ) {
      setRegenerateControlState();
      return;
    }
    const alreadyQueued = Boolean(rustMainAutoRegenerateTimer);
    if (rustMainAutoRegenerateTimer) {
      clearTimeout(rustMainAutoRegenerateTimer);
    }
    rustMainAutoRegenerateTimer = setTimeout(() => {
      rustMainAutoRegenerateTimer = null;
      setRegenerateControlState();
      if (!options.isDisposed() && options.currentState()?.doc.toString() === source) {
        void regenerateRustMainWorkspace("auto");
      }
    }, autoRegenerationDelayMs);
    if (!alreadyQueued) {
      options.ui.logEvent("Auto regeneration queued after Rust edits settle.");
    }
    setRegenerateControlState();
  }

  function setRegenerationMode(mode: RegenerationMode, logTransition = false): void {
    regenerationMode = options.session().canRegenerate ? mode : "manual";
    suppressedAutoRegenerationSource = null;
    saveRegenerationMode(regenerationMode);
    options.ui.setRegenerationMode(regenerationMode, Boolean(options.session().canRegenerate));
    if (regenerationMode === "auto") {
      const source = options.currentState()?.doc.toString();
      if (source) {
        scheduleAutoRegeneration(source);
      }
    } else {
      clearAutoRegenerationTimer();
    }
    setRegenerateControlState();
    if (logTransition) {
      options.ui.logEvent(`Regeneration mode set to ${regenerationMode}.`);
    }
  }

  function syncRustMainExtractionState(
    source: string,
    config: { logTransition?: boolean } = {},
  ): boolean {
    if (rustMainRegenerationInFlight) {
      setRegenerateControlState();
      return false;
    }
    if (!options.session().rustMainDocumentUri) {
      options.ui.setExtractionState("N/A", "pending");
      rustMainExtractionFresh = null;
      setRegenerateControlState();
      return true;
    }
    if (!generatedLeanWorkspace) {
      options.ui.setExtractionState("Checking", "pending");
      rustMainExtractionFresh = null;
      setRegenerateControlState();
      return true;
    }
    const workspaceMatches = generatedLeanWorkspace.uri === options.session().embeddedLeanDocumentUri;
    const fresh = workspaceMatches && embeddedLeanHostFingerprint(source) === generatedLeanWorkspace.rustFingerprint;
    const previousFresh = rustMainExtractionFresh;
    rustMainExtractionFresh = fresh;
    options.ui.setExtractionState(fresh ? "Fresh" : "Stale", fresh ? "fresh" : "stale");
    if (fresh) {
      clearAutoRegenerationTimer();
    } else {
      scheduleAutoRegeneration(source);
    }
    setRegenerateControlState();
    if (config.logTransition !== false && fresh !== previousFresh) {
      options.ui.logEvent(
        fresh
          ? "Rust host matches the generated Lean workspace again."
          : workspaceMatches
            ? "Rust changed outside embedded Lean blocks; generated Lean is stale until regeneration."
            : "Lean is still connected to an earlier workspace. Regenerate to reconnect.",
      );
    }
    return fresh;
  }

  function buildProjection(uri: string, source: string) {
    const session = options.session();
    return buildEmbeddedLeanDocument(source, {
      defaultImports: session.embeddedLeanDefaultImports ?? [],
      preamble: session.embeddedLeanPreamble ?? [],
      postamble: session.embeddedLeanPostamble ?? [],
      sourceName: uri.split("/").at(-1) ?? "Main.rs",
    });
  }

  function scheduleRustMainPersist(uri: string): void {
    if (uri !== options.session().rustMainDocumentUri || !persistence) return;
    const snapshot = options.documents.snapshot(uri);
    if (!snapshot) return;
    const extractionFresh = syncRustMainExtractionState(snapshot.text);
    let committed = false;
    void persistence.schedule(snapshot).then(saved => {
      if (!saved || options.isDisposed() || !options.documents.isCurrent(saved.snapshot) || saved.receipt.stale) return;
      committed = true;
      const result = saved.receipt;
      lastSavedSource = saved.snapshot.text;
      options.notifySaved();
      options.ui.setDocumentSyncState(uri, "clean");
      if (result.projectionError) {
        options.ui.setExtractionState("Projection failed", "stale");
        options.ui.logEvent(`Rust source saved; Lean projection failed: ${result.projectionError}`);
        return;
      }
      options.projection.update(result.leanDocumentUri, buildProjection(uri, saved.snapshot.text));
      options.ui.logEvent(extractionFresh
        ? "Rust driver saved; Lean snippets refreshed."
        : "Lean snippets refreshed against stale generated Rust context.");
    }).catch(error => {
      if (options.isDisposed() || !options.documents.isCurrent(snapshot)) return;
      const message = error instanceof Error ? error.message : String(error);
      options.ui.logEvent(committed ? `Rust source saved; view refresh failed: ${message}` : `Rust driver update failed: ${message}`);
      options.ui.setDocumentSyncState(uri, committed ? "clean" : "failed", message);
    });
  }

  async function regenerateRustMainWorkspace(trigger: RegenerationMode = "manual"): Promise<void> {
    const uri = options.session().rustMainDocumentUri;
    if (!options.session().canRegenerate || !uri || options.currentUri() !== uri || !options.currentState() || rustMainRegenerationInFlight) {
      return;
    }
    clearAutoRegenerationTimer();
    persistence?.cancelScheduled();
    rustMainRegenerationInFlight = true;
    options.ui.setExtractionState("Regenerating", "pending");
    options.ui.setDocumentSyncState(uri, "dirty");
    options.ui.setStatus("Regenerating");
    options.ui.logEvent(
      trigger === "auto"
        ? "Auto-regenerating Anneal workspace from current Rust source."
        : "Regenerating Anneal workspace from current Rust source.",
    );
    setRegenerateControlState();

    let restartRequested = false;
    const attempt: { committed: AuthoredSnapshot | null; source: string | null } = { committed: null, source: null };
    let generationFailed = false;
    const job = persistence!.withSavedSnapshot(async saved => {
      if (options.isDisposed()) {
        return;
      }
      const { snapshot, receipt } = saved;
      const source = snapshot.text;
      attempt.committed = snapshot;
      const revision = receipt.revision;
      const embeddedLeanDocument = buildProjection(uri, source);
      lastSavedSource = source;
      options.ui.setDocumentSyncState(uri, options.documents.isCurrent(snapshot) ? "clean" : "dirty");
      if (!receipt.projectionError && options.documents.isCurrent(snapshot)) {
        options.projection.update(receipt.leanDocumentUri, embeddedLeanDocument);
      }
      if (options.currentUri() !== uri) {
        options.ui.setStatus("Ready");
        return;
      }
      const request = options.runtime.beginRequest("rust-main/regenerate");
      const generated = await options.sessionApi
        .regenerateRustMainDocument({
          diskRevision: receipt.diskRevision,
          code: source,
          revision,
          uri,
        })
        .then(
          (value) => {
            request.succeeded();
            return value;
          },
          (error) => {
            request.failed(error);
            throw error;
          },
        );
      if (options.isDisposed()) return;
      recordGeneratedWorkspace(generated, source);
      if (!options.documents.isCurrent(snapshot)) {
        options.ui.setStatus("Ready");
        options.ui.logEvent("Generated output belongs to an earlier Rust revision; newer edits are retained.");
        return;
      }
      lastSavedSource = source;
      options.ui.setDocumentSyncState(uri, "clean");
      options.ui.logEvent("Anneal workspace regenerated. Restarting Lean services.");
      options.ui.setExtractionState("Restarting", "pending");
      options.ui.setStatus("Reconnecting");
      restartRequested = true;
      options.requestRestart("Anneal workspace regenerated.", () => {
        if (options.isDisposed()) return false;
        if (options.documents.isCurrent(snapshot)) return true;
        options.ui.setStatus("Ready");
        syncRustMainExtractionState(currentDocumentText(uri) ?? source, { logTransition: false });
        return false;
      });
    }, selected => { attempt.source = selected.text; });
    try {
      await job;
    } catch (error) {
      if (options.isDisposed()) {
        return;
      }
      const message = error instanceof Error ? error.message : "Anneal workspace regeneration failed.";
      if (trigger === "auto") {
        suppressedAutoRegenerationSource = attempt.source;
      }
      options.ui.logEvent(`Anneal workspace regeneration failed: ${message}`);
      generationFailed = true;
      options.ui.setDocumentSyncState(uri, attempt.committed
        ? (options.documents.isCurrent(attempt.committed) ? "clean" : "dirty")
        : "failed", message);
      options.ui.setStatus("Ready");
    } finally {
      rustMainRegenerationInFlight = false;
      if (!options.isDisposed() && !restartRequested) {
        const source = currentDocumentText(uri) ?? "";
        syncRustMainExtractionState(source, { logTransition: false });
        setRegenerateControlState();
        if (generationFailed) options.ui.setExtractionState("Generation failed", "stale");
      } else if (!options.isDisposed()) {
        options.ui.setRegenerateState({
          enabled: false,
          title: "Regenerate the Anneal workspace from the current Rust source.",
        });
      }
    }
  }

  function currentDocumentText(uri: string): string | undefined {
    return options.documents.snapshot(uri)?.text;
  }

  function initialize(): void {
    persistence = new SourcePersistence({
      initialDiskRevision: options.session().rustMainDiskRevision ?? "",
      currentSnapshot: () => {
        const uri = options.session().rustMainDocumentUri;
        return uri ? options.documents.snapshot(uri) : null;
      },
      isCurrent: snapshot => options.documents.isCurrent(snapshot),
      save: (snapshot, diskRevision, revision) => options.runtime.trackRequest("rust-main/update", () =>
        options.sessionApi.updateRustMainDocument({ uri: snapshot.uri, code: snapshot.text, diskRevision, revision })),
    });
  }

  function bind(): void {
    const session = options.session();
    if (!session.canRegenerate) {
      regenerationMode = "manual";
    }
    options.ui.setRegenerateAction(() => {
      void regenerateRustMainWorkspace();
    });
    options.ui.setRegenerationModeAction((mode) => {
      setRegenerationMode(mode, true);
    });
    options.ui.setRegenerationMode(regenerationMode, Boolean(session.canRegenerate));
    options.ui.setRegenerateState({
      enabled: false,
      title: session.canRegenerate
        ? "Regenerate the Anneal workspace from the current Rust source."
        : "Regeneration is only available for manifest-backed Anneal demos.",
    });
    if (session.rustMainDocumentUri) recordGeneratedWorkspace(session, session.initialDoc);
  }

  return {
    initialize,
    bind,
    savedSource: () => lastSavedSource,
    syncExtraction: syncRustMainExtractionState,
    updateControls: setRegenerateControlState,
    schedulePersist: scheduleRustMainPersist,
    sourceEdited() {
      suppressedAutoRegenerationSource = null;
    },
    dispose() {
      persistence?.dispose();
      if (rustMainAutoRegenerateTimer) {
        clearTimeout(rustMainAutoRegenerateTimer);
        rustMainAutoRegenerateTimer = null;
      }
      options.ui.setRegenerateAction(null);
      options.ui.setRegenerateState({ enabled: false });
      options.ui.setRegenerationModeAction(null);
      options.ui.setRegenerationMode("manual", false);
    },
  };
}
