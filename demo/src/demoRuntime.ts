import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { redo, undo } from "@codemirror/commands";
import { rust } from "@codemirror/lang-rust";
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { lean4, leanFallbackHighlightStyle, leanUtilities } from "codemirror-lean4-lsp";

import { createDemoBridge } from "./demoBridge.js";
import { DemoDocuments } from "./demoDocuments.js";
import { createDemoLeanSession } from "./demoLeanSession.js";
import { createDemoRustSession } from "./demoRustSession.js";
import type { DemoExample, DemoPreparationStatus, DemoSession, DemoSessionApi } from "./demoSession.js";
import type { DemoUi } from "./demoUi.js";
import type { AnyEmbeddedBlockEditorAdapter } from "./embeddedBlocks.js";
import { createEmbeddedEditorShell } from "./embeddedEditorShell.js";
import { createEmbeddedLeanProjection } from "./embeddedLeanProjection.js";
import { createRustMainWorkflow } from "./rustMainWorkflow.js";
import { rustPositionAt } from "./rustSourceHover.js";
import { delay } from "./runtimeSupport.js";

const preparationPollDelayMs = 500;

export interface DemoRuntimeOptions {
  editorTheme: Extension;
  embeddedAdapters: readonly AnyEmbeddedBlockEditorAdapter[];
  requestRestart(reason: string, shouldRestart?: () => boolean): void;
  signal: AbortSignal;
  sessionApi: DemoSessionApi;
  switchExample(example: DemoExample): Promise<void>;
  ui: DemoUi;
}

export interface DemoRuntime {
  dispose(): void;
}

export async function bootDemoRuntime(options: DemoRuntimeOptions): Promise<DemoRuntime> {
  let currentView: EditorView | null = null;
  let currentLanguageId: string | null = null;
  let currentUri: string | null = null;
  let activationRevision = 0;
  let disposed = false;
  let session: DemoSession;
  const documents = new DemoDocuments(() => currentView && currentUri
    ? { uri: currentUri, state: currentView.state } : null);
  const editor = {
    currentView: () => currentView,
    currentLanguageId: () => currentLanguageId,
    currentUri: () => currentUri,
  };
  const host = {
    session: () => session,
    isDisposed: () => disposed,
    sessionApi: options.sessionApi,
    ui: options.ui,
  };
  const lean = createDemoLeanSession({
    ...host,
    ...editor,
    documents,
    signal: options.signal,
    mountDocument,
    requestRestart: reason => options.requestRestart(reason),
    publishDiagnostics: params => projection.publishDiagnostics(params),
    recordProjectionSync: version => projection.recordSync(version),
    filterHover(params) {
      if (!currentView || params.textDocument.uri !== currentUri) return false;
      const { line, character } = params.position;
      const state = currentView.state;
      if (line < 0 || line >= state.doc.lines) return false;
      const sourceLine = state.doc.line(line + 1);
      if (character < 0 || character > sourceLine.length) return false;
      const pos = sourceLine.from + character;
      const block = embeddedEditors.sourceBlockAt(state, pos);
      return !!block?.key.startsWith("rust:") && rustPositionAt(block, pos) !== null;
    },
  });
  const projection = createEmbeddedLeanProjection({
    isDisposed: host.isDisposed,
    runtime: lean.runtime,
    client: () => lean.client,
    workspace: () => lean.workspace,
    documentUri: () => session.embeddedLeanDocumentUri,
    setDiagnostics: diagnostics => embeddedEditors.setDiagnostics("lean", diagnostics),
    ui: options.ui,
  });
  const rustSession = createDemoRustSession({
    ...host,
    ...editor,
    documents,
    savedSource: () => workflow.savedSource(),
  });
  const workflow = createRustMainWorkflow({
    ...host,
    currentUri: editor.currentUri,
    currentLanguageId: editor.currentLanguageId,
    currentState: () => currentView?.state ?? null,
    documents,
    projection,
    runtime: rustSession.runtime,
    notifySaved: rustSession.notifySaved,
    requestRestart: (reason, shouldRestart) => options.requestRestart(reason, shouldRestart),
  });
  const embeddedEditors = createEmbeddedEditorShell({
    ...editor,
    extraExtensions(adapter, block) {
      return adapter.kind === "lean" ? [projection.features.hoverTooltips(block.key)] : [];
    },
    setActiveEmbeddedEditor(activeEditor) {
      if (!lean.infoview) return;
      if (activeEditor) lean.infoview.setCursorLocation(projection.features.location(activeEditor));
      else lean.infoview.updateCursorLocation();
    },
    log(message) {
      options.ui.logEvent(message);
    },
  });
  const embeddedBlockExtensions = embeddedEditors.extensionsFor(options.embeddedAdapters);
  const demoBridge = createDemoBridge({
    currentUri: editor.currentUri,
    currentView: editor.currentView,
    redo() {
      return currentView ? redo(currentView) : false;
    },
    restartLean() {
      return lean.reconnect("Demo bridge requested a Lean restart.");
    },
    undo() {
      return currentView ? undo(currentView) : false;
    },
  });

  function languageIdForUri(session: DemoSession, uri: string): string {
    return session.documentLanguageIds?.[uri] ?? (uri.endsWith(".rs") ? "rust" : "lean4");
  }

  async function mountDocument(uri: string, doc: string): Promise<EditorView> {
    if (disposed) {
      throw new Error("Demo runtime is disposed.");
    }
    const languageId = languageIdForUri(session, uri);
    lean.client?.sync();
    rustSession.client?.sync();
    const retainedState = documents.state(uri);
    documents.retainActive();
    currentView?.destroy();
    currentView = null;
    embeddedEditors.close();
    options.ui.editorHost.replaceChildren();
    currentUri = uri;
    currentLanguageId = languageId;

    const languageExtensions: Extension[] =
      languageId === "rust"
        ? [
            rust(),
            syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
            ...leanUtilities({
              lineWrapping: true,
            }),
            rustSession.binding(uri),
            EditorView.updateListener.of((update) => {
              if (update.docChanged) {
                rustSession.beginEdit();
                workflow.sourceEdited();
                options.ui.setDocumentSyncState(uri, "dirty");
                rustSession.syncAfterEdit();
                workflow.schedulePersist(uri);
              }
            }),
          ]
        : lean4({
            highlightStyle: leanFallbackHighlightStyle,
            session: lean.owner,
            uri,
            utilities: {
              lineWrapping: true,
            },
          });
    const infoviewExtensions: Extension[] = [lean.infoview?.editorExtension()].filter(
      (ext): ext is Extension => !!ext,
    );

    const view = new EditorView({
      parent: options.ui.editorHost,
      state: retainedState ?? EditorState.create({
        doc,
        extensions: [
          EditorView.updateListener.of(update => documents.remember(uri, update.state, update.docChanged)),
          ...languageExtensions,
          ...infoviewExtensions,
          options.editorTheme,
          ...embeddedBlockExtensions,
        ],
      }),
    });
    currentView = view;
    documents.remember(uri, view.state);
    if (languageId === "rust") rustSession.recordMount(uri);
    options.ui.setCurrentDocument(uri, languageId);
    options.ui.setActiveDocument(uri);
    if (languageId === "rust") {
      const mountedSource = view.state.doc.toString();
      workflow.syncExtraction(mountedSource, { logTransition: false });
      workflow.schedulePersist(uri);
    } else {
      workflow.updateControls();
    }
    return view;
  }

  let lastPreparationMessage = "";

  function logPreparationStatus(status: DemoPreparationStatus): void {
    if (status.message === lastPreparationMessage) {
      return;
    }
    lastPreparationMessage = status.message;
    options.ui.logEvent(status.message);
  }

  async function fetchSessionWithPreparationProgress(): Promise<DemoSession> {
    const sessionResult = options.sessionApi.fetchSession(options.signal).then(
      (session) => ({ kind: "session" as const, session }),
      (error: unknown) => ({ kind: "error" as const, error }),
    );
    while (!disposed) {
      const result = await Promise.race([
        sessionResult,
        delay(preparationPollDelayMs).then(() => ({ kind: "tick" as const })),
      ]);
      if (result.kind === "session") {
        return result.session;
      }
      if (result.kind === "error") {
        throw result.error;
      }
      try {
        const status = await options.sessionApi.fetchPreparationStatus(options.signal);
        options.signal.throwIfAborted();
        logPreparationStatus(status);
        if (status.phase === "failed") {
          options.ui.setStatus("Preparation failed");
          throw new Error(status.message);
        }
        if (status.phase === "preparing") {
          options.ui.setStatus("Preparing");
        }
      } catch (error) {
        if (error instanceof Error && error.message === lastPreparationMessage) {
          throw error;
        }
      }
    }
    throw new Error("Demo runtime is disposed.");
  }

  const handleBeforeUnload = () => runtime.dispose();
  const runtime: DemoRuntime = {
    dispose() {
      if (disposed) return;
      disposed = true;
      options.signal.removeEventListener("abort", handleBeforeUnload);
      workflow.dispose();
      projection.dispose();
      window.removeEventListener("beforeunload", handleBeforeUnload);
      lean.detach();
      embeddedEditors.close();
      currentView?.destroy();
      currentView = null;
      documents.clear();
      demoBridge.clear();
      lean.dispose();
      rustSession.dispose();
    },
  };

  const openDocument = async (uri: string): Promise<void> => {
    const activation = ++activationRevision;
    if (uri === currentUri && currentView) return;
    if (languageIdForUri(session, uri) === "rust" && !rustSession.client && session.rustMainWebsocketUrl) await rustSession.connect();
    const retained = documents.snapshot(uri)?.text;
    const file = languageIdForUri(session, uri) === "rust"
      ? rustSession.client?.workspace.getFile(uri) : await lean.workspace?.requestFile(uri);
    const doc = retained ?? file?.doc.toString() ?? (await options.sessionApi.fetchDocument(uri));
    if (disposed || activation !== activationRevision) return;
    await mountDocument(uri, doc);
    options.ui.logEvent(`Opened ${uri.split("/").at(-1) ?? uri}`);
  };

  async function start(): Promise<DemoRuntime> {
    options.signal.throwIfAborted();
    options.signal.addEventListener("abort", handleBeforeUnload, { once: true });
    window.addEventListener("beforeunload", handleBeforeUnload);

    options.ui.setStatus("Loading session");
    session = await fetchSessionWithPreparationProgress();
    options.signal.throwIfAborted();
    workflow.initialize();
    const preferredLeanFile = new URLSearchParams(location.search).get("example") === "basic"
      ? "Main.lean" : "AeneasDemo.lean";
    const leanDocumentUri = session.documents.find(uri => uri.endsWith(`/${preferredLeanFile}`)) ??
      session.documents.find(uri => uri.endsWith("/Main.lean"));
    const initialUri = new URLSearchParams(location.search).get("mode") !== "rust" && leanDocumentUri
      ? leanDocumentUri : session.documentUri;
    const initialDoc = initialUri === session.documentUri
      ? session.initialDoc : await options.sessionApi.fetchDocument(initialUri, options.signal);
    options.signal.throwIfAborted();
    if (session.preparationStatus) {
      logPreparationStatus(session.preparationStatus);
    }
    workflow.bind();
    options.ui.setDemoContext({
      activeExampleLabel:
        session.availableExamples?.find((example) => example.id === session.activeExampleId)?.label ??
        session.activeExampleId ??
        "Default workspace",
      project: session.demoProject,
      summary: session.demoSummary,
      title: session.demoTitle,
    });
    options.ui.renderExampleButtons(
      session.availableExamples ?? [],
      session.activeExampleId,
      options.switchExample,
    );
    options.ui.setRegenerationAvailable(session.canRegenerate === true);
    options.ui.setRootUri(session.rootUri);
    options.ui.setCurrentDocument(initialUri);
    options.ui.setExtractionState("Checking", "pending");

    await lean.connect();
    options.signal.throwIfAborted();

    demoBridge.install(openDocument);
    options.ui.renderDocumentButtons(session.documents, openDocument);
    if (languageIdForUri(session, initialUri) === "rust") await rustSession.connect();
    await mountDocument(initialUri, initialDoc);
    if (languageIdForUri(session, initialUri) !== "rust") {
      workflow.syncExtraction(session.initialDoc, { logTransition: false });
    }
    lean.infoview?.updateCursorLocation();

    options.ui.setStatus("Ready");
    options.ui.logEvent("Lean server initialized.");
    options.signal.throwIfAborted();
    return runtime;
  }

  try {
    return await start();
  } catch (error) {
    runtime.dispose();
    throw error;
  }
}
