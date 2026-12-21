import * as http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * One-shot loopback listener for browser sign-in (RFC 8252 section 7.3, like VS Code's GitHub sign-in, gh, gcloud).
 *
 * The sign-in page sends the browser to http://127.0.0.1:<port>/auth-callback?code=...&state=..., which reaches exactly
 * this extension host. A vscode:// link would be opened by whichever editor the OS picks (often not this window when
 * several VS Code instances, forks or --user-data-dir windows exist). Only used when the extension host is local.
 *
 * - Listens on 127.0.0.1 (an IP literal, never "localhost"), random port.
 * - Answers only GET /auth-callback with Host 127.0.0.1:<port>; anything else is a 404 and does not end the wait.
 * - A callback whose state does not match gets an error page and the listener KEEPS waiting: a stale tab from an
 *   earlier sign-in (or any local process guessing) must not be able to cancel the sign-in in progress.
 * - The first matching callback resolves `code`, gets the success page and closes the listener.
 * - close() (cancel, timeout, or the vscode:// handler won) resolves `code` with undefined. Idempotent.
 * - retire() (a newer sign-in replaced this one): `code` resolves undefined and is never set; until its own timeout the
 *   listener answers the callback path with a "replaced by a newer sign-in" page instead of leaving a dead port.
 * The code is never logged.
 */

export const CALLBACK_PATH = "/auth-callback";

export interface LoopbackOptions {
  /** The state of the sign-in this listener answers. */
  state: string;
  /** Close (resolving `code` with undefined) after this long. Default: no own timeout. */
  timeoutMs?: number;
  host?: string;
  createServer?: typeof http.createServer;
}

export interface LoopbackListener {
  /** The redirect_uri to send to the server, e.g. http://127.0.0.1:53187/auth-callback */
  redirectUri: string;
  /** The code once a callback with the right state arrived; undefined if closed first. */
  code: Promise<string | undefined>;
  close(): void;
  /** Stop accepting codes but keep explaining "replaced" until timeoutMs (closes now if there is no timeout). */
  retire(): void;
  readonly closed: boolean;
  readonly retired: boolean;
  /** Resolves once the listener is closed (port released). */
  whenClosed: Promise<void>;
}

function page(title: string, message: string, ok: boolean): string {
  const color = ok ? "#1d8a4e" : "#c2410c";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · PromptyQ</title><style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#f5f5f7;color:#1d1d1f;
font:15px/1.5 -apple-system,BlinkMacSystemFont,"Helvetica Neue",system-ui,sans-serif}
main{max-width:440px;background:#fff;border-radius:22px;padding:34px 30px;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.08)}
h1{margin:0 0 8px;font-size:22px;color:${color}}p{margin:0;color:#6e6e73}
@media (prefers-color-scheme:dark){body{background:#000;color:#f5f5f7}main{background:#1c1c1e;box-shadow:none}p{color:#a1a1a6}}
</style></head><body><main><h1>${title}</h1><p>${message}</p></main></body></html>`;
}

// Not "signed in": the editor still has to exchange the code (it may fail, e.g. the code expired).
export const SUCCESS_PAGE = page("Sign-in sent to VS Code", "Sign-in sent to VS Code — you can close this tab and return to VS Code.", true);
export const REPLACED_PAGE = page("Sign-in replaced",
  "This sign-in was replaced by a newer one — use the newest browser tab, or run ‘PromptyQ: Sign In’ again.", false);
export const MISMATCH_PAGE = page("Sign-in link doesn't match",
  "This link belongs to a different or earlier sign-in. Go back to VS Code and run ‘PromptyQ: Sign In’ again if needed.", false);
const NOT_FOUND_PAGE = page("Not found", "This address is only used to finish signing in to PromptyQ.", false);

export function startLoopback(options: LoopbackOptions): Promise<LoopbackListener> {
  const host = options.host ?? "127.0.0.1";
  const create = options.createServer ?? http.createServer;
  const hostPart = host.includes(":") ? `[${host}]` : host; // IPv6 literals are bracketed in URLs and Host
  let resolveCode!: (code: string | undefined) => void;
  const code = new Promise<string | undefined>((resolve) => { resolveCode = resolve; });
  let closed = false;
  let retired = false;
  let markClosed!: () => void;
  const whenClosed = new Promise<void>((resolve) => { markClosed = resolve; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let port = 0;

  const server = create((request, response) => {
    const send = (status: number, body: string) => {
      response.writeHead(status, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "X-Content-Type-Options": "nosniff",
        Connection: "close"
      });
      response.end(body);
    };
    let url: URL;
    try {
      url = new URL(request.url ?? "/", `http://${hostPart}`);
    } catch {
      return send(400, NOT_FOUND_PAGE);
    }
    const hostHeader = (request.headers.host ?? "").toLowerCase();
    const expectedHost = `${hostPart}:${port}`;
    if (closed || request.method !== "GET" || url.pathname !== CALLBACK_PATH || hostHeader !== expectedHost) {
      return send(404, NOT_FOUND_PAGE);
    }
    if (retired) return send(410, REPLACED_PAGE);
    const received = url.searchParams.get("code");
    if (url.searchParams.get("state") !== options.state || !received) {
      return send(400, MISMATCH_PAGE); // keep waiting for the right callback
    }
    send(200, SUCCESS_PAGE);
    resolveCode(received);
    response.on("finish", () => close());
  });

  function retire(): void {
    if (closed || retired) return;
    retired = true;
    resolveCode(undefined);
    if (options.timeoutMs === undefined) close();
  }

  function close(): void {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    resolveCode(undefined); // no-op if a code already arrived
    markClosed();
    server.close();
    // Browsers keep idle/preconnected sockets open; don't let them hold the port.
    (server as http.Server & { closeIdleConnections?: () => void }).closeIdleConnections?.();
  }

  return new Promise<LoopbackListener>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      server.on("error", () => close());
      port = (server.address() as AddressInfo).port;
      if (options.timeoutMs !== undefined) timer = setTimeout(close, options.timeoutMs);
      resolve({
        redirectUri: `http://${hostPart}:${port}${CALLBACK_PATH}`,
        code,
        close,
        retire,
        get closed() { return closed; },
        get retired() { return retired; },
        whenClosed
      });
    });
  });
}
