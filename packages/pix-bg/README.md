# @ikuma.cloud/pix-bg

Small background shell tasks for [Pi Coding Agent](https://pi.dev/), with
completion wake-ups, capped log files, and an interactive task viewer.
Version 0.0.17 (unreleased) targets macOS and Linux and includes experimental
Windows support. It is developed against Pi 1.10.0 and retains argv-based shell
launches on older Pi versions.

**Read [CONTRIBUTING.md](CONTRIBUTING.md) before making changes.**

## Try locally

From the repository root:

```sh
mise run bg:dev
```

This launches Pi with only pix-bg. Before enabling it in normal sessions, remove
pi-background-tasks: both extensions register `bg_run`, `bg_status`, `bg_kill`,
and `/bg`. Do not load them together.

## Windows (experimental)

The initial Windows target is Windows 11 x64 and Windows Server 2025. Choose the
command language with `bg_run`'s optional `shell` parameter:

- `bash` (default): install Git for Windows so Pi can discover Bash.
- `powershell`: use PowerShell syntax. Pi discovers PowerShell 7 (`pwsh.exe`) first,
  then falls back to Windows PowerShell (`powershell.exe`). Git Bash is not needed
  for PowerShell tasks. Enabling Pi's built-in `powershell` tool or launching Pi
  from PowerShell does not change `bg_run`'s Bash default.

For example, pass these arguments to `bg_run`:

```json
{
  "command": "Write-Output 'Hello from PowerShell'",
  "shell": "powershell"
}
```

PowerShell output uses UTF-8. Ordinary command failures follow PowerShell's
`-Command` exit rules (usually 0 or 1); use an explicit `exit`, such as
`exit $LASTEXITCODE` after a native command, to preserve its numeric exit code.
PowerShell is supported only when Pi runs as a native Windows process.

WSL shells are rejected because Job Objects do not supervise Linux processes
inside WSL. For Bash tasks, explicit `MSYS` startup-glob options (including
`noglob`, `-glob`, and `glob:...`) and quoted `MSYS` option strings are currently
rejected because startup parsing differs from the supported mode. Remove those
options or quotes from `MSYS`; other unquoted settings are kept. This restriction
does not affect Bash's own `set -f` or wildcard expansion, or PowerShell tasks.

Both command shells require the built-in Windows PowerShell 5.1 in full-language
mode, .NET Framework, and a local fixed NTFS volume for logs. The extension loads
a small bundled C# supervisor through Windows PowerShell 5.1; selecting PowerShell
7 for commands does not replace this helper. No npm native addon or separate
compiler installation is needed. Policies that prohibit `Add-Type` or native API
access will prevent launch rather than fall back to weaker cleanup. Cold startup
can take several seconds.

The supervisor atomically creates the command inside a Windows Job Object before
it can execute. Shell exit terminates remaining job members, including descendants
holding output pipes. The returned PID identifies the **supervisor**, not the
command shell process. Killing that PID closes the job and terminates its
processes. Windows stops are forceful; the POSIX SIGTERM/grace-period behavior
does not apply.
Native Windows exit codes are reported as numeric exits, not invented Unix signals.

Native Windows CI exercises Bash, Windows PowerShell 5.1, and PowerShell 7 commands,
process-tree cleanup, directory ACLs, portable policy, and Pi's extension loader.
A normal-user Windows 11 terminal smoke test is still required before treating
the Windows implementation as release-qualified.

## Tools

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `bg_run` | `command`, optional `shell`, `name`, and `timeout` | Start a shell command; return ID, PID, shell, and log path |
| `bg_status` | Optional `id` | Inspect one task or list the newest 50 tasks |
| `bg_kill` | `id` | Stop the task and return its final state |

IDs are exact, random identifiers, never intentionally reused across reloads.
`timeout` is in seconds; omitting it means no timeout. Use Pi's built-in `read`
tool to inspect the returned log path. Logs combine stdout and stderr; ordering
between the two streams depends on pipe delivery.

For example, ask Pi to run `sleep 2; echo done` with `bg_run`. Continue independent
work or end the turn; do not use blocking sleeps or poll status/logs to wait.

In interactive and RPC modes, pix-bg sends a steering message when a task exits,
times out, or hits the output cap. If the agent is busy, Pi delivers the message
after the current tool calls finish, before the next model request. If the agent
is idle, Pi starts a turn without user input.

Completions within 250 ms are batched. Messages include outcomes, duration, log
paths, and bounded output tails. On macOS/Linux, signal termination is distinct
from success: `kill -KILL $$` reports `SIGKILL (exit code 137)`.

Stopping with `bg_kill` returns the outcome directly without another notification.
Stopping from `/bg` queues a next-turn message without waking the agent.

If an automatic stop cannot be delivered, the task stays `stopping` and cleanup
remains retryable. Task details retain the most recent internally reported error
as `lastError`, shown in formatted status too; UI clients also receive an error
notice without waking the agent. Errors do not declare completion or replace the
first timeout/output-cap reason. Explicit stop errors are still returned to callers.

## Background Pi subagents

By default, `bg_run`'s prompt guidelines suggest delegating independent tasks to
child Pi processes. This is optional guidance, not automatic delegation.
To omit this hint, set `PIX_BG_SUBAGENT_HINTS=0` before starting Pi:

```sh
PIX_BG_SUBAGENT_HINTS=0 pi
```

Only the exact value `0` disables the hint. Background tools, no-polling
instructions, and manually launching Pi remain available.

With an interactive or RPC parent session, pass a command like this to `bg_run`:

```sh
pi --print --no-session --tools read,grep,find,ls \
  --append-system-prompt 'Report actionable bugs with file paths and line numbers.' \
  'Review src/ for correctness and error-handling problems.'
```

Run the child in the foreground inside the task: do not append `&` or daemonize.
`--print` returns the final answer and exits; `--no-session` avoids saving the
child's session. Read its task log after completion. Use `--model` when a specific
model is required; the parent's active model is not automatically inherited.
Extensions are not disabled, so configured custom providers and tools can load.

Give each child a self-contained task and necessary context. Conversation history
is separate, but filesystem access and OS permissions are shared; this is not a
sandbox. Avoid concurrent edits to the same files. Parent shutdown, reload, and
session replacement stop the child, as with any background task. Print/JSON
parents do not wait for background tasks, so use an interactive/RPC parent for
completion wake-ups. The print-mode child should finish its own work directly,
not launch nested background tasks that stop when it exits.

## Interactive UI

A two-line indicator appears above the input editor at session startup, even
before any tasks have run:

```text
──  Background Tasks ──────────────────────────────────────
  Running 0  Succeeded 0  Failed 0 󰗖 Timeout 0 󰍷 Killed 0
```

Use `/bg toggle` to hide or show the indicator. Hiding it does not stop tasks or
reset counts; `/bg` still opens the task viewer. Visibility resets to shown on
reload or session replacement.

The title divider fills the available width; the counts line starts with one
space. The `` icon uses the theme's `muted` color. Divider lines use `borderMuted`,
heading text and status labels use `dim`, and numeric counts use `text`. Each
status icon uses the color below; blue is approximated in 256-color terminals.
Theme colors refresh when the theme changes, and both lines are truncated on
narrow terminals. Unless hidden, counts remain visible while idle. They reset on
reload or session replacement and are not restored from history. Commands that
fail to launch are not counted.

`/bg` lists detailed outcomes with the same colored status icons as the indicator,
without repeating its legend. Use a Nerd Font to display these icons:

| Status | Icon color | Meaning |
| --- | --- | --- |
|  Running | Blue `#68779f` | Still running or cleaning up |
|  Succeeded | Theme `success` | Exit code 0 |
|  Failed | Theme `error` | Nonzero exit, signal, or execution error |
| 󰗖 Timeout | Theme `warning` | Timeout or output limit reached |
| 󰍷 Killed | Theme `muted` | Intentionally stopped by the user, agent, or shutdown |

Task-list rows, menu titles, and output-view headers share a compact summary.
The task list aligns outcomes and durations across entries:

```text
→  5f2e2ed719c9  computation-smoke-test 󰐦 0 󰔛 0.1s
   a2cdec80d7cc  runtime-smoke-test     󰐦 0 󰔛 0.0s
```

`` marks the task name, `󰐦` precedes the exit code, and `󰔛` precedes elapsed
time. Signals retain their names, such as `󰐦 137 (SIGKILL)`; tasks without an
exit code show their status or reason instead. These summaries prioritize IDs,
outcomes, and durations over long task names. Columns stay stable while scrolling;
narrow terminals truncate names or drop alignment padding to preserve details.

Status and theme colors refresh while the list is open, without moving your
selection when another task starts. The navigation hint is indented by one space
and separated from the task rows by a blank line. Short viewports reduce spacing
and prioritize task rows. Navigation wraps between the first and last tasks;
action and confirmation menus stop at their boundaries. Select a task to view
output or kill a running task after confirmation, which defaults to No.

The output viewer starts with a full-width separator above its header. It shows
the last 8 KiB between scroll-indicator dividers and refreshes once per second
while the task runs. Like Pi's input editor, the dividers show centered counts
such as `── ↑ 4 more ──` and `── ↓ 12 more ──` when content is hidden in that
direction. Counts refer to wrapped display rows within the loaded tail, not the
entire log file. Narrow terminals omit `more`, then the count, keeping the arrow
rather than showing a partial number. Short viewports reduce metadata and
decoration to preserve output.
Views reserve six rows for the indicator, Pi's spacer and default footer, and one
transcript row. Below nine terminal rows, Pi's minimum editor height can still
clip the surrounding indicator or footer.
Jumping to the bottom resumes following the tail. Read the log file for older
output. No global shortcut is registered. The viewer is interactive-only; tools
also work in RPC, JSON, and print modes.

### Keybindings

All views use Pi's semantic keybindings. Hints show the configured keys and omit
disabled actions; the extension does not add hardcoded aliases or change Pi's
configuration.

| Behavior | Pi actions | Default keys |
| --- | --- | --- |
| Navigate lists or scroll output | `tui.select.up`, `tui.select.down` | Up, Down |
| Select a task or menu item | `tui.select.confirm` | Enter |
| Cancel or return to the task list | `tui.select.cancel` | Esc, Ctrl+C |
| Page through output | `tui.select.pageUp`, `tui.select.pageDown` | Page Up, Page Down |
| Jump to the start or follow output | `tui.altScreen.top`, `tui.altScreen.bottom` | Ctrl+Home, Ctrl+End on Pi 1.10.0 |

For Vim-style selection keys, merge these entries into Pi's `keybindings.json`
(`~/.pi/agent/keybindings.json` by default), then run `/reload`:

```json
{
  "tui.select.up": ["up", "k"],
  "tui.select.down": ["down", "j"],
  "tui.select.confirm": ["enter", "l"],
  "tui.select.cancel": ["escape", "ctrl+c", "h", "q"]
}
```

These settings apply wherever Pi uses the same actions, not just `/bg`. See
[Pi's keybinding reference](https://pi.dev/docs/latest/keybindings) for details.

## Output cap

`PIX_BG_MAX_OUTPUT_BYTES` sets the per-task stored-output cap. It must be a
positive safe integer; the default is **104857600 bytes (100 MiB)**. Exceeding
it stops the task with an `output_capped` outcome. ANSI escape sequences and
unsafe control characters are stripped before storage. The byte cap may split
a final UTF-8 character.

Logs are stored under `os.tmpdir()/pi-bg-<identity>/<session-id>/<task-id>.log`.
The identity is the effective UID on macOS/Linux and the user SID on Windows, so
users sharing a temp directory do not block one another. POSIX directories/files
use owner-only permissions. Windows directories use protected, inheritable ACLs
restricted to the current user and SYSTEM; new log files inherit those ACLs.
Existing parent and session directories must satisfy the platform's ownership and
access checks. Symlinks, Windows junctions, and other reparse points are rejected;
unsafe paths are never repaired. Windows log paths must be absolute local paths
on a fixed NTFS volume; UNC/device paths and reparse-point ancestors are unsupported.
Logs remain after tasks finish and after reload so that result paths stay useful.
Remove old logs yourself; they may contain sensitive command output. Task metadata
in tool results and completion-message `details` remains in the session, but the
live registry is not reconstructed from history.

## Lifecycle and limits

- On macOS/Linux, Pi owns detached process groups directly. Stopping sends
  SIGTERM, then SIGKILL after a two-second grace period if needed. On Windows, a
  per-task supervisor owns a Job Object and stopping is forceful. There is no
  tmux backend or persistent daemon.
- A task ends with its shell. When the shell exits, remaining processes in its
  group/job are terminated, including children that still hold output pipes open.
  Commands must not daemonize, call `setsid`, launch WSL/VM work, use WMI to create
  unrelated processes, or otherwise escape supervision.
- Every shutdown, reload, new session, resume, or fork stops current tasks.
  Shutdown suppresses completion notifications. Tasks do not survive `/reload`.
  Tree navigation within the same runtime does not recreate or rewind processes.
- Print/JSON invocations (`pi -p` / `pi --mode json`) do not wait for background
  tasks or wake an idle agent. They stop remaining tasks when the invocation ends.
- A Pi crash or SIGKILL can orphan processes. There is no watchdog; use the
  recorded PID/process group to inspect and clean up manually.
- Commands inherit Pi's environment and working directory and use Pi's discovery
  for the selected shell (`bash` by default, or `powershell` on Windows), with
  stdin disconnected. Shells are resolved at task launch, not session startup.
  There is no sandbox, interactive prompt handling, concurrency limit, or
  automatic log retention.
- Windows support is experimental. Reload survival is unsupported on every OS.

## Release

Before publishing Windows support, complete the normal-user Windows smoke test.
After merging reviewed release changes, tag `pix-bg-v<package-version>` and publish
from `packages/pix-bg` manually. The repository has no automated publish workflow.
