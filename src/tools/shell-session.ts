/**
 * shell_session — reliable background command channel.
 *
 * Why this exists:
 *   The existing `terminal` tool drives a *visible* terminal window via
 *   UIA/WM_CHAR/clipboard. That path is great for interactive GUI work but
 *   is unreliable for "run a command in the background and prove it finished":
 *   - send can report ok:true while the command was swallowed (IME/focus/SoM)
 *   - read often returns SoM debug noise instead of real stdout
 *   - completion is inferred from quiet/OCR, not process exit codes
 *
 * shell_session is a separate, process-backed channel:
 *   spawn(hidden shell) → stdin write → stdout/stderr ring buffer → exit code.
 * Never report ok:true unless the OS-level side effect is verifiable.
 *
 * Prefer this for installs, scripts, file ops, package managers.
 * Keep `terminal` / desktop_* for GUI apps that need a real window.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { ok, fail, buildDesc, type ToolResult } from "./_types.js";
import { failArgs, failWith } from "./_errors.js";
import {
  makeCommitWrapper,
  withEnvelopeIncludeForUnion,
  flattenUnionToObjectSchema,
  parseActionArgsOrFail,
} from "./_envelope.js";

// ─────────────────────────────────────────────────────────────────────────────
// Ring buffer + session store
// ─────────────────────────────────────────────────────────────────────────────

export type StreamName = "stdout" | "stderr" | "system";

export interface SessionEvent {
  ts: number;
  stream: StreamName;
  text: string;
}

export type ShellKind = "powershell" | "cmd" | "bash" | "custom";

export interface ShellSession {
  id: string;
  shell: ShellKind;
  command: string;
  args: string[];
  cwd: string;
  pid: number | null;
  startedAt: number;
  endedAt: number | null;
  running: boolean;
  returncode: number | null;
  spawnError: string | null;
  /** Total bytes currently retained in the ring buffer. */
  bufferBytes: number;
  events: SessionEvent[];
  child: ChildProcessWithoutNullStreams | null;
}

const DEFAULT_MAX_BUFFER_BYTES = 1_000_000;
const MAX_SESSIONS = 16;
const MAX_ID_LEN = 64;
const MAX_WRITE_CHARS = 200_000;
const MAX_EXEC_TIMEOUT_MS = 600_000;
const DEFAULT_EXEC_TIMEOUT_MS = 60_000;

/** Module-scope store so tests can reset it. */
const sessions = new Map<string, ShellSession>();

export function _resetShellSessionsForTest(): void {
  for (const s of sessions.values()) {
    try {
      s.child?.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
  sessions.clear();
}

export function _listShellSessionsForTest(): ShellSession[] {
  return [...sessions.values()];
}

function appendEvent(session: ShellSession, stream: StreamName, text: string, maxBytes: number): void {
  if (!text) return;
  const ev: SessionEvent = { ts: Date.now(), stream, text };
  session.events.push(ev);
  session.bufferBytes += Buffer.byteLength(text, "utf8");
  while (session.bufferBytes > maxBytes && session.events.length > 1) {
    const dropped = session.events.shift();
    if (dropped) session.bufferBytes -= Buffer.byteLength(dropped.text, "utf8");
  }
  if (session.bufferBytes < 0) session.bufferBytes = 0;
}

function drainEvents(session: ShellSession, clear: boolean): {
  stdout: string;
  stderr: string;
  system: string;
  events: SessionEvent[];
} {
  const events = session.events.slice();
  const stdout = events.filter((e) => e.stream === "stdout").map((e) => e.text).join("");
  const stderr = events.filter((e) => e.stream === "stderr").map((e) => e.text).join("");
  const system = events.filter((e) => e.stream === "system").map((e) => e.text).join("");
  if (clear) {
    session.events = [];
    session.bufferBytes = 0;
  }
  return { stdout, stderr, system, events };
}

function sessionSummary(session: ShellSession) {
  return {
    id: session.id,
    shell: session.shell,
    command: session.command,
    args: session.args,
    cwd: session.cwd,
    pid: session.pid,
    running: session.running,
    returncode: session.returncode,
    spawnError: session.spawnError,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    bufferBytes: session.bufferBytes,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Spawn helpers
// ─────────────────────────────────────────────────────────────────────────────

export function resolveShellLaunch(
  shell: ShellKind | undefined,
  customCommand?: string,
  customArgs?: string[],
): { shell: ShellKind; command: string; args: string[] } {
  const isWin = process.platform === "win32";
  const kind: ShellKind = shell ?? (isWin ? "powershell" : "bash");

  if (kind === "custom") {
    if (!customCommand || !customCommand.trim()) {
      throw new Error("shell:'custom' requires command");
    }
    return { shell: "custom", command: customCommand, args: customArgs ?? [] };
  }

  if (kind === "powershell") {
    // Interactive PowerShell that keeps reading stdin across multiple writes.
    // Trailing "-" alone is the interactive stdin mode (not -Command -).
    return {
      shell: "powershell",
      command: "powershell.exe",
      args: ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-"],
    };
  }
  if (kind === "cmd") {
    return { shell: "cmd", command: "cmd.exe", args: ["/Q", "/K"] };
  }
  // bash (Linux/macOS/dev, or Git Bash on Windows if present).
  // Avoid -i: interactive mode wants a TTY and can hang under pipes.
  // -s reads commands from stdin without requiring a TTY.
  return { shell: "bash", command: "bash", args: ["--noprofile", "--norc", "-s"] };
}

/**
 * Build a one-shot non-interactive launch for action:'exec'.
 * Uses -Command / -c so we get a real process exit code for the payload.
 */
export function resolveExecLaunch(
  shell: ShellKind | undefined,
  input: string,
  customCommand?: string,
  customArgs?: string[],
): { shell: ShellKind; command: string; args: string[]; input: string | null } {
  const isWin = process.platform === "win32";
  const kind: ShellKind = shell ?? (isWin ? "powershell" : "bash");

  if (kind === "custom") {
    if (!customCommand || !customCommand.trim()) {
      throw new Error("shell:'custom' requires command");
    }
    return {
      shell: "custom",
      command: customCommand,
      args: [...(customArgs ?? []), input],
      input: null,
    };
  }
  if (kind === "powershell") {
    return {
      shell: "powershell",
      command: "powershell.exe",
      args: ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", input],
      input: null,
    };
  }
  if (kind === "cmd") {
    return {
      shell: "cmd",
      command: "cmd.exe",
      args: ["/d", "/s", "/c", input],
      input: null,
    };
  }
  return {
    shell: "bash",
    command: "bash",
    args: ["--noprofile", "--norc", "-c", input],
    input: null,
  };
}

function attachChild(
  session: ShellSession,
  child: ChildProcessWithoutNullStreams,
  maxBufferBytes: number,
): void {
  session.child = child;
  session.pid = child.pid ?? null;

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  child.stdout.on("data", (chunk: string) => appendEvent(session, "stdout", chunk, maxBufferBytes));
  child.stderr.on("data", (chunk: string) => appendEvent(session, "stderr", chunk, maxBufferBytes));

  child.on("error", (err) => {
    session.spawnError = err.message;
    session.running = false;
    session.endedAt = Date.now();
    appendEvent(session, "system", `spawn_error: ${err.message}\n`, maxBufferBytes);
  });

  child.on("close", (code, signal) => {
    session.running = false;
    session.endedAt = Date.now();
    // Prefer numeric code; if killed by signal, surface as 128-style note in system stream
    if (typeof code === "number") {
      session.returncode = code;
    } else if (signal) {
      session.returncode = null;
      appendEvent(session, "system", `terminated_by_signal: ${signal}\n`, maxBufferBytes);
    } else {
      session.returncode = null;
    }
    appendEvent(
      session,
      "system",
      `process_closed: returncode=${String(session.returncode)} signal=${String(signal)}\n`,
      maxBufferBytes,
    );
    session.child = null;
  });
}

function spawnSessionProcess(
  command: string,
  args: string[],
  cwd: string,
): ChildProcessWithoutNullStreams {
  const opts = {
    cwd,
    env: process.env,
    stdio: "pipe" as const,
    windowsHide: true,
    // Do NOT use shell:true — we already choose the shell binary explicitly.
    shell: false,
  };
  return spawn(command, args, opts) as ChildProcessWithoutNullStreams;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForExit(session: ShellSession, timeoutMs: number): Promise<"exited" | "timeout"> {
  if (!session.running) return "exited";
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!session.running) return "exited";
    await sleep(50);
  }
  return session.running ? "timeout" : "exited";
}

// ─────────────────────────────────────────────────────────────────────────────
// Schema
// ─────────────────────────────────────────────────────────────────────────────

const shellEnum = z.enum(["powershell", "cmd", "bash", "custom"]);

const startSchema = z.object({
  action: z.literal("start"),
  id: z
    .string()
    .min(1)
    .max(MAX_ID_LEN)
    .regex(/^[A-Za-z0-9_.:-]+$/, "id must be alphanumeric / _.:-")
    .optional()
    .describe("Session id. Auto-generated UUID if omitted."),
  shell: shellEnum
    .optional()
    .describe("Shell kind. Default: powershell on Windows, bash elsewhere."),
  command: z
    .string()
    .max(1024)
    .optional()
    .describe("Required when shell='custom'. Executable path/name."),
  args: z.array(z.string().max(1024)).max(64).optional().describe("Args for shell='custom'."),
  cwd: z.string().max(1024).optional().describe("Working directory. Default: process.cwd()."),
  maxBufferBytes: z
    .number()
    .int()
    .min(4_096)
    .max(10_000_000)
    .optional()
    .describe(`Ring buffer cap in bytes (default ${DEFAULT_MAX_BUFFER_BYTES}).`),
});

const writeSchema = z.object({
  action: z.literal("write"),
  id: z.string().min(1).max(MAX_ID_LEN).describe("Session id from start."),
  input: z
    .string()
    .min(1)
    .max(MAX_WRITE_CHARS)
    .describe("Text to write to the shell stdin."),
  newline: z
    .boolean()
    .optional()
    .describe("Append trailing newline if missing (default true)."),
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(120_000)
    .optional()
    .describe("After write, wait this many ms then return newly buffered output (default 200)."),
  clear: z
    .boolean()
    .optional()
    .describe("Clear ring buffer after returning output (default false)."),
});

const readSchema = z.object({
  action: z.literal("read"),
  id: z.string().min(1).max(MAX_ID_LEN),
  clear: z.boolean().optional().describe("Clear ring buffer after read (default false)."),
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(120_000)
    .optional()
    .describe("Wait up to this many ms for more output before reading (default 0)."),
});

const execSchema = z.object({
  action: z.literal("exec"),
  id: z.string().min(1).max(MAX_ID_LEN).optional().describe("Optional session id for tracking."),
  shell: shellEnum.optional(),
  command: z.string().max(1024).optional().describe("Required when shell='custom'."),
  args: z.array(z.string().max(1024)).max(64).optional(),
  input: z
    .string()
    .min(1)
    .max(MAX_WRITE_CHARS)
    .describe("Command/script body to execute to completion."),
  cwd: z.string().max(1024).optional(),
  timeoutMs: z
    .number()
    .int()
    .min(100)
    .max(MAX_EXEC_TIMEOUT_MS)
    .optional()
    .describe(`Hard timeout (default ${DEFAULT_EXEC_TIMEOUT_MS}). Process is killed on timeout.`),
  maxBufferBytes: z.number().int().min(4_096).max(10_000_000).optional(),
});

const listSchema = z.object({
  action: z.literal("list"),
});

const stopSchema = z.object({
  action: z.literal("stop"),
  id: z.string().min(1).max(MAX_ID_LEN),
  force: z.boolean().optional().describe("SIGKILL immediately (default false: SIGTERM then kill)."),
  remove: z.boolean().optional().describe("Remove session from store after stop (default true)."),
});

export const shellSessionSchema = z.discriminatedUnion("action", [
  startSchema,
  writeSchema,
  readSchema,
  execSchema,
  listSchema,
  stopSchema,
]);

export type ShellSessionArgs = z.infer<typeof shellSessionSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Handlers
// ─────────────────────────────────────────────────────────────────────────────

async function handleStart(args: z.infer<typeof startSchema>): Promise<ToolResult> {
  if (sessions.size >= MAX_SESSIONS) {
    return fail({
      ok: false,
      code: "ShellSessionLimit",
      error: `shell_session:start: at most ${MAX_SESSIONS} concurrent sessions`,
      suggest: ["Stop unused sessions with shell_session({action:'stop', id:'...'})"],
      context: { active: sessions.size, max: MAX_SESSIONS },
    });
  }

  const id = args.id ?? randomUUID();
  if (sessions.has(id)) {
    return fail({
      ok: false,
      code: "ShellSessionExists",
      error: `shell_session:start: session id already exists: ${id}`,
      suggest: ["Pick a new id, or stop the existing session first"],
      context: { id },
    });
  }

  let launch: { shell: ShellKind; command: string; args: string[] };
  try {
    launch = resolveShellLaunch(args.shell, args.command, args.args);
  } catch (err) {
    return failArgs(err instanceof Error ? err.message : String(err), "shell_session:start");
  }

  const cwd = args.cwd ?? process.cwd();
  const maxBufferBytes = args.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;

  const session: ShellSession = {
    id,
    shell: launch.shell,
    command: launch.command,
    args: launch.args,
    cwd,
    pid: null,
    startedAt: Date.now(),
    endedAt: null,
    running: true,
    returncode: null,
    spawnError: null,
    bufferBytes: 0,
    events: [],
    child: null,
  };

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawnSessionProcess(launch.command, launch.args, cwd);
  } catch (err) {
    return failWith(err, "shell_session:start");
  }

  attachChild(session, child, maxBufferBytes);
  sessions.set(id, session);

  // Brief settle so spawn errors surface as ok:false instead of fake success.
  await sleep(80);
  if (session.spawnError || (!session.running && session.returncode !== 0 && session.pid == null)) {
    sessions.delete(id);
    return fail({
      ok: false,
      code: "ShellSessionSpawnFailed",
      error: `shell_session:start: failed to spawn ${launch.command}: ${session.spawnError ?? "process exited immediately"}`,
      suggest: [
        "On Windows use shell:'powershell' or shell:'cmd'",
        "On Linux/dev use shell:'bash'",
        "For a custom binary pass shell:'custom' + command",
      ],
      context: sessionSummary(session),
    });
  }

  return ok({
    ok: true,
    verified: true,
    verify: {
      channel: "child_process",
      pid: session.pid,
      running: session.running,
    },
    session: sessionSummary(session),
    hints: {
      next: [
        "shell_session({action:'write', id, input:'whoami'})",
        "shell_session({action:'read', id, clear:true})",
        "For one-shot commands prefer action:'exec' (returns exit code)",
      ],
    },
  });
}

async function handleWrite(args: z.infer<typeof writeSchema>): Promise<ToolResult> {
  const session = sessions.get(args.id);
  if (!session) {
    return fail({
      ok: false,
      code: "ShellSessionNotFound",
      error: `shell_session:write: unknown session id: ${args.id}`,
      suggest: ["Call shell_session({action:'list'})", "Start a session first with action:'start'"],
      context: { id: args.id },
    });
  }
  if (!session.running || !session.child || !session.child.stdin.writable) {
    return fail({
      ok: false,
      code: "ShellSessionNotRunning",
      error: `shell_session:write: session is not running (returncode=${String(session.returncode)})`,
      suggest: ["Start a new session", "Use action:'exec' for one-shot commands"],
      context: sessionSummary(session),
    });
  }

  const newline = args.newline !== false;
  let payload = args.input;
  if (newline && !payload.endsWith("\n") && !payload.endsWith("\r\n")) {
    payload += "\n";
  }

  const written = await new Promise<{ ok: true; bytes: number } | { ok: false; error: string }>(
    (resolve) => {
      const child = session.child;
      if (!child) {
        resolve({ ok: false, error: "child missing" });
        return;
      }
      const onError = (err: Error) => {
        child.stdin.off("error", onError);
        resolve({ ok: false, error: err.message });
      };
      child.stdin.once("error", onError);
      const accepted = child.stdin.write(payload, "utf8", (err) => {
        child.stdin.off("error", onError);
        if (err) resolve({ ok: false, error: err.message });
        else resolve({ ok: true, bytes: Buffer.byteLength(payload, "utf8") });
      });
      // If write returns false, wait for drain — still success once callback fires.
      if (!accepted) {
        child.stdin.once("drain", () => {
          /* callback above still owns resolve */
        });
      }
    },
  );

  if (!written.ok) {
    return fail({
      ok: false,
      code: "ShellSessionWriteFailed",
      error: `shell_session:write: stdin write failed: ${written.error}`,
      suggest: ["Session may have exited — call action:'read' then action:'start' again"],
      context: sessionSummary(session),
    });
  }

  // Re-check liveness after write — never claim success if process already died mid-write.
  if (session.spawnError) {
    return fail({
      ok: false,
      code: "ShellSessionSpawnFailed",
      error: `shell_session:write: session spawn error: ${session.spawnError}`,
      context: sessionSummary(session),
    });
  }

  const waitMs = args.waitMs ?? 200;
  if (waitMs > 0) await sleep(waitMs);

  const drained = drainEvents(session, args.clear === true);
  return ok({
    ok: true,
    verified: true,
    verify: {
      channel: "child_process_stdin",
      bytesWritten: written.bytes,
      pid: session.pid,
      running: session.running,
      returncode: session.returncode,
    },
    session: sessionSummary(session),
    stdout: drained.stdout,
    stderr: drained.stderr,
    system: drained.system,
  });
}

async function handleRead(args: z.infer<typeof readSchema>): Promise<ToolResult> {
  const session = sessions.get(args.id);
  if (!session) {
    return fail({
      ok: false,
      code: "ShellSessionNotFound",
      error: `shell_session:read: unknown session id: ${args.id}`,
      suggest: ["Call shell_session({action:'list'})"],
      context: { id: args.id },
    });
  }
  const waitMs = args.waitMs ?? 0;
  if (waitMs > 0) await sleep(waitMs);
  const drained = drainEvents(session, args.clear === true);
  return ok({
    ok: true,
    verified: true,
    session: sessionSummary(session),
    stdout: drained.stdout,
    stderr: drained.stderr,
    system: drained.system,
    events: drained.events,
  });
}

async function handleExec(args: z.infer<typeof execSchema>): Promise<ToolResult> {
  if (sessions.size >= MAX_SESSIONS) {
    return fail({
      ok: false,
      code: "ShellSessionLimit",
      error: `shell_session:exec: at most ${MAX_SESSIONS} concurrent sessions`,
      suggest: ["Stop unused sessions first"],
      context: { active: sessions.size },
    });
  }

  let launch: { shell: ShellKind; command: string; args: string[]; input: string | null };
  try {
    launch = resolveExecLaunch(args.shell, args.input, args.command, args.args);
  } catch (err) {
    return failArgs(err instanceof Error ? err.message : String(err), "shell_session:exec");
  }

  const id = args.id ?? `exec-${randomUUID()}`;
  if (sessions.has(id)) {
    return fail({
      ok: false,
      code: "ShellSessionExists",
      error: `shell_session:exec: session id already exists: ${id}`,
      context: { id },
    });
  }

  const cwd = args.cwd ?? process.cwd();
  const maxBufferBytes = args.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  const timeoutMs = args.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;

  const session: ShellSession = {
    id,
    shell: launch.shell,
    command: launch.command,
    args: launch.args,
    cwd,
    pid: null,
    startedAt: Date.now(),
    endedAt: null,
    running: true,
    returncode: null,
    spawnError: null,
    bufferBytes: 0,
    events: [],
    child: null,
  };

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawnSessionProcess(launch.command, launch.args, cwd);
  } catch (err) {
    return failWith(err, "shell_session:exec");
  }
  attachChild(session, child, maxBufferBytes);
  sessions.set(id, session);

  if (launch.input != null) {
    // Not used for our default shells (command is in argv), kept for custom shells.
    try {
      child.stdin.write(launch.input);
      child.stdin.end();
    } catch {
      /* ignore */
    }
  } else {
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
  }

  const waitResult = await waitForExit(session, timeoutMs);
  if (waitResult === "timeout") {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    await sleep(50);
    const drained = drainEvents(session, true);
    sessions.delete(id);
    return fail({
      ok: false,
      code: "ShellSessionTimeout",
      error: `shell_session:exec: timed out after ${timeoutMs}ms`,
      suggest: ["Increase timeoutMs", "Use action:'start'+'write' for long interactive sessions"],
      context: {
        session: sessionSummary(session),
        stdout: drained.stdout,
        stderr: drained.stderr,
        system: drained.system,
        timeoutMs,
      },
    });
  }

  if (session.spawnError) {
    const drained = drainEvents(session, true);
    sessions.delete(id);
    return fail({
      ok: false,
      code: "ShellSessionSpawnFailed",
      error: `shell_session:exec: spawn failed: ${session.spawnError}`,
      context: { session: sessionSummary(session), stdout: drained.stdout, stderr: drained.stderr },
    });
  }

  const drained = drainEvents(session, true);
  const code = session.returncode;
  // Remove short-lived exec sessions by default so they don't leak the store.
  sessions.delete(id);

  if (code === null) {
    return fail({
      ok: false,
      code: "ShellSessionNoExitCode",
      error: "shell_session:exec: process ended without an exit code",
      context: {
        session: sessionSummary(session),
        stdout: drained.stdout,
        stderr: drained.stderr,
        system: drained.system,
      },
    });
  }

  // Contract: ok reflects process success. Non-zero exit is ok:false (no false success).
  if (code !== 0) {
    return fail({
      ok: false,
      code: "ShellSessionNonZeroExit",
      error: `shell_session:exec: command exited with code ${code}`,
      suggest: ["Inspect stderr", "Fix the command and retry"],
      context: {
        exitCode: code,
        elapsedMs: (session.endedAt ?? Date.now()) - session.startedAt,
        stdout: drained.stdout,
        stderr: drained.stderr,
        system: drained.system,
        session: sessionSummary(session),
      },
    });
  }

  return ok({
    ok: true,
    verified: true,
    verify: {
      channel: "child_process_exit",
      exitCode: code,
      elapsedMs: (session.endedAt ?? Date.now()) - session.startedAt,
    },
    exitCode: code,
    elapsedMs: (session.endedAt ?? Date.now()) - session.startedAt,
    stdout: drained.stdout,
    stderr: drained.stderr,
    system: drained.system,
    session: sessionSummary(session),
  });
}

async function handleList(): Promise<ToolResult> {
  const items = [...sessions.values()].map(sessionSummary);
  return ok({ ok: true, verified: true, count: items.length, sessions: items });
}

async function handleStop(args: z.infer<typeof stopSchema>): Promise<ToolResult> {
  const session = sessions.get(args.id);
  if (!session) {
    return fail({
      ok: false,
      code: "ShellSessionNotFound",
      error: `shell_session:stop: unknown session id: ${args.id}`,
      context: { id: args.id },
    });
  }

  const child = session.child;
  if (child && session.running) {
    try {
      if (args.force) {
        child.kill("SIGKILL");
      } else {
        child.kill("SIGTERM");
        const result = await waitForExit(session, 2000);
        if (result === "timeout") {
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
          await sleep(50);
        }
      }
    } catch (err) {
      return failWith(err, "shell_session:stop");
    }
  }

  const drained = drainEvents(session, true);
  const summary = sessionSummary(session);
  if (args.remove !== false) {
    sessions.delete(args.id);
  }

  return ok({
    ok: true,
    verified: true,
    verify: {
      channel: "child_process_stop",
      running: session.running,
      returncode: session.returncode,
    },
    session: summary,
    stdout: drained.stdout,
    stderr: drained.stderr,
    system: drained.system,
  });
}

export const shellSessionDispatchHandler = async (args: ShellSessionArgs): Promise<ToolResult> => {
  switch (args.action) {
    case "start":
      return handleStart(args);
    case "write":
      return handleWrite(args);
    case "read":
      return handleRead(args);
    case "exec":
      return handleExec(args);
    case "list":
      return handleList();
    case "stop":
      return handleStop(args);
    default: {
      const _exhaustive: never = args;
      return failArgs(`unknown action`, "shell_session", { args: _exhaustive });
    }
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Registration
// ─────────────────────────────────────────────────────────────────────────────

const shellSessionUnionWithInclude = withEnvelopeIncludeForUnion(shellSessionSchema);
export const shellSessionRegistrationSchema = flattenUnionToObjectSchema(shellSessionUnionWithInclude);

export const shellSessionRegistrationHandler = makeCommitWrapper(
  async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
    // Strict per-action parse — reject half-filled payloads instead of guessing.
    const parsed = parseActionArgsOrFail<ShellSessionArgs>(
      shellSessionUnionWithInclude,
      rawArgs,
      "shell_session",
    );
    if (!parsed.ok) return parsed.result;
    return shellSessionDispatchHandler(parsed.value);
  },
  "shell_session",
  {
    // lease-less commit: process-backed, not desktop lease
  },
);

export function registerShellSessionTools(server: McpServer): void {
  server.registerTool(
    "shell_session",
    {
      description: buildDesc({
        purpose:
          "Reliable background shell channel backed by a real OS process (stdin/stdout/stderr + exit code). Use this for installs, scripts, file ops, and any command that must actually finish — not the visible-terminal `terminal` tool.",
        details:
          "Actions: start (spawn hidden shell), write (stdin + optional wait/read), read (drain ring buffer), exec (one-shot run-to-completion with exit code), list, stop. " +
          "Never reports ok:true on write unless stdin accepted AND process still tracked; exec only returns ok:true when exitCode===0. " +
          "Non-zero exits return ok:false code:ShellSessionNonZeroExit with stdout/stderr. " +
          "Default shell: powershell on Windows, bash elsewhere. Independent of GUI focus, IME, clipboard, and SoM terminal pollution.",
        prefer:
          "Prefer shell_session({action:'exec', input:'...'}) for one-shot commands. Prefer start+write+read for interactive multi-step shells. Keep `terminal` for when you must drive a visible console window the user is watching.",
        caveats:
          "This does NOT open a visible window — do not use it when the user needs to see the console UI. " +
          "Ring buffer is capped (default 1MB). Max 16 concurrent sessions. " +
          "On Windows, powershell/cmd are windowsHide; do not send Ctrl+C via keyboard tools into these sessions (use action:'stop').",
        examples: [
          "shell_session({action:'exec', input:'whoami'}) → {ok:true, exitCode:0, stdout:'...'}",
          "shell_session({action:'start', id:'ops', shell:'powershell'}) → {ok:true, session:{pid,...}}",
          "shell_session({action:'write', id:'ops', input:'Get-ChildItem', waitMs:500}) → stdout/stderr",
          "shell_session({action:'read', id:'ops', clear:true})",
          "shell_session({action:'stop', id:'ops'})",
        ],
      }),
      inputSchema: shellSessionRegistrationSchema,
    },
    shellSessionRegistrationHandler as (args: Record<string, unknown>) => Promise<ToolResult>,
  );
}
