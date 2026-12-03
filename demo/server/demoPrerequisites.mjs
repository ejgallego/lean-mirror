import { spawn } from "node:child_process";

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string }} options
 * @returns {Promise<{ status: number | null, stdout: string, stderr: string, error?: Error }>}
 */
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

/** @param {string} command @param {string[]} args @param {string} installHint */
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

export async function ensureDemoPrerequisites({ leanOnly = false } = {}) {
  await ensureCommandAvailable("lake", ["--version"], "Install elan, ensure lake is on PATH, then run `npm run demo:setup`.");
  if (leanOnly) return;
  await ensureCommandAvailable(
    "rust-analyzer",
    ["--version"],
    "Run `npm run demo:setup` to install the pinned Rust toolchain and its language-server components.",
  );
}

/** @param {string} workspaceDir */
export async function buildLocalDemoWorkspace(workspaceDir) {
  const result = await runCommand("lake", ["build"], {
    cwd: workspaceDir,
  });
  if (result.status !== 0) {
    throw new Error(
      `Failed to build demo/workspace with lake build\n${result.stderr ?? result.stdout ?? ""}`.trim(),
    );
  }
}
