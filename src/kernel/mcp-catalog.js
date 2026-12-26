// MCP catalog — search/select for people who should not have to know what
// "npx -y @scope/server" means before they can try a tool source.
//
// Source of truth is the official MCP Registry
// (registry.modelcontextprotocol.io), fetched server-side from that one
// fixed host with a timeout, size cap, and short cache. The shell never
// fetches arbitrary URLs. When the registry is unreachable, a small curated
// fallback (package names verified against the registry) is served and
// labeled as such.
//
// Catalog metadata is UNTRUSTED text. Normalization here produces plain
// data only; the shell renders it with textContent, and selecting an entry
// merely prefills the existing add confirmation. Nothing is installed,
// enabled, or downloaded until the human confirms the exact command/URL,
// which then goes through the same validateMcpServer() as a manual add.

import { validateMcpServer } from './mcp-settings.js';

export const MCP_REGISTRY_URL = 'https://registry.modelcontextprotocol.io/v0/servers';
const CACHE_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 6000;
const MAX_RESPONSE_CHARS = 2_000_000;
const cache = new Map(); // query -> { at, payload }

const clean = (v, max = 300) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,127}$/;
// Catalog command tokens must be boring. Args are spawned without a shell,
// but a catalog entry asking for shell syntax is rejected outright rather
// than explained away.
const SHELL_META_RE = /[;|&<>$`\\"'\n\r]/;

export function catalogSlug(registryName) {
  const tail = String(registryName || '').split('/').pop() || 'mcp-server';
  const slug = tail.toLowerCase().replace(/^server-/, '').replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 40);
  return /^[a-z]/.test(slug) ? slug : `mcp-${slug || 'server'}`.slice(0, 40);
}

function argTokens(pkg) {
  const tokens = [];
  const needs = [];
  for (const a of [...(pkg.runtimeArguments || []), ...(pkg.packageArguments || [])]) {
    if (!a || typeof a !== 'object') continue;
    const label = clean(a.description, 160) || clean(a.name, 60) || 'argument';
    const value = typeof a.value === 'string' && a.value && !a.value.includes('{')
      ? a.value
      : (typeof a.default === 'string' && a.default ? a.default : null);
    if (a.type === 'named' && a.name) {
      const flag = a.name.startsWith('-') ? a.name : `--${a.name}`;
      if (value !== null) tokens.push(flag, value);
      else if (a.isRequired) { tokens.push(flag, `<${clean(a.valueHint || a.name, 40) || 'value'}>`); needs.push(`Needs a value for ${flag}: ${label}`); }
    } else if (value !== null) {
      tokens.push(value);
    } else if (a.isRequired) {
      tokens.push(`<${clean(a.valueHint || a.name, 40) || 'value'}>`);
      needs.push(`Needs <${clean(a.valueHint || a.name, 40) || 'value'}>: ${label}`);
    }
  }
  return { tokens, needs };
}

function envNeeds(pkg) {
  const envRefs = [];
  const needs = [];
  for (const e of pkg.environmentVariables || []) {
    if (!e || !ENV_NAME_RE.test(e.name || '')) continue;
    if (e.isRequired) {
      envRefs.push(e.name);
      needs.push(`Needs ${e.name} set in the server .env${e.isSecret ? ' (secret)' : ''}${e.description ? `: ${clean(e.description, 140)}` : ''}`);
    }
  }
  return { envRefs, needs };
}

function packageOption(pkg) {
  if (!pkg || typeof pkg !== 'object') return null;
  if (pkg.transport && pkg.transport.type !== 'stdio') return null; // local HTTP/SSE package modes not supported
  const id = clean(pkg.identifier, 200);
  if (!id || SHELL_META_RE.test(id) || /\s/.test(id)) return null;
  const { tokens, needs } = argTokens(pkg);
  const env = envNeeds(pkg);
  let command = null;
  let args = [];
  let warning = null;
  if (pkg.registryType === 'npm') {
    command = 'npx';
    const pinned = pkg.version && !id.includes('@', 1) ? `${id}@${clean(pkg.version, 40)}` : id;
    args = ['-y', pinned, ...tokens];
    warning = 'npx downloads this package the first time it runs.';
  } else if (pkg.registryType === 'pypi') {
    command = 'uvx';
    args = [id, ...tokens];
    warning = 'uvx downloads this package the first time it runs.';
  } else if (pkg.registryType === 'oci') {
    command = 'docker';
    args = ['run', '--rm', '-i', ...tokens, id];
    warning = 'Docker downloads this image the first time it runs.';
  } else {
    return null; // mcpb, nuget, etc. — not an install path we support
  }
  if ([command, ...args].some((t) => SHELL_META_RE.test(t.replace(/<[^>]*>/g, '')))) return null;
  return {
    transport: 'stdio', command, args, envRefs: env.envRefs,
    needs: [...needs, ...env.needs], warning, installable: true,
  };
}

function remoteOption(remote) {
  if (!remote || remote.type !== 'streamable-http' || typeof remote.url !== 'string') return null;
  let url;
  try { url = new URL(remote.url); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || remote.url.includes('{')) return null;
  const requiredHeaders = (remote.headers || []).filter((h) => h && h.isRequired);
  if (requiredHeaders.length) {
    return {
      transport: 'http', url: url.toString(), envRefs: [], installable: false,
      needs: [`Needs a ${requiredHeaders.map((h) => clean(h.name, 40)).join(', ')} header — header auth is not supported yet, so this one cannot be added from the catalog.`],
      warning: null,
    };
  }
  return {
    transport: 'http', url: url.toString(), envRefs: [], needs: [],
    warning: 'Remote server: tool calls and their arguments go to this host.',
    installable: true,
  };
}

/** Normalize one registry server object into a catalog entry (or null). */
export function normalizeRegistryServer(server, source = 'registry') {
  if (!server || typeof server !== 'object' || typeof server.name !== 'string') return null;
  const options = [];
  for (const pkg of server.packages || []) {
    const opt = packageOption(pkg);
    if (opt) options.push(opt);
  }
  for (const remote of server.remotes || []) {
    const opt = remoteOption(remote);
    if (opt) options.push(opt);
  }
  if (!options.length) return null;
  // De-duplicate identical options.
  const seen = new Set();
  const deduped = options.filter((o) => {
    const key = JSON.stringify([o.transport, o.command, o.args, o.url]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    id: clean(server.name, 160),
    title: clean(server.title, 100) || clean(server.name.split('/').pop(), 100),
    description: clean(server.description, 320),
    version: clean(server.version, 40),
    websiteUrl: typeof server.websiteUrl === 'string' && /^https?:\/\//.test(server.websiteUrl)
      ? server.websiteUrl.slice(0, 300) : null,
    suggestedName: catalogSlug(server.name),
    source,
    options: deduped.slice(0, 4),
  };
}

// Curated fallback. Package identifiers verified against the official
// registry (io.github.modelcontextprotocol/* and io.github.github/*).
export const CURATED_CATALOG = [
  {
    id: 'io.github.modelcontextprotocol/server-filesystem',
    title: 'Filesystem',
    description: 'Read, write, search and edit files, limited to directories you allow.',
    version: '', websiteUrl: null, suggestedName: 'filesystem', source: 'curated',
    options: [{
      transport: 'stdio', command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '<allowed_directory>'],
      envRefs: [], installable: true,
      needs: ['Replace <allowed_directory> with a folder this server may read and write.'],
      warning: 'npx downloads this package the first time it runs.',
    }],
  },
  {
    id: 'io.github.modelcontextprotocol/server-fetch',
    title: 'Fetch',
    description: 'Fetches web content and converts it to Markdown for the model to read.',
    version: '', websiteUrl: null, suggestedName: 'fetch', source: 'curated',
    options: [{
      transport: 'stdio', command: 'uvx', args: ['mcp-server-fetch'],
      envRefs: [], needs: [], installable: true,
      warning: 'uvx downloads this package the first time it runs.',
    }],
  },
  {
    id: 'io.github.modelcontextprotocol/server-memory',
    title: 'Memory',
    description: 'Persistent memory stored as a knowledge graph of entities and relations.',
    version: '', websiteUrl: null, suggestedName: 'memory', source: 'curated',
    options: [{
      transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'],
      envRefs: [], needs: [], installable: true,
      warning: 'npx downloads this package the first time it runs.',
    }],
  },
  {
    id: 'io.github.modelcontextprotocol/server-sequential-thinking',
    title: 'Sequential Thinking',
    description: 'Step-by-step problem solving through revisable, branchable thoughts.',
    version: '', websiteUrl: null, suggestedName: 'sequential-thinking', source: 'curated',
    options: [{
      transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
      envRefs: [], needs: [], installable: true,
      warning: 'npx downloads this package the first time it runs.',
    }],
  },
  {
    id: 'io.github.modelcontextprotocol/server-git',
    title: 'Git',
    description: 'Read, search and manipulate Git repositories: status, diff, log, commit, branch.',
    version: '', websiteUrl: null, suggestedName: 'git', source: 'curated',
    options: [{
      transport: 'stdio', command: 'uvx', args: ['mcp-server-git'],
      envRefs: [], needs: ['You may add --repository <path> to point it at one repo.'],
      installable: true,
      warning: 'uvx downloads this package the first time it runs.',
    }],
  },
  {
    id: 'io.github.modelcontextprotocol/server-time',
    title: 'Time',
    description: 'Current time lookup and conversion between IANA timezones.',
    version: '', websiteUrl: null, suggestedName: 'time', source: 'curated',
    options: [{
      transport: 'stdio', command: 'uvx', args: ['mcp-server-time'],
      envRefs: [], needs: [], installable: true,
      warning: 'uvx downloads this package the first time it runs.',
    }],
  },
  {
    id: 'io.github.github/github-mcp-server',
    title: 'GitHub',
    description: 'Manage GitHub repos, issues, PRs and workflows through natural language.',
    version: '', websiteUrl: null, suggestedName: 'github', source: 'curated',
    options: [{
      transport: 'http', url: 'https://api.githubcopilot.com/mcp/', envRefs: [],
      installable: false,
      needs: ['Needs a GitHub Authorization header — header auth is not supported yet, so this one cannot be added from the catalog.'],
      warning: null,
    }],
  },
];

function curatedMatches(query) {
  const q = query.trim().toLowerCase();
  if (!q) return CURATED_CATALOG;
  const words = q.split(/\s+/);
  return CURATED_CATALOG.filter((e) => {
    const hay = `${e.id} ${e.title} ${e.description}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/**
 * Build the add-server payload a catalog selection prefills. This is data
 * for the confirmation dialog only — validated again by validateMcpServer
 * here and once more by the add endpoint after the human confirms.
 */
export function catalogPrefill(entry, optionIndex = 0, nameOverride = null) {
  const option = entry?.options?.[optionIndex];
  if (!option || !option.installable) return null;
  const payload = {
    name: nameOverride || entry.suggestedName,
    envRefs: option.envRefs || [],
    ...(option.transport === 'http'
      ? { url: option.url }
      : { command: option.command, args: [...(option.args || [])] }),
  };
  const { problems } = validateMcpServer(payload);
  // Placeholder args like <allowed_directory> are meant to be edited in the
  // confirmation step; they are the one expected "problem" at prefill time.
  const real = problems.filter((p) => !p.startsWith('args:'));
  return { payload, problems: real, needs: option.needs || [], warning: option.warning || null };
}

/**
 * Search the catalog. Registry first (fixed host, timeout, size cap, cache);
 * curated matches are merged in front, and are the whole answer — labeled
 * source "curated" — when the registry cannot be reached.
 */
export async function searchMcpCatalog(query = '', { fetchImpl = null, now = Date.now() } = {}) {
  const q = clean(query, 120);
  const cached = !fetchImpl && cache.get(q.toLowerCase());
  if (cached && now - cached.at < CACHE_TTL_MS) return cached.payload;

  const curated = curatedMatches(q);
  let registryEntries = [];
  let registryError = null;
  try {
    const url = `${MCP_REGISTRY_URL}?${new URLSearchParams({ search: q, limit: '30', version: 'latest' })}`;
    const doFetch = fetchImpl || globalThis.fetch;
    const res = await doFetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: 'error', // fixed host means fixed host
    });
    if (!res.ok) throw new Error(`registry answered HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > MAX_RESPONSE_CHARS) throw new Error('registry response too large');
    const data = JSON.parse(text);
    const byName = new Map();
    for (const item of data.servers || []) {
      const entry = normalizeRegistryServer(item?.server);
      if (entry && !byName.has(entry.id)) byName.set(entry.id, entry);
    }
    registryEntries = [...byName.values()];
  } catch (err) {
    registryError = err.message;
  }

  const seen = new Set(curated.map((e) => e.id));
  const entries = [...curated, ...registryEntries.filter((e) => !seen.has(e.id))].slice(0, 30);
  const payload = {
    query: q,
    source: registryError ? 'curated' : (curated.length ? 'registry+curated' : 'registry'),
    ...(registryError ? { registryError } : {}),
    entries,
  };
  if (!fetchImpl) cache.set(q.toLowerCase(), { at: now, payload });
  return payload;
}

export function clearMcpCatalogCache() { cache.clear(); }
