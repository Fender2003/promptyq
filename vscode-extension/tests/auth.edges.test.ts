import * as http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SignInFlight, newSignIn, type SignInAttempt } from "../src/auth";
import { startLoopback, type LoopbackListener } from "../src/loopback";
import { prepareCallback } from "../src/signInCallback";

/** Manual timers so timeouts are deterministic. */
function manualTimers() {
  let next = 1;
  const pending = new Map<number, () => void>();
  return {
    timers: {
      set: (fn: () => void) => { const id = next++; pending.set(id, fn); return id; },
      clear: (handle: unknown) => { pending.delete(handle as number); }
    },
    fireAll: () => { for (const [id, fn] of [...pending]) { pending.delete(id); fn(); } },
    get count() { return pending.size; }
  };
}

const q = (state: string, code = "code-1") => new URLSearchParams({ code, state }).toString();

describe("SignInFlight edge cases", () => {
  it("callback() is idle with no sign-in, and again after one ends", async () => {
    const flight = new SignInFlight(manualTimers().timers);
    expect(flight.callback(q("anything"))).toBe("idle");
    const a = flight.start(newSignIn(), 1000);
    expect(flight.callback(q(a.pending.state))).toBe("accepted");
    expect(flight.callback(q(a.pending.state, "again"))).toBe("idle");
    expect(await a.outcome).toEqual({ kind: "code", code: "code-1" });
    expect(flight.current).toBeUndefined();
  });

  it("cancel() then a late callback is idle and the outcome stays cancelled", async () => {
    const flight = new SignInFlight(manualTimers().timers);
    const a = flight.start(newSignIn(), 1000);
    a.cancel();
    expect(flight.callback(q(a.pending.state))).toBe("idle");
    a.complete("late");
    expect(await a.outcome).toEqual({ kind: "cancelled" });
  });

  it("supersede race: flight A's callbacks (URI handler or loopback) after B started never complete anything", async () => {
    const t = manualTimers();
    const flight = new SignInFlight(t.timers);
    const a = flight.start(newSignIn(), 1000);
    const b = flight.start(newSignIn(), 1000);
    expect(await a.outcome).toEqual({ kind: "superseded" });
    expect(flight.callback(q(a.pending.state, "code-for-a"))).toBe("rejected");
    a.complete("code-for-a"); // A's loopback listener resolving late
    expect(flight.current).toBe(b);
    expect(t.count).toBe(1); // only B's timer is left
    expect(flight.callback(q(b.pending.state, "code-for-b"))).toBe("accepted");
    expect(await b.outcome).toEqual({ kind: "code", code: "code-for-b" });
  });

  it("a superseded attempt's timer can't fire a timeout into the new attempt", async () => {
    const t = manualTimers();
    const flight = new SignInFlight(t.timers);
    flight.start(newSignIn(), 1000);
    const b = flight.start(newSignIn(), 1000);
    t.fireAll();
    expect(await b.outcome).toEqual({ kind: "timeout" });
    expect(flight.current).toBeUndefined();
  });

  it("an attempt that ended doesn't clear the newer active attempt", async () => {
    const flight = new SignInFlight(manualTimers().timers);
    const a = flight.start(newSignIn(), 1000);
    const b = flight.start(newSignIn(), 1000);
    a.cancel(); // already superseded: no effect
    expect(flight.current).toBe(b);
  });

  it("rejects a callback with the right state but no code, an empty code, or a duplicated state; current keeps waiting", () => {
    const flight = new SignInFlight(manualTimers().timers);
    const a = flight.start(newSignIn(), 1000);
    expect(flight.callback(`state=${a.pending.state}`)).toBe("rejected");
    expect(flight.callback(`code=&state=${a.pending.state}`)).toBe("rejected");
    expect(flight.callback(`code=x&state=forged&state=${a.pending.state}`)).toBe("rejected");
    expect(flight.callback("")).toBe("rejected");
    expect(flight.current).toBe(a);
  });

  it("accepts a query with a leading '?' and extra editor parameters (windowId)", async () => {
    const flight = new SignInFlight(manualTimers().timers);
    const a = flight.start(newSignIn(), 1000);
    expect(flight.callback(`?windowId=3&code=c9&state=${a.pending.state}`)).toBe("accepted");
    expect(await a.outcome).toEqual({ kind: "code", code: "c9" });
  });

  it("onSettled listeners run once, in order, even if one throws; late listeners run immediately", async () => {
    const flight = new SignInFlight(manualTimers().timers);
    const a = flight.start(newSignIn(), 1000);
    const calls: string[] = [];
    a.onSettled(() => calls.push("one"));
    a.onSettled(() => { calls.push("boom"); throw new Error("x"); });
    a.onSettled(() => calls.push("three"));
    a.cancel();
    a.cancel();
    flight.supersedePending();
    a.onSettled(() => calls.push("late"));
    expect(calls).toEqual(["one", "boom", "three", "late"]);
  });

  it("supersedePending() with nothing pending is a no-op; repeated starts stack nothing", async () => {
    const t = manualTimers();
    const flight = new SignInFlight(t.timers);
    flight.supersedePending();
    const attempts: SignInAttempt[] = [];
    for (let i = 0; i < 5; i += 1) attempts.push(flight.start(newSignIn(), 1000));
    expect(t.count).toBe(1);
    const outcomes = await Promise.all(attempts.slice(0, 4).map((x) => x.outcome));
    expect(outcomes.every((o) => o.kind === "superseded")).toBe(true);
    expect(flight.current).toBe(attempts[4]);
  });
});

// --- SignInFlight + real loopback listeners, wired through prepareCallback exactly as promptyq.connect does -------------

const listeners: LoopbackListener[] = [];
afterEach(() => { listeners.splice(0).forEach((l) => l.close()); });

async function startWired(flight: SignInFlight, timeoutMs = 60_000): Promise<{ attempt: SignInAttempt; loopback: LoopbackListener; redirectUri: string }> {
  const pending = newSignIn();
  const attempt = flight.start(pending, timeoutMs);
  let loopback!: LoopbackListener;
  const { redirectUri, via } = await prepareCallback({
    choice: "loopback", attempt, timeoutMs, startLoopback,
    editorRedirect: async () => "vscode://promptyq.promptyq-vscode/auth-callback",
    track: (l) => { loopback = l; listeners.push(l); }
  });
  expect(via).toBe("loopback");
  return { attempt, loopback, redirectUri };
}

function get(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    http.get(url, { agent: false }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); }).on("error", reject);
  });
}

describe("SignInFlight + loopback listener (extension wiring)", () => {
  it("a loopback callback completes the attempt and closes the listener", async () => {
    const flight = new SignInFlight();
    const { attempt, loopback, redirectUri } = await startWired(flight);
    expect(await get(`${redirectUri}?${q(attempt.pending.state, "via-loopback")}`)).toBe(200);
    expect(await attempt.outcome).toEqual({ kind: "code", code: "via-loopback" });
    await loopback.whenClosed;
    flight.supersedePending();
  });

  it("supersede race: after B starts, A's tab gets 'replaced' (410) and never a code; A's state on B's port is a mismatch; B completes", async () => {
    const flight = new SignInFlight();
    const a = await startWired(flight);
    const b = await startWired(flight);
    expect(await a.attempt.outcome).toEqual({ kind: "superseded" });
    expect(a.loopback.retired).toBe(true);
    expect(await get(`${a.redirectUri}?${q(a.attempt.pending.state, "old")}`)).toBe(410);
    expect(await get(`${b.redirectUri}?${q(a.attempt.pending.state, "old")}`)).toBe(400);
    expect(flight.current).toBe(b.attempt);
    expect(await get(`${b.redirectUri}?${q(b.attempt.pending.state, "new")}`)).toBe(200);
    expect(await b.attempt.outcome).toEqual({ kind: "code", code: "new" });
    expect(await a.loopback.code).toBeUndefined();
  });

  it("a callback already in flight to A's port when B starts can't complete B", async () => {
    const flight = new SignInFlight();
    const a = await startWired(flight);
    const late = get(`${a.redirectUri}?${q(a.attempt.pending.state, "racing")}`); // request sent, not yet handled
    const b = await startWired(flight);
    const status = await late;
    expect([200, 410]).toContain(status); // either it beat the supersede or it saw "replaced"
    expect(flight.current === b.attempt || flight.current === undefined).toBe(true);
    if (flight.current === b.attempt) {
      expect(await get(`${b.redirectUri}?${q(b.attempt.pending.state, "b-code")}`)).toBe(200);
      expect(await b.attempt.outcome).toEqual({ kind: "code", code: "b-code" });
    }
    const outcomeA = await a.attempt.outcome;
    expect(outcomeA.kind === "superseded" || (outcomeA.kind === "code" && outcomeA.code === "racing")).toBe(true);
    a.loopback.close();
  });

  it("first channel wins: the URI handler completing closes the loopback listener", async () => {
    const flight = new SignInFlight();
    const { attempt, loopback, redirectUri } = await startWired(flight);
    expect(flight.callback(q(attempt.pending.state, "via-uri"))).toBe("accepted");
    expect(await attempt.outcome).toEqual({ kind: "code", code: "via-uri" });
    expect(loopback.closed).toBe(true);
    await expect(get(`${redirectUri}?${q(attempt.pending.state, "via-loopback")}`)).rejects.toThrow();
  });

  it("cancel and timeout close the listener (not retire)", async () => {
    const flight = new SignInFlight();
    const c = await startWired(flight);
    c.attempt.cancel();
    expect(c.loopback.closed).toBe(true);
    const t = await startWired(flight, 30);
    expect(await t.attempt.outcome).toEqual({ kind: "timeout" });
    await t.loopback.whenClosed;
    expect(t.loopback.retired).toBe(false);
  });

  it("signing in another way (supersedePending) retires the listener: the old tab learns it was replaced", async () => {
    const flight = new SignInFlight();
    const { attempt, loopback, redirectUri } = await startWired(flight);
    flight.supersedePending();
    expect(await attempt.outcome).toEqual({ kind: "superseded" });
    expect(await loopback.code).toBeUndefined();
    expect(await get(`${redirectUri}?${q(attempt.pending.state, "x")}`)).toBe(410);
  });

  it("the attempt superseded while its listener was still starting: the listener is retired at once", async () => {
    const flight = new SignInFlight();
    const pending = newSignIn();
    const attempt = flight.start(pending, 60_000);
    let loopback!: LoopbackListener;
    const preparing = prepareCallback({
      choice: "loopback", attempt, timeoutMs: 60_000, startLoopback,
      editorRedirect: async () => "vscode://x", track: (l) => { loopback = l; listeners.push(l); }
    });
    flight.start(newSignIn(), 60_000); // user clicked Sign in again before listen() finished
    await preparing;
    expect(loopback.retired || loopback.closed).toBe(true);
    flight.supersedePending();
  });
});

// --- promptyq.connect in a (fake) VS Code: loopback when local, vscode:// when remote or when listen() fails ----------

type Handler = (...args: unknown[]) => unknown;
const vscodeState = vi.hoisted(() => ({
  remoteName: undefined as string | undefined,
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  uriHandler: undefined as undefined | { handleUri(uri: { path: string; query: string }): void },
  opened: [] as string[],
  warnings: [] as string[],
  errors: [] as string[],
  progressCancel: [] as Array<() => void>,
  failListen: false,
  uiKind: 1,
  callbackSetting: undefined as string | undefined
}));

vi.mock("../src/loopback", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/loopback")>();
  return {
    ...actual,
    startLoopback: (options: Parameters<typeof actual.startLoopback>[0]) =>
      vscodeState.failListen ? Promise.reject(new Error("EACCES")) : actual.startLoopback(options)
  };
});

vi.mock("vscode", () => {
  /** Anything not modelled below: a callable, constructible, chainable no-op (never thenable). */
  const deep = (): unknown => new Proxy(function () { /* no-op */ }, {
    get: (_t, key) => (key === "then" || typeof key === "symbol" ? undefined : key === "dispose" ? () => undefined : deep()),
    apply: () => deep(),
    construct: () => deep() as object
  });
  const withDefaults = <T extends object>(known: T): T => new Proxy(known, {
    get: (target, key) => (key in target ? (target as Record<string | symbol, unknown>)[key] : key === "then" ? undefined : deep())
  });
  const disposable = { dispose: () => undefined };
  const event = () => disposable;
  const config = {
    get: (key: string, fallback?: unknown) =>
      key === "serverUrl" ? "https://server.example" : key === "signInCallback" ? (vscodeState.callbackSetting ?? fallback) : fallback,
    inspect: (key: string) =>
      key === "serverUrl" ? { globalValue: "https://server.example" }
        : key === "signInCallback" && vscodeState.callbackSetting ? { globalValue: vscodeState.callbackSetting } : {},
    update: async () => undefined
  };
  const uri = (text: string) => ({ toString: () => text, fsPath: text, scheme: text.split(":")[0], path: "", query: "" });
  return withDefaults({
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    UIKind: { Desktop: 1, Web: 2 },
    EventEmitter: class { event = () => disposable; fire() { /* no-op */ } dispose() { /* no-op */ } },
    Disposable: class { static from() { return disposable; } dispose() { /* no-op */ } },
    ShellExecution: class {},
    ProcessExecution: class {},
    TaskGroup: { Test: {}, Build: {} },
    ViewColumn: { One: 1, Two: 2, Beside: -2, Active: -1 },
    ProgressLocation: { Notification: 15 },
    ConfigurationTarget: { Global: 1 },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    Uri: withDefaults({ parse: uri, file: uri, joinPath: (_base: unknown, ...parts: string[]) => uri(parts.join("/")) }),
    env: withDefaults({
      get remoteName() { return vscodeState.remoteName; },
      get uiKind() { return vscodeState.uiKind; },
      uriScheme: "vscode",
      sessionId: "session-1",
      openExternal: async (target: unknown) => { vscodeState.opened.push(String(target)); return true; },
      asExternalUri: async (u: unknown) => u
    }),
    workspace: withDefaults({
      getConfiguration: () => config,
      workspaceFolders: undefined,
      getWorkspaceFolder: () => undefined,
      asRelativePath: (p: unknown) => String(p),
      onDidChangeTextDocument: event,
      onDidChangeConfiguration: event
    }),
    languages: withDefaults({ getDiagnostics: () => [], onDidChangeDiagnostics: event }),
    tasks: withDefaults({ onDidEndTaskProcess: event }),
    extensions: withDefaults({ getExtension: () => undefined }),
    commands: withDefaults({
      registerCommand: (name: string, fn: Handler) => { vscodeState.commands.set(name, fn); return disposable; },
      executeCommand: async (name: string, ...args: unknown[]) => vscodeState.commands.get(name)?.(...args)
    }),
    window: withDefaults({
      activeTextEditor: undefined,
      state: { focused: true },
      registerUriHandler: (handler: typeof vscodeState.uriHandler) => { vscodeState.uriHandler = handler; return disposable; },
      registerWebviewViewProvider: () => disposable,
      onDidEndTerminalShellExecution: event,
      onDidChangeWindowState: event,
      onDidChangeTextEditorVisibleRanges: event,
      onDidChangeActiveTextEditor: event,
      setStatusBarMessage: () => disposable,
      showInformationMessage: async () => undefined,
      showWarningMessage: async (message: string) => { vscodeState.warnings.push(message); return undefined; },
      showErrorMessage: async (message: string) => { vscodeState.errors.push(message); return undefined; },
      showInputBox: async () => undefined,
      withProgress: (_options: unknown, task: (p: unknown, c: unknown) => Promise<unknown>) =>
        task({ report: () => undefined }, {
          onCancellationRequested: (fn: () => void) => { vscodeState.progressCancel.push(fn); return disposable; }
        })
    })
  });
});

describe("promptyq.connect redirect choice (activated extension with a fake vscode API)", () => {
  const stored: string[] = [];
  let activated = false;

  async function activateOnce(): Promise<void> {
    if (activated) return;
    const os = await import("node:os");
    const fs = await import("node:fs");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pq-auth-edges-"));
    const context = {
      subscriptions: [] as unknown[],
      extensionMode: 1,
      extensionPath: dir,
      extensionUri: { fsPath: dir, toString: () => dir },
      globalStorageUri: { fsPath: dir },
      extension: { id: "promptyq.promptyq-vscode", packageJSON: { version: "0.0.0" } },
      secrets: { get: async () => undefined, store: async (_key: string, value: string) => { stored.push(value); }, delete: async () => undefined },
      globalState: { get: () => true, update: async () => undefined, keys: () => [] },
      workspaceState: { get: () => undefined, update: async () => undefined, keys: () => [] }
    };
    const extension = await import("../src/extension");
    await extension.activate(context as never);
    activated = true;
  }

  async function connect(): Promise<URL> {
    const before = vscodeState.opened.length;
    void vscodeState.commands.get("promptyq.connect")!();
    await vi.waitFor(() => expect(vscodeState.opened.length).toBe(before + 1));
    const opened = new URL(vscodeState.opened[vscodeState.opened.length - 1]);
    expect(opened.origin + opened.pathname).toBe("https://server.example/auth/vscode");
    return opened;
  }

  afterEach(() => {
    vscodeState.remoteName = undefined;
    vscodeState.failListen = false;
    vscodeState.uiKind = 1;
    vscodeState.callbackSetting = undefined;
    vi.unstubAllGlobals();
  });

  function stubToken(token: string) {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ access_token: token, user: { email: "dev@example.com" } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("local extension host: redirect_uri is the loopback listener, and a browser hit on it signs in", async () => {
    await activateOnce();
    const fetchMock = stubToken("tok-local");
    const opened = await connect();
    const redirect = opened.searchParams.get("redirect_uri")!;
    expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth-callback$/);
    const state = opened.searchParams.get("state")!;
    expect(await get(`${redirect}?${q(state, "loop-code")}`)).toBe(200);
    await vi.waitFor(() => expect(stored).toContain("tok-local"));
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.code).toBe("loop-code");
    expect(body.redirect_uri).toBe(redirect); // the server checks it against the code's redirect
    expect(fetchMock.mock.calls[0][0]).toBe("https://server.example/auth/vscode/token");
  });

  it("remote extension host (SSH/WSL/Codespaces): falls back to the vscode:// URI handler, no listener", async () => {
    await activateOnce();
    vscodeState.remoteName = "ssh-remote";
    stubToken("tok-remote");
    const opened = await connect();
    expect(opened.searchParams.get("redirect_uri")).toBe("vscode://promptyq.promptyq-vscode/auth-callback");
    const state = opened.searchParams.get("state")!;
    vscodeState.uriHandler!.handleUri({ path: "/auth-callback", query: q(state, "uri-code") });
    await vi.waitFor(() => expect(stored).toContain("tok-remote"));
  });

  it("local host but listen() fails: falls back to the vscode:// URI handler", async () => {
    await activateOnce();
    vscodeState.failListen = true;
    stubToken("tok-fallback");
    const opened = await connect();
    expect(opened.searchParams.get("redirect_uri")).toBe("vscode://promptyq.promptyq-vscode/auth-callback");
    vscodeState.uriHandler!.handleUri({ path: "/auth-callback", query: q(opened.searchParams.get("state")!, "fb-code") });
    await vi.waitFor(() => expect(stored).toContain("tok-fallback"));
  });

  it("clicking Sign in twice: the first tab's listener says 'replaced', its state is rejected by the URI handler", async () => {
    await activateOnce();
    stubToken("tok-second");
    const first = await connect();
    const second = await connect();
    const firstRedirect = first.searchParams.get("redirect_uri")!;
    expect(firstRedirect).not.toBe(second.searchParams.get("redirect_uri"));
    expect(await get(`${firstRedirect}?${q(first.searchParams.get("state")!, "stale")}`)).toBe(410);
    const warningsBefore = vscodeState.warnings.length;
    vscodeState.uriHandler!.handleUri({ path: "/auth-callback", query: q(first.searchParams.get("state")!, "stale") });
    expect(vscodeState.warnings.length).toBe(warningsBefore + 1);
    expect(vscodeState.warnings.at(-1)).toMatch(/earlier or different sign-in/);
    expect(await get(`${second.searchParams.get("redirect_uri")}?${q(second.searchParams.get("state")!, "fresh")}`)).toBe(200);
    await vi.waitFor(() => expect(stored).toContain("tok-second"));
    expect(vscodeState.warnings.some((w) => /not completed/.test(w))).toBe(false); // the superseded one reports nothing
  });

  it("web UI (vscode.dev) without a remote: uses the vscode:// URI, not a listener", async () => {
    await activateOnce();
    vscodeState.uiKind = 2;
    stubToken("tok-web");
    const opened = await connect();
    expect(opened.searchParams.get("redirect_uri")).toBe("vscode://promptyq.promptyq-vscode/auth-callback");
    vscodeState.uriHandler!.handleUri({ path: "/auth-callback", query: q(opened.searchParams.get("state")!, "web-code") });
    await vi.waitFor(() => expect(stored).toContain("tok-web"));
  });

  it("promptyq.signInCallback = uri forces the URI handler locally; = loopback forces a listener on a remote host", async () => {
    await activateOnce();
    vscodeState.callbackSetting = "uri";
    stubToken("tok-forced-uri");
    const forcedUri = await connect();
    expect(forcedUri.searchParams.get("redirect_uri")).toBe("vscode://promptyq.promptyq-vscode/auth-callback");
    vscodeState.callbackSetting = "loopback";
    vscodeState.remoteName = "ssh-remote";
    stubToken("tok-forced-loop");
    const forcedLoop = await connect();
    const redirect = forcedLoop.searchParams.get("redirect_uri")!;
    expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth-callback$/);
    expect(await get(`${redirect}?${q(forcedLoop.searchParams.get("state")!, "fl")}`)).toBe(200);
    await vi.waitFor(() => expect(stored).toContain("tok-forced-loop"));
  });

  it("the URI handler ignores other paths and is silent with no sign-in in progress", async () => {
    await activateOnce();
    const warningsBefore = vscodeState.warnings.length;
    vscodeState.uriHandler!.handleUri({ path: "/other", query: "code=x&state=y" });
    vscodeState.uriHandler!.handleUri({ path: "/auth-callback", query: "code=x&state=y" });
    expect(vscodeState.warnings.length).toBe(warningsBefore);
  });
});
