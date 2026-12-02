import {
  DEMO_ENDPOINTS,
  documentEndpoint,
  parseDemoSession,
  parseDemoPreparationStatus,
  parseDocumentResponse,
  parseRustMainUpdateResult,
  parseRustSession,
  type DemoExample,
  type DemoPreparationStatus,
  type DemoSession,
  type RustMainUpdateRequest,
  type RustMainUpdateResult,
  type RustSession,
} from "../shared/demoProtocol.mjs";
import { waitForWebSocketOpen } from "codemirror-lean4-lsp";

export type {
  DemoExample,
  DemoSession,
  DemoPreparationStatus,
  RustMainUpdateResult,
  RustSession,
};
export type RustMainUpdatePayload = RustMainUpdateRequest;

export interface DemoSessionApi {
  releaseRustSession(key: string): Promise<void>;
  connectWebSocket(url: string, signal?: AbortSignal): Promise<WebSocket>;
  createRustSession(key: string, code: string, signal?: AbortSignal): Promise<RustSession>;
  fetchDocument(uri: string, signal?: AbortSignal): Promise<string>;
  fetchPreparationStatus(signal?: AbortSignal): Promise<DemoPreparationStatus>;
  fetchSession(signal?: AbortSignal): Promise<DemoSession>;
  regenerateRustMainDocument(payload: RustMainUpdatePayload): Promise<DemoSession>;
  switchExample(id: string): Promise<void>;
  updateRustDocument(key: string, code: string, version?: number): Promise<void>;
  updateRustMainDocument(payload: RustMainUpdateRequest): Promise<RustMainUpdateResult>;
}

export function createDemoSessionApi(apiBase: string): DemoSessionApi {
  return {
    async fetchSession(signal?: AbortSignal): Promise<DemoSession> {
      const response = await fetch(`${apiBase}${DEMO_ENDPOINTS.session}`, { signal: signal ?? null });
      if (!response.ok) {
        throw new Error(`Session request failed with ${response.status}`);
      }
      return parseDemoSession(await response.json());
    },
    async fetchDocument(uri: string, signal?: AbortSignal): Promise<string> {
      const response = await fetch(documentEndpoint(apiBase, uri), { signal: signal ?? null });
      if (!response.ok) {
        throw new Error(`Document request failed with ${response.status}`);
      }
      const payload = parseDocumentResponse(await response.json());
      return payload.text;
    },
    async fetchPreparationStatus(signal?: AbortSignal): Promise<DemoPreparationStatus> {
      const response = await fetch(`${apiBase}${DEMO_ENDPOINTS.status}`, { signal: signal ?? null });
      if (!response.ok) {
        throw new Error(`Status request failed with ${response.status}`);
      }
      return parseDemoPreparationStatus(await response.json());
    },
    async switchExample(id: string): Promise<void> {
      const response = await fetch(`${apiBase}${DEMO_ENDPOINTS.switchExample}`, {
        body: JSON.stringify({ id }),
        headers: {
          "Content-Type": "application/json",
        },
        method: "POST",
      });
      if (!response.ok) {
        const message = await response.text();
        throw new Error(message || `Example switch failed with ${response.status}`);
      }
    },
    async releaseRustSession(key) {
      await fetch(`${apiBase}${DEMO_ENDPOINTS.rustSession}?key=${encodeURIComponent(key)}`, { method: "DELETE", keepalive: true });
    },
    async createRustSession(key: string, code: string, signal?: AbortSignal): Promise<RustSession> {
      const response = await fetch(`${apiBase}${DEMO_ENDPOINTS.rustSession}`, {
        ...(signal ? { signal } : {}),
        body: JSON.stringify({ code, key }),
        headers: {
          "Content-Type": "application/json",
        },
        method: "POST",
      });
      if (!response.ok) {
        throw new Error(`Rust session request failed with ${response.status}`);
      }
      return parseRustSession(await response.json());
    },
    async updateRustDocument(key: string, code: string, version?: number): Promise<void> {
      const response = await fetch(`${apiBase}${DEMO_ENDPOINTS.rustDocument}`, {
        body: JSON.stringify({ code, key, version }),
        headers: {
          "Content-Type": "application/json",
        },
        method: "POST",
      });
      if (!response.ok) {
        throw new Error(`Rust document update failed with ${response.status}`);
      }
    },
    async updateRustMainDocument(payload: RustMainUpdateRequest): Promise<RustMainUpdateResult> {
      const response = await fetch(`${apiBase}${DEMO_ENDPOINTS.rustMain}`, {
        body: JSON.stringify(payload),
        headers: {
          "Content-Type": "application/json",
        },
        method: "POST",
      });
      if (!response.ok) {
        throw new Error(await response.text() || `Rust main update failed with ${response.status}`);
      }
      return parseRustMainUpdateResult(await response.json());
    },
    async regenerateRustMainDocument(payload: RustMainUpdatePayload): Promise<DemoSession> {
      const response = await fetch(`${apiBase}${DEMO_ENDPOINTS.regenerateRustMain}`, {
        body: JSON.stringify(payload),
        headers: {
          "Content-Type": "application/json",
        },
        method: "POST",
      });
      if (!response.ok) {
        const message = await response.text();
        throw new Error(message || `Rust main regeneration failed with ${response.status}`);
      }
      return parseDemoSession(await response.json());
    },
    async connectWebSocket(url: string, signal?: AbortSignal): Promise<WebSocket> {
      const socket = new WebSocket(url);
      const close = () => socket.close();
      signal?.addEventListener("abort", close, { once: true });
      if (signal?.aborted) close();
      try { await waitForWebSocketOpen(socket); }
      catch (error) { socket.close(); throw error; }
      finally { signal?.removeEventListener("abort", close); }
      return socket;
    },
  };
}
