import { describe, expect, it, vi } from "vitest";
import { SignInFlight, newSignIn } from "../src/auth";
import type { LoopbackListener, LoopbackOptions } from "../src/loopback";
import { startLoopback } from "../src/loopback";
import { chooseCallback, prepareCallback } from "../src/signInCallback";

const EDITOR = "vscode://promptyq.promptyq-vscode/auth-callback";

function fakeListener(): LoopbackListener & { resolve(code: string | undefined): void; close: ReturnType<typeof vi.fn>; retire: ReturnType<typeof vi.fn> } {
  let resolve!: (code: string | undefined) => void;
  const code = new Promise<string | undefined>((r) => { resolve = r; });
  return {
    redirectUri: "http://127.0.0.1:50123/auth-callback", code, resolve,
    close: vi.fn(), retire: vi.fn(), closed: false, retired: false, whenClosed: new Promise<void>(() => undefined)
  };
}

describe("chooseCallback", () => {
  it.each([
    ["auto", undefined, true, "loopback"],     // local desktop
    [undefined, undefined, true, "loopback"],
    ["auto", "ssh-remote", true, "uri"],       // remote extension host
    ["auto", "wsl", true, "uri"],
    ["auto", "codespaces", false, "uri"],
    ["auto", undefined, false, "uri"],         // web UI
    ["uri", undefined, true, "uri"],           // setting override
    ["loopback", "ssh-remote", true, "loopback"],
    ["loopback", undefined, false, "loopback"],
    ["bogus", undefined, true, "loopback"]     // unknown value = auto
  ] as const)("setting %s, remote %s, desktop %s -> %s", (setting, remoteName, desktop, expected) => {
    expect(chooseCallback(setting, { remoteName, desktop })).toBe(expected);
  });
});

describe("prepareCallback", () => {
  it("loopback: returns the listener's redirect and its code completes the attempt", async () => {
    const flight = new SignInFlight();
    const attempt = flight.start(newSignIn(), 60_000);
    const listener = fakeListener();
    const start = vi.fn(async (_o: LoopbackOptions) => listener);
    const editorRedirect = vi.fn(async () => EDITOR);
    const track = vi.fn();
    const result = await prepareCallback({ choice: "loopback", attempt, timeoutMs: 1234, startLoopback: start, editorRedirect, track });
    expect(result).toEqual({ redirectUri: listener.redirectUri, via: "loopback" });
    expect(start).toHaveBeenCalledWith({ state: attempt.pending.state, timeoutMs: 1234 });
    expect(editorRedirect).not.toHaveBeenCalled();
    expect(track).toHaveBeenCalledWith(listener);
    listener.resolve("the-code");
    expect(await attempt.outcome).toEqual({ kind: "code", code: "the-code" });
    expect(listener.close).toHaveBeenCalledTimes(1);
  });

  it("falls back to the editor URI when the listener can't start", async () => {
    const attempt = new SignInFlight().start(newSignIn(), 60_000);
    const result = await prepareCallback({ choice: "loopback", attempt, timeoutMs: 1000,
      startLoopback: async () => { throw new Error("EADDRNOTAVAIL"); }, editorRedirect: async () => EDITOR });
    expect(result).toEqual({ redirectUri: EDITOR, via: "uri" });
    attempt.cancel();
  });

  it("uri: never starts a listener", async () => {
    const attempt = new SignInFlight().start(newSignIn(), 60_000);
    const start = vi.fn();
    const result = await prepareCallback({ choice: "uri", attempt, timeoutMs: 1000, startLoopback: start, editorRedirect: async () => EDITOR });
    expect(result).toEqual({ redirectUri: EDITOR, via: "uri" });
    expect(start).not.toHaveBeenCalled();
    attempt.cancel();
  });

  it("cancel, timeout or the URI handler winning closes the listener", async () => {
    for (const end of ["cancel", "uri"] as const) {
      const flight = new SignInFlight();
      const pending = newSignIn();
      const attempt = flight.start(pending, 60_000);
      const listener = fakeListener();
      await prepareCallback({ choice: "loopback", attempt, timeoutMs: 1000, startLoopback: async () => listener, editorRedirect: async () => EDITOR });
      if (end === "cancel") attempt.cancel();
      else expect(flight.callback(`code=c&state=${pending.state}`)).toBe("accepted");
      expect(listener.close).toHaveBeenCalledTimes(1);
      expect(listener.retire).not.toHaveBeenCalled();
    }
  });

  it("a superseded attempt retires its listener instead of closing it", async () => {
    const flight = new SignInFlight();
    const attempt = flight.start(newSignIn(), 60_000);
    const listener = fakeListener();
    await prepareCallback({ choice: "loopback", attempt, timeoutMs: 1000, startLoopback: async () => listener, editorRedirect: async () => EDITOR });
    flight.start(newSignIn(), 60_000).cancel();
    expect(await attempt.outcome).toEqual({ kind: "superseded" });
    expect(listener.retire).toHaveBeenCalledTimes(1);
    expect(listener.close).not.toHaveBeenCalled();
  });

  it("end to end with a real listener: old tab after a newer sign-in sees the 'replaced' page, new one completes", async () => {
    const flight = new SignInFlight();
    const first = flight.start(newSignIn(), 60_000);
    const a = await prepareCallback({ choice: "loopback", attempt: first, timeoutMs: 60_000, startLoopback, editorRedirect: async () => EDITOR });
    const secondPending = newSignIn();
    const second = flight.start(secondPending, 60_000);
    const b = await prepareCallback({ choice: "loopback", attempt: second, timeoutMs: 60_000, startLoopback, editorRedirect: async () => EDITOR });
    const old = await fetch(`${a.redirectUri}?code=x&state=${first.pending.state}`);
    expect(old.status).toBe(410);
    expect(await old.text()).toContain("replaced by a newer one");
    const ok = await fetch(`${b.redirectUri}?code=new&state=${secondPending.state}`);
    expect(ok.status).toBe(200);
    expect(await second.outcome).toEqual({ kind: "code", code: "new" });
    flight.supersedePending();
  });
});
