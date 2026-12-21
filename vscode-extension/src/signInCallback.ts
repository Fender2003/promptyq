import type { SignInAttempt } from "./auth";
import type { LoopbackListener, LoopbackOptions } from "./loopback";

/**
 * Where browser sign-in sends the one-time code back (setting `promptyq.signInCallback`):
 * - "auto" (default): the loopback listener when the extension host runs on the user's desktop (local, desktop UI),
 *   else the editor URI (vscode://…, via asExternalUri) — remote hosts (SSH, WSL, Codespaces) and the web UI can't be
 *   reached on 127.0.0.1 from the user's browser.
 * - "loopback": always try the listener (e.g. a forwarded port); "uri": always the editor URI (old behaviour).
 */
export type CallbackChoice = "loopback" | "uri";

export function chooseCallback(setting: string | undefined, host: { remoteName: string | undefined; desktop: boolean }): CallbackChoice {
  if (setting === "uri") return "uri";
  if (setting === "loopback") return "loopback";
  return host.remoteName === undefined && host.desktop ? "loopback" : "uri";
}

export interface PrepareCallbackDeps {
  choice: CallbackChoice;
  attempt: SignInAttempt;
  timeoutMs: number;
  startLoopback: (options: LoopbackOptions) => Promise<LoopbackListener>;
  /** The editor URI redirect (asExternalUri of <scheme>://<extension id>/auth-callback), as a string. */
  editorRedirect: () => Promise<string>;
  /** Called with every listener started, so the extension can close it on deactivate. */
  track?: (listener: LoopbackListener) => void;
}

/**
 * Sets up the callback for one sign-in attempt and returns the redirect_uri to send. A loopback listener completes the
 * attempt with its code; when the attempt ends it closes — or, when a newer sign-in replaced it, keeps explaining
 * that until its own timeout. If the listener can't start, falls back to the editor URI (the URI handler is always on).
 */
export async function prepareCallback(deps: PrepareCallbackDeps): Promise<{ redirectUri: string; via: CallbackChoice }> {
  if (deps.choice === "loopback") {
    let listener: LoopbackListener | undefined;
    try {
      listener = await deps.startLoopback({ state: deps.attempt.pending.state, timeoutMs: deps.timeoutMs });
    } catch {
      listener = undefined;
    }
    if (listener) {
      const started = listener;
      deps.track?.(started);
      deps.attempt.onSettled((outcome) => (outcome.kind === "superseded" ? started.retire() : started.close()));
      void started.code.then((code) => { if (code) deps.attempt.complete(code); });
      return { redirectUri: started.redirectUri, via: "loopback" };
    }
  }
  return { redirectUri: await deps.editorRedirect(), via: "uri" };
}
