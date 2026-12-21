/**
 * MCP tool definitions and handlers for dsh-bridge.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { DshBridgeClient, discoverEndpoints, sanitizeEndpoint } from "./acp-client.mjs";

const client = new DshBridgeClient();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WAIT_SCRIPT_PATH = path.resolve(__dirname, "..", "scripts", "wait-session.mjs");

export function shutdownClient() {
  client.disconnect("server shutdown");
}

function attachWaitHelper(snapshot) {
  if (!snapshot || snapshot.status !== "running") return snapshot;
  const runFlag = snapshot.runId ? ` --run "${snapshot.runId}"` : "";
  const cmd = `node "${WAIT_SCRIPT_PATH}" --session "${snapshot.sessionId}"${runFlag} --turn ${snapshot.turnId || 0}`;
  return {
    ...snapshot,
    waitCommand: cmd,
    waitHint:
      "Task is still running. To avoid burning tokens via repeated dsh_poll_session loops, run `waitCommand` as a background shell command (WaitMsBeforeAsync: 500) and let the host wake you automatically when DSH completes or requests interaction."
  };
}

function summarizeConfigOptions(configOptions) {
  if (!Array.isArray(configOptions)) return null;
  return Object.fromEntries(
    configOptions
      .filter((o) => o && o.id)
      .map((o) => [o.id, o.currentValue ?? null])
  );
}

async function resolveSessionCwd(sessionId, providedCwd) {
  if (providedCwd) return providedCwd;
  const listed = await client.acpRequest("session/list", {});
  const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
  const matched = sessions.find((s) => s && s.sessionId === sessionId);
  return matched?.cwd || process.cwd();
}

export const TOOLS = [
  {
    name: "dsh_health_check",
    description:
      "Read-only health check for the local DSH Agent Bridge (@agents-anywhere/dsh-agent-bridge). Discovers active endpoints (without exposing tokens), connects to the MeshCall Router, and runs info + ACP initialize. Spends zero model tokens.",
    inputSchema: {
      type: "object",
      properties: {
        instanceId: {
          type: "string",
          description: "Optional specific DSH instance_id to connect to."
        },
        forceReconnect: {
          type: "boolean",
          description: "Force closing any cached WebSocket connection and re-discovering endpoints."
        }
      }
    }
  },
  {
    name: "dsh_list_sessions",
    description:
      "List DSH sessions via ACP session/list (read-only, spends zero model tokens).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Optional absolute working directory path to filter sessions."
        },
        cursor: {
          type: "string",
          description: "Optional pagination cursor returned by a previous call."
        }
      }
    }
  },
  {
    name: "dsh_create_session",
    description:
      "Reserve a new DSH session ID in the given working directory via ACP session/new. The session is materialized in DSH Desktop upon the first dsh_send_task call.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute working directory path for the new DSH session."
        }
      },
      required: ["cwd"]
    }
  },
  {
    name: "dsh_resume_session",
    description:
      "Attach to an existing DSH session to receive its live updates or send follow-up tasks. Uses session/resume (no replay) by default, or session/load when replay=true.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Existing DSH session ID."
        },
        replay: {
          type: "boolean",
          description: "If true, use session/load to replay recent history (requires cwd)."
        },
        cwd: {
          type: "string",
          description: "Absolute working directory (required when replay=true)."
        }
      },
      required: ["sessionId"]
    }
  },
  {
    name: "dsh_send_task",
    description:
      "Send a prompt/task to a DSH session (or auto-create a session if cwd is provided without sessionId). Waits up to waitMs for completion, or returns early immediately if DSH requests permission/user input (status='needs_interaction') so it never deadlocks.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Target DSH session ID. Omit to auto-create a new session (requires cwd)."
        },
        cwd: {
          type: "string",
          description: "Working directory used when auto-creating a new session (if sessionId is omitted)."
        },
        prompt: {
          type: "string",
          description: "Task instructions or message to send to DSH."
        },
        permission: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          description:
            "Optional permission mode to set on the session right before sending the prompt (avoids a separate dsh_set_config round-trip)."
        },
        waitMs: {
          type: "number",
          description:
            "Milliseconds to wait before returning current progress (0 for immediate async return, default 5000, max 300000). For long tasks, use default 5000 and then run the returned `waitCommand` in a background shell command for zero-token reactive wakeup."
        },
        includeThought: {
          type: "boolean",
          description: "Include accumulated agent thought text in the response (default false)."
        },
        includeEvents: {
          type: "boolean",
          description: "Include raw lifecycle/tool event list in the response (default false)."
        }
      },
      required: ["prompt"]
    }
  },
  {
    name: "dsh_poll_session",
    description:
      "Poll a running or idle DSH session for updated output text, tool calls, plan, pending permission/question interactions, and incremental events.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "DSH session ID to inspect."
        },
        waitMs: {
          type: "number",
          description:
            "Optional milliseconds to wait for completion or a new interaction before returning (default 10000, 0 for immediate snapshot)."
        },
        sinceSeq: {
          type: "number",
          description: "Only include events with seq greater than sinceSeq."
        },
        includeThought: {
          type: "boolean",
          description: "Include accumulated thought text (default false)."
        },
        includeEvents: {
          type: "boolean",
          description: "Include lifecycle/tool event list (automatically true when sinceSeq > 0)."
        }
      },
      required: ["sessionId"]
    }
  },
  {
    name: "dsh_steer",
    description:
      "Send mid-turn steering instructions into a currently running DSH session via _session/steering.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Target running DSH session ID."
        },
        prompt: {
          type: "string",
          description: "Steering message to inject into the active turn."
        }
      },
      required: ["sessionId", "prompt"]
    }
  },
  {
    name: "dsh_respond_permission",
    description:
      "Respond to a pending DSH permission request (session/request_permission) returned in pendingInteractions.",
    inputSchema: {
      type: "object",
      properties: {
        interactionId: {
          type: "string",
          description: "The interactionId from pendingInteractions (e.g., perm_900)."
        },
        optionId: {
          type: "string",
          description: "Selected optionId from the interaction's options array (required unless cancel=true)."
        },
        cancel: {
          type: "boolean",
          description: "If true, cancel/defer answering the permission request."
        },
        waitMs: {
          type: "number",
          description: "Optional milliseconds to wait for task progress after responding (default 5000)."
        }
      },
      required: ["interactionId"]
    }
  },
  {
    name: "dsh_respond_question",
    description:
      "Respond to a pending DSH question/elicitation request (elicitation/create) returned in pendingInteractions.",
    inputSchema: {
      type: "object",
      properties: {
        interactionId: {
          type: "string",
          description: "The interactionId from pendingInteractions (e.g., ask_901)."
        },
        action: {
          type: "string",
          enum: ["accept", "decline", "cancel"],
          description: "Response action (default 'accept')."
        },
        content: {
          type: "object",
          description: "Key-value answers matching requestedSchema properties when action='accept'."
        },
        waitMs: {
          type: "number",
          description: "Optional milliseconds to wait for task progress after responding (default 5000)."
        }
      },
      required: ["interactionId"]
    }
  },
  {
    name: "dsh_set_config",
    description:
      "Change a session configuration option via session/set_config_option (e.g. model, reasoning_effort, permission, agent_preset, plan_mode, agent_team).",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Target DSH session ID."
        },
        configId: {
          type: "string",
          description: "Configuration option ID (e.g. 'model', 'reasoning_effort', 'permission', 'plan_mode')."
        },
        value: {
          type: "string",
          description: "Option value (for 'model', use JSON stringified [provider, model])."
        }
      },
      required: ["sessionId", "configId", "value"]
    }
  },
  {
    name: "dsh_cancel",
    description: "Cancel active tasks on this connection for a DSH session via session/cancel.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "DSH session ID to cancel."
        }
      },
      required: ["sessionId"]
    }
  }
];

export async function executeTool(name, args = {}) {
  try {
    switch (name) {
      case "dsh_health_check": {
        const discovery = discoverEndpoints();
        const conn = await client.ensureConnected({
          instanceId: args.instanceId,
          forceReconnect: Boolean(args.forceReconnect)
        });
        return {
          isError: false,
          payload: {
            ok: true,
            nodeVersion: process.version,
            endpointsDir: discovery.dir,
            discoveredCount: discovery.endpoints.length,
            discoveredInstances: discovery.endpoints.map(sanitizeEndpoint),
            connected: conn
          }
        };
      }

      case "dsh_list_sessions": {
        await client.ensureConnected();
        const params = {};
        if (args.cwd) params.cwd = args.cwd;
        if (args.cursor) params.cursor = args.cursor;
        const result = await client.acpRequest("session/list", params);
        return { isError: false, payload: result };
      }

      case "dsh_create_session": {
        if (!args.cwd) {
          throw new Error("Missing required parameter: cwd");
        }
        await client.ensureConnected();
        const result = await client.acpRequest("session/new", {
          cwd: args.cwd,
          mcpServers: []
        });
        if (result?.sessionId) {
          const tracker = client.getTracker(result.sessionId);
          if (result.configOptions) tracker.configOptions = result.configOptions;
        }
        return {
          isError: false,
          payload: {
            sessionId: result?.sessionId,
            currentConfig: summarizeConfigOptions(result?.configOptions)
          }
        };
      }

      case "dsh_resume_session": {
        if (!args.sessionId) {
          throw new Error("Missing required parameter: sessionId");
        }
        await client.ensureConnected();
        const cwd = await resolveSessionCwd(args.sessionId, args.cwd);
        let mode = args.replay ? "load" : "resume";
        let result;

        if (args.replay) {
          result = await client.acpRequest("session/load", {
            sessionId: args.sessionId,
            cwd,
            mcpServers: []
          });
        } else {
          try {
            result = await client.acpRequest("session/resume", {
              sessionId: args.sessionId,
              cwd,
              mcpServers: []
            });
          } catch (err) {
            // Fallback to session/load if resume rejects params
            mode = "load";
            result = await client.acpRequest("session/load", {
              sessionId: args.sessionId,
              cwd,
              mcpServers: []
            });
          }
        }

        const tracker = client.getTracker(args.sessionId);
        if (result?.configOptions) {
          tracker.configOptions = result.configOptions;
        }
        return {
          isError: false,
          payload: {
            resumed: true,
            mode,
            cwd,
            currentConfig: summarizeConfigOptions(result?.configOptions),
            snapshot: tracker.snapshot()
          }
        };
      }

      case "dsh_send_task": {
        if (!args.prompt || typeof args.prompt !== "string") {
          throw new Error("Missing required parameter: prompt");
        }
        await client.ensureConnected();
        let sessionId = args.sessionId;
        let createdSession = null;
        if (!sessionId) {
          if (!args.cwd) {
            throw new Error("Provide either 'sessionId' or 'cwd' (to auto-create a session).");
          }
          createdSession = await client.acpRequest("session/new", {
            cwd: args.cwd,
            mcpServers: []
          });
          sessionId = createdSession.sessionId;
        }
        if (args.permission) {
          const cfgRes = await client.acpRequest("session/set_config_option", {
            sessionId,
            configId: "permission",
            value: args.permission
          });
          if (cfgRes?.configOptions) {
            client.getTracker(sessionId).configOptions = cfgRes.configOptions;
          }
        }
        const snapshot = await client.sendTask({
          sessionId,
          prompt: args.prompt,
          waitMs: args.waitMs ?? 5000,
          includeThought: Boolean(args.includeThought),
          includeEvents: Boolean(args.includeEvents)
        });
        return {
          isError: false,
          payload: attachWaitHelper({
            ...(createdSession ? { autoCreatedSession: true } : {}),
            ...snapshot
          })
        };
      }

      case "dsh_poll_session": {
        if (!args.sessionId) {
          throw new Error("Missing required parameter: sessionId");
        }
        await client.ensureConnected();
        const waitMs = args.waitMs ?? 10000;
        const tracker = await client.waitForSession(args.sessionId, waitMs);
        return {
          isError: false,
          payload: tracker.snapshot({
            sinceSeq: Number(args.sinceSeq) || 0,
            includeThought: Boolean(args.includeThought),
            includeEvents: Boolean(args.includeEvents)
          })
        };
      }

      case "dsh_steer": {
        if (!args.sessionId || !args.prompt) {
          throw new Error("Missing required parameters: sessionId and prompt");
        }
        await client.ensureConnected();
        const result = await client.acpRequest("_session/steering", {
          sessionId: args.sessionId,
          prompt: [{ type: "text", text: args.prompt }]
        });
        return { isError: false, payload: result };
      }

      case "dsh_respond_permission": {
        if (!args.interactionId) {
          throw new Error("Missing required parameter: interactionId");
        }
        if (!args.cancel && !args.optionId) {
          throw new Error("Provide 'optionId' or set cancel=true");
        }
        const snapshot = await client.respondPermission({
          interactionId: args.interactionId,
          optionId: args.optionId,
          cancel: Boolean(args.cancel),
          waitMs: args.waitMs ?? 5000
        });
        return { isError: false, payload: attachWaitHelper(snapshot) };
      }

      case "dsh_respond_question": {
        if (!args.interactionId) {
          throw new Error("Missing required parameter: interactionId");
        }
        const snapshot = await client.respondQuestion({
          interactionId: args.interactionId,
          action: args.action ?? "accept",
          content: args.content ?? {},
          waitMs: args.waitMs ?? 5000
        });
        return { isError: false, payload: attachWaitHelper(snapshot) };
      }

      case "dsh_set_config": {
        if (!args.sessionId || !args.configId || args.value === undefined) {
          throw new Error("Missing required parameters: sessionId, configId, value");
        }
        await client.ensureConnected();
        const result = await client.acpRequest("session/set_config_option", {
          sessionId: args.sessionId,
          configId: args.configId,
          value: args.value
        });
        if (result?.configOptions) {
          client.getTracker(args.sessionId).configOptions = result.configOptions;
        }
        return {
          isError: false,
          payload: {
            sessionId: args.sessionId,
            configId: args.configId,
            value: args.value,
            currentConfig: summarizeConfigOptions(result?.configOptions)
          }
        };
      }

      case "dsh_cancel": {
        if (!args.sessionId) {
          throw new Error("Missing required parameter: sessionId");
        }
        const payload = await client.cancelSession(args.sessionId);
        return {
          isError: false,
          payload
        };
      }

      default:
        return {
          isError: true,
          payload: { error: `Unknown tool: ${name}` }
        };
    }
  } catch (err) {
    return {
      isError: true,
      payload: {
        error: err?.message || String(err)
      }
    };
  }
}
