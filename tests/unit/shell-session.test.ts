/**
 * shell_session unit tests — process-backed channel contracts.
 *
 * These run on Linux CI (bash). Windows uses powershell/cmd via the same API.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  _resetShellSessionsForTest,
  resolveExecLaunch,
  resolveShellLaunch,
  shellSessionDispatchHandler,
} from "../../src/tools/shell-session.js";

function parsePayload(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const text = result.content.find((c) => c.type === "text")?.text ?? "";
  return JSON.parse(text) as Record<string, unknown>;
}

afterEach(() => {
  _resetShellSessionsForTest();
});

describe("resolveShellLaunch / resolveExecLaunch", () => {
  it("defaults bash launch on non-windows platforms for interactive start", () => {
    const launch = resolveShellLaunch("bash");
    expect(launch.shell).toBe("bash");
    expect(launch.command).toBe("bash");
    // -s reads commands from stdin without requiring a TTY (no -i).
    expect(launch.args).toContain("-s");
  });

  it("builds one-shot bash -c for exec", () => {
    const launch = resolveExecLaunch("bash", "echo hi");
    expect(launch.command).toBe("bash");
    expect(launch.args).toEqual(["--noprofile", "--norc", "-c", "echo hi"]);
  });

  it("builds powershell -Command for exec", () => {
    const launch = resolveExecLaunch("powershell", "Write-Output 1");
    expect(launch.command).toBe("powershell.exe");
    expect(launch.args).toContain("-Command");
    expect(launch.args.at(-1)).toBe("Write-Output 1");
  });

  it("requires command for custom shell", () => {
    expect(() => resolveShellLaunch("custom")).toThrow(/custom/);
  });
});

describe("shell_session exec", () => {
  it("returns ok:true with exitCode 0 and real stdout", async () => {
    const result = await shellSessionDispatchHandler({
      action: "exec",
      shell: "bash",
      input: "printf 'hello-shell-session\\n'",
      timeoutMs: 10_000,
    });
    const payload = parsePayload(result);
    expect(payload.ok).toBe(true);
    expect(payload.verified).toBe(true);
    expect(payload.exitCode).toBe(0);
    expect(String(payload.stdout)).toContain("hello-shell-session");
  });

  it("returns ok:false on non-zero exit (no false success)", async () => {
    const result = await shellSessionDispatchHandler({
      action: "exec",
      shell: "bash",
      input: "echo boom 1>&2; exit 7",
      timeoutMs: 10_000,
    });
    const payload = parsePayload(result);
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe("ShellSessionNonZeroExit");
    const ctx = payload.context as Record<string, unknown>;
    expect(ctx.exitCode).toBe(7);
    expect(String(ctx.stderr)).toContain("boom");
  });

  it("times out and kills long-running exec", async () => {
    const result = await shellSessionDispatchHandler({
      action: "exec",
      shell: "bash",
      input: "sleep 30",
      timeoutMs: 300,
    });
    const payload = parsePayload(result);
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe("ShellSessionTimeout");
  });
});

describe("shell_session start/write/read/stop", () => {
  it("starts a bash session, writes a command, reads output, stops", async () => {
    const start = parsePayload(
      await shellSessionDispatchHandler({
        action: "start",
        id: "t1",
        shell: "bash",
      }),
    );
    expect(start.ok).toBe(true);
    expect(start.verified).toBe(true);
    const session = start.session as { pid: number | null; running: boolean; id: string };
    expect(session.id).toBe("t1");
    expect(session.running).toBe(true);
    expect(typeof session.pid === "number" || session.pid === null).toBe(true);

    const written = parsePayload(
      await shellSessionDispatchHandler({
        action: "write",
        id: "t1",
        input: "printf 'from-write\\n'",
        waitMs: 400,
      }),
    );
    expect(written.ok).toBe(true);
    expect(written.verified).toBe(true);
    // stdout may or may not have fully arrived depending on shell buffering;
    // if empty, a follow-up read should still be allowed without false success.
    expect(typeof written.stdout).toBe("string");

    // Force a unique marker that we can wait for.
    const marker = `MARKER_${Date.now()}`;
    await shellSessionDispatchHandler({
      action: "write",
      id: "t1",
      input: `printf '${marker}\\n'`,
      waitMs: 200,
    });

    let saw = false;
    for (let i = 0; i < 20; i++) {
      const read = parsePayload(
        await shellSessionDispatchHandler({
          action: "read",
          id: "t1",
          waitMs: 100,
          clear: false,
        }),
      );
      expect(read.ok).toBe(true);
      if (String(read.stdout).includes(marker) || String(read.stderr).includes(marker)) {
        saw = true;
        break;
      }
    }
    expect(saw).toBe(true);

    const listed = parsePayload(await shellSessionDispatchHandler({ action: "list" }));
    expect(listed.ok).toBe(true);
    expect(listed.count).toBe(1);

    const stopped = parsePayload(
      await shellSessionDispatchHandler({
        action: "stop",
        id: "t1",
      }),
    );
    expect(stopped.ok).toBe(true);
    expect(stopped.verified).toBe(true);

    const listed2 = parsePayload(await shellSessionDispatchHandler({ action: "list" }));
    expect(listed2.count).toBe(0);
  });

  it("rejects write to unknown session without claiming success", async () => {
    const result = parsePayload(
      await shellSessionDispatchHandler({
        action: "write",
        id: "missing",
        input: "echo hi",
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.code).toBe("ShellSessionNotFound");
  });

  it("rejects duplicate session ids", async () => {
    const a = parsePayload(
      await shellSessionDispatchHandler({ action: "start", id: "dup", shell: "bash" }),
    );
    expect(a.ok).toBe(true);
    const b = parsePayload(
      await shellSessionDispatchHandler({ action: "start", id: "dup", shell: "bash" }),
    );
    expect(b.ok).toBe(false);
    expect(b.code).toBe("ShellSessionExists");
  });
});
