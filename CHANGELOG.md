# Changelog

All notable changes to this project will be documented in this file.

The format is based on Keep a Changelog. The `0.x` series is intentionally unstable and does not
provide public-API compatibility guarantees. Normal SemVer compatibility begins at `1.0.0`.

## Unreleased

### Added

- Shared Rust session ownership with bounded acquisition, backend lease release, and explicit analysis readiness. CI runs the demo’s native Rosetta facade contract.

- `npm run demo:setup` checks prerequisites, installs pinned Lean/Rust tools and locked npm dependencies, and builds both demos with a pinned Rosetta dependency. Demo startup prints both URLs and cleans up its backend when startup fails.

- A static Aeneas-style `bump` example whose Rust Verso docstring is attached to its Lean translation, with a self-contained checked-arithmetic model, a proved increment specification, and success/overflow evaluations. Rust edits do not regenerate Lean.

- A Lean-first full demo with real Verso Rust fences, Rosetta-backed rendered previews, an inline editing toggle, all six Rust editor features, and independent Rust session recovery. The Rust-driver and external Anneal experiments remain available.

- The infoview host mounts through `mountInfoview()` when the installed `@leanprover/infoview` provides it, so `dispose()` unmounts the React tree; older releases keep the detach-only fallback.
- An optional webview `session` in the private editor-platform protocol (`ready`, commands, and `command-result`). The VS Code adapter drops commands from any session other than the current one, including late messages from a replaced webview.
- `detectLeanLineEnding()` lets hosts persist documents with their original CRLF or LF ending, following VS Code's majority rule; the workspace example keeps each file's ending and stays clean after edit-and-undo.
- A public-API multi-file workspace example with definition navigation, per-file undo history, revision-checked saves, automatic Lean reconnection, and matching source/packed-browser scenarios.

- Initial Lean 4 CodeMirror 6 package built on top of `@codemirror/lsp-client`
- Lean language support, browser transport helpers, host-managed workspaces, utilities, demo app, and automated tests
- Typed Lean `$/lean/fileProgress` tracking via `leanFileProgress()`, `LeanFileProgressStore`, and `LeanFileProgressKind`.
- Opt-in Lean semantic-token decoding and CodeMirror rendering with capability negotiation, refresh handling, stale-result rejection, and host-controlled classes.
- Independent `LeanServerDocumentLease` ownership and explicit cached-document unloading through `LeanWorkspace.unloadDocument()`.
- Atomic cross-file text edits through `applyLeanWorkspaceEdit()`, with request-time mapping, version/range validation, late target loading, and `changes`/`documentChanges` support.
- Lean-aware navigation and rename commands that handle `LocationLink` responses and host-loaded target documents.
- Internal WorkDoneProgress handling for demo rust-analyzer progress without conflating it with Lean file-processing ranges.
- Additional mocked LSP and embedded editing regression coverage for hover, formatting, rename, references, progress, session failure recovery, CRLF fenced blocks, duplicate labels, round trips, and diagnostic remapping.
- Explicit WebSocket readiness handling through `waitForWebSocketOpen()`.
- First-class `LeanEditorSession` ownership for initialization state, teardown, and fresh-client reconnection.
- Session-aware `leanEditorSessionBinding()` and state subscriptions for swapping ready LSP client generations without remounting CodeMirror views.
- A built-package consumer experiment covering public exports with deterministic and real `lean --server` transports, including references, rename, semantic tokens, file progress, and versioned diagnostic recovery.
- Explicit `leanFallbackLanguage`, `leanFallbackLanguageSupport`, and `leanFallbackHighlightStyle` exports without compatibility aliases.
- Runtime payload validation for every editor-platform protocol message.
- Shared `EditorServiceRuntime.trackRequest()` telemetry for LSP and custom bridge requests.
- Correlated `command-result` acknowledgements for typed VS Code webview commands.
- Demo security tests for origin, bind-address, body-size, and HTML sanitization policy.
- Optional `codemirror-lean4-lsp/infoview` and `infoview.css` subpaths for the official Lean infoview bridge, RPC lifecycle, notifications, navigation, editing, and outer-shell mounting.
- An isolated packed-tarball consumer gate covering core-only and optional-infoview dependency installation, public types, runtime imports, and infoview assets.
- An opt-in external Anneal demo with generated-workspace caching, switchable Zerocopy examples, Rust-host freshness tracking, and manual or automatic regeneration.
- A managed external-demo E2E command that waits for Zerocopy examples, runs only their browser checks, and tears the demo stack down.
- An always-on Verso consumer contract for the private editor-platform boundary, plus a workspace runner for validating the real sibling project.
- A minimal public-entry-point browser example with one Lean document, the official infoview, the shared shell, reconnection, and focused E2E coverage.
- An isolated packed-browser consumer gate that production-bundles a public-only editor composition and exercises startup, diagnostics, infoview, editing, and reconnection against a real Lean server.

### Changed

- Add `oxlint` correctness/promise linting (`npm run lint`) wired into `check:fast` and `ci`, and fix the two surfaced issues (`no-useless-catch`, `no-unsafe-optional-chaining`).

- Refresh dev dependencies (`vite`, `vitest`, `ws`, and the `undici` override) to clear all `npm audit` findings. Enable `checkJs` typechecking (`tsconfig.js.json`) across `demo/server`, `demo/shared`, and `scripts/`, remove deprecated TypeScript 6.0 `baseUrl` settings, and add `npm run check:fast`.

- Extract demo-local document snapshots and source-persistence sequencing into independently tested controllers.

- Fix Rust active-document rollback and concurrent connection startup; acknowledge saved source independently of projection/generation failures. Validate lexical comment spans and reject nested edits that break their embedding. Claim allocations only after validated upgrades, and enforce the Rosetta facade's one-document contract.

- Preserve Lean comment envelopes during nested edits and recognize blocks only in doc comments. Derive saved Lean snippets on the backend, start the Rust driver lazily, hide unavailable regeneration controls, and wait for backend exit after forced shutdown.

- Shorten the README's demo descriptions and setup notes, credit Lean's upstream infoview explicitly, and show screenshots of both nested-editor demos.

- Root validation and the demo workspace now pin Lean 4.35.0, matching the Rosetta host and its pinned Lake dependency.

- The full demo starts with raw, editable Verso source and Rust LSP hovers. Gutter controls and `?view=rendered` retain the rendered preview and full inline editor.

- The workspace example mounts editors immediately and returns a `ready` promise; `dispose()` or an `AbortSignal` cancels a pending startup. It reports Lean's file checking separately from the connection and tracks current and saved text as immutable documents.
- Raised the CodeMirror dependency floors to the current releases (`@codemirror/state` 6.7.6, `view` 6.43.15, `language` 6.13.1, `commands` 6.11.1, `search` 6.7.2, `autocomplete` 6.20.4, `@lezer/highlight` 1.2.5). `@codemirror/lsp-client` stays pinned at 6.3.0, the latest release.
- `applyLeanWorkspaceEdit()` clamps a character past the end of its line to the line end, as the LSP specification requires, instead of rejecting the edit. Lines past the end of the document and ranges whose start follows their end are still rejected; ordering is checked before clamping.
- `createLeanLspClient()` and session clients default to a 20-second request timeout instead of the upstream 3 seconds; pass `timeout` to override it.
- Direct clients now support one connection. Recreate them after disconnect or use `LeanEditorSession.reconnect()`; this prevents queued upstream operations from crossing connection generations.

- Primary CI uses Rust 1.99.0 and its rust-analyzer; Rust 1.89.0 produced conflicting same-version diagnostic pushes during workspace loading.

- Root validation and the demo workspace now share the stable Lean 4.34.1 toolchain pin.
- The demo now reconnects Lean client/server generations while preserving the active editor document, selection, and undo history.
- Server-owned workspace documents now use `acquireServerDocument()` leases; the former unowned `openServerDocument()` operation was removed during the unstable `0.x` series.
- Refreshed the compatible CodeMirror dependency family and pinned `@codemirror/lsp-client` 6.3.0 while the workspace mapping adapter depends on its guarded internal registries.
- Default Lean extensions now compose cross-file-aware navigation and rename commands instead of returning the unmodified upstream bundle.
- `leanFileProgress()` cleanup is driven by `LeanEditorSession`; direct `createLeanLspClient()` users own extension cleanup.
- The demo now owns its Lean client, progress state, and WebSocket through `LeanEditorSession`, including unload/reload coverage.
- The demo infoview now delegates workspace edits to `applyLeanWorkspaceEdit()` instead of maintaining a second permissive edit engine.
- Infoview client-notification forwarding now uses a generation-scoped transport extension instead of mutating each `LSPClient.notification` method.
- The Lean formatting keymap is opt-in because Lean 4.34.1 does not advertise document formatting; custom servers can enable it with `features.formatKeymap`.
- Embedded fenced-block parsing now preserves correct UTF-16 offsets on CRLF input and gives duplicate labels stable generated keys.
- Lean fallback language support leaves syntax colors to the host unless a `highlightStyle` is supplied.
- `LeanWorkspace` explicitly supports one editor view per URI and rejects divergent duplicate views.
- React and the infoview renderer remain outside the main runtime dependency graph; the extracted infoview subpath declares `@leanprover/infoview` as an optional peer.
- Updated the demo/test toolchain to patched `ws`, Vite, Vitest, and jsdom releases.
- Demo source imports for public toolkit features now resolve through the package entry point so the demo exercises the supported boundary.
- External Anneal generation keys now include generator, target-project, and optional toolchain revisions, including dirty source changes.
- Browser extraction, backend Lean-document generation, and cache fingerprinting now share one CRLF-safe line-comment fence parser.
- The demo runtime and backend workspace now delegate embedded Lean LSP behavior, lifecycle helpers, document synthesis, and external example configuration to focused modules.
- Zerocopy example presets and presentation metadata now live entirely in the experiment wrapper; the generic backend accepts only configured external examples and descriptors.
- Generation-key calculation reuses identical project fingerprints when target and generator manifests share a project.
- GitHub CI now uses the Node 24-based v7 checkout and setup-node actions.
- Demo browser configurations now share one source-alias manifest, Playwright launchers share guaranteed workspace cleanup, and TypeScript checks reject unused code across packages.
- The minimal example now separates its reusable public-package editor composition from the private editor-platform shell adapter.

### Fixed

- Preserve Rust edits across regeneration, example switches and failed demo startup. Bound outstanding snippet allocations and give Rosetta time to reap its analyzer during startup cancellation.

- Reconnecting cancels pending completions before detaching their editor state, and retired requests carry the LSP cancellation code. The infoview rejects new RPCs while stopped, including while an old client still exists.

- The full demo preserves Rust source and per-file undo history across file switches, reconnects rust-analyzer after transport loss, isolates recreated Rust widget sessions, and rejects conflicting Rust-driver disk saves.

- The workspace example shares pending startup with reconnect requests, so disposal closes the connection and rejects every waiter. Fatal Lean progress now shows a failed check and recovers after correcting the document.
- Workspace-loaded text splits lone carriage returns like CodeMirror, so an editor view built from the same text matches the loaded document.
- The private VS Code adapter no longer drops every document change after a webview reload. Each `ready` starts a new webview epoch: earlier queued commands do not run, and earlier handlers do not reply into the reloaded webview.
- `LeanWorkspace.unloadDocument()` reports `"in-use"` while a server-document lease is still loading that URI, and `applyLeanWorkspaceEdit()` fails instead of reporting success when a target is unloaded during its load.
- Disposing a Lean infoview host now removes only the element it mounted, leaves other container content intact, allows a new infoview in the same container, and stops forwarding server events to the detached infoview. The infoview's React tree is still not unmounted, because `@leanprover/infoview` exposes no unmount API.
- Retired client requests and asynchronous workspace edits stop at the connection lifetime; throwing or reentrant session observers no longer skip detach or start retired transports.
- Display requests activate retained editor views, and late loaders cannot rewind document versions.
- Browser/backend embedded Lean text and mappings now use one renderer, including imports, comma-separated labels, CRLF, and Unicode.
- Malformed child LSP frames fail their session; framing, stdin/stdout queues, and stderr lines are bounded with backpressure and child reaping.
- Workspace saves retain displaced disk versions for recovery, publish exclusively, serialize reads with saves, and preserve permission bits under a stricter umask. See `docs/workspace-persistence.md` for filesystem and recovery limits.
- Shared log retention accepts zero to disable retention and rejects invalid limits; VS Code document identities use canonical encoded URIs.

- Rust source saves trigger Cargo checks, including saves made during workspace loading. Current-version push diagnostics survive native pull responses that omit Cargo errors. Browser scenarios restore a valid local Rust fixture independently.

- Empty string documents returned by host workspace loaders can now be cached, opened, and edited.
- Synchronous server-to-client request handler failures now produce JSON-RPC error responses and notify the host error callback.
- Packaging checks preserve the selected npm executable and accept both npm 11 and npm 12 JSON output.
- Isolated packed consumers revalidate registry metadata so stale npm caches cannot reject newly pinned dependency versions.
- Full CI now fails early for missing Lean/Lake/Rust prerequisites or a Lean version that differs from the repository toolchain pin.
- WebSocket transport sends now report connecting sockets instead of silently dropping JSON-RPC messages, while terminal teardown sends remain harmless.
- Hidden workspace edits coalesce into one immutable, correctly versioned LSP update; no-op edits no longer advance versions.
- Cached-but-closed files no longer emit `didChange` without `didOpen`; pending edits are flushed before close and preserved in the disconnected workspace cache.
- References now retain valid mappings for documents loaded after a request starts, including subsequent cached-document changes.
- Definition navigation accepts Lean 4.33 `LocationLink` responses instead of assuming legacy `Location` fields.
- VS Code document commands are serialized per URI and stale versioned changes are ignored.
- Hostless editor-platform shells report `Ready` when all services are ready.
- Rust and generated-Lean diagnostic results are rejected when they belong to an older edit generation.
- Rebased demo error responses retain origin-aware CORS headers, and clean worktrees resolve the private editor-platform test package directly from source.
- Browser E2E runs default to Vite polling so host file-watcher quotas do not prevent the test server from starting.
- Vite ignores API-managed demo workspace files so persisted editor changes do not trigger a page reload under polling.
- The minimal example runner now reports terminal backend preparation failures immediately, its reconnect smoke verifies fresh generation-two diagnostics and infoview responses, and aborted infoview RPC calls settle without leaking a later client timeout.

### Security

- Sanitized all custom LSP hover HTML with a conservative allowlist.
- Restricted the demo backend to loopback by default, added browser-origin checks, bounded HTTP and WebSocket payloads, and capped concurrent LSP processes.
- The loopback-bound demo backend rejects HTTP requests and WebSocket upgrades whose `Host` header is not loopback, closing DNS-rebinding reads that carry no `Origin` header.

### Removed

- Removed the ambiguous `leanLanguage`, `leanLanguageSupport`, and `leanHighlightStyle` exports; the fallback-named API replaces them during the unstable `0.x` series.
- Removed the unused legacy `@codemirror/stream-parser` dependency and its CodeMirror 0.19 subtree.
- Removed the no-op Zerocopy `--keep` compatibility option and `LEAN_DEMO_KEEP_ZEROCOPY_CHECKOUT` variable during the unstable `0.x` series.
