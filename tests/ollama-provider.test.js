// Ollama provider: thinking models spend the num_predict budget on
// reasoning tokens too. A generation-scale truncation retries once with
// thinking off; small explicit budgets retry once with thinking off at the same budget.
import { provider as ollama, truncationMessage, TRUNCATION_RETRY_MIN_TOKENS } from '../src/kernel/providers/ollama.js';

let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ok -', msg); }
  else { failed++; console.log('  FAIL -', msg); }
}
const cfg = { url: 'http://localhost:11434', model: 'flint:latest' };
const realFetch = globalThis.fetch;

function mockGenerate(responses, bodies) {
  let i = 0;
  globalThis.fetch = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    const r = responses[Math.min(i++, responses.length - 1)];
    return { ok: true, json: async () => r };
  };
}

console.log('\nollama truncation retry:');
{
  const bodies = []; let resets = 0; const events = [];
  mockGenerate([
    { response: '<html>half', thinking: 'x'.repeat(5000), done_reason: 'length', eval_count: 16384 },
    { response: '<html>complete</html>', done_reason: 'stop', eval_count: 900 },
  ], bodies);
  try {
    const out = await ollama.generate([{ role: 'user', content: 'make an app' }], cfg,
      { onReset: () => resets++, onEvent: (m) => events.push(m) });
    assert(out === '<html>complete</html>', 'truncated generation retries and succeeds');
    assert(bodies.length === 2 && !('think' in bodies[0]) && bodies[1].think === false,
      'retry sends think:false, first attempt unchanged');
    assert(bodies[1].options.num_predict === 32768 && bodies[1].options.num_ctx === 40960,
      'retry doubles output budget and grows context to fit');
    assert(resets === 1 && events.length === 1 && /thinking off/.test(events[0]),
      'stream reset + event log line on retry');
  } finally { globalThis.fetch = realFetch; }
}
{
  // Small explicit budget (theme/desktop JSON): retry thinking-off, same budget.
  const bodies = [];
  mockGenerate([
    { response: '', thinking: 'x'.repeat(6000), done_reason: 'length' },
    { response: '{"ok":true}', done_reason: 'stop' },
  ], bodies);
  try {
    const out = await ollama.generate([{ role: 'user', content: 'hi' }], cfg, { maxTokens: 2000 });
    assert(out === '{"ok":true}' && bodies.length === 2 && bodies[1].think === false
      && bodies[1].options.num_predict === 2000,
      'small budget retries thinking-off at the same budget');
  } finally { globalThis.fetch = realFetch; }
}
{
  // Small budget, both attempts truncate: honest error naming model + remedy.
  const bodies = [];
  mockGenerate([
    { response: 'partial', done_reason: 'length' },
    { response: 'partial2', done_reason: 'length' },
  ], bodies);
  try {
    let err = null;
    try { await ollama.generate([{ role: 'user', content: 'hi' }], cfg, { maxTokens: 400 }); }
    catch (e) { err = e; }
    assert(err?.name === 'TruncatedOutputError' && bodies.length === 2,
      'small budget double truncation still errors');
    assert(/flint:latest/.test(err.message) && /\/model/.test(err.message),
      'error names the model and the /model remedy');
  } finally { globalThis.fetch = realFetch; }
}
{
  // Both attempts truncate: honest error naming the retry.
  const bodies = [];
  mockGenerate([
    { response: 'a', thinking: 'y'.repeat(100), done_reason: 'length' },
    { response: 'b', done_reason: 'length' },
  ], bodies);
  try {
    let err = null;
    try { await ollama.generate([{ role: 'user', content: 'big app' }], cfg, {}); }
    catch (e) { err = e; }
    assert(bodies.length === 2 && /Retrying with thinking off also hit the limit/.test(err.message),
      'double truncation reports the failed retry');
  } finally { globalThis.fetch = realFetch; }
}
{
  // Explicit think:false from caller: never retried.
  const bodies = [];
  mockGenerate([{ response: 'a', done_reason: 'length' }], bodies);
  try {
    let err = null;
    try { await ollama.generate([{ role: 'user', content: 'x' }], cfg, { think: false }); }
    catch (e) { err = e; }
    assert(err && bodies.length === 1 && bodies[0].think === false,
      'explicit think:false passed through, no retry');
  } finally { globalThis.fetch = realFetch; }
}
{
  // Chat/tool path: same retry, tool calls survive.
  const bodies = [];
  let i = 0;
  globalThis.fetch = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    const r = i++ === 0
      ? { message: { content: 'half', thinking: 'z'.repeat(2000) }, done_reason: 'length' }
      : { message: { content: '', tool_calls: [{ function: { name: 'echo__get_time', arguments: {} } }] }, done_reason: 'stop' };
    return { ok: true, json: async () => r };
  };
  try {
    const resp = await ollama.chat([{ role: 'user', content: 'time?' }], cfg,
      { tools: [{ type: 'function', function: { name: 'echo__get_time' } }] });
    assert(resp.toolCalls[0]?.name === 'echo__get_time' && bodies[1].think === false,
      'chat truncation retries think:false and keeps tool calls');
  } finally { globalThis.fetch = realFetch; }
}
{
  assert(TRUNCATION_RETRY_MIN_TOKENS === 8192, 'retry threshold is generation-scale');
  assert(/16384-token/.test(truncationMessage('flint:latest', 16384, 10)),
    'message states the budget');
}


{
  // Streaming path: thinking deltas are counted, truncation retries.
  const bodies = [];
  let i = 0;
  globalThis.fetch = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    const lines = i++ === 0
      ? [{ thinking: 'r'.repeat(3000) }, { response: '<html>half', done: true, done_reason: 'length', eval_count: 16384 }]
      : [{ response: '<html>done</html>', done: true, done_reason: 'stop', eval_count: 500 }];
    const enc = new TextEncoder();
    return { ok: true, body: (async function* () {
      for (const l of lines) yield enc.encode(JSON.stringify(l) + '\n');
    })() };
  };
  try {
    const chunks = [];
    const out = await ollama.generate([{ role: 'user', content: 'app' }], cfg,
      { onText: (c) => chunks.push(c), onReset: () => chunks.length = 0 });
    assert(out === '<html>done</html>' && bodies[1].think === false,
      'streaming truncation retries think:false');
  } finally { globalThis.fetch = realFetch; }
}

console.log(`\nollama-provider: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
