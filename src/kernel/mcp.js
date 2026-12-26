// MCP manager — the ceiling, the cache, and the receipts.
//
// data/mcp.json (mcp-settings.js) is the allowlist: only enabled servers
// and enabled tools are ever exposed to the generation model. This module
// is the only path from the model to a tool, and it re-checks the allowlist
// at call time, so disabling a server or tool takes effect immediately —
// including for a generation already in flight.
//
// Every tool call, denial, and failure leaves a receipt in
// data/mcp-receipts.jsonl (append-only): who called, which server/tool, a
// hash of the arguments (never the raw arguments — they may hold secrets),
// result size, duration, and the verdict with its reason. Denials are
// recorded, not just successes. Server add/remove/enable/disable are
// receipted too, with the surface the human used.
//
// Availability fails soft, authority fails closed: an unreachable server is
// reported in /mcp and generation proceeds without its tools; a tool that
// is not on the allowlist is never called, whatever the model asks for.

import { appendFileSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import { createHash } from 'crypto';
import { dataPath } from './paths.js';
import {
  loadMcpServers, recordDiscoveredTools, MCP_TOOL_RE,
} from './mcp-settings.js';
import { McpClient } from './mcp-client.js';

let receiptsFile = dataPath('mcp-receipts.jsonl');
export function setMcpReceiptsFile(path) { receiptsFile = path; }

// Test seam: tests inject a fake client factory; production spawns real ones.
let clientFactory = (server) => new McpClient(server);
export function setMcpClientFactory(factory) {
  clientFactory = factory || ((server) => new McpClient(server));
}

export const MAX_EXPOSED_TOOLS = 32;
export const MAX_TOOL_DESCRIPTION = 500;
export const MAX_TOOL_RESULT_CHARS = 8000;
export const TOOL_CALL_TIMEOUT_MS = 30000;
export const MAX_TOOL_ARGS_CHARS = 32768;
const DISCOVERY_TIMEOUT_MS = 10000;

// name -> { client, tools: [{name, description, inputSchema}], status, error, defKey }
const cache = new Map();

function defKey(server) {
  return JSON.stringify([server.transport, server.command, server.args, server.url, server.envRefs, server.allowPrivate]);
}

export function argsHash(args) {
  const stable = (v) => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])]));
    }
    return v;
  };
  return createHash('sha256').update(JSON.stringify(stable(args ?? {}))).digest('hex');
}

/** Append one receipt. Receipts never contain raw args or secret values. */
export function recordMcpReceipt(entry) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
  try {
    mkdirSync(dirname(receiptsFile), { recursive: true });
    appendFileSync(receiptsFile, line);
  } catch (err) {
    console.error('[mcp] failed to write receipt:', err.message);
  }
}

export function recordMcpConfigChange(action, server, source) {
  recordMcpReceipt({ type: 'config', action, server, source: source || 'slash', verdict: 'ok' });
  console.log(`[mcp] Server ${action}: ${server} (source: ${source || 'slash'})`);
}

/** Drop a cached connection (config changed, server removed/disabled). */
export function invalidateMcpServer(name) {
  const entry = cache.get(name);
  if (entry?.client) { try { entry.client.close(); } catch {} }
  cache.delete(name);
}

export function closeAllMcpServers() {
  for (const name of [...cache.keys()]) invalidateMcpServer(name);
}

function sanitizeTool(tool) {
  if (!tool || typeof tool.name !== 'string' || !MCP_TOOL_RE.test(tool.name)) return null;
  let inputSchema = tool.inputSchema;
  if (!inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema)
      || JSON.stringify(inputSchema).length > 4000) {
    inputSchema = { type: 'object', properties: {} };
  }
  return {
    name: tool.name,
    // Tool descriptions are untrusted text injected into the model's
    // context; cap them so a server cannot flood the prompt.
    description: String(tool.description || '').slice(0, MAX_TOOL_DESCRIPTION),
    inputSchema,
  };
}

/**
 * Connect (if needed) and discover tools for one enabled server.
 * Never throws: unreachable is a status, not an exception.
 */
async function ensureDiscovered(server) {
  const key = defKey(server);
  const cached = cache.get(server.name);
  if (cached && cached.defKey === key && cached.status === 'ok') return cached;
  if (cached && cached.defKey !== key) invalidateMcpServer(server.name);

  const client = clientFactory(server);
  const entry = { client, tools: [], status: 'error', error: null, defKey: key };
  cache.set(server.name, entry);
  try {
    const timer = new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error(`timed out after ${DISCOVERY_TIMEOUT_MS}ms`)), DISCOVERY_TIMEOUT_MS);
      t.unref?.();
    });
    await Promise.race([client.connect(), timer]);
    const discovered = await Promise.race([client.listTools(), timer]);
    entry.tools = discovered.map(sanitizeTool).filter(Boolean);
    entry.status = 'ok';
    recordDiscoveredTools(server.name, entry.tools.map((t) => t.name));
  } catch (err) {
    entry.status = 'error';
    entry.error = err.message;
    try { client.close(); } catch {}
    entry.client = null;
  }
  return entry;
}

/**
 * Servers with live status and tool lists, for /mcp and Settings → MCP.
 * Disabled servers are not connected to (disabled means not run); their
 * known tool names come from config so toggles still render.
 */
export async function listMcpServersWithStatus() {
  const servers = loadMcpServers();
  const out = [];
  for (const server of servers) {
    let status = 'disabled';
    let error = null;
    let discovered = [];
    if (server.enabled) {
      const entry = await ensureDiscovered(server);
      status = entry.status;
      error = entry.error;
      discovered = entry.tools;
    }
    const fresh = loadMcpServers().find((s) => s.name === server.name) || server;
    const byName = new Map(discovered.map((t) => [t.name, t]));
    for (const name of Object.keys(fresh.tools)) {
      if (!byName.has(name)) byName.set(name, { name, description: '', inputSchema: null });
    }
    const tools = [...byName.values()].map((t) => ({
      name: t.name,
      description: t.description,
      enabled: fresh.tools[t.name] !== false,
    }));
    out.push({
      ...fresh,
      status,
      error,
      tools,
      toolCount: tools.length,
      enabledToolCount: tools.filter((t) => t.enabled).length,
    });
  }
  return out;
}

/** Namespaced tool name the model sees: server__tool, collision-free. */
export function namespacedToolName(server, tool) {
  return `${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
}

/**
 * The tools exposed to the generation model right now: enabled servers,
 * enabled tools, capped. This list is the ceiling in action — anything not
 * here cannot be called, whatever the model outputs.
 * @returns {Promise<Array<{server, tool, namespaced, description, inputSchema}>>}
 */
export async function getEnabledMcpTools() {
  const servers = loadMcpServers().filter((s) => s.enabled);
  const exposed = [];
  for (const server of servers) {
    const entry = await ensureDiscovered(server);
    if (entry.status !== 'ok') continue; // fail soft: generation proceeds without it
    const fresh = loadMcpServers().find((s) => s.name === server.name);
    if (!fresh?.enabled) continue;
    for (const tool of entry.tools) {
      if (fresh.tools[tool.name] === false) continue;
      exposed.push({
        server: server.name,
        tool: tool.name,
        namespaced: namespacedToolName(server.name, tool.name),
        description: tool.description,
        inputSchema: tool.inputSchema,
      });
      if (exposed.length >= MAX_EXPOSED_TOOLS) return exposed;
    }
  }
  return exposed;
}

/** Ollama /api/chat tool definitions for the exposed tools. */
export function ollamaToolDefinitions(exposed) {
  return exposed.map((t) => ({
    type: 'function',
    function: {
      name: t.namespaced,
      description: t.description || `${t.tool} (from MCP server ${t.server})`,
      parameters: t.inputSchema || { type: 'object', properties: {} },
    },
  }));
}

function resultText(result) {
  if (!result || typeof result !== 'object') return '';
  const parts = [];
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (item?.type === 'text' && typeof item.text === 'string') parts.push(item.text);
      else if (item?.type) parts.push(`[${item.type} content omitted]`);
    }
  }
  if (result.structuredContent !== undefined) {
    try { parts.push(JSON.stringify(result.structuredContent)); } catch {}
  }
  return parts.join('\n');
}

export function truncateToolResult(text, max = MAX_TOOL_RESULT_CHARS) {
  const s = String(text ?? '');
  if (s.length <= max) return { text: s, truncated: false };
  return {
    text: s.slice(0, max) + `\n[tool result truncated at ${max} of ${s.length} characters]`,
    truncated: true,
  };
}

/**
 * Runtime-app call by exact server/tool. Same allowlist re-check and
 * receipts as generation calls; caller is the appId. Args are size-capped
 * before anything is sent to the server.
 */
export async function callMcpToolByName(server, tool, args, { caller = 'runtime', onEvent } = {}) {
  const start = Date.now();
  let argsChars = 0;
  try { argsChars = JSON.stringify(args ?? {}).length; } catch { argsChars = Infinity; }
  if (!args || typeof args !== 'object' || Array.isArray(args) || argsChars > MAX_TOOL_ARGS_CHARS) {
    const reason = argsChars > MAX_TOOL_ARGS_CHARS
      ? `tool arguments exceed ${MAX_TOOL_ARGS_CHARS} characters`
      : 'tool arguments must be an object';
    recordMcpReceipt({
      type: 'tool-call', caller, server: String(server || '').slice(0, 80) || null,
      tool: String(tool || '').slice(0, 128), argsHash: argsHash(args),
      resultBytes: 0, durationMs: Date.now() - start, verdict: 'denied', reason,
    });
    return { ok: false, text: `Error: ${reason}.`, server: null, tool: null, denied: true, reason };
  }
  const exposed = await getEnabledMcpTools();
  const target = exposed.find((t) => t.server === server && t.tool === tool);
  if (!target) {
    const reason = `tool "${String(server).slice(0, 40)}/${String(tool).slice(0, 80)}" is not on the enabled MCP allowlist`;
    recordMcpReceipt({
      type: 'tool-call', caller, server: String(server || '').slice(0, 80) || null,
      tool: String(tool || '').slice(0, 128), argsHash: argsHash(args),
      resultBytes: 0, durationMs: Date.now() - start, verdict: 'denied', reason,
    });
    onEvent?.(`MCP tool denied: ${server}/${tool} (not on the enabled allowlist)`);
    return { ok: false, text: `Error: ${reason}.`, server: null, tool: null, denied: true, reason };
  }
  return callMcpTool(target.namespaced, args, { caller, onEvent });
}

/**
 * Call one exposed tool by its namespaced name. The allowlist is re-checked
 * here, at call time, against fresh config — a server or tool disabled
 * after discovery is denied, and the denial is receipted.
 * @returns {Promise<{ ok: boolean, text: string, server: string|null, tool: string|null }>}
 */
export async function callMcpTool(namespaced, args, { caller = 'generation', onEvent } = {}) {
  const start = Date.now();
  const exposed = await getEnabledMcpTools();
  const target = exposed.find((t) => t.namespaced === namespaced);
  if (!target) {
    const reason = `tool "${String(namespaced).slice(0, 80)}" is not on the enabled MCP allowlist`;
    recordMcpReceipt({
      type: 'tool-call', caller, server: null, tool: String(namespaced).slice(0, 128),
      argsHash: argsHash(args), resultBytes: 0, durationMs: Date.now() - start,
      verdict: 'denied', reason,
    });
    onEvent?.(`MCP tool denied: ${namespaced} (not on the enabled allowlist)`);
    return { ok: false, text: `Error: ${reason}. Do not retry this tool.`, server: null, tool: null };
  }

  onEvent?.(`calling ${target.server}/${target.tool}…`);
  const server = loadMcpServers().find((s) => s.name === target.server);
  const entry = await ensureDiscovered(server);
  try {
    if (entry.status !== 'ok' || !entry.client) throw new Error(entry.error || 'server unavailable');
    const result = await entry.client.callTool(target.tool, args ?? {}, { timeoutMs: TOOL_CALL_TIMEOUT_MS });
    const raw = resultText(result);
    const { text } = truncateToolResult(raw);
    const isError = result?.isError === true;
    recordMcpReceipt({
      type: 'tool-call', caller, server: target.server, tool: target.tool,
      argsHash: argsHash(args), resultBytes: Buffer.byteLength(raw),
      durationMs: Date.now() - start,
      verdict: isError ? 'error' : 'ok',
      ...(isError ? { reason: 'tool reported an error' } : {}),
    });
    onEvent?.(`MCP ${target.server}/${target.tool} ${isError ? 'returned an error' : 'done'} (${Date.now() - start}ms)`);
    return { ok: !isError, text: text || '(empty tool result)', server: target.server, tool: target.tool };
  } catch (err) {
    recordMcpReceipt({
      type: 'tool-call', caller, server: target.server, tool: target.tool,
      argsHash: argsHash(args), resultBytes: 0, durationMs: Date.now() - start,
      verdict: 'error', reason: err.message.slice(0, 300),
    });
    onEvent?.(`MCP ${target.server}/${target.tool} failed: ${err.message}`);
    return { ok: false, text: `Error calling ${target.server}/${target.tool}: ${err.message}`, server: target.server, tool: target.tool };
  }
}
