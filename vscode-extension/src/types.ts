export type PromptIQEventType =
  // v1/v2 canonical events (all 26 preserved for backwards compatibility)
  | "prompt_submitted"
  | "response_received"
  | "tool_use"
  | "tool_started"
  | "tool_completed"
  | "file_changed"
  | "command_started"
  | "command_completed"
  | "test_completed"
  | "error"
  | "session_started"
  | "session_ended"
  | "turn_started"
  | "turn_completed"
  | "permission_request"
  | "permission_decision"
  | "accepted"
  | "rejected"
  | "edit_after_accept"
  | "revert"
  | "test_run"
  | "diagnostics_snapshot"
  | "diff_snapshot"
  | "file_viewed"
  | "human_edit"
  | "window_focus"
  // v3.2 canonical events
  | "image_attachment"
  | "file_attachment"
  | "slash_command_invoked"
  | "mode_changed"
  | "mcp_tool_call"
  | "skill_invoked"
  | "subagent_started"
  | "subagent_stopped"
  | "instructions_loaded"
  | "context_compacted"
  | "pq_run_distilled"
  | "circuit_breaker_triggered"
  | "clarity_card_shown"
  | "micro_probe_answered"
  | "policy_applied"
  | "interview_event"
  | "gateway_receipt";

/** Canonical v3.2 alias for PromptIQEventType. */
export type EventType = PromptIQEventType;

export const ALL_EVENT_TYPES: readonly PromptIQEventType[] = [
  "prompt_submitted",
  "response_received",
  "tool_use",
  "tool_started",
  "tool_completed",
  "file_changed",
  "command_started",
  "command_completed",
  "test_completed",
  "error",
  "session_started",
  "session_ended",
  "turn_started",
  "turn_completed",
  "permission_request",
  "permission_decision",
  "accepted",
  "rejected",
  "edit_after_accept",
  "revert",
  "test_run",
  "diagnostics_snapshot",
  "diff_snapshot",
  "file_viewed",
  "human_edit",
  "window_focus",
  "image_attachment",
  "file_attachment",
  "slash_command_invoked",
  "mode_changed",
  "mcp_tool_call",
  "skill_invoked",
  "subagent_started",
  "subagent_stopped",
  "instructions_loaded",
  "context_compacted",
  "pq_run_distilled",
  "circuit_breaker_triggered",
  "clarity_card_shown",
  "micro_probe_answered",
  "policy_applied",
  "interview_event",
  "gateway_receipt",
] as const;

export type PromptyQMode = "passive" | "full";

/** Pixel-free metadata for an attached image. Raw pixel/base64 data is never stored or uploaded. */
export interface ImageAttachmentMeta {
  mime: string;
  bytes: number;
  width?: number | null;
  height?: number | null;
  intent_hint?: string;
}

export interface SessionEvent {
  id: string;
  session_id: string;
  user_id: string;
  turn_index: number;
  event_type: PromptIQEventType;
  timestamp: string;
  payload: Record<string, unknown>;
}

export interface PendingBufferedEvent {
  id: string;
  payload: SessionEvent;
}

export interface LineRange {
  startLine: number;
  endLine: number;
}

export interface DiffHunk {
  file_path: string;
  start_line: number;
  end_line: number;
  added?: number;
  removed?: number;
}

export interface ViewportOverlapResult {
  range: LineRange;
  hunkOverlapRatio: number;
  viewedHunkLines: number;
  totalHunkLines: number;
}

export interface DiagnosticsDelta {
  file: string;
  errors_before: number;
  errors_after: number;
  warnings_before: number;
  warnings_after: number;
  resolved_codes: string[];
  new_codes: string[];
}

export interface SymbolAnchor {
  name: string;
  kind: string;
  file: string;
  startLine: number;
  endLine: number;
  containerName?: string;
}

export interface SuppressionFinding {
  kind: string;
  directive: string;
  line: number;
  snippet: string;
}

export interface SuppressionAlert {
  kind: "suppression_laundering";
  breaker_type: "suppression_laundering";
  file_path: string;
  diagnostics_delta: DiagnosticsDelta;
  findings: SuppressionFinding[];
  directives: string[];
  message: string;
  detected_at: string;
}

export interface QuotaStatsSnapshot {
  quotaMultiplier: number;
  tokensSaved: number;
  pqRunTokensSaved: number;
  breakerTokensSaved: number;
  bucketAVerifiedBytes: number;
  pqRunCount: number;
  spinLocksPrevented: number;
  suppressionAlerts: number;
  totalTokensUsed: number;
  astCyclesPrevented?: number;
  usdSaved?: number;
  netTokenRoi?: number;
  source: "cache" | "spool" | "remote" | "idle";
  updatedAt: string;
}

export interface ClarityCardData {
  id: string;
  title: string;
  filePath: string;
  lineStart: number;
  lineEnd: number;
  changedLines: number;
  filesCount: number;
  whatChanged: string;
  hiddenAssumptionsRisks: string[];
  oneThingToCheck: string;
  source: "remote" | "local";
}

export interface DiffSpotterLine {
  line_no: number;
  code: string;
}

export interface DiffSpotterProbe {
  id: string;
  title: string;
  skillKey: string;
  filePath: string;
  lineStart: number;
  lineEnd: number;
  estimatedSeconds: number;
  prompt: string;
  lines: DiffSpotterLine[];
  targetLineNo?: number;
  acceptedLines?: number[];
  explanation?: string;
  remediation?: string;
  source: "remote" | "local";
}

export interface DiffSpotterGrade {
  probeId: string;
  passed: boolean;
  selectedLine: number;
  targetLineNo: number;
  feedback: string;
  explanation: string;
  remediation: string;
}

export interface AgentHookStatus {
  agent: "claude" | "codex" | "gemini";
  label: string;
  configPath: string;
  configExists: boolean;
  installedEvents: string[];
  expectedEvents: number;
  status: "connected" | "partial" | "not_configured";
}

export interface HudState {
  mode: PromptyQMode;
  signedIn: boolean;
  recording: boolean;
  email?: string;
  projectName?: string;
  projectId?: string;
  stats: QuotaStatsSnapshot;
  clarityCard: ClarityCardData | null;
  diffSpotter: DiffSpotterProbe | null;
  probeGrade: DiffSpotterGrade | null;
  suppressionAlerts: SuppressionAlert[];
  agentHooks: AgentHookStatus[];
  notice?: { tone: "info" | "success" | "warn" | "error"; text: string } | null;
}
