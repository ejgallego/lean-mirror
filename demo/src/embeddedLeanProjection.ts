import type { LSPClient } from "@codemirror/lsp-client";
import type { EditorServiceRuntime } from "@leanprover/editor-platform";
import type { LeanWorkspace, LeanWorkspaceFile } from "codemirror-lean4-lsp";
import type * as lsp from "vscode-languageserver-protocol";

import { DiagnosticGenerationGate, type DiagnosticGenerationTicket } from "./diagnosticGeneration.js";
import type { DemoUi } from "./demoUi.js";
import { mapEmbeddedLeanDiagnostics, type EmbeddedLeanDocument } from "./embeddedLean.js";
import type { EmbeddedBlockDiagnostic } from "./embeddedBlocks.js";
import { createEmbeddedLeanLspFeatures, diagnosticSeverity, editorDiagnosticsFromLsp } from "./embeddedLeanLsp.js";

interface EmbeddedLeanProjectionOptions {
  client(): LSPClient | null;
  workspace(): LeanWorkspace | null;
  documentUri(): string | undefined;
  isDisposed(): boolean;
  runtime: EditorServiceRuntime;
  setDiagnostics(diagnostics: ReadonlyMap<string, readonly EmbeddedBlockDiagnostic[]>): void;
  ui: Pick<DemoUi, "setDocumentDiagnostics">;
}

/** Synchronize the hidden Lean document and route only its current diagnostics. */
export function createEmbeddedLeanProjection(options: EmbeddedLeanProjectionOptions) {
  let embeddedLeanDiagnosticTimer: ReturnType<typeof setTimeout> | null = null;
  let lastEmbeddedLeanDocument: EmbeddedLeanDocument | null = null;
  let leasedFile: LeanWorkspaceFile | null = null;
  const embeddedLeanDiagnosticGate = new DiagnosticGenerationGate();
  const features = createEmbeddedLeanLspFeatures({
    client: options.client,
    document: () => lastEmbeddedLeanDocument,
    documentUri: options.documentUri,
  });

  function synchronize(file: LeanWorkspaceFile, document: EmbeddedLeanDocument): void {
    const { uri } = file;
    options.workspace()?.updateFile(uri, {
      changes: { from: 0, insert: document.doc, to: file.doc.length },
    });
    options.client()?.sync();
    options.client()?.notification("textDocument/didSave", {
      text: document.doc,
      textDocument: { uri },
    });
    const ticket = embeddedLeanDiagnosticGate.recordSync(file.version);
    scheduleEmbeddedLeanDiagnosticPull(uri, ticket);
  }

  function update(uri: string, document: EmbeddedLeanDocument): void {
    if (uri !== options.documentUri()) return;
    embeddedLeanDiagnosticGate.beginEdit();
    lastEmbeddedLeanDocument = document;
    if (leasedFile) synchronize(leasedFile, document);
    options.client()?.notification("workspace/didChangeWatchedFiles", {
      changes: [{ type: 2, uri }],
    });
  }

  function setLeasedFile(file: LeanWorkspaceFile | null): void {
    leasedFile = file;
    if (!file) {
      embeddedLeanDiagnosticGate.beginEdit();
      return;
    }
    // A save can arrive while the lease is loading its previous disk snapshot.
    const document = lastEmbeddedLeanDocument;
    if (document && file.doc.toString() !== document.doc) synchronize(file, document);
    else embeddedLeanDiagnosticGate.recordSync(file.version);
  }

  function applyEmbeddedLeanDiagnostics(params: lsp.PublishDiagnosticsParams): void {
    if (params.uri !== options.documentUri() || !lastEmbeddedLeanDocument) {
      return;
    }
    options.ui.setDocumentDiagnostics(
      params.uri,
      editorDiagnosticsFromLsp(params.uri, "lean", params.diagnostics),
    );
    const byBlock = mapEmbeddedLeanDiagnostics(
      lastEmbeddedLeanDocument,
      params.diagnostics.map((diagnostic) => ({
        message: diagnostic.message,
        range: diagnostic.range,
        severity: diagnosticSeverity(diagnostic.severity),
      })),
    );
    options.setDiagnostics(byBlock);
  }

  function scheduleEmbeddedLeanDiagnosticPull(
    uri: string,
    ticket: DiagnosticGenerationTicket,
    attempt = 0,
  ): void {
    if (!options.client() || options.isDisposed() || !embeddedLeanDiagnosticGate.isCurrent(ticket)) {
      return;
    }
    if (embeddedLeanDiagnosticTimer) {
      clearTimeout(embeddedLeanDiagnosticTimer);
    }
    embeddedLeanDiagnosticTimer = setTimeout(() => {
      embeddedLeanDiagnosticTimer = null;
      const activeClient = options.client();
      if (!activeClient || options.isDisposed() || !embeddedLeanDiagnosticGate.isCurrent(ticket)) {
        return;
      }
      void options.runtime
        .trackRequest("textDocument/diagnostic", () => activeClient.request<
          { textDocument: { uri: string } },
          { items?: lsp.Diagnostic[]; kind: "full" | "unchanged" }
        >("textDocument/diagnostic", {
          textDocument: { uri },
        }))
        .then((report) => {
          if (
            options.isDisposed() ||
            !embeddedLeanDiagnosticGate.isCurrent(ticket) ||
            report.kind !== "full"
          ) {
            return;
          }
          applyEmbeddedLeanDiagnostics({
            diagnostics: Array.isArray(report.items) ? report.items : [],
            uri,
          });
          if ((!report.items || report.items.length === 0) && attempt < 11) {
            scheduleEmbeddedLeanDiagnosticPull(uri, ticket, attempt + 1);
          }
        })
        .catch(() => {
          if (
            attempt < 11 &&
            !options.isDisposed() &&
            embeddedLeanDiagnosticGate.isCurrent(ticket)
          ) {
            scheduleEmbeddedLeanDiagnosticPull(uri, ticket, attempt + 1);
          }
        });
    }, attempt === 0 ? 900 : 700);
  }

  return {
    features,
    update,
    clear() {
      lastEmbeddedLeanDocument = null;
      embeddedLeanDiagnosticGate.beginEdit();
      options.setDiagnostics(new Map());
      const uri = options.documentUri();
      if (uri) options.ui.setDocumentDiagnostics(uri, []);
    },
    setLeasedFile,
    publishDiagnostics(params: lsp.PublishDiagnosticsParams): boolean {
      if (params.uri === options.documentUri() && !embeddedLeanDiagnosticGate.acceptsPush(params.version)) {
        return true;
      }
      applyEmbeddedLeanDiagnostics(params);
      return false;
    },
    dispose() {
      if (embeddedLeanDiagnosticTimer) {
        clearTimeout(embeddedLeanDiagnosticTimer);
        embeddedLeanDiagnosticTimer = null;
      }
    },
  };
}
