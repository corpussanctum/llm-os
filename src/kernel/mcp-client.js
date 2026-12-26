// Minimal MCP client — hand-rolled on purpose.
//
// LLM OS has zero npm runtime dependencies (CLAUDE.md), and this client is
// a security boundary: it spawns local code and talks to network servers on
// the model's behalf. The protocol subset we need is small — JSON-RPC 2.0
// initialize, notifications/initialized, tools/list, tools/call, ping — so
// it is implemented here where it can be audited line by line.
//
// Deliberately NOT implemented:
//   - sampling (a server asking our model to generate — reverse authority)
//   - resources / prompts primitives (deferred; tools only)
// The client advertises no capabilities, so a well-behaved server will not
// ask for sampling; if one sends a request anyway, it gets method-not-found.

import { spawn } from 'child_process';
import http from 'http';
import https from 'https';
import { safeLookup } from './net.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

export class McpError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'McpError';
    this.code = code;
  }
}

/**
 * Environment for a stdio server: a minimal base plus exactly the variables
 * the human named in envRefs. The full process environment (which may hold
 * API keys for other providers) is never handed to server code.
 */
export function stdioEnv(server, baseEnv = process.env) {
  const env = {};
  for (const key of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'USER']) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key];
  }
  for (const name of server.envRefs || []) {
    if (baseEnv[name] !== undefined) env[name] = baseEnv[name];
  }
  return env;
}

export class McpClient {
  constructor(server, options = {}) {
    this.server = server;
    this.timeoutMs = options.timeoutMs ?? 30000;
    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer }
    this.child = null;
    this.buf = '';
    this.sessionId = null;
    this.serverInfo = null;
    this.connected = false;
    this.stderrTail = '';
  }

  async connect() {
    if (this.connected) return this.serverInfo;
    if (this.server.transport === 'stdio') this.#spawn();
    const result = await this.#request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {}, // no sampling, no roots — tools only
      clientInfo: { name: 'llm-os', version: '0.4.4' },
    });
    if (!result || typeof result !== 'object') {
      throw new McpError(`MCP server "${this.server.name}" returned a malformed initialize result`);
    }
    this.serverInfo = result.serverInfo || null;
    await this.#notify('notifications/initialized', {});
    this.connected = true;
    return this.serverInfo;
  }

  async ping() {
    await this.#request('ping', {});
    return true;
  }

  /** All tools the server offers (follows pagination cursors). */
  async listTools() {
    const tools = [];
    let cursor;
    for (let page = 0; page < 20; page++) {
      const result = await this.#request('tools/list', cursor ? { cursor } : {});
      if (!result || !Array.isArray(result.tools)) {
        throw new McpError(`MCP server "${this.server.name}" returned a malformed tools/list result`);
      }
      tools.push(...result.tools);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  async callTool(name, args = {}, options = {}) {
    return this.#request('tools/call', { name, arguments: args ?? {} }, options.timeoutMs);
  }

  close() {
    this.connected = false;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new McpError(`MCP server "${this.server.name}" connection closed`));
    }
    this.pending.clear();
    if (this.child) {
      try { this.child.stdin.end(); } catch {}
      const child = this.child;
      this.child = null;
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 500).unref?.();
      try { child.kill('SIGTERM'); } catch {}
    }
  }

  // --- transport plumbing -------------------------------------------------

  #spawn() {
    // execFile-style spawn with an argument array, never a shell string:
    // the command the human approved is exactly the code that runs.
    const child = spawn(this.server.command, this.server.args || [], {
      shell: false,
      env: stdioEnv(this.server),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk) => this.#onStdout(chunk));
    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    child.on('error', (err) => {
      this.#failAll(new McpError(`MCP server "${this.server.name}" failed to start: ${err.message}`));
    });
    child.on('exit', (code) => {
      if (this.child === child) this.child = null;
      this.connected = false;
      this.#failAll(new McpError(
        `MCP server "${this.server.name}" exited (code ${code})${this.stderrTail ? `: ${this.stderrTail.trim().slice(-300)}` : ''}`));
    });
  }

  #onStdout(chunk) {
    this.buf += chunk;
    if (this.buf.length > MAX_MESSAGE_BYTES) {
      this.#failAll(new McpError(`MCP server "${this.server.name}" sent an oversized message`));
      this.close();
      return;
    }
    let nl;
    while ((nl = this.buf.indexOf('\n')) !== -1) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; } // server chatter on stdout is ignored, never trusted
      this.#onMessage(msg);
    }
  }

  #onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(new McpError(
          `MCP server "${this.server.name}" error: ${msg.error.message || JSON.stringify(msg.error).slice(0, 300)}`,
          msg.error.code));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    if (msg.method && msg.id !== undefined) {
      // A server-initiated request (sampling, roots, elicitation): refused.
      // Authority flows one way — we call tools, servers do not call us.
      this.#send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'Method not supported by LLM OS MCP client' },
      }).catch(() => {});
    }
    // Notifications need no reply.
  }

  #failAll(err) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
  }

  async #request(method, params, timeoutMs) {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpError(`MCP server "${this.server.name}" timed out on ${method}`));
      }, timeoutMs ?? this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
    });
    try {
      await this.#send(payload);
    } catch (err) {
      const pending = this.pending.get(id);
      if (pending) { clearTimeout(pending.timer); this.pending.delete(id); }
      throw err;
    }
    return result;
  }

  async #notify(method, params) {
    await this.#send({ jsonrpc: '2.0', method, params });
  }

  async #send(payload) {
    if (this.server.transport === 'stdio') {
      if (!this.child || !this.child.stdin.writable) {
        throw new McpError(`MCP server "${this.server.name}" is not running`);
      }
      this.child.stdin.write(JSON.stringify(payload) + '\n');
      return;
    }
    await this.#sendHttp(payload);
  }

  // Streamable HTTP: POST JSON-RPC, answer is JSON or an SSE stream.
  #sendHttp(payload) {
    return new Promise((resolve, reject) => {
      const url = new URL(this.server.url);
      const mod = url.protocol === 'https:' ? https : http;
      const body = JSON.stringify(payload);
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Content-Length': Buffer.byteLength(body),
        'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
      };
      if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
      const req = mod.request(url, {
        method: 'POST',
        headers,
        // Unless the human explicitly allowed a private/LAN server, DNS
        // answers are checked at connect time like the app net proxy, so a
        // public name cannot steer us into the LAN.
        ...(this.server.allowPrivate ? {} : { lookup: safeLookup }),
        timeout: this.timeoutMs,
      }, (res) => {
        if (res.headers['mcp-session-id']) this.sessionId = res.headers['mcp-session-id'];
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_MESSAGE_BYTES) req.destroy(new McpError('MCP response too large'));
          else chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          if (res.statusCode === 202 || !text.trim()) { resolve(); return; }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new McpError(`MCP server "${this.server.name}" HTTP ${res.statusCode}: ${text.slice(0, 300)}`));
            return;
          }
          const ctype = res.headers['content-type'] || '';
          const messages = [];
          if (ctype.includes('text/event-stream')) {
            for (const line of text.split('\n')) {
              const trimmed = line.trim();
              if (trimmed.startsWith('data:')) {
                try { messages.push(JSON.parse(trimmed.slice(5).trim())); } catch {}
              }
            }
          } else {
            try { messages.push(JSON.parse(text)); } catch {
              reject(new McpError(`MCP server "${this.server.name}" returned malformed JSON`));
              return;
            }
          }
          for (const msg of messages) this.#onMessage(msg);
          resolve();
        });
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new McpError(`MCP server "${this.server.name}" timed out`)));
      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }
}
