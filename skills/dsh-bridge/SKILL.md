---
name: dsh-bridge
description: Orchestrate and collaborate with a local DSH Desktop (DeepSeek Harness) instance from Antigravity over the official @agents-anywhere/dsh-agent-bridge (MeshCall + ACP v1). Use when the user asks to delegate tasks to DSH, inspect or resume DSH sessions, steer a running DSH turn, or review DSH outputs.
---

# DSH Bridge Collaboration Workflow

Use the `dsh-bridge` MCP tools to delegate tasks to local DSH Desktop and synchronize results cleanly.

## Tools Overview

- **Read-only / zero-token calls**:
  - `dsh_health_check`: Verify local Node 22+, discover active endpoints (token-redacted), and verify Router + ACP `info` / `initialize`.
  - `dsh_list_sessions`: List existing DSH sessions (optionally filtered by `cwd`).
- **Session lifecycle**:
  - `dsh_create_session`: Reserve a new session in a target `cwd` (materializes on first prompt).
  - `dsh_resume_session`: Follow an existing session (`replay: false` by default, or `replay: true` with `cwd`).
  - `dsh_set_config`: Change `model`, `reasoning_effort`, `permission`, `agent_preset`, `plan_mode`, or `agent_team`.
- **Task execution & control**:
  - `dsh_send_task`: Send a prompt to a session (or auto-create with `cwd`). Waits up to `waitMs` and returns early if DSH completes, errors, or requests interaction.
  - `dsh_poll_session`: Poll progress (`status`, `text`, `toolCalls`, `pendingInteractions`, incremental `events` via `sinceSeq`).
  - `dsh_steer`: Inject mid-turn guidance while DSH is still running.
  - `dsh_cancel`: Cancel active work on a session.
- **Interactive responses**:
  - `dsh_respond_permission`: Answer `session/request_permission`.
  - `dsh_respond_question`: Answer `elicitation/create`.

## Standard Operating Rules

1. **Check connectivity and existing sessions first**: Call `dsh_health_check` if the connection state is unknown or if DSH Desktop was just started/restarted. Before auto-creating a new session, call `dsh_list_sessions` (filtered by `cwd`) and reuse an existing relevant idle/active session via `sessionId` (use `dsh_resume_session` with default `replay: false` to avoid dumping huge history into context). Even after `dsh_cancel`, prefer continuing in the same session with corrective instructions rather than creating a duplicate session; only create a new session when none matches or clean isolation is explicitly needed. When a task needs a permission change (with user authorization), pass `permission` directly in `dsh_send_task` instead of an extra `dsh_set_config` call, and restore `workspace-write` once at the end of a multi-step test batch.
2. **Write crisp delegated briefs (reuse-first)**: When calling `dsh_send_task`, include exact target directory/files, existing reusable tools/executables/scripts (across both workspaces), constraints, and expected verification output. Explicitly instruct DSH to **search and reuse existing tools/binaries first and forbid rewriting them from scratch**, only adding minimal edits or a minimal new script after confirming existing tools cannot cover the case (steer via `dsh_steer` if DSH starts reinventing the wheel).
3. **Zero-polling wait for long tasks (never burn tokens polling)**:
   - Call `dsh_send_task` with the default `waitMs: 5000`. Short tasks return immediately; longer tasks return `status: "running"` plus a ready-to-run `waitCommand` (`node .../scripts/wait-session.mjs --session <id> --turn <n>`).
   - **Do NOT loop `dsh_poll_session` while waiting.** Instead, run `waitCommand` as a background `run_command` (`WaitMsBeforeAsync: 500`), then either work on Gemini's own parallel track or stop calling tools so the host wakes you once with DSH's final snapshot (or `needs_interaction`) at **zero waiting token cost**.
   - Instruct DSH to write verbose raw logs to disk and return concise metrics, PASS/FAIL summary, and log paths.
4. **Approval & question safety guardrail**:
   - When `status === "needs_interaction"`, inspect `pendingInteractions`.
   - For **high-risk permissions** (destructive commands, file deletions, git push, installing global packages, modifying files outside the requested workspace), **STOP and ask the user for explicit confirmation** before calling `dsh_respond_permission`.
   - For `question` (`elicitation/create`) requests where user preference is required, ask the user and relay their exact answer via `dsh_respond_question`.
5. **Token hygiene**: Never inspect, print, or copy raw files under `~/.agents-anywhere/dsh-agent-bridge/endpoints/` into chat. Always rely on `dsh-bridge` MCP tools, which keep tokens strictly inside the local MCP process memory.
6. **Verify delegated work**: After DSH finishes (`status === "completed"`), review its summary and modified files before reporting completion to the user.
