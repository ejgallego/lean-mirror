import { basename, dirname, isAbsolute, join, relative } from "node:path";

import { findReusableAnnealGeneration, hasBuiltLeanArtifacts } from "../externalGeneration.mjs";
import {
  ensureExternalLeanArtifacts,
  generationInfoForSource,
  inferExternalEmbeddedContext,
  resolveExternalLeanWorkspace,
  resolvePath,
} from "./annealWorkspace.mjs";
import { ensureEmbeddedLeanArtifacts } from "./embeddedLeanDocument.mjs";
import {
  parseExternalAnnealArgs,
  resolveExternalExamplePresets,
  resolveInitialExternalExampleId,
} from "./externalExamples.mjs";

/**
 * @typedef {import("../shared/embeddedLeanDocument.mjs").EmbeddedLeanRenderOptions & {
 *   sourcePath: string, externalMode: boolean,
 * }} EmbeddedLeanContext
 */

/**
 * @typedef {{
 *   workspaceDir: string, rustWorkspaceDir: string, rustSourceRootDir: string,
 *   rustMainPath: string, embeddedLeanPath: string, documentPath: string, helperPath: string,
 *   embeddedLeanContext: EmbeddedLeanContext, rustMainGeneratedFingerprint?: string,
 * }} WorkspaceFiles
 */

/** Prepare and switch external examples within the caller's workspace queue.
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, publish: (files: WorkspaceFiles) => void,
 *   setPreparationStatus: import("./annealWorkspace.mjs").ReportStatus }} options
 */
export function createExternalWorkspace({ cwd, env, publish, setPreparationStatus }) {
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
  /** @type {Array<{ id: string, label: string, rustFile: string, summary: string, annealArgs: string[] }>} */
  const externalExamplePresets = resolveExternalExamplePresets({
    defaultExternalAnnealArgs,
    env,
  });
  let activeExternalExampleId = resolveInitialExternalExampleId({
    externalExamplePresets,
    initialExternalRustFile,
    env,
  });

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

  function descriptor() {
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

  async function prepare() {
    if (!externalMode) {
      return;
    }
    const nextRustFile = activeExternalRustFile();
    if (!externalRustRoot || !nextRustFile) {
      throw new Error("External mode requires LEAN_DEMO_RUST_ROOT and LEAN_DEMO_RUST_FILE.");
    }
    const nextRustWorkspaceDir = resolvePath(cwd, externalRustRoot);
    const nextRustMainPath = resolvePath(nextRustWorkspaceDir, nextRustFile);
    const activeLabel = descriptor().activeExampleLabel;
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
      hasExamples: externalExamplePresets.length > 0,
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

    publish({
      workspaceDir: nextLeanWorkspaceDir,
      rustWorkspaceDir: nextRustAnalyzerDir,
      rustSourceRootDir: nextRustWorkspaceDir,
      rustMainPath: nextRustMainPath,
      embeddedLeanPath: nextEmbeddedLeanPath,
      documentPath: nextEmbeddedLeanPath,
      helperPath: nextEmbeddedLeanPath,
      embeddedLeanContext: nextEmbeddedLeanContext,
      rustMainGeneratedFingerprint: externalWorkspace.generationInfo?.rustHostFingerprint,
    });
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
    return Promise.all(
      externalExamplePresets.map(async (example) => {
        try {
          const generationInfo = await generationInfoForSource({
            annealArgs: example.annealArgs,
            env,
            rustSourcePath: resolvePath(rustRoot, example.rustFile),
            targetManifestPath,
            toolManifestPath,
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

  function canRegenerate() {
    return Boolean(
      externalMode &&
        !externalLeanRoot &&
        externalRustRoot &&
        externalAnnealTargetManifest &&
        externalAnnealToolManifest,
    );
  }

  /** @param {string} exampleId */
  async function switchExample(exampleId) {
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
      await prepare();
      setPreparationStatus("ready", `${descriptor().activeExampleLabel} ready.`);
    } catch (error) {
      activeExternalExampleId = previousExampleId;
      try {
        await prepare();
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
  }

  return { enabled: externalMode, descriptor, prepare, listAvailableExamples, canRegenerate, switchExample };
}

/** @param {string} path @param {string} root */
function isPathInside(path, root) {
  const relativePath = relative(root, path);
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

/** @param {{ cwd: string, externalAnnealTargetManifest?: string, fallbackRoot: string, rustMainPath: string }} options */
function resolveRustAnalyzerWorkspaceDir({ cwd, externalAnnealTargetManifest, fallbackRoot, rustMainPath }) {
  if (!externalAnnealTargetManifest) {
    return fallbackRoot;
  }
  const manifestRoot = dirname(resolvePath(cwd, externalAnnealTargetManifest));
  return isPathInside(rustMainPath, manifestRoot) ? manifestRoot : fallbackRoot;
}
