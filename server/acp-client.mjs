/**
 * Zero-dependency MeshCall -> ACP v1 client for @agents-anywhere/dsh-agent-bridge.
 * Requires Node 22+ (global WebSocket). Never exposes endpoint tokens.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const INITIAL_WINDOW_CREDIT = 16;
const REFILL_THRESHOLD = 1;
const HEARTBEAT_INTERVAL_MS = 15000;
const MAX_EVENTS_PER_SESSION = 300;
const CONNECT_TIMEOUT_MS = 5000;

export function getStateDir() {
  return process.env.DSH_BRIDGE_STATE_DIR || path.join(os.tmpdir(), "dsh-bridge-state");
}

export function getSessionStatePath(sessionId) {
  const safe = String(sessionId || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(getStateDir(), `${safe}.json`);
}

function writeJsonAtomic(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const text = JSON.stringify(data, null, 2);
    const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmpPath, text, "utf8");
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      fs.writeFileSync(filePath, text, "utf8");
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  } catch {
    // Non-fatal: never break ACP flow if temp state persistence fails
  }
}

function randomId(prefix = "") {
  return `${prefix}${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
}

export function getEndpointsDir() {
  return (
    process.env.DSH_BRIDGE_ENDPOINTS_DIR ||
    path.join(os.homedir(), ".agents-anywhere", "dsh-agent-bridge", "endpoints")
  );
}

export function sanitizeEndpoint(rec) {
  if (!rec) return null;
  return {
    instance_id: rec.instance_id,
    pid: rec.pid ?? null,
    started_at: rec.started_at ?? null,
    router_url: rec.router_url,
    http_url: rec.http_url ?? null,
    services: Array.isArray(rec.services) ? rec.services : [],
    aap_protocol_version: rec.aap_protocol_version ?? null,
    bridge_version: rec.bridge_version ?? null,
    runtime_version: rec.runtime_version ?? null,
    profile_directory: rec.profile_directory ?? null,
    application: rec.application
      ? {
          name: rec.application.name ?? null,
          version: rec.application.version ?? null,
          kind: rec.application.kind ?? null,
          profile: rec.application.profile ?? null
        }
      : null
  };
}

export function discoverEndpoints() {
  const dir = getEndpointsDir();
  if (!fs.existsSync(dir)) {
    return { dir, endpoints: [] };
  }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  const records = [];
  for (const file of files) {
    try {
      const raw = fs.readFileSync(path.join(dir, file), "utf8");
      const rec = JSON.parse(raw);
      if (rec && rec.v === 1 && rec.protocol === "meshcall" && rec.router_url && rec.instance_id && rec.token) {
        records.push(rec);
      }
    } catch {
      // Ignore unreadable or half-written endpoint files
    }
  }
  records.sort((a, b) => String(b.started_at || "").localeCompare(String(a.started_at || "")));
  return { dir, endpoints: records };
}

function summarizeToolContent(content) {
  if (!content) return null;
  if (typeof content === "string") return content.slice(0, 500);
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content.slice(0, 5)) {
      if (typeof item === "string") parts.push(item);
      else if (item?.type === "content" && item?.content?.text) parts.push(item.content.text);
      else if (item?.text) parts.push(item.text);
      else if (item?.path) parts.push(`[diff:${item.path}]`);
      else if (item?.type) parts.push(`[${item.type}]`);
    }
    const joined = parts.join("\n");
    return joined ? joined.slice(0, 500) : null;
  }
  if (typeof content === "object" && content.text) {
    return String(content.text).slice(0, 500);
  }
  return null;
}

class SessionTracker {
  constructor(sessionId) {
    this.sessionId = sessionId;
    this.turnId = 0;
    this.runId = null;
    this.status = "idle"; // idle | running | needs_interaction | completed | error | cancelled
    this.activePromptCount = 0;
    this.text = "";
    this.thought = "";
    this.toolCalls = new Map();
    this.plan = null;
    this.title = null;
    this.configOptions = null;
    this.usage = null;
    this.lastResult = null;
    this.lastError = null;
    this.turnEvent = null;
    this.events = [];
    this.nextSeq = 1;
    this.pendingInteractions = new Map();
    this.waiters = new Set();
    this.stateFile = getSessionStatePath(sessionId);
  }

  persistState() {
    writeJsonAtomic(this.stateFile, {
      serverPid: process.pid,
      updatedAt: new Date().toISOString(),
      ...this.snapshot({ includeThought: false, includeEvents: false })
    });
  }

  pushEvent(type, data) {
    const seq = this.nextSeq++;
    this.events.push({ seq, ts: new Date().toISOString(), type, data });
    if (this.events.length > MAX_EVENTS_PER_SESSION) {
      this.events.splice(0, this.events.length - MAX_EVENTS_PER_SESSION);
    }
    this.notifyWaiters();
  }

  notifyWaiters() {
    for (const fn of this.waiters) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  startNewTurn() {
    this.turnId += 1;
    this.runId = `${process.pid}-${this.turnId}-${Date.now().toString(36)}`;
    this.activePromptCount += 1;
    this.status = this.pendingInteractions.size > 0 ? "needs_interaction" : "running";
    this.text = "";
    this.thought = "";
    this.toolCalls.clear();
    this.lastResult = null;
    this.lastError = null;
    this.pushEvent("turn_started", { turnId: this.turnId, runId: this.runId });
    this.persistState();
  }

  finishTurn(result, error) {
    this.activePromptCount = Math.max(0, this.activePromptCount - 1);
    if (error) {
      this.lastError = error?.message || String(error);
      this.status = "error";
      this.pushEvent("turn_error", { error: this.lastError });
      this.persistState();
      return;
    }
    this.lastResult = result ?? null;
    if (result?.usage) this.usage = result.usage;
    if (result?.stopReason === "cancelled") {
      this.status = "cancelled";
    } else if (this.activePromptCount === 0) {
      this.status = "completed";
    }
    this.pushEvent("turn_completed", { result: this.lastResult });
    this.persistState();
  }

  handleUpdate(update, meta) {
    if (meta?.dsh?.turnEvent) {
      this.turnEvent = meta.dsh.turnEvent;
      this.pushEvent("turn_event", meta.dsh.turnEvent);
    }
    if (!update || typeof update !== "object") return;

    const kind = update.sessionUpdate;
    switch (kind) {
      case "agent_message_chunk": {
        const chunk = update.content?.text ?? "";
        if (chunk) {
          this.text += chunk;
          this.notifyWaiters();
        }
        break;
      }
      case "agent_thought_chunk": {
        const chunk = update.content?.text ?? "";
        if (chunk) {
          this.thought += chunk;
          this.notifyWaiters();
        }
        break;
      }
      case "tool_call": {
        const tcId = update.toolCallId || randomId("tc_");
        const entry = {
          toolCallId: tcId,
          title: update.title ?? null,
          kind: update.kind ?? null,
          status: update.status ?? "pending",
          locations: update.locations ?? null,
          outputPreview: summarizeToolContent(update.content)
        };
        this.toolCalls.set(tcId, entry);
        this.pushEvent("tool_call", entry);
        break;
      }
      case "tool_call_update": {
        const tcId = update.toolCallId;
        const existing = (tcId && this.toolCalls.get(tcId)) || {
          toolCallId: tcId || randomId("tc_"),
          title: null,
          kind: null,
          status: null,
          locations: null,
          outputPreview: null
        };
        if (update.title !== undefined) existing.title = update.title;
        if (update.kind !== undefined) existing.kind = update.kind;
        if (update.status !== undefined) existing.status = update.status;
        if (update.locations !== undefined) existing.locations = update.locations;
        const preview = summarizeToolContent(update.content);
        if (preview) existing.outputPreview = preview;
        this.toolCalls.set(existing.toolCallId, existing);
        this.pushEvent("tool_call_update", {
          toolCallId: existing.toolCallId,
          title: existing.title,
          status: existing.status,
          outputPreview: preview
        });
        break;
      }
      case "plan": {
        this.plan = update.entries ?? update;
        this.pushEvent("plan", { entries: this.plan });
        break;
      }
      case "config_option_update": {
        this.configOptions = update.configOptions ?? update;
        const summary = Array.isArray(this.configOptions)
          ? Object.fromEntries(
              this.configOptions
                .filter((o) => o && o.id)
                .map((o) => [o.id, o.currentValue ?? null])
            )
          : null;
        this.pushEvent("config_option_update", { currentConfig: summary });
        break;
      }
      case "available_commands_update": {
        const count = Array.isArray(update.availableCommands) ? update.availableCommands.length : 0;
        this.pushEvent("available_commands_update", { count });
        break;
      }
      case "session_info_update": {
        if (update.title !== undefined) this.title = update.title;
        this.pushEvent("session_info_update", { title: this.title, turnEvent: this.turnEvent });
        break;
      }
      case "usage_update": {
        this.usage = update;
        this.pushEvent("usage_update", update);
        break;
      }
      default: {
        this.pushEvent(kind || "session_update", update);
        break;
      }
    }
  }

  addInteraction(interaction) {
    this.pendingInteractions.set(interaction.interactionId, interaction);
    this.status = "needs_interaction";
    this.pushEvent(
      interaction.kind === "permission" ? "permission_requested" : "question_requested",
      interaction.publicView
    );
    this.persistState();
  }

  resolveInteraction(interactionId) {
    this.pendingInteractions.delete(interactionId);
    if (this.pendingInteractions.size === 0 && this.activePromptCount > 0) {
      this.status = "running";
    }
    this.notifyWaiters();
    this.persistState();
  }

  clearPendingInteractions(nextStatus = null) {
    this.pendingInteractions.clear();
    if (nextStatus) {
      this.status = nextStatus;
    } else if (this.status === "needs_interaction") {
      this.status = this.activePromptCount > 0 ? "running" : "idle";
    }
    this.notifyWaiters();
    this.persistState();
  }

  snapshot({ sinceSeq = 0, includeThought = false, includeEvents = false, maxEvents = 50 } = {}) {
    const showEvents = includeEvents || sinceSeq > 0;
    const newEvents = showEvents ? this.events.filter((e) => e.seq > sinceSeq).slice(-maxEvents) : [];
    const currentConfig = Array.isArray(this.configOptions)
      ? Object.fromEntries(
          this.configOptions
            .filter((o) => o && o.id)
            .map((o) => [o.id, o.currentValue ?? null])
        )
      : null;
    return {
      sessionId: this.sessionId,
      turnId: this.turnId,
      runId: this.runId,
      status: this.status,
      title: this.title,
      text: this.text,
      ...(includeThought ? { thought: this.thought } : {}),
      ...(currentConfig ? { currentConfig } : {}),
      toolCalls: Array.from(this.toolCalls.values()),
      plan: this.plan,
      pendingInteractions: Array.from(this.pendingInteractions.values()).map((i) => i.publicView),
      lastResult: this.lastResult,
      lastError: this.lastError,
      turnEvent: this.turnEvent,
      usage: this.usage,
      latestSeq: this.nextSeq - 1,
      stateFile: this.stateFile,
      ...(showEvents ? { events: newEvents } : {})
    };
  }
}

export class DshBridgeClient {
  constructor() {
    this.ws = null;
    this.endpoint = null;
    this.info = null;
    this.initResult = null;
    this.connectingPromise = null;
    this.heartbeatTimer = null;
    this.lastPongAt = null;
    this.unaryWaiters = new Map();
    this.acpStream = null;
    this.nextRpcId = 1;
    this.sessions = new Map();
    this.interactionIndex = new Map(); // interactionId -> { sessionId, rpcId, kind, publicView }
  }

  getTracker(sessionId) {
    let tracker = this.sessions.get(sessionId);
    if (!tracker) {
      tracker = new SessionTracker(sessionId);
      this.sessions.set(sessionId, tracker);
    }
    return tracker;
  }

  isConnected() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN && this.acpStream);
  }

  async ensureConnected({ instanceId, forceReconnect = false } = {}) {
    if (forceReconnect) {
      this.disconnect("force reconnect");
    }
    if (this.isConnected() && (!instanceId || this.endpoint?.instance_id === instanceId)) {
      return { endpoint: sanitizeEndpoint(this.endpoint), info: this.info, initialize: this.initResult };
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = this._connectInternal(instanceId).finally(() => {
      this.connectingPromise = null;
    });
    return this.connectingPromise;
  }

  async _connectInternal(preferredInstanceId) {
    if (typeof WebSocket !== "function") {
      throw new Error(
        `Global WebSocket is unavailable in Node ${process.version}. Please use Node 22 or newer.`
      );
    }

    const { dir, endpoints } = discoverEndpoints();
    if (endpoints.length === 0) {
      throw new Error(
        `No active DSH Agent Bridge endpoint found in ${dir}. Make sure DSH Desktop is running and @agents-anywhere/dsh-agent-bridge is enabled.`
      );
    }

    let candidates = endpoints;
    if (preferredInstanceId) {
      candidates = endpoints.filter((e) => e.instance_id === preferredInstanceId);
      if (candidates.length === 0) {
        throw new Error(`DSH instance '${preferredInstanceId}' not found in ${dir}.`);
      }
    }

    const errors = [];
    for (const rec of candidates) {
      try {
        await this._connectToEndpoint(rec);
        return {
          endpoint: sanitizeEndpoint(this.endpoint),
          info: this.info,
          initialize: this.initResult
        };
      } catch (err) {
        this.disconnect("attempt failed");
        errors.push(`${rec.instance_id} (${rec.router_url}): ${err?.message || err}`);
      }
    }

    throw new Error(`Failed to connect to any DSH instance:\n${errors.join("\n")}`);
  }

  async _connectToEndpoint(rec) {
    this.disconnect("reconnecting");

    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // ignore
          }
          reject(new Error(`Connection timeout after ${CONNECT_TIMEOUT_MS}ms`));
        }
      }, CONNECT_TIMEOUT_MS);

      const ws = new WebSocket(rec.router_url);
      this.ws = ws;
      this.endpoint = rec;

      ws.onopen = () => {
        this._sendRaw({
          kind: "hello",
          protocol: "meshcall/1",
          role: "client",
          peer_id: randomId("ag_"),
          authorization: `Bearer ${rec.token}`
        });
      };

      ws.onerror = (ev) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(ev?.message || "WebSocket connection error"));
        }
      };

      ws.onclose = (ev) => {
        const reason = `WebSocket closed (code=${ev.code}${ev.reason ? `, reason=${ev.reason}` : ""})`;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(reason));
        }
        this._handleDisconnect(reason);
      };

      ws.onmessage = (ev) => {
        let frame;
        try {
          frame = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (frame.kind === "hello.ack" && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
          return;
        }
        if (frame.kind === "error" && !settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(frame.message || JSON.stringify(frame)));
          return;
        }
        this._handleFrame(frame);
      };
    });

    // 1. Unary info call to verify router + bridge health
    this.info = await this._unaryCall("aa.dsh.bridge.v1.Acp", "info", {});

    // 2. Open bidirectional ACP stream + grant initial server credit
    this._openAcpStream();

    // 3. ACP initialize with elicitation form capability
    this.initResult = await this.acpRequest("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        elicitation: { form: {} }
      }
    });

    // 4. Start periodic client-initiated MeshCall ping keepalive so long silent tool runs never drop WS
    this._startHeartbeat();
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this.lastPongAt = Date.now();
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this._stopHeartbeat();
        return;
      }
      try {
        this._sendRaw({ kind: "ping", nonce: randomId("hb_") });
      } catch {
        // ignore; onclose will handle disconnect cleanup
      }
    }, HEARTBEAT_INTERVAL_MS);
    if (typeof this.heartbeatTimer.unref === "function") {
      this.heartbeatTimer.unref();
    }
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  disconnect(reason = "closed") {
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        // ignore
      }
    }
    this._handleDisconnect(reason);
  }

  _handleDisconnect(reason) {
    this._stopHeartbeat();
    const err = new Error(`DSH bridge disconnected: ${reason}`);
    for (const waiter of this.unaryWaiters.values()) {
      waiter.reject(err);
    }
    this.unaryWaiters.clear();

    if (this.acpStream) {
      for (const waiter of this.acpStream.waiters.values()) {
        waiter.reject(err);
      }
      this.acpStream.waiters.clear();
      this.acpStream = null;
    }

    this.interactionIndex.clear();
    for (const tracker of this.sessions.values()) {
      tracker.clearPendingInteractions();
      if (tracker.activePromptCount > 0) {
        tracker.finishTurn(null, err);
      }
    }
    this.info = null;
    this.initResult = null;
  }

  _sendRaw(frame) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("DSH WebSocket is not open");
    }
    this.ws.send(JSON.stringify(frame));
  }

  _unaryCall(service, method, payload) {
    const callId = randomId("c_");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.unaryWaiters.delete(callId);
        reject(new Error(`Unary call ${service}/${method} timed out`));
      }, CONNECT_TIMEOUT_MS);

      this.unaryWaiters.set(callId, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });

      this._sendRaw({
        kind: "call.open",
        call_id: callId,
        service,
        method,
        payload,
        instance_id: this.endpoint.instance_id
      });
    });
  }

  _openAcpStream() {
    const callId = randomId("acp_");
    this.acpStream = {
      callId,
      clientCredit: 0,
      clientSeq: 0,
      pendingSends: [],
      serverUnacked: 0,
      waiters: new Map()
    };
    this._sendRaw({
      kind: "call.open",
      call_id: callId,
      service: "aa.dsh.bridge.v1.Acp",
      method: "connect",
      payload: {},
      instance_id: this.endpoint.instance_id
    });
    this._sendRaw({
      kind: "stream.window",
      call_id: callId,
      direction: "server",
      credit: INITIAL_WINDOW_CREDIT
    });
  }

  acpSend(message) {
    const s = this.acpStream;
    if (!s) throw new Error("ACP stream is not open");
    const flush = () => {
      this._sendRaw({
        kind: "stream.item",
        call_id: s.callId,
        direction: "client",
        sequence: s.clientSeq++,
        payload: message
      });
    };
    if (s.clientCredit > 0) {
      s.clientCredit -= 1;
      flush();
    } else {
      s.pendingSends.push(flush);
    }
  }

  acpRequest(method, params) {
    const s = this.acpStream;
    if (!s) return Promise.reject(new Error("ACP stream is not open"));
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      s.waiters.set(id, { resolve, reject });
      try {
        this.acpSend({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        s.waiters.delete(id);
        reject(err);
      }
    });
  }

  acpNotify(method, params) {
    this.acpSend({ jsonrpc: "2.0", method, params });
  }

  _handleFrame(frame) {
    switch (frame.kind) {
      case "ping": {
        try {
          this._sendRaw({ kind: "pong", nonce: frame.nonce });
        } catch {
          // ignore
        }
        break;
      }
      case "pong": {
        this.lastPongAt = Date.now();
        break;
      }
      case "call.result": {
        const w = this.unaryWaiters.get(frame.call_id);
        if (w) {
          this.unaryWaiters.delete(frame.call_id);
          w.resolve(frame.payload);
        }
        break;
      }
      case "call.error": {
        const w = this.unaryWaiters.get(frame.call_id);
        if (w) {
          this.unaryWaiters.delete(frame.call_id);
          w.reject(new Error(frame.error?.message || JSON.stringify(frame.error)));
        } else if (this.acpStream && frame.call_id === this.acpStream.callId) {
          this._handleDisconnect(`ACP stream call.error: ${JSON.stringify(frame.error)}`);
        }
        break;
      }
      case "stream.window": {
        const s = this.acpStream;
        if (!s || frame.call_id !== s.callId) break;
        if (frame.direction === "client" && Number.isInteger(frame.credit) && frame.credit > 0) {
          s.clientCredit += frame.credit;
          while (s.clientCredit > 0 && s.pendingSends.length > 0) {
            s.clientCredit -= 1;
            const fn = s.pendingSends.shift();
            fn();
          }
        }
        break;
      }
      case "stream.item": {
        const s = this.acpStream;
        if (!s || frame.call_id !== s.callId || frame.direction !== "server") break;

        // Continuously return server flow-control credit so long streams never stall
        s.serverUnacked += 1;
        if (s.serverUnacked >= REFILL_THRESHOLD) {
          const credit = s.serverUnacked;
          s.serverUnacked = 0;
          try {
            this._sendRaw({
              kind: "stream.window",
              call_id: s.callId,
              direction: "server",
              credit
            });
          } catch {
            // ignore
          }
        }

        this._handleAcpMessage(frame.payload);
        break;
      }
      case "stream.end": {
        if (this.acpStream && frame.call_id === this.acpStream.callId && frame.direction === "server") {
          this._handleDisconnect("ACP stream ended by server");
        }
        break;
      }
      default:
        break;
    }
  }

  _handleAcpMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    // 1. Response to client request
    if (msg.id !== undefined && msg.method === undefined) {
      const w = this.acpStream?.waiters.get(msg.id);
      if (w) {
        this.acpStream.waiters.delete(msg.id);
        if (msg.error) {
          w.reject(new Error(msg.error?.message || JSON.stringify(msg.error)));
        } else {
          w.resolve(msg.result);
        }
      }
      return;
    }

    // 2. Server -> client reverse request (permission / elicitation)
    if (msg.id !== undefined && msg.method !== undefined) {
      this._handleServerRequest(msg);
      return;
    }

    // 3. Server -> client notification
    if (msg.method === "session/update") {
      const sessionId = msg.params?.sessionId;
      if (sessionId) {
        const tracker = this.getTracker(sessionId);
        tracker.handleUpdate(msg.params?.update, msg.params?._meta);
      }
    }
  }

  _handleServerRequest(msg) {
    if (msg.method === "session/request_permission") {
      const sessionId = msg.params?.sessionId || "unknown";
      const tracker = this.getTracker(sessionId);
      const interactionId = `perm_${msg.id}`;
      const publicView = {
        interactionId,
        kind: "permission",
        sessionId,
        toolCall: msg.params?.toolCall ?? null,
        options: msg.params?.options ?? [],
        createdAt: new Date().toISOString()
      };
      const entry = { interactionId, kind: "permission", sessionId, rpcId: msg.id, publicView };
      this.interactionIndex.set(interactionId, entry);
      tracker.addInteraction(entry);
      return;
    }

    if (msg.method === "elicitation/create") {
      const sessionId = msg.params?.sessionId || "unknown";
      const tracker = this.getTracker(sessionId);
      const interactionId = `ask_${msg.id}`;
      const publicView = {
        interactionId,
        kind: "question",
        sessionId,
        mode: msg.params?.mode ?? "form",
        message: msg.params?.message ?? "",
        requestedSchema: msg.params?.requestedSchema ?? null,
        createdAt: new Date().toISOString()
      };
      const entry = { interactionId, kind: "question", sessionId, rpcId: msg.id, publicView };
      this.interactionIndex.set(interactionId, entry);
      tracker.addInteraction(entry);
      return;
    }

    // Unknown server request: return standard JSON-RPC Method not found
    try {
      this.acpSend({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Unsupported client request method: ${msg.method}` }
      });
    } catch {
      // ignore
    }
  }

  async waitForSession(sessionId, waitMs = 5000) {
    const tracker = this.getTracker(sessionId);
    const clampedWait = Math.max(0, Math.min(Number(waitMs) || 0, 300000));
    if (
      clampedWait === 0 ||
      tracker.pendingInteractions.size > 0 ||
      tracker.activePromptCount === 0
    ) {
      return tracker;
    }

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        tracker.waiters.delete(onChange);
        resolve();
      };
      const onChange = () => {
        if (tracker.pendingInteractions.size > 0 || tracker.activePromptCount === 0) {
          finish();
        }
      };
      const timer = setTimeout(finish, clampedWait);
      tracker.waiters.add(onChange);
    });

    return tracker;
  }

  async sendTask({ sessionId, prompt, waitMs = 15000, includeThought = false, includeEvents = false }) {
    await this.ensureConnected();
    const tracker = this.getTracker(sessionId);

    // Prune any stale pending interactions that no longer exist in interactionIndex
    for (const interactionId of Array.from(tracker.pendingInteractions.keys())) {
      if (!this.interactionIndex.has(interactionId)) {
        tracker.pendingInteractions.delete(interactionId);
      }
    }
    if (tracker.pendingInteractions.size === 0 && tracker.status === "needs_interaction") {
      tracker.status = "idle";
    }

    tracker.startNewTurn();

    const promptPromise = this.acpRequest("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: prompt }]
    });

    promptPromise.then(
      (res) => tracker.finishTurn(res, null),
      (err) => tracker.finishTurn(null, err)
    );

    await this.waitForSession(sessionId, waitMs);
    return tracker.snapshot({ includeThought, includeEvents });
  }

  async cancelSession(sessionId) {
    await this.ensureConnected();
    this.acpNotify("session/cancel", { sessionId });

    for (const [interactionId, entry] of Array.from(this.interactionIndex.entries())) {
      if (entry.sessionId === sessionId) {
        this.interactionIndex.delete(interactionId);
      }
    }

    const tracker = this.sessions.get(sessionId);
    if (tracker) {
      tracker.activePromptCount = 0;
      tracker.clearPendingInteractions("cancelled");
      tracker.pushEvent("turn_cancelled", {});
    }

    return { cancelled: true, sessionId };
  }

  async respondPermission({ interactionId, optionId, cancel = false, waitMs = 15000, includeThought = false }) {
    await this.ensureConnected();
    const entry = this.interactionIndex.get(interactionId);
    if (!entry || entry.kind !== "permission") {
      throw new Error(`No pending permission interaction found for '${interactionId}'.`);
    }

    const outcome = cancel
      ? { outcome: "cancelled" }
      : { outcome: "selected", optionId };

    this.acpSend({
      jsonrpc: "2.0",
      id: entry.rpcId,
      result: { outcome }
    });

    this.interactionIndex.delete(interactionId);
    const tracker = this.getTracker(entry.sessionId);
    tracker.resolveInteraction(interactionId);

    if (waitMs > 0) {
      await this.waitForSession(entry.sessionId, waitMs);
    }
    return tracker.snapshot({ includeThought });
  }

  async respondQuestion({ interactionId, action = "accept", content = {}, waitMs = 15000, includeThought = false }) {
    await this.ensureConnected();
    const entry = this.interactionIndex.get(interactionId);
    if (!entry || entry.kind !== "question") {
      throw new Error(`No pending question interaction found for '${interactionId}'.`);
    }

    const result = action === "accept" ? { action: "accept", content } : { action };
    this.acpSend({
      jsonrpc: "2.0",
      id: entry.rpcId,
      result
    });

    this.interactionIndex.delete(interactionId);
    const tracker = this.getTracker(entry.sessionId);
    tracker.resolveInteraction(interactionId);

    if (waitMs > 0) {
      await this.waitForSession(entry.sessionId, waitMs);
    }
    return tracker.snapshot({ includeThought });
  }
}
