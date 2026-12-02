import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  computeAnnealGenerationInfo,
  findReusableAnnealGeneration,
  hasBuiltLeanArtifacts,
  markAnnealGenerationBuilt,
  registerAnnealGeneration,
} from "../externalGeneration.mjs";

/** @typedef {import("../externalGeneration.mjs").AnnealGenerationInfo} AnnealGenerationInfo */
/** @typedef {import("../externalGeneration.mjs").AnnealGenerationMetadata} AnnealGenerationMetadata */
/** @typedef {(phase: import("../shared/demoProtocol.mjs").DemoPreparationStatus["phase"], message: string, detail?: string) => void} ReportStatus */

const annealGenerateMaxBuffer = 50 * 1024 * 1024;

/** @param {string} base @param {string} value */
export function resolvePath(base, value) {
  return isAbsolute(value) ? value : resolve(base, value);
}

/** @param {string} path */
async function readFileOrNull(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** @param {string} output */
function parseGeneratedLeanRoot(output) {
  const match = /Lean workspace generated at:\s*(.+)\s*$/m.exec(output);
  return match?.[1]?.trim() ?? null;
}

/**
 * @param {{ env: NodeJS.ProcessEnv, manifestPath: string }} options
 * @returns {{ target_directory?: string, packages?: Array<{
 *   manifest_path: string, name: string, targets?: Array<{ name: string, kind?: string[] }>,
 * }> }}
 */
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

/** @param {{ cwd: string, env: NodeJS.ProcessEnv, toolManifest: string }} options */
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

/** @param {{ cwd: string, env: NodeJS.ProcessEnv, toolManifest: string }} options */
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

/** @param {string} value */
function normalizeSlashes(value) {
  return value.replaceAll("\\", "/");
}

/** @param {string} trimmed */
function isIgnorableGeneratedLine(trimmed) {
  return trimmed.length === 0 || trimmed.startsWith("--");
}

/** @param {string} trimmed */
function isGeneratedSnippetStart(trimmed) {
  return trimmed.startsWith("@[") || /^(?:theorem|lemma|def|example|axiom|opaque|abbrev|instance|inductive|structure|class|mutual)\b/u.test(trimmed);
}

/** @param {string[]} lines @param {string[]} preamble @param {string[]} postamble */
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

/** @param {string} text */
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

/** @param {{ cwd: string, externalAnnealTargetManifest?: string, leanRoot: string, rustMainPath: string }} options */
export async function inferExternalEmbeddedContext({ cwd, externalAnnealTargetManifest, leanRoot, rustMainPath }) {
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

/**
 * @param {{ annealArgs: string[], cwd: string, env: NodeJS.ProcessEnv, generationInfo: AnnealGenerationInfo,
 *   targetManifest: string, toolManifest: string, reportStatus: ReportStatus, statusLabel: string }} options
 */
function runAnnealGenerate({
  annealArgs,
  cwd,
  env,
  targetManifest,
  toolManifest,
  generationInfo,
  reportStatus,
  statusLabel,
}) {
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

/**
 * @param {{ annealArgs: string[], env: NodeJS.ProcessEnv, rustSourcePath: string,
 *   targetManifestPath: string, toolManifestPath: string }} options
 */
export function generationInfoForSource({ annealArgs, env, rustSourcePath, targetManifestPath, toolManifestPath }) {
  return computeAnnealGenerationInfo({
    annealArgs,
    annealToolchainDir: env.ANNEAL_TOOLCHAIN_DIR,
    cargoHome: env.CARGO_HOME,
    rustRelativePath: normalizeSlashes(relative(dirname(targetManifestPath), rustSourcePath)),
    rustSourcePath,
    targetManifestPath,
    toolManifestPath,
    xdgCacheHome: env.XDG_CACHE_HOME,
  });
}

/**
 * @param {{ annealArgs: string[], cwd: string, env: NodeJS.ProcessEnv, hasExamples: boolean,
 *   externalAnnealTargetManifest?: string, externalAnnealToolManifest?: string, externalLeanRoot?: string,
 *   reportStatus: ReportStatus, rustMainCandidatePath: string, statusLabel: string }} options
 */
export async function resolveExternalLeanWorkspace({
  annealArgs,
  cwd,
  env,
  externalAnnealTargetManifest,
  externalAnnealToolManifest,
  hasExamples,
  externalLeanRoot,
  reportStatus,
  rustMainCandidatePath,
  statusLabel,
}) {
  if (externalLeanRoot) {
    if (hasExamples) {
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
  reportStatus?.("preparing", `Checking generated workspace cache for ${statusLabel ?? "external example"}.`);
  const generationInfo = await generationInfoForSource({
    annealArgs, env, targetManifestPath: targetManifest, toolManifestPath: toolManifest,
    rustSourcePath: rustMainCandidatePath,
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
    targetManifest,
    toolManifest,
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

/**
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, generationInfo: AnnealGenerationInfo | null,
 *   generationMetadata: AnnealGenerationMetadata | null, leanRoot: string, reportStatus: ReportStatus,
 *   skipExternalLeanBuild: boolean, statusLabel: string }} options
 */
export async function ensureExternalLeanArtifacts({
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

/** @param {{ cwd: string, env: NodeJS.ProcessEnv, leanRoot: string }} options */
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
