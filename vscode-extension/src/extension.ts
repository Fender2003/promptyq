import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { ActivityTracker } from "./activity";
import { AgentRegistry, connectAdapterToCapture, resolveCodexCommand } from "./agents";
import { AttachmentHost } from "./attachmentHost";
import { SignInFlight, authorizeUrl, exchangeCode, newSignIn } from "./auth";
import {
  DiagnosticsSnapshotter,
  PromptIQCapture,
  detectExternalCliAgent,
  isRecognizedTestCommand
} from "./capture";
import type { SetupPort, WebPage } from "./chat";
import { mementoPrefs } from "./chat";
import { FileEventBuffer } from "./eventBuffer";
import { GitWorkspace, type WorkingTreeSummary } from "./git";
import { ChatHistoryStore } from "./history";
import {
  HudPanelManager,
  compileGuardrailAction,
  type HudHostPort
} from "./hudPanel";
import { startLoopback, type LoopbackListener } from "./loopback";
import {
  LspBridge,
  extractDiagnosticCode,
  type RawDiagnostic,
  type RawDocumentSymbol
} from "./lspBridge";
import {
  MiniSidebarManager,
  isWorkspaceProjectTracked as resolveWorkspaceProjectTracked,
  type MiniSidebarHostPort
} from "./miniSidebar";
import { OwnershipTracker } from "./ownershipTracker";
import { PromptIQPanel } from "./panel";
import { PromptIQSidebarProvider } from "./sidebar";
import { chooseCallback, prepareCallback } from "./signInCallback";
import {
  STATUS_BAR_QUICK_PICK_ITEMS,
  StatsCollector,
  StatusBarController,
  formatQuotaReceiptText
} from "./statusBar";
import type { PromptyQMode } from "./types";
import { BatchUploader, isSafeEndpoint } from "./uploader";

let flushTimer: NodeJS.Timeout | undefined;
let uploaderRef: BatchUploader | undefined;
let captureRef: PromptIQCapture | undefined;
let statusBarRef: StatusBarController | undefined;
let hudManagerRef: HudPanelManager | undefined;
let miniSidebarRef: MiniSidebarManager | undefined;
let diffRefreshTimer: NodeJS.Timeout | undefined;
let pqInitTerminal: vscode.Terminal | undefined;

const ACCESS_TOKEN_SECRET = "promptyq.accessToken";
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;
const WELCOMED_KEY = "promptyq.welcomed";
const WELCOME_SNOOZE_KEY = "promptyq.welcomeSnoozedUntil";
const WELCOME_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;
const IGNORED_WATCH_PATH_RE = /(?:^|\/)(?:\.git|node_modules|dist|build|__pycache__|\.venv|venv|\.pytest_cache|\.promptyq)(?:\/|$)/;
const WORKSPACE_TRACKING_CACHE_TTL_MS = 2000;
const PQ_CLI_REFRESH_RE = /\bpq(?:-run|\s+(?:init|run|policy|stats|enable|disable|review|flush|statusline|tail|hud|mini|projects|on|off|status))\b/;

function backendBaseUrl(url: string): string {
  return url.trim().replace(/\/events\/batch\/?$/, "").replace(/\/+$/, "");
}

/** Reads `promptyq.<key>`, falling back to the pre-rename `promptiq.<key>` the user may still have set. */
function setting<T>(key: string, fallback: T): T {
  const cfg = vscode.workspace.getConfiguration("promptyq");
  const info = cfg.inspect<T>(key);
  if (info?.globalValue !== undefined || info?.workspaceValue !== undefined || info?.workspaceFolderValue !== undefined) {
    return cfg.get<T>(key, fallback);
  }
  const legacy = vscode.workspace.getConfiguration("promptiq").get<T>(key);
  return legacy !== undefined ? legacy : cfg.get<T>(key, fallback);
}

/**
 * Local testing only: `scripts/dev.sh` writes the local server address to `.dev-server-url` next to package.json.
 * Ignored unless the extension runs from source (Extension Development Host); published builds never read it.
 */
function devServerOverride(context: vscode.ExtensionContext): string | undefined {
  if (context.extensionMode !== vscode.ExtensionMode.Development) return undefined;
  try {
    return readFileSync(path.join(context.extensionPath, ".dev-server-url"), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

function configuredServerUrl(): string {
  const url = setting<string>("serverUrl", "") || backendBaseUrl(setting<string>("backendUrl", ""));
  return backendBaseUrl(url);
}

function configuredMode(): PromptyQMode {
  return setting<string>("mode", "passive") === "full" ? "full" : "passive";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Rejected/dropped events were permanently invalid and are no longer queued; mention them so nothing is silently lost. */
function uploadMessage(sent: number, uploader: BatchUploader): string {
  const skipped = uploader.rejectedCount + uploader.droppedCount;
  return `PromptyQ uploaded ${sent} buffered events${skipped ? ` (${skipped} invalid event(s) skipped so far)` : ""}`;
}

function severityLabel(severity: vscode.DiagnosticSeverity): "error" | "warning" | "information" | "hint" {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error:
      return "error";
    case vscode.DiagnosticSeverity.Warning:
      return "warning";
    case vscode.DiagnosticSeverity.Information:
      return "information";
    case vscode.DiagnosticSeverity.Hint:
      return "hint";
    default:
      return "information";
  }
}

function mapChangeReason(reason: vscode.TextDocumentChangeReason | undefined): "undo" | "redo" | "normal" {
  if (reason === undefined) return "normal";
  const enumObj = "TextDocumentChangeReason" in vscode
    ? (vscode as unknown as { TextDocumentChangeReason?: { Undo?: number; Redo?: number } }).TextDocumentChangeReason
    : undefined;
  const numeric = reason as unknown as number;
  if (numeric === (enumObj?.Undo ?? 1)) return "undo";
  if (numeric === (enumObj?.Redo ?? 2)) return "redo";
  return "normal";
}

function taskCommandLine(task: vscode.Task): string {
  const execution = task.execution;
  const str = (value: string | vscode.ShellQuotedString): string => (typeof value === "string" ? value : value.value);
  if (execution instanceof vscode.ShellExecution) {
    if (execution.commandLine) {
      return execution.commandLine;
    }
    return [execution.command, ...(execution.args ?? [])].filter((v) => v !== undefined).map((v) => str(v!)).join(" ");
  }
  if (execution instanceof vscode.ProcessExecution) {
    return [execution.process, ...execution.args].join(" ");
  }
  // npm/other provider tasks expose the script via the definition (e.g. { type: "npm", script: "test" }).
  const script = (task.definition as { script?: unknown }).script;
  return typeof script === "string" ? `${task.definition.type} run ${script}` : task.name;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const cfg = vscode.workspace.getConfiguration("promptyq");
  let serverUrl = backendBaseUrl(devServerOverride(context) ?? configuredServerUrl());
  const eventsEndpoint = (): string => (serverUrl ? `${serverUrl}/events/batch` : "");
  const redact = setting<boolean>("redactSensitiveContent", true);
  let captureEnabled = setting<boolean>("captureEnabled", false);
  let mode: PromptyQMode = configuredMode();
  let showClarityCards = setting<boolean>("showClarityCards", true);
  let clarityCardMinLines = Math.max(20, setting<number>("clarityCardMinLines", 120));
  const uploadIntervalMs = Math.max(60000, setting<number>("uploadIntervalMs", 300000));
  const codexPath = setting<string>("codexPath", "codex");
  const codexModel = setting<string | undefined>("codexModel", undefined);
  const storageDir = context.globalStorageUri.fsPath || path.join(os.homedir(), ".promptyq");
  const buffer = new FileEventBuffer(path.join(storageDir, "events-buffer.jsonl"));

  let accessToken = await context.secrets.get(ACCESS_TOKEN_SECRET);
  let uploader = new BatchUploader(buffer, { endpoint: eventsEndpoint(), accessToken });
  uploaderRef = uploader;

  const captureDiffs = setting<"full" | "stats" | "off">("captureDiffs", "full");
  const trackActivity = setting<boolean>("trackEditorActivity", true);
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
  const git = new GitWorkspace(workspaceRoot);

  // Passive capture works 100% independently of agents.ts; joined cleanly by project_id + UTC timestamps.
  const capture = new PromptIQCapture(
    buffer,
    { sessionId: vscode.env.sessionId, userId: "local" },
    redact,
    captureEnabled,
    {
      snapshotter: captureDiffs === "off" ? undefined : {
        snapshot: () => git.snapshot(),
        diff: async (base, head) => (await git.diff(base, head, captureDiffs === "full")) as Record<string, unknown> | null
      }
    }
  );
  captureRef = capture;

  let projectIdentity: { id: string; name: string } | undefined;
  let lastPassiveTree: string | null = null;
  let cachedSummary: WorkingTreeSummary | null = null;

  let workspaceTrackedCache: { value: boolean; checkedAt: number; projectId: string } | null = null;
  let workspaceTrackedInflight: Promise<boolean> | null = null;

  const currentProjectId = (): string =>
    projectIdentity?.id ?? (workspaceRoot ? path.basename(workspaceRoot) : "");

  const refreshWorkspaceProjectTracked = async (force = false): Promise<boolean> => {
    const pid = currentProjectId();
    const now = Date.now();
    if (
      !force &&
      workspaceTrackedCache &&
      workspaceTrackedCache.projectId === pid &&
      now - workspaceTrackedCache.checkedAt < WORKSPACE_TRACKING_CACHE_TTL_MS
    ) {
      return workspaceTrackedCache.value;
    }
    if (!force && workspaceTrackedInflight) {
      return workspaceTrackedInflight;
    }
    const check = resolveWorkspaceProjectTracked(workspaceRoot, pid)
      .then((tracked) => {
        workspaceTrackedCache = { value: tracked, checkedAt: Date.now(), projectId: pid };
        return tracked;
      })
      .catch(() => workspaceTrackedCache?.value ?? false)
      .finally(() => {
        if (workspaceTrackedInflight === check) {
          workspaceTrackedInflight = null;
        }
      });
    workspaceTrackedInflight = check;
    return check;
  };

  /** Checks per-project opt-in tracking state (matching `pq_projects.py` pre-init semantics). */
  const isWorkspaceProjectTracked = (): Promise<boolean> => refreshWorkspaceProjectTracked(false);

  /** Fast synchronous check for high-frequency IDE callbacks, refreshing the cache asynchronously when stale. */
  const isWorkspaceProjectTrackedSync = (): boolean => {
    if (process.env.PROMPTYQ_TRACK_ALL === "1") {
      return true;
    }
    const pid = currentProjectId();
    if (workspaceTrackedCache && workspaceTrackedCache.projectId === pid) {
      if (Date.now() - workspaceTrackedCache.checkedAt >= WORKSPACE_TRACKING_CACHE_TTL_MS) {
        void refreshWorkspaceProjectTracked(false);
      }
      return workspaceTrackedCache.value;
    }
    void refreshWorkspaceProjectTracked(true);
    if (workspaceRoot) {
      if (existsSync(path.join(workspaceRoot, ".promptyq", "disabled"))) {
        return false;
      }
      if (existsSync(path.join(workspaceRoot, ".promptyq", "enabled"))) {
        return true;
      }
    }
    return !existsSync(path.join(os.homedir(), ".promptyq", "projects.json"));
  };

  const ownership = new OwnershipTracker();
  const activity = new ActivityTracker(capture, { ownership });

  const relative = (uri: vscode.Uri): string | undefined =>
    uri.scheme === "file" && vscode.workspace.getWorkspaceFolder(uri) ? vscode.workspace.asRelativePath(uri, false) : undefined;
  const diagnosticsPath = (uri: vscode.Uri): string => relative(uri) ?? uri.fsPath;

  const readRawDiagnostics = (uri: vscode.Uri): RawDiagnostic[] =>
    vscode.languages.getDiagnostics(uri).map((d) => ({
      severity: severityLabel(d.severity),
      message: d.message,
      code: extractDiagnosticCode(d.code, d.source),
      source: d.source,
      line: d.range.start.line + 1
    }));

  // Live reader for full lines in currently open documents (catches suppression directives completed across keystrokes).
  const readOpenDocumentLine = (relFile: string, lineOneBased: number): string | undefined => {
    const docs = vscode.workspace.textDocuments ?? [];
    for (const doc of docs) {
      if (diagnosticsPath(doc.uri) === relFile) {
        const idx = lineOneBased - 1;
        if (idx >= 0 && idx < doc.lineCount) {
          return doc.lineAt(idx).text;
        }
      }
    }
    return undefined;
  };

  let statusBar!: StatusBarController;
  let hudManager!: HudPanelManager;
  let miniSidebar!: MiniSidebarManager;

  // IDE LSP Diagnostic Delta, Suppression Laundering Detector, and Document Symbol Bridge.
  const lspBridge = new LspBridge({
    sink: capture,
    readLine: readOpenDocumentLine,
    onSuppressionAlert: (alert) => {
      statusBar.setSuppressionWarningCount(lspBridge.getSuppressionAlerts().length);
      vscode.window.setStatusBarMessage(
        `$(warning) PromptyQ: Suppression directive (${alert.directives.join(", ")}) cleared diagnostics in ${alert.file_path}`,
        6000
      );
      void hudManager.refreshIfOpen();
      void miniSidebar.refreshIfVisible();
    }
  });

  const refreshDocumentSymbols = async (uri: vscode.Uri): Promise<void> => {
    const file = relative(uri);
    if (!file) return;
    try {
      const raw = await vscode.commands.executeCommand<unknown>("vscode.executeDocumentSymbolProvider", uri);
      if (Array.isArray(raw)) {
        lspBridge.refreshSymbols(file, raw as RawDocumentSymbol[]);
      }
    } catch {
      // Language server may not expose symbols for this file type.
    }
  };

  const diagnosticsSnapshotter = new DiagnosticsSnapshotter<vscode.Uri>({
    key: (uri) => uri.toString(),
    path: diagnosticsPath,
    read: (uri) =>
      vscode.languages.getDiagnostics(uri).map((d) => ({
        severity: severityLabel(d.severity),
        message: d.message,
        file: diagnosticsPath(uri),
        line: d.range.start.line
      })),
    record: async (diagnostics, files) => {
      if (!(await isWorkspaceProjectTracked())) {
        return;
      }
      const deltas = lspBridge.consumePendingDeltas(files);
      const anchors = files.flatMap((f) => lspBridge.getSymbolAnchors(f)).slice(0, 120);
      return capture.onDiagnosticsSnapshot(diagnostics, files, {
        ...(deltas.length ? { diagnostics_delta: deltas } : {}),
        ...(anchors.length ? { symbol_anchors: anchors } : {})
      });
    }
  });

  // Sign-in and consent state drive setup state & optional chat views; changes apply without reload.
  const setupChanged = new vscode.EventEmitter<void>();
  const syncContexts = (): void => {
    void vscode.commands.executeCommand("setContext", "promptyq.signedIn", Boolean(accessToken));
    void vscode.commands.executeCommand("setContext", "promptyq.mode", mode);
  };
  setupChanged.event(syncContexts);
  syncContexts();

  let account: { email?: string; canOpenAdmin: boolean } = { canOpenAdmin: false };
  const markSignedOut = async (notify: boolean): Promise<void> => {
    await context.secrets.delete(ACCESS_TOKEN_SECRET);
    accessToken = undefined;
    account = { canOpenAdmin: false };
    uploader = new BatchUploader(buffer, { endpoint: eventsEndpoint() });
    uploaderRef = uploader;
    setupChanged.fire();
    void hudManager.refreshIfOpen();
    void miniSidebar.refreshIfVisible();
    if (notify) {
      const choice = await vscode.window.showWarningMessage(
        "You were signed out of PromptyQ (password changed or session expired). Captured work is kept on this machine.", "Sign In");
      if (choice) await vscode.commands.executeCommand("promptyq.connect");
    }
  };

  /** A 401 means the server no longer accepts this token (password changed, account disabled, expired). */
  const handleUploadError = async (error: unknown): Promise<boolean> => {
    if (accessToken && errorText(error).includes("HTTP 401")) {
      await markSignedOut(true);
      return true;
    }
    return false;
  };

  const refreshAccount = async (): Promise<void> => {
    if (!accessToken || !serverUrl || !isSafeEndpoint(serverUrl)) return;
    try {
      const response = await fetch(`${serverUrl}/me`, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (response.status === 401) return markSignedOut(true);
      if (!response.ok) return;
      const me = (await response.json()) as { email?: string; can_open_admin?: boolean };
      account = { email: me.email, canOpenAdmin: Boolean(me.can_open_admin) };
      setupChanged.fire();
      void hudManager.refreshIfOpen();
      void miniSidebar.refreshIfVisible();
    } catch {
      // Offline: keep the current state; the next upload or panel action tries again.
    }
  };

  const openWebPage = async (page: WebPage, projectId?: string): Promise<void> => {
    if (!serverUrl || !isSafeEndpoint(serverUrl)) {
      vscode.window.showWarningMessage("Run ‘PromptyQ: Sign In’ first to set the server address.");
      return;
    }
    const qs = page === "dashboard" && projectId ? `?project=${encodeURIComponent(projectId)}` : "";
    let url = `${serverUrl}/${page}${qs}`;
    // Dashboard and settings open already signed in via a one-time code in the URL fragment (never logged by servers).
    // The admin page always asks for its own sign-in.
    if (page !== "admin" && accessToken) {
      try {
        const response = await fetch(`${serverUrl}/auth/web-handoff`, { method: "POST", headers: { Authorization: `Bearer ${accessToken}` } });
        if (response.status === 401) return markSignedOut(true);
        if (response.ok) url += `#handoff=${encodeURIComponent(((await response.json()) as { code: string }).code)}`;
      } catch {
        // Open the page anyway; it offers its own sign-in.
      }
    }
    await vscode.env.openExternal(url as unknown as vscode.Uri);
  };

  const runPqInitInTerminal = (): void => {
    if (!pqInitTerminal || pqInitTerminal.exitStatus !== undefined) {
      pqInitTerminal = vscode.window.createTerminal({ name: "PromptyQ Setup", cwd: workspaceRoot });
    }
    pqInitTerminal.show(false);
    pqInitTerminal.sendText("pq init", true);
  };

  const refreshWorkingTreeHunks = async (options: {
    attributeToAi?: boolean;
    emitPassiveDiff?: boolean;
    cliAgent?: string;
  } = {}): Promise<WorkingTreeSummary | null> => {
    const summary = await git.workingTreeSummary(captureDiffs === "full").catch(() => null);
    cachedSummary = summary;
    ownership.setDiffHunks(summary?.hunks ?? [], {
      attributeToAi: options.attributeToAi,
      source: options.attributeToAi ? "external_ai" : "git_diff"
    });
    if (options.emitPassiveDiff && captureDiffs !== "off" && (await isWorkspaceProjectTracked())) {
      const nextTree = await git.snapshot().catch(() => null);
      if (nextTree && lastPassiveTree && nextTree !== lastPassiveTree) {
        const diff = await git.diff(lastPassiveTree, nextTree, captureDiffs === "full").catch(() => null);
        if (diff) {
          await capture.onPassiveDiffSnapshot(
            diff as unknown as Record<string, unknown>,
            options.cliAgent ? "terminal_cli" : "external_ai",
            options.cliAgent
          );
          // Feed newly added patch lines to LspBridge so external AI disk writes are also checked for suppression laundering.
          if (diff.patch) {
            recordAddedPatchLinesToLsp(diff.patch, lspBridge);
          }
        }
      }
      if (nextTree) {
        lastPassiveTree = nextTree;
      }
    }
    void hudManager.refreshIfOpen();
    void miniSidebar.refreshIfVisible();
    return summary;
  };

  const scheduleDiffRefresh = (options: { attributeToAi?: boolean; emitPassiveDiff?: boolean; cliAgent?: string } = {}): void => {
    if (diffRefreshTimer) {
      clearTimeout(diffRefreshTimer);
    }
    diffRefreshTimer = setTimeout(() => {
      diffRefreshTimer = undefined;
      void refreshWorkingTreeHunks(options);
    }, 1500);
    diffRefreshTimer.unref?.();
  };

  // Real-time status bar quota & token burn meter (reads local cache / spool.sqlite3 / remote cockpit).
  const statsCollector = new StatsCollector({
    getServerUrl: () => serverUrl,
    getAccessToken: () => accessToken,
    getProjectId: () => projectIdentity?.id,
    onUnauthorized: () => markSignedOut(true)
  });
  const rightAlignment: vscode.StatusBarAlignment =
    "StatusBarAlignment" in vscode
      ? ((vscode as unknown as { StatusBarAlignment?: { Right?: vscode.StatusBarAlignment } }).StatusBarAlignment?.Right ?? (2 as vscode.StatusBarAlignment))
      : (2 as vscode.StatusBarAlignment);
  const statusBarItem = vscode.window.createStatusBarItem(rightAlignment, 100);
  statusBar = new StatusBarController({
    item: statusBarItem,
    collector: statsCollector,
    commandId: "promptyq.statusBarMenu",
    getMode: () => mode,
    getProjectName: () => projectIdentity?.name,
    setIntervalFn: (fn, ms) => {
      const h = setInterval(fn, ms);
      h.unref?.();
      return h;
    },
    onStatsUpdated: () => {
      void hudManager.refreshIfOpen();
      void miniSidebar.refreshIfVisible();
    }
  });
  statusBarRef = statusBar;

  // Non-intrusive Passive Cockpit HUD Webview Manager.
  const hudHost: HudHostPort = {
    getMode: () => mode,
    getAuthState: () => ({
      signedIn: Boolean(accessToken),
      recording: captureEnabled,
      email: account.email,
      serverUrl,
      accessToken
    }),
    getProject: () => projectIdentity,
    getWorkspaceRoot: () => workspaceRoot,
    getShowClarityCards: () => showClarityCards,
    getClarityCardMinLines: () => clarityCardMinLines,
    getStats: () => statsCollector.refresh(),
    getWorkingTreeSummary: async () => cachedSummary ?? (await refreshWorkingTreeHunks()),
    getSymbolAnchors: () => lspBridge.getSymbolAnchors(),
    getCurrentDiagnostics: () => lspBridge.getCurrentDiagnostics(),
    getSuppressionAlerts: () => lspBridge.getSuppressionAlerts(),
    dismissSuppressionAlert: (filePath) => {
      lspBridge.dismissSuppressionAlert(filePath);
      statusBar.setSuppressionWarningCount(lspBridge.getSuppressionAlerts().length);
    },
    recordClarityCardShown: async (card) => {
      await capture.onClarityCardShown({
        card_id: card.id,
        title: card.title,
        file_path: card.filePath,
        changed_lines: card.changedLines,
        files_count: card.filesCount,
        source: card.source
      });
    },
    recordMicroProbeAnswered: async (probe, grade) => {
      await capture.onMicroProbeAnswered({
        probe_id: probe.id,
        kind: "diff_spotter",
        file_path: probe.filePath,
        selected_line: grade.selectedLine,
        target_line_no: grade.targetLineNo,
        passed: grade.passed,
        source: "hud"
      });
    },
    recordPolicyApplied: async (result) => {
      await capture.onPolicyApplied({
        policy_id: result.policyId,
        file_path: path.relative(workspaceRoot, result.filePath),
        rule_count: result.ruleCount,
        source: result.source
      });
    },
    runPqInit: runPqInitInTerminal,
    openDashboard: () => void openWebPage("dashboard"),
    copyQuotaReceipt: async (stats) => {
      const receipt = formatQuotaReceiptText(stats, projectIdentity?.name);
      await vscode.env.clipboard.writeText(receipt);
    },
    openFileAtLine: async (filePath, line) => {
      const absPath = path.isAbsolute(filePath) ? filePath : path.join(workspaceRoot, filePath);
      try {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absPath));
        const targetLine = Math.max(0, Math.min(doc.lineCount - 1, line - 1));
        const pos = new vscode.Position(targetLine, 0);
        await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos) });
      } catch {
        vscode.window.showWarningMessage(`PromptyQ could not open ${filePath}:${line}`);
      }
    },
    signIn: () => void vscode.commands.executeCommand("promptyq.connect"),
    enableCapture: () => void vscode.commands.executeCommand("promptyq.enableCapture")
  };

  hudManager = new HudPanelManager(hudHost, () => {
    const media = vscode.Uri.joinPath(context.extensionUri, "media");
    const panel = vscode.window.createWebviewPanel("promptyq.hud", "PromptyQ Cockpit", vscode.ViewColumn.Beside, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [media]
    });
    return {
      panel,
      scriptUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "hud.js")).toString(),
      styleUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "hud.css")).toString()
    };
  });
  hudManagerRef = hudManager;

  // Collapsible Mini-Sidebar (`promptyq.miniSidebar`) visible in both passive and full modes.
  const miniSidebarHost: MiniSidebarHostPort = {
    getAuthState: hudHost.getAuthState,
    getProject: hudHost.getProject,
    getWorkspaceRoot: hudHost.getWorkspaceRoot,
    getShowClarityCards: hudHost.getShowClarityCards,
    getClarityCardMinLines: hudHost.getClarityCardMinLines,
    getStats: hudHost.getStats,
    getWorkingTreeSummary: hudHost.getWorkingTreeSummary,
    getSymbolAnchors: hudHost.getSymbolAnchors,
    getCurrentDiagnostics: hudHost.getCurrentDiagnostics,
    getSuppressionAlerts: hudHost.getSuppressionAlerts,
    recordMicroProbeAnswered: hudHost.recordMicroProbeAnswered,
    openDashboard: (pid) => void openWebPage("dashboard", pid),
    openHud: () => void hudManager.open(false),
    openFileAtLine: hudHost.openFileAtLine,
    signIn: hudHost.signIn,
    copyText: async (text) => {
      await vscode.env.clipboard.writeText(text);
    },
    onTrackingChanged: (enabled) => {
      workspaceTrackedCache = { value: enabled, checkedAt: Date.now(), projectId: currentProjectId() };
      if (enabled) {
        if (vscode.window.activeTextEditor) {
          const uri = vscode.window.activeTextEditor.document.uri;
          lspBridge.seedDiagnostics(diagnosticsPath(uri), readRawDiagnostics(uri));
          void refreshDocumentSymbols(uri);
        }
        if (captureEnabled) {
          diagnosticsSnapshotter.resync(vscode.languages.getDiagnostics().map(([uri]) => uri));
        }
      }
    }
  };
  miniSidebar = new MiniSidebarManager(miniSidebarHost);
  miniSidebarRef = miniSidebar;

  const miniSidebarViewProvider: vscode.WebviewViewProvider & vscode.Disposable = {
    resolveWebviewView(view: vscode.WebviewView): void {
      const media = vscode.Uri.joinPath(context.extensionUri, "media");
      view.webview.options = { enableScripts: true, localResourceRoots: [media] };
      const scriptUri = view.webview.asWebviewUri(vscode.Uri.joinPath(media, "mini.js")).toString();
      const styleUri = view.webview.asWebviewUri(vscode.Uri.joinPath(media, "mini.css")).toString();
      miniSidebar.resolveView(view, scriptUri, styleUri);
    },
    dispose(): void {
      miniSidebar.dispose();
    }
  };

  // Seed per-project opt-in tracking cache before passive listeners start firing.
  await refreshWorkspaceProjectTracked(true);

  // Resolve git project identity (`sha256(normalized_git_origin)[:16]`) + initial passive snapshot.
  void git.identity()
    .then((project) => {
      projectIdentity = project;
      capture.setProject(project);
      void refreshWorkspaceProjectTracked(true);
      statusBar.render(statusBar.current());
      void statusBar.refresh();
      void miniSidebar.refreshIfVisible();
    })
    .catch(() => undefined);
  if (captureDiffs !== "off") {
    void git.snapshot().then((tree) => { lastPassiveTree = tree; }).catch(() => undefined);
  }
  void refreshWorkingTreeHunks();
  statusBar.start();

  // Optional Agent Chat runtime — lazily instantiated ONLY in "full" mode or when `promptyq.open` is invoked!
  const setup: SetupPort = {
    current: () => ({ signedIn: Boolean(accessToken), recording: captureEnabled, email: account.email, canOpenAdmin: account.canOpenAdmin }),
    open: (page) => void openWebPage(page),
    openExternal: (url) => {
      if (/^https?:\/\//i.test(url)) void vscode.env.openExternal(vscode.Uri.parse(url));
    },
    followUpBehavior: () => (setting<string>("followUpBehavior", "queue") === "steer" ? "steer" : "queue"),
    agentPrefs: mementoPrefs(context.workspaceState),
    signOut: () => void vscode.commands.executeCommand("promptyq.signOut"),
    onChange: (listener) => setupChanged.event(listener),
    signIn: () => void vscode.commands.executeCommand("promptyq.connect"),
    enableCapture: () => void vscode.commands.executeCommand("promptyq.enableCapture")
  };

  interface ChatRuntime {
    registry: AgentRegistry;
    history: ChatHistoryStore;
    attachments: AttachmentHost;
    sidebarProvider: PromptIQSidebarProvider;
  }
  let chatRuntime: ChatRuntime | undefined;
  const ensureChatRuntime = (): ChatRuntime => {
    if (chatRuntime) return chatRuntime;
    const codexCommand = (): string => resolveCodexCommand(codexPath, vscode.extensions.getExtension("openai.chatgpt")?.extensionPath);
    const registry = new AgentRegistry(
      workspaceRoot,
      codexCommand,
      codexModel,
      (context.extension.packageJSON as { version?: string }).version
    );
    const history = ChatHistoryStore.forWorkspace(
      storageDir,
      createHash("sha256").update(path.resolve(workspaceRoot)).digest("hex").slice(0, 16)
    );
    const attachments = new AttachmentHost(storageDir);
    void attachments.cleanup();
    const sidebarProvider = new PromptIQSidebarProvider(
      context.extensionUri,
      registry,
      (adapter) => connectAdapterToCapture(adapter, capture),
      setup,
      history,
      attachments
    );
    chatRuntime = { registry, history, attachments, sidebarProvider };
    return chatRuntime;
  };

  const lazySidebarProvider: vscode.WebviewViewProvider & vscode.Disposable = {
    resolveWebviewView(view: vscode.WebviewView): void {
      ensureChatRuntime().sidebarProvider.resolveWebviewView(view);
    },
    dispose(): void {
      chatRuntime?.sidebarProvider.dispose();
    }
  };
  if (mode === "full") {
    ensureChatRuntime();
  }

  const signIns = new SignInFlight(); // single-flight: a new sign-in replaces the one in progress
  const loopbacks = new Set<LoopbackListener>(); // open sign-in listeners, incl. retired ones; all closed on deactivate
  context.subscriptions.push({
    dispose: () => {
      signIns.supersedePending();
      for (const listener of loopbacks) listener.close();
      loopbacks.clear();
    }
  });

  const ensureServer = async (): Promise<boolean> => {
    if (!serverUrl) {
      const entered = await vscode.window.showInputBox({
        prompt: "PromptyQ server address", placeHolder: "https://app.example.com", ignoreFocusOut: true,
        validateInput: (v) => (isSafeEndpoint(backendBaseUrl(v)) ? undefined : "Use an https:// address (http:// only for localhost)")
      });
      if (!entered) return false;
      serverUrl = backendBaseUrl(entered);
      await cfg.update("serverUrl", serverUrl, vscode.ConfigurationTarget.Global);
    }
    if (!isSafeEndpoint(serverUrl)) {
      vscode.window.showErrorMessage("PromptyQ: the server address must use https:// (plain http:// is only allowed for localhost). Fix ‘promptyq.serverUrl’ in settings.");
      return false;
    }
    return true;
  };

  const completeSignIn = async (token: string, email?: string): Promise<void> => {
    signIns.supersedePending(); // signed in (any way): close a pending browser sign-in's notification and listener
    await context.secrets.store(ACCESS_TOKEN_SECRET, token);
    accessToken = token;
    uploader = new BatchUploader(buffer, { endpoint: eventsEndpoint(), accessToken });
    uploaderRef = uploader;
    account = { email, canOpenAdmin: false };
    setupChanged.fire();
    void refreshAccount();
    void statusBar.refresh();
    if (!captureEnabled) {
      const choice = await vscode.window.showInformationMessage(
        `Signed in to PromptyQ${email ? ` as ${email}` : ""}. Turn on recording so your work is evaluated?`, "Turn On Recording");
      if (choice) await vscode.commands.executeCommand("promptyq.enableCapture");
      return;
    }
    vscode.window.showInformationMessage(`Signed in to PromptyQ${email ? ` as ${email}` : ""}.`);
    try {
      const sent = await uploader.flushAll();
      vscode.window.setStatusBarMessage(uploadMessage(sent, uploader), 5000);
    } catch (uploadError) {
      vscode.window.showWarningMessage(`PromptyQ connected, but buffered upload will retry: ${errorText(uploadError)}`);
    }
  };

  const runCompileGuardrail = async (): Promise<void> => {
    try {
      const result = await compileGuardrailAction({
        workspaceRoot,
        serverUrl,
        accessToken,
        projectId: projectIdentity?.id,
        projectName: projectIdentity?.name,
        alerts: lspBridge.getSuppressionAlerts()
      });
      await capture.onPolicyApplied({
        policy_id: result.policyId,
        file_path: path.relative(workspaceRoot, result.filePath),
        rule_count: result.ruleCount,
        source: result.source
      });
      vscode.window.showInformationMessage(`PromptyQ: ${result.message}`);
      void hudManager.refreshIfOpen();
    } catch (error) {
      vscode.window.showErrorMessage(`PromptyQ guardrail compilation failed: ${errorText(error)}`);
    }
  };

  // Seed diagnostics & symbols for already-active editor if present.
  if (vscode.window.activeTextEditor) {
    const uri = vscode.window.activeTextEditor.document.uri;
    lspBridge.seedDiagnostics(diagnosticsPath(uri), readRawDiagnostics(uri));
    void refreshDocumentSymbols(uri);
  }

  context.subscriptions.push(
    setupChanged,
    { dispose: () => statusBar.dispose() },
    { dispose: () => hudManager.dispose() },
    miniSidebarViewProvider,
    vscode.window.registerWebviewViewProvider("promptyq.miniSidebar", miniSidebarViewProvider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    vscode.commands.registerCommand("promptyq.toggleProjectTracking", async () => {
      const result = await miniSidebar.toggleCurrentWorkspaceTracking();
      vscode.window.setStatusBarMessage(
        result.tracked
          ? `PromptyQ: Tracking enabled for ${result.projectName}`
          : `PromptyQ: Paused tracking for ${result.projectName}`,
        4000
      );
    }),
    {
      dispose: () => {
        if (diffRefreshTimer) {
          clearTimeout(diffRefreshTimer);
          diffRefreshTimer = undefined;
        }
      }
    },
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("promptyq.captureEnabled") || event.affectsConfiguration("promptiq.captureEnabled")) {
        const wasEnabled = captureEnabled;
        captureEnabled = setting<boolean>("captureEnabled", false);
        capture.setEnabled(captureEnabled);
        if (captureEnabled && !wasEnabled && isWorkspaceProjectTrackedSync()) {
          diagnosticsSnapshotter.resync(vscode.languages.getDiagnostics().map(([uri]) => uri));
        }
        setupChanged.fire();
        void hudManager.refreshIfOpen();
        void miniSidebar.refreshIfVisible();
      }
      if (event.affectsConfiguration("promptyq.mode")) {
        mode = configuredMode();
        if (mode === "full") {
          ensureChatRuntime();
        }
        setupChanged.fire();
        statusBar.render(statusBar.current());
        void hudManager.refreshIfOpen();
        void miniSidebar.refreshIfVisible();
      }
      if (event.affectsConfiguration("promptyq.showClarityCards") || event.affectsConfiguration("promptyq.clarityCardMinLines")) {
        showClarityCards = setting<boolean>("showClarityCards", true);
        clarityCardMinLines = Math.max(20, setting<number>("clarityCardMinLines", 120));
        void hudManager.refreshIfOpen();
        void miniSidebar.refreshIfVisible();
      }
      if (event.affectsConfiguration("promptyq.followUpBehavior")) {
        setupChanged.fire();
      }
    }),
    lazySidebarProvider,
    vscode.window.registerWebviewViewProvider("promptyq.workspace", lazySidebarProvider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("promptyq.openHud", async () => {
      await hudManager.open(false);
    }),
    vscode.commands.registerCommand("promptyq.runPqInit", () => {
      runPqInitInTerminal();
    }),
    vscode.commands.registerCommand("promptyq.compileGuardrail", async () => {
      await runCompileGuardrail();
    }),
    vscode.commands.registerCommand("promptyq.statusBarMenu", async () => {
      const picked = await vscode.window.showQuickPick(
        STATUS_BAR_QUICK_PICK_ITEMS.map((item) => ({ ...item })),
        { placeHolder: "PromptyQ Passive Cockpit — select an action" }
      );
      if (!picked) return;
      switch (picked.id) {
        case "openHud":
          await hudManager.open(false);
          return;
        case "openDashboard":
          await openWebPage("dashboard");
          return;
        case "runPqInit":
          runPqInitInTerminal();
          return;
        case "copyReceipt": {
          const stats = await statusBar.refresh();
          await vscode.env.clipboard.writeText(formatQuotaReceiptText(stats, projectIdentity?.name));
          vscode.window.setStatusBarMessage("PromptyQ: Copied verified Quota Receipt to clipboard", 4000);
          return;
        }
        case "compileGuardrail":
          await runCompileGuardrail();
          return;
      }
    }),
    vscode.commands.registerCommand("promptyq.recordPromptSubmitted", async (text: string, activeFile: string, selectionText: string | null) => {
      await capture.onPromptSubmitted(text ?? "", activeFile ?? "", selectionText ?? null);
    }),
    vscode.commands.registerCommand("promptyq.recordResponseReceived", async (text: string, codeBlocks: string[]) => {
      await capture.onResponseReceived(text ?? "", Array.isArray(codeBlocks) ? codeBlocks : []);
    }),
    vscode.commands.registerCommand("promptyq.recordAccepted", async (suggestionId: string, insertedText: string | null) => {
      await capture.onAccepted(suggestionId ?? "", insertedText ?? null);
    }),
    vscode.commands.registerCommand("promptyq.recordRejected", async (suggestionId: string) => {
      await capture.onRejected(suggestionId ?? "");
    }),
    vscode.commands.registerCommand("promptyq.flushNow", async () => {
      try {
        const sent = await uploader.flushAll();
        vscode.window.setStatusBarMessage(uploadMessage(sent, uploader), 3000);
      } catch (error) {
        if (!(await handleUploadError(error))) {
          vscode.window.showWarningMessage(`PromptyQ upload failed (events are kept and retried): ${errorText(error)}`);
        }
      }
    }),
    vscode.window.registerUriHandler({
      handleUri: (uri) => {
        if (uri.path !== "/auth-callback") return;
        if (signIns.callback(uri.query) === "rejected") {
          vscode.window.showWarningMessage("PromptyQ: that sign-in link is from an earlier or different sign-in, so it was ignored. Finish the sign-in in the browser tab opened last.");
        }
      }
    }),
    vscode.commands.registerCommand("promptyq.connect", async () => {
      if (!(await ensureServer())) return;
      const pending = newSignIn();
      const attempt = signIns.start(pending, SIGN_IN_TIMEOUT_MS);
      let ended = false;
      attempt.onSettled(() => { ended = true; });
      const callbackChoice = chooseCallback(setting<string>("signInCallback", "auto"),
        { remoteName: vscode.env.remoteName, desktop: vscode.env.uiKind === vscode.UIKind.Desktop });
      const { redirectUri } = await prepareCallback({
        choice: callbackChoice, attempt, timeoutMs: SIGN_IN_TIMEOUT_MS, startLoopback,
        editorRedirect: async () => (await vscode.env.asExternalUri(vscode.Uri.parse(`${vscode.env.uriScheme}://${context.extension.id}/auth-callback`))).toString(true),
        track: (listener) => {
          loopbacks.add(listener);
          void listener.whenClosed.then(() => loopbacks.delete(listener));
        }
      });
      if (ended) return;
      const outcome = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "PromptyQ: finish signing in in your browser…", cancellable: true },
        (_progress, cancelled) => {
          cancelled.onCancellationRequested(() => attempt.cancel());
          void vscode.env.openExternal(authorizeUrl(serverUrl, redirectUri, pending) as unknown as vscode.Uri);
          return attempt.outcome;
        }
      );
      if (outcome.kind === "superseded") return;
      if (outcome.kind !== "code") {
        const choice = await vscode.window.showWarningMessage("PromptyQ sign-in was not completed.", "Try Again", "Use Email and Password");
        if (choice === "Try Again") await vscode.commands.executeCommand("promptyq.connect");
        if (choice === "Use Email and Password") await vscode.commands.executeCommand("promptyq.signInWithPassword");
        return;
      }
      try {
        const result = await exchangeCode(serverUrl, outcome.code, pending, fetch, redirectUri);
        await completeSignIn(result.access_token, result.user?.email);
      } catch (error) {
        vscode.window.showErrorMessage(`PromptyQ sign-in failed: ${errorText(error)}`);
      }
    }),
    vscode.commands.registerCommand("promptyq.signInWithPassword", async () => {
      if (!(await ensureServer())) return;
      const email = await vscode.window.showInputBox({ prompt: "PromptyQ email", ignoreFocusOut: true });
      if (!email) return;
      const password = await vscode.window.showInputBox({ prompt: "PromptyQ password", password: true, ignoreFocusOut: true });
      if (!password) return;
      try {
        const response = await fetch(`${serverUrl}/auth/login`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password })
        });
        const body = await response.json().catch(() => ({})) as { access_token?: string; detail?: unknown };
        if (body.detail === "password_change_required") {
          const open = await vscode.window.showWarningMessage(
            "Your admin gave you a temporary password. Use ‘PromptyQ: Sign In’ (browser) to set your own password.", "Sign In in Browser");
          if (open) await vscode.commands.executeCommand("promptyq.connect");
          return;
        }
        if (!response.ok || !body.access_token) throw new Error(typeof body.detail === "string" ? body.detail : `HTTP ${response.status}`);
        await completeSignIn(body.access_token, email);
      } catch (error) {
        vscode.window.showErrorMessage(`PromptyQ sign-in failed: ${errorText(error)}`);
      }
    }),
    vscode.commands.registerCommand("promptyq.signOut", async () => {
      const confirm = await vscode.window.showWarningMessage(
        `Sign out of PromptyQ${account.email ? ` (${account.email})` : ""}?`, { modal: true }, "Sign Out");
      if (confirm !== "Sign Out") return;
      if (accessToken && serverUrl && isSafeEndpoint(serverUrl)) {
        await fetch(`${serverUrl}/auth/logout`, { method: "POST", headers: { Authorization: `Bearer ${accessToken}` } }).catch(() => undefined);
      }
      await markSignedOut(false);
      vscode.window.showInformationMessage("Signed out of PromptyQ. Captured events stay on this machine until you sign in again.");
    }),
    vscode.commands.registerCommand("promptyq.openDashboard", () => openWebPage("dashboard")),
    vscode.commands.registerCommand("promptyq.openSettings", () => openWebPage("settings")),
    vscode.commands.registerCommand("promptyq.enableCapture", async () => {
      const choice = await vscode.window.showWarningMessage(
        "PromptyQ will capture, for scoring: prompts and agent responses; agent and terminal commands with exit codes; "
          + "compiler/lint diagnostics and document symbols; test outcomes; a code diff of agent changes (a git snapshot that never changes your files or staging area); "
          + "which files and diff hunks you view/scroll, hand edits vs external writes, Undo/Redo on AI lines, and window focus. "
          + "This is uploaded to the PromptyQ server you sign in to; known secret patterns are redacted before upload, and raw image pixel data is never uploaded. "
          + "Diffs and editor activity can be reduced or turned off in settings (promptyq.captureDiffs, promptyq.trackEditorActivity), and capture can be switched off any time (‘PromptyQ: Disable Capture’).",
        { modal: true }, "Turn On Recording"
      );
      if (choice === "Turn On Recording") {
        await cfg.update("captureEnabled", true, vscode.ConfigurationTarget.Global);
        vscode.window.showInformationMessage("PromptyQ is now recording passively. Use your native CLI agents or editor as usual.");
      }
    }),
    vscode.commands.registerCommand("promptyq.disableCapture", async () => {
      await cfg.update("captureEnabled", false, vscode.ConfigurationTarget.Global);
      vscode.window.showInformationMessage("PromptyQ recording is off. Nothing more is captured until you turn it on again.");
    }),
    vscode.commands.registerCommand("promptyq.open", () => {
      const runtime = ensureChatRuntime();
      new PromptIQPanel(
        context.extensionUri,
        runtime.registry,
        (adapter) => connectAdapterToCapture(adapter, capture),
        setup,
        runtime.history,
        runtime.attachments
      );
    }),
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (!isWorkspaceProjectTrackedSync()) return;
      const file = relative(doc.uri);
      if (!file) return;
      lspBridge.seedDiagnostics(file, readRawDiagnostics(doc.uri));
      void refreshDocumentSymbols(doc.uri);
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (!isWorkspaceProjectTrackedSync()) return;
      const file = relative(doc.uri);
      if (!file) return;
      ownership.recordHumanSave(file);
      void refreshDocumentSymbols(doc.uri);
      scheduleDiffRefresh();
    }),
    vscode.workspace.onDidChangeTextDocument(async (evt) => {
      if (!(await isWorkspaceProjectTracked())) {
        return;
      }
      for (const c of evt.contentChanges) {
        await capture.onDocumentChange([c.range.start.line, c.range.end.line], c.text);
      }
      const file = relative(evt.document.uri);
      if (!file || evt.contentChanges.length === 0) {
        return;
      }

      // Buffer edited lines + pre-edit diagnostics for real-time suppression laundering detection.
      const editedLines: Array<{ line: number; text: string }> = [];
      for (const c of evt.contentChanges) {
        const start = c.range.start.line;
        const addedSpan = c.text.split("\n").length;
        const end = Math.min(evt.document.lineCount - 1, start + Math.max(0, addedSpan - 1));
        for (let ln = start; ln <= end; ln += 1) {
          editedLines.push({ line: ln + 1, text: evt.document.lineAt(ln).text });
        }
      }
      if (editedLines.length > 0) {
        lspBridge.recordEditedLines(file, editedLines, readRawDiagnostics(evt.document.uri));
      }

      // Distinguish human keyboard edits, external AI replacements, and Undo/Redo on recent AI lines.
      const classified = ownership.classifyDocumentEdit({
        file,
        focused: vscode.window.state.focused,
        isActiveEditor: vscode.window.activeTextEditor?.document === evt.document,
        reason: mapChangeReason(evt.reason),
        changes: evt.contentChanges
      });

      if (classified.classification === "undo" && classified.overlapsRecentAiLines) {
        await capture.onUndoRevert(file, classified.affectedRange, classified.aiOverlapLines);
      } else if (classified.classification === "redo" && classified.overlapsRecentAiLines) {
        await capture.onEditAfterAi(file, classified.affectedRange, classified.newText, "redo", classified.aiOverlapLines);
      } else if (classified.classification === "human") {
        if (trackActivity) {
          activity.humanEdit(file, classified.linesChanged);
        }
        if (classified.shouldEmitEditAfterAccept) {
          await capture.onEditAfterAi(
            file,
            classified.affectedRange,
            classified.newText,
            "human_edit_on_ai_lines",
            classified.aiOverlapLines
          );
        }
      } else if (classified.classification === "external_ai") {
        await capture.onExternalFileChanged(file, classified.linesChanged, "bulk_replace");
        scheduleDiffRefresh({ attributeToAi: true, emitPassiveDiff: true });
      }
    }),
    // Diagnostics delta + real-time suppression laundering + throttled snapshots.
    vscode.languages.onDidChangeDiagnostics((evt) => {
      if (!isWorkspaceProjectTrackedSync()) {
        return;
      }
      for (const uri of evt.uris) {
        const file = diagnosticsPath(uri);
        void lspBridge.onDiagnosticsChanged(file, readRawDiagnostics(uri));
      }
      diagnosticsSnapshotter.notify(evt.uris);
    }),
    { dispose: () => diagnosticsSnapshotter.dispose() },
    vscode.tasks.onDidEndTaskProcess(async (evt) => {
      if (!(await isWorkspaceProjectTracked())) {
        return;
      }
      const task = evt.execution.task;
      const command = taskCommandLine(task);
      const isTest = task.group?.id === vscode.TaskGroup.Test.id || isRecognizedTestCommand(command);
      await capture.onUserCommand(command, evt.exitCode, isTest);
    }),
    { dispose: () => activity.dispose() }
  );

  // Passive FileSystemWatcher for external CLI disk writes (Claude Code, Codex CLI, Gemini CLI, Cursor).
  const watcher = vscode.workspace.createFileSystemWatcher("**/*");
  if (watcher) {
    const isTrackingMarkerFile = (file: string): boolean =>
      file === ".promptyq/enabled" || file === ".promptyq/disabled";
    const handleExternalFsEvent = (uri: vscode.Uri): void => {
      const file = relative(uri);
      if (!file) return;
      if (isTrackingMarkerFile(file)) {
        void refreshWorkspaceProjectTracked(true).then(() => miniSidebar.refreshIfVisible());
        return;
      }
      if (IGNORED_WATCH_PATH_RE.test(file)) return;
      if (!isWorkspaceProjectTrackedSync()) return;
      const result = ownership.recordExternalDiskWrite(file);
      if (result.isExternalAi) {
        void capture.onExternalFileChanged(file, 1, "disk_write");
        scheduleDiffRefresh({ attributeToAi: true, emitPassiveDiff: true });
      }
    };
    const handleExternalFsDelete = (uri: vscode.Uri): void => {
      const file = relative(uri);
      if (file && isTrackingMarkerFile(file)) {
        void refreshWorkspaceProjectTracked(true).then(() => miniSidebar.refreshIfVisible());
      }
    };
    context.subscriptions.push(
      watcher,
      watcher.onDidChange(handleExternalFsEvent),
      watcher.onDidCreate(handleExternalFsEvent),
      watcher.onDidDelete(handleExternalFsDelete)
    );
  }

  if (trackActivity) {
    context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (!isWorkspaceProjectTrackedSync()) return;
        const file = editor ? relative(editor.document.uri) : undefined;
        activity.activeEditor(file);
        if (editor && file) {
          lspBridge.seedDiagnostics(file, readRawDiagnostics(editor.document.uri));
          void refreshDocumentSymbols(editor.document.uri);
        }
      }),
      vscode.window.onDidChangeTextEditorVisibleRanges((evt) => {
        if (!isWorkspaceProjectTrackedSync()) return;
        const file = relative(evt.textEditor.document.uri);
        if (file && evt.visibleRanges.length > 0) {
          // Convert VS Code 0-based lines to 1-based lines to align with git unified diff hunks.
          activity.visibleRanges(
            file,
            evt.visibleRanges.map((r) => ({ startLine: r.start.line + 1, endLine: r.end.line + 1 }))
          );
        }
      }),
      vscode.window.onDidChangeWindowState((state) => {
        if (!isWorkspaceProjectTrackedSync()) return;
        activity.windowFocus(state.focused);
      })
    );

    // Shell integration (VS Code >= 1.93) tracks native external CLI terminal sessions (`claude`, `codex`, `gemini`, `pq-run`, tests).
    const winExt = vscode.window as {
      onDidStartTerminalShellExecution?: typeof vscode.window.onDidStartTerminalShellExecution;
      onDidEndTerminalShellExecution?: typeof vscode.window.onDidEndTerminalShellExecution;
    };
    const executionSnapshots = new WeakMap<object, { cliAgent: string | null; baseTree: string | null }>();

    if (winExt.onDidStartTerminalShellExecution) {
      context.subscriptions.push(winExt.onDidStartTerminalShellExecution((evt) => {
        if (!isWorkspaceProjectTrackedSync()) return;
        const command = evt.execution.commandLine.value;
        const cliAgent = detectExternalCliAgent(command);
        if (cliAgent) {
          ownership.markExternalAgentStarted(cliAgent);
          const entry = { cliAgent, baseTree: null as string | null };
          executionSnapshots.set(evt.execution as unknown as object, entry);
          if (captureDiffs !== "off") {
            void git.snapshot().then((tree) => { entry.baseTree = tree; }).catch(() => undefined);
          }
        }
      }));
    }

    if (winExt.onDidEndTerminalShellExecution) {
      context.subscriptions.push(winExt.onDidEndTerminalShellExecution(async (evt) => {
        const command = evt.execution.commandLine.value;
        if (!command.trim()) return;
        const isPqCliCommand = PQ_CLI_REFRESH_RE.test(command);
        if (isPqCliCommand) {
          await refreshWorkspaceProjectTracked(true);
        }
        if (!(await isWorkspaceProjectTracked())) {
          if (isPqCliCommand) {
            void statusBar.refresh();
            void hudManager.refreshIfOpen();
            void miniSidebar.refreshIfVisible();
          }
          return;
        }
        const tracked = executionSnapshots.get(evt.execution as unknown as object);
        const cliAgent = tracked?.cliAgent ?? detectExternalCliAgent(command);
        await capture.onUserCommand(command, evt.exitCode, isRecognizedTestCommand(command), cliAgent);

        if (cliAgent) {
          ownership.markExternalAgentEnded(cliAgent);
          if (captureDiffs !== "off" && tracked?.baseTree) {
            const headTree = await git.snapshot().catch(() => null);
            if (headTree && headTree !== tracked.baseTree) {
              const diff = await git.diff(tracked.baseTree, headTree, captureDiffs === "full").catch(() => null);
              if (diff) {
                await capture.onPassiveDiffSnapshot(
                  diff as unknown as Record<string, unknown>,
                  "terminal_cli",
                  cliAgent
                );
                if (diff.patch) {
                  recordAddedPatchLinesToLsp(diff.patch, lspBridge);
                }
              }
              lastPassiveTree = headTree;
            }
          }
          scheduleDiffRefresh({ attributeToAi: true, cliAgent });
          void statusBar.refresh();
        } else if (isPqCliCommand) {
          void statusBar.refresh();
          void hudManager.refreshIfOpen();
          void miniSidebar.refreshIfVisible();
        }
      }));
    }
  }

  flushTimer = setInterval(async () => {
    try {
      await uploader.flushAll();
    } catch (error) {
      // Keep events in buffer; retry on next interval (or sign in again after a 401).
      await handleUploadError(error);
    }
  }, uploadIntervalMs);
  flushTimer.unref?.();
  void refreshAccount();

  if (!accessToken && Date.now() > context.globalState.get<number>(WELCOME_SNOOZE_KEY, 0)) {
    if (!context.globalState.get<boolean>(WELCOMED_KEY)) {
      void context.globalState.update(WELCOMED_KEY, true);
      // Passive mode NEVER forces a clone chat sidebar open; only Full mode opens the Activity Bar view.
      if (mode === "full") {
        void vscode.commands.executeCommand("workbench.view.extension.promptyq");
      }
    }
    void vscode.window.showInformationMessage(
      "PromptyQ Passive IDE Bridge is ready. Sign in or open the Cockpit HUD to track quota savings and mastery.",
      "Open Cockpit HUD",
      "Sign In",
      "Later"
    ).then(async (choice) => {
      if (choice === "Open Cockpit HUD") await vscode.commands.executeCommand("promptyq.openHud");
      if (choice === "Sign In") await vscode.commands.executeCommand("promptyq.connect");
      if (choice === "Later") await context.globalState.update(WELCOME_SNOOZE_KEY, Date.now() + WELCOME_SNOOZE_MS);
    });
  }
}

/** Extracts newly added lines from a unified git diff patch and feeds them into `LspBridge` for suppression checks. */
function recordAddedPatchLinesToLsp(patch: string, lspBridge: LspBridge): void {
  const byFile = new Map<string, Array<{ line: number; text: string }>>();
  let currentFile: string | null = null;
  let lineNo = 0;

  for (const rawLine of patch.split(/\r?\n/)) {
    if (rawLine.startsWith("+++ ")) {
      const target = rawLine.slice(4).trim();
      currentFile = target === "/dev/null" ? null : target.replace(/^"|"$/g, "").replace(/^b\//, "");
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(rawLine);
      lineNo = m ? Number.parseInt(m[1], 10) : 1;
      continue;
    }
    if (!currentFile) continue;
    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      const list = byFile.get(currentFile) ?? [];
      list.push({ line: lineNo, text: rawLine.slice(1) });
      byFile.set(currentFile, list);
      lineNo += 1;
    } else if (!rawLine.startsWith("-")) {
      lineNo += 1;
    }
  }

  for (const [file, lines] of byFile) {
    lspBridge.recordEditedLines(file, lines);
  }
}

export async function deactivate(): Promise<void> {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = undefined;
  }
  if (diffRefreshTimer) {
    clearTimeout(diffRefreshTimer);
    diffRefreshTimer = undefined;
  }
  statusBarRef?.dispose();
  statusBarRef = undefined;
  hudManagerRef?.dispose();
  hudManagerRef = undefined;
  miniSidebarRef?.dispose();
  miniSidebarRef = undefined;
  pqInitTerminal = undefined;

  if (uploaderRef) {
    try {
      await uploaderRef.flushAll({ maxRetries: 0 }); // shutting down: one attempt, no backoff waits
    } catch {
      // Keep buffered events for next startup.
    }
  }
  uploaderRef = undefined;
  captureRef = undefined;
}
