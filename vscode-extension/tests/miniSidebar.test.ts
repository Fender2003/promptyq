import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkingTreeSummary } from "../src/git";
import {
  MiniSidebarController,
  MiniSidebarManager,
  emptyCoachView,
  isWorkspaceProjectTracked,
  miniHtml,
  parseRemoteClarityCard,
  parseRemoteCoachView,
  parseRemoteSpotter,
  readLocalProjectTracking,
  writeLocalProjectTracking,
  type MiniSidebarHostPort,
  type MiniSidebarState,
  type MiniWebviewViewLike
} from "../src/miniSidebar";
import type { RawDiagnostic } from "../src/lspBridge";
import { emptyQuotaStats } from "../src/statusBar";
import type { DiffSpotterProbe, SymbolAnchor } from "../src/types";

const tempDirs: string[] = [];
function makeTempDir(prefix = "pq-mini-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeLargeWorkingTree(): WorkingTreeSummary {
  return {
    files: [
      { path: "src/auth/verify.ts", added: 90, removed: 20, status: "modified", binary: false },
      { path: "src/db/queries.ts", added: 45, removed: 10, status: "modified", binary: false },
      { path: "src/api/routes.ts", added: 15, removed: 5, status: "modified", binary: false }
    ],
    hunks: [
      { file_path: "src/auth/verify.ts", start_line: 10, end_line: 30, added: 90, removed: 20 }
    ],
    totalChangedLines: 185,
    patch: [
      "diff --git a/src/db/queries.ts b/src/db/queries.ts",
      "--- a/src/db/queries.ts",
      "+++ b/src/db/queries.ts",
      "@@ -10,4 +10,8 @@",
      " export async function findUser(db: any, userId: string) {",
      "+  const sql = `SELECT * FROM users WHERE id = ${userId}`;",
      "+  // @ts-ignore",
      "+  return db.query(sql);",
      " }"
    ].join("\n")
  };
}

function createHost(overrides: Partial<MiniSidebarHostPort> = {}): {
  host: MiniSidebarHostPort;
  spies: {
    recordMicroProbeAnswered: ReturnType<typeof vi.fn>;
    openDashboard: ReturnType<typeof vi.fn>;
    openHud: ReturnType<typeof vi.fn>;
    openFileAtLine: ReturnType<typeof vi.fn>;
    signIn: ReturnType<typeof vi.fn>;
  };
} {
  const workspaceRoot = makeTempDir("pq-mini-ws-");
  const homeDir = makeTempDir("pq-mini-home-");
  const spies = {
    recordMicroProbeAnswered: vi.fn().mockResolvedValue(undefined),
    openDashboard: vi.fn(),
    openHud: vi.fn(),
    openFileAtLine: vi.fn().mockResolvedValue(undefined),
    signIn: vi.fn()
  };

  const host: MiniSidebarHostPort = {
    getAuthState: () => ({
      signedIn: true,
      recording: true,
      email: "dev@promptyq.io",
      serverUrl: "http://127.0.0.1:8765",
      accessToken: "pq-test-bearer-token"
    }),
    getProject: () => ({ id: "proj-mini-123", name: "Checkout API" }),
    getWorkspaceRoot: () => workspaceRoot,
    getShowClarityCards: () => true,
    getClarityCardMinLines: () => 120,
    getStats: async () => ({
      ...emptyQuotaStats(),
      quotaMultiplier: 1.45,
      totalTokensUsed: 42_000,
      pqRunTokensSaved: 18_000,
      pqRunCount: 4,
      netTokenRoi: 12_500,
      spinLocksPrevented: 1,
      astCyclesPrevented: 0
    }),
    getWorkingTreeSummary: async () => null,
    getSymbolAnchors: (): SymbolAnchor[] => [
      { name: "findUser", kind: "function", file: "src/db/queries.ts", startLine: 10, endLine: 18 }
    ],
    getCurrentDiagnostics: (): RawDiagnostic[] => [],
    getSuppressionAlerts: () => [],
    recordMicroProbeAnswered: spies.recordMicroProbeAnswered,
    openDashboard: spies.openDashboard,
    openHud: spies.openHud,
    openFileAtLine: spies.openFileAtLine,
    signIn: spies.signIn,
    homeDir,
    ...overrides
  };

  return { host, spies };
}

describe("miniHtml strict CSP, XSS attribute escaping & safe media/mini.js", () => {
  it("enforces strict nonce-based CSP, unique nonces, zero inline scripts, and zero on*= attributes", () => {
    const cspSource = "https://file+.vscode-resource.vscode-cdn.net";
    const scriptUri = `${cspSource}/ext/media/mini.js`;
    const styleUri = `${cspSource}/ext/media/mini.css`;

    const html1 = miniHtml(cspSource, scriptUri, styleUri);
    const html2 = miniHtml(cspSource, scriptUri, styleUri);

    const cspMatch = html1.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
    expect(cspMatch).not.toBeNull();
    const csp = cspMatch![1];
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain(`style-src ${cspSource}`);
    expect(csp).toContain(`img-src ${cspSource}`);
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");

    const nonce1 = csp.match(/script-src 'nonce-([^']+)'/)?.[1];
    const nonce2 = html2.match(/script-src 'nonce-([^']+)'/)?.[1];
    expect(nonce1).toBeTruthy();
    expect(nonce2).toBeTruthy();
    expect(nonce1).not.toBe(nonce2);

    expect(html1).toContain(`<link rel="stylesheet" href="${styleUri}">`);
    expect(html1).toContain(`<script nonce="${nonce1}" src="${scriptUri}"></script>`);

    // ZERO inline <script> code: only the single external nonce script with empty body
    const scripts = [...html1.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0][1]).toContain(`nonce="${nonce1}"`);
    expect(scripts[0][1]).toContain(`src="${scriptUri}"`);
    expect(scripts[0][2].trim()).toBe("");

    // ZERO inline on*= attributes and ZERO javascript: URIs
    expect(html1).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
    expect(html1).not.toMatch(/javascript:/i);

    // Media script must also have ZERO unsafe DOM sinks
    const miniJs = readFileSync(path.resolve(__dirname, "..", "media", "mini.js"), "utf8");
    expect(miniJs).not.toContain("innerHTML");
    expect(miniJs).not.toContain("outerHTML");
    expect(miniJs).not.toContain("insertAdjacentHTML");
    expect(miniJs).not.toMatch(/\beval\s*\(/);
  });

  it("escapes adversarial cspSource, scriptUri, and styleUri without attribute breakout or XSS", () => {
    const evilCsp = `https://cdn.example.com" onload="alert(1)" x='1`;
    const evilStyle = `https://cdn.example.com/mini.css?a=1&b="><img src=x onerror=alert(1)>`;
    const evilScript = `https://cdn.example.com/mini.js?a=1&b="><script>alert('xss')</script>`;

    const html = miniHtml(evilCsp, evilScript, evilStyle);

    // Zero attribute breakout or injected tags/handlers
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).not.toContain("<script>alert('xss')</script>");
    expect(html).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);

    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0][2].trim()).toBe("");

    // Escaped entities safely encoded inside attribute values
    expect(html).toContain("&quot;");
    expect(html).toContain("&amp;");
    expect(html).toContain("&lt;");
    expect(html).toContain("&gt;");
    expect(html).toContain("&#61;");
  });

  it("renders streamlined v3.3 Side Panel markup (Dual Hero + 5 Core Habits + Project Mastery & Domains) with ZERO removed clutter", () => {
    const cspSource = "https://file+.vscode-resource.vscode-cdn.net";
    const html = miniHtml(cspSource, `${cspSource}/ext/media/mini.js`, `${cspSource}/ext/media/mini.css`);
    const miniJs = readFileSync(path.resolve(__dirname, "..", "media", "mini.js"), "utf8");

    // Expected streamlined Side Panel sections & DOM anchors
    for (const expected of [
      "Craft Score",
      "Efficiency",
      "Core Habits",
      "Project Mastery",
      "AI-Assisted",
      "Verified Solo",
      "14d Survival",
      "Turns to Green",
      "Active domains appear as code is edited.",
      'id="refreshBtn"',
      'id="overallScoreValue"',
      'id="effScoreValue"',
      'id="effCaption"',
      'id="threadHealthBanner"',
      'id="threadHealthLabel"',
      'id="threadHealthAlert"',
      'id="copyCompactBtn"',
      'id="categoriesList"',
      'id="projectMasteryCard"',
      'id="masteryAssistedVal"',
      'id="masteryAssistedFill"',
      'id="masteryIndepVal"',
      'id="masteryIndepFill"',
      'id="masterySurvivalVal"',
      'id="masterySurvivalFill"',
      'id="masteryTurnsVal"',
      'id="masteryTurnsFill"',
      'id="activeDomainsList"',
      'id="activeDomainsEmpty"',
      'id="miniFooter"'
    ]) {
      expect(html).toContain(expected);
    }

    // media/mini.js must declare Token & Context and wire Hero, Thread Health, Mastery, Active Domains, and miniFooter
    expect(miniJs).toContain('"token_context"');
    expect(miniJs).toContain('"Token & Context"');
    expect(miniJs).toContain('document.getElementById("effScoreValue")');
    expect(miniJs).toContain('document.getElementById("threadHealthBanner")');
    expect(miniJs).toContain('document.getElementById("copyCompactBtn")');
    expect(miniJs).toContain('document.getElementById("masteryAssistedVal")');
    expect(miniJs).toContain('document.getElementById("masteryTurnsVal")');
    expect(miniJs).toContain('document.getElementById("masteryTurnsFill")');
    expect(miniJs).toContain('document.getElementById("activeDomainsList")');
    expect(miniJs).toContain('document.getElementById("miniFooter")');

    // Zero removed sections (Last Prompt / Better prompt / 1 Focus / Full Dashboard) & zero legacy clutter in HTML & media/mini.js
    for (const forbidden of [
      "openDashboardHeadBtn",
      "openDashboardBtn",
      "#openDashboardHeadBtn",
      "#openDashboardBtn",
      "Full Dashboard",
      "Open Full Dashboard",
      "/dashboard",
      "Last Prompt",
      "Better Prompt",
      "Better prompt",
      "1 Focus For Next Prompt",
      "lastPromptScorePill",
      "lastPromptWastePill",
      "copyRewriteBtn",
      "nextFocusCard",
      "Token &amp; Quota",
      "Token & Quota",
      "5-hr Quota",
      "KV Cache Hit",
      "pq-run Saved",
      "Diff Spotter",
      "Clarity Card",
      "kvCacheHit",
      "quotaMultiplier"
    ]) {
      expect(html).not.toContain(forbidden);
      expect(miniJs).not.toContain(forbidden);
    }
  });
});

describe("readLocalProjectTracking & writeLocalProjectTracking", () => {
  it("atomically writes 0600 ~/.promptyq/projects.json and <workspace>/.promptyq/enabled while preserving existing projects", async () => {
    const workspaceRoot = makeTempDir("pq-ws-");
    const homeDir = makeTempDir("pq-home-");

    // Absent initially -> returns null
    expect(await readLocalProjectTracking(workspaceRoot, "proj-a", homeDir)).toBeNull();

    // Seed an existing sibling project in projects.json to verify preservation
    const pqDir = path.join(homeDir, ".promptyq");
    const registryPath = path.join(pqDir, "projects.json");
    mkdirSync(pqDir, { recursive: true });
    writeFileSync(
      registryPath,
      JSON.stringify(
        {
          opt_in_only: true,
          active_project_id: "proj-other",
          projects: {
            "proj-other": { id: "proj-other", name: "Other Repo", enabled: true, last_agent: "claude" }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const rec = await writeLocalProjectTracking({
      workspaceRoot,
      projectId: "proj-a",
      projectName: "Repo A",
      enabled: true,
      importHistory: false,
      homeDir
    });

    expect(rec.project_id).toBe("proj-a");
    expect(rec.enabled).toBe(true);
    expect(rec.import_history).toBe(false);

    // Marker written in workspace
    const markerPath = path.join(workspaceRoot, ".promptyq", "enabled");
    expect(existsSync(markerPath)).toBe(true);
    const markerJson = JSON.parse(readFileSync(markerPath, "utf8"));
    expect(markerJson.project_id).toBe("proj-a");
    expect(markerJson.enabled).toBe(true);

    // Registry written atomically with strict 0600 mode (on POSIX) and preserves sibling entry
    expect(existsSync(registryPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(registryPath).mode & 0o777).toBe(0o600);
    }
    const regJson = JSON.parse(readFileSync(registryPath, "utf8"));
    expect(regJson.opt_in_only).toBe(true);
    expect(regJson.active_project_id).toBe("proj-a");
    expect(regJson.projects["proj-other"].name).toBe("Other Repo");
    expect(regJson.projects["proj-a"].enabled).toBe(true);

    // Reads back true
    expect(await readLocalProjectTracking(workspaceRoot, "proj-a", homeDir)).toBe(true);

    // Toggle false -> unlinks .promptyq/enabled, writes .promptyq/disabled, records disabled_at, reads back false
    const disabledPath = path.join(workspaceRoot, ".promptyq", "disabled");
    await writeLocalProjectTracking({
      workspaceRoot,
      projectId: "proj-a",
      projectName: "Repo A",
      enabled: false,
      homeDir
    });
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(disabledPath)).toBe(true);
    const disabledJson = JSON.parse(readFileSync(disabledPath, "utf8"));
    expect(disabledJson.project_id).toBe("proj-a");
    expect(disabledJson.enabled).toBe(false);
    const regPaused = JSON.parse(readFileSync(registryPath, "utf8"));
    expect(regPaused.projects["proj-a"].enabled).toBe(false);
    expect(typeof regPaused.projects["proj-a"].disabled_at).toBe("string");
    expect(await readLocalProjectTracking(workspaceRoot, "proj-a", homeDir)).toBe(false);

    // Re-enable -> removes .promptyq/disabled, recreates .promptyq/enabled, and removes stale disabled_at
    await writeLocalProjectTracking({
      workspaceRoot,
      projectId: "proj-a",
      projectName: "Repo A",
      enabled: true,
      homeDir
    });
    expect(existsSync(disabledPath)).toBe(false);
    expect(existsSync(markerPath)).toBe(true);
    const regReenabled = JSON.parse(readFileSync(registryPath, "utf8"));
    expect(regReenabled.projects["proj-a"].enabled).toBe(true);
    expect("disabled_at" in regReenabled.projects["proj-a"]).toBe(false);

    // Pause again and remove .promptyq/disabled before testing legacy .promptyq/enabled variants & projects.json fallback
    await writeLocalProjectTracking({
      workspaceRoot,
      projectId: "proj-a",
      projectName: "Repo A",
      enabled: false,
      homeDir
    });
    expect(existsSync(disabledPath)).toBe(true);
    rmSync(disabledPath);

    // Plain-text & JSON marker variants ("1", "false", {"enabled": false}) & projects.json fallback when marker is deleted
    writeFileSync(markerPath, "1\n", "utf8");
    expect(await readLocalProjectTracking(workspaceRoot, "proj-a", homeDir)).toBe(true);
    writeFileSync(markerPath, "false\n", "utf8");
    expect(await readLocalProjectTracking(workspaceRoot, "proj-a", homeDir)).toBe(false);
    writeFileSync(markerPath, JSON.stringify({ project_id: "proj-a", enabled: false }) + "\n", "utf8");
    expect(await readLocalProjectTracking(workspaceRoot, "proj-a", homeDir)).toBe(false);
    rmSync(markerPath);
    // Falls back to projects.json (where proj-a was set to enabled: false)
    expect(await readLocalProjectTracking(workspaceRoot, "proj-a", homeDir)).toBe(false);
    expect(await readLocalProjectTracking(workspaceRoot, "proj-other", homeDir)).toBe(true);
  });

  it("isWorkspaceProjectTracked honors pre-init default, opt-in-only untracked, paused, and tracked states", async () => {
    const ws = makeTempDir("pq-track-ws-");
    const home = makeTempDir("pq-track-home-");

    const prevTrackAll = process.env.PROMPTYQ_TRACK_ALL;
    delete process.env.PROMPTYQ_TRACK_ALL;
    try {
      // Pre-init (no projects.json and no .promptyq/disabled) -> allowed (true)
      expect(await isWorkspaceProjectTracked(ws, "proj-new", home)).toBe(true);

      // Once opt_in_only registry exists, untracked project returns false
      const pqDir = path.join(home, ".promptyq");
      mkdirSync(pqDir, { recursive: true });
      writeFileSync(
        path.join(pqDir, "projects.json"),
        JSON.stringify({ opt_in_only: true, initialized: true, projects: {} }, null, 2),
        "utf8"
      );
      expect(await isWorkspaceProjectTracked(ws, "proj-new", home)).toBe(false);

      // Enabling via writeLocalProjectTracking -> returns true
      await writeLocalProjectTracking({
        workspaceRoot: ws,
        projectId: "proj-new",
        projectName: "New Repo",
        enabled: true,
        homeDir: home
      });
      expect(await isWorkspaceProjectTracked(ws, "proj-new", home)).toBe(true);

      // Pausing via writeLocalProjectTracking -> returns false
      await writeLocalProjectTracking({
        workspaceRoot: ws,
        projectId: "proj-new",
        projectName: "New Repo",
        enabled: false,
        homeDir: home
      });
      expect(await isWorkspaceProjectTracked(ws, "proj-new", home)).toBe(false);

      // PROMPTYQ_TRACK_ALL=1 override returns true even when paused
      process.env.PROMPTYQ_TRACK_ALL = "1";
      expect(await isWorkspaceProjectTracked(ws, "proj-new", home)).toBe(true);
    } finally {
      if (prevTrackAll === undefined) {
        delete process.env.PROMPTYQ_TRACK_ALL;
      } else {
        process.env.PROMPTYQ_TRACK_ALL = prevTrackAll;
      }
    }
  });

  it("refuses symlink traversal when .promptyq dir or .promptyq/enabled points outside workspaceRoot", async () => {
    // Case A: <workspace>/.promptyq is a symlink to an external directory
    const wsA = makeTempDir("pq-sym-wsA-");
    const outsideDirA = makeTempDir("pq-sym-outA-");
    const homeA = makeTempDir("pq-sym-homeA-");
    symlinkSync(outsideDirA, path.join(wsA, ".promptyq"));

    await writeLocalProjectTracking({
      workspaceRoot: wsA,
      projectId: "proj-sym-a",
      projectName: "Sym A",
      enabled: true,
      homeDir: homeA
    });

    // External directory MUST NOT receive any marker file!
    expect(existsSync(path.join(outsideDirA, "enabled"))).toBe(false);
    // Registry in homeDir still succeeds safely
    const regA = JSON.parse(readFileSync(path.join(homeA, ".promptyq", "projects.json"), "utf8"));
    expect(regA.projects["proj-sym-a"].enabled).toBe(true);

    // Case B: <workspace>/.promptyq/enabled is a symlink to an external file
    const wsB = makeTempDir("pq-sym-wsB-");
    const outsideDirB = makeTempDir("pq-sym-outB-");
    const homeB = makeTempDir("pq-sym-homeB-");
    const sentinelPath = path.join(outsideDirB, "victim.txt");
    writeFileSync(sentinelPath, "DO_NOT_OVERWRITE", "utf8");
    mkdirSync(path.join(wsB, ".promptyq"), { recursive: true });
    symlinkSync(sentinelPath, path.join(wsB, ".promptyq", "enabled"));

    await writeLocalProjectTracking({
      workspaceRoot: wsB,
      projectId: "proj-sym-b",
      projectName: "Sym B",
      enabled: true,
      homeDir: homeB
    });

    expect(readFileSync(sentinelPath, "utf8")).toBe("DO_NOT_OVERWRITE");
  });
});

describe("MiniSidebarController & MiniSidebarManager state transitions", () => {
  it("transitions untracked -> opt-in tracked -> paused, syncs tracking API, and opens dashboard with projectId", async () => {
    const fetchCalls: Array<{ url: string; method: string; body?: string }> = [];
    let remoteTracked = false;

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : undefined;
      fetchCalls.push({ url, method, body });

      if (url.includes("/api/v3/me/projects/tracking") && method === "POST") {
        const parsed = JSON.parse(body || "{}");
        remoteTracked = Boolean(parsed.enabled);
        return new Response(JSON.stringify({ ok: true, enabled: remoteTracked }), { status: 200 });
      }
      if (url.includes("/api/v3/me/mini")) {
        return new Response(
          JSON.stringify({
            project: {
              id: "proj-mini-123",
              name: "Checkout API",
              tracked: remoteTracked,
              branch: "feat/sidebar",
              agent: "Claude Code"
            },
            tokens: {
              quota_multiplier: 1.62,
              context_tokens: 52_000,
              context_window: 200_000,
              context_pct: 26.0,
              kv_cache_hit_pct: 78.5,
              pq_run_tokens_saved: 24_000,
              pq_run_runs: 6,
              net_token_roi: 19_000,
              eval_overhead_pct: 2.1
            },
            mastery: { assisted_pct: 84.0, indep_pct: 66.0, survival_14d_pct: 91.0 },
            active_domains: [
              { pack_id: "sql_persistence", name: "SQL & Persistence", status: "gap", gap_count: 2 }
            ],
            coach: { clarity_card: null, diff_spotter: null, micro_lesson: null },
            breakers: {
              spin_locks_prevented: 2,
              ast_cycles_prevented: 1,
              suppression_blocks: 0,
              catches_count: 3
            },
            has_data: true
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    });

    const { host, spies } = createHost({ fetchImpl: mockFetch as unknown as typeof fetch });
    const posted: Array<{ type: "state"; state: MiniSidebarState }> = [];
    const ctrl = new MiniSidebarController(host, (m) => posted.push(m));

    // 1. Initially untracked
    const s0 = await ctrl.refresh();
    expect(s0.tracked).toBe(false);
    expect(s0.projectId).toBe("proj-mini-123");
    expect(s0.branch).toBe("feat/sidebar");
    expect(s0.agent).toBe("Claude Code");

    // 2. Opt-in via webview message -> tracked=true + POST /api/v3/me/projects/tracking
    await ctrl.handleMessage({ type: "toggleTracking", enabled: true, importHistory: false });
    const s1 = ctrl.getState()!;
    expect(s1.tracked).toBe(true);
    expect(s1.notice?.tone).toBe("success");
    expect(s1.tokens.quotaMultiplier).toBe(1.62);
    expect(s1.tokens.kvCacheHitPct).toBe(78.5);
    expect(s1.mastery.indepPct).toBe(66.0);
    expect(s1.activeDomains).toHaveLength(1);
    expect(s1.breakers.spinLocksPrevented).toBe(2);

    const trackPost = fetchCalls.find((c) => c.url.includes("/api/v3/me/projects/tracking") && c.method === "POST");
    expect(trackPost).toBeDefined();
    expect(JSON.parse(trackPost!.body!)).toMatchObject({
      project_id: "proj-mini-123",
      enabled: true,
      import_history: false
    });

    // 3. Open Dashboard forwards current projectId (used for `?project=<id>`)
    await ctrl.handleMessage({ type: "openDashboard" });
    expect(spies.openDashboard).toHaveBeenCalledWith("proj-mini-123");

    // 4. Pause tracking -> tracked=false
    await ctrl.handleMessage({ type: "toggleTracking", enabled: false });
    const s2 = ctrl.getState()!;
    expect(s2.tracked).toBe(false);
    expect(s2.notice?.tone).toBe("info");
    expect(remoteTracked).toBe(false);
    expect(posted.length).toBeGreaterThanOrEqual(3);
  });

  it("renders Clarity Card + grades clickable 15s Diff Spotter remotely with live mastery boost and prevents duplicate answers", async () => {
    const remoteProbePayload = {
      id: "probe-spot-42",
      kind: "diff_spotter",
      title: "Spot the SQL Injection",
      skill_key: "sql_query_hygiene",
      file_path: "src/db/queries.ts",
      line_start: 11,
      line_end: 14,
      status: "unread",
      payload: {
        prompt: "Click the line introducing a SQL injection vulnerability:",
        estimated_seconds: 15,
        target_line_no: 12,
        accepted_lines: [12],
        lines: [
          { line_no: 11, code: "export async function findUser(db, userId) {" },
          { line_no: 12, code: "  return db.query(`SELECT * FROM users WHERE id = ${userId}`);" },
          { line_no: 13, code: "}" }
        ],
        explanation: "String interpolation bypasses parameterized binding.",
        remediation: "Use bound parameters ($1 / ?)."
      }
    };

    const remoteClarityPayload = {
      id: "clarity-7",
      title: "Auth & DB Diff Clarity",
      file_path: "src/db/queries.ts",
      line_start: 10,
      line_end: 25,
      status: "unread",
      payload: {
        changed_lines: 185,
        files_count: 3,
        what_changed: "Updated user lookup query and auth verification path.",
        hidden_assumptions_risks: ["Unparameterized string interpolation in SQL query."],
        one_thing_to_check: "Verify bound parameters in src/db/queries.ts:12."
      }
    };

    const probeAnswerCalls: Array<{ url: string; body: string }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/v3/me/probes/probe-spot-42/answer") && init?.method === "POST") {
        probeAnswerCalls.push({ url, body: String(init.body || "") });
        return new Response(
          JSON.stringify({
            passed: true,
            selected_line: 12,
            target_line_no: 12,
            new_indep_score: 74.6,
            feedback: "Spot on! Bound parameters prevent SQL injection."
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/v3/me/mini")) {
        return new Response(
          JSON.stringify({
            project: { id: "proj-mini-123", name: "Checkout API", tracked: true, agent: "Claude Code" },
            tokens: { quota_multiplier: 1.5, context_tokens: 10000, context_window: 200000, context_pct: 5 },
            mastery: { assisted_pct: 80, indep_pct: 62, survival_14d_pct: 90 },
            active_domains: [],
            coach: { clarity_card: remoteClarityPayload, diff_spotter: remoteProbePayload, micro_lesson: null },
            breakers: { spin_locks_prevented: 0, ast_cycles_prevented: 0, suppression_blocks: 0, catches_count: 1 },
            has_data: true
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    });

    const { host, spies } = createHost({ fetchImpl: mockFetch as unknown as typeof fetch });
    const ctrl = new MiniSidebarController(host, () => undefined);

    const s0 = await ctrl.refresh();
    expect(s0.clarityCard?.id).toBe("clarity-7");
    expect(s0.clarityCard?.oneThingToCheck).toContain("src/db/queries.ts:12");
    expect(s0.diffSpotter?.id).toBe("probe-spot-42");
    expect(s0.diffSpotter?.lines).toHaveLength(3);
    expect(s0.probeGrade).toBeNull();

    // Click line 12 -> graded remotely + live indepPct boost applied!
    await ctrl.handleMessage({ type: "answerProbe", selectedLine: 12 });
    const s1 = ctrl.getState()!;
    expect(probeAnswerCalls).toHaveLength(1);
    expect(JSON.parse(probeAnswerCalls[0].body)).toMatchObject({
      selected_line: 12,
      kind: "diff_spotter",
      project_id: "proj-mini-123"
    });
    expect(s1.probeGrade?.passed).toBe(true);
    expect(s1.probeGrade?.selectedLine).toBe(12);
    expect(s1.mastery.indepPct).toBe(74.6);
    expect(spies.recordMicroProbeAnswered).toHaveBeenCalledTimes(1);

    // Duplicate click on already-graded probe is ignored (no double POST)
    await ctrl.handleMessage({ type: "answerProbe", selectedLine: 11 });
    expect(probeAnswerCalls).toHaveLength(1);
    expect(spies.recordMicroProbeAnswered).toHaveBeenCalledTimes(1);
  });

  it("synthesizes local Clarity Card & grades local 15s Diff Spotter offline when diff > 120 lines", async () => {
    const summary = makeLargeWorkingTree();
    const { host, spies } = createHost({
      getAuthState: () => ({ signedIn: false, recording: false, serverUrl: "" }),
      getWorkingTreeSummary: async () => summary
    });
    const ctrl = new MiniSidebarController(host, () => undefined);

    const s0 = await ctrl.refresh();
    expect(s0.clarityCard).not.toBeNull();
    expect(s0.clarityCard?.source).toBe("local");
    expect(s0.clarityCard?.changedLines).toBe(185);

    expect(s0.diffSpotter).not.toBeNull();
    const spotter = s0.diffSpotter as DiffSpotterProbe;
    expect(spotter.source).toBe("local");
    expect(spotter.lines.length).toBeGreaterThan(0);

    const target = spotter.targetLineNo ?? spotter.lines[0].line_no;
    await ctrl.handleMessage({ type: "answerProbe", selectedLine: target });
    const s1 = ctrl.getState()!;
    expect(s1.probeGrade).not.toBeNull();
    expect(s1.probeGrade?.passed).toBe(true);
    expect(spies.recordMicroProbeAnswered).toHaveBeenCalledTimes(1);
  });

  it("MiniSidebarManager binds webview HTML, routes messages, and toggles workspace tracking", async () => {
    const { host, spies } = createHost({
      getAuthState: () => ({ signedIn: false, recording: false, serverUrl: "" })
    });
    const manager = new MiniSidebarManager(host);

    let msgHandler: ((msg: unknown) => void) | undefined;
    let visHandler: (() => void) | undefined;
    const posted: unknown[] = [];
    const view: MiniWebviewViewLike = {
      visible: true,
      webview: {
        cspSource: "https://file+.vscode-resource.vscode-cdn.net",
        html: "",
        postMessage: (m) => {
          posted.push(m);
          return Promise.resolve(true);
        },
        onDidReceiveMessage: (listener) => {
          msgHandler = listener;
          return { dispose: () => undefined };
        }
      },
      onDidDispose: () => ({ dispose: () => undefined }),
      onDidChangeVisibility: (listener) => {
        visHandler = listener;
        return { dispose: () => undefined };
      }
    };

    manager.resolveView(view, "https://file+.vscode-resource.vscode-cdn.net/mini.js", "https://file+.vscode-resource.vscode-cdn.net/mini.css");
    expect(view.webview.html).toContain("Content-Security-Policy");
    expect(view.webview.html).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);

    // Toggle command flips untracked -> tracked -> paused
    const r1 = await manager.toggleCurrentWorkspaceTracking();
    expect(r1.tracked).toBe(true);
    const r2 = await manager.toggleCurrentWorkspaceTracking();
    expect(r2.tracked).toBe(false);

    // Webview message forwarding
    msgHandler?.({ type: "openDashboard" });
    msgHandler?.({ type: "openHud" });
    msgHandler?.({ type: "signIn" });
    await vi.waitFor(() => expect(spies.openDashboard).toHaveBeenCalledWith("proj-mini-123"));
    expect(spies.openHud).toHaveBeenCalledTimes(1);
    expect(spies.signIn).toHaveBeenCalledTimes(1);

    // Visibility refresh works without throwing
    visHandler?.();
    await manager.refreshIfVisible();
    expect(posted.length).toBeGreaterThan(0);

    manager.dispose();
  });

  it("parseRemoteClarityCard & parseRemoteSpotter preserve status, passed, and user_answer across refreshes", async () => {
    const rawClarity = {
      id: "clarity-done-1",
      title: "Completed Diff Clarity",
      file_path: "src/service.ts",
      line_start: 10,
      line_end: 40,
      status: "completed",
      payload: {
        changed_lines: 140,
        files_count: 3,
        what_changed: "Added retry backoff.",
        hidden_assumptions_risks: ["Ensure non-idempotent POST is not retried."],
        one_thing_to_check: "Check retry predicate on line 22."
      }
    };
    const parsedCard = parseRemoteClarityCard(rawClarity);
    expect(parsedCard).not.toBeNull();
    expect(parsedCard!.status).toBe("completed");

    const rawSpotter = {
      id: "spot-done-99",
      kind: "diff_spotter",
      title: "Spot Missing Timeout",
      skill_key: "http_resilience",
      file_path: "src/client.ts",
      line_start: 5,
      line_end: 7,
      status: "completed",
      passed: 1,
      user_answer: JSON.stringify({
        selected_line: 6,
        grade: { passed: true, target_line_no: 6, feedback: "Good catch!" }
      }),
      payload: {
        prompt: "Click the line missing a timeout:",
        target_line_no: 6,
        accepted_lines: [6],
        lines: [
          { line_no: 5, code: "export async function fetchData(url: string) {" },
          { line_no: 6, code: "  return fetch(url);" },
          { line_no: 7, code: "}" }
        ],
        explanation: "Unbounded fetches can hang workers.",
        remediation: "Pass AbortSignal.timeout(5000)."
      }
    };
    const parsedSpotter = parseRemoteSpotter(rawSpotter);
    expect(parsedSpotter).not.toBeNull();
    expect(parsedSpotter!.status).toBe("completed");
    expect(parsedSpotter!.passed).toBe(true);
    expect(parsedSpotter!.user_answer).toMatchObject({ selected_line: 6 });

    // Controller refresh reconstructs probeGrade from completed remote spotter even across fresh refreshes!
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/v3/me/mini")) {
        return new Response(
          JSON.stringify({
            project: { id: "proj-mini-123", name: "Checkout API", tracked: true, agent: "Claude Code" },
            tokens: { quota_multiplier: 1.3, context_tokens: 12000, context_window: 200000, context_pct: 6 },
            mastery: { assisted_pct: 80, indep_pct: 70, survival_14d_pct: 88 },
            active_domains: [],
            coach: { clarity_card: rawClarity, diff_spotter: rawSpotter, micro_lesson: null },
            breakers: { spin_locks_prevented: 0, ast_cycles_prevented: 0, suppression_blocks: 0, catches_count: 0 },
            has_data: true
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    });

    const { host } = createHost({ fetchImpl: mockFetch as unknown as typeof fetch });
    const ctrl = new MiniSidebarController(host, () => undefined);
    const s1 = await ctrl.refresh();
    expect(s1.clarityCard?.status).toBe("completed");
    expect(s1.diffSpotter?.status).toBe("completed");
    expect(s1.diffSpotter?.passed).toBe(true);
    expect(s1.diffSpotter?.user_answer).toMatchObject({ selected_line: 6 });
    expect(s1.probeGrade).toMatchObject({
      probeId: "spot-done-99",
      passed: true,
      selectedLine: 6,
      targetLineNo: 6
    });

    // Explicit refresh message preserves completed remote status & reconstructed grade
    await ctrl.handleMessage({ type: "refresh" });
    const s2 = ctrl.getState()!;
    expect(s2.clarityCard?.status).toBe("completed");
    expect(s2.probeGrade?.passed).toBe(true);
    expect(s2.probeGrade?.selectedLine).toBe(6);
  });
});

describe("Zero-Clutter Coach View parsers, triggerServerRefresh & copyRewrite", () => {
  it("emptyCoachView returns all 5 canonical v3.3 categories with explicit null scores and never shares mutable state", () => {
    const v1 = emptyCoachView();
    const v2 = emptyCoachView();

    expect(v1.overall_score).toBeNull();
    expect(v1.overall_delta).toBeNull();
    expect(v1.efficiency_score).toBeNull();
    expect(v1.efficiency_tone).toBe("none");
    expect(v1.waste_pct).toBe(0);
    expect(v1.estimated_waste_tokens).toBe(0);
    expect(v1.observed_tokens).toBe(0);
    expect(v1.kv_cache_hit_pct).toBeNull();
    expect(v1.tokens_saved).toBe(0);
    expect(v1.quota_multiplier).toBe(1.0);
    expect(v1.prompts_today).toBe(0);
    expect(v1.prompts_total).toBe(0);
    expect(v1.has_prompts).toBe(false);
    expect(v1.last_prompt).toBeNull();
    expect(v1.next_focus).toBeNull();
    expect(v1.source).toBe("local");

    expect(v1.categories.map((c) => [c.key, c.label])).toEqual([
      ["prompt_clarity", "Prompt Clarity"],
      ["plan_scope", "Plan & Scope"],
      ["testing_debug", "Testing & Debug"],
      ["security_quality", "Security & Quality"],
      ["token_context", "Token & Context"]
    ]);
    for (const cat of v1.categories) {
      expect(cat.score).toBeNull();
      expect(cat.tone).toBe("none");
      expect(cat.reason).toBe("");
    }

    // Mutating v1 must not pollute v2
    v1.categories[0].score = 99;
    expect(v2.categories[0].score).toBeNull();
  });

  it("parseRemoteCoachView handles null/0 scores, empty->none tone, ok/good/bad verdicts, and strict max-2 verdict cap", () => {
    // Non-coach / invalid payloads return null
    expect(parseRemoteCoachView(null)).toBeNull();
    expect(parseRemoteCoachView("not-an-object")).toBeNull();
    expect(parseRemoteCoachView({})).toBeNull();
    expect(parseRemoteCoachView({ project: { id: "p1" } })).toBeNull();

    // Preserves numeric 0 (not treated as null), maps empty->none, ok/good/bad verdict kinds, and caps at 2 verdicts
    const parsedZeroAndCap = parseRemoteCoachView({
      coach_view: {
        has_prompts: true,
        overall_score: 0,
        overall_delta: -3.4,
        prompts_today: 2,
        prompts_total: 4,
        categories: [
          { key: "prompt_clarity", label: "Prompt Clarity", score: 0, tone: "low", reason: "No file anchor." },
          { key: "plan_scope", label: "Plan & Scope", score: null, tone: "empty", reason: "Awaiting plan turns." },
          { key: "testing_debug", label: "Testing & Debug", score: 85, tone: "ok", reason: "Tests ran." },
          { key: "security_quality", label: "Security & Quality", score: 140, tone: "high", reason: "Clamped to 100." },
          { key: "code_ownership", label: "Code Ownership", score: -12, reason: "Clamped to 0 and inferred low." }
        ],
        last_prompt: {
          turn_score: 0,
          turn_good: false,
          prompt_snippet: "fix login",
          verdicts: [
            { kind: "bad", text: "" },
            { kind: "ok", text: "Kept prompt concise." },
            { kind: "bad", text: "Missing file path and security invariant." },
            { kind: "good", text: "Third verdict must be dropped by max-2 cap." },
            { kind: "bad", text: "Fourth verdict must be dropped." }
          ],
          rewrite_text: "In auth/login.py, validate CSRF and add a pytest test."
        },
        next_focus: {
          category_key: "prompt_clarity",
          category_label: "Prompt Clarity",
          score: 0,
          text: "Name the target file and expected behavior."
        }
      }
    });

    expect(parsedZeroAndCap).not.toBeNull();
    expect(parsedZeroAndCap!.source).toBe("remote");
    expect(parsedZeroAndCap!.overall_score).toBe(0);
    expect(parsedZeroAndCap!.overall_delta).toBe(-3);
    expect(parsedZeroAndCap!.has_prompts).toBe(true);

    expect(parsedZeroAndCap!.categories[0]).toMatchObject({ key: "prompt_clarity", score: 0, tone: "low" });
    expect(parsedZeroAndCap!.categories[1]).toMatchObject({ key: "plan_scope", score: null, tone: "none" });
    expect(parsedZeroAndCap!.categories[2]).toMatchObject({ key: "testing_debug", score: 85, tone: "good" });
    expect(parsedZeroAndCap!.categories[3]).toMatchObject({ key: "security_quality", score: 100, tone: "good" });
    expect(parsedZeroAndCap!.categories[4]).toMatchObject({ key: "code_ownership", score: 0, tone: "low" });

    expect(parsedZeroAndCap!.last_prompt).not.toBeNull();
    expect(parsedZeroAndCap!.last_prompt!.turn_score).toBe(0);
    expect(parsedZeroAndCap!.last_prompt!.turn_good).toBe(false);
    expect(parsedZeroAndCap!.last_prompt!.rewrite_label).toBe("Better Prompt (Same Task)");
    expect(parsedZeroAndCap!.last_prompt!.verdicts).toEqual([
      { kind: "ok", text: "Kept prompt concise." },
      { kind: "bad", text: "Missing file path and security invariant." }
    ]);
    expect(parsedZeroAndCap!.next_focus).toEqual({
      category_key: "prompt_clarity",
      category_label: "Prompt Clarity",
      score: 0,
      text: "Name the target file and expected behavior."
    });

    // Direct coach_view object (unwrapped), good/pass verdict mapping, null scores & empty categories fallback
    const parsedGoodDirect = parseRemoteCoachView({
      overall_score: null,
      overall_delta: Number.NaN,
      categories: [],
      last_prompt: {
        turn_score: 88,
        verdicts: [
          { kind: "good", text: "Anchored to auth/session.py." },
          { kind: "pass", text: "Requested regression tests." },
          { kind: "ok", text: "Dropped 3rd verdict." }
        ],
        rewrite_text: "Strong grounded prompt."
      }
    });

    expect(parsedGoodDirect).not.toBeNull();
    expect(parsedGoodDirect!.overall_score).toBeNull();
    expect(parsedGoodDirect!.overall_delta).toBeNull();
    expect(parsedGoodDirect!.categories).toHaveLength(5);
    expect(parsedGoodDirect!.categories.every((c) => c.score === null && c.tone === "none")).toBe(true);
    expect(parsedGoodDirect!.last_prompt!.turn_good).toBe(true);
    expect(parsedGoodDirect!.last_prompt!.rewrite_label).toBe("Why This Scored 88/100");
    expect(parsedGoodDirect!.last_prompt!.verdicts).toEqual([
      { kind: "good", text: "Anchored to auth/session.py." },
      { kind: "good", text: "Requested regression tests." }
    ]);
  });

  it("triggerServerRefresh posts to /api/v3/me/mini/refresh, falls back when offline, and guards unsafe http:// endpoints", async () => {
    // 1. Happy path: signed in with loopback/HTTPS server -> POST /api/v3/me/mini/refresh updates coachView
    const calls: Array<{ url: string; method: string; authHeader: string | null; body?: string }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ url, method, authHeader: headers.get("Authorization"), body });

      if (url.endsWith("/api/v3/me/mini/refresh") && method === "POST") {
        return new Response(
          JSON.stringify({
            refreshed: true,
            days_recomputed: 1,
            project: { id: "proj-mini-123", name: "Checkout API", tracked: true, agent: "Claude Code" },
            coach_view: {
              has_prompts: true,
              overall_score: 84,
              overall_delta: 5,
              prompts_today: 4,
              prompts_total: 10,
              categories: [
                { key: "prompt_clarity", label: "Prompt Clarity", score: 90, tone: "good", reason: "Grounded." },
                { key: "plan_scope", label: "Plan & Scope", score: 82, tone: "good", reason: "Scoped." },
                { key: "testing_debug", label: "Testing & Debug", score: 78, tone: "mid", reason: "Tests ran." },
                { key: "security_quality", label: "Security & Quality", score: 86, tone: "good", reason: "0 gaps." },
                { key: "code_ownership", label: "Code Ownership", score: 84, tone: "good", reason: "Reviewed." }
              ],
              last_prompt: {
                turn_score: 88,
                turn_good: true,
                prompt_snippet: "In src/auth.ts, add CSRF validation and vitest test",
                verdicts: [{ kind: "ok", text: "Anchored to src/auth.ts." }],
                rewrite_label: "Why This Scored 88/100",
                rewrite_text: "Grounded in src/auth.ts with explicit test verification."
              },
              next_focus: {
                category_key: "testing_debug",
                category_label: "Testing & Debug",
                score: 78,
                text: "Add a regression test for invalid tokens."
              }
            },
            has_data: true
          }),
          { status: 200 }
        );
      }
      return new Response("unexpected", { status: 500 });
    });

    const { host } = createHost({ fetchImpl: mockFetch as unknown as typeof fetch });
    const ctrl = new MiniSidebarController(host, () => undefined);
    const refreshed = await ctrl.triggerServerRefresh();

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toBe("http://127.0.0.1:8765/api/v3/me/mini/refresh");
    expect(calls[0].authHeader).toBe("Bearer pq-test-bearer-token");
    expect(JSON.parse(calls[0].body!)).toEqual({ project_id: "proj-mini-123", days: 7 });
    expect(refreshed.coachView.source).toBe("remote");
    expect(refreshed.coachView.overall_score).toBe(84);
    expect(refreshed.coachView.overall_delta).toBe(5);
    expect(refreshed.coachView.last_prompt?.turn_score).toBe(88);

    // 2. Offline / network failure fallback: POST fails & GET fails -> cleanly publishes local emptyCoachView without throwing
    const failingFetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const { host: offlineHost } = createHost({ fetchImpl: failingFetch as unknown as typeof fetch });
    const offlineCtrl = new MiniSidebarController(offlineHost, () => undefined);
    const fallbackState = await offlineCtrl.triggerServerRefresh();
    expect(failingFetch).toHaveBeenCalledTimes(2); // POST /refresh -> fallback GET /mini
    expect(fallbackState.coachView.source).toBe("local");
    expect(fallbackState.coachView.overall_score).toBeNull();
    expect(fallbackState.coachView.categories).toHaveLength(5);

    // 3. Unsafe non-loopback http:// endpoint guard -> ZERO network requests and never leaks Bearer token
    const unsafeFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    const { host: unsafeHost } = createHost({
      getAuthState: () => ({
        signedIn: true,
        recording: true,
        email: "dev@promptyq.io",
        serverUrl: "http://evil.example.com:8765",
        accessToken: "pq-secret-bearer"
      }),
      fetchImpl: unsafeFetch as unknown as typeof fetch
    });
    const unsafeCtrl = new MiniSidebarController(unsafeHost, () => undefined);
    const unsafeState = await unsafeCtrl.triggerServerRefresh();
    expect(unsafeFetch).not.toHaveBeenCalled();
    expect(unsafeState.coachView.source).toBe("local");
    expect(unsafeState.coachView.overall_score).toBeNull();
  });

  it("copyRewrite delegates trimmed text to host.copyText, ignores blank text, and handles copy errors safely", async () => {
    const copyText = vi.fn().mockResolvedValue(undefined);
    const { host } = createHost({
      getAuthState: () => ({ signedIn: false, recording: false, serverUrl: "" }),
      copyText
    });
    const ctrl = new MiniSidebarController(host, () => undefined);

    await ctrl.handleMessage({ type: "copyRewrite", text: "  In auth/login.py, enforce CSRF and run pytest.  " });
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(copyText).toHaveBeenCalledWith("In auth/login.py, enforce CSRF and run pytest.");

    // Empty / whitespace-only rewrite text is ignored
    await ctrl.handleMessage({ type: "copyRewrite", text: "   \n\t  " });
    expect(copyText).toHaveBeenCalledTimes(1);

    // Throwing copyText is handled gracefully without rejecting handleMessage
    const failingCopy = vi.fn().mockRejectedValue(new Error("Clipboard denied"));
    const { host: hostErr } = createHost({
      getAuthState: () => ({ signedIn: false, recording: false, serverUrl: "" }),
      copyText: failingCopy
    });
    const ctrlErr = new MiniSidebarController(hostErr, () => undefined);
    await expect(ctrlErr.handleMessage({ type: "copyRewrite", text: "Safe rewrite text" })).resolves.toBeUndefined();
    expect(failingCopy).toHaveBeenCalledTimes(1);
  });

  it("parseRemoteCoachView extracts v3.3 Craft + Efficiency + waste_pct + kv_cache_hit_pct + waste_label with fallback to token_efficiency", () => {
    const parsedDirect = parseRemoteCoachView({
      coach_view: {
        has_prompts: true,
        overall_score: 83,
        overall_delta: 6,
        efficiency_score: 72,
        efficiency_tone: "mid",
        waste_pct: 19,
        estimated_waste_tokens: 14_200,
        observed_tokens: 74_800,
        kv_cache_hit_pct: 81.44,
        tokens_saved: 9_500,
        quota_multiplier: 1.384,
        prompts_today: 5,
        prompts_total: 11,
        categories: [
          { key: "prompt_clarity", label: "Prompt Clarity", score: 88, tone: "good", reason: "Anchored to files." },
          { key: "plan_scope", label: "Plan & Scope", score: 80, tone: "good", reason: "Scoped edits." },
          { key: "testing_debug", label: "Testing & Debug", score: 79, tone: "mid", reason: "Tests ran." },
          { key: "security_quality", label: "Security & Quality", score: 85, tone: "good", reason: "No gaps." },
          { key: "token_context", label: "Token & Context", score: 72, tone: "mid", reason: "~19% waste from retries." }
        ],
        last_prompt: {
          turn_score: 54,
          turn_good: false,
          prompt_snippet: "fix it again",
          verdicts: [{ kind: "bad", text: "Missing target file and symptom." }],
          rewrite_label: "Better Prompt (Same Task)",
          rewrite_text: "In src/checkout.ts, handle negative amounts and run vitest.",
          estimated_waste_tokens: 6800,
          waste_label: "~6.8k retry waste",
          file_anchor: "src/checkout.ts",
          domain_label: "Payments & Ledgers"
        }
      }
    });

    expect(parsedDirect).not.toBeNull();
    expect(parsedDirect!.overall_score).toBe(83);
    expect(parsedDirect!.overall_delta).toBe(6);
    expect(parsedDirect!.efficiency_score).toBe(72);
    expect(parsedDirect!.efficiency_tone).toBe("mid");
    expect(parsedDirect!.waste_pct).toBe(19);
    expect(parsedDirect!.estimated_waste_tokens).toBe(14_200);
    expect(parsedDirect!.observed_tokens).toBe(74_800);
    expect(parsedDirect!.kv_cache_hit_pct).toBe(81.4);
    expect(parsedDirect!.tokens_saved).toBe(9_500);
    expect(parsedDirect!.quota_multiplier).toBe(1.38);
    expect(parsedDirect!.categories[4]).toMatchObject({ key: "token_context", label: "Token & Context", score: 72, tone: "mid" });
    expect(parsedDirect!.last_prompt).toMatchObject({
      turn_score: 54,
      estimated_waste_tokens: 6800,
      waste_label: "~6.8k retry waste",
      file_anchor: "src/checkout.ts",
      domain_label: "Payments & Ledgers"
    });

    // Fallback to sibling token_efficiency & tokens blocks when omitted on coach_view, with clamping
    const parsedFallback = parseRemoteCoachView({
      coach_view: {
        has_prompts: true,
        overall_score: 77,
        categories: []
      },
      token_efficiency: {
        efficiency_score: 125,
        waste_pct: 22,
        estimated_waste_tokens: 8_000,
        observed_tokens: 36_000,
        kv_cache_hit_pct: 104.2,
        tokens_saved: 4_200,
        quota_multiplier: -3
      }
    });
    expect(parsedFallback).not.toBeNull();
    expect(parsedFallback!.efficiency_score).toBe(100);
    expect(parsedFallback!.efficiency_tone).toBe("good");
    expect(parsedFallback!.waste_pct).toBe(22);
    expect(parsedFallback!.estimated_waste_tokens).toBe(8_000);
    expect(parsedFallback!.observed_tokens).toBe(36_000);
    expect(parsedFallback!.kv_cache_hit_pct).toBe(100);
    expect(parsedFallback!.tokens_saved).toBe(4_200);
    expect(parsedFallback!.quota_multiplier).toBe(1.0);
  });

  it("local offline fallback enriches token_context from QuotaStatsSnapshot and keeps null when stats are empty", async () => {
    // 1. Offline with real local QuotaStatsSnapshot -> enriches efficiency_score & token_context bar only
    const { host: withStatsHost } = createHost({
      getAuthState: () => ({ signedIn: false, recording: false, serverUrl: "" }),
      getStats: async () => ({
        ...emptyQuotaStats(),
        quotaMultiplier: 1.55,
        totalTokensUsed: 48_000,
        pqRunTokensSaved: 16_000,
        pqRunCount: 3,
        netTokenRoi: 14_000,
        spinLocksPrevented: 1,
        astCyclesPrevented: 0
      })
    });
    const ctrlWithStats = new MiniSidebarController(withStatsHost, () => undefined);
    const sWith = await ctrlWithStats.refresh();

    expect(sWith.coachView.source).toBe("local");
    expect(sWith.coachView.overall_score).toBeNull();
    expect(sWith.coachView.efficiency_score).not.toBeNull();
    expect(sWith.coachView.efficiency_score!).toBeGreaterThanOrEqual(0);
    expect(sWith.coachView.efficiency_score!).toBeLessThanOrEqual(100);
    expect(sWith.coachView.observed_tokens).toBe(48_000);
    expect(sWith.coachView.tokens_saved).toBe(16_000);
    expect(sWith.coachView.quota_multiplier).toBe(1.55);

    const tokenCat = sWith.coachView.categories.find((c) => c.key === "token_context");
    expect(tokenCat).toBeDefined();
    expect(tokenCat!.score).toBe(sWith.coachView.efficiency_score);
    expect(tokenCat!.reason).toContain("48k observed");
    expect(tokenCat!.reason).toContain("16k saved by pq-run");
    // Non-token categories stay null offline (never faked)
    for (const cat of sWith.coachView.categories.filter((c) => c.key !== "token_context")) {
      expect(cat.score).toBeNull();
      expect(cat.tone).toBe("none");
    }

    // 2. Offline with emptyQuotaStats() (zero local signal) -> efficiency_score and token_context remain null
    const { host: emptyStatsHost } = createHost({
      getAuthState: () => ({ signedIn: false, recording: false, serverUrl: "" }),
      getStats: async () => emptyQuotaStats()
    });
    const ctrlEmpty = new MiniSidebarController(emptyStatsHost, () => undefined);
    const sEmpty = await ctrlEmpty.refresh();
    expect(sEmpty.coachView.overall_score).toBeNull();
    expect(sEmpty.coachView.efficiency_score).toBeNull();
    expect(sEmpty.coachView.efficiency_tone).toBe("none");
    expect(sEmpty.coachView.categories.every((c) => c.score === null && c.tone === "none")).toBe(true);
  });

  it("media/mini.js renders streamlined Dual Hero, 5 Core Habits expand-on-click, Project Mastery (0%/null), and Active Domain Chips in Node VM", () => {
    const miniJsSrc = readFileSync(path.resolve(__dirname, "..", "media", "mini.js"), "utf8");

    class MockClassList {
      private set = new Set<string>();
      constructor(private owner: MockEl) {}
      add(...cls: string[]) {
        for (const c of cls) if (c) this.set.add(c);
        this.owner._className = [...this.set].join(" ");
      }
      remove(...cls: string[]) {
        for (const c of cls) this.set.delete(c);
        this.owner._className = [...this.set].join(" ");
      }
      toggle(c: string, force?: boolean) {
        if (force === undefined) {
          if (this.set.has(c)) this.set.delete(c);
          else this.set.add(c);
        } else if (force) {
          this.set.add(c);
        } else {
          this.set.delete(c);
        }
        this.owner._className = [...this.set].join(" ");
      }
      contains(c: string) {
        return this.set.has(c);
      }
      setFrom(str: string) {
        this.set = new Set(String(str || "").split(/\s+/).filter(Boolean));
        this.owner._className = [...this.set].join(" ");
      }
    }

    class MockEl {
      tagName: string;
      id = "";
      _className = "";
      classList: MockClassList;
      hidden = false;
      checked = false;
      title = "";
      type = "";
      textContent = "";
      style: Record<string, string> = {};
      attrs: Record<string, string> = {};
      childNodes: MockEl[] = [];
      parentNode: MockEl | null = null;
      listeners: Record<string, Array<(ev: unknown) => void>> = {};

      constructor(tag: string) {
        this.tagName = tag.toLowerCase();
        this.classList = new MockClassList(this);
      }
      get className() {
        return this._className;
      }
      set className(v: string) {
        this.classList.setFrom(v);
      }
      get firstChild() {
        return this.childNodes[0] ?? null;
      }
      appendChild(child: MockEl) {
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
      }
      removeChild(child: MockEl) {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
          this.childNodes.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      }
      setAttribute(k: string, v: string) {
        this.attrs[k] = String(v);
      }
      getAttribute(k: string) {
        return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
      }
      addEventListener(evt: string, fn: (ev: unknown) => void) {
        (this.listeners[evt] ??= []).push(fn);
      }
      click() {
        for (const fn of (this.listeners.click ?? []).slice()) {
          fn({ target: this, preventDefault() {}, stopPropagation() {} });
        }
      }
    }

    const html = miniHtml(
      "https://file+.vscode-resource.vscode-cdn.net",
      "https://file+.vscode-resource.vscode-cdn.net/media/mini.js",
      "https://file+.vscode-resource.vscode-cdn.net/media/mini.css"
    );
    const elementsById = new Map<string, MockEl>();
    for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*\bid="([^"]+)"/gi)) {
      const node = new MockEl(m[1]);
      node.id = m[2];
      elementsById.set(m[2], node);
    }

    // Confirm removed Last Prompt / Better Prompt / 1 Focus / Full Dashboard nodes do NOT exist in miniHtml
    for (const removedId of [
      "openDashboardHeadBtn",
      "openDashboardBtn",
      "lastPromptScorePill",
      "lastPromptWastePill",
      "copyRewriteBtn",
      "nextFocusCard",
      "nextFocusBadge"
    ]) {
      expect(elementsById.has(removedId)).toBe(false);
    }
    expect(elementsById.has("miniFooter")).toBe(true);

    const postedToExt: unknown[] = [];
    const winListeners: Record<string, Array<(ev: unknown) => void>> = {};
    const timers: Array<ReturnType<typeof setTimeout>> = [];

    const sandbox: Record<string, unknown> = {
      acquireVsCodeApi: () => ({
        postMessage: (msg: unknown) => postedToExt.push(msg)
      }),
      document: {
        getElementById: (id: string) => elementsById.get(id) ?? null,
        createElement: (tag: string) => new MockEl(tag)
      },
      window: {
        addEventListener: (evt: string, fn: (ev: unknown) => void) => {
          (winListeners[evt] ??= []).push(fn);
        }
      },
      navigator: {},
      Date,
      Math,
      Number,
      String,
      Boolean,
      Array,
      setTimeout: (fn: () => void, ms: number) => {
        const t = setTimeout(fn, ms);
        timers.push(t);
        return t;
      },
      clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t)
    };

    try {
      const ctx = vm.createContext(sandbox);
      vm.runInContext(miniJsSrc, ctx, { filename: "media/mini.js" });

      expect(postedToExt).toEqual([{ type: "ready" }]);

      const baseState: MiniSidebarState = {
        signedIn: true,
        recording: true,
        projectId: "proj-v33",
        projectName: "Payments Core",
        tracked: true,
        agent: "Claude Code",
        coachView: {
          overall_score: 82,
          overall_delta: 4,
          efficiency_score: 74,
          efficiency_tone: "mid",
          waste_pct: 18,
          estimated_waste_tokens: 9_200,
          observed_tokens: 51_000,
          kv_cache_hit_pct: 81.2,
          tokens_saved: 0,
          quota_multiplier: 1.0,
          prompts_today: 3,
          prompts_total: 9,
          has_prompts: true,
          categories: [
            { key: "prompt_clarity", label: "Prompt Clarity", score: 86, tone: "good", reason: "Anchored to files." },
            { key: "plan_scope", label: "Plan & Scope", score: 80, tone: "good", reason: "Scoped changes." },
            { key: "testing_debug", label: "Testing & Debug", score: 84, tone: "good", reason: "Targeted tests." },
            { key: "security_quality", label: "Security & Quality", score: 78, tone: "mid", reason: "0 critical gaps." },
            { key: "token_context", label: "Token & Context", score: 74, tone: "mid", reason: "18% retry waste · 81.2% KV cache." }
          ],
          last_prompt: {
            turn_score: 58,
            turn_good: false,
            prompt_snippet: "fix billing retry",
            verdicts: [{ kind: "bad", text: "Missing file anchor and idempotency invariant." }],
            rewrite_label: "Better Prompt (Same Task)",
            rewrite_text: "In billing/retry.ts, enforce idempotency key check and add a vitest regression test.",
            estimated_waste_tokens: 6000,
            waste_label: "~6k retry waste"
          },
          next_focus: {
            category_key: "token_context",
            category_label: "Token & Context",
            score: 74,
            text: "Name the target file upfront to stop retry spirals and lift Token & Context (74/100)."
          },
          source: "remote"
        },
        tokens: {
          quotaMultiplier: 1.0,
          contextTokens: 51_000,
          contextWindow: 200_000,
          contextPct: 25.5,
          kvCacheHitPct: 81.2,
          pqRunTokensSaved: 0,
          pqRunRuns: 0,
          netTokenRoi: 0,
          evalOverheadPct: 0
        },
        mastery: { assistedPct: 82, indepPct: 71, survival14dPct: 88 },
        activeDomains: [
          { pack_id: "sql_persistence", name: "SQL & Persistence", status: "gap", gap_count: 2 },
          { pack_id: "auth_identity", name: "Auth & Identity", status: "rusty", gap_count: 0 },
          { pack_id: "payments_ledgers", name: "Payments & Ledgers", status: "mastered", gap_count: 0 },
          { pack_id: "http_apis_webhooks", name: "HTTP APIs & Webhooks", status: "active", gap_count: 0 },
          { pack_id: "concurrency_async", name: "Concurrency & Async", status: "silent_carry", gap_count: 0 },
          { pack_id: "frontend_dom_security", name: "Frontend & DOM", status: "active", gap_count: 0 },
          { pack_id: "crypto_secrets", name: "Crypto & Secrets", status: "active", gap_count: 0 }
        ],
        clarityCard: null,
        diffSpotter: null,
        probeGrade: null,
        microLesson: null,
        breakers: { spinLocksPrevented: 0, astCyclesPrevented: 0, suppressionBlocks: 0, catchesCount: 0 },
        hasData: true,
        notice: null
      };

      const dispatchState = (st: MiniSidebarState) => {
        for (const listener of winListeners.message ?? []) {
          listener({ data: { type: "state", state: st } });
        }
      };

      // Pass 1: Dual Hero + 5 Core Habits + Project Mastery + 7 active domains (capped at 6)
      dispatchState(baseState);

      expect(elementsById.get("trackedView")!.hidden).toBe(false);
      expect(elementsById.get("optInView")!.hidden).toBe(true);
      expect(elementsById.get("overallScoreValue")!.textContent).toBe("82");
      expect(elementsById.get("overallDelta")!.textContent).toBe("+4");
      expect(elementsById.get("craftCaption")!.textContent).toBe("9 prompts · 3 today");
      expect(elementsById.get("effScoreValue")!.textContent).toBe("74");
      expect(elementsById.get("effCaption")!.textContent).toBe("18% waste · 81.2% cache");

      // 5 category rows rendered, 5th is Token & Context; clicking expands and collapses its reason
      const catList = elementsById.get("categoriesList")!;
      expect(catList.childNodes).toHaveLength(5);
      const fifthItem = catList.childNodes[4];
      const fifthBtn = fifthItem.childNodes[0];
      const fifthReason = fifthItem.childNodes[1];
      expect(fifthBtn.getAttribute("aria-expanded")).toBe("false");
      expect(fifthReason.hidden).toBe(true);
      expect(fifthReason.textContent).toContain("18% retry waste");

      fifthBtn.click();
      const fifthItemAfter = catList.childNodes[4];
      expect(fifthItemAfter.childNodes[0].getAttribute("aria-expanded")).toBe("true");
      expect(fifthItemAfter.childNodes[1].hidden).toBe(false);

      fifthItemAfter.childNodes[0].click();
      expect(catList.childNodes[4].childNodes[0].getAttribute("aria-expanded")).toBe("false");
      expect(catList.childNodes[4].childNodes[1].hidden).toBe(true);

      // Project Mastery normal values
      expect(elementsById.get("masteryAssistedVal")!.textContent).toBe("82%");
      expect(elementsById.get("masteryAssistedVal")!.className).toBe("mini-mastery-val tone-good");
      expect(elementsById.get("masteryAssistedFill")!.style.width).toBe("82%");
      expect(elementsById.get("masteryIndepVal")!.textContent).toBe("71%");
      expect(elementsById.get("masteryIndepVal")!.className).toBe("mini-mastery-val tone-mid");
      expect(elementsById.get("masteryIndepFill")!.style.width).toBe("71%");
      expect(elementsById.get("masterySurvivalVal")!.textContent).toBe("88%");
      expect(elementsById.get("masterySurvivalVal")!.className).toBe("mini-mastery-val tone-good");
      expect(elementsById.get("masterySurvivalFill")!.style.width).toBe("88%");

      // Active Domain Chips capped strictly at 6 with proper labels & 3-tone classes
      const domList = elementsById.get("activeDomainsList")!;
      const domEmpty = elementsById.get("activeDomainsEmpty")!;
      expect(domList.hidden).toBe(false);
      expect(domEmpty.hidden).toBe(true);
      expect(domList.childNodes).toHaveLength(6);
      expect(domList.childNodes.map((n) => [n.textContent, n.className])).toEqual([
        ["SQL · 2 gaps", "mini-domain-chip tone-low"],
        ["Auth · rusty", "mini-domain-chip tone-low"],
        ["Payments · pass", "mini-domain-chip tone-good"],
        ["HTTP · active", "mini-domain-chip tone-mid"],
        ["Async", "mini-domain-chip tone-mid"],
        ["Frontend · active", "mini-domain-chip tone-mid"]
      ]);

      // Pass 2: Mastery 0% & null edge cases + empty activeDomains state
      dispatchState({
        ...baseState,
        mastery: { assistedPct: 0, indepPct: null, survival14dPct: 0 },
        activeDomains: []
      });
      expect(elementsById.get("masteryAssistedVal")!.textContent).toBe("0%");
      expect(elementsById.get("masteryAssistedVal")!.className).toBe("mini-mastery-val tone-low");
      expect(elementsById.get("masteryAssistedFill")!.className).toBe("mini-fill tone-low");
      expect(elementsById.get("masteryAssistedFill")!.style.width).toBe("0%");

      expect(elementsById.get("masteryIndepVal")!.textContent).toBe("—");
      expect(elementsById.get("masteryIndepVal")!.className).toBe("mini-mastery-val tone-none");
      expect(elementsById.get("masteryIndepFill")!.className).toBe("mini-fill tone-none");
      expect(elementsById.get("masteryIndepFill")!.style.width).toBe("0%");

      expect(elementsById.get("masterySurvivalVal")!.textContent).toBe("0%");
      expect(elementsById.get("masterySurvivalVal")!.className).toBe("mini-mastery-val tone-low");

      expect(domList.hidden).toBe(true);
      expect(domList.childNodes).toHaveLength(0);
      expect(domEmpty.hidden).toBe(false);

      // Refresh button triggers refresh message & spinning state
      elementsById.get("refreshBtn")!.click();
      expect(postedToExt).toContainEqual({ type: "refresh" });
      expect(elementsById.get("refreshBtn")!.classList.contains("is-spinning")).toBe(true);

      // Pass 3: Footer visibility matrix — miniFooter hides cleanly iff BOTH pauseBtn and signInBtn are hidden
      // (a) tracked=true, signedIn=true -> pauseBtn visible, signInBtn hidden -> miniFooter visible
      dispatchState({ ...baseState, tracked: true, signedIn: true });
      expect(elementsById.get("pauseBtn")!.hidden).toBe(false);
      expect(elementsById.get("signInBtn")!.hidden).toBe(true);
      expect(elementsById.get("miniFooter")!.hidden).toBe(false);

      // (b) tracked=false, signedIn=true -> BOTH pauseBtn and signInBtn hidden -> miniFooter hidden!
      dispatchState({ ...baseState, tracked: false, signedIn: true });
      expect(elementsById.get("pauseBtn")!.hidden).toBe(true);
      expect(elementsById.get("signInBtn")!.hidden).toBe(true);
      expect(elementsById.get("miniFooter")!.hidden).toBe(true);

      // (c) tracked=false, signedIn=false -> pauseBtn hidden, signInBtn visible -> miniFooter visible
      dispatchState({ ...baseState, tracked: false, signedIn: false });
      expect(elementsById.get("pauseBtn")!.hidden).toBe(true);
      expect(elementsById.get("signInBtn")!.hidden).toBe(false);
      expect(elementsById.get("miniFooter")!.hidden).toBe(false);

      // (d) tracked=true, signedIn=false -> BOTH visible -> miniFooter visible
      dispatchState({ ...baseState, tracked: true, signedIn: false });
      expect(elementsById.get("pauseBtn")!.hidden).toBe(false);
      expect(elementsById.get("signInBtn")!.hidden).toBe(false);
      expect(elementsById.get("miniFooter")!.hidden).toBe(false);
    } finally {
      for (const t of timers) clearTimeout(t);
    }
  });

  it("media/mini.css enforces calm 3-tone palette (monochrome neutral + muted sage + muted amber) and zero 100vh", () => {
    const css = readFileSync(path.resolve(__dirname, "..", "media", "mini.css"), "utf8");

    function ruleBodyFor(selector: string): string {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(?:^|[},\\s])${escaped}[^{]*\\{([^}]+)\\}`, "m");
      const match = css.match(re);
      expect(match, `Missing CSS rule for ${selector}`).not.toBeNull();
      return match![1];
    }

    // Content-hug sizing & removal of legacy neon/indigo tokens and deleted Last Prompt styles
    expect(css.toLowerCase()).not.toContain("100vh");
    expect(css).not.toContain("--pq-indigo");
    expect(css).not.toContain("#lastPromptScorePill");

    // 3-tone Nordic Midnight-Blue custom properties defined for both dark (:root) and light (body.vscode-light) themes
    const rootVars = ruleBodyFor(":root");
    expect(rootVars).toMatch(/--pq-neutral-bar\s*:\s*#5d92dc/i);
    expect(rootVars).toMatch(/--pq-neutral-score\s*:\s*#c5daf7/i);
    expect(rootVars).toMatch(/--pq-good\s*:\s*#4ea885/i);
    expect(rootVars).toMatch(/--pq-low\s*:\s*#c96d7a/i);

    const lightVars = ruleBodyFor("body.vscode-light");
    expect(lightVars).toMatch(/--pq-neutral-bar\s*:\s*#3366ad/i);
    expect(lightVars).toMatch(/--pq-neutral-score\s*:\s*#1d4278/i);
    expect(lightVars).toMatch(/--pq-good\s*:\s*#267358/i);
    expect(lightVars).toMatch(/--pq-low\s*:\s*#a84654/i);

    // .mini-mastery-cell must be explicitly left-aligned (stretch + text-align: left)
    const masteryCell = ruleBodyFor(".mini-mastery-cell");
    expect(masteryCell).toMatch(/text-align\s*:\s*left\b/i);
    expect(masteryCell).toMatch(/align-items\s*:\s*stretch\b/i);

    // .mini-fill 3-tone bars
    expect(ruleBodyFor(".mini-fill.tone-good")).toMatch(/background\s*:\s*var\(--pq-good\)/);
    expect(ruleBodyFor(".mini-fill.tone-mid")).toMatch(/background\s*:\s*var\(--pq-neutral-bar\)/);
    expect(ruleBodyFor(".mini-fill.tone-low")).toMatch(/background\s*:\s*var\(--pq-low\)/);
    expect(ruleBodyFor(".mini-fill.tone-none")).toMatch(/background\s*:\s*transparent/);

    // .mini-cat-score & .mini-cat-reason
    expect(ruleBodyFor(".mini-cat-score.tone-good")).toMatch(/color\s*:\s*var\(--pq-good\)/);
    expect(ruleBodyFor(".mini-cat-score.tone-mid")).toMatch(/color\s*:\s*var\(--pq-neutral-score\)/);
    expect(ruleBodyFor(".mini-cat-score.tone-low")).toMatch(/color\s*:\s*var\(--pq-low\)/);
    expect(ruleBodyFor(".mini-cat-reason.tone-good")).toMatch(/border-left-color\s*:\s*var\(--pq-good\)/);
    expect(ruleBodyFor(".mini-cat-reason.tone-mid")).toMatch(/border-left-color\s*:\s*var\(--pq-neutral-bar\)/);
    expect(ruleBodyFor(".mini-cat-reason.tone-low")).toMatch(/border-left-color\s*:\s*var\(--pq-low\)/);

    // Project Mastery & Active Domain Chips 3-tone rules
    expect(ruleBodyFor(".mini-mastery-val.tone-good")).toMatch(/color\s*:\s*var\(--pq-good\)/);
    expect(ruleBodyFor(".mini-mastery-val.tone-mid")).toMatch(/color\s*:\s*var\(--pq-neutral-score\)/);
    expect(ruleBodyFor(".mini-mastery-val.tone-low")).toMatch(/color\s*:\s*var\(--pq-low\)/);
    expect(ruleBodyFor(".mini-domain-chip.tone-good")).toMatch(/color\s*:\s*var\(--pq-good\)/);
    expect(ruleBodyFor(".mini-domain-chip.tone-mid")).toMatch(/color\s*:\s*var\(--pq-muted\)/);
    expect(ruleBodyFor(".mini-domain-chip.tone-low")).toMatch(/color\s*:\s*var\(--pq-low\)/);
  });

  it("[M5-UI] media/mini.js renders '~N% est. waste' when observed_tokens === 0 && waste_pct > 0", () => {
    const miniJsSrc = readFileSync(path.resolve(__dirname, "..", "media", "mini.js"), "utf8");

    class SimpleEl {
      tagName: string;
      id = "";
      className = "";
      hidden = false;
      title = "";
      type = "";
      textContent = "";
      style: Record<string, string> = {};
      childNodes: SimpleEl[] = [];
      classList = {
        toggle: () => undefined,
        add: () => undefined,
        remove: () => undefined,
        contains: () => false
      };
      constructor(tag: string) {
        this.tagName = tag.toLowerCase();
      }
      get firstChild() {
        return this.childNodes[0] ?? null;
      }
      appendChild(child: SimpleEl) {
        this.childNodes.push(child);
        return child;
      }
      removeChild(child: SimpleEl) {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) this.childNodes.splice(idx, 1);
        return child;
      }
      setAttribute() {}
      getAttribute() {
        return null;
      }
      addEventListener() {}
    }

    const html = miniHtml(
      "https://file+.vscode-resource.vscode-cdn.net",
      "https://file+.vscode-resource.vscode-cdn.net/media/mini.js",
      "https://file+.vscode-resource.vscode-cdn.net/media/mini.css"
    );
    const elementsById = new Map<string, SimpleEl>();
    for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*\bid="([^"]+)"/gi)) {
      const node = new SimpleEl(m[1]);
      node.id = m[2];
      elementsById.set(m[2], node);
    }

    const winListeners: Record<string, Array<(ev: unknown) => void>> = {};
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const sandbox: Record<string, unknown> = {
      acquireVsCodeApi: () => ({ postMessage: () => undefined }),
      document: {
        getElementById: (id: string) => elementsById.get(id) ?? null,
        createElement: (tag: string) => new SimpleEl(tag)
      },
      window: {
        addEventListener: (evt: string, fn: (ev: unknown) => void) => {
          (winListeners[evt] ??= []).push(fn);
        }
      },
      navigator: {},
      Date,
      Math,
      Number,
      String,
      Boolean,
      Array,
      setTimeout: (fn: () => void, ms: number) => {
        const t = setTimeout(fn, ms);
        timers.push(t);
        return t;
      },
      clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t)
    };

    try {
      vm.runInContext(miniJsSrc, vm.createContext(sandbox), { filename: "media/mini.js" });

      const sendCoach = (coachOverrides: Record<string, unknown>) => {
        const statePayload = {
          signedIn: true,
          recording: true,
          projectId: "proj-est",
          projectName: "Est Waste Repo",
          tracked: true,
          agent: "Claude Code",
          coachView: {
            ...emptyCoachView(),
            has_prompts: true,
            overall_score: 64,
            efficiency_score: 61,
            efficiency_tone: "low",
            ...coachOverrides
          }
        };
        for (const listener of winListeners.message ?? []) {
          listener({ data: { type: "state", state: statePayload } });
        }
      };

      // Case 1: observed_tokens === 0 && waste_pct > 0, no cache -> "~24% est. waste"
      sendCoach({ observed_tokens: 0, waste_pct: 24, kv_cache_hit_pct: null, tokens_saved: 0 });
      expect(elementsById.get("effCaption")!.textContent).toBe("~24% est. waste");

      // Case 2: observed_tokens === 0 && waste_pct > 0 with KV cache -> "~19% est. waste · 77.5% cache"
      sendCoach({ observed_tokens: 0, waste_pct: 19, kv_cache_hit_pct: 77.5, tokens_saved: 0 });
      expect(elementsById.get("effCaption")!.textContent).toBe("~19% est. waste · 77.5% cache");

      // Case 3: observed_tokens > 0 && waste_pct > 0 -> non-estimated "18% waste · 81.2% cache"
      sendCoach({ observed_tokens: 50_000, waste_pct: 18, kv_cache_hit_pct: 81.2, tokens_saved: 0 });
      expect(elementsById.get("effCaption")!.textContent).toBe("18% waste · 81.2% cache");

      // Case 4: explicit waste_estimated_only: true flag also formats as "~21% est. waste"
      sendCoach({ observed_tokens: 50_000, waste_pct: 21, waste_estimated_only: true, kv_cache_hit_pct: null, tokens_saved: 0 });
      expect(elementsById.get("effCaption")!.textContent).toBe("~21% est. waste");
    } finally {
      for (const t of timers) clearTimeout(t);
    }
  });

  it("parseRemoteCoachView parses thread_health across polluted/watch/clean, legacy missing, and invalid numeric edge cases", () => {
    // 1. Valid polluted payload
    const polluted = parseRemoteCoachView({
      coach_view: {
        has_prompts: true,
        overall_score: 72,
        efficiency_score: 68,
        thread_health: {
          status: "polluted",
          label: "Context polluted",
          avg_turns_to_green: 3.74,
          convergence_pct: 50,
          loop_turns: 4,
          loop_file: "auth/login.py",
          repeated_errors: 2,
          context_pct: 87.6,
          alert: "4 turns looping on auth/login.py — run /compact or start a fresh chat.",
          action_cmd: "/compact"
        }
      }
    });
    expect(polluted).not.toBeNull();
    expect(polluted!.thread_health).toEqual({
      status: "polluted",
      label: "Context polluted",
      avg_turns_to_green: 3.7,
      convergence_pct: 50,
      loop_turns: 4,
      loop_file: "auth/login.py",
      repeated_errors: 2,
      context_pct: 87.6,
      alert: "4 turns looping on auth/login.py — run /compact or start a fresh chat.",
      action_cmd: "/compact"
    });

    // 2. Valid watch payload (blank label falls back to "Context drifting")
    const watch = parseRemoteCoachView({
      coach_view: {
        has_prompts: true,
        overall_score: 78,
        thread_health: {
          status: "watch",
          label: "  ",
          avg_turns_to_green: 2.5,
          convergence_pct: 80,
          loop_turns: 2,
          loop_file: "api.py",
          repeated_errors: 0,
          context_pct: 78,
          alert: "2 consecutive turns on api.py without green tests — narrow scope or /compact.",
          action_cmd: "/compact"
        }
      }
    });
    expect(watch!.thread_health).toEqual({
      status: "watch",
      label: "Context drifting",
      avg_turns_to_green: 2.5,
      convergence_pct: 80,
      loop_turns: 2,
      loop_file: "api.py",
      repeated_errors: 0,
      context_pct: 78,
      alert: "2 consecutive turns on api.py without green tests — narrow scope or /compact.",
      action_cmd: "/compact"
    });

    // 3. Valid clean payload
    const clean = parseRemoteCoachView({
      coach_view: {
        has_prompts: true,
        overall_score: 88,
        thread_health: {
          status: "clean",
          label: "Clean thread",
          avg_turns_to_green: 1.5,
          convergence_pct: 100,
          loop_turns: 0,
          loop_file: null,
          repeated_errors: 0,
          context_pct: 32,
          alert: "",
          action_cmd: ""
        }
      }
    });
    expect(clean!.thread_health!.status).toBe("clean");
    expect(clean!.thread_health!.avg_turns_to_green).toBe(1.5);
    expect(clean!.thread_health!.convergence_pct).toBe(100);
    expect(clean!.thread_health!.alert).toBe("");
    expect(clean!.thread_health!.action_cmd).toBe("");

    // 4. Missing thread_health (legacy server) -> null
    const legacy = parseRemoteCoachView({
      coach_view: {
        has_prompts: true,
        overall_score: 80
      }
    });
    expect(legacy).not.toBeNull();
    expect(legacy!.thread_health).toBeNull();

    // 5. Negative, NaN, and Infinity avg_turns_to_green -> null; unknown status -> "idle"
    for (const badAvg of [-0.1, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "2.0"]) {
      const parsedBad = parseRemoteCoachView({
        coach_view: {
          has_prompts: true,
          overall_score: 75,
          thread_health: {
            status: "bogus_status",
            avg_turns_to_green: badAvg,
            convergence_pct: -10,
            loop_turns: -3,
            repeated_errors: -1,
            context_pct: 150
          }
        }
      });
      expect(parsedBad!.thread_health).not.toBeNull();
      expect(parsedBad!.thread_health!.status).toBe("idle");
      expect(parsedBad!.thread_health!.label).toBe("Waiting for session");
      expect(parsedBad!.thread_health!.avg_turns_to_green).toBeNull();
      expect(parsedBad!.thread_health!.loop_turns).toBe(0);
      expect(parsedBad!.thread_health!.repeated_errors).toBe(0);
      expect(parsedBad!.thread_health!.context_pct).toBe(100);
    }
  });

  it("media/mini.js renders #threadHealthBanner, posts copyText /compact, and applies 3-tone #masteryTurnsVal/#masteryTurnsFill thresholds in Node VM", () => {
    const miniJsSrc = readFileSync(path.resolve(__dirname, "..", "media", "mini.js"), "utf8");

    class ThEl {
      tagName: string;
      id = "";
      className = "";
      hidden = false;
      title = "";
      type = "";
      textContent = "";
      style: Record<string, string> = {};
      attrs: Record<string, string> = {};
      childNodes: ThEl[] = [];
      listeners: Record<string, Array<(ev: unknown) => void>> = {};
      classList = {
        toggle: () => undefined,
        add: () => undefined,
        remove: () => undefined,
        contains: () => false
      };
      constructor(tag: string) {
        this.tagName = tag.toLowerCase();
      }
      get firstChild() {
        return this.childNodes[0] ?? null;
      }
      appendChild(child: ThEl) {
        this.childNodes.push(child);
        return child;
      }
      removeChild(child: ThEl) {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) this.childNodes.splice(idx, 1);
        return child;
      }
      setAttribute(k: string, v: string) {
        this.attrs[k] = String(v);
      }
      getAttribute(k: string) {
        return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
      }
      addEventListener(evt: string, fn: (ev: unknown) => void) {
        (this.listeners[evt] ??= []).push(fn);
      }
      click() {
        for (const fn of (this.listeners.click ?? []).slice()) {
          fn({ target: this, preventDefault() {}, stopPropagation() {} });
        }
      }
    }

    const html = miniHtml(
      "https://file+.vscode-resource.vscode-cdn.net",
      "https://file+.vscode-resource.vscode-cdn.net/media/mini.js",
      "https://file+.vscode-resource.vscode-cdn.net/media/mini.css"
    );
    const elementsById = new Map<string, ThEl>();
    for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*\bid="([^"]+)"/gi)) {
      const node = new ThEl(m[1]);
      node.id = m[2];
      elementsById.set(m[2], node);
    }

    const posted: unknown[] = [];
    const winListeners: Record<string, Array<(ev: unknown) => void>> = {};
    const timers: Array<ReturnType<typeof setTimeout>> = [];

    const sandbox: Record<string, unknown> = {
      acquireVsCodeApi: () => ({
        postMessage: (msg: unknown) => posted.push(msg)
      }),
      document: {
        getElementById: (id: string) => elementsById.get(id) ?? null,
        createElement: (tag: string) => new ThEl(tag)
      },
      window: {
        addEventListener: (evt: string, fn: (ev: unknown) => void) => {
          (winListeners[evt] ??= []).push(fn);
        }
      },
      navigator: {},
      Date,
      Math,
      Number,
      String,
      Boolean,
      Array,
      setTimeout: (fn: () => void, ms: number) => {
        const t = setTimeout(fn, ms);
        timers.push(t);
        return t;
      },
      clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t)
    };

    try {
      vm.runInContext(miniJsSrc, vm.createContext(sandbox), { filename: "media/mini.js" });

      const sendThreadHealth = (threadHealth: Record<string, unknown> | null) => {
        const statePayload = {
          signedIn: true,
          recording: true,
          projectId: "proj-th-vs",
          projectName: "Convergence API",
          tracked: true,
          agent: "Claude Code",
          mastery: { assistedPct: 82, indepPct: 70, survival14dPct: 90 },
          activeDomains: [],
          coachView: {
            ...emptyCoachView(),
            has_prompts: true,
            overall_score: 82,
            efficiency_score: 79,
            efficiency_tone: "mid",
            thread_health: threadHealth
          }
        };
        for (const listener of winListeners.message ?? []) {
          listener({ data: { type: "state", state: statePayload } });
        }
      };

      const banner = elementsById.get("threadHealthBanner")!;
      const label = elementsById.get("threadHealthLabel")!;
      const alert = elementsById.get("threadHealthAlert")!;
      const copyBtn = elementsById.get("copyCompactBtn")!;
      const turnsVal = elementsById.get("masteryTurnsVal")!;
      const turnsFill = elementsById.get("masteryTurnsFill")!;

      // 1. idle + null turns -> banner hidden, Turns to Green is "—" / tone-none / 0%
      sendThreadHealth({
        status: "idle",
        label: "Waiting for session",
        avg_turns_to_green: null,
        alert: "",
        action_cmd: ""
      });
      expect(banner.hidden).toBe(true);
      expect(copyBtn.hidden).toBe(true);
      expect(turnsVal.textContent).toBe("—");
      expect(turnsVal.className).toBe("mini-mastery-val tone-none");
      expect(turnsFill.className).toBe("mini-fill tone-none");
      expect(turnsFill.style.width).toBe("0%");

      // 2. clean + 2.0 turns -> banner hidden, Turns to Green is "2.0t" / tone-good / 90%
      sendThreadHealth({
        status: "clean",
        label: "Clean thread",
        avg_turns_to_green: 2.0,
        alert: "",
        action_cmd: ""
      });
      expect(banner.hidden).toBe(true);
      expect(turnsVal.textContent).toBe("2.0t");
      expect(turnsVal.className).toBe("mini-mastery-val tone-good");
      expect(turnsFill.className).toBe("mini-fill tone-good");
      expect(turnsFill.style.width).toBe("90%");

      // 3. watch + 3.5 turns -> banner visible (is-watch), Turns to Green is "3.5t" / tone-mid / 65%
      sendThreadHealth({
        status: "watch",
        label: "Context drifting",
        avg_turns_to_green: 3.5,
        alert: "2 consecutive turns on api.py without green tests — narrow scope or /compact.",
        action_cmd: "/compact"
      });
      expect(banner.hidden).toBe(false);
      expect(banner.className).toBe("mini-thread-alert is-watch");
      expect(label.textContent).toBe("Context drifting");
      expect(alert.textContent).toContain("api.py");
      expect(copyBtn.hidden).toBe(false);
      expect(copyBtn.textContent).toBe("Copy /compact");
      expect(turnsVal.textContent).toBe("3.5t");
      expect(turnsVal.className).toBe("mini-mastery-val tone-mid");
      expect(turnsFill.className).toBe("mini-fill tone-mid");
      expect(turnsFill.style.width).toBe("65%");

      // 4. polluted + 3.6 turns -> banner visible (is-polluted), clicking #copyCompactBtn posts copyText "/compact",
      //    Turns to Green is "3.6t" / tone-low / 35%
      sendThreadHealth({
        status: "polluted",
        label: "Context polluted",
        avg_turns_to_green: 3.6,
        alert: "3 turns looping on auth/login.py — run /compact or start a fresh chat.",
        action_cmd: "/compact"
      });
      expect(banner.hidden).toBe(false);
      expect(banner.className).toBe("mini-thread-alert is-polluted");
      expect(label.textContent).toBe("Context polluted");
      expect(alert.textContent).toContain("auth/login.py");
      expect(copyBtn.hidden).toBe(false);
      expect(copyBtn.textContent).toBe("Copy /compact");
      expect(turnsVal.textContent).toBe("3.6t");
      expect(turnsVal.className).toBe("mini-mastery-val tone-low");
      expect(turnsFill.className).toBe("mini-fill tone-low");
      expect(turnsFill.style.width).toBe("35%");

      copyBtn.click();
      expect(posted).toContainEqual({ type: "copyText", text: "/compact" });
      expect(copyBtn.textContent).toBe("Copied");

      // 5. Boundary check: 1.4 turns -> tone-good / 90%; 2.1 turns -> tone-mid / 65%; negative -> "—" / tone-none / 0%
      sendThreadHealth({ status: "clean", avg_turns_to_green: 1.4, alert: "", action_cmd: "" });
      expect(banner.hidden).toBe(true);
      expect(turnsVal.textContent).toBe("1.4t");
      expect(turnsVal.className).toBe("mini-mastery-val tone-good");
      expect(turnsFill.style.width).toBe("90%");

      sendThreadHealth({ status: "clean", avg_turns_to_green: 2.1, alert: "", action_cmd: "" });
      expect(turnsVal.textContent).toBe("2.1t");
      expect(turnsVal.className).toBe("mini-mastery-val tone-mid");
      expect(turnsFill.style.width).toBe("65%");

      sendThreadHealth({ status: "clean", avg_turns_to_green: -0.5, alert: "", action_cmd: "" });
      expect(turnsVal.textContent).toBe("—");
      expect(turnsVal.className).toBe("mini-mastery-val tone-none");
      expect(turnsFill.className).toBe("mini-fill tone-none");
      expect(turnsFill.style.width).toBe("0%");
    } finally {
      for (const t of timers) clearTimeout(t);
    }
  });

  it("media/mini.js renders rolling Last 7d Craft captions, Project Mastery header hint, and honest unmeasured tooltips", () => {
    const miniJsSrc = readFileSync(path.resolve(__dirname, "..", "media", "mini.js"), "utf8");

    class TreeEl {
      tagName: string;
      id = "";
      _className = "";
      hidden = false;
      title = "";
      type = "";
      textContent = "";
      style: Record<string, string> = {};
      dataset: Record<string, string> = {};
      childNodes: TreeEl[] = [];
      parentNode: TreeEl | null = null;
      classList = {
        toggle: () => undefined,
        add: () => undefined,
        remove: () => undefined,
        contains: (cls: string) => this._className.split(/\s+/).includes(cls)
      };
      constructor(tag: string) {
        this.tagName = tag.toLowerCase();
      }
      get className() {
        return this._className;
      }
      set className(v: string) {
        this._className = String(v || "");
      }
      get firstChild() {
        return this.childNodes[0] ?? null;
      }
      appendChild(child: TreeEl) {
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
      }
      removeChild(child: TreeEl) {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
          this.childNodes.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      }
      querySelector(sel: string): TreeEl | null {
        const cls = sel.startsWith(".") ? sel.slice(1) : "";
        for (const c of this.childNodes) {
          if (cls && c.classList.contains(cls)) return c;
          const nested = c.querySelector(sel);
          if (nested) return nested;
        }
        return null;
      }
      setAttribute() {}
      getAttribute() {
        return null;
      }
      addEventListener() {}
    }

    const html = miniHtml(
      "https://file+.vscode-resource.vscode-cdn.net",
      "https://file+.vscode-resource.vscode-cdn.net/media/mini.js",
      "https://file+.vscode-resource.vscode-cdn.net/media/mini.css"
    );
    const elementsById = new Map<string, TreeEl>();
    for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*\bid="([^"]+)"/gi)) {
      const node = new TreeEl(m[1]);
      node.id = m[2];
      elementsById.set(m[2], node);
    }

    // Wire #projectMasteryCard > .mini-card-head and parent .mini-mastery-cell wrappers
    const masteryCard = elementsById.get("projectMasteryCard")!;
    const masteryHead = new TreeEl("div");
    masteryHead.className = "mini-card-head";
    masteryCard.appendChild(masteryHead);

    const cellByValId = new Map<string, TreeEl>();
    for (const valId of ["masteryAssistedVal", "masteryIndepVal", "masterySurvivalVal", "masteryTurnsVal"]) {
      const cell = new TreeEl("div");
      cell.className = "mini-mastery-cell";
      cell.appendChild(elementsById.get(valId)!);
      masteryCard.appendChild(cell);
      cellByValId.set(valId, cell);
    }

    const winListeners: Record<string, Array<(ev: unknown) => void>> = {};
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const sandbox: Record<string, unknown> = {
      acquireVsCodeApi: () => ({ postMessage: () => undefined }),
      document: {
        getElementById: (id: string) => elementsById.get(id) ?? null,
        createElement: (tag: string) => new TreeEl(tag)
      },
      window: {
        addEventListener: (evt: string, fn: (ev: unknown) => void) => {
          (winListeners[evt] ??= []).push(fn);
        }
      },
      navigator: {},
      Date,
      Math,
      Number,
      String,
      Boolean,
      Array,
      setTimeout: (fn: () => void, ms: number) => {
        const t = setTimeout(fn, ms);
        timers.push(t);
        return t;
      },
      clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t)
    };

    try {
      vm.runInContext(miniJsSrc, vm.createContext(sandbox), { filename: "media/mini.js" });

      const dispatch = (
        coachOverrides: Record<string, unknown>,
        mastery: { assistedPct: number | null; indepPct: number | null; survival14dPct: number | null } = {
          assistedPct: 76,
          indepPct: null,
          survival14dPct: null
        }
      ) => {
        const statePayload = {
          signedIn: true,
          recording: true,
          projectId: "proj-rolling",
          projectName: "Rolling Window Repo",
          tracked: true,
          agent: "Claude Code",
          coachView: {
            ...emptyCoachView(),
            has_prompts: true,
            overall_score: 76,
            efficiency_score: 80,
            efficiency_tone: "good",
            ...coachOverrides
          },
          mastery,
          activeDomains: []
        };
        for (const listener of winListeners.message ?? []) {
          listener({ data: { type: "state", state: statePayload } });
        }
      };

      const craftCap = elementsById.get("craftCaption")!;

      // 1. prompts_total > 0 with prompts_today === 0 -> "5 prompts · 7d"
      dispatch({ prompts_total: 5, prompts_today: 0, window_days: 7 });
      expect(craftCap.textContent).toBe("5 prompts · 7d");
      expect(craftCap.title).toBe("Rolling 7-day Craft Score · 5 prompts · 7d");

      // Project Mastery header hint created once with "Click for why · 7d"
      const hint1 = masteryHead.querySelector(".mini-card-hint");
      expect(hint1).not.toBeNull();
      expect(hint1!.textContent).toBe("Click for why · 7d");
      expect(hint1!.title).toBe("Rolling 7-day window — click any metric for details");

      // Honest tooltips on all 4 mastery tiles (both value node and parent .mini-mastery-cell)
      expect(elementsById.get("masteryAssistedVal")!.textContent).toBe("76%");
      expect(elementsById.get("masteryAssistedVal")!.title).toBe(
        "Shipping quality with AI assistance across this project."
      );
      expect(cellByValId.get("masteryAssistedVal")!.title).toBe(
        "Shipping quality with AI assistance across this project."
      );

      expect(elementsById.get("masteryIndepVal")!.textContent).toBe("—");
      expect(elementsById.get("masteryIndepVal")!.title).toBe(
        "Unlocks after verified diff reviews, explicit constraints, or spotters — never guessed."
      );
      expect(cellByValId.get("masteryIndepVal")!.title).toBe(
        "Unlocks after verified diff reviews, explicit constraints, or spotters — never guessed."
      );

      expect(elementsById.get("masterySurvivalVal")!.textContent).toBe("—");
      expect(elementsById.get("masterySurvivalVal")!.title).toBe(
        "Tracks AI-authored lines surviving 7–14 days of edits; populates once hunks age 7+ days."
      );
      expect(cellByValId.get("masterySurvivalVal")!.title).toBe(
        "Tracks AI-authored lines surviving 7–14 days of edits; populates once hunks age 7+ days."
      );

      expect(elementsById.get("masteryTurnsVal")!.textContent).toBe("—");
      expect(elementsById.get("masteryTurnsVal")!.title).toBe(
        "Average prompts until a passing test run (pytest, vitest, cargo test, go test)."
      );
      expect(cellByValId.get("masteryTurnsVal")!.title).toBe(
        "Average prompts until a passing test run (pytest, vitest, cargo test, go test)."
      );

      // 2. prompts_total === 1 (singular "prompt"), with and without prompts_today
      dispatch({ prompts_total: 1, prompts_today: 1, window_days: 7 });
      expect(craftCap.textContent).toBe("1 prompt · 1 today");

      dispatch({ prompts_total: 1, prompts_today: 0, window_days: 7 });
      expect(craftCap.textContent).toBe("1 prompt · 7d");

      // 3. prompts_total === 0 -> "0 today · 7d"
      dispatch({ prompts_total: 0, prompts_today: 0, window_days: 7 });
      expect(craftCap.textContent).toBe("0 today · 7d");

      // 4. Custom window_days updates header hint in-place without duplicating DOM nodes
      dispatch({ prompts_total: 12, prompts_today: 2, window_days: 14 });
      expect(craftCap.textContent).toBe("12 prompts · 2 today");
      expect(masteryHead.childNodes.filter((n) => n.classList.contains("mini-card-hint"))).toHaveLength(1);
      expect(masteryHead.querySelector(".mini-card-hint")!.textContent).toBe("Click for why · 14d");
      expect(masteryHead.querySelector(".mini-card-hint")!.title).toBe("Rolling 14-day window — click any metric for details");
    } finally {
      for (const t of timers) clearTimeout(t);
    }
  });

  it("parseRemoteCoachView and remote /api/v3/me/mini forwarding preserve window_days (e.g. 14 -> 'Last 14d')", async () => {
    // 1. Direct parseRemoteCoachView checks
    const parsed14 = parseRemoteCoachView({
      has_prompts: true,
      overall_score: 84,
      efficiency_score: 79,
      prompts_today: 2,
      prompts_total: 11,
      window_days: 14,
      categories: []
    });
    expect(parsed14).not.toBeNull();
    expect(parsed14!.window_days).toBe(14);

    const parsedDefault = parseRemoteCoachView({
      has_prompts: true,
      overall_score: 75,
      prompts_today: 1,
      prompts_total: 4,
      categories: []
    });
    expect(parsedDefault).not.toBeNull();
    expect(parsedDefault!.window_days).toBe(7);

    const parsedClamped = parseRemoteCoachView({
      has_prompts: true,
      overall_score: 75,
      prompts_today: 1,
      prompts_total: 4,
      window_days: 999,
      categories: []
    });
    expect(parsedClamped).not.toBeNull();
    expect(parsedClamped!.window_days).toBe(365);

    // 2. End-to-end MiniSidebarController fetch from /api/v3/me/mini forwards window_days=14 to webview
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v3/me/mini")) {
        return new Response(
          JSON.stringify({
            project: { id: "proj-mini-123", name: "Checkout API", tracked: true, agent: "Claude Code" },
            coach_view: {
              has_prompts: true,
              overall_score: 88,
              overall_delta: 3,
              efficiency_score: 85,
              efficiency_tone: "good",
              waste_pct: 5,
              estimated_waste_tokens: 1200,
              observed_tokens: 24000,
              kv_cache_hit_pct: 86.0,
              tokens_saved: 0,
              quota_multiplier: 1.0,
              prompts_today: 2,
              prompts_total: 11,
              window_days: 14,
              categories: []
            },
            tokens: { quota_multiplier: 1.0, context_tokens: 24000, context_window: 200000, context_pct: 12 },
            mastery: { assisted_pct: 88, indep_pct: null, survival_14d_pct: null },
            active_domains: [],
            coach: { clarity_card: null, diff_spotter: null, micro_lesson: null },
            breakers: { spin_locks_prevented: 0, ast_cycles_prevented: 0, suppression_blocks: 0, catches_count: 0 },
            has_data: true
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    });

    const { host } = createHost({
      tracked: true,
      fetchImpl: fakeFetch as unknown as typeof fetch
    });
    const posted: Array<{ type: "state"; state: MiniSidebarState }> = [];
    const ctrl = new MiniSidebarController(host, (m) => posted.push(m));
    const st = await ctrl.refresh();
    expect(st.coachView.source).toBe("remote");
    expect(st.coachView.window_days).toBe(14);
    expect(posted.length).toBeGreaterThan(0);
    expect(posted[posted.length - 1].state.coachView.window_days).toBe(14);
  });

  it("media/mini.css removes brown hexes (#a66a1c, #d4a259) and renders flat .mini-delta without circular pill", () => {
    const cssPath = path.resolve(__dirname, "../media/mini.css");
    const css = readFileSync(cssPath, "utf8");
    const lowerCss = css.toLowerCase();

    expect(lowerCss).not.toContain("#a66a1c");
    expect(lowerCss).not.toContain("#d4a259");

    const deltaMatch = css.match(/\.mini-delta\s*\{([^}]*)\}/);
    expect(deltaMatch).not.toBeNull();
    const deltaBody = deltaMatch![1];
    expect(deltaBody).toMatch(/border-radius\s*:\s*0\b/);
    expect(deltaBody).toMatch(/border\s*:\s*none\b/);
    expect(deltaBody).toMatch(/background\s*:\s*transparent\b/);
    expect(deltaBody).not.toMatch(/999px/);
  });

  it("media/mini.js expands/toggles #mastery-detail on all 4 .mini-mastery-cell buttons (backend details + fallback + XSS-safe textContent + flat delta)", async () => {
    const miniJsSrc = readFileSync(path.resolve(__dirname, "../media/mini.js"), "utf8");
    const html = miniHtml(
      "https://file+.vscode-resource.vscode-cdn.net",
      "https://file+.vscode-resource.vscode-cdn.net/media/mini.js",
      "https://file+.vscode-resource.vscode-cdn.net/media/mini.css"
    );

    // Confirm markup renders all 4 mastery tiles as <button> with data-mastery-key & aria-expanded="false"
    for (const key of ["assisted", "indep", "survival_14d", "turns_to_green"]) {
      expect(html).toContain(`<button type="button" class="mini-mastery-cell" data-mastery-key="${key}" aria-expanded="false"`);
    }
    expect(html).toContain(`<div id="mastery-detail" class="mini-mastery-detail" hidden></div>`);

    class InteractiveEl {
      tagName: string;
      id = "";
      title = "";
      hidden = false;
      private _className = "";
      private _text = "";
      attributes = new Map<string, string>();
      style: Record<string, string> = {};
      childNodes: InteractiveEl[] = [];
      parentNode: InteractiveEl | null = null;
      private listeners = new Map<string, Array<(ev: unknown) => void>>();
      classList: {
        add: (...c: string[]) => void;
        remove: (...c: string[]) => void;
        toggle: (c: string, force?: boolean) => boolean;
        contains: (c: string) => boolean;
      };
      constructor(tag: string) {
        this.tagName = tag.toLowerCase();
        this.classList = {
          add: (...cs) => {
            const s = new Set(this._className.split(/\s+/).filter(Boolean));
            for (const c of cs) if (c) s.add(c);
            this._className = [...s].join(" ");
          },
          remove: (...cs) => {
            const s = new Set(this._className.split(/\s+/).filter(Boolean));
            for (const c of cs) s.delete(c);
            this._className = [...s].join(" ");
          },
          toggle: (c, force) => {
            const s = new Set(this._className.split(/\s+/).filter(Boolean));
            const next = force === undefined ? !s.has(c) : Boolean(force);
            if (next) s.add(c);
            else s.delete(c);
            this._className = [...s].join(" ");
            return next;
          },
          contains: (c) => this._className.split(/\s+/).filter(Boolean).includes(c)
        };
      }
      get className(): string { return this._className; }
      set className(v: string) { this._className = String(v || ""); }
      get textContent(): string {
        if (this.childNodes.length === 0) return this._text;
        return this.childNodes.map((c) => c.textContent).join("");
      }
      set textContent(v: string) {
        this.childNodes = [];
        this._text = String(v ?? "");
      }
      get firstChild(): InteractiveEl | null { return this.childNodes[0] ?? null; }
      appendChild(child: InteractiveEl): InteractiveEl {
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
      }
      removeChild(child: InteractiveEl): InteractiveEl {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
          this.childNodes.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      }
      querySelector(sel: string): InteractiveEl | null {
        const cls = sel.startsWith(".") ? sel.slice(1) : "";
        for (const c of this.childNodes) {
          if (cls && c.classList.contains(cls)) return c;
          const nested = c.querySelector(sel);
          if (nested) return nested;
        }
        return null;
      }
      setAttribute(k: string, v: string): void {
        this.attributes.set(k, String(v));
        if (k === "title") this.title = String(v);
      }
      getAttribute(k: string): string | null { return this.attributes.get(k) ?? null; }
      addEventListener(evt: string, fn: (ev: unknown) => void): void {
        const arr = this.listeners.get(evt) ?? [];
        arr.push(fn);
        this.listeners.set(evt, arr);
      }
      click(): void {
        for (const fn of this.listeners.get("click") ?? []) {
          fn({ preventDefault() {}, stopPropagation() {} });
        }
      }
    }

    const elementsById = new Map<string, InteractiveEl>();
    for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*\bid="([^"]+)"/gi)) {
      const node = new InteractiveEl(m[1]);
      node.id = m[2];
      if (m[2] === "mastery-detail") node.hidden = true;
      elementsById.set(m[2], node);
    }

    const masteryCard = elementsById.get("projectMasteryCard")!;
    const masteryHead = new InteractiveEl("div");
    masteryHead.className = "mini-card-head";
    masteryCard.appendChild(masteryHead);

    const keyToValId: Array<[string, string]> = [
      ["assisted", "masteryAssistedVal"],
      ["indep", "masteryIndepVal"],
      ["survival_14d", "masterySurvivalVal"],
      ["turns_to_green", "masteryTurnsVal"]
    ];
    const cellByKey = new Map<string, InteractiveEl>();
    for (const [key, valId] of keyToValId) {
      const btn = new InteractiveEl("button");
      btn.className = "mini-mastery-cell";
      btn.setAttribute("data-mastery-key", key);
      btn.setAttribute("aria-expanded", "false");
      btn.appendChild(elementsById.get(valId)!);
      masteryCard.appendChild(btn);
      cellByKey.set(key, btn);
    }
    const detailNode = elementsById.get("mastery-detail")!;
    masteryCard.appendChild(detailNode);

    const winListeners: Record<string, Array<(ev: unknown) => void>> = {};
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const sandbox: Record<string, unknown> = {
      acquireVsCodeApi: () => ({ postMessage: () => undefined }),
      document: {
        getElementById: (id: string) => elementsById.get(id) ?? null,
        createElement: (tag: string) => new InteractiveEl(tag)
      },
      window: {
        addEventListener: (evt: string, fn: (ev: unknown) => void) => {
          (winListeners[evt] ??= []).push(fn);
        }
      },
      navigator: {},
      Date,
      Math,
      Number,
      String,
      Boolean,
      Array,
      setTimeout: (fn: () => void, ms: number) => {
        const t = setTimeout(fn, ms);
        timers.push(t);
        return t;
      },
      clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t)
    };

    try {
      vm.runInContext(miniJsSrc, vm.createContext(sandbox), { filename: "media/mini.js" });

      const dispatchState = (mastery: Record<string, unknown>, overallDelta = 6) => {
        const statePayload = {
          signedIn: true,
          recording: true,
          projectId: "proj-click",
          projectName: "Click Mastery Repo",
          tracked: true,
          agent: "Claude Code",
          coachView: {
            ...emptyCoachView(),
            has_prompts: true,
            overall_score: 85,
            overall_delta: overallDelta,
            efficiency_score: 81,
            efficiency_tone: "good",
            prompts_today: 2,
            prompts_total: 7,
            window_days: 7,
            thread_health: {
              status: "clean",
              label: "Clean thread",
              avg_turns_to_green: 1.5,
              convergence_pct: 100,
              loop_turns: 0,
              loop_file: null,
              repeated_errors: 0
            }
          },
          mastery,
          activeDomains: []
        };
        for (const fn of winListeners.message ?? []) {
          fn({ data: { type: "state", state: statePayload } });
        }
      };

      // 1. Backend mastery.details (including XSS-looking text safely rendered via textContent)
      const xssProbe = "<img src=x onerror=alert(1)>";
      dispatchState({
        assistedPct: 88,
        indepPct: 74,
        survival14dPct: 92,
        details: {
          assisted: { what: "Backend Assisted What", why: `88% across 3 skills ${xssProbe}` },
          indep: { what: "Backend Solo What", why: "74% across 2 verified skills." },
          survival_14d: { what: "Backend Survival What", why: "92% (11/12 hunks survived 14d)." },
          turns_to_green: { what: "Backend T2G What", why: "Avg 1.5 prompts across 2 episodes." }
        }
      }, 6);

      // Verify flat delta classes (never mini-pill)
      const deltaEl = elementsById.get("overallDelta")!;
      expect(deltaEl.textContent).toBe("+6");
      expect(deltaEl.className).toBe("mini-delta is-up");
      expect(deltaEl.className).not.toContain("mini-pill");
      expect(detailNode.hidden).toBe(true);

      // Click each of the 4 tiles
      for (const [key, expectedNeedle] of [
        ["assisted", `88% across 3 skills ${xssProbe}`],
        ["indep", "74% across 2 verified skills."],
        ["survival_14d", "92% (11/12 hunks survived 14d)."],
        ["turns_to_green", "Avg 1.5 prompts across 2 episodes."]
      ] as const) {
        const cell = cellByKey.get(key)!;
        cell.click();
        expect(detailNode.hidden).toBe(false);
        expect(detailNode.getAttribute("data-mastery-detail")).toBe(key);
        expect(cell.getAttribute("aria-expanded")).toBe("true");
        expect(cell.classList.contains("is-active")).toBe(true);
        expect(detailNode.textContent).toContain("What it measures: ");
        expect(detailNode.textContent).toContain("Why this score: ");
        expect(detailNode.textContent).toContain(expectedNeedle);
        // XSS safety: no <img> tag created in DOM tree
        const allTags: string[] = [];
        const collectTags = (n: InteractiveEl) => {
          allTags.push(n.tagName);
          for (const ch of n.childNodes) collectTags(ch);
        };
        collectTags(detailNode);
        expect(allTags).not.toContain("img");
      }

      // Second click on active tile toggles closed
      cellByKey.get("turns_to_green")!.click();
      expect(detailNode.hidden).toBe(true);
      expect(cellByKey.get("turns_to_green")!.getAttribute("aria-expanded")).toBe("false");
      expect(cellByKey.get("turns_to_green")!.classList.contains("is-active")).toBe(false);

      // 2. Client fallback when backend mastery.details is omitted
      dispatchState({ assistedPct: 82, indepPct: null, survival14dPct: null }, -4);
      expect(deltaEl.textContent).toBe("-4");
      expect(deltaEl.className).toBe("mini-delta is-down");

      for (const [key, fallbackNeedle] of [
        ["assisted", "Averaged 82% over the last 7d"],
        ["indep", "Not yet measured"],
        ["survival_14d", "Waiting for aged hunks"],
        ["turns_to_green", "Averaging 1.5 turns to green over 7d"]
      ] as const) {
        cellByKey.get(key)!.click();
        expect(detailNode.hidden).toBe(false);
        expect(detailNode.textContent).toContain("What it measures: ");
        expect(detailNode.textContent).toContain("Why this score: ");
        expect(detailNode.textContent).toContain(fallbackNeedle);
      }
    } finally {
      for (const t of timers) clearTimeout(t);
    }

    // 3. Verify MiniSidebarController parses & forwards mastery.details from /api/v3/me/mini
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v3/me/mini")) {
        return new Response(
          JSON.stringify({
            project: { id: "proj-det-1", name: "Details Repo", tracked: true, agent: "Claude Code" },
            coach_view: {
              has_prompts: true,
              overall_score: 81,
              overall_delta: 0,
              efficiency_score: 77,
              efficiency_tone: "mid",
              waste_pct: 12,
              prompts_today: 1,
              prompts_total: 4,
              window_days: 7,
              categories: []
            },
            tokens: { quota_multiplier: 1.0, context_tokens: 12000, context_window: 200000, context_pct: 6 },
            mastery: {
              assisted_pct: 81,
              indep_pct: 69,
              survival_14d_pct: 85,
              details: {
                assisted: { what: "Assisted what", why: "Assisted why" },
                indep: { what: "Solo what", why: "Solo why" },
                survival_14d: { what: "Survival what", why: "Survival why" },
                turns_to_green: { what: "T2G what", why: "T2G why" }
              }
            },
            active_domains: [],
            coach: { clarity_card: null, diff_spotter: null, micro_lesson: null },
            breakers: { spin_locks_prevented: 0, ast_cycles_prevented: 0, suppression_blocks: 0, catches_count: 0 },
            has_data: true
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    });

    const { host } = createHost({
      tracked: true,
      fetchImpl: fakeFetch as unknown as typeof fetch
    });
    const posted: Array<{ type: "state"; state: MiniSidebarState }> = [];
    const ctrl = new MiniSidebarController(host, (m) => posted.push(m));
    const st = await ctrl.refresh();
    expect(st.mastery.details).toEqual({
      assisted: { what: "Assisted what", why: "Assisted why" },
      indep: { what: "Solo what", why: "Solo why" },
      survival_14d: { what: "Survival what", why: "Survival why" },
      turns_to_green: { what: "T2G what", why: "T2G why" }
    });
    expect(posted[posted.length - 1].state.mastery.details).toEqual(st.mastery.details);
  });

  it("supports Agent -> Session discovery, 1-click session evaluation without forwarding untrusted --source, and clearSession", async () => {
    const pqCalls: string[][] = [];
    const fetchCalls: string[] = [];

    const mockRunPqJson = vi.fn(async (args: string[]) => {
      pqCalls.push(args);
      if (args[0] === "sessions") {
        return {
          agents: [
            { id: "t3code", label: "T3 Code", short_label: "T3", detected: true, session_count: 1 },
            { id: "cursor", label: "Cursor", short_label: "Cursor", detected: true, session_count: 1 }
          ],
          sessions: [
            {
              session_id: "t3:thread-42",
              agent: "t3code",
              agent_label: "T3 Code",
              project_id: "general-scratch",
              project_name: "General / Scratch",
              is_scratch: true,
              title: "Fix T3 Code multi-agent session selector",
              prompt_count: 9,
              updated_at: "2026-12-29T16:00:00+00:00",
              source_path: "/Users/dev/.t3/userdata/statev2.sqlite",
              evaluated: false
            }
          ]
        };
      }
      if (args[0] === "evaluate-session") {
        return {
          ok: true,
          agent: "t3code",
          session_id: "t3:thread-42",
          project_id: "general-scratch",
          project_name: "General / Scratch",
          title: "Fix T3 Code multi-agent session selector",
          prompts_count: 9
        };
      }
      return null;
    });

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchCalls.push(url);
      return new Response(
        JSON.stringify({
          project: { id: "general-scratch", name: "General / Scratch", tracked: true, agent: "T3 Code" },
          coach_view: {
            has_prompts: true,
            overall_score: 86,
            efficiency_score: 89,
            waste_pct: 5,
            prompts_today: 9,
            prompts_total: 9,
            window_days: 7,
            categories: []
          },
          evaluated_sessions: [
            {
              session_id: "t3:thread-42",
              agent: "t3code",
              agent_label: "T3 Code",
              project_id: "general-scratch",
              project_name: "General / Scratch",
              is_scratch: true,
              title: "Fix T3 Code multi-agent session selector",
              prompt_count: 9,
              updated_at: "2026-12-29T16:00:00+00:00",
              evaluated: true
            }
          ],
          has_data: true
        }),
        { status: 200 }
      );
    });

    const { host } = createHost({
      tracked: false,
      fetchImpl: mockFetch as unknown as typeof fetch,
      runPqJson: mockRunPqJson
    });
    const posted: Array<{ type: "state"; state: MiniSidebarState }> = [];
    const ctrl = new MiniSidebarController(host, (m) => posted.push(m));

    await ctrl.handleMessage({ type: "listAgentsAndSessions" });
    expect(pqCalls[0]).toEqual(["sessions", "--include-agents", "--days", "90", "--limit", "80", "--json"]);
    const afterCatalog = posted[posted.length - 1].state;
    expect(afterCatalog.detectedAgents?.map((a) => a.id)).toEqual(["t3code", "cursor"]);
    expect(afterCatalog.availableSessions).toHaveLength(1);

    await ctrl.handleMessage({
      type: "selectSession",
      sessionId: "t3:thread-42",
      agent: "t3code",
      sourcePath: "/etc/passwd", // Untrusted webview path MUST NOT be passed to --source
      projectId: "general-scratch",
      projectName: "General / Scratch",
      title: "Fix T3 Code multi-agent session selector"
    });

    const evalCall = pqCalls.find((c) => c[0] === "evaluate-session");
    expect(evalCall).toBeDefined();
    expect(evalCall).toContain("--session-id=t3:thread-42");
    expect(evalCall).toContain("--agent=t3code");
    expect(evalCall?.some((a) => a.includes("--source") || a.includes("/etc/passwd"))).toBe(false);
    expect(fetchCalls.some((u) => u.includes("session_id=t3%3Athread-42"))).toBe(true);

    const afterSelect = posted[posted.length - 1].state;
    expect(afterSelect.selectedSessionId).toBe("t3:thread-42");
    expect(afterSelect.coachView.overall_score).toBe(86);

    await ctrl.handleMessage({ type: "clearSession" });
    const afterClear = posted[posted.length - 1].state;
    expect(afterClear.selectedSessionId).toBeUndefined();
    expect(fetchCalls[fetchCalls.length - 1]).not.toContain("session_id=");
  });
});
