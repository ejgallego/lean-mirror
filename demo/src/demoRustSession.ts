import { Compartment } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { setDiagnostics } from "@codemirror/lint";
import { LSPClient, LSPPlugin, languageServerExtensions } from "@codemirror/lsp-client";
import { EditorServiceRuntime } from "@leanprover/editor-platform";
import { createWebSocketTransport } from "codemirror-lean4-lsp";
import type * as lsp from "vscode-languageserver-protocol";

import { workDoneProgress } from "../../src/progress.js";
import { ConnectionScope } from "./connectionScope.js";
import type { DemoDocuments } from "./demoDocuments.js";
import type { DemoSession, DemoSessionApi } from "./demoSession.js";
import type { DemoUi } from "./demoUi.js";
import { DiagnosticGenerationGate, type DiagnosticGenerationTicket } from "./diagnosticGeneration.js";
import { diagnosticSeverity, editorDiagnosticsFromLsp } from "./embeddedLeanLsp.js";
import { delay, rustService, workDoneProgressMessage } from "./runtimeSupport.js";
import { sanitizeHtml } from "./sanitizeHtml.js";

interface DemoRustSessionOptions {
  session(): DemoSession;
  isDisposed(): boolean;
  currentUri(): string | null;
  currentView(): EditorView | null;
  savedSource(): string | null;
  documents: DemoDocuments;
  sessionApi: DemoSessionApi;
  ui: DemoUi;
}

type RustConnection = ConnectionScope<{ client: LSPClient; socket: WebSocket }>;

/** Own the standalone Rust driver connection and its editor diagnostics. */
export function createDemoRustSession(options: DemoRustSessionOptions) {
  const rustBinding = new Compartment();
  const rustRuntime = new EditorServiceRuntime(options.ui.platformStore, rustService);
  const rustMainDiagnosticGate = new DiagnosticGenerationGate();
  let rustConnection: RustConnection = new ConnectionScope();
  let rustClient: LSPClient | null = null;
  let rustSocket: WebSocket | null = null;
  let rustReconnectPromise: Promise<void> | null = null;
  let rustMainDiagnosticTimer: ReturnType<typeof setTimeout> | null = null;
  let rustMainPushTicket: DiagnosticGenerationTicket | null = null;
  let rustMainSyncTimer: ReturnType<typeof setTimeout> | null = null;

  const rustProgress = workDoneProgress({
    onUpdate(update) {
      if (options.isDisposed()) return;
      if (update.kind === "end") {
        const active = rustProgress.store.entries().at(-1);
        rustRuntime.recordConnectionStatus({
          phase: "ready",
          message: active ? workDoneProgressMessage(active) : "Ready",
        });
        return;
      }
      if (!update.state) {
        return;
      }
      rustRuntime.recordConnectionStatus({
        phase: "ready",
        message: workDoneProgressMessage(update.state),
      });
    },
  });

  function applyRustMainDiagnostics(params: lsp.PublishDiagnosticsParams): boolean {
    if (params.uri === options.session().rustMainDocumentUri) {
      options.ui.setDocumentDiagnostics(
        params.uri,
        editorDiagnosticsFromLsp(params.uri, "rust-analyzer", params.diagnostics),
      );
    }
    const view = options.currentView();
    if (params.uri !== options.session().rustMainDocumentUri || options.currentUri() !== params.uri || !view) {
      return false;
    }
    const plugin = LSPPlugin.get(view);
    if (!plugin) {
      return false;
    }
    view.dispatch(
      setDiagnostics(
        view.state,
        params.diagnostics.map((diagnostic) => ({
          from: Math.max(
            0,
            Math.min(view.state.doc.length, plugin.fromPosition(diagnostic.range.start)),
          ),
          message: diagnostic.message,
          severity: diagnosticSeverity(diagnostic.severity),
          to: Math.max(
            0,
            Math.min(view.state.doc.length, plugin.fromPosition(diagnostic.range.end)),
          ),
        })),
      ),
    );
    return true;
  }

  function scheduleRustMainDiagnosticPull(
    uri: string,
    ticket: DiagnosticGenerationTicket,
    attempt = 0,
  ): void {
    if (!rustClient || options.isDisposed() || !rustMainDiagnosticGate.isCurrent(ticket)) {
      return;
    }
    if (rustMainDiagnosticTimer) {
      clearTimeout(rustMainDiagnosticTimer);
    }
    rustMainDiagnosticTimer = setTimeout(() => {
      rustMainDiagnosticTimer = null;
      if (!rustClient || options.isDisposed() || !rustMainDiagnosticGate.isCurrent(ticket)) {
        return;
      }
      const activeRustClient = rustClient;
      void rustRuntime
        .trackRequest("textDocument/diagnostic", () => activeRustClient.request<
          { textDocument: { uri: string } },
          { items?: lsp.Diagnostic[]; kind: "full" | "unchanged" }
        >("textDocument/diagnostic", {
          textDocument: { uri },
        }))
        .then((report) => {
          if (
            options.isDisposed() ||
            !rustMainDiagnosticGate.isCurrent(ticket) ||
            (rustMainPushTicket !== null && rustMainDiagnosticGate.isCurrent(rustMainPushTicket)) ||
            report.kind !== "full"
          ) {
            return;
          }
          applyRustMainDiagnostics({
            diagnostics: Array.isArray(report.items) ? report.items : [],
            uri,
          });
          if ((!report.items || report.items.length === 0) && attempt < 4) {
            scheduleRustMainDiagnosticPull(uri, ticket, attempt + 1);
          }
        })
        .catch(() => {
          if (attempt < 4 && !options.isDisposed() && rustMainDiagnosticGate.isCurrent(ticket)) {
            scheduleRustMainDiagnosticPull(uri, ticket, attempt + 1);
          }
        });
    }, attempt === 0 ? 650 : 700);
  }

  function scheduleRustMainSync(): void {
    if (!rustClient || options.isDisposed()) {
      return;
    }
    if (rustMainSyncTimer) {
      clearTimeout(rustMainSyncTimer);
    }
    rustMainSyncTimer = setTimeout(() => {
      rustMainSyncTimer = null;
      rustClient?.sync();
      const uri = options.session().rustMainDocumentUri;
      if (uri) {
        const version = rustClient?.workspace.getFile(uri)?.version;
        const ticket = rustMainDiagnosticGate.recordSync(version);
        scheduleRustMainDiagnosticPull(uri, ticket);
      }
    }, 150);
  }

  function clearRustMainDiagnostics(): void {
    const view = options.currentView();
    if (options.currentUri() !== options.session().rustMainDocumentUri || !view) {
      return;
    }
    view.dispatch(setDiagnostics(view.state, []));
  }

  function rebindRust(client: LSPClient | null): void {
    const uri = options.session().rustMainDocumentUri;
    if (!uri) return;
    const effect = rustBinding.reconfigure(client ? client.plugin(uri, "rust") : []);
    const view = options.currentView();
    if (options.currentUri() === uri && view) {
      view.dispatch({ selection: view.state.selection });
      view.dispatch({ effects: effect });
    }
    else {
      const state = options.documents.state(uri);
      if (state) options.documents.remember(uri, state.update({ effects: effect }).state);
    }
  }

  async function connectRustGeneration(scope: RustConnection) {
    const { rustMainWebsocketUrl: websocketUrl } = options.session();
    if (!websocketUrl) return;
    return scope.open(async () => {
      rustRuntime.connecting();
      const nextSocket = await options.sessionApi.connectWebSocket(websocketUrl, scope.signal);
      scope.own(() => nextSocket.close());
      nextSocket.addEventListener("close", () => scope.dispose(), { once: true });
      nextSocket.addEventListener("error", () => scope.dispose(), { once: true });
      if (options.isDisposed() || scope.disposed) throw new Error("Rust generation retired");
      rustRuntime.initializing();
      const nextClient = new LSPClient({
        extensions: [
          rustProgress, ...languageServerExtensions(),
          { clientCapabilities: { experimental: { serverStatusNotification: true } } },
        ],
        notificationHandlers: {
          "experimental/serverStatus": (_client, params: { quiescent?: boolean }) => {
            // Workspace loading can discard Cargo results from an early save.
            // Recheck the saved buffer once loading finishes. Cargo checks do not
            // change this workspace-loading state, so this cannot form a loop.
            if (rustClient === _client && params.quiescent === true) notifySaved();
            return true;
          },
          "textDocument/publishDiagnostics": (_client, params: lsp.PublishDiagnosticsParams) => {
            if (scope !== rustConnection || scope.disposed || rustClient !== _client) return true;
            if (
              params.uri === options.session().rustMainDocumentUri &&
              !rustMainDiagnosticGate.acceptsPush(params.version)
            ) {
              return true;
            }
            // rust-analyzer's pulls omit Cargo diagnostics. Once a push is
            // accepted for this version, an empty native pull must not erase it.
            if (params.uri === options.session().rustMainDocumentUri) {
              rustMainPushTicket = rustMainDiagnosticGate.ticket();
            }
            return applyRustMainDiagnostics(params);
          },
        },
        rootUri: options.session().rustRootUri ?? options.session().rootUri,
        sanitizeHTML: sanitizeHtml,
        timeout: 20_000,
      });
      scope.own(() => nextClient.disconnect());
      nextClient.connect(rustProgress.wrapTransport(createWebSocketTransport(nextSocket)));
      await nextClient.initializing;
      if (options.isDisposed() || scope !== rustConnection || scope.disposed) throw new Error("Rust generation retired");
      rustClient = nextClient;
      rustSocket = nextSocket;
      rebindRust(nextClient);
      const interrupted = () => {
        if (!options.isDisposed() && rustSocket === nextSocket) void reconnectRust();
      };
      nextSocket.addEventListener("close", interrupted, { once: true });
      nextSocket.addEventListener("error", interrupted, { once: true });
      rustRuntime.ready();
      notifySaved();
      options.ui.logEvent("rust-analyzer initialized.");
      return { client: nextClient, socket: nextSocket };
    });
  }

  async function connect(): Promise<void> {
    if (rustReconnectPromise) return rustReconnectPromise;
    if (rustConnection.disposed && !options.isDisposed()) rustConnection = new ConnectionScope();
    await connectRustGeneration(rustConnection);
  }

  function reconnectRust(): Promise<void> {
    if (rustReconnectPromise) return rustReconnectPromise;
    rustRuntime.recordConnectionStatus({ phase: "stale", message: "Reconnecting" });
    rustMainDiagnosticGate.beginEdit();
    rebindRust(null);
    rustConnection.dispose();
    rustConnection = new ConnectionScope();
    rustSocket = null;
    rustClient = null;
    rustProgress.clear();
    rustReconnectPromise = (async () => {
      for (let attempt = 0; attempt < 3 && !options.isDisposed(); attempt++) {
        const scope = rustConnection;
        try {
          const connection = await connectRustGeneration(scope);
          if (options.isDisposed() || scope !== rustConnection) return;
          const uri = options.session().rustMainDocumentUri;
          if (uri) {
            rustMainDiagnosticGate.recordSync(connection?.client.workspace.getFile(uri)?.version);
          }
          options.ui.logEvent("Rust server reconnected; editor state preserved.");
          return;
        } catch (error) {
          if (options.isDisposed() || scope !== rustConnection) return;
          scope.dispose();
          rustConnection = new ConnectionScope();
          if (attempt === 2) {
            rustRuntime.recordConnectionStatus({ phase: "failed", message: String(error) });
            options.ui.logEvent(`Rust reconnect failed: ${String(error)}`);
          } else await delay(250 * (attempt + 1));
        }
      }
    })().finally(() => { rustReconnectPromise = null; });
    return rustReconnectPromise;
  }

  function notifySaved(): void {
    const uri = options.session().rustMainDocumentUri;
    const source = options.savedSource();
    if (!uri || source === null || rustClient?.workspace.getFile(uri)?.doc.toString() !== source) return;
    rustClient.sync();
    rustClient.notification("textDocument/didSave", { textDocument: { uri }, text: source });
  }

  return {
    runtime: rustRuntime,
    get client() { return rustClient; },
    connect,
    notifySaved,
    binding(uri: string) {
      return rustBinding.of(rustClient && uri === options.session().rustMainDocumentUri
        ? rustClient.plugin(uri, "rust") : []);
    },
    recordMount(uri: string) {
      if (rustClient && uri === options.session().rustMainDocumentUri) {
        rustMainDiagnosticGate.recordSync(rustClient.workspace.getFile(uri)?.version);
      }
    },
    beginEdit() {
      rustMainDiagnosticGate.beginEdit();
    },
    syncAfterEdit() {
      clearRustMainDiagnostics();
      scheduleRustMainSync();
    },
    dispose() {
      if (rustMainSyncTimer) {
        clearTimeout(rustMainSyncTimer);
        rustMainSyncTimer = null;
      }
      if (rustMainDiagnosticTimer) {
        clearTimeout(rustMainDiagnosticTimer);
        rustMainDiagnosticTimer = null;
      }
      rustConnection.dispose();
      rustProgress.clear();
      rustRuntime.stopped();
      rustSocket = null;
      rustClient = null;
    },
  };
}
