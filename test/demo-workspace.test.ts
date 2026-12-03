import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { computeAnnealGenerationInfo, registerAnnealGeneration } from "../demo/externalGeneration.mjs";
import { createDemoWorkspace, type DemoWorkspace } from "../demo/server/demoWorkspace.mjs";

const tempDirs: string[] = [];

async function createFixture(): Promise<{ demoDir: string; workspace: DemoWorkspace }> {
  const demoDir = await mkdtemp(join(tmpdir(), "lean-mirror-demo-"));
  tempDirs.push(demoDir);
  const workspaceDir = join(demoDir, "workspace");
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(join(workspaceDir, "Main.rs"), "fn main() {}\n", "utf8");
  await writeFile(join(workspaceDir, "Main.lean"), "import Helper\n", "utf8");
  await writeFile(join(workspaceDir, "Helper.lean"), "def helperValue := 1\n", "utf8");
  await writeFile(join(workspaceDir, "AeneasDemo.lean"), "def bump (x : Nat) := x + 1\n", "utf8");
  await writeFile(join(workspaceDir, "RustSnippets.lean"), "import Helper\n", "utf8");
  await writeFile(
    join(workspaceDir, "lakefile.toml"),
    [
      'name = "lean_mirror_demo_test"',
      'version = "0.1.0"',
      'defaultTargets = ["Helper"]',
      "",
      "[[lean_lib]]",
      'name = "Helper"',
      "",
      "[[lean_lib]]",
      'name = "RustSnippets"',
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(workspaceDir, "lean-toolchain"),
    await readFile(join(process.cwd(), "demo", "workspace", "lean-toolchain"), "utf8"),
    "utf8",
  );
  return { demoDir, workspace: createDemoWorkspace(demoDir) };
}

async function createExternalFixture(): Promise<{
  annealRoot: string;
  demoDir: string;
  rustPath: string;
  workspace: DemoWorkspace;
}> {
  const demoDir = await mkdtemp(join(tmpdir(), "lean-mirror-demo-"));
  tempDirs.push(demoDir);
  const checkoutRoot = join(demoDir, "zerocopy");
  const annealRoot = join(checkoutRoot, "anneal");
  const rustPath = join(annealRoot, "examples", "linked_list.rs");
  const leanRoot = join(demoDir, "lean-root");
  await mkdir(join(annealRoot, "examples"), { recursive: true });
  await mkdir(join(leanRoot, "generated"), { recursive: true });
  await writeFile(
    join(annealRoot, "Cargo.toml"),
    [
      "[package]",
      'name = "cargo-anneal"',
      'version = "0.1.0"',
      'edition = "2021"',
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(rustPath, "pub fn demo() {}\n", "utf8");
  const workspace = createDemoWorkspace(demoDir, {
    env: {
      ...process.env,
      LEAN_DEMO_ANNEAL_MANIFEST: join(annealRoot, "Cargo.toml"),
      LEAN_DEMO_EXAMPLE_PRESETS: "",
      LEAN_DEMO_LEAN_ROOT: leanRoot,
      LEAN_DEMO_RUST_FILE: "anneal/examples/linked_list.rs",
      LEAN_DEMO_RUST_ROOT: checkoutRoot,
      LEAN_DEMO_SKIP_LEAN_BUILD: "1",
    },
  });
  await workspace.prepare();
  return { annealRoot, demoDir, rustPath, workspace };
}

async function createFakeLeanRoot(leanRoot: string): Promise<void> {
  await mkdir(join(leanRoot, "generated"), { recursive: true });
  await writeFile(join(leanRoot, "lakefile.lean"), "import Lake\nopen Lake DSL\npackage Generated\n", "utf8");
  await writeFile(join(leanRoot, "lean-toolchain"), "leanprover/lean4:nightly\n", "utf8");
}

async function registerFakeGeneration(options: {
  annealArgs: string[];
  rustPath: string;
  targetManifestPath: string;
  targetRoot: string;
  toolManifestPath: string;
}): Promise<void> {
  const info = await computeAnnealGenerationInfo({
    annealArgs: options.annealArgs,
    annealToolchainDir: process.env.ANNEAL_TOOLCHAIN_DIR,
    cargoHome: process.env.CARGO_HOME,
    rustRelativePath: relative(options.targetRoot, options.rustPath),
    rustSourcePath: options.rustPath,
    targetManifestPath: options.targetManifestPath,
    toolManifestPath: options.toolManifestPath,
    xdgCacheHome: process.env.XDG_CACHE_HOME,
  });
  const leanRoot = join(info.targetDir, info.key, "lean");
  await createFakeLeanRoot(leanRoot);
  await registerAnnealGeneration(info, leanRoot);
}

async function createSwitchableExternalFixture(identicalSources = false) {
  const demoDir = await mkdtemp(join(tmpdir(), "lean-mirror-demo-"));
  tempDirs.push(demoDir);
  const checkoutRoot = join(demoDir, "zerocopy");
  const annealRoot = join(checkoutRoot, "anneal");
  const toolRoot = join(demoDir, "anneal-tool");
  const targetManifestPath = join(annealRoot, "Cargo.toml");
  const toolManifestPath = join(toolRoot, "Cargo.toml");
  const examples = [
    {
      annealArgs: ["--example", "first"],
      id: "first",
      label: "first.rs",
      rustFile: "anneal/examples/first.rs",
      summary: "",
    },
    {
      annealArgs: ["--example", "second"],
      id: "second",
      label: "second.rs",
      rustFile: "anneal/examples/second.rs",
      summary: "",
    },
  ];

  await mkdir(join(annealRoot, "examples"), { recursive: true });
  await mkdir(toolRoot, { recursive: true });
  await writeFile(targetManifestPath, "[package]\nname = \"demo-target\"\nversion = \"0.1.0\"\n", "utf8");
  await writeFile(toolManifestPath, "[package]\nname = \"cargo-anneal\"\nversion = \"0.1.0\"\n", "utf8");

  for (const example of examples) {
    const rustPath = join(checkoutRoot, example.rustFile);
    await writeFile(rustPath, identicalSources ? "pub fn identical() {}\n" : `pub fn ${example.id}() {}\n`, "utf8");
  }
  for (const example of examples) {
    const rustPath = join(checkoutRoot, example.rustFile);
    await registerFakeGeneration({
      annealArgs: example.annealArgs,
      rustPath,
      targetManifestPath,
      targetRoot: annealRoot,
      toolManifestPath,
    });
  }

  const workspace = createDemoWorkspace(demoDir, {
    env: {
      ...process.env,
      LEAN_DEMO_ANNEAL_MANIFEST: targetManifestPath,
      LEAN_DEMO_ANNEAL_TOOL_MANIFEST: toolManifestPath,
      LEAN_DEMO_EXAMPLE_PRESETS: JSON.stringify(examples),
      LEAN_DEMO_PROJECT: "Configured external project",
      LEAN_DEMO_RUST_FILE: "anneal/examples/first.rs",
      LEAN_DEMO_RUST_ROOT: checkoutRoot,
      LEAN_DEMO_SKIP_LEAN_BUILD: "1",
      LEAN_DEMO_SUMMARY: "Configured external summary",
      LEAN_DEMO_TITLE: "Configured external title",
    },
  });
  await workspace.prepare();
  return { workspace, annealRoot, targetManifestPath, toolManifestPath };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("demo workspace backend", () => {
  it("reports preparation status", async () => {
    const { workspace } = await createFixture();

    expect(workspace.readPreparationStatus().phase).toBe("idle");
    await workspace.prepare();
    const status = workspace.readPreparationStatus();
    const session = await workspace.readSession({
      rustMainWebsocketUrl: "ws://127.0.0.1:7357/rust-main-lsp",
      websocketUrl: "ws://127.0.0.1:7357/lsp",
    });

    expect(status.phase).toBe("ready");
    expect(status.message).toBe("Demo workspace ready.");
    expect(session.preparationStatus).toEqual(status);
  }, 30_000);

  it("builds session metadata from the workspace files", async () => {
    const { workspace } = await createFixture();

    const session = await workspace.readSession({
      rustMainWebsocketUrl: "ws://127.0.0.1:7357/rust-main-lsp",
      websocketUrl: "ws://127.0.0.1:7357/lsp",
    });

    expect(session.initialDoc).toBe("fn main() {}\n");
    expect(session.documentUri).toBe(workspace.uris.rustMainUri);
    expect(session.embeddedLeanDocumentUri).toBe(workspace.uris.embeddedLeanUri);
    expect(session.documents).toEqual([
      workspace.uris.rustMainUri,
      workspace.uris.embeddedLeanUri,
      workspace.uris.documentUri,
      workspace.uris.helperUri,
      new URL("AeneasDemo.lean", workspace.uris.documentUri).href,
    ]);
  });

  it("creates Rust block sessions and ignores stale block updates", async () => {
    const { workspace } = await createFixture();
    const session = await workspace.createRustBlockSession("Rust Demo Widget", "pub fn old() {}\n");

    expect(session.slug).toMatch(/^rust-demo-widget-/);
    expect(await readFile(session.documentPath, "utf8")).toBe("pub fn old() {}\n");

    await Promise.all([
      workspace.updateRustBlockDocument(session.key, "pub fn stale() {}\n", 1),
      workspace.updateRustBlockDocument(session.key, "pub fn fresh() {}\n", 2),
    ]);

    expect(await readFile(session.documentPath, "utf8")).toBe("pub fn fresh() {}\n");
    const replacement = await workspace.createRustBlockSession("Rust Demo Widget", "pub fn fresh() {}\n");
    expect(replacement.key).not.toBe(session.key);
    expect(await workspace.updateRustBlockDocument(replacement.key, "pub fn edited() {}\n", 1)).toBe(true);
    await workspace.updateRustBlockDocument(session.key, "pub fn retired() {}\n", 3);
    expect(await readFile(replacement.documentPath, "utf8")).toBe("pub fn edited() {}\n");
  });

  it("updates the Rust driver and generated Lean snippet document", async () => {
    const { workspace } = await createFixture();

    const diskRevision = createHash("sha256").update("fn main() {}\n").digest("hex");
    const result = await workspace.updateRustMainDocument({
      diskRevision,
      code: "fn changed() {}\n",

      revision: 12,
      uri: workspace.uris.rustMainUri,
    });

    expect(result).toEqual({
      diskRevision: createHash("sha256").update("fn changed() {}\n").digest("hex"),
      leanDocumentUri: workspace.uris.embeddedLeanUri,
      revision: 12,
    });
    expect(await readFile(workspace.paths.rustMainPath, "utf8")).toBe("fn changed() {}\n");
    expect(await workspace.readDocument(workspace.uris.embeddedLeanUri)).toBe("\n");
    await expect(workspace.updateRustMainDocument({
      diskRevision, code: "fn stale() {}\n",
      revision: 11, uri: workspace.uris.rustMainUri,
    })).rejects.toMatchObject({ code: "ERR_LEAN_DOCUMENT_CONFLICT" });
    expect(await readFile(workspace.paths.rustMainPath, "utf8")).toBe("fn changed() {}\n");

  });

  it("refreshes the embedded Lean document from Rust comments during preparation", async () => {
    const { workspace } = await createFixture();
    await writeFile(
      workspace.paths.rustMainPath,
      [
        "fn main() {}",
        "",
        "/// ```lean demo-check",
        "/// #check Nat.pred",
        "/// ```",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(join(workspace.paths.workspaceDir, "RustSnippets.lean"), "#check stale\n", "utf8");

    await workspace.prepare();

    const embeddedLean = await workspace.readDocument(workspace.uris.embeddedLeanUri);
    expect(embeddedLean).toContain("#check Nat.pred");
    expect(embeddedLean).not.toContain("#check stale");
  });

  it("rejects document reads outside the demo workspace", async () => {
    const { demoDir, workspace } = await createFixture();
    const outsideUri = pathToFileURL(join(demoDir, "outside.lean")).toString();

    await expect(workspace.readDocument(outsideUri)).rejects.toMatchObject({
      code: "ERR_DEMO_DOCUMENT_OUTSIDE_WORKSPACE",
    });
  });

  it("roots external Rust sessions at the manifest package containing the selected file", async () => {
    const { annealRoot, rustPath, workspace } = await createExternalFixture();
    const session = await workspace.readSession({
      rustMainWebsocketUrl: "ws://127.0.0.1:7357/rust-main-lsp",
      websocketUrl: "ws://127.0.0.1:7357/lsp",
    });

    expect(workspace.paths.rustWorkspaceDir).toBe(annealRoot);
    expect(session.documentUri).toBe(pathToFileURL(rustPath).toString());
    expect(session.rustRootUri).toBe(pathToFileURL(annealRoot).toString());
    expect(await workspace.readDocument(session.documentUri)).toBe("pub fn demo() {}\n");
  });

  it("reports ready status after switching external examples", async () => {
    const { workspace } = await createSwitchableExternalFixture();

    await workspace.switchExample("second");
    const status = workspace.readPreparationStatus();
    const session = await workspace.readSession({
      rustMainWebsocketUrl: "ws://127.0.0.1:7357/rust-main-lsp",
      websocketUrl: "ws://127.0.0.1:7357/lsp",
    });

    expect(status.phase).toBe("ready");
    expect(status.message).toBe("second.rs ready.");
    expect(session.activeExampleId).toBe("second");
    expect(session.demoProject).toBe("Configured external project");
    expect(session.demoSummary).toBe("Configured external summary");
    expect(session.demoTitle).toBe("Configured external title");
    expect(session.preparationStatus?.phase).toBe("ready");
  });
});


it("releases isolated Rust workspaces and rejects retired saves", async () => {
  const { workspace } = await createFixture();
  const info = await workspace.createRustBlockSession("rust:probe", "fn probe() {}");
  const lease = workspace.acquireRustBlockSession(info.slug)!;
  expect(workspace.acquireRustBlockSession(info.slug)).toBeNull();
  await workspace.releaseRustBlockSession(info.key);
  expect(await workspace.updateRustBlockDocument(info.key, "stale", 2)).toBe(false);
  await lease.release();
  await expect(readFile(info.documentPath)).rejects.toMatchObject({ code: "ENOENT" });
  await workspace.releaseRustBlockSession(info.key);
});

it("acknowledges committed source even when its Lean projection cannot be written", async () => {
  const { workspace } = await createFixture();
  const urls = { websocketUrl: 'ws://lean', rustMainWebsocketUrl: 'ws://rust' };
  const initial = await workspace.readSession(urls);
  const leanPath = new URL(workspace.uris.embeddedLeanUri);
  await rm(leanPath);
  await mkdir(leanPath);
  const first = await workspace.updateRustMainDocument({ uri: workspace.uris.rustMainUri,
    code: 'pub fn invalid(\n', diskRevision: initial.rustMainDiskRevision!, revision: 1 });
  expect(first.projectionError).toBeTruthy();
  expect(await readFile(workspace.paths.rustMainPath, 'utf8')).toBe('pub fn invalid(\n');
  const corrected = await workspace.updateRustMainDocument({ uri: workspace.uris.rustMainUri,
    code: 'pub fn corrected() {}\n', diskRevision: first.diskRevision, revision: 2 });
  expect(corrected.diskRevision).not.toBe(first.diskRevision);
  await expect(workspace.updateRustMainDocument({ uri: workspace.uris.rustMainUri,
    code: 'other writer', diskRevision: first.diskRevision, revision: 3 })).rejects.toMatchObject({ code: 'ERR_LEAN_DOCUMENT_CONFLICT' });
});

it("failed regeneration cannot consume an unknown source revision", async () => {
  const { workspace } = await createSwitchableExternalFixture();
  const urls = {websocketUrl:'ws://lean',rustMainWebsocketUrl:'ws://rust'};
  const initial = await workspace.readSession(urls);
  const invalid = 'pub fn invalid(\n';
  await expect(workspace.regenerateRustMainDocument({uri:workspace.uris.rustMainUri,code:invalid,
    diskRevision:initial.rustMainDiskRevision!,revision:1},urls)).rejects.toMatchObject({code:'ERR_LEAN_DOCUMENT_CONFLICT'});
  expect(await readFile(workspace.paths.rustMainPath,'utf8')).toBe(initial.initialDoc);
  const committed = await workspace.updateRustMainDocument({uri:workspace.uris.rustMainUri,code:invalid,
    diskRevision:initial.rustMainDiskRevision!,revision:2});
  // The fixture generator has no executable target: changed-source generation fails deterministically.
  await expect(workspace.regenerateRustMainDocument({uri:workspace.uris.rustMainUri,code:invalid,
    diskRevision:committed.diskRevision,revision:2},urls)).rejects.toThrow();
  const corrected = await workspace.updateRustMainDocument({uri:workspace.uris.rustMainUri,code:'pub fn corrected() {}\n',
    diskRevision:committed.diskRevision,revision:3});
  expect(corrected.diskRevision).not.toBe(committed.diskRevision);
  expect(await readFile(workspace.paths.rustMainPath,'utf8')).toBe('pub fn corrected() {}\n');
}, 30000);

it("validates a queued save after an external example switch even when disk hashes match", async () => {
  const { workspace } = await createSwitchableExternalFixture(true);
  const urls = { websocketUrl: "ws://lean", rustMainWebsocketUrl: "ws://rust" };
  const first = await workspace.readSession(urls);
  const switching = workspace.switchExample("second");
  const save = workspace.updateRustMainDocument({
    uri: first.rustMainDocumentUri!,
    code: "pub fn changed() {}\n",
    diskRevision: first.rustMainDiskRevision!,
    revision: 1,
  });
  await Promise.all([
    switching,
    expect(save).rejects.toMatchObject({ code: "ERR_LEAN_DOCUMENT_CONFLICT" }),
  ]);
  const second = await workspace.readSession(urls);
  expect(second.rustMainDocumentUri).not.toBe(first.rustMainDocumentUri);
  expect(second.rustMainDiskRevision).toBe(first.rustMainDiskRevision);
  expect(second.initialDoc).toBe(first.initialDoc);
  expect(await readFile(new URL(first.rustMainDocumentUri!), "utf8")).toBe(first.initialDoc);
});

it("reads one workspace generation while switching external examples", async () => {
  const { workspace } = await createSwitchableExternalFixture();
  const urls = { websocketUrl: "ws://lean", rustMainWebsocketUrl: "ws://rust" };

  const before = workspace.readSession(urls);
  const switching = workspace.switchExample("second");
  const after = workspace.readSession(urls);
  const [first, , second] = await Promise.all([before, switching, after]);

  for (const [session, id] of [[first, "first"], [second, "second"]] as const) {
    const source = `pub fn ${id}() {}\n`;
    expect(session.activeExampleId).toBe(id);
    expect(session.documentUri).toMatch(new RegExp(`/${id}\\.rs$`));
    expect(session.rustMainDocumentUri).toBe(session.documentUri);
    expect(session.initialDoc).toBe(source);
    expect(session.rustMainDiskRevision).toBe(createHash("sha256").update(source).digest("hex"));
    expect(session.rustMainGeneratedFingerprint).toBe(source);
  }
  expect(second.embeddedLeanDocumentUri).not.toBe(first.embeddedLeanDocumentUri);
});

it("reports the generated fingerprint and projection URI after restoring earlier Rust source", async () => {
  const { workspace, annealRoot, targetManifestPath, toolManifestPath } = await createSwitchableExternalFixture();
  const urls = { websocketUrl: "ws://lean", rustMainWebsocketUrl: "ws://rust" };
  const initial = await workspace.readSession(urls);
  const uri = initial.rustMainDocumentUri!;
  const changedSource = "pub fn changed() {}\n";
  const changed = await workspace.updateRustMainDocument({
    uri, code: changedSource, diskRevision: initial.rustMainDiskRevision!, revision: 1,
  });
  await registerFakeGeneration({
    annealArgs: ["--example", "first"],
    rustPath: workspace.paths.rustMainPath,
    targetManifestPath,
    targetRoot: annealRoot,
    toolManifestPath,
  });
  const generated = await workspace.regenerateRustMainDocument({
    uri, code: changedSource, diskRevision: changed.diskRevision, revision: 1,
  }, urls);
  expect(generated.embeddedLeanDocumentUri).not.toBe(initial.embeddedLeanDocumentUri);
  expect(generated.rustMainGeneratedFingerprint).toBe(changedSource);

  const restored = await workspace.updateRustMainDocument({
    uri, code: initial.initialDoc, diskRevision: generated.rustMainDiskRevision!, revision: 2,
  });
  const session = await workspace.readSession(urls);
  expect(restored.leanDocumentUri).toBe(generated.embeddedLeanDocumentUri);
  expect(session.embeddedLeanDocumentUri).toBe(generated.embeddedLeanDocumentUri);
  expect(session.rustMainGeneratedFingerprint).toBe(changedSource);
  expect(session.initialDoc).toBe(initial.initialDoc);

  const recovered = await workspace.regenerateRustMainDocument({
    uri, code: initial.initialDoc, diskRevision: restored.diskRevision, revision: 2,
  }, urls);
  expect(recovered.embeddedLeanDocumentUri).toBe(initial.embeddedLeanDocumentUri);
  expect(recovered.rustMainGeneratedFingerprint).toBe(initial.initialDoc);
});

it("reserves Rust workspace slots before allocation and releases them after removal", async () => {
  const { demoDir } = await createFixture();
  const workspace = createDemoWorkspace(demoDir, { maxRustBlockSessions: 1 });
  const first = workspace.createRustBlockSession("first".repeat(256), "fn first() {}");
  await expect(workspace.createRustBlockSession("second", "fn second() {}"))
    .rejects.toMatchObject({ code: "ERR_RUST_SESSION_CAPACITY" });
  await workspace.releaseRustBlockSession((await first).key);
  const second = await workspace.createRustBlockSession("second", "fn second() {}");
  await workspace.releaseRustBlockSession(second.key);
});

it("always returns a Promise<boolean> when updating missing or retired Rust sessions", async () => {
  const { demoDir } = await createFixture();
  const workspace = createDemoWorkspace(demoDir);
  const missing = workspace.updateRustBlockDocument("missing-session", "fn a() {}", 1);
  expect(missing).toBeInstanceOf(Promise);
  await expect(missing).resolves.toBe(false);

  const session = await workspace.createRustBlockSession("retire-me", "fn b() {}");
  await workspace.releaseRustBlockSession(session.key);
  const retired = workspace.updateRustBlockDocument(session.key, "fn c() {}", 2);
  expect(retired).toBeInstanceOf(Promise);
  await expect(retired).resolves.toBe(false);
});
