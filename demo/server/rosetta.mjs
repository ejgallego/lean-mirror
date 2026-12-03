import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
export const rosettaCheckoutConfig = join(repositoryRoot, ".demo-cache", "rosetta-source.json");

export async function resolveRosettaCheckout(env = process.env) {
  if (env.LEAN_DEMO_ROSETTA_ROOT) return resolve(env.LEAN_DEMO_ROSETTA_ROOT);
  try {
    const config = JSON.parse(await readFile(rosettaCheckoutConfig, "utf8"));
    if (typeof config.root !== "string" || !config.root) throw new Error("Invalid Rosetta checkout configuration");
    return resolve(config.root);
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  return null;
}

const packageConfigFiles = ["lakefile.toml", "lake-manifest.json", "lean-toolchain"];

async function writeChanged(path, data) {
  const existing = await readFile(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!existing?.equals(data)) await writeFile(path, data);
}

async function copySource(source, target, moduleDirectory = false) {
  await mkdir(target, { recursive: true });
  const entries = await readdir(source, { withFileTypes: true });
  const names = new Set(entries.map(entry => entry.name));
  // Deleted or renamed checkout modules must disappear from the build too.
  // Keep Lake's caches and unrelated host files for incremental builds.
  for (const entry of await readdir(target, { withFileTypes: true })) {
    const managed = entry.isDirectory()
      ? (entry.name === "Rosetta" || moduleDirectory) && !entry.name.startsWith(".")
      : entry.name.endsWith(".lean") || packageConfigFiles.includes(entry.name);
    if (managed && !names.has(entry.name)) await rm(join(target, entry.name), { recursive: true, force: true });
  }
  for (const entry of entries) {
    if (entry.isDirectory() && (entry.name === "Rosetta" || moduleDirectory) && !entry.name.startsWith(".")) {
      await copySource(join(source, entry.name), join(target, entry.name), true);
    }
    else if (entry.isFile() && (entry.name.endsWith(".lean") || packageConfigFiles.includes(entry.name))) {
      await writeChanged(join(target, entry.name), await readFile(join(source, entry.name)));
    }
  }
}

/** Run Lake in the demo cache, using a local source copy when a checkout is selected. */
export async function prepareRosetta(env = process.env) {
  const checkout = await resolveRosettaCheckout(env);
  const facade = join(repositoryRoot, "demo", "rosetta");
  const host = join(repositoryRoot, ".demo-cache", "rosetta-host");
  const target = checkout ? join(host, "checkout") : host;
  await mkdir(target, { recursive: true });

  for (const name of ["RosettaBridge.lean", "lakefile.toml", "lake-manifest.json"]) {
    await writeChanged(join(target, name), await readFile(join(facade, name)));
  }

  const args = ["build", "rosetta-bridge"];
  if (checkout) {
    const snapshot = join(target, "rosetta");
    try {
      await copySource(checkout, snapshot);
      await writeChanged(join(target, "lean-toolchain"), await readFile(join(snapshot, "lean-toolchain")));
    } catch (error) {
      throw new Error(`Cannot prepare the Rosetta checkout at ${checkout}. Select its Lake package directory.`, { cause: error });
    }
    const overrides = join(target, "checkout-override.json");
    await writeChanged(overrides, Buffer.from(JSON.stringify({
      version: "1.3.0",
      packages: [{
        name: "rosetta", inherited: false, type: "path", dir: "rosetta",
        configFile: "lakefile.toml", manifestFile: "lake-manifest.json",
      }],
    }) + "\n"));
    args.unshift(`--packages=${overrides}`);
  } else {
    await writeChanged(join(target, "lean-toolchain"), await readFile(join(facade, "lean-toolchain")));
  }

  await new Promise((resolveBuild, reject) => {
    const child = spawn("lake", args, { cwd: target, env, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => code === 0
      ? resolveBuild(undefined)
      : reject(new Error(`Rosetta host build failed (${signal ?? code}).`)));
  });
  return join(target, ".lake", "build", "bin", "rosetta-bridge");
}
