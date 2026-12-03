import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildLocalDemoWorkspace, ensureDemoPrerequisites } from "./demoPrerequisites.mjs";
import { buildEmbeddedLeanDocumentFromSource, ensureEmbeddedLeanArtifacts } from "./embeddedLeanDocument.mjs";
import { createExternalWorkspace } from "./externalWorkspace.mjs";
import { createLeanDocumentStore } from "./leanDocuments.mjs";
import { createRustBlockSessions } from "./rustBlockSessions.mjs";

/** @typedef {import("../shared/demoProtocol.mjs").DemoPreparationStatus} DemoPreparationStatus */
/** @typedef {import("../shared/demoProtocol.mjs").RustMainUpdateRequest} RustMainUpdateRequest */
/** @typedef {import("./demoWorkspace.mjs").DemoSessionUrls} DemoSessionUrls */
/** @typedef {import("./externalWorkspace.mjs").WorkspaceFiles} WorkspaceFiles */

const localDescriptor = {
  activeExampleId: undefined,
  demoProject: "Lean 4 + CodeMirror 6",
  demoSummary: "A Rust docstring beside its hand-authored Aeneas-style Lean translation and checked proof. This is a static mock-up: Rust edits do not regenerate Lean.",
  demoTitle: "Rust and Lean: an Aeneas mock-up",
};

/** @param {string} defaultWorkspaceDir @param {WorkspaceFiles} files */
function workspaceSnapshot(defaultWorkspaceDir, files) {
  const {
    workspaceDir, rustWorkspaceDir, rustSourceRootDir, rustMainPath, embeddedLeanPath,
    documentPath, helperPath, embeddedLeanContext,
  } = files;
  const uris = {
    rootUri: pathToFileURL(workspaceDir).toString(),
    documentUri: pathToFileURL(documentPath).toString(),
    rustMainUri: pathToFileURL(rustMainPath).toString(),
    helperUri: pathToFileURL(helperPath).toString(),
    embeddedLeanUri: pathToFileURL(embeddedLeanPath).toString(),
  };
  const documentMap = new Map([
    [uris.rustMainUri, "rust"],
    [uris.embeddedLeanUri, "lean4"],
  ]);
  if (!embeddedLeanContext.externalMode) {
    documentMap.set(uris.documentUri, "lean4");
    documentMap.set(uris.helperUri, "lean4");
    documentMap.set(pathToFileURL(join(defaultWorkspaceDir, "AeneasDemo.lean")).toString(), "lean4");
  }
  return {
    ...files,
    uris,
    rustRootUri: pathToFileURL(rustWorkspaceDir).toString(),
    documents: [...documentMap.keys()],
    documentLanguageIds: Object.fromEntries(documentMap),
    allowedDocumentRoots: [...new Set([rustSourceRootDir, rustWorkspaceDir, workspaceDir, defaultWorkspaceDir])],
  };
}

/**
 * @param {string} demoDir
 * @param {{ cwd?: string, maxRustBlockSessions?: number, env?: NodeJS.ProcessEnv,
 *   onStatusChange?: (status: DemoPreparationStatus) => void }} [options]
 */
export function createDemoWorkspace(demoDir, options = {}) {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const defaultWorkspaceDir = join(demoDir, "workspace");
  const rustBlocksDir = join(demoDir, "rust-blocks");
  const rustBlocks = createRustBlockSessions(rustBlocksDir, options);
  let preparationStatus = createPreparationStatus("idle", "Waiting to prepare demo workspace.");
  const external = createExternalWorkspace({
    cwd,
    env,
    setPreparationStatus,
    publish(files) {
      workspace = workspaceSnapshot(defaultWorkspaceDir, files);
    },
  });
  const defaultRustMainPath = join(defaultWorkspaceDir, "Main.rs");
  let workspace = workspaceSnapshot(defaultWorkspaceDir, {
    workspaceDir: defaultWorkspaceDir,
    rustWorkspaceDir: defaultWorkspaceDir,
    rustSourceRootDir: defaultWorkspaceDir,
    documentPath: join(defaultWorkspaceDir, "Main.lean"),
    rustMainPath: defaultRustMainPath,
    helperPath: join(defaultWorkspaceDir, "Helper.lean"),
    embeddedLeanPath: join(defaultWorkspaceDir, "RustSnippets.lean"),
    embeddedLeanContext: {
      defaultImports: [],
      externalMode: external.enabled,
      postamble: [],
      preamble: [],
      sourceName: basename(defaultRustMainPath),
      sourcePath: defaultRustMainPath,
    },
  });

  /** @type {Map<string, ReturnType<typeof createLeanDocumentStore>>} */
  const rustSourceStores = new Map();
  function rustSourceStore() {
    const { rustMainPath } = workspace;
    let store = rustSourceStores.get(rustMainPath);
    if (!store) {
      store = createLeanDocumentStore([rustMainPath]);
      rustSourceStores.set(rustMainPath, store);
    }
    return store;
  }

  /** @param {DemoPreparationStatus["phase"]} phase @param {string} message @param {string} [detail] */
  function setPreparationStatus(phase, message, detail) {
    preparationStatus = createPreparationStatus(phase, message, detail);
    options.onStatusChange?.(preparationStatus);
  }

  /** @type {Promise<unknown>} */
  let workspaceQueue = Promise.resolve();
  /** @template T @param {() => T | Promise<T>} operation */
  function enqueueWorkspaceOperation(operation) {
    const job = workspaceQueue.then(operation);
    workspaceQueue = job.catch(() => {});
    return job;
  }

  /** @param {string} uri */
  function assertRustMainTarget(uri) {
    if (uri === workspace.uris.rustMainUri) return;
    throw Object.assign(
      new Error("Rust document changed; refresh the demo before saving or regenerating."),
      { code: "ERR_LEAN_DOCUMENT_CONFLICT" },
    );
  }

  /** @param {RustMainUpdateRequest} payload */
  async function refreshRustMainArtifacts(payload) {
    assertRustMainTarget(payload.uri);
    const saved = await rustSourceStore().save({
      uri: workspace.uris.rustMainUri, text: payload.code, revision: payload.diskRevision,
    });
    let projectionError;
    try {
      await writeFile(workspace.embeddedLeanPath,
        buildEmbeddedLeanDocumentFromSource(payload.code, workspace.embeddedLeanContext), "utf8");
    } catch (error) {
      projectionError = error instanceof Error ? error.message : String(error);
    }
    return {
      ...(projectionError ? { projectionError } : {}),
      diskRevision: saved.revision,
      leanDocumentUri: workspace.uris.embeddedLeanUri,
      revision: payload.revision,
    };
  }

  // This reader is also used within regeneration, which already holds the queue.
  /** @param {DemoSessionUrls} urls */
  async function readSessionPayload({ websocketUrl, rustMainWebsocketUrl }) {
    const snapshot = await rustSourceStore().read(workspace.uris.rustMainUri);
    const descriptor = external.enabled ? external.descriptor() : localDescriptor;
    const availableExamples = await external.listAvailableExamples();
    const { uris, embeddedLeanContext } = workspace;
    return {
      activeExampleId: descriptor.activeExampleId,
      availableExamples,
      canRegenerate: external.canRegenerate(),
      demoProject: descriptor.demoProject,
      demoSummary: descriptor.demoSummary,
      demoTitle: descriptor.demoTitle,
      preparationStatus,
      rootUri: uris.rootUri,
      documentUri: uris.rustMainUri,
      documentLanguageIds: workspace.documentLanguageIds,
      documents: workspace.documents,
      embeddedLeanDefaultImports: embeddedLeanContext.defaultImports,
      embeddedLeanDocumentUri: uris.embeddedLeanUri,
      embeddedLeanPostamble: embeddedLeanContext.postamble,
      embeddedLeanPreamble: embeddedLeanContext.preamble,
      initialDoc: snapshot.text,
      rustRootUri: workspace.rustRootUri,
      rustMainDocumentUri: uris.rustMainUri,
      rustMainDiskRevision: snapshot.revision,
      rustMainGeneratedFingerprint: workspace.rustMainGeneratedFingerprint,
      rustMainWebsocketUrl,
      websocketUrl,
    };
  }

  /** @param {RustMainUpdateRequest} payload @param {DemoSessionUrls} urls */
  function regenerateRustMainDocument(payload, urls) {
    return enqueueWorkspaceOperation(async () => {
      assertRustMainTarget(payload.uri);
      if (!external.canRegenerate()) {
        throw new Error("Regeneration is only available for manifest-backed external Anneal demos.");
      }
      try {
        const committed = await rustSourceStore().read(workspace.uris.rustMainUri);
        if (committed.revision !== payload.diskRevision || committed.text !== payload.code) {
          throw Object.assign(
            new Error("Regeneration requires an acknowledged source snapshot. Save the source first."),
            { code: "ERR_LEAN_DOCUMENT_CONFLICT" },
          );
        }
        setPreparationStatus("preparing", "Generating from the acknowledged Rust source.");
        await external.prepare();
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
      get workspaceDir() { return workspace.workspaceDir; },
      get rustWorkspaceDir() { return workspace.rustWorkspaceDir; },
      get rustBlocksDir() { return rustBlocksDir; },
      get rustMainPath() { return workspace.rustMainPath; },
    },
    uris: {
      get rootUri() { return workspace.uris.rootUri; },
      get documentUri() { return workspace.uris.documentUri; },
      get rustMainUri() { return workspace.uris.rustMainUri; },
      get helperUri() { return workspace.uris.helperUri; },
      get embeddedLeanUri() { return workspace.uris.embeddedLeanUri; },
    },
    get documentLanguageIds() {
      return workspace.documentLanguageIds;
    },
    async prepare() {
      try {
        setPreparationStatus("preparing", "Checking demo prerequisites.");
        await ensureDemoPrerequisites({ leanOnly: env.LEAN_DEMO_LEAN_ONLY === "1" });
        if (external.enabled) {
          await external.prepare();
        } else {
          setPreparationStatus("preparing", "Preparing embedded Lean document.");
          await ensureEmbeddedLeanArtifacts(workspace.embeddedLeanPath, workspace.embeddedLeanContext);
        }
        setPreparationStatus("preparing", "Checking local demo artifacts.");
        if (!external.enabled) await buildLocalDemoWorkspace(workspace.workspaceDir);
        setPreparationStatus("ready", "Demo workspace ready.");
      } catch (error) {
        setPreparationStatus(
          "failed",
          error instanceof Error ? error.message : "Demo workspace preparation failed.",
        );
        throw error;
      }
    },
    /** @param {DemoSessionUrls} urls */
    readSession(urls) {
      return enqueueWorkspaceOperation(() => readSessionPayload(urls));
    },
    readPreparationStatus() {
      return preparationStatus;
    },
    /** @param {string} uri */
    async readDocument(uri) {
      const path = fileURLToPath(uri);
      if (!workspace.allowedDocumentRoots.some((root) => path === root || path.startsWith(`${root}/`))) {
        throw Object.assign(new Error("URI outside demo workspace"), {
          code: "ERR_DEMO_DOCUMENT_OUTSIDE_WORKSPACE",
        });
      }
      return readFile(path, "utf8");
    },
    /** @param {string} exampleId */
    switchExample(exampleId) {
      return enqueueWorkspaceOperation(() => external.switchExample(exampleId));
    },
    regenerateRustMainDocument,
    /** @param {RustMainUpdateRequest} payload */
    updateRustMainDocument(payload) {
      return enqueueWorkspaceOperation(() => refreshRustMainArtifacts(payload));
    },
    ...rustBlocks,
  };
}

/** @param {DemoPreparationStatus["phase"]} phase @param {string} message @param {string} [detail] */
function createPreparationStatus(phase, message, detail) {
  return {
    ...(detail ? { detail } : {}),
    message,
    phase,
    updatedAt: new Date().toISOString(),
  };
}
