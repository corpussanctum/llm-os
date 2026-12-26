// Tests for default-model settings (kernel/model-settings.js), its effect
// on gateway routing, and the /help + unknown-command shell surface.
// Run: node tests/model-settings.test.js

process.env.PRIMARY_PROVIDER = 'ollama';
process.env.OLLAMA_MODEL = 'qwen3.8:27b';
process.env.OLLAMA_URL = 'http://localhost:11434';

const { tmpdir } = await import('os');
const { join } = await import('path');
const { existsSync, readFileSync } = await import('fs');
(await import('../src/kernel/usage-tracker.js')).setUsageFile(join(tmpdir(), `llmos-usage-model-${process.pid}.json`));
const {
  validateModelSelection, closeModelMatches, loadModelSelection,
  saveModelSelection, resetModelSelection, setModelSettingsFile, formatModelSelection,
} = await import('../src/kernel/model-settings.js');
const { selectBestProvider, getDefaultModel, getProviders } = await import('../src/kernel/gateway.js');

let passed = 0;
let failed = 0;
function assert(condition, name) {
  if (condition) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}`); }
}

const offered = [
  { provider: 'ollama', model: 'qwen3.8:27b', label: 'qwen3.8:27b', tier: 5, local: true },
  { provider: 'ollama', model: 'llama3.1:8b', label: 'llama3.1:8b', tier: 4, local: true },
  { provider: 'claude', model: 'claude-opus-5', label: 'Claude Opus 5', tier: 9, local: false },
];

console.log('\nvalidateModelSelection:');
assert(validateModelSelection({ provider: 'ollama', model: 'llama3.1:8b' }, offered).selection?.model === 'llama3.1:8b',
  'dialog/Settings pick of an offered model passes');
assert(validateModelSelection({ name: 'qwen3.8:27b' }, offered).selection?.provider === 'ollama',
  'typed /model <name> resolves an exact model name');
assert(validateModelSelection({ name: 'QWEN3.8:27B' }, offered).selection?.model === 'qwen3.8:27b',
  'typed name matches case-insensitively when unambiguous');
assert(validateModelSelection({ name: 'Claude Opus 5' }, offered).selection?.provider === 'claude',
  'typed name can use the offered label');
{
  const r = validateModelSelection({ name: 'qwen3.8:28b' }, offered);
  assert(r.selection === null && r.problems.length === 1, 'unoffered model is rejected');
  assert(r.suggestions.some(m => m.model === 'qwen3.8:27b'), 'rejection carries close matches');
}
assert(validateModelSelection({ provider: 'ollama', model: 'claude-opus-5' }, offered).selection === null,
  'provider/model pair must match an offered entry, not just a known name');
assert(validateModelSelection({}, offered).selection === null, 'missing model is rejected');
assert(closeModelMatches('llama', offered).some(m => m.model === 'llama3.1:8b'),
  'close matches find substring names');
assert(formatModelSelection({ provider: 'ollama', model: 'qwen3.8:27b' }) === 'ollama/qwen3.8:27b',
  'receipt form is provider/model');

console.log('\npersistence:');
const file = join(tmpdir(), `llmos-model-${process.pid}.json`);
setModelSettingsFile(file);
resetModelSelection();
assert(loadModelSelection() === null, 'no file → no override (.env default)');
assert(saveModelSelection({ name: 'llama3.1:8b' }, offered).model === 'llama3.1:8b'
  && loadModelSelection().model === 'llama3.1:8b', 'saved and loaded back');
let threw = false;
try { saveModelSelection({ name: 'not-a-model' }, offered); } catch { threw = true; }
assert(threw && loadModelSelection().model === 'llama3.1:8b',
  'saving an unoffered model throws and changes nothing');

console.log('\ngateway routing:');
{
  const d = getDefaultModel();
  assert(d.provider === 'ollama' && d.model === 'llama3.1:8b' && d.source === 'override',
    'effective default is the persisted selection');
  assert(d.configured.model === 'qwen3.8:27b', '.env default is still reported for reset');
  assert(getProviders().ollama.model === 'llama3.1:8b', 'status reports the effective model');
  const route = await selectBestProvider('simple');
  assert(route.provider === 'ollama' && route.model === 'llama3.1:8b',
    'selectBestProvider consults the override');
}
resetModelSelection();
assert(!existsSync(file) && loadModelSelection() === null, 'reset removes the file');
{
  const d = getDefaultModel();
  assert(d.model === 'qwen3.8:27b' && d.source === 'env', 'after reset the .env default is back');
  const route = await selectBestProvider('simple');
  assert(route.provider === 'ollama' && route.model === null,
    'after reset routing returns to the configured model');
}

console.log('\nshell slash commands:');
const shell = readFileSync(new URL('../src/shell/index.html', import.meta.url), 'utf-8');
for (const usage of ['/theme <description>', '/desktop <preset|description>', '/display <size|description>',
  '/status', '/models', '/model <name>', '/help']) {
  assert(shell.includes(`'${usage}'`), `/help lists ${usage}`);
}
assert(shell.includes("log(`Unknown command: /${unknownCmd[1]} — type /help"),
  'unknown commands point at /help instead of generating an app');
{
  // Evaluate the exact interception regex from the shell source.
  const m = shell.match(/const unknownCmd = prompt\.trim\(\)\.match\((\/.*\/)\);/);
  assert(!!m, 'unknown-command rule is present in generateApp');
  const rule = eval(m[1]); // eslint-disable-line no-eval -- test reads our own source
  assert(rule.test('/bogus'), '"/bogus" is command-shaped');
  assert(rule.test('/bogus some args'), '"/bogus some args" is command-shaped');
  assert(!rule.test('/home/user/notes viewer'), 'a prompt starting with a path is not intercepted');
  assert(!rule.test('/usr/bin/env helper app'), 'a prompt starting with a binary path is not intercepted');
  assert(!rule.test('/2fa authenticator'), 'a prompt starting with a digit token is not intercepted');
  assert(!rule.test('make a todo app'), 'plain prompts are not intercepted');
}

console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
