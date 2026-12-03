# Demo Backend

The demo backend is intentionally split by ownership:

- `../server.mjs` owns HTTP routes, WebSocket upgrade routing, and the choice of which process to spawn for each LSP endpoint.
- `demoWorkspace.mjs` publishes workspace paths and session metadata, checks document access, and serializes session reads, saves, regeneration, and example switches.
- `rustBlockSessions.mjs` owns snippet workspace allocation, leases, expiry, updates, and release.
- `externalWorkspace.mjs` resolves external settings and prepared examples, and publishes completed workspaces. `annealWorkspace.mjs` runs generation, resolves artifacts, and reads the generated Lean context.
- `demoPrerequisites.mjs` checks the demo toolchain and builds the local Lean workspace.
- `lspProcessBridge.mjs` owns generic stdio LSP bridging: Content-Length frame parsing, browser WebSocket forwarding, cancel-request normalization, stderr filtering, and graceful shutdown.
- `leanDocuments.mjs` owns revision-checked, serialized, atomic source saves for the local Main.lean and Helper.lean files. GET/POST `/lean-document` provides snapshots and rejects conflicts with HTTP 409.
- `../shared/demoProtocol.mjs` owns HTTP API endpoints, payload shapes, and runtime validators used by both the browser client and Node backend.

Keep CodeMirror/browser UI code in `demo/src/`. Keep reusable package code in `src/` or `packages/`. The backend modules here should stay Node-only and demo-specific.

## Change Guidance

- Add or change HTTP endpoints in `../server.mjs`.
- Add or change HTTP payload contracts in `../shared/demoProtocol.mjs`.
- Add workspace-wide ordering and session metadata in `demoWorkspace.mjs`. Keep snippet lease and external generation behavior in their owning modules.
- Add transport framing or process teardown behavior in `lspProcessBridge.mjs`.
- Avoid putting Lean, Rust, or filesystem policy into `lspProcessBridge.mjs`; it should not know which language server it is attached to.
- Avoid putting WebSocket frame piping into `demoWorkspace.mjs`; it should not know how clients connect.

## Checks

For workspace/session changes:

```bash
npm test -- test/demo-workspace.test.ts
npm run check
npm run test:e2e
```

For LSP bridge changes:

```bash
npm test -- test/lsp-process-bridge.test.ts
npm run check
npm run test:e2e
```

For route-level changes in `../server.mjs`, run the focused test for the touched module when applicable, then `npm run test:e2e`.
