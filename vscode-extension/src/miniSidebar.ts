import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { access, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import type { WorkingTreeSummary } from "./git";
import {
  gradeLocalDiffSpotter,
  shouldTriggerClarityCard,
  synthesizeLocalClarityCard,
  synthesizeLocalDiffSpotter
} from "./hudPanel";
import type { RawDiagnostic } from "./lspBridge";
import type {
  ClarityCardData,
  DiffSpotterGrade,
  DiffSpotterLine,
  DiffSpotterProbe,
  QuotaStatsSnapshot,
  SuppressionAlert,
  SymbolAnchor
} from "./types";
import { isSafeEndpoint } from "./uploader";

export interface MiniDomainChip {
  pack_id: string;
  name: string;
  status: string;
  gap_count: number;
}

export interface MiniMicroLessonData {
  id: string;
  title: string;
  filePath: string;
  lineStart?: number;
  anchor: string;
  why: string;
  oneLineTest: string;
  status: string;
  source: "remote" | "local";
}

export interface MiniTokensState {
  quotaMultiplier: number;
  contextTokens: number;
  contextWindow: number;
  contextPct: number;
  kvCacheHitPct: number;
  pqRunTokensSaved: number;
  pqRunRuns: number;
  netTokenRoi: number;
  evalOverheadPct: number;
}

export type MiniMasteryKey = "assisted" | "indep" | "survival_14d" | "turns_to_green";

export interface MiniMasteryDetail {
  what: string;
  why: string;
}

export interface MiniMasteryState {
  assistedPct: number | null;
  indepPct: number | null;
  survival14dPct: number | null;
  details?: Partial<Record<MiniMasteryKey, MiniMasteryDetail>>;
}

export interface MiniBreakersState {
  spinLocksPrevented: number;
  astCyclesPrevented: number;
  suppressionBlocks: number;
  catchesCount: number;
}

export type MiniArtifactStatus = "unread" | "completed" | "dismissed";

export interface MiniClarityCardData extends ClarityCardData {
  status?: MiniArtifactStatus;
}

export interface MiniDiffSpotterProbe extends DiffSpotterProbe {
  status?: MiniArtifactStatus;
  passed?: boolean | null;
  user_answer?: Record<string, unknown> | null;
}

export type MiniCoachTone = "good" | "mid" | "low" | "none";

export interface MiniCoachCategory {
  key: string;
  label: string;
  score: number | null;
  tone: MiniCoachTone;
  reason: string;
}

export type MiniCoachVerdictKind = "ok" | "good" | "bad";

export interface MiniCoachVerdict {
  kind: MiniCoachVerdictKind;
  text: string;
}

export interface MiniCoachLastPrompt {
  turn_score: number | null;
  turn_good: boolean;
  prompt_snippet: string;
  verdicts: MiniCoachVerdict[];
  rewrite_label: string;
  rewrite_text: string;
  estimated_waste_tokens?: number;
  waste_label?: string;
  file_anchor?: string;
  domain_label?: string;
}

export interface MiniCoachNextFocus {
  category_key?: string | null;
  category_label: string;
  score: number | null;
  text: string;
}

export type MiniThreadHealthStatus = "clean" | "watch" | "polluted" | "idle";

export interface MiniThreadHealth {
  status: MiniThreadHealthStatus;
  label: string;
  avg_turns_to_green: number | null;
  convergence_pct: number | null;
  loop_turns: number;
  loop_file: string | null;
  repeated_errors: number;
  context_pct: number | null;
  alert: string;
  action_cmd: string;
}

export interface MiniCoachViewState {
  overall_score: number | null;
  overall_delta: number | null;
  efficiency_score: number | null;
  efficiency_tone: MiniCoachTone;
  waste_pct: number;
  estimated_waste_tokens: number;
  observed_tokens: number;
  kv_cache_hit_pct: number | null;
  tokens_saved: number;
  quota_multiplier: number;
  prompts_today: number;
  prompts_total: number;
  window_days?: number;
  has_prompts: boolean;
  categories: MiniCoachCategory[];
  last_prompt: MiniCoachLastPrompt | null;
  next_focus: MiniCoachNextFocus | null;
  thread_health?: MiniThreadHealth | null;
  source: "remote" | "local";
}

export interface MiniAgentInfo {
  id: string;
  label: string;
  short_label?: string;
  detected: boolean;
  session_count: number;
  plugin_ui?: string;
}

export interface MiniSessionItem {
  session_id: string;
  agent: string;
  agent_label: string;
  project_id: string;
  project_name: string;
  is_scratch?: boolean;
  title: string;
  prompt_count: number;
  updated_at: string;
  source_path?: string;
  evaluated?: boolean;
}

export interface MiniSidebarState {
  signedIn: boolean;
  recording: boolean;
  email?: string;
  projectId: string;
  projectName: string;
  tracked: boolean;
  branch?: string;
  agent: string;
  selectedSessionId?: string;
  selectedSessionTitle?: string;
  detectedAgents?: MiniAgentInfo[];
  availableSessions?: MiniSessionItem[];
  coachView: MiniCoachViewState;
  tokens: MiniTokensState;
  mastery: MiniMasteryState;
  activeDomains: MiniDomainChip[];
  clarityCard: MiniClarityCardData | null;
  diffSpotter: MiniDiffSpotterProbe | null;
  probeGrade: DiffSpotterGrade | null;
  microLesson: MiniMicroLessonData | null;
  breakers: MiniBreakersState;
  hasData: boolean;
  notice: { tone: "info" | "success" | "warn" | "error"; text: string } | null;
}

export interface ProjectTrackingRecord {
  project_id: string;
  name: string;
  path: string;
  enabled: boolean;
  import_history: boolean;
  updated_at: string;
}

export interface MiniWebviewLike {
  cspSource: string;
  html: string;
  postMessage(message: unknown): Thenable<boolean> | Promise<boolean> | void;
  onDidReceiveMessage(listener: (message: unknown) => void): { dispose(): void };
}

export interface MiniWebviewViewLike {
  webview: MiniWebviewLike;
  visible?: boolean;
  onDidDispose(listener: () => void): { dispose(): void };
  onDidChangeVisibility?(listener: () => void): { dispose(): void };
}

export interface MiniSidebarHostPort {
  getAuthState(): { signedIn: boolean; recording: boolean; email?: string; serverUrl: string; accessToken?: string };
  getProject(): { id: string; name: string } | undefined;
  getWorkspaceRoot(): string;
  getShowClarityCards(): boolean;
  getClarityCardMinLines(): number;
  getStats(): Promise<QuotaStatsSnapshot>;
  getWorkingTreeSummary(): Promise<WorkingTreeSummary | null>;
  getSymbolAnchors(): SymbolAnchor[];
  getCurrentDiagnostics(): RawDiagnostic[];
  getSuppressionAlerts(): SuppressionAlert[];
  recordMicroProbeAnswered(probe: DiffSpotterProbe, grade: DiffSpotterGrade): Promise<void>;
  openDashboard?(projectId?: string): void;
  openHud(): void;
  openFileAtLine(filePath: string, line: number): Promise<void>;
  signIn(): void;
  copyText?: (text: string) => Promise<void> | void;
  onTrackingChanged?: (enabled: boolean) => void;
  homeDir?: string;
  fetchImpl?: typeof fetch;
  runPqJson?: (args: string[]) => Promise<Record<string, unknown> | null>;
}

function asObj(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlUriAttr(value: string): string {
  return escapeHtmlAttr(value.replace(/\s+/g, (ws) => encodeURIComponent(ws)));
}

function isPathInsideDir(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function assertSafeLocalTarget(rootDir: string, targetPath: string): void {
  const resolvedRoot = realpathSync(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, path.relative(rootDir, targetPath));
  if (!isPathInsideDir(resolvedRoot, resolvedTarget)) {
    throw new Error("Target path escapes allowed directory");
  }
  const relParts = path.relative(resolvedRoot, resolvedTarget).split(path.sep).filter(Boolean);
  let cursor = resolvedRoot;
  for (const part of relParts) {
    cursor = path.join(cursor, part);
    try {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to traverse symbolic link: ${part}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        break;
      }
      throw err;
    }
  }
}

/**
 * Reads local project opt-in tracking state from `<workspaceRoot>/.promptyq/disabled`,
 * `<workspaceRoot>/.promptyq/enabled`, or `~/.promptyq/projects.json`.
 * Returns `null` when no explicit local choice exists yet.
 */
export async function readLocalProjectTracking(
  workspaceRoot: string,
  projectId: string,
  homeDir: string = homedir()
): Promise<boolean | null> {
  if (workspaceRoot) {
    const disabledPath = path.join(workspaceRoot, ".promptyq", "disabled");
    try {
      await access(disabledPath);
      return false;
    } catch {
      // No disabled marker present.
    }

    const enabledPath = path.join(workspaceRoot, ".promptyq", "enabled");
    try {
      const raw = await readFile(enabledPath, "utf8");
      const trimmed = raw.trim();
      const lower = trimmed.toLowerCase();
      if (trimmed === "0" || lower === "false") {
        return false;
      }
      if (trimmed === "1" || lower === "true" || trimmed === "") {
        return true;
      }
      try {
        const parsed = asObj(JSON.parse(trimmed));
        if (parsed && parsed.enabled === false) {
          return false;
        }
      } catch {
        // Non-JSON marker file (e.g. plain text or `pq enable --marker`) -> treat presence as enabled.
      }
      return true;
    } catch {
      // No workspace marker file yet.
    }
  }

  if (projectId) {
    const registryPath = path.join(homeDir, ".promptyq", "projects.json");
    try {
      const raw = await readFile(registryPath, "utf8");
      const parsed = asObj(JSON.parse(raw));
      const projects = asObj(parsed?.projects);
      const entry = projects ? asObj(projects[projectId]) : null;
      if (entry && typeof entry.enabled === "boolean") {
        return entry.enabled;
      }
    } catch {
      // Missing or invalid projects.json.
    }
  }

  return null;
}

/**
 * Evaluates whether passive IDE capture is allowed for a workspace project, matching
 * Python `pq_projects.is_project_enabled()` semantics:
 *  - Returns `true` when `PROMPTYQ_TRACK_ALL=1` or `readLocalProjectTracking` returns `true`
 *  - Returns `false` when explicitly paused/disabled (`.promptyq/disabled` or `projects.json` `enabled: false`)
 *  - When no explicit decision exists (`null`), returns `true` ONLY if `~/.promptyq/projects.json`
 *    does not exist yet (pre-init) or explicitly has `opt_in_only: false`.
 */
export async function isWorkspaceProjectTracked(
  workspaceRoot: string,
  projectId: string,
  homeDir: string = homedir()
): Promise<boolean> {
  if (process.env.PROMPTYQ_TRACK_ALL === "1") {
    return true;
  }

  const tracked = await readLocalProjectTracking(workspaceRoot, projectId, homeDir);
  if (tracked === true) {
    return true;
  }
  if (tracked === false) {
    // Workspace markers always take precedence over pre-init registry entries.
    if (workspaceRoot) {
      for (const marker of ["disabled", "enabled"]) {
        try {
          await access(path.join(workspaceRoot, ".promptyq", marker));
          return false;
        } catch {
          // Marker absent.
        }
      }
    }
    try {
      const raw = await readFile(path.join(homeDir, ".promptyq", "projects.json"), "utf8");
      const parsed = asObj(JSON.parse(raw));
      if (parsed && parsed.opt_in_only === false) {
        const projects = asObj(parsed.projects);
        const entry = projectId && projects ? asObj(projects[projectId]) : null;
        if (entry?.detected_only === true) {
          return true;
        }
      }
    } catch {
      // Fall through to false.
    }
    return false;
  }

  // tracked === null: allow when no ~/.promptyq/projects.json exists yet (pre-init) or opt_in_only === false.
  const registryPath = path.join(homeDir, ".promptyq", "projects.json");
  try {
    const raw = await readFile(registryPath, "utf8");
    const parsed = asObj(JSON.parse(raw));
    return parsed?.opt_in_only === false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return true;
    }
    return false;
  }
}

/**
 * Persists per-project opt-in tracking state locally into BOTH:
 *  1. `<workspaceRoot>/.promptyq/enabled` (when enabled) or `<workspaceRoot>/.promptyq/disabled` (when paused),
 *     removing the opposite marker so Python `pq_projects.is_project_enabled()` stays strictly in sync.
 *  2. `~/.promptyq/projects.json` (preserving existing keys, updating `active_project_id`, and clearing stale `disabled_at`).
 */
export async function writeLocalProjectTracking(options: {
  workspaceRoot: string;
  projectId: string;
  projectName: string;
  enabled: boolean;
  importHistory?: boolean;
  homeDir?: string;
}): Promise<ProjectTrackingRecord> {
  const nowIso = new Date().toISOString();
  const record: ProjectTrackingRecord = {
    project_id: options.projectId,
    name: options.projectName || options.projectId,
    path: options.workspaceRoot,
    enabled: Boolean(options.enabled),
    import_history: Boolean(options.importHistory),
    updated_at: nowIso
  };

  if (options.workspaceRoot) {
    try {
      const wsPqDir = path.join(options.workspaceRoot, ".promptyq");
      const enabledMarkerPath = path.join(wsPqDir, "enabled");
      const disabledMarkerPath = path.join(wsPqDir, "disabled");
      assertSafeLocalTarget(options.workspaceRoot, enabledMarkerPath);
      assertSafeLocalTarget(options.workspaceRoot, disabledMarkerPath);
      await mkdir(wsPqDir, { recursive: true, mode: 0o700 });
      if (record.enabled) {
        try {
          await unlink(disabledMarkerPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw err;
          }
        }
        const enabledPayload = {
          project_id: record.project_id,
          name: record.name,
          enabled: true,
          enabled_at: nowIso
        };
        await writeFile(enabledMarkerPath, `${JSON.stringify(enabledPayload, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600
        });
      } else {
        try {
          await unlink(enabledMarkerPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw err;
          }
        }
        const disabledPayload = {
          project_id: record.project_id,
          name: record.name,
          enabled: false,
          disabled_at: nowIso
        };
        await writeFile(disabledMarkerPath, `${JSON.stringify(disabledPayload, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600
        });
      }
    } catch {
      // Workspace may be read-only or contain unsafe symlinks; continue writing ~/.promptyq/projects.json.
    }
  }

  const baseHome = options.homeDir ?? homedir();
  const pqDir = path.join(baseHome, ".promptyq");
  const registryPath = path.join(pqDir, "projects.json");
  try {
    await mkdir(pqDir, { recursive: true, mode: 0o700 });
    let doc: Record<string, unknown> = {};
    try {
      const raw = await readFile(registryPath, "utf8");
      const parsed = asObj(JSON.parse(raw));
      if (parsed) {
        doc = { ...parsed };
      }
    } catch {
      // Start fresh registry if absent or unreadable.
    }
    const existingProjects = asObj(doc.projects) ? { ...(doc.projects as Record<string, unknown>) } : {};
    const prevEntry = asObj(existingProjects[options.projectId]) ?? {};
    const nextEntry: Record<string, unknown> = {
      ...prevEntry,
      id: options.projectId,
      project_id: options.projectId,
      name: record.name,
      path: options.workspaceRoot,
      enabled: record.enabled,
      enabled_at: record.enabled ? nowIso : (prevEntry.enabled_at ?? null),
      last_seen_at: nowIso,
      last_agent: typeof prevEntry.last_agent === "string" && prevEntry.last_agent ? prevEntry.last_agent : "passive_ide",
      import_history: record.import_history,
      detected_only: false,
      updated_at: nowIso
    };
    if (record.enabled) {
      delete nextEntry.disabled_at;
    } else {
      nextEntry.disabled_at = nowIso;
    }
    existingProjects[options.projectId] = nextEntry;
    if (typeof doc.opt_in_only !== "boolean" || doc.initialized === false) {
      doc.opt_in_only = true;
    }
    doc.initialized = true;
    doc.projects = existingProjects;
    doc.active_project_id = options.projectId;
    doc.updated_at = nowIso;
    const tmpPath = path.join(pqDir, `.projects.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    await writeFile(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, registryPath);
  } catch {
    // Non-fatal if home directory is not writable in sandboxed environments.
  }

  return record;
}

/**
 * Generates the Collapsible Mini-Sidebar Webview HTML with a strict nonce-based CSP,
 * HTML attribute escaping, zero inline scripts, and zero inline event handlers.
 * Aligned 1-to-1 with PromptyQ Mini.app's zero-clutter Prompt & SE Coach layout.
 */
export function miniHtml(cspSource: string, scriptUri: string, styleUri: string): string {
  const nonce = randomBytes(16).toString("base64");
  const safeCspSource = escapeHtmlAttr(cspSource).replace(/=/g, "&#61;");
  const safeStyleUri = escapeHtmlUriAttr(styleUri);
  const safeScriptUri = escapeHtmlUriAttr(scriptUri);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${safeCspSource}; img-src ${safeCspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>PromptyQ Coach</title>
  <link rel="stylesheet" href="${safeStyleUri}">
</head>
<body>
  <div id="miniRoot" class="mini-shell" role="application" aria-label="PromptyQ Mini Sidebar">
    <header class="mini-header">
      <span class="mini-mark" aria-hidden="true"><svg viewBox="0 0 40 40" width="16" height="16" fill="none" aria-hidden="true"><rect x="6" y="6" width="28" height="28" rx="8.5" stroke="currentColor" stroke-width="3.4"/><path d="M21 21L32.5 32.5" stroke="var(--pq-neutral-bar, #5D92DC)" stroke-width="3.6" stroke-linecap="square"/><circle cx="15.5" cy="15.5" r="2.3" fill="var(--pq-good, #4EA885)"/></svg></span>
      <div class="mini-title-wrap">
        <div class="mini-title-row">
          <div id="projectTitle" class="mini-project-name">Workspace</div>
          <span id="liveDot" class="mini-live-dot" title="Tracking active" aria-hidden="true" hidden></span>
        </div>
        <div id="projectSub" class="mini-project-sub">Passive IDE · 0 prompts today</div>
      </div>
      <div class="mini-head-actions">
        <button id="sessionsToggleBtn" type="button" class="mini-icon-btn" title="Select Agent &amp; Session" aria-label="Select Agent and Session" aria-expanded="false">▾</button>
        <button id="refreshBtn" type="button" class="mini-icon-btn" title="Refresh &amp; re-score now" aria-label="Refresh">↻</button>
      </div>
    </header>

    <section id="sessionPickerDrawer" class="mini-session-drawer" aria-label="Select coding agent and session" hidden>
      <div class="mini-row-between">
        <span class="mini-section-title">Agents &amp; Sessions</span>
        <button id="rescanSessionsBtn" type="button" class="mini-btn mini-btn-xs" title="Rescan local agents">Rescan</button>
      </div>
      <div id="agentChipsRow" class="mini-agent-chips" role="tablist" aria-label="Detected agents"></div>
      <div id="sessionsList" class="mini-sessions-list"></div>
      <button id="clearSessionBtn" type="button" class="mini-btn mini-btn-xs mini-btn-block" hidden>Back to workspace 14d view</button>
    </section>

    <div id="noticeBar" class="mini-notice" role="status" hidden></div>

    <section id="optInView" class="mini-optin" hidden>
      <div class="mini-row-between">
        <span class="mini-pill mini-pill-warn">Paused / Untracked</span>
        <span id="optInAgent" class="mini-pill">Passive IDE</span>
      </div>
      <h2 id="optInHeading" class="mini-optin-title">Activate PromptyQ for this workspace?</h2>
      <p class="mini-copy">
        Get live prompt &amp; software engineering coaching for this repository. Other repos stay untouched until you opt in.
      </p>
      <label class="mini-checkbox">
        <input id="importHistoryChk" type="checkbox">
        <span>Also import past transcripts</span>
      </label>
      <button id="activateBtn" type="button" class="mini-btn mini-btn-primary mini-btn-block">Activate This Project</button>
      <button id="optInSignInBtn" type="button" class="mini-btn mini-btn-block" hidden>Sign In for Live Coaching</button>
    </section>

    <main id="trackedView" class="mini-body" hidden>
      <section class="mini-hero-grid" aria-label="Craft score and token efficiency">
        <div class="mini-hero-box is-craft">
          <div class="mini-hero-box-head">
            <span class="mini-section-title">Craft Score</span>
            <span id="overallDelta" class="mini-delta" hidden></span>
          </div>
          <div class="mini-score-readout">
            <span id="overallScoreValue" class="mini-score-num">—</span>
            <span id="overallScoreDenom" class="mini-score-denom">/100</span>
          </div>
          <span id="craftCaption" class="mini-hero-caption">0 today · 7d</span>
        </div>

        <div class="mini-hero-box is-eff">
          <div class="mini-hero-box-head">
            <span class="mini-section-title">Efficiency</span>
          </div>
          <div class="mini-score-readout">
            <span id="effScoreValue" class="mini-score-num">—</span>
            <span id="effScoreDenom" class="mini-score-denom">/100</span>
          </div>
          <span id="effCaption" class="mini-hero-caption">Observed live</span>
        </div>
      </section>
      <p id="overallEmptyHint" class="mini-hint" hidden></p>

      <section id="threadHealthBanner" class="mini-thread-alert" role="status" aria-label="Context health alert" hidden>
        <div class="mini-thread-alert-head">
          <span id="threadHealthLabel" class="mini-thread-alert-label">Context drifting</span>
          <button id="copyCompactBtn" type="button" class="mini-thread-copy-btn" hidden>Copy /compact</button>
        </div>
        <p id="threadHealthAlert" class="mini-thread-alert-body"></p>
      </section>

      <section class="mini-card" aria-label="5 Unified quantified scores">
        <div class="mini-card-head">
          <span class="mini-section-title">Core Habits</span>
          <span class="mini-card-hint">Tap row for why</span>
        </div>
        <div id="categoriesList" class="mini-cat-list"></div>
      </section>

      <section id="projectMasteryCard" class="mini-card" aria-label="Project Mastery and Active Domains">
        <div class="mini-card-head">
          <span class="mini-section-title">Project Mastery</span>
          <span class="mini-card-hint" title="Rolling 7-day window — click any metric for details">Click for why · 7d</span>
        </div>
        <div class="mini-mastery-grid">
          <button type="button" class="mini-mastery-cell" data-mastery-key="assisted" aria-expanded="false" title="Shipping quality with AI assistance across this project.">
            <div class="mini-mastery-top">
              <span class="mini-mastery-label">AI-Assisted</span>
              <span class="mini-mastery-chev" aria-hidden="true">›</span>
            </div>
            <span id="masteryAssistedVal" class="mini-mastery-val tone-none">—</span>
            <div class="mini-track mini-track-xs"><div id="masteryAssistedFill" class="mini-fill tone-none"></div></div>
          </button>
          <button type="button" class="mini-mastery-cell" data-mastery-key="indep" aria-expanded="false" title="Unlocks after verified diff reviews, explicit constraints, or spotters — never guessed.">
            <div class="mini-mastery-top">
              <span class="mini-mastery-label">Verified Solo</span>
              <span class="mini-mastery-chev" aria-hidden="true">›</span>
            </div>
            <span id="masteryIndepVal" class="mini-mastery-val tone-none">—</span>
            <div class="mini-track mini-track-xs"><div id="masteryIndepFill" class="mini-fill tone-none"></div></div>
          </button>
          <button type="button" class="mini-mastery-cell" data-mastery-key="survival_14d" aria-expanded="false" title="Tracks AI-authored lines surviving 7–14 days of edits; populates once hunks age 7+ days.">
            <div class="mini-mastery-top">
              <span class="mini-mastery-label">14d Survival</span>
              <span class="mini-mastery-chev" aria-hidden="true">›</span>
            </div>
            <span id="masterySurvivalVal" class="mini-mastery-val tone-none">—</span>
            <div class="mini-track mini-track-xs"><div id="masterySurvivalFill" class="mini-fill tone-none"></div></div>
          </button>
          <button type="button" class="mini-mastery-cell" data-mastery-key="turns_to_green" aria-expanded="false" title="Average prompts until a passing test run (pytest, vitest, cargo test, go test).">
            <div class="mini-mastery-top">
              <span class="mini-mastery-label">Turns to Green</span>
              <span class="mini-mastery-chev" aria-hidden="true">›</span>
            </div>
            <span id="masteryTurnsVal" class="mini-mastery-val tone-none">—</span>
            <div class="mini-track mini-track-xs"><div id="masteryTurnsFill" class="mini-fill tone-none"></div></div>
          </button>
        </div>
        <div id="mastery-detail" class="mini-mastery-detail" hidden></div>
        <div id="activeDomainsWrap" class="mini-domains-wrap">
          <div id="activeDomainsList" class="mini-domains-list" hidden></div>
          <p id="activeDomainsEmpty" class="mini-domains-empty">Active domains appear as code is edited.</p>
        </div>
      </section>
    </main>

    <footer id="miniFooter" class="mini-footer">
      <div class="mini-footer-left">
        <button id="pauseBtn" type="button" class="mini-btn mini-btn-xs mini-btn-ghost" hidden>Pause Repo</button>
        <button id="signInBtn" type="button" class="mini-btn mini-btn-xs mini-btn-ghost" hidden>Sign In</button>
      </div>
    </footer>
  </div>
  <script nonce="${nonce}" src="${safeScriptUri}"></script>
</body>
</html>`;
}

function parseArtifactStatus(raw: unknown): MiniArtifactStatus {
  const normalized = String(raw ?? "unread").trim().toLowerCase();
  if (normalized === "completed" || normalized === "dismissed") {
    return normalized;
  }
  return "unread";
}

function parsePassedFlag(raw: unknown): boolean | null {
  if (typeof raw === "boolean") {
    return raw;
  }
  if (raw === 1) {
    return true;
  }
  if (raw === 0) {
    return false;
  }
  return null;
}

function parseUserAnswer(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string" && raw.trim()) {
    try {
      return asObj(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return asObj(raw);
}

export function parseRemoteClarityCard(raw: unknown): MiniClarityCardData | null {
  const item = asObj(raw);
  if (!item) return null;
  const payload = asObj(item.payload) ?? {};
  const id = String(item.id ?? "");
  if (!id) return null;
  const risksRaw = Array.isArray(payload.hidden_assumptions_risks) ? payload.hidden_assumptions_risks : [];
  const risks = risksRaw.map((r) => String(r)).filter(Boolean);
  return {
    id,
    title: String(item.title ?? "Diff Clarity Card"),
    filePath: String(item.file_path ?? payload.file_path ?? ""),
    lineStart: Number(item.line_start ?? payload.line_start ?? 1) || 1,
    lineEnd: Number(item.line_end ?? payload.line_end ?? 1) || 1,
    changedLines: Number(payload.changed_lines ?? 0) || 0,
    filesCount: Number(payload.files_count ?? 1) || 1,
    whatChanged: String(payload.what_changed ?? ""),
    hiddenAssumptionsRisks: risks,
    oneThingToCheck: String(payload.one_thing_to_check ?? ""),
    status: parseArtifactStatus(item.status),
    source: "remote"
  };
}

export function parseRemoteSpotter(raw: unknown): MiniDiffSpotterProbe | null {
  const item = asObj(raw);
  if (!item) return null;
  const payload = asObj(item.payload) ?? {};
  const id = String(item.id ?? "");
  const linesRaw = Array.isArray(payload.lines) ? payload.lines : [];
  const lines: DiffSpotterLine[] = [];
  for (const row of linesRaw) {
    const obj = asObj(row);
    if (!obj) continue;
    const lineNo = Number(obj.line_no);
    if (Number.isFinite(lineNo)) {
      lines.push({ line_no: lineNo, code: String(obj.code ?? "") });
    }
  }
  if (!id || lines.length === 0) return null;
  const accepted = Array.isArray(payload.accepted_lines)
    ? payload.accepted_lines.map(Number).filter(Number.isFinite)
    : undefined;
  return {
    id,
    title: String(item.title ?? "15s Diff Spotter"),
    skillKey: String(item.skill_key ?? ""),
    filePath: String(item.file_path ?? payload.file_path ?? ""),
    lineStart: Number(item.line_start ?? lines[0].line_no) || lines[0].line_no,
    lineEnd: Number(item.line_end ?? lines[lines.length - 1].line_no) || lines[lines.length - 1].line_no,
    estimatedSeconds: Number(payload.estimated_seconds ?? 15) || 15,
    prompt: String(payload.prompt ?? "Click the line carrying the highest invariant risk:"),
    lines,
    targetLineNo: typeof payload.target_line_no === "number" ? payload.target_line_no : accepted?.[0],
    acceptedLines: accepted,
    explanation: String(payload.explanation ?? ""),
    remediation: String(payload.remediation ?? ""),
    status: parseArtifactStatus(item.status),
    passed: parsePassedFlag(item.passed),
    user_answer: parseUserAnswer(item.user_answer),
    source: "remote"
  };
}

function reconstructRemoteProbeGrade(probe: MiniDiffSpotterProbe): DiffSpotterGrade | null {
  if (probe.status !== "completed") {
    return null;
  }
  const ans = probe.user_answer ?? {};
  const gradeObj = asObj(ans.grade) ?? {};
  const selectedCandidate = Number(ans.selected_line ?? gradeObj.selected_line);
  const targetCandidate = Number(gradeObj.target_line_no ?? probe.targetLineNo ?? probe.acceptedLines?.[0]);
  const selectedLine = Number.isFinite(selectedCandidate)
    ? selectedCandidate
    : (Number.isFinite(targetCandidate) ? targetCandidate : probe.lineStart);
  const targetLineNo = Number.isFinite(targetCandidate) ? targetCandidate : selectedLine;
  const passed =
    typeof probe.passed === "boolean"
      ? probe.passed
      : typeof gradeObj.passed === "boolean"
        ? gradeObj.passed
        : false;
  const explanation = String(gradeObj.explanation ?? probe.explanation ?? "");
  const remediation = String(gradeObj.remediation ?? probe.remediation ?? "");
  const feedback = String(
    gradeObj.feedback ??
    (explanation || (passed ? "Spot on!" : "Review the highlighted line."))
  );
  return {
    probeId: probe.id,
    passed,
    selectedLine,
    targetLineNo,
    feedback,
    explanation,
    remediation
  };
}

function parseRemoteLesson(raw: unknown): MiniMicroLessonData | null {
  const item = asObj(raw);
  if (!item) return null;
  const id = String(item.id ?? "");
  if (!id) return null;
  const payload = asObj(item.payload) ?? {};
  const filePath = String(item.file_path ?? payload.file_path ?? "");
  const lineStart = typeof item.line_start === "number" ? item.line_start : undefined;
  const anchor = String(payload.anchor ?? (filePath ? `${filePath}${lineStart ? `:${lineStart}` : ""}` : ""));
  return {
    id,
    title: String(item.title ?? "60s Micro-Lesson"),
    filePath,
    lineStart,
    anchor,
    why: String(payload.why_it_matters ?? payload.mental_model ?? payload.socratic_question ?? ""),
    oneLineTest: String(payload.one_line_test ?? ""),
    status: String(item.status ?? "unread"),
    source: "remote"
  };
}

const DEFAULT_COACH_CATEGORIES: ReadonlyArray<{ key: string; label: string }> = [
  { key: "prompt_clarity", label: "Prompt Clarity" },
  { key: "plan_scope", label: "Plan & Scope" },
  { key: "testing_debug", label: "Testing & Debug" },
  { key: "security_quality", label: "Security & Quality" },
  { key: "token_context", label: "Token & Context" }
];

function parseFiniteScore(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return null;
  }
  return Math.round(Math.max(0, Math.min(100, raw)));
}

function parseFinitePct(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return null;
  }
  return Math.round(Math.max(0, Math.min(100, raw)) * 10) / 10;
}

function parsePositiveFloat(raw: unknown, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return fallback;
  }
  return Math.round(raw * 100) / 100;
}

function parseFiniteDelta(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return null;
  }
  return Math.round(raw);
}

function parseNonNegInt(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return 0;
  }
  return Math.max(0, Math.round(raw));
}

function parseNonNegTenth(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    return null;
  }
  return Math.round(raw * 10) / 10;
}

function parseRemoteThreadHealth(raw: unknown): MiniThreadHealth | null {
  const obj = asObj(raw);
  if (!obj) {
    return null;
  }
  const rawStatus = String(obj.status ?? "").trim().toLowerCase();
  const status: MiniThreadHealthStatus =
    rawStatus === "clean" || rawStatus === "watch" || rawStatus === "polluted" || rawStatus === "idle"
      ? rawStatus
      : "idle";
  const defaultLabel =
    status === "polluted"
      ? "Context polluted"
      : status === "watch"
        ? "Context drifting"
        : status === "clean"
          ? "Clean thread"
          : "Waiting for session";
  const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : defaultLabel;
  const loopFile = typeof obj.loop_file === "string" && obj.loop_file.trim() ? obj.loop_file.trim() : null;
  const alert = typeof obj.alert === "string" ? obj.alert.trim() : "";
  const actionCmd = typeof obj.action_cmd === "string" ? obj.action_cmd.trim() : "";
  return {
    status,
    label,
    avg_turns_to_green: parseNonNegTenth(obj.avg_turns_to_green),
    convergence_pct: parseFiniteScore(obj.convergence_pct),
    loop_turns: parseNonNegInt(obj.loop_turns),
    loop_file: loopFile,
    repeated_errors: parseNonNegInt(obj.repeated_errors),
    context_pct: parseFinitePct(obj.context_pct),
    alert,
    action_cmd: actionCmd
  };
}

function parseCoachTone(raw: unknown, score: number | null): MiniCoachTone {
  const normalized = String(raw ?? "").trim().toLowerCase();
  if (normalized === "good" || normalized === "ok" || normalized === "high") {
    return "good";
  }
  if (normalized === "mid" || normalized === "warn" || normalized === "medium" || normalized === "moderate") {
    return "mid";
  }
  if (normalized === "low" || normalized === "bad" || normalized === "err" || normalized === "poor") {
    return "low";
  }
  if (normalized === "none" || normalized === "empty" || normalized === "neutral" || normalized === "na") {
    return "none";
  }
  if (score === null) {
    return "none";
  }
  if (score >= 80) {
    return "good";
  }
  if (score >= 65) {
    return "mid";
  }
  return "low";
}

function formatCompactTokens(n: number): string {
  const num = Math.max(0, Math.round(n));
  if (num >= 1_000_000) {
    return `${(num / 1_000_000).toFixed(2).replace(/\.00$/, "")}M`;
  }
  if (num >= 1_000) {
    return `${(num / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(num);
}

/**
 * Clean offline / empty Unified Craft & Efficiency Coach state with explicit `null` scores — never fakes numbers.
 */
export function emptyCoachView(): MiniCoachViewState {
  return {
    overall_score: null,
    overall_delta: null,
    efficiency_score: null,
    efficiency_tone: "none",
    waste_pct: 0,
    estimated_waste_tokens: 0,
    observed_tokens: 0,
    kv_cache_hit_pct: null,
    tokens_saved: 0,
    quota_multiplier: 1.0,
    prompts_today: 0,
    prompts_total: 0,
    window_days: 7,
    has_prompts: false,
    categories: DEFAULT_COACH_CATEGORIES.map((c) => ({
      key: c.key,
      label: c.label,
      score: null,
      tone: "none",
      reason: ""
    })),
    last_prompt: null,
    next_focus: null,
    thread_health: null,
    source: "local"
  };
}

/**
 * Extracts and validates `coach_view` from a `/api/v3/me/mini` or `/api/v3/me/mini/refresh`
 * response body (or from a `coach_view` object passed directly). Returns `null` when absent.
 */
export function parseRemoteCoachView(body: unknown): MiniCoachViewState | null {
  const root = asObj(body);
  if (!root) {
    return null;
  }
  const nested = asObj(root.coach_view);
  const src =
    nested ??
    ("categories" in root ||
    "overall_score" in root ||
    "efficiency_score" in root ||
    "last_prompt" in root ||
    "next_focus" in root ||
    "thread_health" in root ||
    "prompts_today" in root ||
    "has_prompts" in root
      ? root
      : null);
  if (!src) {
    return null;
  }

  const tokenEff = asObj(root.token_efficiency);
  const remoteTokens = asObj(root.tokens);

  const overallScore = parseFiniteScore(src.overall_score);
  const overallDelta = parseFiniteDelta(src.overall_delta);
  const efficiencyScore = parseFiniteScore(src.efficiency_score ?? tokenEff?.efficiency_score);
  const efficiencyTone = parseCoachTone(src.efficiency_tone ?? tokenEff?.efficiency_tone, efficiencyScore);
  const wastePct = parseFiniteScore(src.waste_pct ?? tokenEff?.waste_pct) ?? 0;
  const estimatedWasteTokens = parseNonNegInt(src.estimated_waste_tokens ?? tokenEff?.estimated_waste_tokens);
  const observedTokens = parseNonNegInt(
    src.observed_tokens ?? tokenEff?.observed_tokens ?? remoteTokens?.context_tokens
  );
  const kvCacheRaw =
    src.kv_cache_hit_pct !== undefined
      ? src.kv_cache_hit_pct
      : tokenEff?.kv_cache_hit_pct !== undefined
        ? tokenEff.kv_cache_hit_pct
        : remoteTokens?.kv_cache_hit_pct;
  const kvCacheHitPct = parseFinitePct(kvCacheRaw);
  const tokensSaved = parseNonNegInt(
    src.tokens_saved ?? tokenEff?.tokens_saved ?? remoteTokens?.pq_run_tokens_saved
  );
  const quotaMultiplier = parsePositiveFloat(
    src.quota_multiplier ?? tokenEff?.quota_multiplier ?? remoteTokens?.quota_multiplier,
    1.0
  );
  const promptsToday = parseNonNegInt(src.prompts_today);
  const promptsTotal = parseNonNegInt(src.prompts_total);
  const windowDays =
    typeof src.window_days === "number" && Number.isFinite(src.window_days) && src.window_days > 0
      ? Math.max(1, Math.min(365, Math.round(src.window_days)))
      : 7;

  const categories: MiniCoachCategory[] = [];
  if (Array.isArray(src.categories)) {
    for (let i = 0; i < src.categories.length && categories.length < 8; i += 1) {
      const item = asObj(src.categories[i]);
      if (!item) continue;
      const score = parseFiniteScore(item.score);
      const key = String(item.key ?? "").trim() || `category_${i}`;
      const label = String(item.label ?? "").trim() || key;
      categories.push({
        key,
        label,
        score,
        tone: parseCoachTone(item.tone, score),
        reason: String(item.reason ?? "").trim()
      });
    }
  }
  if (categories.length === 0) {
    for (const def of DEFAULT_COACH_CATEGORIES) {
      categories.push({
        key: def.key,
        label: def.label,
        score: null,
        tone: "none",
        reason: ""
      });
    }
  }

  let lastPrompt: MiniCoachLastPrompt | null = null;
  const lpObj = asObj(src.last_prompt);
  if (lpObj) {
    const turnScore = parseFiniteScore(lpObj.turn_score);
    const turnGood =
      typeof lpObj.turn_good === "boolean"
        ? lpObj.turn_good
        : turnScore !== null
          ? turnScore >= 80
          : false;
    const promptSnippet = String(lpObj.prompt_snippet ?? "").trim();
    const verdicts: MiniCoachVerdict[] = [];
    if (Array.isArray(lpObj.verdicts)) {
      for (const rawVerdict of lpObj.verdicts) {
        if (verdicts.length >= 2) break;
        const vObj = asObj(rawVerdict);
        if (!vObj) continue;
        const text = String(vObj.text ?? "").trim();
        if (!text) continue;
        const rawKind = String(vObj.kind ?? "").trim().toLowerCase();
        const kind: MiniCoachVerdictKind =
          rawKind === "ok" ? "ok" : rawKind === "good" || rawKind === "pass" ? "good" : "bad";
        verdicts.push({ kind, text });
      }
    }
    const rewriteText = String(lpObj.rewrite_text ?? "").trim();
    const defaultRewriteLabel = turnGood
      ? turnScore !== null
        ? `Why This Scored ${turnScore}/100`
        : "Why This Worked"
      : "Better Prompt (Same Task)";
    const rewriteLabel = String(lpObj.rewrite_label ?? "").trim() || defaultRewriteLabel;
    const lpWasteTokens = parseNonNegInt(lpObj.estimated_waste_tokens);
    const lpWasteLabel = String(lpObj.waste_label ?? "").trim();
    const lpFileAnchor = String(lpObj.file_anchor ?? "").trim();
    const lpDomainLabel = String(lpObj.domain_label ?? "").trim();
    if (promptSnippet || verdicts.length > 0 || rewriteText || turnScore !== null) {
      lastPrompt = {
        turn_score: turnScore,
        turn_good: turnGood,
        prompt_snippet: promptSnippet,
        verdicts,
        rewrite_label: rewriteLabel,
        rewrite_text: rewriteText,
        ...(lpWasteTokens > 0 ? { estimated_waste_tokens: lpWasteTokens } : {}),
        ...(lpWasteLabel ? { waste_label: lpWasteLabel } : {}),
        ...(lpFileAnchor ? { file_anchor: lpFileAnchor } : {}),
        ...(lpDomainLabel ? { domain_label: lpDomainLabel } : {})
      };
    }
  }

  let nextFocus: MiniCoachNextFocus | null = null;
  const nfObj = asObj(src.next_focus);
  if (nfObj) {
    const text = String(nfObj.text ?? "").trim();
    if (text) {
      const catKey = typeof nfObj.category_key === "string" && nfObj.category_key.trim() ? nfObj.category_key.trim() : null;
      nextFocus = {
        ...(catKey !== null ? { category_key: catKey } : {}),
        category_label: String(nfObj.category_label ?? "").trim(),
        score: parseFiniteScore(nfObj.score),
        text
      };
    }
  }

  const threadHealth = parseRemoteThreadHealth(src.thread_health);

  const hasPrompts =
    typeof src.has_prompts === "boolean"
      ? src.has_prompts
      : promptsTotal > 0 || promptsToday > 0 || overallScore !== null || lastPrompt !== null;

  return {
    overall_score: overallScore,
    overall_delta: overallDelta,
    efficiency_score: efficiencyScore,
    efficiency_tone: efficiencyTone,
    waste_pct: wastePct,
    estimated_waste_tokens: estimatedWasteTokens,
    observed_tokens: observedTokens,
    kv_cache_hit_pct: kvCacheHitPct,
    tokens_saved: tokensSaved,
    quota_multiplier: quotaMultiplier,
    prompts_today: promptsToday,
    prompts_total: promptsTotal,
    window_days: windowDays,
    has_prompts: hasPrompts,
    categories,
    last_prompt: lastPrompt,
    next_focus: nextFocus,
    thread_health: threadHealth,
    source: "remote"
  };
}

function enrichCoachViewWithLocalTokenStats(
  coachView: MiniCoachViewState,
  tokens: MiniTokensState,
  breakers: MiniBreakersState
): MiniCoachViewState {
  const hasLocalSignal = tokens.contextTokens > 0 || tokens.pqRunTokensSaved > 0 || tokens.kvCacheHitPct > 0;
  const next: MiniCoachViewState = {
    ...coachView,
    categories: coachView.categories.map((c) => ({ ...c })),
    thread_health: coachView.thread_health ? { ...coachView.thread_health } : null
  };

  if (next.observed_tokens <= 0 && tokens.contextTokens > 0) {
    next.observed_tokens = Math.round(tokens.contextTokens);
  }
  if (next.tokens_saved <= 0 && tokens.pqRunTokensSaved > 0) {
    next.tokens_saved = Math.round(tokens.pqRunTokensSaved);
  }
  if (next.kv_cache_hit_pct === null && tokens.kvCacheHitPct > 0) {
    next.kv_cache_hit_pct = Math.round(Math.min(100, tokens.kvCacheHitPct) * 10) / 10;
  }
  if (next.quota_multiplier <= 1.0 && tokens.quotaMultiplier > 1.0) {
    next.quota_multiplier = Math.round(tokens.quotaMultiplier * 100) / 100;
  }

  if (next.efficiency_score === null && hasLocalSignal) {
    let score = 74;
    if (tokens.kvCacheHitPct >= 80) {
      score += 12;
    } else if (tokens.kvCacheHitPct >= 50) {
      score += 5;
    } else if (tokens.kvCacheHitPct > 0 && tokens.kvCacheHitPct < 30) {
      score -= 10;
    }
    if (tokens.pqRunTokensSaved > 0) {
      score += 10;
    }
    if (tokens.contextPct >= 85) {
      score -= 18;
    } else if (tokens.contextPct >= 70) {
      score -= 8;
    }
    const loopPen = Math.min(15, (breakers.spinLocksPrevented + breakers.astCyclesPrevented) * 5);
    score = Math.max(0, Math.min(100, Math.round(score - loopPen)));
    next.efficiency_score = score;
    next.efficiency_tone = parseCoachTone(null, score);
  }

  const tokenCat = next.categories.find((c) => c.key === "token_context");
  if (tokenCat && tokenCat.score === null && next.efficiency_score !== null) {
    tokenCat.score = next.efficiency_score;
    tokenCat.tone = next.efficiency_tone;
    const parts: string[] = [];
    if (next.observed_tokens > 0) {
      parts.push(`${formatCompactTokens(next.observed_tokens)} observed`);
    }
    if (next.tokens_saved > 0) {
      parts.push(`${formatCompactTokens(next.tokens_saved)} saved by pq-run`);
    }
    if (next.kv_cache_hit_pct !== null) {
      parts.push(`${next.kv_cache_hit_pct.toFixed(1)}% cache hit`);
    }
    if (tokens.contextPct > 0) {
      parts.push(`context at ${Math.round(tokens.contextPct)}%`);
    }
    tokenCat.reason = parts.length > 0 ? parts.join(" · ") : "Local session token efficiency telemetry.";
  }

  return next;
}

/**
 * Pure TypeScript controller for the VS Code / Cursor Collapsible Mini-Sidebar (`promptyq.miniSidebar`).
 * Scoped strictly to the currently open workspace, combining remote `/api/v3/me/mini` telemetry with
 * instant offline fallbacks and local per-project opt-in persistence.
 */
export class MiniSidebarController {
  private currentState: MiniSidebarState | null = null;
  private currentSpotter: MiniDiffSpotterProbe | null = null;
  private currentProbeGrade: DiffSpotterGrade | null = null;
  private answeredSnapshot: { probe: MiniDiffSpotterProbe; grade: DiffSpotterGrade } | null = null;
  private localTrackingOverride: { projectId: string; enabled: boolean } | null = null;
  private liveIndepOverride: number | null = null;
  private currentNotice: MiniSidebarState["notice"] = null;
  private selectedSession: {
    sessionId: string;
    agent: string;
    title: string;
    projectId: string;
    projectName: string;
    sourcePath: string;
  } | null = null;
  private detectedAgents: MiniAgentInfo[] = [];
  private availableSessions: MiniSessionItem[] = [];
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly host: MiniSidebarHostPort,
    private readonly post: (message: { type: "state"; state: MiniSidebarState }) => void
  ) {
    this.fetchImpl = host.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  getState(): MiniSidebarState | null {
    return this.currentState;
  }

  async refresh(): Promise<MiniSidebarState> {
    const auth = this.host.getAuthState();
    const project = this.host.getProject();
    const workspaceRoot = this.host.getWorkspaceRoot();
    const projectId =
      this.selectedSession?.projectId ||
      project?.id ||
      (workspaceRoot ? path.basename(workspaceRoot) : "workspace");

    let remote: Record<string, unknown> | null = null;
    if (auth.signedIn && auth.accessToken && auth.serverUrl && isSafeEndpoint(auth.serverUrl)) {
      remote = await this.fetchRemoteMini(
        auth.serverUrl,
        auth.accessToken,
        projectId,
        this.selectedSession?.sessionId
      );
    }

    return this.buildAndPublishState(remote);
  }

  /**
   * Triggers an immediate server-side re-score + fresh mini payload via
   * `POST /api/v3/me/mini/refresh` `{ project_id, session_id?, days: 14 }` when signed in
   * against a safe endpoint (HTTPS or localhost), falling back cleanly to `refresh()` when offline.
   */
  async triggerServerRefresh(): Promise<MiniSidebarState> {
    this.currentNotice = null;
    this.answeredSnapshot = null;
    this.liveIndepOverride = null;

    const auth = this.host.getAuthState();
    const project = this.host.getProject();
    const workspaceRoot = this.host.getWorkspaceRoot();
    const projectId =
      this.selectedSession?.projectId ||
      project?.id ||
      (workspaceRoot ? path.basename(workspaceRoot) : "workspace");

    if (this.selectedSession?.sourcePath && auth.serverUrl && isSafeEndpoint(auth.serverUrl)) {
      await this.evaluateLocalSessionCli(
        this.selectedSession.agent,
        this.selectedSession.sessionId,
        auth.serverUrl
      );
    }

    if (auth.signedIn && auth.accessToken && auth.serverUrl && isSafeEndpoint(auth.serverUrl)) {
      const refreshed = await this.postRemoteMiniRefresh(
        auth.serverUrl,
        auth.accessToken,
        projectId,
        this.selectedSession?.sessionId
      );
      if (refreshed) {
        return this.buildAndPublishState(refreshed);
      }
    }

    return this.refresh();
  }

  private async buildAndPublishState(remote: Record<string, unknown> | null): Promise<MiniSidebarState> {
    const auth = this.host.getAuthState();
    const project = this.host.getProject();
    const workspaceRoot = this.host.getWorkspaceRoot();
    const projectId = project?.id ?? (workspaceRoot ? path.basename(workspaceRoot) : "workspace");
    const projectName = project?.name ?? (workspaceRoot ? path.basename(workspaceRoot) : "Workspace");

    const [stats, summary, localTracked] = await Promise.all([
      this.host.getStats(),
      this.host.getWorkingTreeSummary().catch(() => null),
      readLocalProjectTracking(workspaceRoot, projectId, this.host.homeDir)
    ]);

    const alerts = this.host.getSuppressionAlerts();
    const showClarity = this.host.getShowClarityCards();
    const minLines = this.host.getClarityCardMinLines();

    const remoteProj = asObj(remote?.project);
    const remoteTokens = asObj(remote?.tokens);
    const remoteMastery = asObj(remote?.mastery);
    const remoteCoach = asObj(remote?.coach);
    const remoteBreakers = asObj(remote?.breakers);
    const rawCoachView = parseRemoteCoachView(remote) ?? emptyCoachView();

    let tracked = false;
    if (this.selectedSession) {
      tracked = true;
    } else if (this.localTrackingOverride && this.localTrackingOverride.projectId === projectId) {
      tracked = this.localTrackingOverride.enabled;
    } else if (localTracked !== null) {
      tracked = localTracked;
    } else if (remoteProj && typeof remoteProj.tracked === "boolean") {
      tracked = remoteProj.tracked;
    }

    const tokens: MiniTokensState = {
      quotaMultiplier: Number(remoteTokens?.quota_multiplier ?? stats.quotaMultiplier ?? 1.0) || 1.0,
      contextTokens: Number(remoteTokens?.context_tokens ?? stats.totalTokensUsed ?? 0) || 0,
      contextWindow: Math.max(1, Number(remoteTokens?.context_window ?? 200000) || 200000),
      contextPct: Number(remoteTokens?.context_pct ?? 0) || 0,
      kvCacheHitPct: Number(remoteTokens?.kv_cache_hit_pct ?? 0) || 0,
      pqRunTokensSaved: Math.max(
        Number(remoteTokens?.pq_run_tokens_saved ?? 0) || 0,
        Number(stats.pqRunTokensSaved ?? 0) || 0
      ),
      pqRunRuns: Math.max(
        Number(remoteTokens?.pq_run_runs ?? 0) || 0,
        Number(stats.pqRunCount ?? 0) || 0
      ),
      netTokenRoi: Number(remoteTokens?.net_token_roi ?? stats.netTokenRoi ?? 0) || 0,
      evalOverheadPct: Number(remoteTokens?.eval_overhead_pct ?? 0) || 0
    };
    if (tokens.contextPct <= 0 && tokens.contextTokens > 0) {
      tokens.contextPct = Math.round(Math.min(100, (tokens.contextTokens / tokens.contextWindow) * 100) * 10) / 10;
    }

    const rawIndep = typeof remoteMastery?.indep_pct === "number" ? remoteMastery.indep_pct : null;
    const rawMasteryDetails = asObj(remoteMastery?.details);
    let masteryDetails: Partial<Record<MiniMasteryKey, MiniMasteryDetail>> | undefined;
    if (rawMasteryDetails) {
      const parsedDetails: Partial<Record<MiniMasteryKey, MiniMasteryDetail>> = {};
      const keys: MiniMasteryKey[] = ["assisted", "indep", "survival_14d", "turns_to_green"];
      for (const k of keys) {
        const entry = asObj(rawMasteryDetails[k]);
        if (!entry) continue;
        const what = typeof entry.what === "string" ? entry.what.trim() : "";
        const why = typeof entry.why === "string" ? entry.why.trim() : "";
        if (what || why) {
          parsedDetails[k] = { what, why };
        }
      }
      if (Object.keys(parsedDetails).length > 0) {
        masteryDetails = parsedDetails;
      }
    }
    const mastery: MiniMasteryState = {
      assistedPct: typeof remoteMastery?.assisted_pct === "number" ? remoteMastery.assisted_pct : null,
      indepPct: this.liveIndepOverride !== null ? this.liveIndepOverride : rawIndep,
      survival14dPct: typeof remoteMastery?.survival_14d_pct === "number" ? remoteMastery.survival_14d_pct : null,
      ...(masteryDetails ? { details: masteryDetails } : {})
    };

    const activeDomains: MiniDomainChip[] = [];
    if (Array.isArray(remote?.active_domains)) {
      for (const item of remote.active_domains.slice(0, 6)) {
        const obj = asObj(item);
        if (!obj) continue;
        activeDomains.push({
          pack_id: String(obj.pack_id ?? ""),
          name: String(obj.name ?? obj.pack_id ?? "Domain"),
          status: String(obj.status ?? "active"),
          gap_count: Number(obj.gap_count ?? 0) || 0
        });
      }
    }

    let clarityCard = parseRemoteClarityCard(remoteCoach?.clarity_card);
    if (!showClarity) {
      clarityCard = null;
    } else if (!clarityCard && summary) {
      if (shouldTriggerClarityCard({ totalChangedLines: summary.totalChangedLines, filesCount: summary.files.length }, minLines)) {
        clarityCard = synthesizeLocalClarityCard(
          summary,
          this.host.getSymbolAnchors(),
          this.host.getCurrentDiagnostics(),
          alerts
        );
      }
    }

    let diffSpotter = parseRemoteSpotter(remoteCoach?.diff_spotter);
    if (!diffSpotter && summary && shouldTriggerClarityCard({ totalChangedLines: summary.totalChangedLines, filesCount: summary.files.length }, minLines)) {
      diffSpotter = synthesizeLocalDiffSpotter(summary);
    }

    if (this.answeredSnapshot && (!diffSpotter || diffSpotter.id === this.answeredSnapshot.probe.id)) {
      diffSpotter = diffSpotter ?? this.answeredSnapshot.probe;
      this.currentProbeGrade = this.answeredSnapshot.grade;
    } else if (diffSpotter && diffSpotter.status === "completed") {
      this.currentProbeGrade = reconstructRemoteProbeGrade(diffSpotter);
    } else if (!diffSpotter || diffSpotter.id !== this.currentSpotter?.id) {
      this.currentProbeGrade = null;
    }
    this.currentSpotter = diffSpotter;

    const microLesson = parseRemoteLesson(remoteCoach?.micro_lesson);

    const breakers: MiniBreakersState = {
      spinLocksPrevented: Math.max(
        Number(remoteBreakers?.spin_locks_prevented ?? 0) || 0,
        Number(stats.spinLocksPrevented ?? 0) || 0
      ),
      astCyclesPrevented: Math.max(
        Number(remoteBreakers?.ast_cycles_prevented ?? 0) || 0,
        Number(stats.astCyclesPrevented ?? 0) || 0
      ),
      suppressionBlocks: Math.max(
        Number(remoteBreakers?.suppression_blocks ?? 0) || 0,
        alerts.length
      ),
      catchesCount: Number(remoteBreakers?.catches_count ?? 0) || 0
    };

    const coachView = enrichCoachViewWithLocalTokenStats(rawCoachView, tokens, breakers);

    const hasData = Boolean(
      remote?.has_data ||
      coachView.has_prompts ||
      tokens.pqRunTokensSaved > 0 ||
      tokens.contextTokens > 0 ||
      clarityCard ||
      diffSpotter ||
      microLesson ||
      activeDomains.length > 0
    );

    const remoteEvalSessions = Array.isArray(remote?.evaluated_sessions)
      ? (remote?.evaluated_sessions as unknown[])
          .map((x) => asObj(x))
          .filter((x): x is Record<string, unknown> => x !== null && typeof x.session_id === "string")
          .map((x): MiniSessionItem => ({
            session_id: String(x.session_id),
            agent: String(x.agent ?? "claude"),
            agent_label: String(x.agent_label ?? x.agent ?? "Claude Code"),
            project_id: String(x.project_id ?? ""),
            project_name: String(x.project_name ?? "General / Scratch"),
            is_scratch: Boolean(x.is_scratch),
            title: String(x.title ?? x.session_id),
            prompt_count: Number(x.prompt_count ?? 0) || 0,
            updated_at: String(x.updated_at ?? ""),
            evaluated: true
          }))
      : [];

    const mergedSessionsById = new Map<string, MiniSessionItem>();
    for (const s of this.availableSessions) {
      mergedSessionsById.set(s.session_id, { ...s });
    }
    for (const rs of remoteEvalSessions) {
      const existing = mergedSessionsById.get(rs.session_id);
      if (existing) {
        existing.evaluated = true;
      } else {
        mergedSessionsById.set(rs.session_id, rs);
      }
    }
    const mergedSessions = Array.from(mergedSessionsById.values()).sort((a, b) =>
      b.updated_at.localeCompare(a.updated_at)
    );

    const state: MiniSidebarState = {
      signedIn: auth.signedIn,
      recording: auth.recording,
      email: auth.email,
      projectId: this.selectedSession?.projectId || projectId,
      projectName: this.selectedSession?.projectName || String(remoteProj?.name || projectName),
      tracked,
      branch: typeof remoteProj?.branch === "string" ? remoteProj.branch : undefined,
      agent: String(remoteProj?.agent || this.selectedSession?.agent || "Passive IDE"),
      selectedSessionId: this.selectedSession?.sessionId,
      selectedSessionTitle: this.selectedSession?.title,
      detectedAgents: this.detectedAgents,
      availableSessions: mergedSessions,
      coachView,
      tokens,
      mastery,
      activeDomains,
      clarityCard,
      diffSpotter,
      probeGrade: this.currentProbeGrade,
      microLesson,
      breakers,
      hasData,
      notice: this.currentNotice
    };

    this.currentState = state;
    this.post({ type: "state", state });
    return state;
  }

  async toggleTracking(enabled: boolean, importHistory = false): Promise<MiniSidebarState> {
    const auth = this.host.getAuthState();
    const project = this.host.getProject();
    const workspaceRoot = this.host.getWorkspaceRoot();
    const projectId = project?.id ?? (workspaceRoot ? path.basename(workspaceRoot) : "workspace");
    const projectName = project?.name ?? (workspaceRoot ? path.basename(workspaceRoot) : "Workspace");

    await writeLocalProjectTracking({
      workspaceRoot,
      projectId,
      projectName,
      enabled,
      importHistory,
      homeDir: this.host.homeDir
    });
    this.localTrackingOverride = { projectId, enabled };
    this.host.onTrackingChanged?.(enabled);

    if (auth.signedIn && auth.accessToken && auth.serverUrl && isSafeEndpoint(auth.serverUrl)) {
      const url = `${auth.serverUrl.replace(/\/+$/, "")}/api/v3/me/projects/tracking`;
      try {
        await this.fetchImpl(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${auth.accessToken}`
          },
          body: JSON.stringify({
            project_id: projectId,
            name: projectName,
            path: workspaceRoot,
            enabled,
            import_history: importHistory
          })
        });
      } catch {
        // Local opt-in already saved; server sync will reconcile when online.
      }
    }

    this.currentNotice = {
      tone: enabled ? "success" : "info",
      text: enabled ? `Tracking enabled for ${projectName}.` : `Paused tracking for ${projectName}.`
    };
    return this.refresh();
  }

  async handleMessage(raw: unknown): Promise<void> {
    const msg = asObj(raw);
    if (!msg || typeof msg.type !== "string") {
      return;
    }

    switch (msg.type) {
      case "ready":
        this.currentNotice = null;
        await this.loadLocalSessionsCatalog();
        await this.refresh();
        return;

      case "listAgentsAndSessions":
        await this.loadLocalSessionsCatalog();
        await this.refresh();
        return;

      case "selectSession": {
        const sessionId = typeof msg.sessionId === "string" ? msg.sessionId.trim() : "";
        if (!sessionId) {
          return;
        }
        const matchedLocal = this.availableSessions.find((s) => s.session_id === sessionId);
        const agent = matchedLocal?.agent || (typeof msg.agent === "string" ? msg.agent.trim() : "");
        const projectId = matchedLocal?.project_id || (typeof msg.projectId === "string" ? msg.projectId.trim() : "");
        const projectName =
          matchedLocal?.project_name || (typeof msg.projectName === "string" ? msg.projectName.trim() : "");
        const title = matchedLocal?.title || (typeof msg.title === "string" ? msg.title.trim() : sessionId);
        const shouldEvaluateLocally = Boolean(matchedLocal?.source_path || (typeof msg.sourcePath === "string" && msg.sourcePath.trim()));
        this.selectedSession = {
          sessionId,
          agent,
          title,
          projectId,
          projectName: projectName || "General / Scratch",
          sourcePath: matchedLocal?.source_path || ""
        };
        const auth = this.host.getAuthState();
        if (shouldEvaluateLocally && auth.serverUrl && isSafeEndpoint(auth.serverUrl)) {
          this.currentNotice = { tone: "info", text: `Evaluating ${title.slice(0, 36)}…` };
          await this.refresh();
          const evalRes = await this.evaluateLocalSessionCli(agent, sessionId, auth.serverUrl);
          if (evalRes && evalRes.ok !== false) {
            const evalPid = typeof evalRes.project_id === "string" ? evalRes.project_id : projectId;
            const evalPname = typeof evalRes.project_name === "string" ? evalRes.project_name : projectName;
            this.selectedSession = {
              sessionId: typeof evalRes.session_id === "string" ? evalRes.session_id : sessionId,
              agent,
              title: typeof evalRes.title === "string" ? evalRes.title : title,
              projectId: evalPid,
              projectName: evalPname || "General / Scratch",
              sourcePath: matchedLocal?.source_path || ""
            };
            this.currentNotice = { tone: "success", text: `Evaluated session: ${this.selectedSession.title.slice(0, 38)}` };
          } else {
            this.currentNotice = { tone: "warn", text: String(evalRes?.error || "Could not ingest session locally.") };
          }
        }
        await this.refresh();
        return;
      }

      case "clearSession":
        this.selectedSession = null;
        this.currentNotice = null;
        await this.refresh();
        return;

      case "refresh":
        await this.triggerServerRefresh();
        return;

      case "copyRewrite":
      case "copyText": {
        const text = typeof msg.text === "string" ? msg.text.trim() : "";
        if (text) {
          await this.copyRewriteText(text);
        }
        return;
      }

      case "toggleTracking":
      case "trackProject": {
        const enabled = Boolean(msg.enabled);
        const importHistory = Boolean(msg.importHistory);
        await this.toggleTracking(enabled, importHistory);
        return;
      }

      case "answerProbe":
      case "gradeSpotter": {
        const probe = this.currentSpotter;
        const selectedLine = Number(msg.selectedLine);
        if (!probe || !Number.isFinite(selectedLine)) {
          return;
        }
        if (this.currentProbeGrade && this.currentProbeGrade.probeId === probe.id) {
          return;
        }
        const grade = await this.submitProbeAnswer(probe, selectedLine);
        this.currentProbeGrade = grade;
        this.answeredSnapshot = { probe, grade };
        await this.host.recordMicroProbeAnswered(probe, grade);
        await this.refresh();
        return;
      }

      case "completeArtifact": {
        const artifactId = typeof msg.artifactId === "string" ? msg.artifactId : "";
        const status = msg.status === "dismissed" ? "dismissed" : "completed";
        if (artifactId) {
          await this.updateRemoteArtifactStatus(artifactId, status);
          this.currentNotice = {
            tone: "success",
            text: status === "completed" ? "Marked complete." : "Dismissed."
          };
          await this.refresh();
        }
        return;
      }

      case "loadDemo": {
        const auth = this.host.getAuthState();
        if (auth.signedIn && auth.accessToken && auth.serverUrl && isSafeEndpoint(auth.serverUrl)) {
          try {
            const resp = await this.fetchImpl(`${auth.serverUrl.replace(/\/+$/, "")}/api/v3/me/demo-seed`, {
              method: "POST",
              headers: { Authorization: `Bearer ${auth.accessToken}` }
            });
            if (resp.ok) {
              this.currentNotice = { tone: "success", text: "Loaded 14-day interactive demo dataset." };
            }
          } catch {
            this.currentNotice = { tone: "warn", text: "Could not reach server to load demo data." };
          }
          await this.refresh();
        }
        return;
      }

      case "openFile":
        if (typeof msg.filePath === "string" && msg.filePath) {
          await this.host.openFileAtLine(msg.filePath, Number(msg.line) || 1);
        }
        return;

      case "openDashboard":
        this.host.openDashboard?.(this.currentState?.projectId || this.host.getProject()?.id);
        return;

      case "openHud":
        this.host.openHud();
        return;

      case "signIn":
        this.host.signIn();
        return;
    }
  }

  private resolvePqInvocation(): { command: string; prefixArgs: string[]; env?: NodeJS.ProcessEnv } {
    const home = this.host.homeDir ?? homedir();
    const isWin = process.platform === "win32";
    if (isWin) {
      const exeCandidates = [
        path.join(home, ".promptyq", "venv", "Scripts", "pq.exe"),
        path.join(home, ".promptyq", "bin", "pq.exe"),
        path.join(home, ".local", "bin", "pq.exe")
      ];
      for (const cand of exeCandidates) {
        if (existsSync(cand)) {
          return { command: cand, prefixArgs: [] };
        }
      }
      const pyVenv = path.join(home, ".promptyq", "venv", "Scripts", "python.exe");
      if (existsSync(pyVenv)) {
        return { command: pyVenv, prefixArgs: ["-m", "promptyq_client.cli"] };
      }
      // Support standard Windows `install.ps1` layout (`%USERPROFILE%\.promptyq\app`) with shell: false
      const appDir = path.join(home, ".promptyq", "app");
      if (existsSync(path.join(appDir, "promptyq_client", "cli.py"))) {
        const pyPath = process.env.PYTHONPATH ? `${appDir}${path.delimiter}${process.env.PYTHONPATH}` : appDir;
        const env: NodeJS.ProcessEnv = { ...process.env, PYTHONPATH: pyPath };
        return { command: "python.exe", prefixArgs: ["-m", "promptyq_client.cli"], env };
      }
      return { command: "pq.exe", prefixArgs: [] };
    }
    const candidates = [
      path.join(home, ".promptyq", "venv", "bin", "pq"),
      path.join(home, ".promptyq", "bin", "pq"),
      path.join(home, ".local", "bin", "pq"),
      "/opt/homebrew/bin/pq",
      "/usr/local/bin/pq"
    ];
    for (const cand of candidates) {
      if (existsSync(cand)) {
        return { command: cand, prefixArgs: [] };
      }
    }
    return { command: "pq", prefixArgs: [] };
  }

  private async runPqCommandJson(args: string[], timeoutMs = 20000): Promise<Record<string, unknown> | null> {
    if (typeof this.host.runPqJson === "function") {
      try {
        return await this.host.runPqJson(args);
      } catch {
        return null;
      }
    }
    const { command, prefixArgs, env } = this.resolvePqInvocation();
    return new Promise((resolve) => {
      try {
        execFile(
          command,
          [...prefixArgs, ...args],
          { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true, shell: false, ...(env ? { env } : {}) },
          (err, stdout) => {
            if (err && !stdout.trim()) {
              resolve(null);
              return;
            }
            try {
              const parsed = JSON.parse(stdout);
              resolve(asObj(parsed));
            } catch {
              resolve(null);
            }
          }
        );
      } catch {
        resolve(null);
      }
    });
  }

  private async loadLocalSessionsCatalog(): Promise<void> {
    const res = await this.runPqCommandJson(
      ["sessions", "--include-agents", "--days", "90", "--limit", "80", "--json"],
      15000
    );
    if (!res) {
      return;
    }
    if (Array.isArray(res.agents)) {
      this.detectedAgents = (res.agents as unknown[])
        .map((x) => asObj(x))
        .filter((x): x is Record<string, unknown> => x !== null && typeof x.id === "string")
        .map((x): MiniAgentInfo => ({
          id: String(x.id),
          label: String(x.label ?? x.id),
          short_label: typeof x.short_label === "string" ? x.short_label : undefined,
          detected: Boolean(x.detected),
          session_count: Number(x.session_count ?? 0) || 0,
          plugin_ui: typeof x.plugin_ui === "string" ? x.plugin_ui : undefined
        }));
    }
    if (Array.isArray(res.sessions)) {
      this.availableSessions = (res.sessions as unknown[])
        .map((x) => asObj(x))
        .filter((x): x is Record<string, unknown> => x !== null && typeof x.session_id === "string")
        .map((x): MiniSessionItem => ({
          session_id: String(x.session_id),
          agent: String(x.agent ?? "claude"),
          agent_label: String(x.agent_label ?? x.agent ?? "Claude Code"),
          project_id: String(x.project_id ?? ""),
          project_name: String(x.project_name ?? "General / Scratch"),
          is_scratch: Boolean(x.is_scratch),
          title: String(x.title ?? x.session_id),
          prompt_count: Number(x.prompt_count ?? 0) || 0,
          updated_at: String(x.updated_at ?? ""),
          source_path: typeof x.source_path === "string" ? x.source_path : undefined,
          evaluated: Boolean(x.evaluated)
        }));
    }
  }

  private async evaluateLocalSessionCli(
    agent: string,
    sessionId: string,
    serverUrl: string
  ): Promise<Record<string, unknown> | null> {
    const args = [`evaluate-session`, `--session-id=${sessionId}`, `--server=${serverUrl}`, `--json`];
    if (agent) {
      args.push(`--agent=${agent}`);
    }
    return this.runPqCommandJson(args, 45000);
  }

  private async fetchRemoteMini(
    serverUrl: string,
    accessToken: string,
    projectId?: string,
    sessionId?: string
  ): Promise<Record<string, unknown> | null> {
    const base = serverUrl.replace(/\/+$/, "");
    const params = new URLSearchParams({ days: "7" });
    if (projectId) {
      params.set("project_id", projectId);
    }
    if (sessionId) {
      params.set("session_id", sessionId);
    }
    try {
      const response = await this.fetchImpl(`${base}/api/v3/me/mini?${params.toString()}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (!response.ok) {
        return null;
      }
      return asObj(await response.json().catch(() => null));
    } catch {
      return null;
    }
  }

  private async postRemoteMiniRefresh(
    serverUrl: string,
    accessToken: string,
    projectId: string,
    sessionId?: string
  ): Promise<Record<string, unknown> | null> {
    const base = serverUrl.replace(/\/+$/, "");
    const body: Record<string, unknown> = { project_id: projectId, days: 7 };
    if (sessionId) {
      body.session_id = sessionId;
    }
    try {
      const response = await this.fetchImpl(`${base}/api/v3/me/mini/refresh`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify(body)
      });
      if (!response.ok) {
        return null;
      }
      const parsed = asObj(await response.json().catch(() => null));
      if (
        parsed &&
        (asObj(parsed.project) || asObj(parsed.coach_view) || asObj(parsed.tokens) || asObj(parsed.coach))
      ) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async copyRewriteText(text: string): Promise<boolean> {
    if (typeof this.host.copyText === "function") {
      try {
        await this.host.copyText(text);
        return true;
      } catch {
        // Fall through to environment clipboard fallback.
      }
    }
    try {
      const vsMod = "vscode";
      const maybeRequire = (globalThis as { require?: (id: string) => unknown }).require ?? (typeof require === "function" ? require : undefined);
      if (typeof maybeRequire === "function") {
        const vs = asObj(maybeRequire(vsMod));
        const envObj = asObj(vs?.env);
        const clipObj = asObj(envObj?.clipboard);
        if (clipObj && typeof clipObj.writeText === "function") {
          await (clipObj.writeText as (t: string) => Promise<void>)(text);
          return true;
        }
      }
    } catch {
      // VS Code runtime unavailable (e.g. unit test environment).
    }
    try {
      const nav = asObj((globalThis as { navigator?: unknown }).navigator);
      const clip = asObj(nav?.clipboard);
      if (clip && typeof clip.writeText === "function") {
        await (clip.writeText as (t: string) => Promise<void>)(text);
        return true;
      }
    } catch {
      // Clipboard API unavailable in headless runtime.
    }
    return false;
  }

  private async updateRemoteArtifactStatus(artifactId: string, status: "completed" | "dismissed"): Promise<void> {
    const auth = this.host.getAuthState();
    if (!auth.signedIn || !auth.accessToken || !auth.serverUrl || !isSafeEndpoint(auth.serverUrl)) {
      return;
    }
    const url = `${auth.serverUrl.replace(/\/+$/, "")}/api/v3/me/learning/${encodeURIComponent(artifactId)}/status`;
    try {
      await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${auth.accessToken}`
        },
        body: JSON.stringify({ status })
      });
    } catch {
      // Ignore transient network errors.
    }
  }

  private async submitProbeAnswer(probe: DiffSpotterProbe, selectedLine: number): Promise<DiffSpotterGrade> {
    const auth = this.host.getAuthState();
    const project = this.host.getProject();
    if (
      probe.source === "remote" &&
      auth.signedIn &&
      auth.accessToken &&
      auth.serverUrl &&
      isSafeEndpoint(auth.serverUrl)
    ) {
      const url = `${auth.serverUrl.replace(/\/+$/, "")}/api/v3/me/probes/${encodeURIComponent(probe.id)}/answer`;
      try {
        const response = await this.fetchImpl(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${auth.accessToken}`
          },
          body: JSON.stringify({
            selected_line: selectedLine,
            kind: "diff_spotter",
            project_id: project?.id ?? ""
          })
        });
        if (response.ok) {
          const body = asObj(await response.json().catch(() => null));
          if (typeof body?.new_indep_score === "number" && Number.isFinite(body.new_indep_score)) {
            this.liveIndepOverride = Math.round(body.new_indep_score * 10) / 10;
          }
          const nested = asObj(body?.details) ?? asObj(body?.grade);
          const merged = body && nested ? { ...body, ...nested } : (nested ?? body);
          if (merged && typeof merged.passed === "boolean") {
            return {
              probeId: probe.id,
              passed: merged.passed,
              selectedLine: Number(merged.selected_line ?? selectedLine) || selectedLine,
              targetLineNo: Number(merged.target_line_no ?? probe.targetLineNo ?? selectedLine) || selectedLine,
              feedback: String(merged.feedback ?? (merged.passed ? "Spot on!" : "Review the highlighted line.")),
              explanation: String(merged.explanation ?? probe.explanation ?? ""),
              remediation: String(merged.remediation ?? probe.remediation ?? "")
            };
          }
        }
      } catch {
        // Offline fallback to zero-token local grader.
      }
    }
    return gradeLocalDiffSpotter(probe, selectedLine);
  }
}

/**
 * Pure lifecycle manager for the collapsible `promptyq.miniSidebar` WebviewView.
 * Thin VS Code adapter in `extension.ts` calls `resolveView` without pulling runtime `vscode` into unit tests.
 */
export class MiniSidebarManager {
  private view?: MiniWebviewViewLike;
  private controller?: MiniSidebarController;
  private readonly disposables: Array<{ dispose(): void }> = [];

  constructor(private readonly host: MiniSidebarHostPort) {}

  resolveView(view: MiniWebviewViewLike, scriptUri: string, styleUri: string): void {
    this.disposeViewListeners();
    this.view = view;
    view.webview.html = miniHtml(view.webview.cspSource, scriptUri, styleUri);
    const controller = new MiniSidebarController(this.host, (message) => {
      void view.webview.postMessage(message);
    });
    this.controller = controller;

    const msgDisp = view.webview.onDidReceiveMessage((raw) => {
      void controller.handleMessage(raw);
    });
    const disposeDisp = view.onDidDispose(() => {
      this.disposeViewListeners();
      this.view = undefined;
      this.controller = undefined;
    });
    this.disposables.push(msgDisp, disposeDisp);
    if (view.onDidChangeVisibility) {
      const visDisp = view.onDidChangeVisibility(() => {
        if (view.visible !== false) {
          void controller.refresh();
        }
      });
      this.disposables.push(visDisp);
    }
    void controller.refresh();
  }

  async refreshIfVisible(): Promise<void> {
    if (this.controller && this.view && this.view.visible !== false) {
      await this.controller.refresh();
    }
  }

  async triggerServerRefresh(): Promise<void> {
    if (this.controller) {
      await this.controller.triggerServerRefresh();
    }
  }

  async toggleCurrentWorkspaceTracking(): Promise<{ tracked: boolean; projectName: string }> {
    const ctrl = this.controller ?? new MiniSidebarController(this.host, () => undefined);
    const current = ctrl.getState() ?? (await ctrl.refresh());
    const next = await ctrl.toggleTracking(!current.tracked, false);
    return { tracked: next.tracked, projectName: next.projectName };
  }

  private disposeViewListeners(): void {
    for (const d of this.disposables.splice(0)) {
      d.dispose();
    }
  }

  dispose(): void {
    this.disposeViewListeners();
    this.view = undefined;
    this.controller = undefined;
  }
}
