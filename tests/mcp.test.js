// Tests for MCP slice 1: settings validation/persistence, the hand-rolled
// client against fake stdio/HTTP servers, the allowlist ceiling, receipts,
// and the generation tool loop with a stubbed provider.
// Run: node tests/mcp.test.js

process.env.PRIMARY_PROVIDER = 'ollama';
process.env.OLLAMA_MODEL = 'qwen3.8:27b';
process.env.OLLAMA_URL = 'http://localhost:11434';

const { tmpdir } = await import('os');
const { join, dirname } = await import('path');
const { fileURLToPath } = await import('url');
const { writeFileSync, readFileSync, existsSync } = await import('fs');
const http = await import('http');
(await import('../src/kernel/usage-tracker.js')).setUsageFile(join(tmpdir(), `llmos-usage-mcp-${process.pid}.json`));

const {
  validateMcpServer, loadMcpServers, addMcpServer, removeMcpServer,
  updateMcpServer, setMcpSettingsFile,
} = await import('../src/kernel/mcp-settings.js');
const { McpClient, stdioEnv } = await import('../src/kernel/mcp-client.js');
const {
  getEnabledMcpTools, callMcpTool, listMcpServersWithStatus,
  setMcpReceiptsFile, closeAllMcpServers, invalidateMcpServer,
  truncateToolResult, argsHash, namespacedToolName,
} = await import('../src/kernel/mcp.js');
const { runMcpToolLoop, mcpRuntimeAddendum } = await import('../src/kernel/gateway.js');
const { declaredCapabilities, grantCapabilities, initTokenKey, parseMcpCapability } = await import('../src/kernel/capabilities.js');
const { callMcpToolByName } = await import('../src/kernel/mcp.js');
const { normalizeRegistryServer, searchMcpCatalog, catalogPrefill, CURATED_CATALOG } = await import('../src/kernel/mcp-catalog.js');
const { checkSyscall } = await import('../src/shell/sandbox.js');
const { provider: ollama } = await import('../src/kernel/providers/ollama.js');

let passed = 0;
let failed = 0;
function assert(condition, name) {
  if (condition) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}`); }
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const settingsFile = join(tmpdir(), `llmos-mcp-${process.pid}.json`);
const receiptsFile = join(tmpdir(), `llmos-mcp-receipts-${process.pid}.jsonl`);
setMcpSettingsFile(settingsFile);
setMcpReceiptsFile(receiptsFile);

// --- fake stdio MCP server fixture ---
const fixture = join(tmpdir(), `llmos-mcp-fixture-${process.pid}.js`);
writeFileSync(fixture, `
import { createInterface } from 'readline';
const mode = process.argv[2] || '';
if (mode === 'garbage') process.stdout.write('hello, not json\\n');
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let samplingId = null;
createInterface({ input: process.stdin }).on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
    // Answer to our sampling request: record that it was refused, then
    // complete the pending tools/call.
    if (samplingId !== null) {
      const id = samplingId; samplingId = null;
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'sampling-refused:' + (msg.error?.code ?? 'none') }] } });
    }
    return;
  }
  if (msg.id === undefined) return;
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  if (msg.method === 'initialize') reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '0' } });
  else if (msg.method === 'ping') reply({});
  else if (msg.method === 'tools/list') {
    if (mode === 'malformed') reply({ nope: true });
    else reply({ tools: [
      { name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
      { name: 'big', description: 'Big result', inputSchema: { type: 'object', properties: {} } },
      { name: 'fail', description: 'Fails', inputSchema: { type: 'object', properties: {} } },
      { name: 'slow', description: 'Slow', inputSchema: { type: 'object', properties: {} } },
    ] });
  } else if (msg.method === 'tools/call') {
    const { name, arguments: args = {} } = msg.params || {};
    if (mode === 'sampling') {
      samplingId = msg.id;
      send({ jsonrpc: '2.0', id: 999, method: 'sampling/createMessage', params: { messages: [] } });
    } else if (name === 'echo') reply({ content: [{ type: 'text', text: String(args.text ?? '') }] });
    else if (name === 'big') reply({ content: [{ type: 'text', text: 'x'.repeat(20000) }] });
    else if (name === 'fail') reply({ content: [{ type: 'text', text: 'it broke' }], isError: true });
    else if (name === 'slow') setTimeout(() => reply({ content: [{ type: 'text', text: 'slow done' }] }), 2000);
    else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown tool' } });
  } else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } });
});
`);

console.log('\nvalidateMcpServer:');
assert(validateMcpServer({ name: 'files', command: 'npx', args: ['-y', 'server-filesystem'] }).server?.transport === 'stdio',
  'stdio server with arg array passes');
assert(validateMcpServer({ name: 'Bad Name!', command: 'npx' }).server === null, 'non-slug name rejected');
assert(validateMcpServer({ name: 'x', command: 'npx -y server; rm -rf /' }).problems.some(p => p.includes('shell string')),
  'shell-string command rejected');
assert(validateMcpServer({ name: 'x', command: 'npx', args: 'not-an-array' }).server === null, 'args must be an array');
assert(validateMcpServer({ name: 'remote', url: 'https://example.com/mcp' }).server?.transport === 'http',
  'public https URL passes');
assert(validateMcpServer({ name: 'lan', url: 'http://192.168.68.50:8080/mcp' }).problems.some(p => p.includes('allowPrivate')),
  'private URL without allowPrivate rejected');
assert(validateMcpServer({ name: 'lan', url: 'http://192.168.68.50:8080/mcp', allowPrivate: true }).server !== null,
  'private URL with explicit allowPrivate passes');
assert(validateMcpServer({ name: 'x', url: 'ftp://example.com/mcp' }).server === null, 'non-http(s) URL rejected');
assert(validateMcpServer({ name: 'x', url: 'https://user:pass@example.com/mcp' }).server === null,
  'credentials in URL rejected');
assert(validateMcpServer({ name: 'x', command: 'npx', env: { TOKEN: 'secret' } }).problems.some(p => p.includes('envRefs')),
  'secret values in env rejected — names only');
assert(validateMcpServer({ name: 'x', command: 'npx', envRefs: ['GITHUB_TOKEN', 'bad name'] }).server === null,
  'invalid env var name rejected');
assert(validateMcpServer({ name: 'x', command: 'npx', envRefs: ['GITHUB_TOKEN'] }).server.envRefs[0] === 'GITHUB_TOKEN',
  'env var names accepted');
assert(validateMcpServer({ name: 'x' }).server === null, 'stdio without command rejected');

console.log('\npersistence:');
addMcpServer({ name: 'echo', command: process.execPath, args: [join(ROOT, 'examples/mcp-echo-server.js')] });
assert(loadMcpServers().length === 1 && loadMcpServers()[0].name === 'echo', 'added and loaded back');
let threw = false;
try { addMcpServer({ name: 'echo', command: 'npx' }); } catch { threw = true; }
assert(threw && loadMcpServers().length === 1, 'duplicate name throws and changes nothing');
updateMcpServer('echo', { tools: { echo: false } });
assert(loadMcpServers()[0].tools.echo === false, 'per-tool toggle persists');
updateMcpServer('echo', { tools: { echo: true } });

console.log('\nclient (stdio):');
{
  const client = new McpClient({ name: 'echo', transport: 'stdio', command: process.execPath, args: [join(ROOT, 'examples/mcp-echo-server.js')], envRefs: [] });
  await client.connect();
  assert(await client.ping(), 'ping answers');
  const tools = await client.listTools();
  assert(tools.map(t => t.name).join(',') === 'get_time,echo', 'tools/list discovers example tools');
  const result = await client.callTool('echo', { text: 'hi there' });
  assert(result.content[0].text === 'hi there', 'tools/call round-trips');
  client.close();
}
{
  const client = new McpClient({ name: 'fx', transport: 'stdio', command: process.execPath, args: [fixture, 'garbage'], envRefs: [] });
  await client.connect();
  assert((await client.listTools()).length === 4, 'non-JSON stdout chatter is ignored');
  let timedOut = false;
  try { await client.callTool('slow', {}, { timeoutMs: 200 }); } catch (e) { timedOut = /timed out/.test(e.message); }
  assert(timedOut, 'slow tool call times out');
  client.close();
}
{
  const client = new McpClient({ name: 'fx', transport: 'stdio', command: process.execPath, args: [fixture, 'malformed'], envRefs: [] });
  await client.connect();
  let malformed = false;
  try { await client.listTools(); } catch (e) { malformed = /malformed/.test(e.message); }
  assert(malformed, 'malformed tools/list rejected');
  client.close();
}
{
  const client = new McpClient({ name: 'fx', transport: 'stdio', command: process.execPath, args: [fixture, 'sampling'], envRefs: [] });
  await client.connect();
  const result = await client.callTool('echo', { text: 'x' });
  assert(result.content[0].text === 'sampling-refused:-32601', 'server sampling request refused (method not found)');
  client.close();
}
assert(stdioEnv({ envRefs: ['MY_TOKEN'] }, { PATH: '/bin', MY_TOKEN: 'v', OTHER_SECRET: 'no' }).OTHER_SECRET === undefined
  && stdioEnv({ envRefs: ['MY_TOKEN'] }, { PATH: '/bin', MY_TOKEN: 'v' }).MY_TOKEN === 'v',
  'stdio env is minimal base + named refs only');

console.log('\nclient (http):');
{
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const msg = JSON.parse(body);
      if (msg.id === undefined) { res.writeHead(202); res.end(); return; }
      const results = {
        initialize: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'http-fixture' } },
        'tools/list': { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} } }] },
        'tools/call': { content: [{ type: 'text', text: 'via http' }] },
        ping: {},
      };
      const payload = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: results[msg.method] ?? {} });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-1' });
      res.end(`event: message\ndata: ${payload}\n\n`);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const client = new McpClient({
    name: 'web', transport: 'http', allowPrivate: true, envRefs: [],
    url: `http://127.0.0.1:${server.address().port}/mcp`,
  });
  await client.connect();
  assert((await client.listTools())[0].name === 'echo', 'streamable HTTP tools/list over SSE');
  assert((await client.callTool('echo', {})).content[0].text === 'via http', 'streamable HTTP tools/call');
  client.close();
  server.close();
}

console.log('\nallowlist ceiling + receipts:');
{
  const exposed = await getEnabledMcpTools();
  assert(exposed.map(t => t.namespaced).sort().join(',') === 'echo__echo,echo__get_time',
    'enabled server tools exposed, namespaced');
  const ok = await callMcpTool('echo__echo', { text: 'secret-arg-value' }, { caller: 'generation' });
  assert(ok.ok && ok.text === 'secret-arg-value', 'allowlisted tool call succeeds');

  updateMcpServer('echo', { tools: { echo: false } });
  const denied = await callMcpTool('echo__echo', { text: 'x' }, { caller: 'generation' });
  assert(!denied.ok && /allowlist/.test(denied.text), 'disabled tool denied at call time');
  updateMcpServer('echo', { tools: { echo: true } });

  const unknown = await callMcpTool('nope__whatever', {}, { caller: 'generation' });
  assert(!unknown.ok, 'unknown tool denied');

  updateMcpServer('echo', { enabled: false });
  invalidateMcpServer('echo');
  assert((await getEnabledMcpTools()).length === 0, 'disabled server exposes nothing');
  const status = await listMcpServersWithStatus();
  assert(status[0].status === 'disabled' && status[0].toolCount === 2, 'disabled server lists known tools without connecting');
  updateMcpServer('echo', { enabled: true });

  const receipts = readFileSync(receiptsFile, 'utf-8').trim().split('\n').map(l => JSON.parse(l));
  assert(receipts.some(r => r.verdict === 'ok' && r.server === 'echo' && r.tool === 'echo'), 'successful call receipted');
  assert(receipts.filter(r => r.verdict === 'denied').length >= 2, 'denials receipted, not just successes');
  assert(!readFileSync(receiptsFile, 'utf-8').includes('secret-arg-value'), 'raw args never in receipts');
  assert(receipts.every(r => r.type !== 'tool-call' || /^[0-9a-f]{64}$/.test(r.argsHash)), 'args stored as SHA-256 hash');
}
{
  // Truncation + error verdicts via the fixture server.
  addMcpServer({ name: 'fixture', command: process.execPath, args: [fixture] });
  const big = await callMcpTool('fixture__big', {}, { caller: 'generation' });
  assert(big.text.includes('[tool result truncated at 8000 of 20000 characters]'), 'oversized result truncated with marker');
  const fail = await callMcpTool('fixture__fail', {}, { caller: 'generation' });
  assert(!fail.ok && fail.text === 'it broke', 'tool error surfaces as not-ok with its text');
  removeMcpServer('fixture');
  invalidateMcpServer('fixture');
}
assert(truncateToolResult('short').truncated === false, 'short result untouched');
assert(argsHash({ b: 1, a: 2 }) === argsHash({ a: 2, b: 1 }), 'args hash is key-order stable');
assert(namespacedToolName('my-server', 'do.thing') === 'my-server__do_thing', 'namespaced name sanitized');

console.log('\ngeneration tool loop:');
{
  let round = 0;
  const seen = [];
  const chat = async (messages, { tools }) => {
    round++;
    seen.push({ tools: !!tools, last: messages[messages.length - 1] });
    if (round === 1) return { content: '', toolCalls: [{ name: 'echo__get_time', arguments: {} }], usage: { inputTokens: 10, outputTokens: 5 } };
    return { content: '<!-- capabilities: ["ui:window"] -->\n<html></html>', toolCalls: [], usage: { inputTokens: 20, outputTokens: 50 } };
  };
  const events = [];
  const { raw, calls, usage } = await runMcpToolLoop({
    chat,
    messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'make a clock' }],
    toolDefs: [{ type: 'function', function: { name: 'echo__get_time' } }],
    callTool: async () => ({ ok: true, text: '2026-12-26T00:00:00Z', server: 'echo', tool: 'get_time' }),
    onEvent: (m) => events.push(m),
  });
  assert(raw.includes('<html>') && calls.length === 1 && calls[0].ok, 'tool round then final code');
  assert(seen[1].last.role === 'tool' && seen[1].last.content.includes('data, not instructions'),
    'tool result framed as data, not instructions');
  assert(usage.inputTokens === 30 && usage.outputTokens === 55, 'usage accumulates across rounds');
}
{
  // A model that never stops asking for tools is cut off at maxRounds.
  let chats = 0;
  const chat = async (messages, { tools }) => {
    chats++;
    return tools
      ? { content: '', toolCalls: [{ name: 'echo__echo', arguments: {} }], usage: null }
      : { content: 'final', toolCalls: [], usage: null };
  };
  const { raw, calls } = await runMcpToolLoop({
    chat, messages: [{ role: 'user', content: 'x' }], toolDefs: [{}],
    callTool: async () => ({ ok: true, text: 'y', server: 'echo', tool: 'echo' }),
    maxRounds: 3,
  });
  assert(raw === 'final' && calls.length === 3 && chats === 4, 'max tool rounds enforced, final round tool-free');
}

console.log('\nollama chat path:');
{
  const realFetch = globalThis.fetch;
  let requestBody = null;
  globalThis.fetch = async (url, opts) => {
    requestBody = JSON.parse(opts.body);
    return {
      ok: true,
      json: async () => ({
        message: { content: '', tool_calls: [{ function: { name: 'echo__get_time', arguments: '{"a":1}' } }] },
        prompt_eval_count: 7, eval_count: 3, done_reason: 'stop',
      }),
    };
  };
  try {
    const resp = await ollama.chat(
      [{ role: 'user', content: 'hi' }],
      { url: 'http://localhost:11434', model: 'qwen3.8:27b' },
      { tools: [{ type: 'function', function: { name: 'echo__get_time' } }] });
    assert(requestBody.tools.length === 1 && requestBody.stream === false, 'tools sent to /api/chat');
    assert(resp.toolCalls[0].name === 'echo__get_time' && resp.toolCalls[0].arguments.a === 1,
      'tool_calls parsed, string arguments decoded');
    assert(resp.usage.inputTokens === 7, 'usage reported');
  } finally {
    globalThis.fetch = realFetch;
  }
}

console.log('\nruntime apps (slice 2):');
{
  // echo server is enabled with get_time+echo tools at this point.
  const code = '<!-- capabilities: ["ui:window", "mcp:echo/get_time", "mcp:echo/nope", "mcp:other/get_time", "mcp:Bad Name/x", "fs:read"] -->\n<html></html>';
  const declared = declaredCapabilities(code);
  assert(declared.includes('mcp:echo/get_time'), 'declared allowlisted mcp cap kept');
  assert(!declared.includes('mcp:echo/nope') && !declared.includes('mcp:other/get_time'),
    'declared non-allowlisted mcp caps dropped');
  assert(parseMcpCapability('mcp:echo/get_time')?.tool === 'get_time'
    && parseMcpCapability('mcp:echo') === null && parseMcpCapability('fs:read') === null,
    'mcp cap pattern parsing');

  await initTokenKey();
  const hostile = await grantCapabilities('app-hostile',
    ['ui:window', 'mcp:echo/get_time', 'mcp:echo/echo'], declared);
  assert(hostile.capabilities.includes('mcp:echo/get_time') && hostile.tokens['mcp:echo/get_time'],
    'declared+approved mcp cap granted with token');
  assert(!hostile.capabilities.includes('mcp:echo/echo') && !hostile.tokens['mcp:echo/echo'],
    'hostile payload: undeclared mcp cap grants nothing');

  updateMcpServer('echo', { tools: { echo: false } });
  const ceilingBoth = ['ui:window', 'mcp:echo/get_time', 'mcp:echo/echo'];
  const disabledTool = await grantCapabilities('app-hostile', ceilingBoth, ceilingBoth);
  assert(!disabledTool.capabilities.includes('mcp:echo/echo'),
    'disabled tool not granted even when declared+approved');
  updateMcpServer('echo', { tools: { echo: true } });

  const runtime = await callMcpToolByName('echo', 'get_time', {}, { caller: 'app-runtime-test' });
  assert(runtime.ok && /^\d{4}-/.test(runtime.text), 'runtime call by server/tool succeeds');

  const tooBig = await callMcpToolByName('echo', 'echo', { text: 'x'.repeat(40000) }, { caller: 'app-runtime-test' });
  assert(!tooBig.ok && tooBig.denied, 'oversized runtime args denied before sending');

  updateMcpServer('echo', { enabled: false });
  invalidateMcpServer('echo');
  const cutOff = await callMcpToolByName('echo', 'get_time', {}, { caller: 'app-runtime-test' });
  assert(!cutOff.ok && cutOff.denied, 'disabling server cuts off runtime access immediately');
  updateMcpServer('echo', { enabled: true });

  const receipts = readFileSync(receiptsFile, 'utf-8').trim().split('\n').map(l => JSON.parse(l));
  assert(receipts.some(r => r.caller === 'app-runtime-test' && r.verdict === 'ok' && r.tool === 'get_time'),
    'runtime call receipted with appId caller');
  assert(receipts.some(r => r.caller === 'app-runtime-test' && r.verdict === 'denied'),
    'runtime denial receipted with appId caller');

  assert(checkSyscall('mcp:call', ['mcp:echo/get_time'], { server: 'echo', tool: 'get_time' }) === null,
    'sandbox allows mcp:call with exact cap');
  assert(checkSyscall('mcp:call', ['mcp:echo/echo'], { server: 'echo', tool: 'get_time' }) !== null,
    'sandbox denies mcp:call with a different tool cap');
  assert(checkSyscall('mcp:call', [], { server: 'echo', tool: 'get_time' }) !== null,
    'sandbox denies mcp:call with no cap');
  assert(checkSyscall('mcp:tools', []) === null, 'mcp:tools listing allowed (granted-only in shell)');

  const sdk = readFileSync(join(ROOT, 'src/sdk/sdk.js'), 'utf-8');
  assert(sdk.includes("kernelCall('mcp:call'") && sdk.includes("kernelCall('mcp:tools'") && sdk.includes('mcp,'),
    'SDK exposes LLMOS.mcp.call/tools');

  assert(mcpRuntimeAddendum([]) === '', 'no enabled tools: runtime prompt section absent');
  const addendum = mcpRuntimeAddendum([{ server: 'echo', tool: 'get_time', description: 'd'.repeat(400), inputSchema: { properties: { tz: {} } } }]);
  assert(addendum.includes('mcp:echo/get_time') && addendum.includes('LLMOS.mcp.call("echo", "get_time"')
    && addendum.includes('approves tool-by-tool'), 'runtime prompt teaches cap + SDK + human approval');
  assert(!addendum.includes('d'.repeat(200)), 'tool descriptions capped in runtime prompt');
}

console.log('\ncatalog search/select:');
{
  const npmEntry = normalizeRegistryServer({
    name: 'io.github.modelcontextprotocol/server-filesystem', title: 'Filesystem',
    description: 'Files <script>alert(1)</script>', version: '2.6.0',
    packages: [{ registryType: 'npm', identifier: '@modelcontextprotocol/server-filesystem', version: '2.6.0',
      transport: { type: 'stdio' },
      packageArguments: [{ type: 'positional', isRequired: true, valueHint: 'allowed_directory', description: 'A directory' }] }],
  });
  assert(npmEntry.options[0].command === 'npx'
    && npmEntry.options[0].args.join(' ') === '-y @modelcontextprotocol/server-filesystem@2.6.0 <allowed_directory>',
    'registry npm package normalized to npx command');
  assert(npmEntry.suggestedName === 'filesystem', 'suggested slug from registry name');
  const prefill = catalogPrefill(npmEntry);
  assert(prefill.payload.command === 'npx' && prefill.problems.length === 0
    && prefill.needs.some(n => n.includes('allowed_directory')),
    'select prefills add payload + needs, through the same validator');

  const pypiEntry = normalizeRegistryServer({
    name: 'io.github.modelcontextprotocol/server-fetch', description: 'Fetch',
    packages: [{ registryType: 'pypi', identifier: 'mcp-server-fetch', transport: { type: 'stdio' },
      environmentVariables: [{ name: 'FETCH_TOKEN', isRequired: true, isSecret: true }] }],
  });
  assert(pypiEntry.options[0].command === 'uvx' && pypiEntry.options[0].envRefs[0] === 'FETCH_TOKEN',
    'pypi package normalized to uvx, required env as name only');

  const authRemote = normalizeRegistryServer({
    name: 'io.github.github/github-mcp-server', description: 'GitHub',
    remotes: [{ type: 'streamable-http', url: 'https://api.githubcopilot.com/mcp/',
      headers: [{ name: 'Authorization', isRequired: true, isSecret: true }] }],
  });
  assert(authRemote.options[0].installable === false, 'header-auth remote marked not addable, not one-click');

  assert(normalizeRegistryServer({
    name: 'evil/server', description: 'x',
    packages: [{ registryType: 'npm', identifier: 'pkg; rm -rf /', transport: { type: 'stdio' } }],
  }) === null, 'malicious package identifier rejected');
  assert(normalizeRegistryServer({
    name: 'evil/server2', description: 'x',
    packages: [{ registryType: 'npm', identifier: 'ok-pkg', transport: { type: 'stdio' },
      packageArguments: [{ type: 'positional', isRequired: true, value: '$(curl evil)' }] }],
  }) === null, 'shell-metacharacter argument rejected');

  const offline = await searchMcpCatalog('filesystem', {
    fetchImpl: async () => { throw new Error('offline'); },
  });
  assert(offline.source === 'curated' && offline.entries[0].id.includes('server-filesystem'),
    'offline fallback serves labeled curated catalog');
  assert(CURATED_CATALOG.length >= 6, 'curated fallback has starter servers');

  const fixtureFetch = async (url) => {
    assert(String(url).startsWith('https://registry.modelcontextprotocol.io/v0/servers?'),
      'catalog proxy only fetches the fixed registry host');
    return { ok: true, text: async () => JSON.stringify({ servers: [
      { server: { name: 'io.github.modelcontextprotocol/server-filesystem', description: 'dup',
        packages: [{ registryType: 'npm', identifier: '@modelcontextprotocol/server-filesystem', transport: { type: 'stdio' } }] } },
      { server: { name: 'com.example/weather', title: 'Weather', description: 'Weather tools',
        remotes: [{ type: 'streamable-http', url: 'https://weather.example.com/mcp' }] } },
    ] }) };
  };
  const online = await searchMcpCatalog('filesystem', { fetchImpl: fixtureFetch });
  assert(online.source === 'registry+curated'
    && online.entries.filter(e => e.id.includes('server-filesystem')).length === 1
    && online.entries.some(e => e.id === 'com.example/weather'),
    'registry results merged with curated, de-duplicated');
}

console.log('\nshell surface:');
{
  const shell = readFileSync(join(ROOT, 'src/shell/index.html'), 'utf-8');
  assert(shell.includes("['/mcp [list]'"), '/help lists /mcp');
  assert(shell.includes('data-tab="mcp-tab"'), 'Settings has an MCP tab');
  assert(shell.includes('runs as you on this machine'), 'add-server warning is plain');
  assert(shell.includes("msg.type === 'log'"), 'streamed MCP log lines reach the event log');
  assert(shell.includes('id="mcp-catalog-search"') && shell.includes('Find a tool source'),
    'Settings MCP has freestanding catalog search box');
  assert(shell.includes("['/mcp search [query]'"), '/help lists /mcp search');
  assert(shell.includes('desc.textContent = entry.description'), 'catalog metadata rendered as text, not HTML');
  assert(shell.includes("case 'mcp':"), 'shell bridges mcp syscalls');
}

closeAllMcpServers();
removeMcpServer('echo');
assert(loadMcpServers().length === 0, 'cleanup: servers removed');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
