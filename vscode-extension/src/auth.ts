import { createHash, randomBytes } from "node:crypto";

/**
 * Browser sign-in (like Codex): open the server's sign-in page, get a one-time code back via a loopback listener
 * (local extension host, see loopback.ts) or the editor's URI handler (remote hosts, and as a fallback).
 */

function base64url(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface PendingSignIn {
  state: string;
  verifier: string;
  challenge: string;
}

/** PKCE: only this editor knows `verifier`, so a code that leaks from the browser is useless to anyone else. */
export function newSignIn(): PendingSignIn {
  const verifier = base64url(randomBytes(32));
  return { state: base64url(randomBytes(16)), verifier, challenge: base64url(createHash("sha256").update(verifier).digest()) };
}

export function authorizeUrl(serverUrl: string, redirectUri: string, pending: PendingSignIn): string {
  const query = new URLSearchParams({ redirect_uri: redirectUri, state: pending.state, challenge: pending.challenge });
  return `${serverUrl}/auth/vscode?${query.toString()}`;
}

/** The code from the callback URI's query, after checking it answers the sign-in this editor started. */
export function codeFromCallback(query: string, pending: PendingSignIn): string {
  const params = new URLSearchParams(query);
  const code = params.get("code");
  if (params.get("state") !== pending.state || !code) {
    throw new Error("This sign-in link doesn't match the sign-in started in this window. Run ‘PromptyQ: Sign In’ again.");
  }
  return code;
}

export interface SignInResult {
  access_token: string;
  user?: { email?: string };
}

/** `redirectUri`: the one this sign-in sent; the server checks it matches the code's (defence in depth on top of PKCE). */
export async function exchangeCode(serverUrl: string, code: string, pending: PendingSignIn, fetchImpl: typeof fetch = fetch, redirectUri?: string): Promise<SignInResult> {
  const response = await fetchImpl(`${serverUrl}/auth/vscode/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, code_verifier: pending.verifier, ...(redirectUri ? { redirect_uri: redirectUri } : {}) })
  });
  const body = (await response.json().catch(() => ({}))) as Partial<SignInResult> & { detail?: unknown };
  if (!response.ok || !body.access_token) {
    throw new Error(typeof body.detail === "string" ? body.detail : `HTTP ${response.status}`);
  }
  return { access_token: body.access_token, user: body.user };
}

/** How a browser sign-in attempt ended. `superseded`: the user started another sign-in, which replaced this one. */
export type SignInOutcome =
  | { kind: "code"; code: string }
  | { kind: "cancelled" }
  | { kind: "timeout" }
  | { kind: "superseded" };

export interface SignInAttempt {
  pending: PendingSignIn;
  outcome: Promise<SignInOutcome>;
  /** A code delivered by a channel that already checked the state (the loopback listener). */
  complete(code: string): void;
  cancel(): void;
  /** Runs once when the attempt ends, however it ends (e.g. close the loopback listener and the notification). */
  onSettled(listener: (outcome: SignInOutcome) => void): void;
}

/**
 * Single-flight browser sign-in: at most one attempt is pending per extension host. Starting a new one supersedes
 * the previous (its notification closes, its loopback listener closes), so repeated clicks on Sign in never stack
 * notifications. Callbacks via the vscode:// handler are matched against the CURRENT attempt's state only.
 */
export class SignInFlight {
  private active: (SignInAttempt & { supersede(): void }) | undefined;

  constructor(
    private readonly timers: { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void } = {
      set: (fn, ms) => setTimeout(fn, ms),
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
    }
  ) {}

  get current(): SignInAttempt | undefined {
    return this.active;
  }

  start(pending: PendingSignIn, timeoutMs: number): SignInAttempt {
    this.supersedePending(); // single-flight: a new sign-in replaces the one in progress
    let settle!: (outcome: SignInOutcome) => void;
    const listeners: Array<(outcome: SignInOutcome) => void> = [];
    let settled: SignInOutcome | undefined;
    const outcome = new Promise<SignInOutcome>((resolve) => { settle = resolve; });
    const finish = (result: SignInOutcome) => {
      if (settled) return;
      settled = result;
      this.timers.clear(timer);
      if (this.active === attempt) this.active = undefined;
      settle(result);
      for (const listener of listeners) {
        try { listener(result); } catch { /* cleanup must not break the others */ }
      }
    };
    const timer = this.timers.set(() => finish({ kind: "timeout" }), timeoutMs);
    const attempt: SignInAttempt & { supersede(): void } = {
      pending,
      outcome,
      complete: (code) => finish({ kind: "code", code }),
      cancel: () => finish({ kind: "cancelled" }),
      supersede: () => finish({ kind: "superseded" }),
      onSettled: (listener) => { if (settled) listener(settled); else listeners.push(listener); }
    };
    this.active = attempt;
    return attempt;
  }

  /**
   * A vscode:// callback query. "accepted": it completed the current attempt. "rejected": its state is not the current
   * attempt's (an old tab or a forged link); the current attempt keeps waiting. "idle": no sign-in in progress.
   */
  callback(query: string): "accepted" | "rejected" | "idle" {
    const attempt = this.active;
    if (!attempt) return "idle";
    let code: string;
    try {
      code = codeFromCallback(query, attempt.pending);
    } catch {
      return "rejected";
    }
    attempt.complete(code);
    return "accepted";
  }

  /** The user signed in another way, or started a new sign-in: end the pending attempt quietly. */
  supersedePending(): void {
    this.active?.supersede();
  }
}
