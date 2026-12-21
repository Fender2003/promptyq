import { describe, expect, it } from "vitest";
import { resolveCodexCommand, type FileProbe } from "../src/agents";

const NEW_EXT = "/Users/me/.vscode/extensions/openai.chatgpt-26.51021.22027-darwin-arm64";
const OLD_PINNED = "/Users/me/.vscode/extensions/openai.chatgpt-26.51007.21434-darwin-arm64/bin/macos-aarch64/codex";

function files(existing: string[]): FileProbe {
  return {
    exists: (file) => existing.includes(file),
    list: (dir) => [...new Set(existing.filter((f) => f.startsWith(dir + "/")).map((f) => f.slice(dir.length + 1).split("/")[0]))]
  };
}

describe("resolveCodexCommand", () => {
  const bundled = `${NEW_EXT}/bin/macos-aarch64/codex`;

  it("falls back to the ChatGPT extension's current copy when a pinned path went stale after an update", () => {
    expect(resolveCodexCommand(OLD_PINNED, NEW_EXT, files([bundled]), { PATH: "/usr/bin" }, "darwin")).toBe(bundled);
  });

  it("keeps a configured absolute path that exists", () => {
    expect(resolveCodexCommand("/opt/codex/bin/codex", NEW_EXT, files(["/opt/codex/bin/codex", bundled]), {}, "darwin")).toBe("/opt/codex/bin/codex");
  });

  it("prefers codex on PATH, then the bundled copy, then reports plain codex", () => {
    expect(resolveCodexCommand("codex", NEW_EXT, files(["/usr/local/bin/codex", bundled]), { PATH: "/usr/bin:/usr/local/bin" }, "darwin")).toBe("codex");
    expect(resolveCodexCommand("codex", NEW_EXT, files([bundled]), { PATH: "/usr/bin" }, "darwin")).toBe(bundled);
    expect(resolveCodexCommand("codex", undefined, files([]), { PATH: "/usr/bin" }, "darwin")).toBe("codex");
  });
});
