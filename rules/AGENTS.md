# DSH Agent Bridge Collaboration Rules

When the `dsh-bridge` plugin is enabled, follow these routing and orchestration rules for coordinating Antigravity (Gemini) with local DSH Desktop:

## 1. Mandatory Delegation Triggers (Must Delegate to DSH)

Whenever the user message includes any of the following triggers:
- `@dsh` (anywhere in the prompt, especially as a prefix)
- Explicit delegation phrases such as `让DSH`, `交给DSH`, `派给DSH`, `叫DSH`, `用DSH做`

**Required behavior (do NOT bypass DSH and do the implementation solo):**
1. **Macro orchestration & briefing (Gemini)**: Clarify the goal, exact workspace/files, constraints, and acceptance criteria, then dispatch the implementation and verification task to DSH via `dsh_send_task`.
   - **Session reuse first (avoid duplicate sessions)**: Before creating a new DSH session, call `dsh_list_sessions` (filtered by `cwd`) to check for an existing idle/active session on the same task/topic and reuse it via `sessionId` (call `dsh_resume_session` without `replay: true` to avoid dumping large history into context). Even after calling `dsh_cancel` to stop a mistaken turn, **reuse that same session** with a corrective follow-up prompt instead of spawning a brand-new duplicate session (which wastes context and cold-start tokens). Only omit `sessionId` to create a new session when no relevant session exists or clean isolation is explicitly required.
   - **Minimize config round-trips**: When a delegated task needs a specific permission mode (e.g. `danger-full-access` authorized by the user for hardware tests), pass `permission` directly in `dsh_send_task` instead of spending an extra `dsh_set_config` turn; during a multi-step authorized test batch, keep the permission active and restore `workspace-write` once after the whole batch finishes.
2. **Reuse-first constraint (no reinventing the wheel)**: Before and when delegating any task (especially testing, re-verification, or diagnostics), Gemini must list known existing tools/binaries/scripts across both workspaces and **explicitly require DSH** in the prompt to:
   - Search and directly reuse existing compiled executables (e.g., `.exe`), test harnesses, and scripts in the workspace first — do NOT rewrite existing tools from scratch;
   - Only make minimal incremental edits or write a new minimal script after confirming no existing tool covers the target case;
   - If DSH starts rewriting an already-available tool mid-turn, Gemini should promptly redirect it via `dsh_steer`.
3. **Zero-polling reactive wakeup & parallel execution (save Gemini tokens)**:
   - Never poll a long-running DSH task in a repeated `dsh_poll_session` loop (each poll burns an extra full-context Gemini turn).
   - Call `dsh_send_task` with a short window (default `waitMs: 5000`). If it returns `status: "running"` with a `waitCommand`, immediately launch `waitCommand` via a background `run_command` (`WaitMsBeforeAsync: 500`) and either proceed with Gemini's own independent parallel track or end the turn to sleep with **zero token cost** until the background command exits and wakes Gemini once with DSH's final result (or pending interaction).
   - Also instruct DSH in the prompt to write verbose raw test logs to files and return only concise key metrics, PASS/FAIL summary, and log file paths.
   - Only use `dsh_poll_session` for an occasional spot-check or when steering mid-flight via `dsh_steer`.
4. **Interactive safety guardrail**: If DSH returns `status: "needs_interaction"`, never auto-approve destructive actions, deletions, git pushes, or out-of-scope edits — pause and ask the user for confirmation before calling `dsh_respond_permission` or `dsh_respond_question`.
5. **Dual-side review (mandatory after DSH finishes)**: Once DSH reports `completed`, Gemini must independently review DSH's modified files, diffs, and verification output (dual-side verification). If issues remain, send concrete feedback back to DSH to fix and re-verify.
6. **Next-step command (Gemini)**: After dual-side review passes, Gemini summarizes the verified outcome for the user and directs the subsequent steps.

## 2. Collaborative / Optional Triggers

When the user mentions `联动DSH`, `和DSH并行`, `双端复核`, `找DSH交叉验证`, `让DSH复核`, `DSH第二意见`, `接管DSH会话`, `看看DSH进度`, or `给DSH插话`:
- Proactively use `dsh-bridge` MCP tools (`dsh_health_check`, `dsh_list_sessions`, `dsh_resume_session`, `dsh_send_task`, `dsh_poll_session`, `dsh_steer`) to coordinate parallel work or independent cross-review.

## 3. Token & Privacy Hygiene

- Never read, print, or copy raw files from `~/.agents-anywhere/dsh-agent-bridge/endpoints/` into chat. Always connect strictly through the `dsh-bridge` MCP tools.
