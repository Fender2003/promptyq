import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { SignInFlight, authorizeUrl, codeFromCallback, exchangeCode, newSignIn } from "../src/auth";

describe("browser sign-in", () => {
  it("creates a PKCE pair whose challenge is the SHA-256 of the verifier", () => {
    const pending = newSignIn();
    const expected = createHash("sha256").update(pending.verifier).digest("base64url");
    expect(pending.challenge).toBe(expected);
    expect(pending.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newSignIn().state).not.toBe(pending.state);
  });

  it("builds the sign-in URL without leaking the verifier", () => {
    const pending = newSignIn();
    const url = new URL(authorizeUrl("https://server.example", "vscode://promptyq.promptyq-vscode/auth-callback", pending));
    expect(url.origin + url.pathname).toBe("https://server.example/auth/vscode");
    expect(url.searchParams.get("redirect_uri")).toBe("vscode://promptyq.promptyq-vscode/auth-callback");
    expect(url.searchParams.get("challenge")).toBe(pending.challenge);
    expect(url.toString()).not.toContain(pending.verifier);
  });

  it("accepts only callbacks for the sign-in it started", () => {
    const pending = newSignIn();
    expect(codeFromCallback(`code=abc&state=${pending.state}`, pending)).toBe("abc");
    expect(() => codeFromCallback("code=abc&state=forged", pending)).toThrow(/doesn't match/);
    expect(() => codeFromCallback(`state=${pending.state}`, pending)).toThrow();
  });

  it("exchanges the code with the verifier and surfaces server errors", async () => {
    const pending = newSignIn();
    const ok = vi.fn(async () => new Response(JSON.stringify({ access_token: "tok", user: { email: "a@b.co" } }), { status: 200 }));
    expect(await exchangeCode("https://s", "abc", pending, ok as unknown as typeof fetch)).toEqual({ access_token: "tok", user: { email: "a@b.co" } });
    expect(JSON.parse((ok.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual({ code: "abc", code_verifier: pending.verifier });
    const bound = vi.fn(async () => new Response(JSON.stringify({ access_token: "tok" }), { status: 200 }));
    await exchangeCode("https://s", "abc", pending, bound as unknown as typeof fetch, "http://127.0.0.1:5000/auth-callback");
    expect(JSON.parse((bound.mock.calls[0] as unknown as [string, RequestInit])[1].body as string))
      .toEqual({ code: "abc", code_verifier: pending.verifier, redirect_uri: "http://127.0.0.1:5000/auth-callback" });
    const bad = vi.fn(async () => new Response(JSON.stringify({ detail: "Sign-in code is invalid or expired." }), { status: 400 }));
    await expect(exchangeCode("https://s", "abc", pending, bad as unknown as typeof fetch)).rejects.toThrow(/expired/);
  });
});

describe("single-flight sign-in", () => {
  it("a new sign-in supersedes the pending one and runs its cleanup (notification, loopback listener)", async () => {
    const flight = new SignInFlight();
    const first = flight.start(newSignIn(), 60_000);
    const closeFirstListener = vi.fn();
    first.onSettled(closeFirstListener);
    const second = flight.start(newSignIn(), 60_000);
    expect(await first.outcome).toEqual({ kind: "superseded" });
    expect(closeFirstListener).toHaveBeenCalledTimes(1);
    expect(flight.current).toBe(second);
    second.cancel();
    expect(await second.outcome).toEqual({ kind: "cancelled" });
    expect(flight.current).toBeUndefined();
  });

  it("rejects a callback carrying an old state and keeps the current sign-in waiting", async () => {
    const flight = new SignInFlight();
    const old = newSignIn();
    flight.start(old, 60_000);
    const fresh = newSignIn();
    const current = flight.start(fresh, 60_000);
    expect(flight.callback(`code=stale&state=${old.state}`)).toBe("rejected");
    expect(flight.current).toBe(current);
    expect(flight.callback(`code=good&state=${fresh.state}`)).toBe("accepted");
    expect(await current.outcome).toEqual({ kind: "code", code: "good" });
    expect(flight.callback(`code=late&state=${fresh.state}`)).toBe("idle");
  });

  it("first channel wins: a loopback code after the URI handler completed is ignored", async () => {
    const flight = new SignInFlight();
    const pending = newSignIn();
    const attempt = flight.start(pending, 60_000);
    expect(flight.callback(`code=from-uri&state=${pending.state}`)).toBe("accepted");
    attempt.complete("from-loopback");
    expect(await attempt.outcome).toEqual({ kind: "code", code: "from-uri" });
  });

  it("times out and cleans up; late listeners still run", async () => {
    vi.useFakeTimers();
    try {
      const flight = new SignInFlight();
      const attempt = flight.start(newSignIn(), 1000);
      vi.advanceTimersByTime(1000);
      expect(await attempt.outcome).toEqual({ kind: "timeout" });
      const late = vi.fn();
      attempt.onSettled(late);
      expect(late).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sign-in by any other means", () => {
  it("supersedePending() ends the pending browser sign-in quietly and runs its cleanup", async () => {
    const flight = new SignInFlight();
    const attempt = flight.start(newSignIn(), 60_000);
    const closeListener = vi.fn();
    attempt.onSettled(closeListener);
    flight.supersedePending(); // e.g. ‘Sign In with Email and Password’ succeeded
    expect(await attempt.outcome).toEqual({ kind: "superseded" });
    expect(closeListener).toHaveBeenCalledTimes(1);
    expect(flight.current).toBeUndefined();
    expect(() => flight.supersedePending()).not.toThrow(); // nothing pending: no-op
  });
});
