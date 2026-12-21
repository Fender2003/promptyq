import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import * as path from "node:path";
import type { DiffHunk } from "./types";

/** Runs git and resolves stdout, or null on any failure (git missing, not a repo, timeout). */
export type GitRunner = (cwd: string, args: string[], env?: Record<string, string>) => Promise<string | null>;

export interface ProjectIdentity {
  id: string;
  name: string;
}

export interface DiffFile {
  path: string;
  added: number;
  removed: number;
  status: "added" | "deleted" | "modified";
  binary: boolean;
}

export interface DiffPayload {
  base: string;
  head: string;
  files: DiffFile[];
  patch?: string;
  truncated: boolean;
}

export interface WorkingTreeSummary {
  files: DiffFile[];
  hunks: DiffHunk[];
  totalChangedLines: number;
  patch: string;
}

const MAX_PATCH_BYTES = 120_000;
const MAX_UNTRACKED_FILES = 25;
const MAX_UNTRACKED_BYTES = 128_000;
const PATCH_EXCLUDES = [
  ":(exclude)package-lock.json", ":(exclude)yarn.lock", ":(exclude)pnpm-lock.yaml", ":(exclude)poetry.lock",
  ":(exclude)Cargo.lock", ":(exclude)go.sum", ":(exclude)uv.lock", ":(exclude)*.min.js", ":(exclude)*.map"
];
const IGNORED_UNTRACKED_RE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock|go\.sum|uv\.lock)$|\.(?:min\.js|map|png|jpg|jpeg|gif|webp|ico|pdf|zip|gz|tar|wasm)$/i;

/** Parses unified git diff output into exact 1-based file diff hunks. */
export function parseUnifiedDiffHunks(patch: string): DiffHunk[] {
  if (!patch) {
    return [];
  }
  const hunks: DiffHunk[] = [];
  let currentFile: string | null = null;
  let activeHunk: DiffHunk | null = null;
  let activeOldCount = 0;
  let activeNewCount = 0;
  let observedBodyDelete = false;

  const finalizeActiveHunk = (): void => {
    if (activeHunk && !observedBodyDelete && activeNewCount === 0 && activeOldCount > 0) {
      activeHunk.removed = activeOldCount;
    }
    activeHunk = null;
    activeOldCount = 0;
    activeNewCount = 0;
    observedBodyDelete = false;
  };

  for (const rawLine of patch.split(/\r?\n/)) {
    if (rawLine.startsWith("diff --git ")) {
      finalizeActiveHunk();
      currentFile = null;
      continue;
    }
    if (rawLine.startsWith("+++ ")) {
      finalizeActiveHunk();
      const target = rawLine.slice(4).trim();
      if (target === "/dev/null") {
        currentFile = null;
      } else {
        const unquoted = target.startsWith("\"") && target.endsWith("\"") ? target.slice(1, -1) : target;
        currentFile = unquoted.startsWith("b/") ? unquoted.slice(2) : unquoted;
      }
      continue;
    }
    if (rawLine.startsWith("@@ ") && currentFile) {
      finalizeActiveHunk();
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(rawLine);
      if (!match) {
        continue;
      }
      const oldCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
      const newStart = Number.parseInt(match[3], 10);
      const newCount = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
      const startLine = Math.max(1, newStart);
      const endLine = newCount > 0 ? startLine + newCount - 1 : startLine;
      activeHunk = {
        file_path: currentFile,
        start_line: startLine,
        end_line: endLine,
        added: 0,
        removed: 0
      };
      activeOldCount = oldCount;
      activeNewCount = newCount;
      observedBodyDelete = false;
      hunks.push(activeHunk);
      continue;
    }
    if (activeHunk) {
      if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
        activeHunk.added = (activeHunk.added ?? 0) + 1;
      } else if (rawLine.startsWith("-") && !rawLine.startsWith("---")) {
        activeHunk.removed = (activeHunk.removed ?? 0) + 1;
        observedBodyDelete = true;
      }
    }
  }
  finalizeActiveHunk();
  return hunks;
}

export const runGit: GitRunner = (cwd, args, env) =>
  new Promise((resolve) => {
    execFile("git", args, { cwd, env: { ...process.env, ...env }, timeout: 4000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      resolve(error ? null : stdout);
    });
  });

export function normalizeRemote(url: string): string {
  let value = url.trim().replace(/^[a-z+]+:\/\//, "").replace(/^[^@/]+@/, "");
  if (/^[^/]+:[^/]/.test(value)) {
    value = value.replace(":", "/");
  }
  value = value.replace(/\/+$/, "").replace(/\.git$/, "");
  const slash = value.indexOf("/");
  return slash < 0 ? value.toLowerCase() : `${value.slice(0, slash).toLowerCase()}${value.slice(slash)}`;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function realPath(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

export interface GitScope {
  root: string | null;
  remote?: string;
  /** Set when the opened folder stands alone inside an unrelated enclosing repo; snapshots/diffs cover only it. */
  prefix?: string;
}

export class GitWorkspace {
  private scopePromise?: Promise<GitScope>;

  constructor(private readonly cwd: string, private readonly git: GitRunner = runGit, private readonly home: string = homedir()) {}

  /**
   * The repo this folder belongs to. A folder inside an unrelated enclosing repo (a git repo in the home directory,
   * or any enclosing repo without a remote) is its own project. Mirrors `_scope()` in promptiq/git_snapshot.py.
   */
  scope(): Promise<GitScope> {
    this.scopePromise ??= (async () => {
      const root = (await this.git(this.cwd, ["rev-parse", "--show-toplevel"]))?.trim() || null;
      if (!root) return { root: null };
      const remote = (await this.git(root, ["config", "--get", "remote.origin.url"]))?.trim() || undefined;
      const folder = realPath(this.cwd);
      const top = realPath(root);
      if (folder !== top && (top === realPath(this.home) || !remote)) {
        return { root, prefix: path.relative(top, folder).split(path.sep).join("/") };
      }
      return { root, remote };
    })();
    return this.scopePromise;
  }

  async root(): Promise<string | null> {
    return (await this.scope()).root;
  }

  /** Same identity as the Python hook: hash of the normalised origin URL, else of the repo root or standalone folder. */
  async identity(): Promise<ProjectIdentity> {
    const { root, remote, prefix } = await this.scope();
    if (remote) {
      const key = normalizeRemote(remote);
      return { id: shortHash(key), name: key.split("/").pop() || key };
    }
    const key = realPath(prefix || !root ? this.cwd : root);
    return { id: shortHash(key), name: path.basename(key) || key };
  }

  /** Tree object for the working tree (incl. untracked files) built in a throwaway index; touches nothing the user sees. */
  async snapshot(): Promise<string | null> {
    const { root, prefix } = await this.scope();
    if (!root) {
      return null;
    }
    const dir = await mkdtemp(path.join(tmpdir(), "promptiq-"));
    try {
      const env = { GIT_INDEX_FILE: path.join(dir, "index") };
      if ((await this.git(root, ["rev-parse", "--verify", "-q", "HEAD"])) !== null) {
        await this.git(root, ["read-tree", "HEAD"], env);
      }
      if ((await this.git(root, ["add", "-A", "--", prefix ?? "."], env)) === null) {
        return null;
      }
      return (await this.git(root, ["write-tree"], env))?.trim() || null;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async diff(base: string, head: string, includePatch: boolean): Promise<DiffPayload | null> {
    const { root, prefix } = await this.scope();
    if (!root || base === head) {
      return null;
    }
    const scope = prefix ? [`--relative=${prefix}`] : [];
    const [numstat, statuses] = await Promise.all([
      this.git(root, ["diff", "--numstat", "--no-renames", ...scope, base, head]),
      this.git(root, ["diff", "--name-status", "--no-renames", ...scope, base, head])
    ]);
    const statusByPath = new Map<string, DiffFile["status"]>();
    for (const line of (statuses ?? "").split("\n")) {
      const parts = line.split("\t");
      if (parts.length >= 2) {
        statusByPath.set(parts[parts.length - 1], parts[0].startsWith("A") ? "added" : parts[0].startsWith("D") ? "deleted" : "modified");
      }
    }
    const files: DiffFile[] = [];
    for (const line of (numstat ?? "").split("\n")) {
      const parts = line.split("\t");
      if (parts.length === 3) {
        const [added, removed, file] = parts;
        files.push({
          path: file, added: Number.parseInt(added, 10) || 0, removed: Number.parseInt(removed, 10) || 0,
          status: statusByPath.get(file) ?? "modified", binary: added === "-"
        });
      }
    }
    if (files.length === 0) {
      return null;
    }
    const payload: DiffPayload = { base, head, files, truncated: false };
    if (includePatch) {
      let patch = (await this.git(root, ["diff", "-U1", "--no-color", "--no-ext-diff", "--no-renames", ...scope, base, head, "--", ".", ...PATCH_EXCLUDES])) ?? "";
      if (Buffer.byteLength(patch) > MAX_PATCH_BYTES) {
        patch = Buffer.from(patch).subarray(0, MAX_PATCH_BYTES).toString("utf8");
        patch = patch.slice(0, patch.lastIndexOf("\n") + 1);
        payload.truncated = true;
      }
      payload.patch = patch;
    }
    return payload;
  }

  /**
   * Read-only summary of current working-tree changes against HEAD (including untracked source files).
   * Used for viewport diff hunk overlap and local Clarity Card synthesis without modifying the git index.
   */
  async workingTreeSummary(includePatch = true): Promise<WorkingTreeSummary | null> {
    const { root, prefix } = await this.scope();
    if (!root) {
      return null;
    }
    const scope = prefix ? [`--relative=${prefix}`] : [];
    const hasHead = (await this.git(root, ["rev-parse", "--verify", "-q", "HEAD"])) !== null;
    const baseArgs = hasHead ? ["HEAD"] : [];
    const pathArgs = prefix ? ["--", prefix, ...PATCH_EXCLUDES] : ["--", ".", ...PATCH_EXCLUDES];
    const [numstat, statuses, rawPatch, untrackedOut] = await Promise.all([
      this.git(root, ["diff", "--numstat", "--no-renames", ...scope, ...baseArgs, ...pathArgs]),
      this.git(root, ["diff", "--name-status", "--no-renames", ...scope, ...baseArgs, ...pathArgs]),
      this.git(root, ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", ...scope, ...baseArgs, ...pathArgs]),
      this.git(root, ["ls-files", "--others", "--exclude-standard", ...(prefix ? ["--", prefix] : [])])
    ]);

    const statusByPath = new Map<string, DiffFile["status"]>();
    for (const line of (statuses ?? "").split("\n")) {
      const parts = line.split("\t");
      if (parts.length >= 2) {
        statusByPath.set(
          parts[parts.length - 1],
          parts[0].startsWith("A") ? "added" : parts[0].startsWith("D") ? "deleted" : "modified"
        );
      }
    }

    const files: DiffFile[] = [];
    const seen = new Set<string>();
    for (const line of (numstat ?? "").split("\n")) {
      const parts = line.split("\t");
      if (parts.length === 3) {
        const [added, removed, file] = parts;
        seen.add(file);
        files.push({
          path: file,
          added: Number.parseInt(added, 10) || 0,
          removed: Number.parseInt(removed, 10) || 0,
          status: statusByPath.get(file) ?? "modified",
          binary: added === "-"
        });
      }
    }

    let patch = rawPatch ?? "";
    if (Buffer.byteLength(patch) > MAX_PATCH_BYTES) {
      patch = Buffer.from(patch).subarray(0, MAX_PATCH_BYTES).toString("utf8");
      patch = patch.slice(0, patch.lastIndexOf("\n") + 1);
    }
    const hunks = parseUnifiedDiffHunks(patch);

    // Include untracked source files (read-only) so brand-new AI-created files count toward hunks & clarity cards.
    const untrackedPaths = (untrackedOut ?? "")
      .split("\n")
      .map((p) => p.trim())
      .filter((p) => p && !IGNORED_UNTRACKED_RE.test(p))
      .slice(0, MAX_UNTRACKED_FILES);
    for (const relFromRoot of untrackedPaths) {
      const rel = prefix && relFromRoot.startsWith(`${prefix}/`) ? relFromRoot.slice(prefix.length + 1) : relFromRoot;
      if (seen.has(rel)) {
        continue;
      }
      const abs = path.join(root, relFromRoot);
      try {
        const info = await stat(abs);
        if (!info.isFile() || info.size > MAX_UNTRACKED_BYTES) {
          continue;
        }
        const content = await readFile(abs, "utf8");
        if (content.includes("\u0000")) {
          continue;
        }
        const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;
        if (lineCount <= 0) {
          continue;
        }
        seen.add(rel);
        files.push({ path: rel, added: lineCount, removed: 0, status: "added", binary: false });
        hunks.push({ file_path: rel, start_line: 1, end_line: lineCount, added: lineCount, removed: 0 });
      } catch {
        // Ignore transient/unreadable files.
      }
    }

    const totalChangedLines = files.reduce((sum, f) => sum + (f.binary ? 0 : f.added + f.removed), 0);
    if (files.length === 0 && hunks.length === 0) {
      return null;
    }
    return {
      files,
      hunks,
      totalChangedLines,
      patch: includePatch ? patch : ""
    };
  }
}
