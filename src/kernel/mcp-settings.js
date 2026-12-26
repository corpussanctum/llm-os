// MCP server settings — tool sources the generation model may call.
//
// The allowlist in data/mcp.json is the ceiling: only enabled servers and
// enabled tools are ever exposed to the model. Adding or enabling a server
// is a human-only shell action (/mcp or Settings → MCP); no app-reachable
// endpoint mutates this file, and the model cannot propose a server into
// existence. Both surfaces go through the same deterministic validation
// here, like every other OS setting.
//
// Secrets are never stored: envRefs holds environment variable NAMES only.
// Values are read from the server process environment at spawn time and are
// never returned by any endpoint, shown in the UI, or written to receipts.

import { readFileSync, existsSync } from 'fs';
import net from 'net';
import { dataPath } from './paths.js';
import { writeFileAtomic } from './fsutil.js';
import { isPrivateAddress } from './net.js';

let mcpFile = dataPath('mcp.json');
export function setMcpSettingsFile(path) { mcpFile = path; }

export const MCP_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
export const MCP_TOOL_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,127}$/;
// A stdio command is one executable, never a shell string. Anything that
// would need a shell to interpret is rejected here; arguments travel as an
// array and are spawned with execFile/spawn, shell: false.
const SHELL_META_RE = /[\s;|&<>$`\\"'*?~#(){}[\]!]/;

const clean = (v, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function validateTools(input, problems) {
  const tools = {};
  if (input === undefined) return tools;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    problems.push('tools: must be an object of tool name -> enabled');
    return tools;
  }
  for (const [name, enabled] of Object.entries(input).slice(0, 128)) {
    if (!MCP_TOOL_RE.test(name)) { problems.push(`tools: invalid tool name "${name.slice(0, 40)}"`); continue; }
    tools[name] = enabled !== false;
  }
  return tools;
}

function validateEnvRefs(input, problems) {
  if (input === undefined) return [];
  if (!Array.isArray(input)) { problems.push('envRefs: must be an array of environment variable names'); return []; }
  const refs = [];
  for (const raw of input.slice(0, 32)) {
    const name = clean(raw, 128);
    if (!ENV_NAME_RE.test(name)) { problems.push(`envRefs: "${name.slice(0, 40)}" is not an environment variable name`); continue; }
    if (!refs.includes(name)) refs.push(name);
  }
  return refs;
}

/**
 * Validate a proposed MCP server definition.
 * Accepts { name, command, args?, envRefs?, enabled?, tools? } for stdio or
 * { name, url, allowPrivate?, envRefs?, enabled?, tools? } for HTTP.
 * @returns {{ server: object|null, problems: string[] }}
 */
export function validateMcpServer(input) {
  const problems = [];
  const src = input && typeof input === 'object' ? input : {};

  if (src.env !== undefined) {
    problems.push('env: secret values are never stored — pass envRefs (variable names) instead');
  }

  const name = clean(src.name, 40).toLowerCase();
  if (!MCP_NAME_RE.test(name)) {
    problems.push('name: must be a slug (lowercase letter, then lowercase letters, digits or dashes, max 40)');
  }

  const url = clean(src.url, 1000);
  let transport = clean(src.transport, 10).toLowerCase();
  if (!transport) transport = url ? 'http' : 'stdio';
  if (transport !== 'stdio' && transport !== 'http') {
    problems.push(`transport: "${transport}" is not stdio or http`);
    transport = url ? 'http' : 'stdio';
  }

  const server = {
    name,
    transport,
    enabled: src.enabled !== false,
    envRefs: validateEnvRefs(src.envRefs, problems),
    tools: validateTools(src.tools, problems),
  };

  if (transport === 'stdio') {
    const command = clean(src.command, 500);
    if (!command) problems.push('command: missing (a stdio server needs an executable)');
    else if (SHELL_META_RE.test(command)) {
      problems.push('command: must be a single executable, not a shell string — pass arguments separately in args');
    }
    let args = [];
    if (src.args !== undefined) {
      if (!Array.isArray(src.args)) problems.push('args: must be an array of strings');
      else {
        args = src.args.slice(0, 32).map((a) => String(a).slice(0, 500));
        if (src.args.length > 32) problems.push('args: at most 32 arguments');
      }
    }
    server.command = command;
    server.args = args;
  } else {
    let parsed = null;
    try { parsed = new URL(url); } catch { problems.push('url: not a valid URL'); }
    if (parsed) {
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        problems.push('url: only http(s) MCP servers are allowed');
      }
      if (parsed.username || parsed.password) problems.push('url: credentials in URL are not allowed');
      const host = parsed.hostname.replace(/^\[|\]$/g, '');
      const isPrivate = (net.isIP(host) && isPrivateAddress(host))
        || /^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host);
      // A LAN MCP server is legitimate here, but reaching one is a human
      // decision per server, never a default.
      if (isPrivate && src.allowPrivate !== true) {
        problems.push(`url: ${host} is a private/LAN address — set allowPrivate to confirm this server may be reached`);
      }
      server.url = parsed.toString();
      server.allowPrivate = src.allowPrivate === true;
    }
  }

  return { server: problems.length ? null : server, problems };
}

/** All configured servers (invalid entries on disk are dropped, not trusted). */
export function loadMcpServers() {
  if (!existsSync(mcpFile)) return [];
  try {
    const parsed = JSON.parse(readFileSync(mcpFile, 'utf-8'));
    const list = Array.isArray(parsed?.servers) ? parsed.servers : [];
    const servers = [];
    for (const entry of list) {
      const { server } = validateMcpServer(entry);
      if (server && !servers.some((s) => s.name === server.name)) servers.push(server);
    }
    return servers;
  } catch {
    return [];
  }
}

export function saveMcpServers(servers) {
  writeFileAtomic(mcpFile, JSON.stringify({ servers, savedAt: Date.now() }, null, 2));
  return servers;
}

function rejection(problems) {
  const err = new Error(problems.join('; ') || 'MCP server rejected');
  err.problems = problems;
  return err;
}

/** Validate and add a server. Throws with .problems on rejection; changes nothing. */
export function addMcpServer(input) {
  const { server, problems } = validateMcpServer(input);
  const servers = loadMcpServers();
  if (server && servers.some((s) => s.name === server.name)) {
    problems.push(`name: "${server.name}" already exists — remove it first or pick another name`);
  }
  if (!server || problems.length) throw rejection(problems);
  servers.push(server);
  saveMcpServers(servers);
  return server;
}

export function removeMcpServer(name) {
  const servers = loadMcpServers();
  const next = servers.filter((s) => s.name !== name);
  if (next.length === servers.length) throw rejection([`no MCP server named "${name}"`]);
  saveMcpServers(next);
  return name;
}

/**
 * Update enabled state and/or per-tool toggles. The definition itself
 * (command/url) is immutable here — changing what code runs means remove
 * and re-add, so the approval the human gave stays the approval in force.
 */
export function updateMcpServer(name, patch = {}) {
  const servers = loadMcpServers();
  const server = servers.find((s) => s.name === name);
  if (!server) throw rejection([`no MCP server named "${name}"`]);
  if (patch.enabled !== undefined) server.enabled = patch.enabled === true;
  if (patch.tools !== undefined) {
    const problems = [];
    const tools = validateTools(patch.tools, problems);
    if (problems.length) throw rejection(problems);
    server.tools = { ...server.tools, ...tools };
  }
  saveMcpServers(servers);
  return server;
}

/** Record discovered tool names (default enabled) so toggles persist. */
export function recordDiscoveredTools(name, toolNames) {
  const servers = loadMcpServers();
  const server = servers.find((s) => s.name === name);
  if (!server) return null;
  let changed = false;
  for (const tool of toolNames) {
    if (MCP_TOOL_RE.test(tool) && !(tool in server.tools)) {
      server.tools[tool] = true;
      changed = true;
    }
  }
  if (changed) saveMcpServers(servers);
  return server;
}
