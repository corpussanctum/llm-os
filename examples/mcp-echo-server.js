#!/usr/bin/env node
// Tiny example MCP server (stdio) for trying LLM OS tool use:
//   /mcp add echo node /path/to/llm-os/examples/mcp-echo-server.js
// Tools: get_time (current time), echo (returns its argument).
// Speaks newline-delimited JSON-RPC 2.0; no dependencies.

import { createInterface } from 'readline';

const TOOLS = [
  {
    name: 'get_time',
    description: 'Get the current date and time on the server as an ISO 8601 string.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'echo',
    description: 'Echo back the provided text.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Text to echo' } },
      required: ['text'],
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return; // notification
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  switch (msg.method) {
    case 'initialize':
      reply({
        protocolVersion: msg.params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'llm-os-echo-example', version: '1.0.0' },
      });
      break;
    case 'ping':
      reply({});
      break;
    case 'tools/list':
      reply({ tools: TOOLS });
      break;
    case 'tools/call': {
      const { name, arguments: args = {} } = msg.params || {};
      if (name === 'get_time') {
        reply({ content: [{ type: 'text', text: new Date().toISOString() }] });
      } else if (name === 'echo') {
        reply({ content: [{ type: 'text', text: String(args.text ?? '') }] });
      } else {
        fail(-32602, `Unknown tool: ${name}`);
      }
      break;
    }
    default:
      fail(-32601, `Method not found: ${msg.method}`);
  }
});
