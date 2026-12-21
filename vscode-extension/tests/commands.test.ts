import { describe, expect, it } from "vitest";
import packageJson from "../package.json";

describe("acceptance and rejection commands", () => {
  it("exposes commands for the capture handlers", () => {
    const commands = packageJson.contributes.commands.map((command) => command.command);

    expect(commands).toContain("promptyq.recordAccepted");
    expect(commands).toContain("promptyq.recordRejected");
  });
});
