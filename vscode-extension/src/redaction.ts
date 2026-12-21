const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\b(?:api[-_]?key|token|secret)\s*[:=]\s*["']?[A-Za-z0-9._\-]{8,}["']?/gi
];

export function redactSensitiveText(text: string): string {
  let output = text;
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, "[REDACTED]");
  }
  return output;
}

/**
 * Recursively redacts strings anywhere in a JSON-like value (nested objects, arrays, e.g. Codex
 * `tool.input.command` or Claude `content: [{ type: "tool_use", input: ... }]` blocks). Keys are kept
 * as-is; non-string scalars pass through unchanged. A reference back to an ancestor is emitted as
 * "[CIRCULAR]" instead of recursing forever; shared (non-cyclic) references are copied normally.
 */
function redactValue(value: unknown, ancestors: WeakSet<object>): unknown {
  if (typeof value === "string") {
    return redactSensitiveText(value);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (ancestors.has(value)) {
    return "[CIRCULAR]";
  }
  ancestors.add(value);
  let out: unknown;
  if (Array.isArray(value)) {
    out = value.map((item) => redactValue(item, ancestors));
  } else {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      copy[key] = redactValue(item, ancestors);
    }
    out = copy;
  }
  ancestors.delete(value);
  return out;
}

/** Returns `payload` untouched when `enabled` is false; otherwise a redacted deep copy. Never mutates the input. */
export function maybeRedactPayload(payload: Record<string, unknown>, enabled: boolean): Record<string, unknown> {
  if (!enabled) {
    return payload;
  }
  return redactValue(payload, new WeakSet()) as Record<string, unknown>;
}
