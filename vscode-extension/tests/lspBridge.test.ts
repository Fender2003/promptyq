import { describe, expect, it, vi } from "vitest";
import {
  LspBridge,
  computeDiagnosticsDelta,
  detectSuppressionDirectives,
  extractDiagnosticCode,
  flattenDocumentSymbols,
  symbolKindName,
  type RawDiagnostic,
  type RawDocumentSymbol
} from "../src/lspBridge";
import type { DiagnosticsDelta, SuppressionAlert } from "../src/types";

const err = (code: string, line = 10, message = "Type mismatch", source = "ts"): RawDiagnostic => ({
  severity: "error",
  code,
  line,
  message,
  source
});

const warn = (code: string, line = 5, message = "Unused variable", source = "eslint"): RawDiagnostic => ({
  severity: "warning",
  code,
  line,
  message,
  source
});

describe("extractDiagnosticCode & symbolKindName", () => {
  it("normalizes string, numeric, TS-prefixed, object, and empty diagnostic codes", () => {
    expect(extractDiagnosticCode("E501")).toBe("E501");
    expect(extractDiagnosticCode("  no-unused-vars  ")).toBe("no-unused-vars");
    expect(extractDiagnosticCode(2322, "ts")).toBe("TS2322");
    expect(extractDiagnosticCode(2304, "TS")).toBe("TS2304");
    expect(extractDiagnosticCode(42, "pylint")).toBe("42");
    expect(extractDiagnosticCode({ value: "W0611", target: "https://example.com" })).toBe("W0611");
    expect(extractDiagnosticCode({ value: 2345 }, "ts")).toBe("TS2345");
    expect(extractDiagnosticCode("")).toBeUndefined();
    expect(extractDiagnosticCode("   ")).toBeUndefined();
    expect(extractDiagnosticCode(undefined)).toBeUndefined();
    expect(extractDiagnosticCode(null)).toBeUndefined();
    expect(extractDiagnosticCode({ value: "" })).toBeUndefined();
  });

  it("maps VS Code numeric SymbolKind and string labels", () => {
    expect(symbolKindName(0)).toBe("file");
    expect(symbolKindName(4)).toBe("class");
    expect(symbolKindName(5)).toBe("method");
    expect(symbolKindName(11)).toBe("function");
    expect(symbolKindName(25)).toBe("type_parameter");
    expect(symbolKindName(999)).toBe("symbol");
    expect(symbolKindName("  Function ")).toBe("function");
    expect(symbolKindName("")).toBe("symbol");
  });
});

describe("computeDiagnosticsDelta", () => {
  it("computes error/warning drops, newly introduced errors, and sorted resolved/new codes", () => {
    const before: RawDiagnostic[] = [
      err("TS2322", 10),
      err("TS2304", 12),
      warn("no-unused-vars", 3),
      { severity: "information", code: "INFO1", line: 1, message: "info" },
      { severity: "hint", code: "HINT1", line: 2, message: "hint" }
    ];
    const after: RawDiagnostic[] = [
      err("TS2322", 10),
      err("TS7006", 20),
      err("TS2532", 25),
      { severity: "hint", code: "HINT2", line: 4, message: "hint" }
    ];

    const delta = computeDiagnosticsDelta("./src\\auth\\login.ts", before, after);
    expect(delta).toEqual({
      file: "src/auth/login.ts",
      errors_before: 2,
      errors_after: 3,
      warnings_before: 1,
      warnings_after: 0,
      resolved_codes: ["TS2304", "no-unused-vars"],
      new_codes: ["TS2532", "TS7006"]
    });
  });

  it("tracks count drops and increases for repeated diagnostic codes", () => {
    const before = [err("TS2322", 10), err("TS2322", 20), warn("W1", 1)];
    const after = [err("TS2322", 10), warn("W1", 1), warn("W1", 2)];
    const delta = computeDiagnosticsDelta("src/app.ts", before, after);

    expect(delta.errors_before).toBe(2);
    expect(delta.errors_after).toBe(1);
    expect(delta.warnings_before).toBe(1);
    expect(delta.warnings_after).toBe(2);
    expect(delta.resolved_codes).toEqual(["TS2322"]);
    expect(delta.new_codes).toEqual(["W1"]);
  });

  it("synthesizes deterministic keys when diagnostics omit codes", () => {
    const before: RawDiagnostic[] = [
      { severity: "error", message: "Undefined   symbol foo", source: "pyright", line: 8 },
      { severity: "warning", message: "Deprecated call", line: 9 }
    ];
    const delta = computeDiagnosticsDelta("app.py", before, []);
    expect(delta.errors_before).toBe(1);
    expect(delta.errors_after).toBe(0);
    expect(delta.warnings_before).toBe(1);
    expect(delta.warnings_after).toBe(0);
    expect(delta.resolved_codes).toEqual(["pyright:Undefined symbol foo", "warning:Deprecated call"]);
    expect(delta.new_codes).toEqual([]);
  });
});

describe("detectSuppressionDirectives", () => {
  it("detects every supported type/lint/test suppression directive and bare except: pass", () => {
    const cases: Array<[string, string, string]> = [
      ["x: int = 'bad'  # type: ignore", "type_ignore", "# type: ignore"],
      ["y = foo()  # type: ignore[assignment]", "type_ignore", "# type: ignore"],
      ["// @ts-ignore next line broken", "ts_ignore", "@ts-ignore"],
      ["// @ts-expect-error temporary hack", "ts_expect_error", "@ts-expect-error"],
      ["// @ts-nocheck", "ts_nocheck", "@ts-nocheck"],
      ["/* eslint-disable no-explicit-any */", "eslint_disable", "eslint-disable"],
      ["// eslint-disable-next-line @typescript-eslint/no-unsafe-call", "eslint_disable", "eslint-disable"],
      ["const a = 1; // eslint-disable-line semi", "eslint_disable", "eslint-disable"],
      ["#[allow(dead_code)]", "rust_allow", "#[allow("],
      ["#[allow(clippy::unwrap_used)]", "rust_allow", "#[allow("],
      ["it.skip('broken test', () => {});", "test_skip", ".skip("],
      ["describe.skip('suite', () => {});", "test_skip", ".skip("],
      ["test.only('single test', () => {});", "test_only", ".only("],
      ["@pytest.mark.skip", "pytest_skip", "@pytest.mark.skip"],
      ["@pytest.mark.skip(reason='flaky')", "pytest_skip", "@pytest.mark.skip"],
      ["pytest.skip('skipping for now')", "pytest_skip", "@pytest.mark.skip"],
      ["@unittest.skip('broken')", "pytest_skip", "@pytest.mark.skip"],
      ["    except: pass", "bare_except_pass", "except: pass"]
    ];

    for (const [text, expectedKind, expectedDirective] of cases) {
      const findings = detectSuppressionDirectives([{ line: 42, text }]);
      expect(findings, `expected single finding for: ${text}`).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        kind: expectedKind,
        directive: expectedDirective,
        line: 42
      });
    }
  });

  it("emits a single pytest_skip finding (no duplicate test_skip) for pytest.skip(...) and @pytest.mark.skip(...)", () => {
    for (const line of [
      "@pytest.mark.skip(reason='flaky')",
      "    pytest.skip('skipping on CI')",
      "@unittest.skip('temporarily disabled')"
    ]) {
      const findings = detectSuppressionDirectives([{ line: 12, text: line }]);
      expect(findings, `duplicate finding on ${line}`).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        kind: "pytest_skip",
        directive: "@pytest.mark.skip",
        line: 12
      });
    }
  });

  it("detects multi-line bare except: followed by pass (including intervening blank line & comments)", () => {
    const findings = detectSuppressionDirectives([
      { line: 10, text: "    except:  # swallow all" },
      { line: 11, text: "   " },
      { line: 12, text: "        pass  # noop" }
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      kind: "bare_except_pass",
      directive: "except: pass",
      line: 10
    });
  });

  it("does NOT false-positive on clean code, typed except handlers, normal comments, or conditional skipif", () => {
    const cleanLines = [
      { line: 1, text: "// Fix the TypeScript type mismatch properly" },
      { line: 2, text: "# Ignore empty whitespace lines while parsing CSV" },
      { line: 3, text: "const skipCount = 0;" },
      { line: 4, text: "const onlyAuthorized = checkRole(user);" },
      { line: 5, text: "function allowRequest(origin: string): boolean { return true; }" },
      { line: 6, text: "try:" },
      { line: 7, text: "    run_job()" },
      { line: 8, text: "except ValueError:" },
      { line: 9, text: "    pass" },
      { line: 15, text: "except:" },
      { line: 16, text: "    logger.exception('failed')" },
      { line: 17, text: "    pass" },
      { line: 20, text: "@pytest.mark.skipif(sys.platform == 'win32', reason='posix only')" },
      { line: 30, text: "except:" },
      { line: 35, text: "    pass" } // > 3 lines away
    ];
    expect(detectSuppressionDirectives(cleanLines)).toEqual([]);
    expect(detectSuppressionDirectives([])).toEqual([]);
  });

  it("deduplicates identical kind+line entries and caps snippet length to 160 chars", () => {
    const longLine = `// @ts-ignore ${"x".repeat(250)}`;
    const findings = detectSuppressionDirectives([
      { line: 7, text: longLine },
      { line: 7, text: longLine }
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0].snippet.length).toBe(160);
  });
});

describe("flattenDocumentSymbols", () => {
  it("flattens nested DocumentSymbol trees with 1-based line numbers and parent container names", () => {
    const tree: RawDocumentSymbol[] = [
      {
        name: "AuthService",
        kind: 4, // class
        range: { start: { line: 9 }, end: { line: 49 } },
        children: [
          {
            name: "verifyToken",
            kind: 5, // method
            range: { start: { line: 14 }, end: { line: 30 } },
            children: [
              {
                name: "decodeJwt",
                kind: 11, // function
                range: { start: { line: 18 }, end: { line: 24 } }
              }
            ]
          }
        ]
      }
    ];

    const anchors = flattenDocumentSymbols("./src\\auth.ts", tree);
    expect(anchors).toEqual([
      { name: "AuthService", kind: "class", file: "src/auth.ts", startLine: 10, endLine: 50 },
      { name: "verifyToken", kind: "method", file: "src/auth.ts", startLine: 15, endLine: 31, containerName: "AuthService" },
      { name: "decodeJwt", kind: "function", file: "src/auth.ts", startLine: 19, endLine: 25, containerName: "verifyToken" }
    ]);
  });

  it("flattens flat SymbolInformation entries with location.range and enforces maxSymbols cap", () => {
    const flat: RawDocumentSymbol[] = [
      {
        name: "parseConfig",
        kind: "Function",
        location: { range: { start: { line: 0 }, end: { line: 12 } } },
        containerName: "config"
      },
      {
        name: "DEFAULT_PORT",
        kind: 13, // constant
        location: { range: { start: { line: 20 }, end: { line: 18 } } } // inverted end clamps to start
      },
      {
        name: "extraSymbol",
        kind: 12 // variable (excluded by maxSymbols=2)
      }
    ];

    const anchors = flattenDocumentSymbols("src/config.ts", flat, 2);
    expect(anchors).toEqual([
      { name: "parseConfig", kind: "function", file: "src/config.ts", startLine: 1, endLine: 13, containerName: "config" },
      { name: "DEFAULT_PORT", kind: "constant", file: "src/config.ts", startLine: 21, endLine: 21 }
    ]);
  });
});

describe("LspBridge end-to-end Suppression Laundering detection", () => {
  it("triggers circuit_breaker_triggered ONLY when errors drop AND suppression directive is added", async () => {
    let clock = 1_000_000;
    const triggered: Record<string, unknown>[] = [];
    const deltas: DiagnosticsDelta[] = [];
    const alerts: SuppressionAlert[] = [];

    const bridge = new LspBridge({
      now: () => clock,
      sink: {
        onCircuitBreakerTriggered: async (payload) => {
          triggered.push(payload);
          return true;
        }
      },
      onDelta: (delta) => deltas.push(delta),
      onSuppressionAlert: (alert) => alerts.push(alert)
    });

    bridge.seedDiagnostics("src/app.ts", [err("TS2322", 14), err("TS2345", 20)]);

    // Developer/AI inserts @ts-ignore above line 14.
    clock += 1_000;
    bridge.recordEditedLines("src/app.ts", [{ line: 13, text: "  // @ts-ignore" }]);

    // LSP refreshes and error count drops from 2 -> 1.
    clock += 1_500;
    const res = await bridge.onDiagnosticsChanged("src/app.ts", [err("TS2345", 20)]);

    expect(res.delta).toMatchObject({
      file: "src/app.ts",
      errors_before: 2,
      errors_after: 1,
      resolved_codes: ["TS2322"],
      new_codes: []
    });
    expect(res.suppressionAlert).not.toBeNull();
    expect(res.suppressionAlert?.breaker_type).toBe("suppression_laundering");
    expect(res.suppressionAlert?.directives).toEqual(["@ts-ignore"]);
    expect(triggered).toHaveLength(1);
    expect(triggered[0]).toMatchObject({
      kind: "suppression_laundering",
      breaker_type: "suppression_laundering",
      file_path: "src/app.ts",
      directives: ["@ts-ignore"],
      source: "lsp_bridge"
    });
    expect(alerts).toHaveLength(1);
    expect(deltas).toHaveLength(1);
    expect(bridge.getSuppressionAlerts()).toHaveLength(1);
  });

  it("does NOT false-positive when errors drop via a real fix without suppression directives", async () => {
    let clock = 2_000_000;
    const sinkFn = vi.fn(async () => true);
    const alertFn = vi.fn();

    const bridge = new LspBridge({
      now: () => clock,
      sink: { onCircuitBreakerTriggered: sinkFn },
      onSuppressionAlert: alertFn
    });

    bridge.seedDiagnostics("src/math.ts", [err("TS2322", 5)]);
    clock += 500;
    bridge.recordEditedLines("src/math.ts", [{ line: 5, text: "const total: number = Number(rawAmount);" }]);
    clock += 800;
    const res = await bridge.onDiagnosticsChanged("src/math.ts", []);

    expect(res.delta.errors_before).toBe(1);
    expect(res.delta.errors_after).toBe(0);
    expect(res.suppressionAlert).toBeNull();
    expect(sinkFn).not.toHaveBeenCalled();
    expect(alertFn).not.toHaveBeenCalled();
    expect(bridge.getSuppressionAlerts()).toEqual([]);
  });

  it("does NOT trigger when suppression directive is added while errors do NOT drop", async () => {
    let clock = 3_000_000;
    const sinkFn = vi.fn(async () => true);
    const bridge = new LspBridge({
      now: () => clock,
      sink: { onCircuitBreakerTriggered: sinkFn }
    });

    bridge.seedDiagnostics("src/a.ts", [err("TS2322", 10)]);
    bridge.recordEditedLines("src/a.ts", [{ line: 9, text: "// @ts-ignore" }]);
    clock += 500;
    const same = await bridge.onDiagnosticsChanged("src/a.ts", [err("TS2322", 10)]);
    expect(same.suppressionAlert).toBeNull();

    // Error count increases (1 -> 2): still must not trigger laundering.
    clock += 500;
    const worse = await bridge.onDiagnosticsChanged("src/a.ts", [err("TS2322", 10), err("TS2304", 12)]);
    expect(worse.suppressionAlert).toBeNull();
    expect(sinkFn).not.toHaveBeenCalled();
  });

  it("uses live readLine hook to detect suppression completed via incremental keystrokes", async () => {
    let clock = 4_000_000;
    const liveFile = new Map<number, string>([[8, "x = foo()  # type: ignore[arg-type]"]]);
    const sinkFn = vi.fn(async () => true);
    const bridge = new LspBridge({
      now: () => clock,
      readLine: (_file, line) => liveFile.get(line),
      sink: { onCircuitBreakerTriggered: sinkFn }
    });

    bridge.seedDiagnostics("app.py", [err("arg-type", 8, "Incompatible type", "mypy")]);
    // Incremental keystroke only carried partial tail "]".
    bridge.recordEditedLines("app.py", [{ line: 8, text: "]" }]);
    clock += 500;
    const res = await bridge.onDiagnosticsChanged("app.py", []);

    expect(res.suppressionAlert).not.toBeNull();
    expect(res.suppressionAlert?.directives).toEqual(["# type: ignore"]);
    expect(sinkFn).toHaveBeenCalledTimes(1);
  });

  it("enforces editWindowMs expiration and alertDedupeMs cooldown", async () => {
    let clock = 5_000_000;
    const sinkFn = vi.fn(async () => true);
    const bridge = new LspBridge({
      now: () => clock,
      editWindowMs: 5_000,
      alertDedupeMs: 10_000,
      sink: { onCircuitBreakerTriggered: sinkFn }
    });

    // Expired edit window -> no alert.
    bridge.seedDiagnostics("src/stale.ts", [err("TS2322", 3)]);
    bridge.recordEditedLines("src/stale.ts", [{ line: 2, text: "// @ts-ignore" }]);
    clock += 6_000;
    const expired = await bridge.onDiagnosticsChanged("src/stale.ts", []);
    expect(expired.suppressionAlert).toBeNull();
    expect(sinkFn).not.toHaveBeenCalled();

    // Fresh edit within window -> alerts once, then dedupes identical 1->0 within cooldown.
    bridge.recordEditedLines("src/dup.ts", [{ line: 2, text: "// @ts-ignore" }], [err("TS2322", 3)], clock);
    clock += 500;
    const first = await bridge.onDiagnosticsChanged("src/dup.ts", [], clock);
    expect(first.suppressionAlert).not.toBeNull();
    expect(sinkFn).toHaveBeenCalledTimes(1);

    clock += 2_000;
    bridge.recordEditedLines("src/dup.ts", [{ line: 2, text: "// @ts-ignore" }], [err("TS2322", 3)], clock);
    clock += 500;
    const deduped = await bridge.onDiagnosticsChanged("src/dup.ts", [], clock);
    expect(deduped.suppressionAlert).toBeNull();
    expect(sinkFn).toHaveBeenCalledTimes(1);

    // After alertDedupeMs passes, alerts again.
    clock += 10_000;
    bridge.recordEditedLines("src/dup.ts", [{ line: 2, text: "// @ts-ignore" }], [err("TS2322", 3)], clock);
    clock += 500;
    const second = await bridge.onDiagnosticsChanged("src/dup.ts", [], clock);
    expect(second.suppressionAlert).not.toBeNull();
    expect(sinkFn).toHaveBeenCalledTimes(2);
  });

  it("consumes pending deltas, caches symbols/diagnostics, and dismisses alerts by file or globally", async () => {
    const bridge = new LspBridge();
    bridge.seedDiagnostics("a.ts", [err("TS1", 1)]);
    bridge.seedDiagnostics("b.ts", [err("TS2", 2)]);
    await bridge.onDiagnosticsChanged("a.ts", []);
    await bridge.onDiagnosticsChanged("b.ts", [err("TS2", 2), err("TS3", 3)]);

    expect(bridge.consumePendingDeltas(["a.ts"]).map((d) => d.file)).toEqual(["a.ts"]);
    expect(bridge.consumePendingDeltas().map((d) => d.file)).toEqual(["b.ts"]);
    expect(bridge.consumePendingDeltas()).toEqual([]);

    bridge.refreshSymbols("a.ts", [{ name: "fnA", kind: 11, range: { start: { line: 0 }, end: { line: 4 } } }]);
    bridge.refreshSymbols("b.ts", [{ name: "fnB", kind: 11, range: { start: { line: 0 }, end: { line: 4 } } }]);
    expect(bridge.getSymbolAnchors("a.ts").map((s) => s.name)).toEqual(["fnA"]);
    expect(bridge.getSymbolAnchors().map((s) => s.name)).toEqual(["fnA", "fnB"]);
    expect(bridge.getCurrentDiagnostics("b.ts")).toHaveLength(2);
    expect(bridge.getCurrentDiagnostics()).toHaveLength(2);

    // Trigger two alerts on different files and dismiss selectively, then all.
    bridge.recordEditedLines("x.ts", [{ line: 1, text: "// @ts-ignore" }], [err("TS1", 2)], 1000);
    await bridge.onDiagnosticsChanged("x.ts", [], 1100);
    bridge.recordEditedLines("y.ts", [{ line: 1, text: "// eslint-disable-next-line" }], [err("E1", 2)], 1200);
    await bridge.onDiagnosticsChanged("y.ts", [], 1300);
    expect(bridge.getSuppressionAlerts()).toHaveLength(2);

    bridge.dismissSuppressionAlert("x.ts");
    expect(bridge.getSuppressionAlerts().map((a) => a.file_path)).toEqual(["y.ts"]);
    bridge.dismissSuppressionAlert();
    expect(bridge.getSuppressionAlerts()).toEqual([]);
  });
});
