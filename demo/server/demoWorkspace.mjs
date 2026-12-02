import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  computeAnnealGenerationInfo,
  findReusableAnnealGeneration,
  hasBuiltLeanArtifacts,
  markAnnealGenerationBuilt,
  registerAnnealGeneration,
} from "../externalGeneration.mjs";
import { ensureEmbeddedLeanArtifacts, buildEmbeddedLeanDocumentFromSource } from "./embeddedLeanDocument.mjs";
import { createLeanDocumentStore } from "./leanDocuments.mjs";
import {
  parseExternalAnnealArgs,
  resolveExternalExamplePresets,
  resolveInitialExternalExampleId,
} from "./externalExamples.mjs";

const annealGenerateMaxBuffer = 50 * 1024 * 1024;

export function createDemoWorkspace(demoDir, options = {}) {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const defaultWorkspaceDir = join(demoDir, "workspace");
  const defaultRustBlocksDir = join(demoDir, "rust-blocks");
  const externalRustRoot = env.LEAN_DEMO_RUST_ROOT;
  const initialExternalRustFile = env.LEAN_DEMO_RUST_FILE;
  const externalLeanRoot = env.LEAN_DEMO_LEAN_ROOT;
  const externalAnnealTargetManifest = env.LEAN_DEMO_ANNEAL_MANIFEST;
  const externalAnnealToolManifest =
    env.LEAN_DEMO_ANNEAL_TOOL_MANIFEST ??
    (externalRustRoot ? join(resolvePath(cwd, externalRustRoot), "anneal", "Cargo.toml") : undefined);
  const defaultExternalAnnealArgs = parseExternalAnnealArgs(env.LEAN_DEMO_ANNEAL_ARGS);
  const externalMode = Boolean(
    externalRustRoot || initialExternalRustFile || externalLeanRoot || externalAnnealTargetManifest,
  );
  const skipExternalLeanBuild = env.LEAN_DEMO_SKIP_LEAN_BUILD === "1";
  const externalExamplePresets = resolveExternalExamplePresets({
    defaultExternalAnnealArgs,
    env,
  });
  let activeExternalExampleId = resolveInitialExternalExampleId({
    externalExamplePresets,
    initialExternalRustFile,
    env,
  });

  let workspaceDir = defaultWorkspaceDir;
  let rustWorkspaceDir = defaultWorkspaceDir;
  let rustSourceRootDir = defaultWorkspaceDir;
  const rustBlocksDir = defaultRustBlocksDir;
  let documentPath = join(defaultWorkspaceDir, "Main.lean");
  let rustMainPath = join(defaultWorkspaceDir, "Main.rs");
  let helperPath = join(defaultWorkspaceDir, "Helper.lean");
  let embeddedLeanPath = join(defaultWorkspaceDir, "RustSnippets.lean");
  let rootUri = "";
  let rustRootUri = "";
  let documentUri = "";
  let rustMainUri = "";
  let helperUri = "";
  let embeddedLeanUri = "";
  let documents = [];
  let documentLanguageIds = {};
  let embeddedLeanDefaultImports = [];
  let embeddedLeanPreamble = [];
  let embeddedLeanPostamble = [];
  let rustMainGeneratedFingerprint;
  let allowedDocumentRoots = [];
  let rustMainUpdateQueue = Promise.resolve();
  let preparationStatus = createPreparationStatus("idle", "Waiting to prepare demo workspace.");
  const rustBlockUpdateStates = new Map();
  const rustSessions = new Map();
  async function releaseRustBlockSession(key) {
    const entry = rustSessions.get(key);
    if (!entry) return;
    entry.retired = true;
    if (entry.active) return;
    if (!entry.releasePromise) {
      clearTimeout(entry.expiry);
      entry.releasePromise = (async () => {
        await rustBlockUpdateStates.get(key)?.queue;
        await rm(entry.rootPath, { recursive: true, force: true });
        rustBlockUpdateStates.delete(key);
        rustSessions.delete(key);
      })().catch(error => {
        entry.releasePromise = null;
        throw error;
      });
    }
    await entry.releasePromise;
  }
  function acquireRustBlockSession(slug) {
    const entry = [...rustSessions.values()].find(entry => entry.slug === slug);
    if (!entry || !entry.expiry || entry.retired || entry.active) return null;
    clearTimeout(entry.expiry);
    entry.active = true;
    return { ...entry, release: async () => { entry.active = false; await releaseRustBlockSession(entry.key); } };
  }

  const rustSourceStores = new Map();
  function rustSourceStore() {
    let store = rustSourceStores.get(rustMainPath);
    if (!store) {
      store = createLeanDocumentStore([rustMainPath]);
      rustSourceStores.set(rustMainPath, store);
    }
    return store;
  }

  function setPreparationStatus(phase, message, detail) {
    preparationStatus = createPreparationStatus(phase, message, detail);
    options.onStatusChange?.(preparationStatus);
  }

  function activeExternalExample() {
    if (!activeExternalExampleId) {
      return null;
    }
    return externalExamplePresets.find((entry) => entry.id === activeExternalExampleId) ?? null;
  }

  function activeExternalRustFile() {
    return activeExternalExample()?.rustFile ?? initialExternalRustFile;
  }

  function activeExternalAnnealArgs() {
    return activeExternalExample()?.annealArgs ?? defaultExternalAnnealArgs;
  }

  function demoDescriptor() {
    if (externalMode) {
      const active = activeExternalExample();
      return {
        activeExampleId: active?.id,
        activeExampleLabel: active?.label ?? (activeExternalRustFile()?.split("/").at(-1) ?? "External Rust file"),
        demoProject: env.LEAN_DEMO_PROJECT ?? "External Anneal / Lean 4 / CodeMirror 6",
        demoSummary: env.LEAN_DEMO_SUMMARY ??
          "This demo mirrors Lean doc-comment snippets embedded in Rust into a hidden Lean file and checks them against an external Anneal-generated Lean workspace.",
        demoTitle: env.LEAN_DEMO_TITLE ?? "External Anneal Embedded Lean Demo",
      };
    }
    return {
      activeExampleId: undefined,
      activeExampleLabel: "Default workspace",
      demoProject: "Lean 4 + CodeMirror 6",
      demoSummary:
        "A Rust docstring beside its hand-authored Aeneas-style Lean translation and checked proof. This is a static mock-up: Rust edits do not regenerate Lean.",
      demoTitle: "Rust and Lean: an Aeneas mock-up",
    };
  }

  function refreshSessionPaths() {
    rootUri = pathToFileURL(workspaceDir).toString();
    rustRootUri = pathToFileURL(rustWorkspaceDir).toString();
    documentUri = pathToFileURL(documentPath).toString();
    rustMainUri = pathToFileURL(rustMainPath).toString();
    helperUri = pathToFileURL(helperPath).toString();
    embeddedLeanUri = pathToFileURL(embeddedLeanPath).toString();

    const documentMap = new Map([
      [rustMainUri, "rust"],
      [embeddedLeanUri, "lean4"],
    ]);
    if (!externalMode) {
      documentMap.set(documentUri, "lean4");
      documentMap.set(helperUri, "lean4");
      documentMap.set(pathToFileURL(join(defaultWorkspaceDir, "AeneasDemo.lean")).toString(), "lean4");
    }
    documents = [...documentMap.keys()];
    documentLanguageIds = Object.fromEntries(documentMap);
    allowedDocumentRoots = [...new Set([rustSourceRootDir, rustWorkspaceDir, workspaceDir, defaultWorkspaceDir])];
  }

  refreshSessionPaths();

  function rustBlockPaths(key) {
    const slug = slugify(key);
    const rootPath = join(rustBlocksDir, slug);
    const documentPath = join(rootPath, "src", "lib.rs");
    return { documentPath, rootPath, slug };
  }

  async function ensureRustBlockWorkspace(key, code) {
    if (rustSessions.size >= (options.maxRustBlockSessions ?? 8)) {
      throw Object.assign(new Error("Too many allocated Rust sessions."), { code: "ERR_RUST_SESSION_CAPACITY" });
    }
    // Reserve a slot before any filesystem work. Active sessions and pending
    // allocations share the same capacity until their workspaces are removed.
    key = `${slugify(key).slice(0, 64)}:${randomUUID()}`;
    const { documentPath, rootPath, slug } = rustBlockPaths(key);
    /** @type {{ key: string; slug: string; rootPath: string; active: boolean; retired: boolean; expiry: ReturnType<typeof setTimeout> | null; releasePromise?: Promise<void> | null }} */
    const entry = { key, slug, rootPath, active: false, retired: false, expiry: null };
    rustSessions.set(key, entry);
    try {
      await mkdir(join(rootPath, "src"), { recursive: true });
      await writeFile(join(rootPath, "Cargo.toml"), [
        "[package]",
        'name = "widget"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[lib]",
        'path = "src/lib.rs"',
        "",
        "[dependencies]",
        "",
      ].join("\n"), "utf8");
      await writeFile(documentPath, code, "utf8");
    } catch (error) {
      await releaseRustBlockSession(key);
      throw error;
    }
    entry.expiry = setTimeout(() => {
      void releaseRustBlockSession(key).catch(error => console.error("Could not remove Rust workspace:", error));
    }, 60_000);
    entry.expiry.unref?.();
    return {
      key,
      documentPath,
      documentUri: pathToFileURL(documentPath).toString(),
      rootPath,
      rootUri: pathToFileURL(rootPath).toString(),
      slug,
    };
  }

  async function updateRustBlockDocument(key, code) {
    const { documentPath } = rustBlockPaths(key);
    if (await readFile(documentPath, "utf8") !== code) await writeFile(documentPath, code, "utf8");
  }

  function currentEmbeddedLeanContext() {
    return {
      defaultImports: embeddedLeanDefaultImports,
      externalMode,
      postamble: embeddedLeanPostamble,
      preamble: embeddedLeanPreamble,
      sourceName: basename(rustMainPath),
      sourcePath: rustMainPath,
    };
  }

  function enqueueRustBlockDocumentUpdate(key, code, version) {
    if (!rustSessions.has(key) || rustSessions.get(key).retired) return false;
    let state = rustBlockUpdateStates.get(key);
    if (!state) {
      state = { latestVersion: -1, queue: Promise.resolve() };
      rustBlockUpdateStates.set(key, state);
    }
    if (typeof version === "number") {
      state.latestVersion = Math.max(state.latestVersion, version);
    }
    const job = state.queue.then(async () => {
      if (typeof version === "number" && version < state.latestVersion) {
        return false;
      }
      await updateRustBlockDocument(key, code);
      return true;
    });
    state.queue = job.catch(() => {});
    return job;
  }

  function assertRustMainTarget(uri) {
    if (uri === rustMainUri) return;
    throw Object.assign(
      new Error("Rust document changed; refresh the demo before saving or regenerating."),
      { code: "ERR_LEAN_DOCUMENT_CONFLICT" },
    );
  }

  async function refreshRustMainArtifacts(payload) {
    assertRustMainTarget(payload.uri);
    const saved = await rustSourceStore().save({
      uri: rustMainUri, text: payload.code, revision: payload.diskRevision,
    });
    let projectionError;
    try {
      await writeFile(embeddedLeanPath, buildEmbeddedLeanDocumentFromSource(payload.code, currentEmbeddedLeanContext()), "utf8");
    } catch (error) { projectionError = error instanceof Error ? error.message : String(error); }
    return {
      ...(projectionError ? { projectionError } : {}),
      diskRevision: saved.revision,
      leanDocumentUri: embeddedLeanUri,
      revision: payload.revision,
    };
  }

  function enqueueWorkspaceOperation(change) {
    const job = rustMainUpdateQueue.then(change);
    rustMainUpdateQueue = job.catch(() => {});
    return job;
  }
  function enqueueRustMainUpdate(payload) {
    return enqueueWorkspaceOperation(() => refreshRustMainArtifacts(payload));
  }

  async function configureExternalWorkspace() {
    if (!externalMode) {
      return;
    }
    const nextRustFile = activeExternalRustFile();
    if (!externalRustRoot || !nextRustFile) {
      throw new Error("External mode requires LEAN_DEMO_RUST_ROOT and LEAN_DEMO_RUST_FILE.");
    }
    const nextRustWorkspaceDir = resolvePath(cwd, externalRustRoot);
    const nextRustMainPath = resolvePath(nextRustWorkspaceDir, nextRustFile);
    const activeLabel = demoDescriptor().activeExampleLabel;
    setPreparationStatus("preparing", `Preparing ${activeLabel}.`);
    const nextRustAnalyzerDir = resolveRustAnalyzerWorkspaceDir({
      cwd,
      externalAnnealTargetManifest,
      fallbackRoot: nextRustWorkspaceDir,
      rustMainPath: nextRustMainPath,
    });
    const externalWorkspace = await resolveExternalLeanWorkspace({
      annealArgs: activeExternalAnnealArgs(),
      cwd,
      env,
      externalAnnealTargetManifest,
      externalAnnealToolManifest,
      externalExamplePresets,
      externalLeanRoot,
      reportStatus: setPreparationStatus,
      rustMainCandidatePath: nextRustMainPath,
      statusLabel: activeLabel,
    });
    const nextLeanWorkspaceDir = externalWorkspace.leanRoot;
    await ensureExternalLeanArtifacts({
      cwd,
      env,
      generationInfo: externalWorkspace.generationInfo,
      generationMetadata: externalWorkspace.metadata,
      leanRoot: nextLeanWorkspaceDir,
      reportStatus: setPreparationStatus,
      skipExternalLeanBuild,
      statusLabel: activeLabel,
    });
    const nextEmbeddedLeanPath = join(nextLeanWorkspaceDir, "user", "EmbeddedSnippets.lean");
    const inferredContext = await inferExternalEmbeddedContext({
      cwd,
      externalAnnealTargetManifest,
      leanRoot: nextLeanWorkspaceDir,
      rustMainPath: nextRustMainPath,
    });

    const nextEmbeddedLeanContext = {
      defaultImports: inferredContext.defaultImports.length > 0
        ? inferredContext.defaultImports
        : ["Anneal", "Generated"],
      externalMode,
      postamble: inferredContext.postamble,
      preamble: inferredContext.preamble.length > 0
        ? inferredContext.preamble
        : [
            "set_option linter.dupNamespace false",
            "set_option linter.unusedVariables false",
            "open Aeneas Aeneas.Std Result",
            "noncomputable section",
            "inject_builtins",
          ],
      sourceName: basename(nextRustMainPath),
      sourcePath: nextRustMainPath,
    };
    setPreparationStatus("preparing", "Preparing embedded Lean document.");
    await ensureEmbeddedLeanArtifacts(nextEmbeddedLeanPath, nextEmbeddedLeanContext);

    rustSourceRootDir = nextRustWorkspaceDir;
    rustWorkspaceDir = nextRustAnalyzerDir;
    rustMainPath = nextRustMainPath;
    workspaceDir = nextLeanWorkspaceDir;
    embeddedLeanPath = nextEmbeddedLeanPath;
    documentPath = nextEmbeddedLeanPath;
    helperPath = nextEmbeddedLeanPath;
    embeddedLeanDefaultImports = nextEmbeddedLeanContext.defaultImports;
    embeddedLeanPreamble = nextEmbeddedLeanContext.preamble;
    embeddedLeanPostamble = nextEmbeddedLeanContext.postamble;
    rustMainGeneratedFingerprint = externalWorkspace.generationInfo?.rustHostFingerprint;
    refreshSessionPaths();
  }

  async function listAvailableExamples() {
    if (!externalMode || externalExamplePresets.length === 0) {
      return [];
    }
    if (!externalRustRoot || !externalAnnealTargetManifest || !externalAnnealToolManifest) {
      return externalExamplePresets.map((example) => ({
        id: example.id,
        label: example.label,
        ready: false,
        summary: example.summary,
      }));
    }
    const rustRoot = resolvePath(cwd, externalRustRoot);
    const targetManifestPath = resolvePath(cwd, externalAnnealTargetManifest);
    const toolManifestPath = resolvePath(cwd, externalAnnealToolManifest);
    const targetRoot = dirname(targetManifestPath);
    return Promise.all(
      externalExamplePresets.map(async (example) => {
        try {
          const generationInfo = await computeAnnealGenerationInfo({
            annealArgs: example.annealArgs,
            annealToolchainDir: env.ANNEAL_TOOLCHAIN_DIR,
            cargoHome: env.CARGO_HOME,
            rustRelativePath: normalizeSlashes(relative(targetRoot, resolvePath(rustRoot, example.rustFile))),
            rustSourcePath: resolvePath(rustRoot, example.rustFile),
            targetManifestPath,
            toolManifestPath,
            xdgCacheHome: env.XDG_CACHE_HOME,
          });
          const reusable = await findReusableAnnealGeneration(generationInfo);
          return {
            id: example.id,
            label: example.label,
            ready: reusable ? await hasBuiltLeanArtifacts(reusable.leanRoot) : false,
            summary: example.summary,
          };
        } catch {
          return {
            id: example.id,
            label: example.label,
            ready: false,
            summary: example.summary,
          };
        }
      }),
    );
  }

  function canRegenerateExternalWorkspace() {
    return Boolean(
      externalMode &&
        !externalLeanRoot &&
        externalRustRoot &&
        externalAnnealTargetManifest &&
        externalAnnealToolManifest,
    );
  }

  async function readSessionPayload({ websocketUrl, rustMainWebsocketUrl }) {
    const snapshot = await rustSourceStore().read(rustMainUri);
    const initialDoc = snapshot.text;
    const descriptor = demoDescriptor();
    return {
      activeExampleId: descriptor.activeExampleId,
      availableExamples: await listAvailableExamples(),
      canRegenerate: canRegenerateExternalWorkspace(),
      demoProject: descriptor.demoProject,
      demoSummary: descriptor.demoSummary,
      demoTitle: descriptor.demoTitle,
      preparationStatus,
      rootUri,
      documentUri: rustMainUri,
      documentLanguageIds,
      documents,
      embeddedLeanDefaultImports,
      embeddedLeanDocumentUri: embeddedLeanUri,
      embeddedLeanPostamble,
      embeddedLeanPreamble,
      initialDoc,
      rustRootUri,
      rustMainDocumentUri: rustMainUri,
      rustMainDiskRevision: snapshot.revision,
      rustMainGeneratedFingerprint,
      rustMainWebsocketUrl,
      websocketUrl,
    };
  }

  function regenerateRustMainDocument(payload, urls) {
    return enqueueWorkspaceOperation(async () => {
      assertRustMainTarget(payload.uri);
      if (!canRegenerateExternalWorkspace()) {
        throw new Error("Regeneration is only available for manifest-backed external Anneal demos.");
      }
      try {
        const committed = await rustSourceStore().read(rustMainUri);
        if (committed.revision !== payload.diskRevision || committed.text !== payload.code) {
          throw Object.assign(
            new Error("Regeneration requires an acknowledged source snapshot. Save the source first."),
            { code: "ERR_LEAN_DOCUMENT_CONFLICT" },
          );
        }
        setPreparationStatus("preparing", "Generating from the acknowledged Rust source.");
        await configureExternalWorkspace();
        setPreparationStatus("ready", "Demo workspace ready.");
        return readSessionPayload(urls);
      } catch (error) {
        setPreparationStatus(
          "failed",
          error instanceof Error ? error.message : "Anneal workspace regeneration failed.",
        );
        throw error;
      }
    });
  }

  return {
    paths: {
      get workspaceDir() {
        return workspaceDir;
      },
      get rustWorkspaceDir() {
        return rustWorkspaceDir;
      },
      get rustBlocksDir() {
        return rustBlocksDir;
      },
      get rustMainPath() {
        return rustMainPath;
      },
    },
    uris: {
      get rootUri() {
        return rootUri;
      },
      get documentUri() {
        return documentUri;
      },
      get rustMainUri() {
        return rustMainUri;
      },
      get helperUri() {
        return helperUri;
      },
      get embeddedLeanUri() {
        return embeddedLeanUri;
      },
    },
    get documentLanguageIds() {
      return documentLanguageIds;
    },
    async prepare() {
      try {
        setPreparationStatus("preparing", "Checking demo prerequisites.");
        await ensureDemoPrerequisites({ leanOnly: env.LEAN_DEMO_LEAN_ONLY === "1" });
        if (externalMode) {
          await configureExternalWorkspace();
        } else {
          setPreparationStatus("preparing", "Preparing embedded Lean document.");
          await ensureEmbeddedLeanArtifacts(embeddedLeanPath, currentEmbeddedLeanContext());
        }
        setPreparationStatus("preparing", "Checking local demo artifacts.");
        await ensureDemoArtifacts(workspaceDir, { externalMode });
        setPreparationStatus("ready", "Demo workspace ready.");
      } catch (error) {
        setPreparationStatus(
          "failed",
          error instanceof Error ? error.message : "Demo workspace preparation failed.",
        );
        throw error;
      }
    },
    readSession(urls) {
      return enqueueWorkspaceOperation(() => readSessionPayload(urls));
    },
    readPreparationStatus() {
      return preparationStatus;
    },
    createRustBlockSession: ensureRustBlockWorkspace,
    releaseRustBlockSession,
    acquireRustBlockSession,
    async readDocument(uri) {
      const path = fileURLToPath(uri);
      if (!allowedDocumentRoots.some((root) => path === root || path.startsWith(`${root}/`))) {
        throw Object.assign(new Error("URI outside demo workspace"), {
          code: "ERR_DEMO_DOCUMENT_OUTSIDE_WORKSPACE",
        });
      }
      return readFile(path, "utf8");
    },
    rustBlockPaths,
    switchExample(exampleId) {
      return enqueueWorkspaceOperation(async () => {
        if (!externalMode || externalExamplePresets.length === 0) {
          throw new Error("No switchable external examples are configured.");
        }
        const nextExample = externalExamplePresets.find((entry) => entry.id === exampleId);
        if (!nextExample) {
          throw new Error(`Unknown example: ${exampleId}`);
        }
        const previousExampleId = activeExternalExampleId;
        const failedExampleLabel = nextExample.label;
        activeExternalExampleId = exampleId;
        try {
          await configureExternalWorkspace();
          setPreparationStatus("ready", `${demoDescriptor().activeExampleLabel} ready.`);
        } catch (error) {
          activeExternalExampleId = previousExampleId;
          try {
            await configureExternalWorkspace();
          } catch {
            // Preserve the original switch error; the next explicit prepare/switch will report fresh status.
          }
          setPreparationStatus(
            "failed",
            error instanceof Error
              ? `Failed to prepare ${failedExampleLabel}: ${error.message}`
              : `Failed to prepare ${failedExampleLabel}.`,
          );
          throw error;
        }
      });
    },
    regenerateRustMainDocument,
    updateRustBlockDocument: enqueueRustBlockDocumentUpdate,
    updateRustMainDocument: enqueueRustMainUpdate,
  };
}

function resolvePath(base, value) {
  return isAbsolute(value) ? value : resolve(base, value);
}

function createPreparationStatus(phase, message, detail) {
  return {
    ...(detail ? { detail } : {}),
    message,
    phase,
    updatedAt: new Date().toISOString(),
  };
}

function isPathInside(path, root) {
  const relativePath = relative(root, path);
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

function resolveRustAnalyzerWorkspaceDir({ cwd, externalAnnealTargetManifest, fallbackRoot, rustMainPath }) {
  if (!externalAnnealTargetManifest) {
    return fallbackRoot;
  }
  const manifestRoot = dirname(resolvePath(cwd, externalAnnealTargetManifest));
  return isPathInside(rustMainPath, manifestRoot) ? manifestRoot : fallbackRoot;
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      resolve({ error, status: null, stderr, stdout });
    });
    child.on("close", (status) => {
      resolve({ status, stderr, stdout });
    });
  });
}

async function ensureCommandAvailable(command, args, installHint) {
  const result = await runCommand(command, args);
  if (result.status === 0) {
    return;
  }
  const details = result.error?.message ?? result.stderr ?? result.stdout ?? "";
  throw new Error(
    [
      `${command} is required for the demo.`,
      installHint,
      details.trim(),
    ]
      .filter(Boolean)
      .join("\n"),
  );
}

async function ensureDemoPrerequisites({ leanOnly = false } = {}) {
  await ensureCommandAvailable("lake", ["--version"], "Install elan, ensure lake is on PATH, then run `npm run demo:setup`.");
  if (leanOnly) return;
  await ensureCommandAvailable(
    "rust-analyzer",
    ["--version"],
    "Run `npm run demo:setup` to install the pinned Rust toolchain and its language-server components.",
  );
}

async function ensureDemoArtifacts(workspaceDir, { externalMode }) {
  if (externalMode) {
    return;
  }
  const result = await runCommand("lake", ["build"], {
    cwd: workspaceDir,
  });
  if (result.status !== 0) {
    throw new Error(
      `Failed to build demo/workspace with lake build\n${result.stderr ?? result.stdout ?? ""}`.trim(),
    );
  }
}

async function readFileOrNull(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function parseGeneratedLeanRoot(output) {
  const match = /Lean workspace generated at:\s*(.+)\s*$/m.exec(output);
  return match?.[1]?.trim() ?? null;
}

function runCargoMetadata({ env, manifestPath }) {
  const result = spawnSync(
    "cargo",
    ["metadata", "--manifest-path", manifestPath, "--format-version=1", "--no-deps"],
    {
      cwd: dirname(manifestPath),
      encoding: "utf8",
      env,
      maxBuffer: annealGenerateMaxBuffer,
    },
  );
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    throw new Error(`Failed to inspect Anneal tool metadata\n${output}`.trim());
  }
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse Anneal tool metadata: ${message}\n${output}`.trim());
  }
}

function resolveAnnealToolBinary({ cwd, env, toolManifest }) {
  const metadata = runCargoMetadata({ env, manifestPath: toolManifest });
  const packageMetadata =
    metadata.packages?.find((pkg) => resolvePath(cwd, pkg.manifest_path) === toolManifest) ??
    metadata.packages?.find((pkg) => pkg.name === "cargo-anneal") ??
    metadata.packages?.[0];
  const binTarget =
    packageMetadata?.targets?.find((target) => target.name === "cargo-anneal" && target.kind?.includes("bin")) ??
    packageMetadata?.targets?.find((target) => target.kind?.includes("bin"));
  if (!metadata.target_directory || !binTarget) {
    throw new Error("Anneal tool manifest does not expose a binary target.");
  }
  const extension = process.platform === "win32" ? ".exe" : "";
  return {
    binName: binTarget.name,
    path: join(metadata.target_directory, "debug", `${binTarget.name}${extension}`),
  };
}

function buildAnnealTool({ cwd, env, toolManifest }) {
  const binary = resolveAnnealToolBinary({ cwd, env, toolManifest });
  const result = spawnSync("cargo", ["build", "--manifest-path", toolManifest, "--bin", binary.binName], {
    cwd: dirname(toolManifest),
    encoding: "utf8",
    env,
    maxBuffer: annealGenerateMaxBuffer,
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    throw new Error(`Failed to build Anneal generator tool\n${output}`.trim());
  }
  return binary.path;
}

function normalizeSlashes(value) {
  return value.replaceAll("\\", "/");
}

function isIgnorableGeneratedLine(trimmed) {
  return trimmed.length === 0 || trimmed.startsWith("--");
}

function isGeneratedSnippetStart(trimmed) {
  return trimmed.startsWith("@[") || /^(?:theorem|lemma|def|example|axiom|opaque|abbrev|instance|inductive|structure|class|mutual)\b/u.test(trimmed);
}

function trimFunctionNamespaceForMultiSnippetContext(lines, preamble, postamble) {
  const snippetCount = lines.filter((line) => isGeneratedSnippetStart(line.trim())).length;
  if (snippetCount <= 1) {
    return { postamble, preamble };
  }

  const nextPreamble = [...preamble];
  const nextPostamble = [...postamble];
  const functionNamespace = nextPreamble.findLastIndex((line) => /^namespace\s+\S+/u.test(line));
  if (functionNamespace >= 0) {
    nextPreamble.splice(functionNamespace, 1);
  }
  if (nextPostamble[0] && /^end(?:\s+.+)?$/u.test(nextPostamble[0])) {
    nextPostamble.shift();
  }
  return {
    postamble: nextPostamble,
    preamble: nextPreamble,
  };
}

function extractGeneratedLeanContext(text) {
  const lines = text.split(/\r?\n/u);
  const defaultImports = [];
  const preamble = [];
  let index = 0;

  while (index < lines.length) {
    const trimmed = lines[index]?.trim() ?? "";
    if (isIgnorableGeneratedLine(trimmed)) {
      index += 1;
      continue;
    }
    if (trimmed.startsWith("import ")) {
      defaultImports.push(trimmed.slice("import ".length));
      index += 1;
      continue;
    }
    break;
  }

  while (index < lines.length) {
    const trimmed = lines[index]?.trim() ?? "";
    if (isIgnorableGeneratedLine(trimmed)) {
      index += 1;
      continue;
    }
    if (isGeneratedSnippetStart(trimmed)) {
      break;
    }
    preamble.push(trimmed);
    index += 1;
  }

  const postamble = [];
  let tail = lines.length - 1;
  while (tail >= index) {
    const trimmed = lines[tail]?.trim() ?? "";
    if (isIgnorableGeneratedLine(trimmed)) {
      tail -= 1;
      continue;
    }
    if (/^end(?:\s+.+)?$/u.test(trimmed)) {
      postamble.unshift(trimmed);
      tail -= 1;
      continue;
    }
    break;
  }

  const context = trimFunctionNamespaceForMultiSnippetContext(lines, preamble, postamble);
  return {
    defaultImports,
    postamble: context.postamble,
    preamble: context.preamble,
  };
}

async function inferExternalEmbeddedContext({ cwd, externalAnnealTargetManifest, leanRoot, rustMainPath }) {
  const generatedDir = join(leanRoot, "generated");
  let sourceRelative = null;
  if (externalAnnealTargetManifest) {
    const targetRoot = dirname(resolvePath(cwd, externalAnnealTargetManifest));
    sourceRelative = normalizeSlashes(relative(targetRoot, rustMainPath));
  }

  const candidates = [];
  for (const entry of await readdir(generatedDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const moduleName = entry.name;
    const funsPath = join(generatedDir, moduleName, "Funs.lean");
    const specPath = join(generatedDir, moduleName, `${moduleName}.lean`);
    const [funsText, specText] = await Promise.all([readFileOrNull(funsPath), readFileOrNull(specPath)]);
    if (!funsText || !specText) {
      continue;
    }
    if (sourceRelative && !funsText.includes(`Source: '${sourceRelative}'`)) {
      continue;
    }
    candidates.push(extractGeneratedLeanContext(specText));
  }

  if (candidates.length === 1) {
    return candidates[0];
  }
  return {
    defaultImports: [],
    postamble: [],
    preamble: [],
  };
}

function runAnnealGenerate({
  annealArgs,
  cwd,
  env,
  externalAnnealTargetManifest,
  externalAnnealToolManifest,
  externalLeanRoot,
  generationInfo,
  reportStatus,
  statusLabel,
}) {
  if (externalLeanRoot) {
    return resolvePath(cwd, externalLeanRoot);
  }
  if (!externalAnnealToolManifest || !externalAnnealTargetManifest) {
    throw new Error(
      "External mode requires LEAN_DEMO_LEAN_ROOT or LEAN_DEMO_ANNEAL_TOOL_MANIFEST plus LEAN_DEMO_ANNEAL_MANIFEST.",
    );
  }

  const toolManifest = resolvePath(cwd, externalAnnealToolManifest);
  const targetManifest = resolvePath(cwd, externalAnnealTargetManifest);
  const targetRoot = dirname(targetManifest);
  reportStatus?.("preparing", `Building Anneal generator for ${statusLabel ?? "external example"}.`);
  const annealBinary = buildAnnealTool({ cwd, env, toolManifest });
  const args = [
    "generate",
    "--manifest-path",
    targetManifest,
    ...annealArgs,
  ];
  reportStatus?.("preparing", `Generating Lean workspace for ${statusLabel ?? "external example"}.`);
  const result = spawnSync(annealBinary, args, {
    cwd: targetRoot,
    encoding: "utf8",
    env: {
      ...env,
      // Anneal uses this as the run-root directory name; key it per example so switchable demos do not overwrite each other.
      ANNEAL_TEST_DIR_NAME: generationInfo.key,
    },
    maxBuffer: annealGenerateMaxBuffer,
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    throw new Error(`Failed to generate Anneal Lean workspace\n${output}`.trim());
  }
  const expectedLeanRoot = join(targetRoot, "target", "anneal", generationInfo.key, "lean");
  const leanRoot = parseGeneratedLeanRoot(output) ?? (existsSync(expectedLeanRoot) ? expectedLeanRoot : null);
  if (!leanRoot) {
    throw new Error(`Anneal generation did not report a Lean workspace path.\n${output}`.trim());
  }
  return leanRoot;
}

async function resolveExternalLeanWorkspace({
  annealArgs,
  cwd,
  env,
  externalAnnealTargetManifest,
  externalAnnealToolManifest,
  externalExamplePresets,
  externalLeanRoot,
  reportStatus,
  rustMainCandidatePath,
  statusLabel,
}) {
  if (externalLeanRoot) {
    if (externalExamplePresets.length > 0) {
      throw new Error("Example switching requires manifest-based external mode, not a fixed LEAN_DEMO_LEAN_ROOT.");
    }
    return {
      generationInfo: null,
      metadata: null,
      leanRoot: resolvePath(cwd, externalLeanRoot),
    };
  }
  if (!externalAnnealToolManifest || !externalAnnealTargetManifest) {
    throw new Error(
      "External mode requires LEAN_DEMO_LEAN_ROOT or LEAN_DEMO_ANNEAL_TOOL_MANIFEST plus LEAN_DEMO_ANNEAL_MANIFEST.",
    );
  }
  const targetManifest = resolvePath(cwd, externalAnnealTargetManifest);
  const toolManifest = resolvePath(cwd, externalAnnealToolManifest);
  const targetRoot = dirname(targetManifest);
  reportStatus?.("preparing", `Checking generated workspace cache for ${statusLabel ?? "external example"}.`);
  const generationInfo = await computeAnnealGenerationInfo({
    annealArgs,
    annealToolchainDir: env.ANNEAL_TOOLCHAIN_DIR,
    cargoHome: env.CARGO_HOME,
    rustRelativePath: normalizeSlashes(relative(targetRoot, rustMainCandidatePath)),
    rustSourcePath: rustMainCandidatePath,
    targetManifestPath: targetManifest,
    toolManifestPath: toolManifest,
    xdgCacheHome: env.XDG_CACHE_HOME,
  });
  const reusable = await findReusableAnnealGeneration(generationInfo);
  if (reusable) {
    reportStatus?.("preparing", `Reusing generated Lean workspace for ${statusLabel ?? "external example"}.`);
    return {
      generationInfo,
      metadata: reusable,
      leanRoot: reusable.leanRoot,
    };
  }
  const leanRoot = runAnnealGenerate({
    annealArgs,
    cwd,
    env,
    externalAnnealTargetManifest,
    externalAnnealToolManifest,
    externalLeanRoot,
    generationInfo,
    reportStatus,
    statusLabel,
  });
  const metadata = await registerAnnealGeneration(generationInfo, leanRoot);
  return {
    generationInfo,
    metadata,
    leanRoot,
  };
}

async function ensureExternalLeanArtifacts({
  cwd,
  env,
  generationInfo,
  generationMetadata,
  leanRoot,
  reportStatus,
  skipExternalLeanBuild,
  statusLabel,
}) {
  if (skipExternalLeanBuild) {
    reportStatus?.("preparing", `Skipping Lean build for ${statusLabel ?? "external example"}.`);
    return generationMetadata;
  }
  reportStatus?.("preparing", `Checking Lean artifacts for ${statusLabel ?? "external example"}.`);
  await repairExternalLakeManifest({ cwd, env, leanRoot });
  if (!generationInfo && await hasBuiltLeanArtifacts(leanRoot)) {
    reportStatus?.("preparing", `Reusing built Lean artifacts for ${statusLabel ?? "external example"}.`);
    return generationMetadata;
  }
  if (generationMetadata?.buildCompletedAt && await hasBuiltLeanArtifacts(leanRoot)) {
    reportStatus?.("preparing", `Reusing built Lean artifacts for ${statusLabel ?? "external example"}.`);
    return generationMetadata;
  }

  reportStatus?.("preparing", `Fetching Lean dependency cache for ${statusLabel ?? "external example"}.`);
  const cacheResult = spawnSync("lake", ["exe", "cache", "get"], {
    cwd: leanRoot,
    env,
    stdio: "inherit",
  });
  if (cacheResult.status !== 0) {
    throw new Error("Failed to populate Lean dependency cache with `lake exe cache get`.");
  }

  reportStatus?.("preparing", `Building generated Lean workspace for ${statusLabel ?? "external example"}.`);
  const buildResult = spawnSync("lake", ["build"], {
    cwd: leanRoot,
    env,
    stdio: "inherit",
  });
  if (buildResult.status !== 0) {
    throw new Error("Failed to build generated Lean workspace with lake build.");
  }
  if (!generationInfo) {
    reportStatus?.("preparing", `Lean artifacts ready for ${statusLabel ?? "external example"}.`);
    return generationMetadata;
  }
  const metadata = await markAnnealGenerationBuilt(generationInfo, leanRoot);
  reportStatus?.("preparing", `Lean artifacts ready for ${statusLabel ?? "external example"}.`);
  return metadata;
}

async function repairExternalLakeManifest({ cwd, env, leanRoot }) {
  const annealToolchainDir = env.ANNEAL_TOOLCHAIN_DIR;
  if (!annealToolchainDir) {
    return;
  }
  const manifestPath = join(leanRoot, "lake-manifest.json");
  const manifest = await readFileOrNull(manifestPath);
  const toolchainUrlPattern = String.raw`file:\/\/\/(?:[^"\\]|\\.)*anneal-toolchain`;
  if (!manifest || !new RegExp(toolchainUrlPattern).test(manifest)) {
    return;
  }
  const toolchainUrl = pathToFileURL(resolvePath(cwd, annealToolchainDir)).href;
  await writeFile(
    manifestPath,
    manifest.replace(new RegExp(toolchainUrlPattern, "g"), toolchainUrl),
    "utf8",
  );
}

function slugify(value) {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "embedded-rust";
}
