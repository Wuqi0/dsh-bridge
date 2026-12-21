# Changelog

## v1.1.2 (2026-12-21)
- Increase default `wait-session.mjs` timeout from 30 minutes (`1800s`) to 60 minutes (`3600s`) for ultra-long stability runs.
- Add unique per-turn `runId` (`<pid>-<turnId>-<ts>`) and `--run <runId>` exact matching in `wait-session.mjs` to eliminate any cross-restart stale state file race conditions (fully backwards-compatible with `--turn`).

## v1.1.1 (2026-12-16)
- Compact `dsh_set_config` response via `summarizeConfigOptions()` instead of returning full model option lists.
- Add optional `permission` parameter to `dsh_send_task` to avoid extra `dsh_set_config` round-trips.
- Reinforce rules/skills: default `dsh_resume_session` without `replay: true`, and keep authorized permission across a test batch before restoring once.

## v1.1.0 (2026-12-15)
- Add zero-polling reactive wakeup architecture: atomic local session state persistence (`os.tmpdir()/dsh-bridge-state/<sessionId>.json`) + `scripts/wait-session.mjs` event waiter.
- Attach dynamic `waitCommand` when `dsh_send_task` / `dsh_respond_*` returns `running` (default `waitMs: 5000`), eliminating repeated `dsh_poll_session` token overhead.

## v1.0.6 (2026-12-15)
- Auto-resolve `cwd` in `dsh_resume_session` and support `session/resume` with fallback to `session/load`.
- Compact `dsh_create_session` and `dsh_resume_session` config responses.

## v1.0.5 (2026-12-15)
- Add 15s client-initiated MeshCall `ping`/`pong` keepalive heartbeat so long silent tool executions do not drop WebSocket (`code=1006`).
- Change flow-control refill threshold to `1` for immediate `stream.window` credit return.

## v1.0.4 (2026-12-15)
- Fix stale pending interaction (`perm_0`) deadlock after WebSocket disconnect/reconnect.
- Clean up pending interactions and active turn count in `dsh_cancel` so canceled sessions can be reused in place.

## v1.0.3 (2026-12-15)
- Add session-reuse-first and reuse-existing-tools-first constraints in `rules/AGENTS.md` and `skills/dsh-bridge/SKILL.md`.

## v1.0.2 (2026-12-15)
- Add `rules/AGENTS.md` with `@dsh` mandatory delegation triggers and dual-side review loop.

## v1.0.1 (2026-12-15)
- Compact session snapshots and events (`includeEvents` defaults to `false`).
- Add portable `install.ps1` and `install.sh` installers.

## v1.0.0 (2026-12-15)
- Initial portable zero-dependency MCP bridge for `@agents-anywhere/dsh-agent-bridge` (MeshCall + ACP v1).
