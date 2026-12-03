import { chmod, mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DefaultResourceLoader,
  discoverAndLoadExtensions,
  type ExtensionCommandContext,
  type ExtensionToolContext,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { outputUserId } from "./directory.ts";
import type { Task } from "./registry.ts";

afterEach(() => vi.unstubAllEnvs());

test("loads pix-bg without Pi package dependency warnings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pix-bg-package-"));
  try {
    const loader = new DefaultResourceLoader({
      cwd: directory,
      agentDir: join(directory, "agent"),
      settingsManager: SettingsManager.inMemory({
        packages: [fileURLToPath(new URL("../", import.meta.url))],
      }),
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();
    const { extensions, errors, warnings } = loader.getExtensions();
    expect(errors).toEqual([]);
    expect(extensions).toHaveLength(1);
    expect(extensions[0]?.tools.has("bg_run")).toBe(true);
    expect(warnings ?? []).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([
  ["default", undefined, true],
  ["enabled", "1", true],
  ["disabled", "0", false],
] as const)(
  "subagent hints are %s without changing tools",
  async (_label, value, enabled) => {
    const directory = await mkdtemp(join(tmpdir(), "pix-bg-hints-"));
    vi.stubEnv("PIX_BG_SUBAGENT_HINTS", value);
    try {
      const loaded = await discoverAndLoadExtensions(
        [fileURLToPath(new URL("../", import.meta.url))],
        directory,
        join(directory, "agent"),
      );
      expect(loaded.errors).toEqual([]);
      const extension = loaded.extensions[0];
      if (!extension) throw new Error("Extension did not load");
      expect([...extension.tools.keys()]).toEqual([
        "bg_run",
        "bg_status",
        "bg_kill",
      ]);
      const guidelines =
        extension.tools.get("bg_run")?.definition.promptGuidelines;
      expect(guidelines).toEqual([
        "Never use shell sleeps, blocking waits, or repeated bg_status/log checks to wait for background tasks.",
        "After bg_run, continue independent work or end the turn. In interactive/RPC mode, completion automatically starts another turn without user input.",
        ...(enabled
          ? [expect.stringContaining("pi --print --no-session")]
          : []),
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

// Native Windows ACL/reparse-point rejection is covered in windows-directory.test.ts.
test.skipIf(process.platform === "win32").each([
  ["permissive", "parent"],
  ["symlink", "parent"],
  ["permissive", "session"],
  ["symlink", "session"],
])("rejects a %s log %s directory", async (kind, scope) => {
  const shared = await mkdtemp(join(tmpdir(), "pix-bg-shared-"));
  const parent = join(shared, `pi-bg-${userInfo().uid}`);
  const sessionId = "test-session";
  const unsafe = scope === "parent" ? parent : join(parent, sessionId);
  if (scope === "session") await mkdir(parent, { mode: 0o700 });
  if (kind === "symlink") {
    const target = join(shared, "target");
    await mkdir(target, { mode: 0o700 });
    await symlink(target, unsafe);
  } else {
    await mkdir(unsafe);
    await chmod(unsafe, 0o777);
  }
  const loaded = await discoverAndLoadExtensions(
    [fileURLToPath(new URL("../", import.meta.url))],
    shared,
    join(shared, "agent"),
  );
  expect(loaded.errors).toEqual([]);
  const extension = loaded.extensions[0];
  if (!extension) throw new Error("Extension did not load");
  const ctx = {
    mode: "print",
    cwd: shared,
    sessionManager: { getSessionId: () => sessionId },
  } as unknown as ExtensionToolContext;
  vi.stubEnv("TMPDIR", shared);
  try {
    const launch = async () => {
      for (const handler of extension.handlers.get("session_start") ?? [])
        await handler({ type: "session_start", reason: "startup" }, ctx);
      const tool = extension.tools.get("bg_run")?.definition;
      if (!tool) throw new Error("Missing bg_run tool");
      return tool.execute(
        "call",
        { command: "printf unsafe" },
        undefined,
        undefined,
        ctx,
      );
    };
    await expect(launch()).rejects.toThrow(
      "Unsafe background output directory",
    );
  } finally {
    for (const handler of extension.handlers.get("session_shutdown") ?? [])
      await handler({ type: "session_shutdown", reason: "quit" }, ctx);
    await rm(shared, { recursive: true, force: true });
  }
});

test.each(
  (["print", "json", "rpc", "tui"] as const).flatMap((mode) =>
    (process.platform === "win32"
      ? (["bash", "powershell"] as const)
      : (["bash"] as const)
    ).map((shell) => ({ mode, shell })),
  ),
)(
  "loads and manages $shell tasks in $mode mode without model requests",
  async ({ mode, shell }) => {
    const directory = await mkdtemp(join(tmpdir(), "pix-bg-load-"));
    const sessionId = `pix-bg-test-${basename(directory)}`;
    let outputDir: string | undefined;
    const ctx = {
      mode,
      hasUI: mode === "rpc" || mode === "tui",
      cwd: directory,
      sessionManager: { getSessionId: () => sessionId },
      ui: { setWidget: vi.fn(), notify: vi.fn() },
    } as unknown as ExtensionCommandContext & ExtensionToolContext;
    const loaded = await discoverAndLoadExtensions(
      [fileURLToPath(new URL("../", import.meta.url))],
      directory,
      join(directory, "agent"),
    );
    expect(loaded.errors).toEqual([]);
    const extension = loaded.extensions[0];
    if (!extension) throw new Error("Extension did not load");
    const emit = async (event: string, reason: string) => {
      for (const handler of extension.handlers.get(event) ?? [])
        await handler({ type: event, reason }, ctx);
    };
    const tool = (name: string) => {
      const definition = extension.tools.get(name)?.definition;
      if (!definition) throw new Error(`Missing tool ${name}`);
      return async (params: Record<string, unknown>) => {
        const result = await definition.execute(
          "call",
          params,
          undefined,
          undefined,
          ctx,
        );
        return {
          ...result,
          details: result.details as { task: Task; tasks: Task[] },
        };
      };
    };
    const send = vi.fn();
    loaded.runtime.sendMessage = send;
    vi.stubEnv("PIX_BG_MAX_OUTPUT_BYTES", "100000");
    try {
      expect([...extension.tools.keys()]).toEqual([
        "bg_run",
        "bg_status",
        "bg_kill",
      ]);
      expect(extension.shortcuts.size).toBe(0);
      expect(
        extension.tools.get("bg_run")?.definition.promptGuidelines,
      ).toEqual(
        expect.arrayContaining([
          expect.stringContaining("Never use shell sleeps, blocking waits,"),
          expect.stringContaining("repeated bg_status/log checks"),
          expect.stringContaining("continue independent work or end the turn"),
          expect.stringContaining(
            "In interactive/RPC mode, completion automatically starts another turn without user input.",
          ),
        ]),
      );
      const command = extension.commands.get("bg");
      if (!command) throw new Error("Missing /bg command");
      expect(command.getArgumentCompletions?.("to")).toEqual([
        { value: "toggle", label: "toggle" },
      ]);
      expect(command.getArgumentCompletions?.("unknown")).toBeNull();
      await expect(command.handler("toggle", ctx)).rejects.toThrow(
        mode === "tui" ? "not started" : "requires interactive mode",
      );
      await expect(tool("bg_status")({})).rejects.toThrow("not started");
      await emit("session_start", "startup");
      if (mode === "tui") {
        expect(ctx.ui.setWidget).toHaveBeenCalledExactlyOnceWith(
          "pix-bg",
          expect.any(Function),
          { placement: "aboveEditor" },
        );
        await command.handler("", ctx);
        expect(ctx.ui.notify).toHaveBeenLastCalledWith(
          "No background tasks.",
          "info",
        );
        await command.handler("invalid", ctx);
        expect(ctx.ui.notify).toHaveBeenLastCalledWith(
          "Usage: /bg [toggle]",
          "warning",
        );
        expect(ctx.ui.setWidget).toHaveBeenCalledTimes(1);
        await command.handler(" toggle ", ctx);
        expect(ctx.ui.setWidget).toHaveBeenLastCalledWith("pix-bg", undefined);
        expect(ctx.ui.notify).toHaveBeenLastCalledWith(
          "Background task widget hidden.",
          "info",
        );
      } else {
        await expect(command.handler("toggle", ctx)).rejects.toThrow(
          "requires interactive mode",
        );
        expect(ctx.ui.setWidget).not.toHaveBeenCalled();
      }
      const result = await tool("bg_run")({
        command:
          shell === "powershell" ? "Start-Sleep -Seconds 30" : "sleep 30",
        shell,
        name: "test sleeper",
      });
      const task = result.details.task as Task;
      if (mode === "tui") {
        expect(ctx.ui.setWidget).toHaveBeenLastCalledWith("pix-bg", undefined);
        expect(ctx.ui.setWidget).toHaveBeenCalledTimes(2);
      } else expect(ctx.ui.setWidget).not.toHaveBeenCalled();
      outputDir = dirname(task.outputPath);
      // A private shared /tmp/pi-bg parent would exclude every other OS user.
      expect(dirname(outputDir)).toBe(
        join(
          tmpdir(),
          `pi-bg-${process.platform === "win32" ? outputUserId() : userInfo().uid}`,
        ),
      );
      if (process.platform !== "win32")
        expect((await stat(dirname(outputDir))).mode & 0o777).toBe(0o700);
      expect(task.pid).toBeGreaterThan(0);
      expect(task.shell).toBe(shell);
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining(task.outputPath),
      });
      const stopped = await tool("bg_kill")({ id: task.id });
      expect(stopped.details.task.outcome).toEqual({
        kind: "killed",
        by: "agent",
      });
      expect(send).not.toHaveBeenCalled();
      if (mode === "tui") {
        await command.handler("toggle", ctx);
        expect(ctx.ui.setWidget).toHaveBeenLastCalledWith(
          "pix-bg",
          expect.any(Function),
          { placement: "aboveEditor" },
        );
        expect(ctx.ui.notify).toHaveBeenLastCalledWith(
          "Background task widget shown.",
          "info",
        );
      }
      const natural = (
        await tool("bg_run")({
          command: process.platform === "win32" ? "exit 7" : "kill -KILL $$",
          shell,
        })
      ).details.task as Task;
      await expect.poll(() => send.mock.calls.length).toBe(1);
      expect(send.mock.calls[0]?.[0].details.tasks[0].outcome).toEqual(
        process.platform === "win32"
          ? { kind: "exited", code: 7 }
          : { kind: "signaled", signal: "SIGKILL", code: 137 },
      );
      expect(send.mock.calls[0]?.[1]).toEqual({
        deliverAs: mode === "tui" || mode === "rpc" ? "followUp" : "nextTurn",
        triggerTurn: mode === "tui" || mode === "rpc",
      });
      const status = await tool("bg_status")({ id: natural.id });
      expect(status.details.tasks[0]?.status).toBe("finished");
      for (const reason of ["reload", "new", "resume", "fork", "quit"]) {
        if (mode === "tui") await command.handler("toggle", ctx);
        const running = (
          await tool("bg_run")({
            command:
              shell === "powershell" ? "Start-Sleep -Seconds 30" : "sleep 30",
            shell,
          })
        ).details.task as Task;
        await emit("session_shutdown", reason);
        expect(() => process.kill(running.pid, 0)).toThrow();
        await expect(tool("bg_status")({})).rejects.toThrow("not started");
        await emit("session_start", reason);
        expect((await tool("bg_status")({})).details.tasks).toEqual([]);
        if (mode === "tui")
          expect(ctx.ui.setWidget).toHaveBeenLastCalledWith(
            "pix-bg",
            expect.any(Function),
            { placement: "aboveEditor" },
          );
        else expect(ctx.ui.setWidget).not.toHaveBeenCalled();
      }
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      await emit("session_shutdown", "quit");
      await emit("session_shutdown", "quit");
      await rm(directory, { recursive: true, force: true });
      if (outputDir) await rm(outputDir, { recursive: true, force: true });
    }
  },
);
