import * as http from "node:http";
import * as net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MISMATCH_PAGE, SUCCESS_PAGE, startLoopback, type LoopbackListener } from "../src/loopback";

const open: LoopbackListener[] = [];
async function listen(options: Parameters<typeof startLoopback>[0]): Promise<LoopbackListener> {
  const listener = await startLoopback(options);
  open.push(listener);
  return listener;
}
afterEach(() => { open.splice(0).forEach((l) => l.close()); vi.useRealTimers(); });

interface Reply { status: number; body: string; headers: http.IncomingHttpHeaders }

function request(url: string, init: { method?: string; host?: string; path?: string; agent?: http.Agent | false } = {}): Promise<Reply> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: target.hostname.replace(/^\[|\]$/g, ""), port: target.port,
      path: init.path ?? target.pathname + target.search, method: init.method ?? "GET",
      headers: init.host !== undefined ? { Host: init.host } : undefined, agent: init.agent ?? false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** A raw HTTP/1.1 request line + headers, for request targets http.request won't send as-is. */
function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(text));
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { data += chunk; });
    socket.on("end", () => resolve(data));
    socket.on("close", () => resolve(data));
    socket.on("error", reject);
  });
}

const statusOf = (response: string): number => Number(/^HTTP\/1\.[01] (\d{3})/.exec(response)?.[1] ?? 0);

describe("loopback listener: methods and targets", () => {
  it.each(["HEAD", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"])("%s on the callback path is a 404 and does not end the wait", async (method) => {
    const l = await listen({ state: "st" });
    const res = await request(`${l.redirectUri}?code=c&state=st`, { method });
    expect(res.status).toBe(404);
    expect(l.closed).toBe(false);
    expect((await request(`${l.redirectUri}?code=c&state=st`)).status).toBe(200);
    expect(await l.code).toBe("c");
  });

  it("does not decode lookalike paths into the callback path", async () => {
    const l = await listen({ state: "st" });
    const { origin } = new URL(l.redirectUri);
    for (const path of ["//auth-callback", "/AUTH-CALLBACK", "/%61uth-callback", "/auth-callback%2F", "/auth-callback/", "/x/../auth-callback/"]) {
      expect((await request(origin, { path: `${path}?code=c&state=st` })).status, path).toBe(404);
    }
    expect(l.closed).toBe(false);
  });

  it("requires a Host header that names exactly its own address and port", async () => {
    const l = await listen({ state: "st" });
    const { port } = new URL(l.redirectUri);
    const other = String(Number(port) === 65535 ? 65534 : Number(port) + 1);
    for (const host of ["127.0.0.1", `127.0.0.1:${other}`, `[::1]:${port}`, `127.0.0.1.evil.com:${port}`, `0x7f.1:${port}`]) {
      expect((await request(`${l.redirectUri}?code=c&state=st`, { host })).status, host).toBe(404);
    }
    // No Host header at all (http.request would fill one in, so use a raw HTTP/1.0 request).
    expect(statusOf(await raw(Number(port), "GET /auth-callback?code=c&state=st HTTP/1.0\r\n\r\n"))).toBe(404);
    expect(l.closed).toBe(false);
    expect((await request(`${l.redirectUri}?code=c&state=st`, { host: `127.0.0.1:${port}` })).status).toBe(200);
  });

  it("sends Connection: close and security headers on every page, including 404 and mismatch", async () => {
    const l = await listen({ state: "st" });
    for (const url of [`${l.redirectUri}?code=c&state=nope`, `${new URL(l.redirectUri).origin}/favicon.ico`]) {
      const res = await request(url);
      expect(res.headers.connection).toBe("close");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(res.headers["cache-control"]).toBe("no-store");
    }
  });
});

describe("loopback listener: query handling", () => {
  it("decodes a URL-encoded state and code", async () => {
    const state = "a+b/c=d&e";
    const l = await listen({ state });
    const query = new URLSearchParams({ code: "c0de/+=?&", state }).toString();
    expect((await request(`${l.redirectUri}?${query}`)).status).toBe(200);
    expect(await l.code).toBe("c0de/+=?&");
  });

  it("treats a raw '+' in the query as a space, so an unencoded state with '+' does not match", async () => {
    const l = await listen({ state: "a+b" });
    expect((await request(`${l.redirectUri}?code=c&state=a+b`)).status).toBe(400);
    expect((await request(`${l.redirectUri}?code=c&state=a%2Bb`)).status).toBe(200);
  });

  it("uses the first of duplicated parameters, so a smuggled second state can't win", async () => {
    const l = await listen({ state: "good" });
    expect((await request(`${l.redirectUri}?code=c&state=bad&state=good`)).status).toBe(400);
    expect((await request(`${l.redirectUri}?code=&state=good`)).status).toBe(400); // empty code
    expect(l.closed).toBe(false);
    expect((await request(`${l.redirectUri}?code=first&code=second&state=good&state=bad`)).status).toBe(200);
    expect(await l.code).toBe("first");
  });

  it("survives a very long query (a 431 from Node or a 400) and keeps waiting", async () => {
    const l = await listen({ state: "st" });
    const huge = await request(`${l.redirectUri}?code=c&state=st&pad=${"x".repeat(100_000)}`).catch(() => ({ status: -1 }) as Reply);
    expect([400, 414, 431, -1]).toContain(huge.status);
    const long = await request(`${l.redirectUri}?code=c&state=${"y".repeat(8_000)}`);
    expect(long.status).toBe(400);
    expect(l.closed).toBe(false);
    expect((await request(`${l.redirectUri}?code=ok&state=st`)).status).toBe(200);
    expect(await l.code).toBe("ok");
  });

  it("never echoes the code or the state into its pages", async () => {
    const l = await listen({ state: "st" });
    const mismatch = await request(`${l.redirectUri}?code=<b>secret</b>&state=<i>x</i>`);
    expect(mismatch.body).toBe(MISMATCH_PAGE);
    const ok = await request(`${l.redirectUri}?code=<b>secret</b>&state=st`);
    expect(ok.body).toBe(SUCCESS_PAGE);
    expect(ok.body).not.toContain("secret");
  });

  it("answers an absolute-form request target only via the Host check (no open proxying)", async () => {
    const l = await listen({ state: "st" });
    const { port } = new URL(l.redirectUri);
    const evil = await raw(Number(port), `GET http://evil.example/auth-callback?code=c&state=st HTTP/1.1\r\nHost: evil.example\r\n\r\n`);
    expect(statusOf(evil)).toBe(404);
    expect(l.closed).toBe(false);
  });

  it("rejects a malformed request line without crashing", async () => {
    const l = await listen({ state: "st" });
    const { port } = new URL(l.redirectUri);
    const res = await raw(Number(port), "GARBAGE\r\n\r\n");
    expect(res === "" || statusOf(res) >= 400).toBe(true);
    expect(l.closed).toBe(false);
    expect((await request(`${l.redirectUri}?code=c&state=st`)).status).toBe(200);
  });
});

describe("loopback listener: concurrency and lifetime", () => {
  it("many concurrent wrong-state requests and one right one: the right one wins", async () => {
    const l = await listen({ state: "st" });
    const wrong = Array.from({ length: 20 }, (_, i) => request(`${l.redirectUri}?code=w${i}&state=bad${i}`));
    const right = request(`${l.redirectUri}?code=right&state=st`);
    const results = await Promise.all(wrong);
    expect(results.every((r) => r.status === 400)).toBe(true);
    expect((await right).status).toBe(200);
    expect(await l.code).toBe("right");
  });

  it("concurrent right-state callbacks resolve exactly one code, from a request that got the success page", async () => {
    const l = await listen({ state: "st" });
    const replies = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => request(`${l.redirectUri}?code=c${i}&state=st`)));
    const code = await l.code;
    const succeeded = replies.flatMap((r, i) => (r.status === "fulfilled" && r.value.status === 200 ? [`c${i}`] : []));
    expect(succeeded).toContain(code);
    for (const r of replies) if (r.status === "fulfilled") expect([200, 404]).toContain(r.value.status);
    await vi.waitFor(() => expect(l.closed).toBe(true));
  });

  it("a request on a connection opened before close() gets a 404, never the success page", async () => {
    const l = await listen({ state: "st" });
    const { port } = new URL(l.redirectUri);
    const socket = net.connect(Number(port), "127.0.0.1");
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    l.close();
    expect(await l.code).toBeUndefined();
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { data += chunk; });
    const ended = new Promise<void>((resolve) => { socket.on("close", () => resolve()); socket.on("error", () => resolve()); });
    socket.write(`GET /auth-callback?code=late&state=st HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
    await ended;
    expect(data === "" || statusOf(data) === 404).toBe(true);
    expect(data).not.toContain("Signed in");
    expect(await l.code).toBeUndefined();
  });

  it("a request after close() is refused and does not resolve a code", async () => {
    const l = await listen({ state: "st" });
    l.close();
    await expect(request(`${l.redirectUri}?code=late&state=st`)).rejects.toThrow();
    expect(await l.code).toBeUndefined();
  });

  it("close() after the code arrived keeps the code", async () => {
    const l = await listen({ state: "st" });
    expect((await request(`${l.redirectUri}?code=kept&state=st`)).status).toBe(200);
    l.close();
    expect(await l.code).toBe("kept");
  });

  it("the timeout is cleared once the code arrives", async () => {
    const l = await listen({ state: "st", timeoutMs: 150 });
    expect((await request(`${l.redirectUri}?code=fast&state=st`)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    expect(await l.code).toBe("fast");
  });

  it("wrong-state requests don't extend or reset the timeout", async () => {
    const l = await listen({ state: "st", timeoutMs: 120 });
    const started = Date.now();
    const poke = setInterval(() => { void request(`${l.redirectUri}?code=x&state=no`).catch(() => undefined); }, 20);
    try {
      expect(await l.code).toBeUndefined();
    } finally {
      clearInterval(poke);
    }
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  // Regression: the handler used to parse request.url against the unbracketed base "http://::1", which `new URL`
  // rejects, so every request to an IPv6 listener was a 400.
  it("listens on [::1] when asked, with a bracketed redirect URI and Host check", async () => {
    let l: LoopbackListener;
    try {
      l = await listen({ state: "st", host: "::1" });
    } catch {
      return; // no IPv6 loopback on this machine
    }
    expect(l.redirectUri).toMatch(/^http:\/\/\[::1\]:\d+\/auth-callback$/);
    const { port } = new URL(l.redirectUri);
    expect((await request(`${l.redirectUri}?code=c&state=st`, { host: `127.0.0.1:${port}` })).status).toBe(404);
    expect((await request(`${l.redirectUri}?code=v6&state=st`)).status).toBe(200);
    expect(await l.code).toBe("v6");
  });

  it("a server error after listening closes the listener (resolving undefined) instead of crashing", async () => {
    let server: http.Server | undefined;
    const factory = ((...args: Parameters<typeof http.createServer>) => {
      server = http.createServer(...(args as [http.RequestListener]));
      return server;
    }) as unknown as typeof http.createServer;
    const l = await listen({ state: "st", createServer: factory });
    server!.emit("error", new Error("boom"));
    expect(l.closed).toBe(true);
    expect(await l.code).toBeUndefined();
  });

  it("two listeners never share a port and one closing leaves the other working", async () => {
    const a = await listen({ state: "a" });
    const b = await listen({ state: "b" });
    a.close();
    expect((await request(`${b.redirectUri}?code=cb&state=b`)).status).toBe(200);
    expect(await b.code).toBe("cb");
    expect(await a.code).toBeUndefined();
  });
});

describe("loopback listener: retire()", () => {
  it("retire() after the code arrived changes nothing: the code stays and the listener is closed", async () => {
    const l = await listen({ state: "st", timeoutMs: 60_000 });
    expect((await request(`${l.redirectUri}?code=kept&state=st`)).status).toBe(200);
    l.retire();
    expect(await l.code).toBe("kept");
    await l.whenClosed;
  });

  it("a retired listener still 404s other paths/methods/hosts and answers every callback (even a wrong state) with 410", async () => {
    const l = await listen({ state: "st", timeoutMs: 60_000 });
    l.retire();
    const { origin, port } = new URL(l.redirectUri);
    expect((await request(`${origin}/favicon.ico`)).status).toBe(404);
    expect((await request(`${l.redirectUri}?code=c&state=st`, { method: "POST" })).status).toBe(404);
    expect((await request(`${l.redirectUri}?code=c&state=st`, { host: `localhost:${port}` })).status).toBe(404);
    expect((await request(`${l.redirectUri}?code=c&state=st`)).status).toBe(410);
    expect((await request(`${l.redirectUri}?code=c&state=other`)).status).toBe(410);
    expect(await l.code).toBeUndefined();
    expect(l.closed).toBe(false);
  });

  it("a retired listener closes at its timeout; retire() and close() are idempotent in any order", async () => {
    const l = await listen({ state: "st", timeoutMs: 40 });
    l.retire();
    l.retire();
    await l.whenClosed;
    expect(l.closed).toBe(true);
    l.retire();
    l.close();
    await expect(request(`${l.redirectUri}?code=c&state=st`)).rejects.toThrow();
  });
});
