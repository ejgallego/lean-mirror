import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * @typedef {{
 *   key: string, slug: string, rootPath: string, active: boolean, retired: boolean,
 *   expiry: ReturnType<typeof setTimeout> | null, releasePromise?: Promise<void> | null,
 * }} SessionEntry
 */

/** Own the filesystem and lifetime of the Rust workspaces used by embedded snippets.
 * @param {string} rustBlocksDir
 * @param {{ maxRustBlockSessions?: number }} [options]
 */
export function createRustBlockSessions(rustBlocksDir, options = {}) {
  /** @type {Map<string, SessionEntry>} */
  const rustSessions = new Map();
  /** @type {Map<string, { latestVersion: number, queue: Promise<unknown> }>} */
  const rustBlockUpdateStates = new Map();

  /** @param {string} key */
  function rustBlockPaths(key) {
    const slug = slugify(key);
    const rootPath = join(rustBlocksDir, slug);
    const documentPath = join(rootPath, "src", "lib.rs");
    return { documentPath, rootPath, slug };
  }

  /** @param {string} key @param {string} code */
  async function ensureRustBlockWorkspace(key, code) {
    if (rustSessions.size >= (options.maxRustBlockSessions ?? 8)) {
      throw Object.assign(new Error("Too many allocated Rust sessions."), {
        code: "ERR_RUST_SESSION_CAPACITY",
      });
    }
    // Reserve a slot before any filesystem work. Active sessions and pending
    // allocations share the same capacity until their workspaces are removed.
    key = `${slugify(key).slice(0, 64)}:${randomUUID()}`;
    const { documentPath, rootPath, slug } = rustBlockPaths(key);
    /** @type {SessionEntry} */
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

  /** @param {string} key @param {string} code */
  async function writeRustBlockDocument(key, code) {
    const { documentPath } = rustBlockPaths(key);
    if (await readFile(documentPath, "utf8") !== code) await writeFile(documentPath, code, "utf8");
  }

  /** @param {string} key */
  async function releaseRustBlockSession(key) {
    const entry = rustSessions.get(key);
    if (!entry) return;
    entry.retired = true;
    if (entry.active) return;
    if (!entry.releasePromise) {
      clearTimeout(entry.expiry ?? undefined);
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
  /** @param {string} slug */
  function acquireRustBlockSession(slug) {
    const entry = [...rustSessions.values()].find(entry => entry.slug === slug);
    if (!entry || !entry.expiry || entry.retired || entry.active) return null;
    clearTimeout(entry.expiry);
    entry.active = true;
    return { ...entry, release: async () => { entry.active = false; await releaseRustBlockSession(entry.key); } };
  }

  /** @param {string} key @param {string} code @param {number} [version] */
  function updateRustBlockDocument(key, code, version) {
    const entry = rustSessions.get(key);
    if (!entry || entry.retired) return Promise.resolve(false);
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
      await writeRustBlockDocument(key, code);
      return true;
    });
    state.queue = job.catch(() => {});
    return job;
  }

  return {
    createRustBlockSession: ensureRustBlockWorkspace,
    acquireRustBlockSession,
    releaseRustBlockSession,
    rustBlockPaths,
    updateRustBlockDocument,
  };
}

/** @param {string} value */
function slugify(value) {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "embedded-rust";
}
