// Default-model settings — which model writes new apps by default.
//
// One rule for every OS setting: it can be set by pointing and clicking
// (Settings → Model, or the /models dialog) or by saying what you want
// (`/model qwen3.8:27b`), and both go through the same deterministic
// validation here. A selection is only ever one of the models the gateway
// actually offers; a name that is not offered changes nothing.
//
// The persisted selection overrides the .env default (OLLAMA_MODEL /
// PRIMARY_PROVIDER) until `/model reset` removes it. The prompt-router
// model is a separate setting and is never touched here.

import { readFileSync, existsSync, unlinkSync } from 'fs';
import { dataPath } from './paths.js';
import { writeFileAtomic } from './fsutil.js';

let modelFile = dataPath('model.json');
export function setModelSettingsFile(path) { modelFile = path; }

const clean = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** "ollama/qwen3.8:27b" — the receipt form of a selection. */
export function formatModelSelection(selection) {
  if (!selection) return 'none';
  return `${selection.provider}/${selection.model}`;
}

function normalize(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function editDistance(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return rows[a.length][b.length];
}

/** Offered models whose name/label is close to what was typed. */
export function closeModelMatches(name, offered, limit = 5) {
  const wanted = normalize(name);
  if (!wanted) return [];
  return (Array.isArray(offered) ? offered : [])
    .map((m) => {
      const candidates = [m.model, m.label, `${m.provider}/${m.model}`].map(normalize);
      let score = Infinity;
      for (const c of candidates) {
        if (!c) continue;
        if (c.includes(wanted) || wanted.includes(c)) score = Math.min(score, 2); // substring of an offered name is close by definition
        else score = Math.min(score, editDistance(wanted, c));
      }
      return { m, score };
    })
    .filter(({ score }) => score <= Math.max(3, Math.ceil(wanted.length / 3)))
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map(({ m }) => ({ provider: m.provider, model: m.model, label: m.label || m.model }));
}

/**
 * Validate a proposed default model against the offered list.
 * Accepts { provider, model } (dialog / Settings) or { name } (typed
 * `/model <name>`, matched exactly against model name or label, then
 * case-insensitively when that is unambiguous).
 * @returns {{ selection: {provider, model, label}|null, problems: string[],
 *             suggestions: Array<{provider, model, label}> }}
 */
export function validateModelSelection(input, offered) {
  const list = Array.isArray(offered) ? offered : [];
  const src = input && typeof input === 'object' ? input : {};
  const provider = clean(src.provider, 40);
  const model = clean(src.model);
  const name = clean(src.name);

  let matches = [];
  if (provider && model) {
    matches = list.filter((m) => m.provider === provider && m.model === model);
  } else if (name) {
    matches = list.filter((m) => m.model === name || m.label === name || `${m.provider}/${m.model}` === name);
    if (!matches.length) {
      const lower = name.toLowerCase();
      matches = list.filter((m) => m.model.toLowerCase() === lower
        || String(m.label || '').toLowerCase() === lower
        || `${m.provider}/${m.model}`.toLowerCase() === lower);
    }
  }

  if (matches.length === 1) {
    const m = matches[0];
    return {
      selection: { provider: m.provider, model: m.model, label: m.label || m.model },
      problems: [],
      suggestions: [],
    };
  }
  if (matches.length > 1) {
    return {
      selection: null,
      problems: [`"${name}" matches more than one offered model — pick one in /models`],
      suggestions: matches.map((m) => ({ provider: m.provider, model: m.model, label: m.label || m.model })),
    };
  }
  const typed = name || (provider && model ? `${provider}/${model}` : '');
  return {
    selection: null,
    problems: [typed ? `model "${typed}" is not available` : 'model: missing'],
    suggestions: closeModelMatches(typed, list),
  };
}

/** The persisted override, or null when the .env default is in force. */
export function loadModelSelection() {
  if (!existsSync(modelFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(modelFile, 'utf-8'));
    const provider = clean(parsed?.provider, 40);
    const model = clean(parsed?.model);
    if (!provider || !model) return null;
    return { provider, model, label: clean(parsed?.label) || model };
  } catch {
    return null;
  }
}

/** Validate against the offered list, then persist. Throws on rejection. */
export function saveModelSelection(input, offered) {
  const { selection, problems, suggestions } = validateModelSelection(input, offered);
  if (!selection) {
    const err = new Error(problems.join('; ') || 'Model selection rejected');
    err.problems = problems;
    err.suggestions = suggestions;
    throw err;
  }
  writeFileAtomic(modelFile, JSON.stringify({ ...selection, savedAt: Date.now() }, null, 2));
  return selection;
}

export function resetModelSelection() {
  if (existsSync(modelFile)) unlinkSync(modelFile);
  return null;
}
