import { createMessageReader, writeMessage } from "./protocol.mjs";
import { TOOLS, executeTool, shutdownClient } from "./tools.mjs";

const SERVER_INFO = {
  name: "dsh-bridge",
  version: "1.1.1"
};

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05"]);

function sendResult(id, result, framing) {
  writeMessage(process.stdout, { jsonrpc: "2.0", id, result }, framing);
}

function sendError(id, code, message, framing) {
  writeMessage(process.stdout, { jsonrpc: "2.0", id, error: { code, message } }, framing);
}

async function handleMessage(msg, framing) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    if (msg && msg.id !== undefined) {
      sendError(msg.id, -32600, "Invalid JSON-RPC 2.0 request", framing);
    }
    return;
  }

  const { id, method, params } = msg;

  // Notifications have no id and expect no response
  if (id === undefined) {
    return;
  }

  try {
    if (method === "initialize") {
      const requestedVersion = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : "2024-11-05";
      sendResult(
        id,
        {
          protocolVersion,
          capabilities: {
            tools: {}
          },
          serverInfo: SERVER_INFO
        },
        framing
      );
      return;
    }

    if (method === "ping") {
      sendResult(id, {}, framing);
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS }, framing);
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments ?? {};
      if (typeof toolName !== "string" || !toolName) {
        sendError(id, -32602, "Missing required parameter: name", framing);
        return;
      }
      const { isError, payload } = await executeTool(toolName, toolArgs);
      sendResult(
        id,
        {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          isError
        },
        framing
      );
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`, framing);
  } catch (err) {
    process.stderr.write(`[dsh-bridge] Unhandled error on ${method}: ${err?.stack || err}\n`);
    sendError(id, -32603, err?.message || "Internal server error", framing);
  }
}

const reader = createMessageReader(
  process.stdin,
  (msg, framing) => {
    void handleMessage(msg, framing);
  },
  (err) => {
    process.stderr.write(`[dsh-bridge] Protocol parse error: ${err?.message || err}\n`);
  }
);

function cleanup() {
  reader.close();
  shutdownClient();
}

process.stdin.on("end", () => {
  cleanup();
  process.exit(0);
});
process.on("SIGINT", () => {
  cleanup();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(0);
});

process.stdin.resume();
