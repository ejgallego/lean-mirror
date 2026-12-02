import { ConnectionScope } from "./connectionScope.js";
import { createLeanEditorSession, createWebSocketTransport, type LeanEditorSessionOptions } from "codemirror-lean4-lsp";
import type { DemoSessionApi, RustSession } from "./demoSession.js";
import { delay } from "./runtimeSupport.js";

export class RustAnalysisTimeout extends Error {
  constructor() {
    super("Rust analysis is unavailable or still loading");
  }
}

/** One scope owns allocation, transport, client generation, and backend release. */
export class RustSessionOwner {
  readonly session;
  private info: RustSession | null = null;
  private socket: WebSocket | null = null;
  private disposed = false;
  private readonly scope = new ConnectionScope<{ info: RustSession; socket: WebSocket; client: import("@codemirror/lsp-client").LSPClient }>();
  constructor(private readonly api: Pick<DemoSessionApi, "createRustSession" | "connectWebSocket" | "releaseRustSession">,
    client: LeanEditorSessionOptions["client"]) {
    this.session = createLeanEditorSession({ client: { ...client, features: {
      completion: false, diagnostics: false, hover: false, signatureHelp: false,
      definitionKeymap: false, renameKeymap: false, referencesKeymap: false,
      ...client?.features,
    } } });
  }
  async open(key: string, code: string) {
    return this.scope.open(async () => {
      const deadline = setTimeout(() => this.destroy(), 20_000);
      try {
        const info = await this.api.createRustSession(key, code, this.scope.signal);
        this.info = info;
        this.scope.own(() => { void this.release(); });
        if (this.disposed) { await this.release(); throw new Error("Rust session retired"); }
        const socket = await this.api.connectWebSocket(info.websocketUrl, this.scope.signal);
        this.socket = socket;
        this.scope.own(() => socket.close());
        if (this.disposed) { socket.close(); throw new Error("Rust session retired"); }
        socket.addEventListener("close", () => this.destroy(), { once: true });
        socket.addEventListener("error", () => this.destroy(), { once: true });
        const connection = this.session.connect(createWebSocketTransport(socket), { disposeTransport: () => socket.close() });
        await connection.initialized;
        return { info, socket, client: connection.client };
      } catch (error) { this.destroy(); throw error; }
      finally { clearTimeout(deadline); }
    });
  }
  async analysisReady(signal?: AbortSignal): Promise<void> {
    const active = signal ? AbortSignal.any([signal, this.scope.signal]) : this.scope.signal;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      active.throwIfAborted();
      const ready = await this.session.client?.request("rosetta/ready", {});
      active.throwIfAborted();
      if (ready) return;
      await delay(100, active);
    }
    active.throwIfAborted();
    throw new RustAnalysisTimeout();
  }
  private async release() {
    const info = this.info; this.info = null;
    if (info) await this.api.releaseRustSession(info.key).catch(() => undefined);
  }
  destroy() {
    if (this.disposed) return;
    this.disposed = true;
    this.scope.dispose();
    this.session.dispose();
    this.socket?.close();
    void this.release();
  }
}
