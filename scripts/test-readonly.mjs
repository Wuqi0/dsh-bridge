/**
 * End-to-end read-only self-test for the dsh-bridge MCP server.
 * Spawns server/index.mjs over stdio and calls initialize, tools/list,
 * dsh_health_check, and dsh_list_sessions. Spends zero model tokens.
 */

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");

const child = spawn(process.execPath, ["server/index.mjs"], {
  cwd: pluginRoot,
  stdio: ["pipe", "pipe", "pipe"]
});

let stdoutBuf = "";
const pending = new Map();
let nextId = 1;

child.stderr.on("data", (chunk) => {
  process.stderr.write(`[server stderr] ${chunk}`);
});

child.stdout.on("data", (chunk) => {
  stdoutBuf += chunk.toString("utf8");
  let idx;
  while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
    const line = stdoutBuf.slice(0, idx).trim();
    stdoutBuf = stdoutBuf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  }
});

function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`RPC ${method} timed out`));
    }, 10000);
    pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

async function main() {
  try {
    const init = await rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "dsh-bridge-selftest", version: "1.0.0" }
    });
    console.log("[1/4] MCP initialize:", JSON.stringify(init));

    const tools = await rpc("tools/list", {});
    console.log(`[2/4] tools/list: ${tools.tools.length} tools ->`, tools.tools.map((t) => t.name).join(", "));

    const healthResp = await rpc("tools/call", { name: "dsh_health_check", arguments: {} });
    const health = JSON.parse(healthResp.content[0].text);
    if (healthResp.isError || !health.ok) {
      throw new Error(`dsh_health_check failed: ${JSON.stringify(health)}`);
    }
    // Verify no token leaked anywhere in health payload
    const healthText = healthResp.content[0].text;
    if (healthText.includes("mk_client_") || healthText.includes('"token"')) {
      throw new Error("SECURITY CHECK FAILED: token appeared in health check output!");
    }
    console.log(
      "[3/4] dsh_health_check:",
      JSON.stringify({
        ok: health.ok,
        nodeVersion: health.nodeVersion,
        discoveredCount: health.discoveredCount,
        instanceId: health.connected?.endpoint?.instance_id,
        routerUrl: health.connected?.endpoint?.router_url,
        bridgeVersion: health.connected?.info?.bridgeVersion,
        runtimeVersion: health.connected?.info?.runtimeVersion,
        agentInfo: health.connected?.initialize?.agentInfo
      })
    );

    const listResp = await rpc("tools/call", { name: "dsh_list_sessions", arguments: {} });
    const list = JSON.parse(listResp.content[0].text);
    if (listResp.isError) {
      throw new Error(`dsh_list_sessions failed: ${JSON.stringify(list)}`);
    }
    const sessions = Array.isArray(list.sessions) ? list.sessions : [];
    console.log(
      `[4/4] dsh_list_sessions: ${sessions.length} session(s)`,
      sessions.slice(0, 3).map((s) => ({
        sessionId: s.sessionId,
        cwd: s.cwd,
        title: s.title
      }))
    );

    console.log("\n[PASS] dsh-bridge read-only end-to-end test succeeded (0 model tokens spent).");
    child.stdin.end();
    process.exit(0);
  } catch (err) {
    console.error("\n[FAIL]", err?.message || err);
    child.kill();
    process.exit(1);
  }
}

void main();
