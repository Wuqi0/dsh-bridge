/**
 * Zero-polling event waiter for dsh-bridge background tasks.
 * Watches the local state file written atomically by the dsh-bridge MCP server
 * and exits immediately when the target DSH turn completes, errors, cancels,
 * or requires user interaction (permission/question).
 *
 * Usage:
 *   node scripts/wait-session.mjs --session <sessionId> [--run <runId>] [--turn <turnId>] [--timeout <sec>]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function parseArgs(argv) {
  const out = { sessionId: null, runId: null, minTurn: 0, timeoutSec: 3600, pollMs: 500 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if ((a === "--session" || a === "-s") && argv[i + 1]) {
      out.sessionId = argv[++i];
    } else if ((a === "--run" || a === "-r") && argv[i + 1]) {
      out.runId = argv[++i];
    } else if ((a === "--turn" || a === "-t") && argv[i + 1]) {
      out.minTurn = Number.parseInt(argv[++i], 10) || 0;
    } else if (a === "--timeout" && argv[i + 1]) {
      out.timeoutSec = Math.max(5, Number.parseInt(argv[++i], 10) || 3600);
    } else if (!a.startsWith("-") && !out.sessionId) {
      out.sessionId = a;
    }
  }
  return out;
}

function getSessionStatePath(sessionId) {
  const dir = process.env.DSH_BRIDGE_STATE_DIR || path.join(os.tmpdir(), "dsh-bridge-state");
  const safe = String(sessionId || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(dir, `${safe}.json`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function formatCompactResult(state, stateFile) {
  const MAX_TEXT = 16000;
  let text = typeof state.text === "string" ? state.text : "";
  let textTruncated = false;
  if (text.length > MAX_TEXT) {
    textTruncated = true;
    text =
      text.slice(0, 6000) +
      `\n\n... [truncated ${text.length - 14000} chars; full snapshot in ${stateFile}] ...\n\n` +
      text.slice(-8000);
  }

  const rawTools = Array.isArray(state.toolCalls) ? state.toolCalls : [];
  const toolSummary = rawTools.slice(-20).map((tc) => ({
    title: tc.title ?? null,
    kind: tc.kind ?? null,
    status: tc.status ?? null,
    ...(tc.outputPreview ? { outputPreview: String(tc.outputPreview).slice(0, 200) } : {})
  }));

  return {
    sessionId: state.sessionId,
    turnId: state.turnId ?? null,
    runId: state.runId ?? null,
    status: state.status,
    title: state.title ?? null,
    text,
    ...(textTruncated ? { textTruncated: true } : {}),
    toolCallCount: rawTools.length,
    recentToolCalls: toolSummary,
    pendingInteractions: state.pendingInteractions ?? [],
    lastResult: state.lastResult ?? null,
    lastError: state.lastError ?? null,
    usage: state.usage ?? null,
    stateFile
  };
}

const args = parseArgs(process.argv.slice(2));
if (!args.sessionId) {
  console.error(
    "Usage: node wait-session.mjs --session <sessionId> [--run <runId>] [--turn <turnId>] [--timeout <sec>]"
  );
  process.exit(2);
}

const stateFile = getSessionStatePath(args.sessionId);
const startedAt = Date.now();
const deadline = startedAt + args.timeoutSec * 1000;
let lastMtimeMs = -1;
let lastPidCheckAt = 0;

function checkOnce() {
  if (Date.now() > deadline) {
    console.log(
      JSON.stringify(
        {
          sessionId: args.sessionId,
          status: "wait_timeout",
          error: `Timed out after ${args.timeoutSec}s waiting for DSH session to finish.`,
          stateFile
        },
        null,
        2
      )
    );
    process.exit(0);
  }

  let stat;
  try {
    stat = fs.statSync(stateFile);
  } catch {
    return;
  }

  let state = null;
  if (stat.mtimeMs !== lastMtimeMs || Date.now() - lastPidCheckAt >= 5000) {
    try {
      state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      lastMtimeMs = stat.mtimeMs;
    } catch {
      return;
    }
  }
  if (!state) return;

  const turnId = Number(state.turnId) || 0;
  const matched = args.runId ? state.runId === args.runId : turnId >= args.minTurn;
  if (matched && state.status && state.status !== "running") {
    console.log(JSON.stringify(formatCompactResult(state, stateFile), null, 2));
    process.exit(0);
  }

  if (Date.now() - lastPidCheckAt >= 5000) {
    lastPidCheckAt = Date.now();
    if (state.serverPid && !isPidAlive(state.serverPid)) {
      console.log(
        JSON.stringify(
          {
            sessionId: args.sessionId,
            turnId,
            status: "bridge_exited",
            error: `dsh-bridge MCP server (pid ${state.serverPid}) exited before the turn finished.`,
            stateFile
          },
          null,
          2
        )
      );
      process.exit(0);
    }
  }
}

checkOnce();
setInterval(checkOnce, args.pollMs);
