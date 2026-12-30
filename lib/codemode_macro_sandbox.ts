/**
 * @file lib/codemode_macro_sandbox.ts
 * @description Hardened local QuickJS WASM sandbox executor for
 * `CodeModeRunner` (`lib/code_mode.ts`) under Bun 1.4.5.
 *
 * Architectural note on `@cloudflare/codemode@0.5.7`:
 * The upstream `@cloudflare/codemode` package unconditionally imports
 * `DurableObject`, `RpcTarget`, and `WorkerEntrypoint` from the Cloudflare
 * Workers runtime built-in `cloudflare:workers`, and its `DynamicWorkerExecutor`
 * requires a Cloudflare `WorkerLoader` binding (`env.LOADER`). Neither exists
 * in local Bun processes.
 *
 * This module implements an isolated local QuickJS WASM runtime per execution:
 *  1. Zero network (`fetch`, `WebSocket`, `XMLHttpRequest`), zero filesystem
 *     (`fs`, `Bun`, `Deno`, `require`, `module`), and zero environment
 *     (`process`, `env`) globals.
 *  2. Frozen `tools` and `mcp` namespace Proxies exposing ONLY explicitly
 *     registered async host bindings, failing closed on any unknown tool access.
 *  3. Per-call timeouts (`McpToolHandler.withTimeout`), per-execution timeouts
 *     (both QuickJS interrupt deadline and host `McpToolHandler.withTimeout`),
 *     a strict max tool-call budget, a strict serialized output byte cap,
 *     AbortSignal cancellation, and `McpToolHandler.redactErrorText` on every
 *     error and captured log line.
 */

import {
  shouldInterruptAfterDeadline,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
} from "quickjs-emscripten";
import { McpToolHandler } from "./mcp_tool_handler.ts";
import { QuickJsSandboxPrimitives } from "./quickjs_sandbox_primitives.ts";
import { isRecord } from "./shared_primitives.ts";

const MAX_CODEMODE_GUEST_ARG_CHARS = 256_000 as const;

const DEFAULT_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const MIN_MEMORY_LIMIT_BYTES = 1 * 1024 * 1024;
const DEFAULT_MAX_STACK_BYTES = 1 * 1024 * 1024;

export type CodemodeToolBinding = (
  args: Readonly<Record<string, unknown>>,
) => Promise<unknown> | unknown;

interface CodemodeExecuteResult {
  readonly result: unknown;
  readonly toolCalls: number;
  readonly outputBytes: number;
  readonly logs: readonly string[];
}

export interface CodeModeSandboxNamespaces {
  readonly tools: Readonly<Record<string, CodemodeToolBinding>>;
  readonly mcp: Readonly<
    Record<string, Readonly<Record<string, CodemodeToolBinding>>>
  >;
}

export interface CodeModeSandboxOptions {
  readonly timeoutMs?: number | undefined;
  readonly perCallTimeoutMs?: number | undefined;
  readonly maxToolCalls?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly memoryLimitBytes?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

const DEFAULT_CODE_MODE_MAX_TOOL_CALLS = 100 as const;
const MAX_CODE_MODE_TOOL_CALLS_CEILING = 500 as const;
export const DEFAULT_CODE_MODE_MAX_OUTPUT_BYTES = 256_000 as const;
const MAX_CODE_MODE_TOOL_RESULT_CHARS = 2_000_000 as const;
const MAX_CODE_MODE_LOG_LINES = 200 as const;

type CodemodeErrorCode =
  | "ERR_CODEMODE_UNKNOWN_TOOL"
  | "ERR_CODEMODE_MAX_TOOL_CALLS"
  | "ERR_CODEMODE_OUTPUT_TOO_LARGE"
  | "ERR_CODEMODE_EXECUTION_FAILED"
  | "ERR_CODEMODE_TIMEOUT"
  | "ERR_CODEMODE_SERIALIZATION_FAILED"
  | "ERR_CODE_MODE_TIMEOUT"
  | "ERR_CODE_MODE_MAX_CALLS_EXCEEDED"
  | "ERR_CODE_MODE_TOOL_NOT_FOUND"
  | "ERR_CODE_MODE_ABORTED"
  | "ERR_CODE_MODE_OUTPUT_TOO_LARGE";

export class CodemodeSandboxError extends Error {
  readonly errorCode: CodemodeErrorCode;

  constructor(errorCode: CodemodeErrorCode, message: string) {
    super(McpToolHandler.redactErrorText(message));
    this.name = "CodemodeSandboxError";
    this.errorCode = errorCode;
  }
}

function positiveIntOr(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.max(1, Math.trunc(value));
}

function extractErrorCodeFromMessage(message: string): CodemodeErrorCode {
  if (message.includes("ERR_CODEMODE_UNKNOWN_TOOL")) {
    return "ERR_CODEMODE_UNKNOWN_TOOL";
  }
  if (message.includes("ERR_CODEMODE_MAX_TOOL_CALLS")) {
    return "ERR_CODEMODE_MAX_TOOL_CALLS";
  }
  if (message.includes("ERR_CODE_MODE_TOOL_NOT_FOUND")) {
    return "ERR_CODE_MODE_TOOL_NOT_FOUND";
  }
  if (message.includes("ERR_CODE_MODE_MAX_CALLS_EXCEEDED")) {
    return "ERR_CODE_MODE_MAX_CALLS_EXCEEDED";
  }
  if (message.includes("ERR_CODE_MODE_ABORTED")) {
    return "ERR_CODE_MODE_ABORTED";
  }
  if (message.includes("ERR_CODE_MODE_OUTPUT_TOO_LARGE")) {
    return "ERR_CODE_MODE_OUTPUT_TOO_LARGE";
  }
  if (message.includes("ERR_CODE_MODE_TIMEOUT")) {
    return "ERR_CODE_MODE_TIMEOUT";
  }
  if (message.includes("ERR_CODEMODE_OUTPUT_TOO_LARGE")) {
    return "ERR_CODEMODE_OUTPUT_TOO_LARGE";
  }
  if (
    message.includes("ERR_MCP_TOOL_TIMEOUT") ||
    message.includes("ERR_CODEMODE_TIMEOUT") ||
    message.includes("interrupted") ||
    message.includes("timed out")
  ) {
    return "ERR_CODEMODE_TIMEOUT";
  }
  if (message.includes("ERR_CODEMODE_SERIALIZATION_FAILED")) {
    return "ERR_CODEMODE_SERIALIZATION_FAILED";
  }
  return "ERR_CODEMODE_EXECUTION_FAILED";
}

function formatHostErrorForGuest(error: unknown): string {
  const rawMsg = error instanceof Error ? error.message : String(error);
  const redacted = McpToolHandler.redactErrorText(rawMsg);
  if (
    isRecord(error) &&
    typeof error.errorCode === "string" &&
    error.errorCode.trim() !== "" &&
    !redacted.includes(error.errorCode)
  ) {
    return `${error.errorCode}: ${redacted}`;
  }
  return redacted;
}

function toGuestValue(
  ctx: QuickJSContext,
  value: unknown,
  maxChars: number,
  label: string,
): QuickJSHandle {
  const encoded = JSON.stringify(value === undefined ? null : value);
  if (encoded === undefined) {
    throw new CodemodeSandboxError(
      "ERR_CODEMODE_SERIALIZATION_FAILED",
      `${label} could not be JSON-serialized`,
    );
  }
  if (encoded.length > maxChars) {
    throw new CodemodeSandboxError(
      "ERR_CODEMODE_OUTPUT_TOO_LARGE",
      `${label} exceeded ${maxChars} serialized chars`,
    );
  }
  const parsed = ctx.evalCode(`(${encoded})`, `${label}.json`);
  if (parsed.error) {
    const msg = QuickJsSandboxPrimitives.describeRedactedGuestError(
      ctx,
      parsed.error,
    );
    parsed.error.dispose();
    throw new CodemodeSandboxError(
      "ERR_CODEMODE_SERIALIZATION_FAILED",
      `Failed to marshal ${label} into sandbox: ${msg}`,
    );
  }
  return parsed.value;
}

function normalizeGuestArgs(raw: unknown): Readonly<Record<string, unknown>> {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (!isRecord(raw)) {
    throw new CodemodeSandboxError(
      "ERR_CODEMODE_SERIALIZATION_FAILED",
      "Tool binding arguments must be a plain JSON object",
    );
  }
  const encoded = JSON.stringify(raw);
  if (encoded === undefined || encoded.length > MAX_CODEMODE_GUEST_ARG_CHARS) {
    throw new CodemodeSandboxError(
      "ERR_CODEMODE_SERIALIZATION_FAILED",
      `Tool binding arguments exceeded ${MAX_CODEMODE_GUEST_ARG_CHARS} chars`,
    );
  }
  const cloned: unknown = JSON.parse(encoded);
  return isRecord(cloned) ? cloned : {};
}

/** Static-only QuickJS WASM sandbox for `CodeModeRunner` (`lib/code_mode.ts`). */
export class CodemodeMacroSandbox {
  private constructor() {}

  /**
   * Execute a transpiled `CodeModeRunner` script inside an isolated QuickJS
   * WASM sandbox with `tools.*` and `mcp.<server>.*` namespaces, zero
   * network/fs/env globals, per-call and per-execution timeouts, call budget,
   * AbortSignal cancellation, output byte cap, and redacted logs/errors.
   */
  static async executeCodeMode(
    code: string,
    namespaces: CodeModeSandboxNamespaces,
    options: CodeModeSandboxOptions = {},
  ): Promise<CodemodeExecuteResult> {
    const timeoutMs = positiveIntOr(options.timeoutMs, 30_000);
    const perCallTimeoutMs = Math.min(
      timeoutMs,
      positiveIntOr(options.perCallTimeoutMs, Math.min(timeoutMs, 10_000)),
    );
    const maxToolCalls = Math.min(
      MAX_CODE_MODE_TOOL_CALLS_CEILING,
      positiveIntOr(options.maxToolCalls, DEFAULT_CODE_MODE_MAX_TOOL_CALLS),
    );
    const maxOutputBytes = positiveIntOr(
      options.maxOutputBytes,
      DEFAULT_CODE_MODE_MAX_OUTPUT_BYTES,
    );
    const memoryLimitBytes = Math.max(
      MIN_MEMORY_LIMIT_BYTES,
      positiveIntOr(options.memoryLimitBytes, DEFAULT_MEMORY_LIMIT_BYTES),
    );
    const signal = options.signal;

    const QuickJS = await QuickJsSandboxPrimitives.loadQuickJs();
    const runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit(memoryLimitBytes);
    runtime.setMaxStackSize(DEFAULT_MAX_STACK_BYTES);
    runtime.setInterruptHandler(
      shouldInterruptAfterDeadline(Date.now() + timeoutMs),
    );

    const ctx = runtime.newContext();
    const cleanup: QuickJSHandle[] = [];
    const deferreds = new Set<QuickJSDeferredPromise>();
    const logs: string[] = [];
    let toolCalls = 0;
    let disposed = false;

    const pumpJobsSafe = (): void => {
      if (disposed) return;
      const pumped = runtime.executePendingJobs();
      if ("error" in pumped && pumped.error !== undefined) {
        pumped.error.dispose();
      }
    };

    const bindAsyncTool = (
      label: string,
      hostFn: CodemodeToolBinding,
    ): QuickJSHandle => {
      const fnHandle = ctx.newFunction(label, (argHandle) => {
        if (disposed) return ctx.undefined;
        if (signal?.aborted) {
          const reason =
            signal.reason instanceof Error
              ? signal.reason.message
              : typeof signal.reason === "string"
                ? signal.reason
                : "Script execution aborted.";
          return {
            error: ctx.newError(
              McpToolHandler.redactErrorText(
                reason.includes("ERR_CODE_MODE_ABORTED")
                  ? reason
                  : `ERR_CODE_MODE_ABORTED: ${reason}`,
              ),
            ),
          };
        }
        if (toolCalls + 1 > maxToolCalls) {
          return {
            error: ctx.newError(
              `ERR_CODE_MODE_MAX_CALLS_EXCEEDED: Script exceeded maximum permitted tool calls (${maxToolCalls}).`,
            ),
          };
        }
        toolCalls += 1;

        let argsObj: Readonly<Record<string, unknown>>;
        try {
          const rawArg: unknown =
            argHandle === undefined ? undefined : ctx.dump(argHandle);
          argsObj = normalizeGuestArgs(rawArg);
        } catch (error) {
          return { error: ctx.newError(formatHostErrorForGuest(error)) };
        }

        const deferred = ctx.newPromise();
        deferreds.add(deferred);

        void McpToolHandler.withTimeout(label, perCallTimeoutMs, () =>
          hostFn(argsObj),
        ).then(
          (resolved) => {
            if (disposed) return;
            try {
              const guestVal = toGuestValue(
                ctx,
                resolved,
                MAX_CODE_MODE_TOOL_RESULT_CHARS,
                label,
              );
              deferred.resolve(guestVal);
              guestVal.dispose();
            } catch (marshalError) {
              const errHandle = ctx.newError(
                formatHostErrorForGuest(marshalError),
              );
              deferred.reject(errHandle);
              errHandle.dispose();
            }
            pumpJobsSafe();
          },
          (rejected) => {
            if (disposed) return;
            const errHandle = ctx.newError(formatHostErrorForGuest(rejected));
            deferred.reject(errHandle);
            errHandle.dispose();
            pumpJobsSafe();
          },
        );

        return deferred.handle;
      });
      cleanup.push(fnHandle);
      return fnHandle;
    };

    try {
      const consoleObj = ctx.newObject();
      cleanup.push(consoleObj);
      for (const level of ["log", "info", "warn", "error"] as const) {
        const logFn = ctx.newFunction(level, (...argHandles) => {
          if (logs.length >= MAX_CODE_MODE_LOG_LINES) return ctx.undefined;
          const rendered = argHandles
            .map((handle) => {
              const dumped: unknown = ctx.dump(handle);
              return typeof dumped === "object" && dumped !== null
                ? JSON.stringify(dumped)
                : String(dumped);
            })
            .join(" ");
          const prefix =
            level === "warn" ? "[WARN] " : level === "error" ? "[ERROR] " : "";
          logs.push(McpToolHandler.redactErrorText(`${prefix}${rendered}`));
          return ctx.undefined;
        });
        cleanup.push(logFn);
        ctx.setProp(consoleObj, level, logFn);
      }
      ctx.setProp(ctx.global, "console", consoleObj);

      const rawToolsObj = ctx.newObject();
      cleanup.push(rawToolsObj);
      for (const name of Object.keys(namespaces.tools).sort()) {
        const hostFn = namespaces.tools[name];
        if (!hostFn) continue;
        ctx.setProp(rawToolsObj, name, bindAsyncTool(`tools.${name}`, hostFn));
      }
      ctx.setProp(ctx.global, "__cm_raw_tools__", rawToolsObj);

      const rawMcpObj = ctx.newObject();
      cleanup.push(rawMcpObj);
      for (const serverName of Object.keys(namespaces.mcp).sort()) {
        const serverTools = namespaces.mcp[serverName];
        if (!serverTools) continue;
        const serverObj = ctx.newObject();
        cleanup.push(serverObj);
        for (const toolName of Object.keys(serverTools).sort()) {
          const hostFn = serverTools[toolName];
          if (!hostFn) continue;
          ctx.setProp(
            serverObj,
            toolName,
            bindAsyncTool(`mcp.${serverName}.${toolName}`, hostFn),
          );
        }
        ctx.setProp(rawMcpObj, serverName, serverObj);
      }
      ctx.setProp(ctx.global, "__cm_raw_mcp__", rawMcpObj);

      const bootstrap = ctx.evalCode(
        `(function() {
          const rawTools = globalThis.__cm_raw_tools__;
          delete globalThis.__cm_raw_tools__;
          const allowedTools = Object.freeze(Object.assign(Object.create(null), rawTools));
          const toolsProxy = new Proxy(allowedTools, {
            get(target, prop) {
              if (typeof prop !== "string") return undefined;
              if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
              if (prop === "then") return undefined;
              return function() {
                throw new Error("ERR_CODE_MODE_TOOL_NOT_FOUND: Tool 'tools." + prop + "' is not registered.");
              };
            },
            set() { throw new Error("ERR_CODEMODE_EXECUTION_FAILED: tools namespace is read-only"); },
            deleteProperty() { throw new Error("ERR_CODEMODE_EXECUTION_FAILED: tools namespace is read-only"); }
          });

          const rawMcp = globalThis.__cm_raw_mcp__;
          delete globalThis.__cm_raw_mcp__;
          const wrappedMcp = Object.create(null);
          for (const serverName of Object.keys(rawMcp)) {
            const allowedServerTools = Object.freeze(Object.assign(Object.create(null), rawMcp[serverName]));
            wrappedMcp[serverName] = new Proxy(allowedServerTools, {
              get(target, prop) {
                if (typeof prop !== "string") return undefined;
                if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
                if (prop === "then") return undefined;
                return function() {
                  throw new Error("ERR_CODE_MODE_TOOL_NOT_FOUND: Tool 'mcp." + serverName + "." + prop + "' is not registered.");
                };
              },
              set() { throw new Error("ERR_CODEMODE_EXECUTION_FAILED: mcp namespace is read-only"); },
              deleteProperty() { throw new Error("ERR_CODEMODE_EXECUTION_FAILED: mcp namespace is read-only"); }
            });
          }
          const mcpProxy = new Proxy(Object.freeze(wrappedMcp), {
            get(target, prop) {
              if (typeof prop !== "string") return undefined;
              return Object.prototype.hasOwnProperty.call(target, prop) ? target[prop] : undefined;
            },
            set() { throw new Error("ERR_CODEMODE_EXECUTION_FAILED: mcp namespace is read-only"); },
            deleteProperty() { throw new Error("ERR_CODEMODE_EXECUTION_FAILED: mcp namespace is read-only"); }
          });

          Object.defineProperty(globalThis, "tools", {
            value: toolsProxy,
            writable: false,
            enumerable: true,
            configurable: false
          });
          Object.defineProperty(globalThis, "mcp", {
            value: mcpProxy,
            writable: false,
            enumerable: true,
            configurable: false
          });
          Object.freeze(globalThis.console);
        })()`,
        "code-mode-bootstrap.js",
      );
      if (bootstrap.error) {
        const msg = QuickJsSandboxPrimitives.describeRedactedGuestError(
          ctx,
          bootstrap.error,
        );
        bootstrap.error.dispose();
        throw new CodemodeSandboxError(
          "ERR_CODEMODE_EXECUTION_FAILED",
          `CodeMode sandbox bootstrap failed: ${msg}`,
        );
      }
      bootstrap.value.dispose();

      if (signal?.aborted) {
        throw new CodemodeSandboxError(
          "ERR_CODE_MODE_ABORTED",
          "ERR_CODE_MODE_ABORTED: Script execution aborted.",
        );
      }

      const evalResult = ctx.evalCode(
        `(async function() {\n${code}\n})()`,
        "code-mode-cell.js",
      );
      if (evalResult.error) {
        const msg = QuickJsSandboxPrimitives.describeRedactedGuestError(
          ctx,
          evalResult.error,
        );
        evalResult.error.dispose();
        if (msg.includes("interrupted")) {
          throw new CodemodeSandboxError(
            "ERR_CODE_MODE_TIMEOUT",
            `ERR_CODE_MODE_TIMEOUT: Execution exceeded timeout limit of ${timeoutMs}ms.`,
          );
        }
        throw new CodemodeSandboxError(extractErrorCodeFromMessage(msg), msg);
      }

      let rawValue: unknown;
      let settledOk = false;
      try {
        await McpToolHandler.withTimeout("code_mode", timeoutMs, async () => {
          const deadline = Date.now() + timeoutMs;
          while (!settledOk) {
            if (signal?.aborted) {
              throw new CodemodeSandboxError(
                "ERR_CODE_MODE_ABORTED",
                "ERR_CODE_MODE_ABORTED: Script execution aborted.",
              );
            }
            const jobs = runtime.executePendingJobs();
            if ("error" in jobs && jobs.error !== undefined) {
              const msg = QuickJsSandboxPrimitives.describeRedactedGuestError(
                ctx,
                jobs.error,
              );
              jobs.error.dispose();
              if (msg.includes("interrupted")) {
                throw new CodemodeSandboxError(
                  "ERR_CODE_MODE_TIMEOUT",
                  `ERR_CODE_MODE_TIMEOUT: Execution exceeded timeout limit of ${timeoutMs}ms.`,
                );
              }
              throw new CodemodeSandboxError(
                extractErrorCodeFromMessage(msg),
                msg,
              );
            }
            const state = ctx.getPromiseState(evalResult.value);
            if (state.type === "fulfilled") {
              try {
                rawValue = ctx.dump(state.value);
              } finally {
                if (!state.notAPromise) state.value.dispose();
              }
              settledOk = true;
              break;
            }
            if (state.type === "rejected") {
              const msg = QuickJsSandboxPrimitives.describeRedactedGuestError(
                ctx,
                state.error,
              );
              state.error.dispose();
              if (
                msg.includes("ERR_MCP_TOOL_TIMEOUT") ||
                msg.includes("timed out") ||
                msg.includes("interrupted")
              ) {
                throw new CodemodeSandboxError(
                  "ERR_CODE_MODE_TIMEOUT",
                  `ERR_CODE_MODE_TIMEOUT: Execution exceeded timeout limit of ${timeoutMs}ms.`,
                );
              }
              throw new CodemodeSandboxError(
                extractErrorCodeFromMessage(msg),
                msg,
              );
            }
            if (Date.now() > deadline) {
              throw new CodemodeSandboxError(
                "ERR_CODE_MODE_TIMEOUT",
                `ERR_CODE_MODE_TIMEOUT: Execution exceeded timeout limit of ${timeoutMs}ms.`,
              );
            }
            await Bun.sleep(1);
          }
        });
      } catch (error) {
        if (error instanceof CodemodeSandboxError) throw error;
        const msg = McpToolHandler.redactErrorText(
          error instanceof Error ? error.message : String(error),
        );
        if (
          msg.includes("ERR_MCP_TOOL_TIMEOUT") ||
          msg.includes("timed out") ||
          msg.includes("interrupted")
        ) {
          throw new CodemodeSandboxError(
            "ERR_CODE_MODE_TIMEOUT",
            `ERR_CODE_MODE_TIMEOUT: Execution exceeded timeout limit of ${timeoutMs}ms.`,
          );
        }
        throw new CodemodeSandboxError(extractErrorCodeFromMessage(msg), msg);
      } finally {
        evalResult.value.dispose();
      }

      if (!settledOk) {
        throw new CodemodeSandboxError(
          "ERR_CODE_MODE_TIMEOUT",
          `ERR_CODE_MODE_TIMEOUT: Execution exceeded timeout limit of ${timeoutMs}ms.`,
        );
      }

      if (rawValue === undefined) {
        return { result: undefined, toolCalls, outputBytes: 0, logs };
      }
      if (typeof rawValue === "function" || typeof rawValue === "symbol") {
        throw new CodemodeSandboxError(
          "ERR_CODEMODE_SERIALIZATION_FAILED",
          "CodeMode sandbox returned a non-JSON value",
        );
      }

      const serialized = JSON.stringify(rawValue);
      if (serialized === undefined) {
        throw new CodemodeSandboxError(
          "ERR_CODEMODE_SERIALIZATION_FAILED",
          "CodeMode sandbox output could not be serialized to JSON",
        );
      }
      const outputBytes = Buffer.byteLength(serialized, "utf8");
      if (outputBytes > maxOutputBytes) {
        throw new CodemodeSandboxError(
          "ERR_CODE_MODE_OUTPUT_TOO_LARGE",
          `ERR_CODE_MODE_OUTPUT_TOO_LARGE: Script output (${outputBytes} bytes) exceeded cap of ${maxOutputBytes} bytes.`,
        );
      }

      return {
        result: JSON.parse(serialized),
        toolCalls,
        outputBytes,
        logs,
      };
    } finally {
      disposed = true;
      for (const deferred of deferreds) {
        deferred.dispose();
      }
      deferreds.clear();
      for (const handle of cleanup) {
        handle.dispose();
      }
      ctx.dispose();
      runtime.dispose();
    }
  }
}
