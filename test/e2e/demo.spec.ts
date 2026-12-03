import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { rustEmbeddedLeanHostFingerprint } from "../../demo/externalGeneration.mjs";

function commandAvailable(command: string): boolean {
  return spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0;
}

const missingPrerequisites = ["lean", "lake", "rust-analyzer"].filter(
  (command) => !commandAvailable(command),
);

function isExpectedTransientConsoleError(text: string): boolean {
  return (
    text.includes("net::ERR_CONNECTION_REFUSED") ||
    (text.includes("WebSocket connection to") && text.includes("failed:"))
  );
}

test.skip(
  missingPrerequisites.length > 0,
  `Lean demo prerequisites are required for the browser E2E test: missing ${missingPrerequisites.join(", ")}.`,
);

test.beforeEach(async ({ page, request }) => {
  const backend = `http://${process.env.DEMO_BACKEND_HOST ?? "127.0.0.1"}:${process.env.DEMO_BACKEND_PORT ?? "7360"}`;
  const session = await (await request.get(backend + "/session")).json();
  if (session.rootUri === new URL("../../demo/workspace", import.meta.url).href) {
    // Restore through the backend queue so a failed scenario cannot leave its
    // persisted Rust edit behind for the next one. External workspaces stay alone.
    const code = await readFile(new URL("../../demo/baseline/Main.rs", import.meta.url), "utf8");
    const restored = await request.post(backend + "/rust-main", {
      data: { uri: session.rustMainDocumentUri, diskRevision: session.rustMainDiskRevision, code, revision: 0 },
    });
    expect(restored.ok()).toBe(true);
  }
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && !isExpectedTransientConsoleError(message.text())) {
      errors.push(message.text());
    }
  });
  await page.exposeFunction("__consumeConsoleErrors", () => {
    const snapshot = [...errors];
    errors.length = 0;
    return snapshot;
  });
});

async function pauseDemoClock(page: Page) {
  const start = new Date("2026-01-01T00:00:00Z");
  await page.clock.install({ time: start });
  await page.clock.pauseAt(new Date(start.getTime() + 60_000));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function holdHiddenProjectionRead(page: Page) {
  const loaded = deferred<string>();
  const release = deferred<void>();
  await page.route(url => url.pathname === "/document" &&
    url.searchParams.get("uri")?.endsWith("/RustSnippets.lean") === true, async route => {
    const response = await route.fetch();
    loaded.resolve((await response.json()).text);
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  return { loaded: loaded.promise, release: release.resolve };
}

async function holdExampleSwitch(page: Page) {
  await page.route("**/session", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: {
      ...await response.json(),
      availableExamples: [{ id: "next", label: "Next example", ready: true }],
    } });
  });
  const release = deferred<void>();
  await page.route("**/switch-example", async route => {
    await release.promise;
    await route.fulfill({ json: {} });
  });
  return release.resolve;
}

async function clickButtonByText(page: Page, text: string) {
  await page.evaluate((label) => {
    const button = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (candidate) =>
        candidate.getAttribute("aria-label") === label ||
        candidate.textContent?.trim() === label ||
        candidate.title === label,
    );
    if (!button) {
      throw new Error(`Missing button: ${label}`);
    }
    button.click();
  }, text);
}

async function hasButtonByText(page: Page, text: string) {
  return page.evaluate((label) => {
    return Array.from(document.querySelectorAll<HTMLButtonElement>("button")).some(
      (candidate) =>
        candidate.getAttribute("aria-label") === label ||
        candidate.textContent?.trim() === label ||
        candidate.title === label,
    );
  }, text);
}

async function hasHighlightedToken(page: Page, selector: string, text: string) {
  return page.evaluate(
    ({ selector: tokenSelector, text: tokenText }) =>
      Array.from(document.querySelectorAll<HTMLElement>(tokenSelector)).some(
        (token) => token.textContent === tokenText && token.className.trim().length > 0,
      ),
    { selector, text },
  );
}

async function hoverSourceText(page: Page, lineText: string, name: string) {
  const line = page.locator("#editor > .cm-editor .cm-line").filter({ hasText: lineText }).first();
  await line.scrollIntoViewIfNeeded();
  const point = await line.evaluate((element, text) => {
    const nodes = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
      const index = node.textContent?.indexOf(text) ?? -1;
      if (index < 0) continue;
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + text.length);
      const rect = range.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }
    throw new Error(`Missing source text ${text}`);
  }, name);
  await page.mouse.move(point.x, point.y);
}

function statusValue(page: Page, kind: string) {
  return page.locator(`[data-platform-status-part="value"][data-platform-status-kind="${kind}"]`);
}

async function openDocument(page: Page, name: string) {
  const button = page.getByRole("button", { name }).first();
  await expect(button).toBeVisible({ timeout: 30_000 });
  await button.click();
  await expect(statusValue(page, "document")).toContainText(name, { timeout: 30_000 });
}

async function openDocumentContaining(page: Page, name: string, text: string) {
  await openDocument(page, name);
  await expect
    .poll(async () => (await page.evaluate(() => window.__leanDemo?.currentDoc()).catch(() => "")) ?? "", {
      timeout: 30_000,
    })
    .toContain(text);
}

function waitForRustWidgetSave(page: Page) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/rust-document") &&
      response.ok(),
  );
}

function preparedExampleButton(page: Page, label: string) {
  return page.locator("#examples button").filter({ hasText: label }).first();
}

async function readyExampleLabels(page: Page): Promise<string[]> {
  return page.locator('#examples button[data-ready="true"]').evaluateAll((buttons) =>
    buttons
      .map((button) => button.textContent?.trim() ?? "")
      .filter((label) => label.length > 0),
  );
}

async function notReadyExampleStates(page: Page): Promise<Array<{ disabled: boolean; label: string }>> {
  return page.locator('#examples button[data-ready="false"]').evaluateAll((buttons) =>
    buttons.map((button) => ({
      disabled: button.hasAttribute("disabled"),
      label: button.textContent?.trim() ?? "",
    })),
  );
}

function waitForRustMainSave(page: Page) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/rust-main") &&
      response.ok(),
  );
}

function waitForRustMainRegeneration(page: Page) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/regenerate-rust-main") &&
      response.ok(),
    { timeout: 300_000 },
  );
}

test("demo supports undo and cross-file navigation", async ({ page }) => {
  const insertedSnippet = "#check demo";

  await page.goto("/?mode=rust");

  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(statusValue(page, "document")).toContainText("Main.rs");

  await openDocument(page, "Main.lean");

  const editor = page.locator("#editor > .cm-editor > .cm-scroller > .cm-content");
  await editor.click();
  await page.keyboard.type(`\n${insertedSnippet}`);

  await expect
    .poll(() => page.evaluate(() => window.__leanDemo?.currentDoc()))
    .toContain(insertedSnippet);

  expect(await page.evaluate(() => window.__leanDemo?.undo())).toBe(true);

  await expect
    .poll(async () => (await page.evaluate(() => window.__leanDemo?.currentDoc()))?.includes(insertedSnippet))
    .toBe(false);

  await openDocumentContaining(page, "Helper.lean", "def helperValue");
});

test("demo recreates its Lean session after a page reload", async ({ page }) => {
  await page.goto("/?mode=rust");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(page.locator("#events")).toContainText("Lean server initialized.");

  await page.reload();

  await expect(statusValue(page, "status")).toHaveText("Ready", { timeout: 30_000 });
  await expect(page.locator("#events")).toContainText("Lean server initialized.");
  expect(await page.evaluate(() => (window as any).__consumeConsoleErrors())).toEqual([]);
});

test("demo reconnects Lean without remounting the active editor", async ({ page }) => {
  await page.goto("/?mode=rust");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await openDocumentContaining(page, "Main.lean", "#check Nat.succ");
  await expect(page.locator("#editor [data-lean-semantic-token]").first()).toBeVisible({
    timeout: 15_000,
  });

  expect(
    await page.evaluate(() =>
      window.__leanDemo?.replaceCurrentText("#check Nat.succ", "#check Nat.pred"),
    ),
  ).toBe(true);
  await page.locator("#editor > .cm-editor").evaluate((editor) => {
    (editor as HTMLElement).dataset.reconnectProbe = "preserved";
  });

  await page.evaluate(() => window.__leanDemo?.restartLean());

  await expect(statusValue(page, "status")).toHaveText("Ready", { timeout: 30_000 });
  await expect(page.locator("#events")).toContainText(
    "Lean server reconnected without remounting the editor.",
  );
  await expect(page.locator("#editor > .cm-editor")).toHaveAttribute(
    "data-reconnect-probe",
    "preserved",
  );
  await expect(page.locator("#editor [data-lean-semantic-token]").first()).toBeVisible({
    timeout: 15_000,
  });
  await expect
    .poll(() => page.evaluate(() => window.__leanDemo?.currentDoc()))
    .toContain("#check Nat.pred");
  expect(await page.evaluate(() => window.__leanDemo?.undo())).toBe(true);
  await expect
    .poll(() => page.evaluate(() => window.__leanDemo?.currentDoc()))
    .toContain("#check Nat.succ");
});

test("Lean reconnect reconciles a Rust save made during the projection read", async ({ page }) => {
  const watched = deferred<void>();
  let reconnecting = false;
  let projectionUri = "";
  await page.routeWebSocket(/\/lsp$/, route => {
    const server = route.connectToServer();
    route.onMessage(message => {
      const rpc = JSON.parse(String(message));
      if (rpc.method === "workspace/didChangeWatchedFiles") {
        const change = rpc.params.changes.find((item: { uri: string }) => item.uri.endsWith("/RustSnippets.lean"));
        if (change) {
          projectionUri = change.uri;
          if (reconnecting) watched.resolve();
        }
      }
      server.send(message);
    });
  });
  await page.goto("/?mode=rust");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(page.locator("#events")).toContainText("Rust driver saved; Lean snippets refreshed.");
  const read = await holdHiddenProjectionRead(page);
  const reconnect = page.evaluate(() => window.__leanDemo!.restartLean());
  try {
    expect(await read.loaded).toContain("#check Nat.succ");
    reconnecting = true;
    expect(await page.evaluate(() => window.__leanDemo!.replaceCurrentText("#check Nat.succ", "#check Nat.pred"))).toBe(true);
    await watched.promise;
    read.release();
    await reconnect;
    await page.evaluate(uri => window.__leanDemo!.openDocument(uri), projectionUri);
    expect(await page.evaluate(() => window.__leanDemo!.currentDoc())).toContain("#check Nat.pred");
  } finally {
    read.release();
  }
});

test("retired Lean reconnect leaves the example switch in control of status", async ({ page }) => {
  const finishSwitch = await holdExampleSwitch(page);
  const status = statusValue(page, "status");
  await page.goto("/");
  await expect(status).toHaveText("Ready");
  const read = await holdHiddenProjectionRead(page);
  const reconnect = page.evaluate(() => window.__leanDemo!.restartLean());
  try {
    await read.loaded;
    await page.getByRole("button", { name: "Next example" }).click();
    await expect(status).toHaveText("Switching example");
    read.release();
    await reconnect;
    await expect(status).toHaveText("Switching example");
    await expect(page.locator("#events")).not.toContainText("Lean server reconnected without remounting");
  } finally {
    read.release();
    finishSwitch();
  }
});

test("demo opens and syncs the embedded Rust widget", async ({ page }) => {
  await page.goto("/?mode=rust");

  await expect(statusValue(page, "status")).toHaveText("Ready");
  await openDocument(page, "Main.lean");
  await expect(page.locator(".cm-embedded-block-widget")).toHaveCount(1);

  const expandedBlock = page.locator(".cm-embedded-block-widget").first();
  await expect(expandedBlock).toHaveCount(1);
  await expect(expandedBlock.locator(".cm-embedded-block-inline .cm-editor")).toHaveCount(1);

  const nestedEditor = expandedBlock.locator(".cm-embedded-block-inline .cm-content");
  await nestedEditor.click();
  await page.keyboard.press("Control+End");
  const saved = waitForRustWidgetSave(page);
  await page.keyboard.type("\nfn mul(a: i32, b: i32) -> i32 {\n    a * b\n}");

  await expect
    .poll(() => page.evaluate(() => window.__leanDemo?.currentDoc()))
    .toContain("fn mul(a: i32, b: i32) -> i32 {");
  await saved;

  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a + b", "a - b"))).toBe(true);
  await expect(expandedBlock.locator(".cm-embedded-block-inline .cm-content")).toContainText("a - b");
});

test("demo toggles embedded widgets on and off", async ({ page }) => {
  await page.goto("/?mode=rust");

  await expect(statusValue(page, "status")).toHaveText("Ready");
  await openDocument(page, "Main.lean");
  await expect(page.locator(".cm-embedded-block-widget")).toHaveCount(1);

  for (let i = 0; i < 2; i += 1) {
    await clickButtonByText(page, "Show Verso source");
    await expect(page.locator(".cm-embedded-block-widget")).toHaveCount(0);
    await expect.poll(() => hasButtonByText(page, "Render Rust")).toBe(true);
    await expect(page.locator(".cm-content")).toContainText("/-!");
    await expect(page.locator(".cm-content")).toContainText("```rust (name := demoWidget)");
    expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a + b", "a - b"))).toBe(true);
    await expect(page.locator(".cm-content")).toContainText("a - b");
    expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a - b", "a + b"))).toBe(true);

    await clickButtonByText(page, "Render Rust");
  }

  await expect(page.locator(".cm-embedded-block-widget")).toHaveCount(1);
  expect(await page.evaluate(() => (window as any).__consumeConsoleErrors())).toEqual([]);
});

test("demo inserts a Rust scaffold from the gutter", async ({ page }) => {
  await page.goto("/?mode=rust");

  await expect(statusValue(page, "status")).toHaveText("Ready");
  await openDocument(page, "Main.lean");
  await expect(page.locator(".cm-embedded-block-widget")).toHaveCount(1);

  await clickButtonByText(page, "Add Rust");

  await expect
    .poll(() => page.evaluate(() => window.__leanDemo?.currentDoc()))
    .toContain("```rust (name := «demoWidget-2»)");

  await expect(page.locator(".cm-embedded-block-widget")).toHaveCount(2);
});

test("demo opens the Rust driver and refreshes embedded Lean snippets", async ({ page }) => {
  await page.goto("/?mode=rust");

  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(statusValue(page, "document")).toContainText("Main.rs");
  await expect(page.locator("#events")).toContainText("rust-analyzer initialized.");
  await expect(page.locator(".cm-embedded-block-widget")).toHaveCount(2);
  await expect
    .poll(() => page.evaluate(() => window.__leanDemo?.currentDoc()))
    .toContain("```lean demo-check");

  await expect(page.locator("#events")).toContainText("Rust driver saved; Lean snippets refreshed.");
});

test("demo sizes short embedded editors to their content", async ({ page }) => {
  await page.goto("/?mode=rust");

  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(page.locator(".cm-embedded-block-widget")).toHaveCount(2);

  const height = await page
    .locator(".cm-embedded-block-widget .cm-embedded-block-inline .cm-editor")
    .first()
    .evaluate((element) => element.getBoundingClientRect().height);
  expect(height).toBeLessThan(120);
});

test("demo infoview follows embedded Lean editors", async ({ page }) => {
  await page.goto("/?mode=rust");

  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(page.locator("#events")).toContainText("Rust driver saved; Lean snippets refreshed.");

  const embeddedLean = page
    .locator(".cm-embedded-block-widget .cm-content")
    .filter({ hasText: "#check helperValue" })
    .first();
  await embeddedLean.click();

  const infoview = page.locator("#lean-infoview");
  await expect(infoview).toContainText("RustSnippets.lean", { timeout: 30_000 });
  await expect(infoview).toContainText("helperValue : Nat", { timeout: 30_000 });
});

test("demo shows hovers in embedded Lean editors", async ({ page }) => {
  await page.goto("/?mode=rust");

  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(page.locator("#events")).toContainText("Rust driver saved; Lean snippets refreshed.");

  const helperToken = page
    .locator(".cm-embedded-block-widget .cm-content span")
    .filter({ hasText: "helperValue" })
    .first();
  await expect(helperToken).toBeVisible();
  await helperToken.hover();

  const tooltip = page.locator(".cm-tooltip .cm-lsp-hover-tooltip").first();
  await expect(tooltip).toContainText("helperValue", { timeout: 10_000 });
});

test("demo highlights Rust and embedded Lean code", async ({ page }) => {
  await page.goto("/?mode=rust");

  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(statusValue(page, "document")).toContainText("Main.rs");
  await expect.poll(() => hasHighlightedToken(page, "#editor > .cm-editor .cm-line span", "pub")).toBe(true);
  await expect
    .poll(() => hasHighlightedToken(page, ".cm-embedded-block-widget .cm-line span", "#check"))
    .toBe(true);
});

test("demo updates Rust and embedded Lean diagnostics after edits", async ({ page }) => {
  await page.goto("/?mode=rust");

  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(page.locator("#events")).toContainText("rust-analyzer initialized.");

  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a + b", "\"bad\""))).toBe(true);
  await expect(page.locator("#editor > .cm-editor .cm-lintRange-error")).not.toHaveCount(0);
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("\"bad\"", "a + b"))).toBe(true);
  await expect.poll(() => page.evaluate(() => window.__leanDemo?.currentDoc())).toContain("a + b");
  await expect(page.locator("#editor > .cm-editor .cm-lintRange-error")).toHaveCount(0);

  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("Nat.succ", "MissingLeanName"))).toBe(true);
  await expect(page.locator(".cm-embedded-block-widget .cm-lintRange-error")).not.toHaveCount(0);
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("MissingLeanName", "Nat.succ"))).toBe(true);
  await expect.poll(() => page.evaluate(() => window.__leanDemo?.currentDoc())).toContain("Nat.succ");
  await expect(page.locator(".cm-embedded-block-widget .cm-lintRange-error")).toHaveCount(0);
  await page.waitForTimeout(900);
});

test("demo keeps versioned Rust diagnostics when a later pull is empty", async ({ page }) => {
  let edited = false;
  let pendingId: string | number | undefined;
  let versionedPush: string | undefined;
  let delivered = false;
  await page.routeWebSocket(/\/rust-main-lsp$/, (route) => {
    const server = route.connectToServer();
    const deliver = () => {
      if (pendingId === undefined || versionedPush === undefined || delivered) return;
      // Replay a real current-version Cargo push before an empty native pull.
      // The two rust-analyzer streams need not contain the same diagnostics.
      route.send(versionedPush);
      route.send(JSON.stringify({
        jsonrpc: "2.0", id: pendingId, result: { kind: "full", items: [] },
      }));
      delivered = true;
    };
    route.onMessage((message) => {
      const payload = JSON.parse(message.toString());
      if (edited && payload.method === "textDocument/diagnostic") {
        pendingId = payload.id;
        deliver();
        return;
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const payload = JSON.parse(message.toString());
      if (edited && payload.method === "textDocument/publishDiagnostics") {
        if (payload.params.version !== undefined && payload.params.diagnostics.some(
          (diagnostic: { code?: string }) => diagnostic.code === "E0308",
        )) {
          versionedPush = message.toString();
          deliver();
        }
        return;
      }
      route.send(message);
    });
  });
  await page.goto("/?mode=rust");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  edited = true;
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a + b", "\"bad\""))).toBe(true);
  await expect.poll(() => delivered).toBe(true);
  await expect(page.locator("#editor > .cm-editor .cm-lintRange-error")).not.toHaveCount(0);
});

test("demo syncs Rust keyboard edits", async ({ page }) => {
  await page.goto("/?mode=rust");

  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(page.locator("#events")).toContainText("rust-analyzer initialized.");
  await expect(page.locator("#events")).toContainText("Rust driver saved; Lean snippets refreshed.");

  await page
    .locator("#editor > .cm-editor .cm-line")
    .filter({ hasText: "a + b" })
    .first()
    .click();
  await page.keyboard.press("End");
  const saved = waitForRustMainSave(page);
  await page.keyboard.type(" +");
  await expect.poll(() => page.evaluate(() => window.__leanDemo?.currentDoc())).toContain("a + b +");
  await saved;

  const restored = waitForRustMainSave(page);
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a + b +", "a + b"))).toBe(true);
  await restored;
  await expect
    .poll(async () => (await page.evaluate(() => window.__leanDemo?.currentDoc()))?.includes("a + b +"))
    .toBe(false);
  await expect(page.locator("#editor > .cm-editor .cm-lintRange-error")).toHaveCount(0);
  await page.waitForTimeout(900);
});

test("demo marks extracted Lean state fresh only when host Rust matches startup extraction", async ({ page }) => {
  await page.goto("/?mode=rust");

  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(page.locator("#extraction-state")).toHaveText("Fresh");

  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("Nat.succ", "MissingLeanName"))).toBe(true);
  await expect(page.locator("#extraction-state")).toHaveText("Fresh");

  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a + b", "a + b +"))).toBe(true);
  await expect(page.locator("#extraction-state")).toHaveText("Stale");
  await expect(page.locator("#events")).toContainText(
    "Rust changed outside embedded Lean blocks; generated Lean is stale until regeneration.",
  );

  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a + b +", "a + b"))).toBe(true);
  await expect(page.locator("#extraction-state")).toHaveText("Fresh");
  await expect(page.locator("#events")).toContainText("Rust host matches the generated Lean workspace again.");

  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("MissingLeanName", "Nat.succ"))).toBe(true);
  await expect(page.locator("#extraction-state")).toHaveText("Fresh");
});


test("demo keeps saved Rust text and both undo histories across file switches", async ({ page }) => {
  await page.goto("/?mode=rust");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await openDocument(page, "Main.lean");
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("#check Nat.succ", "#check Nat.pred"))).toBe(true);
  await openDocument(page, "Main.rs");
  const saved = waitForRustMainSave(page);
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a + b", "a - b"))).toBe(true);
  await saved;
  await openDocument(page, "Main.lean");
  expect(await page.evaluate(() => window.__leanDemo?.currentDoc())).toContain("#check Nat.pred");
  expect(await page.evaluate(() => window.__leanDemo?.undo())).toBe(true);
  expect(await page.evaluate(() => window.__leanDemo?.currentDoc())).toContain("#check Nat.succ");
  await openDocument(page, "Main.rs");
  expect(await page.evaluate(() => window.__leanDemo?.currentDoc())).toContain("a - b");
  expect(await readFile(new URL("../../demo/workspace/Main.rs", import.meta.url), "utf8")).toContain("a - b");
  const undone = waitForRustMainSave(page);
  expect(await page.evaluate(() => window.__leanDemo?.undo())).toBe(true);
  await undone;
});

test("demo recovers Rust after a dropped connection without losing edits", async ({ page }) => {
  let route: import("@playwright/test").WebSocketRoute | undefined;
  let connections = 0;
  await page.routeWebSocket(/\/rust-main-lsp$/, (socket) => {
    route = socket;
    connections++;
    socket.connectToServer();
  });
  await page.goto("/?mode=rust");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  const saved = waitForRustMainSave(page);
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a + b", "a - b"))).toBe(true);
  await saved;
  await route!.close({ code: 1011, reason: "test interruption" });
  await expect.poll(() => connections).toBe(2);
  await expect(page.locator("#events")).toContainText("Rust server reconnected; editor state preserved.");
  expect(await page.evaluate(() => window.__leanDemo?.currentDoc())).toContain("a - b");
  expect(await page.evaluate(() => window.__leanDemo?.undo())).toBe(true);
});

test("retired Rust reconnect ends quietly on its last attempt", async ({ page }) => {
  const finishSwitch = await holdExampleSwitch(page);
  const finalInitialize = deferred<void>();
  const finalClose = deferred<void>();
  let initial: WebSocketRoute | undefined;
  let connections = 0;
  await page.routeWebSocket(/\/rust-main-lsp$/, route => {
    const attempt = ++connections;
    if (attempt === 1) {
      initial = route;
      route.connectToServer();
      return;
    }
    if (attempt === 4) {
      route.onClose(() => finalClose.resolve());
    }
    route.onMessage(message => {
      const rpc = JSON.parse(String(message));
      if (rpc.method !== "initialize") return;
      if (attempt === 4) finalInitialize.resolve();
      else route.send(JSON.stringify({ jsonrpc: "2.0", id: rpc.id,
        error: { code: -32603, message: "injected Rust reconnect failure" } }));
    });
  });
  await page.goto("/?mode=rust");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await initial!.close({ code: 1011, reason: "test interruption" });
  try {
    await finalInitialize.promise;
    await page.getByRole("button", { name: "Next example" }).click();
    await finalClose.promise;
    await expect(statusValue(page, "status")).toHaveText("Switching example");
    await expect(page.locator("#events")).not.toContainText("Rust reconnect failed:");
  } finally {
    finishSwitch();
  }
});

test("external demo switches prepared examples and preserves embedded Lean diagnostics", async ({ page }) => {
  const targetExample = "namespaces.rs";

  await page.goto("/?mode=rust");

  await expect(statusValue(page, "status")).toHaveText("Ready");
  const targetButton = await preparedExampleButton(page, targetExample);
  test.skip((await targetButton.count()) === 0, "Prepared example switching requires external demo mode.");
  test.skip(
    (await targetButton.getAttribute("data-ready")) !== "true",
    `${targetExample} must be prebuilt for the external demo check.`,
  );

  await expect(page.locator("#demo-project")).toContainText("google/zerocopy PR 3321");
  await expect(page.locator("#demo-title")).toHaveText("Zerocopy Anneal Embedded Lean Demo");

  await targetButton.click();

  await expect(page.locator("#active-example")).toHaveText(targetExample);
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(statusValue(page, "document")).toContainText(targetExample);
  await expect(page.locator("#extraction-state")).toHaveText("Fresh");
  await expect(page.locator(".cm-embedded-block-widget")).toHaveCount(1);

  const brokenSave = waitForRustMainSave(page);
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("scalar_tac", "MissingLeanName"))).toBe(true);
  await brokenSave;
  await expect(page.locator(".cm-embedded-block-widget .cm-lintRange-error")).not.toHaveCount(0);
  await expect(page.locator("#extraction-state")).toHaveText("Fresh");

  const restoredSave = waitForRustMainSave(page);
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("MissingLeanName", "scalar_tac"))).toBe(true);
  await restoredSave;
  await expect(page.locator(".cm-embedded-block-widget .cm-lintRange-error")).toHaveCount(0);
});

test("external demo auto-regenerates stale host Rust edits", async ({ page }) => {
  test.setTimeout(600_000);

  await page.goto("/?mode=rust");

  await expect(statusValue(page, "status")).toHaveText("Ready");
  const targetButton = await preparedExampleButton(page, "linked_list.rs");
  test.skip((await targetButton.count()) === 0, "Prepared example switching requires external demo mode.");
  test.skip(
    (await targetButton.getAttribute("data-ready")) !== "true",
    "linked_list.rs must be prebuilt for the external auto-regeneration check.",
  );

  await targetButton.click();
  await expect(page.locator("#active-example")).toHaveText("linked_list.rs");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(page.locator("#extraction-state")).toHaveText("Fresh");

  const manualMode = page.locator('#regeneration-mode button[data-mode="manual"]');
  const autoMode = page.locator('#regeneration-mode button[data-mode="auto"]');
  await expect(autoMode).toBeEnabled();
  await autoMode.click();
  await expect(autoMode).toHaveAttribute("data-active", "true");

  const autoRegeneration = waitForRustMainRegeneration(page);
  expect(
    await page.evaluate(() =>
      window.__leanDemo?.replaceCurrentText("fn main() {}", "fn main() { let _ = 0; }")
    ),
  ).toBe(true);
  await expect(page.locator("#extraction-state")).toHaveText("Stale");
  await expect(page.locator("#regenerate-workspace")).toHaveText(/Queued|Regenerating/, { timeout: 5_000 });
  await autoRegeneration;
  await expect(statusValue(page, "status")).toHaveText("Ready", { timeout: 300_000 });
  await expect(page.locator("#extraction-state")).toHaveText("Fresh", { timeout: 300_000 });

  await manualMode.click();
  await expect(manualMode).toHaveAttribute("data-active", "true");
  const restoreRegeneration = waitForRustMainRegeneration(page);
  expect(
    await page.evaluate(() =>
      window.__leanDemo?.replaceCurrentText("fn main() { let _ = 0; }", "fn main() {}")
    ),
  ).toBe(true);
  await expect(page.locator("#extraction-state")).toHaveText("Stale");
  await page.locator("#regenerate-workspace").click();
  await restoreRegeneration;
  await expect(statusValue(page, "status")).toHaveText("Ready", { timeout: 300_000 });
  await expect(page.locator("#extraction-state")).toHaveText("Fresh", { timeout: 300_000 });
});

test("external demo switches through all ready prepared examples", async ({ page }) => {
  await page.goto("/?mode=rust");

  await expect(statusValue(page, "status")).toHaveText("Ready");
  const labels = await readyExampleLabels(page);
  test.skip(labels.length === 0, "Prepared example switching requires external demo mode.");

  await expect(page.locator("#demo-project")).toContainText("google/zerocopy PR 3321");
  expect((await notReadyExampleStates(page)).every((example) => example.disabled)).toBe(true);

  for (const label of labels) {
    await preparedExampleButton(page, label).click();
    await expect(page.locator("#active-example")).toHaveText(label);
    await expect(statusValue(page, "status")).toHaveText("Ready");
    await expect(statusValue(page, "document")).toContainText(label);
    await expect(page.locator("#extraction-state")).toHaveText("Fresh");
    await expect(page.locator(".cm-embedded-block-widget")).not.toHaveCount(0);
  }
});

test("static Aeneas mock-up pairs a Rust docstring with checked Lean without regeneration", async ({ page }) => {
  let regenerationRequests = 0;
  page.on("request", request => {
    if (request.url().endsWith("/regenerate-rust-main")) regenerationRequests++;
  });
  await page.goto("/");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(statusValue(page, "document")).toContainText("AeneasDemo.lean");
  await expect(page.locator("#extraction-state")).toHaveText("Static mock-up");
  await expect(page.locator("#regenerate-workspace")).toBeHidden();
  const content = page.locator("#editor > .cm-editor .cm-content");
  await expect(content).toContainText("pub fn bump(x: &mut u32)");
  await expect(content).toContainText("Static mock-up:");
  const before = (await page.evaluate(() => window.__leanDemo?.currentDoc()))!;
  expect(before).toContain("-/\ndef bump (x : U32) : Result U32");
  const tooltip = page.locator(".cm-tooltip .cm-lsp-hover-tooltip");
  await hoverSourceText(page, "pub fn bump(", "bump");
  await expect(tooltip).toContainText("fn bump");
  await expect(tooltip).toContainText("mut u32");
  await page.mouse.move(10, 10);
  await hoverSourceText(page, "#check bump", "bump");
  await expect(tooltip).toContainText("AeneasDemo.bump");
  await page.mouse.move(10, 10);
  await page.locator("#lean-infoview").getByText("All Messages", { exact: false }).first().click();
  await expect(page.locator("#lean-infoview")).toContainText("Except.ok 42");
  await expect(page.locator("#lean-infoview")).toContainText("integerOverflow");
  await expect(content.locator("..").locator(".cm-lintRange-error")).toHaveCount(0);

  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("*x += 1;", "*x += 2;"))).toBe(true);
  const after = (await page.evaluate(() => window.__leanDemo?.currentDoc()))!;
  expect(after.slice(after.indexOf("\ndef bump"))).toBe(before.slice(before.indexOf("\ndef bump")));
  await expect(page.locator("#extraction-state")).toHaveText("Static mock-up");

  await clickButtonByText(page, "Render Rust");
  await page.getByRole("button", { name: "Edit Rust", exact: true }).click();
  await page.locator(".cm-embedded-block-inline .cm-content").click();
  const saved = page.waitForResponse(response => response.url().endsWith("/rust-document") &&
    response.ok() && response.request().postDataJSON()?.code?.includes("*x += 3;"));
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("3");
  await saved;
  await clickButtonByText(page, "Show Verso source");
  const inlineEdited = (await page.evaluate(() => window.__leanDemo?.currentDoc()))!;
  expect(inlineEdited).toContain("*x += 3;");
  expect(inlineEdited.slice(inlineEdited.indexOf("\ndef bump"))).toBe(before.slice(before.indexOf("\ndef bump")));

  // Lean remains live and checked even though the source/translation pairing is static.
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("checkedAdd x 1", "checkedAdd x 2"))).toBe(true);
  await content.click();
  await page.keyboard.press("Control+End");
  await expect(content.locator("..").locator(".cm-lintRange-error")).not.toHaveCount(0);
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("checkedAdd x 2", "checkedAdd x 1"))).toBe(true);
  await expect(content.locator("..").locator(".cm-lintRange-error")).toHaveCount(0);
  expect(regenerationRequests).toBe(0);
  expect(await page.evaluate(() => (window as any).__consumeConsoleErrors())).toEqual([]);
});

test("Lean basic example shows editable raw Verso source with current Rust and Lean hovers", async ({ page }) => {
  const methods: string[] = [];
  await page.routeWebSocket(/\/rust-lsp\?/, route => {
    const server = route.connectToServer();
    route.onMessage(raw => {
      const message = JSON.parse(raw.toString());
      if (message.method) methods.push(message.method);
      server.send(raw);
    });
  });
  await page.goto("/?example=basic");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(statusValue(page, "document")).toContainText("Main.lean");
  await expect(page.locator(".cm-embedded-block-widget")).toHaveCount(0);
  const content = page.locator("#editor > .cm-editor .cm-content");
  await expect(content).toContainText("/-!");
  await expect(content).toContainText("```rust (name := demoWidget)");
  const tooltip = page.locator(".cm-tooltip .cm-lsp-hover-tooltip");
  await hoverSourceText(page, "fn add(", "add");
  await expect(tooltip).toContainText("fn add");
  await expect(tooltip).toContainText("i32");
  expect(methods).toContain("textDocument/hover");
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText(
    "fn add(a: i32, b: i32) -> i32", "fn add(a: i64, b: i64) -> i64",
  ))).toBe(true);
  await page.mouse.move(10, 10);
  await hoverSourceText(page, "fn add(", "add");
  await expect(tooltip).toContainText("i64");
  expect(methods).toContain("textDocument/didChange");
  await page.mouse.move(10, 10);
  await hoverSourceText(page, "#check Nat.succ", "succ");
  await expect(tooltip).toContainText("Nat.succ");
  await clickButtonByText(page, "Render Rust");
  await expect(page.getByLabel("Rust code preview")).toContainText("i64");
  await page.getByRole("button", { name: "Edit Rust", exact: true }).click();
  await expect(page.locator(".cm-embedded-block-inline .cm-content")).toContainText("i64");
  await clickButtonByText(page, "Show Verso source");
  await expect(page.locator(".cm-embedded-block-widget")).toHaveCount(0);
  await expect(content).toContainText("```rust (name := demoWidget)");
  await expect(content).toContainText("i64");
  expect(await page.evaluate(() => window.__leanDemo?.currentDoc())).toContain("Edits stay in this Lean document.");
  await page.mouse.move(10, 10);
  await hoverSourceText(page, "fn add(", "add");
  await expect(tooltip).toContainText("i64");
  expect(await page.evaluate(() => (window as any).__consumeConsoleErrors())).toEqual([]);
});

test("rendered mode keeps Rosetta preview and all inline Rust editor features", async ({ page }) => {
  test.setTimeout(90_000);
  const methods = new Set<string>();
  await page.routeWebSocket(/\/rust-lsp\?/, route => {
    const server = route.connectToServer();
    route.onMessage(raw => {
      const message = JSON.parse(raw.toString());
      if (message.method) methods.add(message.method);
      server.send(raw);
    });
  });
  await page.goto("/?example=basic&view=rendered");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(statusValue(page, "document")).toContainText("Main.lean");
  const preview = page.getByLabel("Rust code preview");
  await expect(preview).toBeVisible();
  const token = preview.locator('[data-rosetta-token="function"]').filter({ hasText: /^add$/ }).first();
  await expect(token).toBeVisible({ timeout: 40_000 });
  await token.hover();
  await expect(token).toHaveAttribute("title", /add/);
  await page.getByRole("button", { name: "Edit Rust", exact: true }).click();
  const content = page.locator(".cm-embedded-block-inline .cm-content");
  await expect(content).toBeVisible();
  await content.click();
  await page.keyboard.press("Control+Home");
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("F2");
  const rename = page.locator(".cm-lsp-rename-panel input");
  await expect(rename).toBeVisible();
  await expect(rename).toHaveValue("add");
  await rename.fill("sum");
  await rename.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__leanDemo?.currentDoc())).toContain("fn sum");
  await expect(content).toContainText("sum(20, 22)");
  await content.click();
  await page.keyboard.press("Control+Home");
  const lines = await content.locator(".cm-line").allTextContents();
  for (let i = 0; i < lines.findIndex(line => line.includes("println!")); i++) await page.keyboard.press("ArrowDown");
  const call = await content.locator(".cm-line").filter({ hasText: "println!" }).innerText();
  for (let i = 0; i < call.indexOf("sum(") + 1; i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("F12");
  await expect.poll(() => page.evaluate(() => document.getSelection()?.anchorNode?.parentElement?.closest(".cm-line")?.textContent)).toContain("fn sum");
  await page.keyboard.press("Control+End");
  await page.keyboard.type("\nfn completion() { su }");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Control+Space");
  await expect(page.locator(".cm-tooltip-autocomplete")).toContainText("sum");
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("fn completion() { su }", "fn completion() { let _ = sum(1, 2); }"))).toBe(true);
  await page.keyboard.press("Shift+Alt+f");
  await expect.poll(() => page.evaluate(() => window.__leanDemo?.currentDoc())).toContain("fn completion() {\n    let _ = sum(1, 2);\n}");
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a + b", '"bad"'))).toBe(true);
  await expect(page.locator(".cm-embedded-block-inline .cm-lintRange-error")).not.toHaveCount(0);
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText('"bad"', "a + b"))).toBe(true);
  await expect(page.locator(".cm-embedded-block-inline .cm-lintRange-error")).toHaveCount(0);
  await page.getByRole("button", { name: "Preview Rust", exact: true }).click();
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("fn sum");
  expect(await page.evaluate(() => window.__leanDemo?.currentDoc())).toContain("Edits stay in this Lean document.");
  // Diagnostics above may arrive as a current-version push before a pull is needed.
  for (const method of ["textDocument/hover", "textDocument/completion", "textDocument/definition", "textDocument/rename", "textDocument/formatting"]) {
    expect(methods.has(method), method).toBe(true);
  }
  expect(await page.evaluate(() => (window as any).__consumeConsoleErrors())).toEqual([]);
});

async function openPreviewWithSlowAnalyzer(page: Page) {
  const analyzer = { ready: false, readinessRequests: 0, previewRequests: 0 };
  await page.routeWebSocket(/\/rust-lsp\?/, route => {
    route.onMessage(raw => {
      const message = JSON.parse(String(raw));
      if (message.id === undefined) return;
      let result: unknown = null;
      if (message.method === "initialize") {
        result = { capabilities: { textDocumentSync: 1 } };
      } else if (message.method === "rosetta/ready") {
        analyzer.readinessRequests++;
        result = analyzer.ready;
      } else if (message.method === "rosetta/preview") {
        analyzer.previewRequests++;
        result = [{
          tokenType: "function",
          range: { start: { line: 0, character: 3 }, end: { line: 0, character: 6 } },
        }];
      } else if (message.method === "textDocument/diagnostic") {
        result = { kind: "full", items: [] };
      }
      route.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await page.goto("/?example=basic");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await pauseDemoClock(page);
  await clickButtonByText(page, "Render Rust");
  const preview = page.getByLabel("Rust code preview");
  await expect(preview).toContainText("fn add");
  await expect.poll(() => analyzer.readinessRequests).toBe(1);

  await page.clock.fastForward(15_100);
  await page.clock.runFor(200);
  await expect(page.locator("#events")).toContainText("Rust preview analysis pending");
  expect(analyzer.previewRequests).toBe(0);
  return { analyzer, preview };
}

test("visible Rust preview gains semantic colors after the first readiness deadline", async ({ page }) => {
  const { analyzer, preview } = await openPreviewWithSlowAnalyzer(page);
  analyzer.ready = true;
  await page.clock.runFor(1_000);

  await expect(preview.locator('[data-rosetta-token="function"]')).toHaveText("add");
  expect(analyzer.previewRequests).toBe(1);
});

test("hiding the Rust preview cancels its pending readiness retry", async ({ page }) => {
  const { analyzer, preview } = await openPreviewWithSlowAnalyzer(page);
  const requests = analyzer.readinessRequests;
  await clickButtonByText(page, "Edit Rust");
  await expect(preview).toBeHidden();
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("fn add", "fn sum"))).toBe(true);
  analyzer.ready = true;
  await page.clock.runFor(1_000);
  expect(analyzer.readinessRequests).toBe(requests);
  expect(analyzer.previewRequests).toBe(0);

  await clickButtonByText(page, "Preview Rust");
  await expect(preview.locator('[data-rosetta-token="function"]')).toHaveText("sum");
  expect(analyzer.previewRequests).toBe(1);
});

test("inline Rust retries a failed Rosetta reconnect and preserves preview toggles", async ({ page }) => {
  test.setTimeout(90_000);
  let socket: import("@playwright/test").WebSocketRoute | undefined;
  let connections = 0;
  await page.routeWebSocket(/\/rust-lsp\?/, route => {
    socket = route;
    connections++;
    if (connections === 2) { void route.close({ code: 1011, reason: "temporary outage" }); return; }
    route.connectToServer();
  });
  await page.goto("/?example=basic&view=rendered");
  await expect(page.getByLabel("Rust code preview").locator("[data-rosetta-token]").first()).toBeVisible({ timeout: 40_000 });
  await page.getByRole("button", { name: "Edit Rust", exact: true }).click();
  const content = page.locator(".cm-embedded-block-inline .cm-content");
  const saved = waitForRustWidgetSave(page);
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a + b", "a - b"))).toBe(true);
  await saved;
  await content.evaluate(element => { element.dataset.reconnectProbe = "preserved"; });
  await socket!.close({ code: 1011, reason: "test interruption" });
  await expect.poll(() => connections).toBe(3);
  await expect(page.locator(".cm-embedded-block-inline-status")).toBeHidden();
  await expect(content).toHaveAttribute("data-reconnect-probe", "preserved");
  for (let i = 0; i < 2; i++) {
    await page.getByRole("button", { name: "Preview Rust", exact: true }).click();
    await expect(page.getByLabel("Rust code preview")).toContainText("a - b");
    await page.getByRole("button", { name: "Edit Rust", exact: true }).click();
  }
  const nextSave = waitForRustWidgetSave(page);
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a - b", "a + b"))).toBe(true);
  await nextSave;
  await expect(content).toContainText("a + b");
});

test("regenerated Lean updates a previously opened hidden editor", async ({ page }) => {
  await page.goto("/?mode=rust");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await openDocumentContaining(page, "RustSnippets.lean", "#check Nat.succ");
  await openDocument(page, "Main.rs");
  const saved = waitForRustMainSave(page);
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("Nat.succ", "Nat.pred"))).toBe(true);
  await saved;
  await openDocumentContaining(page, "RustSnippets.lean", "#check Nat.pred");
  expect(await page.evaluate(() => (window as any).__consumeConsoleErrors())).toEqual([]);
});


test("Lean-first startup does not connect the independent Rust driver", async ({ page }) => {
  const connections: string[] = [];
  page.on("websocket", socket => connections.push(socket.url()));
  await page.goto("/");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  expect(connections.some(url => url.includes("rust-main-lsp"))).toBe(false);
  await page.locator('button').filter({ hasText: 'Main.rs' }).first().click();
  await expect.poll(() => connections.some(url => url.includes("rust-main-lsp"))).toBe(true);
});

test("clicking the active Rust document preserves the visible and saved snapshot", async ({ page, request }) => {
  await page.goto('/?mode=rust');
  await expect(statusValue(page, 'status')).toHaveText('Ready');
  await page.getByRole('button', {name:'Helper.lean', exact:true}).click();
  await page.getByRole('button', {name:'Main.rs', exact:true}).click();
  const saved = page.waitForResponse(response => response.url().endsWith('/rust-main') && response.ok() && response.request().postDataJSON()?.code?.includes('a + b + 1'));
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText('a + b', 'a + b + 1'))).toBe(true);
  await saved;
  // Observe beyond the 450ms save debounce: clicking the active tab must not
  // schedule an older retained snapshot, even if no further edit follows.
  const rollback = page.waitForRequest(request => request.url().endsWith('/rust-main') &&
    !request.postDataJSON()?.code?.includes('a + b + 1'), {timeout:1000}).then(() => true, () => false);
  await page.getByRole('button', {name:'Main.rs', exact:true}).click();
  expect(await rollback).toBe(false);
  // A following save must carry the actual edited buffer, not a retained prior visit.
  const next = page.waitForResponse(response => response.url().endsWith('/rust-main') && response.ok() && response.request().postDataJSON()?.code?.includes('a + b + 2'));
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText('a + b + 1', 'a + b + 2'))).toBe(true);
  await next;
  const backend = `http://${process.env.DEMO_BACKEND_HOST ?? '127.0.0.1'}:${process.env.DEMO_BACKEND_PORT ?? '7360'}`;
  const session = await (await request.get(backend + '/session')).json();
  expect(session.initialDoc).toContain('a + b + 2');
  expect(await page.evaluate(() => window.__leanDemo?.currentDoc())).toBe(session.initialDoc);
});

test("a rejected Rust handshake leaves its allocation releasable", async ({ request }) => {
  const backend = `http://${process.env.DEMO_BACKEND_HOST ?? '127.0.0.1'}:${process.env.DEMO_BACKEND_PORT ?? '7360'}`;
  const info = await (await request.post(backend + '/rust-session', {data:{key:'handshake-probe',code:'fn probe() {}'}})).json();
  const url = new URL(info.websocketUrl); url.protocol = 'http:';
  const rejected = await request.get(url.href, {headers:{Connection:'Upgrade', Upgrade:'websocket', 'Sec-WebSocket-Version':'13', 'Sec-WebSocket-Key':'invalid'}});
  expect(rejected.status()).toBe(400);
  expect((await request.delete(backend + '/rust-session?key=' + encodeURIComponent(info.key))).status()).toBe(204);
  await expect(readFile(new URL(info.documentUri))).rejects.toMatchObject({code:'ENOENT'});
});

test("overlapping lazy Rust opens create only one driver connection", async ({ page }) => {
  let attempts = 0, remaining = 0;
  page.on('websocket', socket => {
    if (socket.url().includes('rust-main-lsp')) {
      attempts++; remaining++;
      socket.on('close', () => { remaining--; });
    }
  });
  await page.addInitScript(() => {
    const Original = window.WebSocket;
    window.WebSocket = class extends Original {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (String(url).includes('rust-main-lsp')) {
          const add = this.addEventListener.bind(this);
          this.addEventListener = ((type: string, handler: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
            if (type === 'open') add(type, event => setTimeout(() => typeof handler === 'function' ? handler(event) : handler.handleEvent(event), 300), options);
            else add(type, handler, options);
          }) as typeof this.addEventListener;
        }
      }
    };
  });
  await page.goto('/');
  await expect(statusValue(page, 'status')).toHaveText('Ready');
  await page.getByRole('button', {name:'Main.rs',exact:true}).dblclick();
  await expect(statusValue(page, 'document')).toContainText('Main.rs');
  expect(attempts).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event("beforeunload")));
  await expect.poll(() => remaining).toBe(0);
});

test("a failed generation keeps its source receipt usable for a corrective save", async ({ page, request }) => {
  await page.route('**/session', async route => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({response,json:{...body,canRegenerate:true}});
  });
  await page.route('**/regenerate-rust-main', route => route.fulfill({status:500,body:'controlled generator failure'}));
  await page.goto('/?mode=rust');
  await expect(statusValue(page,'status')).toHaveText('Ready');
  const generated = page.waitForResponse(response => response.url().endsWith('/regenerate-rust-main'));
  await page.evaluate(() => {
    window.__leanDemo?.replaceCurrentText('a + b', 'a + b +');
    document.querySelector<HTMLButtonElement>('#regenerate-workspace')!.click();
  });
  await generated;
  await expect(page.locator('#events')).toContainText('controlled generator failure');
  const correction = page.waitForResponse(response => response.url().endsWith('/rust-main') && response.ok() && response.request().postDataJSON()?.code?.includes('a + b + 1'));
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText('a + b +', 'a + b + 1'))).toBe(true);
  await correction;
  const backend = `http://${process.env.DEMO_BACKEND_HOST ?? '127.0.0.1'}:${process.env.DEMO_BACKEND_PORT ?? '7360'}`;
  const persisted = await (await request.get(backend + '/session')).json();
  expect(persisted.initialDoc).toContain('a + b + 1');
});

test("invalid nested Rust edits preserve both editor buffers", async ({ page }) => {
  await page.goto('/?view=rendered');
  await expect(statusValue(page,'status')).toHaveText('Ready');
  await page.getByRole('button',{name:'Edit Rust',exact:true}).click();
  const inner = page.locator('.cm-embedded-block-inline .cm-content');
  await inner.click();
  const before = await page.evaluate(() => window.__leanDemo?.currentDoc());
  const innerBefore = await inner.innerText();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('\nfn delimiter() { let s = "-/"; }');
  await expect(page.locator('.cm-embedded-block-inline-status')).toContainText('break the Lean comment');
  expect(await page.evaluate(() => window.__leanDemo?.currentDoc())).toBe(before);
  expect(await inner.innerText()).toBe(innerBefore);
});

test("restoring saved text during an in-flight save still persists the current revision", async ({ page, request }) => {
  await page.goto('/?mode=rust');
  await expect(statusValue(page,'status')).toHaveText('Ready');
  await expect(page.locator('#events')).toContainText('Rust driver saved; Lean snippets refreshed.');
  let committed!: () => void, release!: () => void;
  const committedPromise = new Promise<void>(resolve => { committed = resolve; });
  const releasePromise = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/rust-main', async route => {
    const response = await route.fetch();
    if (route.request().postDataJSON()?.code?.includes('a + b + 1')) {
      committed(); await releasePromise;
    }
    await route.fulfill({response});
  });
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText('a + b', 'a + b + 1'))).toBe(true);
  await committedPromise;
  const restored = page.waitForResponse(response => response.url().endsWith('/rust-main') && response.ok() &&
    response.request().postDataJSON()?.code?.includes('a + b') && !response.request().postDataJSON()?.code?.includes('a + b + 1'));
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText('a + b + 1', 'a + b'))).toBe(true);
  release(); await restored;
  const backend = `http://${process.env.DEMO_BACKEND_HOST ?? '127.0.0.1'}:${process.env.DEMO_BACKEND_PORT ?? '7360'}`;
  const disk = await (await request.get(backend + '/session')).json();
  expect(disk.initialDoc).toBe(await page.evaluate(() => window.__leanDemo?.currentDoc()));
});

test("failed auto-generation does not suppress a newer authored snapshot", async ({page}) => {
  await page.route('**/session', async route => {
    const response = await route.fetch();
    await route.fulfill({response,json:{...await response.json(),canRegenerate:true}});
  });
  let firstStarted!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { firstStarted = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const attempts: string[] = [];
  await page.route('**/regenerate-rust-main', async route => {
    attempts.push(route.request().postDataJSON().code);
    if (attempts.length === 1) { firstStarted(); await held; }
    await route.fulfill({status:500,body:'controlled auto-generation failure'});
  });
  await page.goto('/?mode=rust');
  await expect(statusValue(page,'status')).toHaveText('Ready');
  await page.locator('#regeneration-mode button[data-mode="auto"]').click();
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText('a + b', 'a + b + 1'))).toBe(true);
  await started;
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText('a + b + 1', 'a + b + 2'))).toBe(true);
  release();
  await expect.poll(() => attempts.length).toBe(2);
  expect(attempts[0]).toContain('a + b + 1');
  expect(attempts[1]).toContain('a + b + 2');
  await expect(page.locator('#extraction-state')).toHaveText('Generation failed');
});

test("an edit after successful generation survives the delayed restart", async ({ page, request }) => {
  await page.route("**/session", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), canRegenerate: true } });
  });
  await page.route("**/regenerate-rust-main", async route => {
    const backend = new URL(route.request().url()).origin;
    const session = await request.get(backend + "/session");
    await route.fulfill({ json: await session.json() });
  });
  await page.goto("/?mode=rust");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await pauseDemoClock(page);
  await page.evaluate(() => {
    window.__leanDemo?.replaceCurrentText("a + b", "a + b + 1");
    document.querySelector<HTMLButtonElement>("#regenerate-workspace")!.click();
  });
  await expect(page.locator("#extraction-state")).toHaveText("Restarting");
  const save = page.waitForResponse(response => response.url().endsWith("/rust-main") &&
    response.ok() && response.request().postDataJSON().code.includes("a + b + 2"));
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a + b + 1", "a + b + 2"))).toBe(true);
  await page.clock.runFor(500);
  const saved = await save;
  const disk = await request.get(new URL("/session", saved.url()).href);
  expect((await disk.json()).initialDoc).toContain("a + b + 2");
  expect(await page.evaluate(() => window.__leanDemo?.currentDoc())).toContain("a + b + 2");
});

test("undoing a generated Rust edit stays stale until Lean reconnects to the recovered workspace", async ({ page, request }) => {
  let originalProjectionUri!: string;
  let activeProjectionUri!: string;
  let generatedFingerprint: string | undefined;
  const leanOpens: string[] = [];
  const leanWatchedUris: string[] = [];
  const generations: string[] = [];
  let releaseLeanRestart!: () => void;
  const leanRestart = new Promise<void>(resolve => { releaseLeanRestart = resolve; });
  let leanConnections = 0;
  await page.routeWebSocket(/\/lsp$/, route => {
    const reconnecting = ++leanConnections > 1;
    const server = route.connectToServer();
    route.onMessage(async message => {
      const rpc = JSON.parse(String(message));
      if (reconnecting && rpc.method === "initialize") await leanRestart;
      if (rpc.method === "textDocument/didOpen") leanOpens.push(rpc.params.textDocument.uri);
      if (rpc.method === "workspace/didChangeWatchedFiles") {
        for (const change of rpc.params.changes) leanWatchedUris.push(change.uri);
      }
      server.send(message);
    });
  });
  await page.route("**/session", async route => {
    const response = await route.fetch();
    const session = await response.json();
    originalProjectionUri ??= session.embeddedLeanDocumentUri;
    activeProjectionUri ??= originalProjectionUri;
    await route.fulfill({ response, json: {
      ...session, canRegenerate: true, embeddedLeanDocumentUri: activeProjectionUri,
      rustMainGeneratedFingerprint: generatedFingerprint,
    } });
  });
  await page.route("**/rust-main", async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    await route.fulfill({ response, json: { ...await response.json(), leanDocumentUri: activeProjectionUri } });
  });
  await page.route("**/regenerate-rust-main", async route => {
    const source = route.request().postDataJSON().code as string;
    generations.push(source);
    const changed = source.includes("a + b + 1");
    activeProjectionUri = changed
      ? originalProjectionUri.replace(/[^/]+$/, "GeneratedB.lean")
      : originalProjectionUri;
    generatedFingerprint = rustEmbeddedLeanHostFingerprint(source);
    const session = await (await request.get(new URL("/session", route.request().url()).href)).json();
    await route.fulfill({ json: {
      ...session, canRegenerate: true, embeddedLeanDocumentUri: activeProjectionUri,
      rustMainGeneratedFingerprint: generatedFingerprint,
    } });
  });

  await page.goto("/?mode=rust");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect(page.locator("#events")).toContainText("Rust driver saved; Lean snippets refreshed.");
  await expect.poll(() => leanOpens).toContain(originalProjectionUri);
  const a = await page.evaluate(() => window.__leanDemo?.currentDoc());
  await pauseDemoClock(page);
  const regenerate = page.locator("#regenerate-workspace");
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a + b", "a + b + 1"))).toBe(true);
  await regenerate.click();
  await expect(page.locator("#extraction-state")).toHaveText("Restarting");
  const bProjection = activeProjectionUri;
  expect(bProjection).not.toBe(originalProjectionUri);
  const priorOpens = leanOpens.filter(uri => uri === originalProjectionUri).length;
  expect(await page.evaluate(() => window.__leanDemo?.undo())).toBe(true);
  const savedA = page.waitForResponse(response => response.url().endsWith("/rust-main") &&
    response.ok() && response.request().postDataJSON().code === a);
  await page.clock.runFor(500);
  expect((await (await savedA).json()).leanDocumentUri).toBe(bProjection);
  expect(await page.evaluate(() => window.__leanDemo?.currentDoc())).toBe(a);
  await expect(page.locator("#extraction-state")).toHaveText("Stale");
  await expect(regenerate).toBeEnabled();
  expect(leanOpens.filter(uri => uri === originalProjectionUri)).toHaveLength(priorOpens);
  expect(leanWatchedUris).not.toContain(bProjection);

  await regenerate.click();
  await expect(page.locator("#extraction-state")).toHaveText("Restarting");
  await page.clock.runFor(250);
  await page.clock.resume();
  try {
    await expect.poll(() => leanConnections).toBe(2);
    await expect(page.locator("#extraction-state")).toHaveText("Checking");
  } finally {
    releaseLeanRestart();
  }
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await expect.poll(() => leanOpens.filter(uri => uri === originalProjectionUri).length).toBeGreaterThan(priorOpens);
  await expect(page.locator("#extraction-state")).toHaveText("Fresh");
  await expect(regenerate).toBeDisabled();
  expect(generations).toHaveLength(2);
  expect(generations[1]).toBe(a);
  expect(await page.evaluate(() => window.__leanDemo?.currentDoc())).toBe(a);
});

test("Rust startup failure retires Lean before completing the retry", async ({ page }) => {
  let leanStarts = 0;
  let leanLive = 0;
  let rustStarts = 0;
  page.on("websocket", socket => {
    if (!socket.url().endsWith("/lsp")) return;
    leanStarts++;
    leanLive++;
    socket.on("close", () => { leanLive--; });
  });
  await page.routeWebSocket(/\/rust-main-lsp$/, route => {
    if (++rustStarts !== 1) {
      route.connectToServer();
      return;
    }
    route.onMessage(message => {
      const rpc = JSON.parse(String(message));
      if (rpc.method === "initialize") {
        route.send(JSON.stringify({ jsonrpc: "2.0", id: rpc.id,
          error: { code: -32603, message: "injected Rust startup failure" } }));
      }
    });
  });
  await page.goto("/?mode=rust");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  expect(rustStarts).toBe(2);
  expect(leanStarts).toBe(2);
  await expect.poll(() => leanLive).toBe(1);
});

test("regeneration persists a newer edit when a tab switch abandons generation", async ({ page, request }) => {
  await page.route("**/session", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), canRegenerate: true } });
  });
  let release!: () => void;
  let committed!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const firstCommitted = new Promise<void>(resolve => { committed = resolve; });
  await page.route("**/rust-main", async route => {
    const response = await route.fetch();
    if (route.request().postDataJSON().code.includes("a + b + 1")) {
      committed();
      await held;
    }
    await route.fulfill({ response });
  });
  let generations = 0;
  await page.route("**/regenerate-rust-main", route => {
    generations++;
    return route.fulfill({ status: 500, body: "unexpected generation after leaving Rust" });
  });
  await page.goto("/?mode=rust");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  expect(await page.evaluate(() => window.__leanDemo?.replaceCurrentText("a + b", "a + b + 1"))).toBe(true);
  await firstCommitted;
  try {
    await page.evaluate(() => {
      window.__leanDemo?.replaceCurrentText("a + b + 1", "a + b + 2");
      document.querySelector<HTMLButtonElement>("#regenerate-workspace")!.click();
    });
    await expect(page.locator("#regenerate-workspace")).toHaveText("Regenerating");
    await page.getByRole("button", { name: "Helper.lean", exact: true }).click();
    await expect(statusValue(page, "document")).toContainText("Helper.lean");
    const save = page.waitForResponse(response => response.url().endsWith("/rust-main") &&
      response.ok() && response.request().postDataJSON().code.includes("a + b + 2"));
    release();
    const saved = await save;
    const disk = await request.get(new URL("/session", saved.url()).href);
    expect((await disk.json()).initialDoc).toContain("a + b + 2");
    expect(generations).toBe(0);
  } finally { release(); }
});

test("automatic regeneration suppresses a failed source snapshot until the next edit", async ({ page }) => {
  await page.route("**/session", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), canRegenerate: true } });
  });
  await page.route("**/rust-main", route => route.request().postDataJSON().code.includes("a + b +")
    ? route.fulfill({ status: 409, body: "injected source save conflict" }) : route.continue());
  let regenerations = 0;
  await page.route("**/regenerate-rust-main", route => {
    regenerations++;
    return route.fulfill({ status: 500 });
  });
  await page.goto("/?mode=rust");
  await expect(statusValue(page, "status")).toHaveText("Ready");
  await pauseDemoClock(page);
  await page.locator('#regeneration-mode button[data-mode="auto"]').click();
  const attempts: string[] = [];
  page.on("request", request => {
    if (request.url().endsWith("/rust-main")) attempts.push(request.postDataJSON().code);
  });
  const edit = (from: string, to: string) => page.evaluate(([from, to]) =>
    window.__leanDemo?.replaceCurrentText(from!, to!), [from, to]);
  expect(await edit("a + b", "a + b + 1")).toBe(true);
  await page.clock.runFor(1500);
  await expect(page.locator("#extraction-state")).toHaveText("Generation failed");
  const first = attempts.filter(code => code.includes("a + b + 1")).length;
  expect(first).toBe(2); // Debounced autosave and the source save in the generation attempt.
  await page.clock.runFor(6000);
  expect(attempts.filter(code => code.includes("a + b + 1"))).toHaveLength(first);
  expect(await edit("a + b + 1", "a + b + 2")).toBe(true);
  await page.clock.runFor(1500);
  await expect.poll(() => attempts.filter(code => code.includes("a + b + 2")).length).toBe(2);
  expect(regenerations).toBe(0);
});
