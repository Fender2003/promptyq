import * as http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MISMATCH_PAGE, REPLACED_PAGE, SUCCESS_PAGE, startLoopback, type LoopbackListener } from "../src/loopback";

const open: LoopbackListener[] = [];
async function listen(options: Parameters<typeof startLoopback>[0]): Promise<LoopbackListener> {
  const listener = await startLoopback(options);
  open.push(listener);
  return listener;
}
afterEach(() => { open.splice(0).forEach((l) => l.close()); vi.useRealTimers(); });

/** A raw request so we control method and Host header. */
function request(url: string, init: { method?: string; host?: string } = {}): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: target.hostname.replace(/^\[|\]$/g, ""), port: target.port, path: target.pathname + target.search,
      method: init.method ?? "GET", headers: init.host ? { Host: init.host } : undefined, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("loopback sign-in listener", () => {
  it("listens on 127.0.0.1 at a random port with the exact callback path", async () => {
    const a = await listen({ state: "s1" });
    const b = await listen({ state: "s2" });
    expect(a.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d{4,5}\/auth-callback$/);
    expect(a.redirectUri).not.toBe(b.redirectUri);
  });

  it("resolves the code for the right state, shows the success page and closes", async () => {
    const l = await listen({ state: "good-state" });
    const res = await request(`${l.redirectUri}?code=the-code&state=good-state`);
    expect(res.status).toBe(200);
    expect(res.body).toBe(SUCCESS_PAGE);
    expect(res.body).toContain("Sign-in sent to VS Code — you can close this tab and return to VS Code.");
    expect(res.body).not.toMatch(/signed in to/i); // the editor hasn't exchanged the code yet
    expect(res.body).not.toContain("the-code");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(await l.code).toBe("the-code");
    await vi.waitFor(() => expect(l.closed).toBe(true));
    await expect(request(`${l.redirectUri}?code=again&state=good-state`)).rejects.toThrow(); // port no longer open
  });

  it("answers a wrong or missing state with an error page and keeps waiting", async () => {
    const l = await listen({ state: "good-state" });
    const wrong = await request(`${l.redirectUri}?code=x&state=old-state`);
    expect(wrong.status).toBe(400);
    expect(wrong.body).toBe(MISMATCH_PAGE);
    expect((await request(`${l.redirectUri}?code=x`)).status).toBe(400);
    expect((await request(`${l.redirectUri}?state=good-state`)).status).toBe(400); // no code
    expect(l.closed).toBe(false);
    expect((await request(`${l.redirectUri}?code=real&state=good-state`)).status).toBe(200);
    expect(await l.code).toBe("real");
  });

  it("404s other paths, methods and Host headers without ending the wait", async () => {
    const l = await listen({ state: "st" });
    const base = new URL(l.redirectUri);
    expect((await request(`${base.origin}/?code=c&state=st`)).status).toBe(404);
    expect((await request(`${base.origin}/auth-callback/x?code=c&state=st`)).status).toBe(404);
    expect((await request(`${base.origin}/favicon.ico`)).status).toBe(404);
    expect((await request(`${l.redirectUri}?code=c&state=st`, { method: "POST" })).status).toBe(404);
    expect((await request(`${l.redirectUri}?code=c&state=st`, { host: `evil.example:${base.port}` })).status).toBe(404); // DNS rebinding
    expect((await request(`${l.redirectUri}?code=c&state=st`, { host: `localhost:${base.port}` })).status).toBe(404);
    expect(l.closed).toBe(false);
    expect((await request(`${l.redirectUri}?code=c&state=st`)).status).toBe(200);
    expect(await l.code).toBe("c");
  });

  it("close() (cancel / the URI handler won) resolves undefined, frees the port and is idempotent", async () => {
    const l = await listen({ state: "st" });
    l.close();
    l.close();
    expect(l.closed).toBe(true);
    expect(await l.code).toBeUndefined();
    await expect(request(`${l.redirectUri}?code=c&state=st`)).rejects.toThrow();
  });

  it("closes itself after timeoutMs", async () => {
    const l = await listen({ state: "st", timeoutMs: 20 });
    expect(await l.code).toBeUndefined();
    expect(l.closed).toBe(true);
  });

  it("rejects when it cannot listen, so the caller can fall back to the URI handler", async () => {
    const blocker = http.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const occupiedPort = (blocker.address() as { port: number }).port;
    const factory = ((...args: Parameters<typeof http.createServer>) => {
      const server = http.createServer(...(args as [http.RequestListener]));
      const origListen = server.listen.bind(server);
      server.listen = ((_port: unknown, host: unknown, cb: unknown) =>
        origListen(occupiedPort, host as string, cb as () => void)) as typeof server.listen;
      return server;
    }) as unknown as typeof http.createServer;
    try {
      await expect(startLoopback({ state: "st", createServer: factory })).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("uses the injected server factory", async () => {
    const factory = vi.fn(http.createServer) as unknown as typeof http.createServer;
    const l = await listen({ state: "st", createServer: factory });
    expect(factory).toHaveBeenCalledTimes(1);
    l.close();
  });

  it("retire() keeps the port answering 'replaced' (never a code) until the timeout, then closes", async () => {
    const l = await listen({ state: "st", timeoutMs: 150 });
    l.retire();
    expect(await l.code).toBeUndefined();
    expect(l.retired).toBe(true);
    expect(l.closed).toBe(false);
    const res = await request(`${l.redirectUri}?code=c&state=st`);
    expect(res.status).toBe(410);
    expect(res.body).toBe(REPLACED_PAGE);
    expect(res.body).toContain("This sign-in was replaced by a newer one — use the newest browser tab, or run ‘PromptyQ: Sign In’ again");
    expect((await request(`${new URL(l.redirectUri).origin}/other`)).status).toBe(404);
    await l.whenClosed;
    expect(l.closed).toBe(true);
  });

  it("retire() without a timeout closes at once; close() still works after retire (deactivate)", async () => {
    const quick = await listen({ state: "st" });
    quick.retire();
    expect(quick.closed).toBe(true);
    const l = await listen({ state: "st", timeoutMs: 60_000 });
    l.retire();
    l.close();
    await l.whenClosed;
    await expect(request(`${l.redirectUri}?code=c&state=st`)).rejects.toThrow();
  });
});
