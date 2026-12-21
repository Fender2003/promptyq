import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { GitWorkspace, normalizeRemote } from "../src/git";

function repo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "piq-repo-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(path.join(dir, "app.ts"), "export const total = (x: number) => x;\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  return dir;
}

describe("normalizeRemote", () => {
  it("produces the same key as the Python hook for ssh and https remotes", () => {
    expect(normalizeRemote("git@github.com:Acme/shop-api.git")).toBe("github.com/Acme/shop-api");
    expect(normalizeRemote("https://GitHub.com/Acme/shop-api/")).toBe("github.com/Acme/shop-api");
  });
});

describe("GitWorkspace", () => {
  it("diffs agent changes including untracked files without touching the index", async () => {
    const dir = repo();
    const ws = new GitWorkspace(dir);
    const base = await ws.snapshot();
    writeFileSync(path.join(dir, "app.ts"), "export const total = (x: number) => x * 2;\n");
    writeFileSync(path.join(dir, "util.ts"), "export const one = 1;\n");
    const head = await ws.snapshot();
    const diff = await ws.diff(base!, head!, true);

    expect(diff?.files.map((f) => [f.path, f.status])).toEqual([["app.ts", "modified"], ["util.ts", "added"]]);
    expect(diff?.patch).toContain("+export const total = (x: number) => x * 2;");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: dir }).toString()).toBe(" M app.ts\n?? util.ts\n");
    expect((await ws.diff(base!, head!, false))?.patch).toBeUndefined();
    expect((await ws.identity()).name).toBe(path.basename(dir));
  });

  it("treats a folder inside an unrelated repo (no remote) as its own project, diffing only that folder", async () => {
    const dir = repo();
    const project = path.join(dir, "promptyq-test-project");
    mkdirSync(project);
    writeFileSync(path.join(project, "main.py"), "print('hi')\n");
    const ws = new GitWorkspace(project);
    expect((await ws.identity()).name).toBe("promptyq-test-project");
    const base = await ws.snapshot();
    writeFileSync(path.join(project, "main.py"), "print('hello')\n");
    writeFileSync(path.join(dir, "elsewhere.txt"), "unrelated\n");
    const diff = await ws.diff(base!, (await ws.snapshot())!, true);
    expect(diff?.files.map((f) => f.path)).toEqual(["main.py"]);
    expect(diff?.patch).not.toContain("elsewhere");
  });

  it("keeps a subfolder of a repo with a remote in the repo's project, except under a home-directory repo", async () => {
    const dir = repo();
    execFileSync("git", ["remote", "add", "origin", "git@github.com:Acme/shop-api.git"], { cwd: dir });
    mkdirSync(path.join(dir, "src"));
    expect((await new GitWorkspace(path.join(dir, "src")).identity()).name).toBe("shop-api");
    expect((await new GitWorkspace(path.join(dir, "src"), undefined, dir).identity()).name).toBe("src");
  });

  it("returns null outside a repository", async () => {
    const ws = new GitWorkspace(mkdtempSync(path.join(tmpdir(), "piq-plain-")));
    expect(await ws.snapshot()).toBeNull();
  });
});
