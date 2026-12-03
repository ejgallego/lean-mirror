import type { LSPClient } from "@codemirror/lsp-client";
import type { EditorView } from "@codemirror/view";
import { EditorServiceRuntime } from "@leanprover/editor-platform";
import {
  createLeanEditorSession, createLeanWorkspace, createWebSocketTransport, leanFileProgress,
  type LeanEditorSession, type LeanServerDocumentLease, type LeanWorkspace, type LeanWorkspaceFile,
} from "codemirror-lean4-lsp";
import {
  createLeanInfoviewHost, leanInfoviewClientNotifications, type LeanInfoviewHost,
} from "codemirror-lean4-lsp/infoview";
import type * as lsp from "vscode-languageserver-protocol";

import type { DemoDocuments } from "./demoDocuments.js";
import type { DemoSession, DemoSessionApi } from "./demoSession.js";
import type { DemoUi } from "./demoUi.js";
import { filterLeanHovers } from "./rustSourceHover.js";
import { leanService, observeInitializeResult } from "./runtimeSupport.js";
import { sanitizeHtml } from "./sanitizeHtml.js";

interface DemoLeanSessionOptions {
  session(): DemoSession;
  isDisposed(): boolean;
  signal: AbortSignal;
  sessionApi: DemoSessionApi;
  ui: Pick<DemoUi, "platformStore" | "infoviewHost" | "setStatus" | "logEvent">;
  documents: DemoDocuments;
  currentUri(): string | null;
  currentView(): EditorView | null;
  currentLanguageId(): string | null;
  mountDocument(uri: string, doc: string): Promise<EditorView>;
  requestRestart(reason: string): void;
  filterHover(params: lsp.HoverParams): boolean;
  publishDiagnostics(params: lsp.PublishDiagnosticsParams): boolean;
  setProjectionFile(file: LeanWorkspaceFile | null): void;
}

/** Own Lean client generations, the infoview, and its hidden document lease. */
export function createDemoLeanSession(options: DemoLeanSessionOptions) {
  let workspace: LeanWorkspace | null = null;
  let client: LSPClient | null = null;
  let leanSessionOwner: LeanEditorSession | null = null;
  let embeddedLeanServerLease: LeanServerDocumentLease | null = null;
  let leanInfoview: LeanInfoviewHost | null = null;
  let socket: WebSocket | null = null;
  let detachLeanSocketListeners: (() => void) | null = null;
  let leanReconnectPromise: Promise<void> | null = null;
  let leanInitializeResult: lsp.InitializeResult | null = null;
  const leanRuntime = new EditorServiceRuntime(options.ui.platformStore, leanService);
  const leanProgress = leanFileProgress({
    onUpdate(update) {
      if (options.isDisposed() || update.uri !== options.currentUri()) {
        return;
      }
      if (!update.state) {
        leanRuntime.recordConnectionStatus({ phase: "ready", message: "Ready" });
        return;
      }
      leanRuntime.recordConnectionStatus({
        phase: "ready",
        message: update.state.hasFatalError ? "Fatal Lean processing error" : "Processing Lean file",
      });
    },
  });

  function detach(): void {
    detachLeanSocketListeners?.();
    detachLeanSocketListeners = null;
  }

  function attachLeanSocketListeners(activeSocket: WebSocket): void {
    const reconnectAfterClose = () => {
      if (options.isDisposed() || socket !== activeSocket) {
        return;
      }
      void reconnectLean("Lean server connection closed.").catch(() => undefined);
    };
    const reconnectAfterError = () => {
      if (options.isDisposed() || socket !== activeSocket) {
        return;
      }
      void reconnectLean("Lean WebSocket transport was interrupted.").catch(() => undefined);
    };
    activeSocket.addEventListener("close", reconnectAfterClose);
    activeSocket.addEventListener("error", reconnectAfterError);
    detachLeanSocketListeners = () => {
      activeSocket.removeEventListener("close", reconnectAfterClose);
      activeSocket.removeEventListener("error", reconnectAfterError);
    };
  }

  function isCurrentConnection(candidate: WebSocket): boolean {
    return !options.isDisposed() && socket === candidate;
  }

  async function connectLeanGeneration(reconnect: boolean): Promise<WebSocket> {
    const owner = leanSessionOwner;
    if (!owner) {
      throw new Error("Lean editor session is unavailable.");
    }
    const nextSocket = await options.sessionApi.connectWebSocket(options.session().websocketUrl, options.signal);
    if (options.isDisposed()) {
      nextSocket.close();
      throw new Error("Demo runtime was disposed while connecting to Lean.");
    }

    leanInitializeResult = null;
    leanRuntime.initializing();
    const transport = observeInitializeResult(
      createWebSocketTransport(nextSocket),
      (result) => {
        leanInitializeResult = result;
      },
    );
    const connectOptions = {
      disposeTransport() {
        nextSocket.close();
      },
    };
    const connection = reconnect
      ? owner.reconnect(transport, connectOptions)
      : owner.connect(transport, connectOptions);
    socket = nextSocket;
    client = connection.client;
    workspace = connection.client.workspace as LeanWorkspace;
    await connection.initialized;
    if (!isCurrentConnection(nextSocket)) throw new Error("Lean connection retired during startup.");
    attachLeanSocketListeners(nextSocket);
    return nextSocket;
  }

  async function activateLeanInfoviewGeneration(activeSocket: WebSocket): Promise<void> {
    const activeWorkspace = workspace;
    if (!isCurrentConnection(activeSocket) || !activeWorkspace || !leanInfoview) {
      return;
    }
    leanInfoview.serverRestarted(leanInitializeResult ?? undefined);
    const uri = options.session().embeddedLeanDocumentUri;
    if (uri) {
      embeddedLeanServerLease?.release();
      const lease = await activeWorkspace.acquireServerDocument(uri);
      if (!isCurrentConnection(activeSocket)) {
        lease?.release();
        return;
      }
      if (activeSocket.readyState !== WebSocket.OPEN) {
        lease?.release();
        throw new Error("Lean WebSocket closed while activating the workspace.");
      }
      embeddedLeanServerLease = lease;
      options.setProjectionFile(lease?.file ?? null);
    }
    leanInfoview.updateCursorLocation();
  }

  async function reconnectLean(reason: string): Promise<void> {
    if (options.isDisposed()) {
      throw new Error("Cannot reconnect a disposed demo runtime.");
    }
    if (leanReconnectPromise) {
      return leanReconnectPromise;
    }

    const reconnecting = (async () => {
      options.ui.setStatus("Reconnecting");
      leanRuntime.recordConnectionStatus({ phase: "stale", message: "Reconnecting" });
      options.ui.logEvent(reason);
      detach();
      leanInfoview?.serverStopped({
        message: "Lean server stopped.",
        reason,
      });
      options.setProjectionFile(null);
      embeddedLeanServerLease?.release();
      embeddedLeanServerLease = null;

      let activeSocket: WebSocket | undefined;
      try {
        activeSocket = await connectLeanGeneration(true);
        await activateLeanInfoviewGeneration(activeSocket);
        if (!isCurrentConnection(activeSocket)) return;
        if (activeSocket.readyState !== WebSocket.OPEN) {
          throw new Error("Lean WebSocket closed while activating the workspace.");
        }
        leanRuntime.ready();
        options.ui.setStatus("Ready");
        options.ui.logEvent("Lean server reconnected without remounting the editor.");
      } catch (error) {
        if (options.isDisposed() || (activeSocket && !isCurrentConnection(activeSocket))) return;
        const message = error instanceof Error ? error.message : String(error);
        options.ui.logEvent(`Lean generation reconnect failed: ${message}`);
        options.requestRestart(`Lean generation reconnect failed: ${message}`);
        throw error;
      }
    })();
    leanReconnectPromise = reconnecting;
    try {
      await reconnecting;
    } finally {
      if (leanReconnectPromise === reconnecting) {
        leanReconnectPromise = null;
      }
    }
  }

  async function connect(): Promise<void> {
    const session = options.session();
    options.ui.setStatus("Connecting to Lean");
    leanRuntime.connecting();
    leanSessionOwner = createLeanEditorSession({
      client: {
        extensions: [
          leanProgress,
          leanInfoviewClientNotifications(() => leanInfoview),
          filterLeanHovers(options.filterHover),
        ],
        features: {
          semanticTokens: true,
        },
        notificationHandlers: {
          "textDocument/publishDiagnostics": (sender, params: lsp.PublishDiagnosticsParams) => {
            if (options.isDisposed() || sender !== client) return true;
            if (options.publishDiagnostics(params)) return true;
            leanInfoview?.forwardServerNotification("textDocument/publishDiagnostics", params);
            return false;
          },
        },
        unhandledNotification(_client, method, params) {
          leanInfoview?.forwardServerNotification(method, params);
        },
        rootUri: session.rootUri,
        sanitizeHTML: sanitizeHtml,
        timeout: 20_000,
        workspace: createLeanWorkspace({
          async loadDocument(uri) {
            return {
              doc:
                uri === session.documentUri
                  ? session.initialDoc
                  : await options.sessionApi.fetchDocument(uri),
            };
          },
          async displayDocument(uri, currentWorkspace) {
            const file = await currentWorkspace.requestFile(uri);
            const doc = file?.doc.toString() ?? (await options.sessionApi.fetchDocument(uri));
            return options.mountDocument(uri, doc);
          },
          onDocumentChange(uri, file, update) {
            // Hidden generated files and workspace edits also update any retained
            // editor state, so reopening cannot reintroduce its older text.
            options.documents.applyWorkspaceUpdate(uri, file.doc, update);
          },
        }),
      },
    });

    const activeSocket = await connectLeanGeneration(false);
    leanRuntime.ready();
    leanInfoview = createLeanInfoviewHost({
      client() {
        return client;
      },
      container: options.ui.infoviewHost,
      currentLanguageId() {
        return options.currentLanguageId();
      },
      currentUri() {
        return options.currentUri();
      },
      currentView() {
        return options.currentView();
      },
      requestRestart(reason) {
        void reconnectLean(reason).catch(() => undefined);
      },
      workspace() {
        return workspace;
      },
    });
    await activateLeanInfoviewGeneration(activeSocket);
  }

  return {
    runtime: leanRuntime,
    get owner() { return leanSessionOwner; },
    get infoview() { return leanInfoview; },
    get workspace() { return workspace; },
    get client() { return client; },
    connect,
    reconnect: reconnectLean,
    detach,
    dispose() {
      embeddedLeanServerLease?.release();
      embeddedLeanServerLease = null;
      leanInfoview?.serverStopped({ message: "Lean server stopped.", reason: "Demo runtime disposed." });
      leanInfoview?.dispose();
      leanInfoview = null;
      leanSessionOwner?.dispose();
      leanSessionOwner = null;
      leanRuntime.stopped();
      socket = null;
      workspace = null;
      client = null;
    },
  };
}
