// Ollama provider — local LLM inference
// Endpoints: POST ${url}/api/generate (plain generation) and
// POST ${url}/api/chat (tool-calling rounds; /api/generate has no tools)

import { TruncatedOutputError } from './errors.js';

// Thinking models (flint, qwen3.8) spend the SAME num_predict budget on
// reasoning tokens as on the answer: flint used ~4,600 thinking tokens to
// emit ~500 tokens of tally-counter code, and a bigger ask burned all
// 16,384 before finishing the app. When a generation-scale request
// truncates, retry once with thinking off — the budget then goes to code.
// Small explicit budgets (theme/desktop/display JSON, app ai:complete)
// retry once with thinking off at the SAME budget: Dec 28, 2026 a theme/
// desktop request on qwen4:35b-a3b and muse-glimmer-1.5:30b burned all
// 2,000 tokens thinking and never emitted the JSON. The caller's budget
// still caps the answer; thinking just stops eating it.
export const TRUNCATION_RETRY_MIN_TOKENS = 8192;

export function truncationMessage(model, budget, thinkingChars = 0, retried = false) {
  const thinking = thinkingChars > 0
    ? ` Reasoning tokens count against that limit (about ${thinkingChars} characters of thinking in this attempt).`
    : '';
  const retry = retried ? ' Retrying with thinking off also hit the limit.' : '';
  return `Ollama model "${model}" hit the ${budget}-token output limit before finishing.${thinking}${retry} Try a simpler request, or switch models with /model (for example /model qwen3.8:27b).`;
}

async function withThinkingRetry(run, providerConfig, options) {
  try {
    return await run(options);
  } catch (err) {
    const budget = options.maxTokens ?? 16384;
    if (err.name !== 'TruncatedOutputError' || options.think === false) throw err;
    options.onReset?.(); // discard partial code already streamed
    // Thinking off frees the budget for code, but verbose models can still
    // out-write 16k of HTML; the retry also doubles the output budget
    // (both local models have 256k context; num_ctx grows to fit).
    const retryBudget = budget >= TRUNCATION_RETRY_MIN_TOKENS
      ? Math.min(budget * 2, 32768) : budget;
    options.onEvent?.(`Output truncated at ${budget} tokens (thinking counts against the limit); retrying ${providerConfig.model} with thinking off and a ${retryBudget}-token budget`);
    try {
      return await run({ ...options, think: false, maxTokens: retryBudget,
        numCtx: Math.max(options.numCtx ?? 32768, retryBudget + 8192) });
    } catch (retryErr) {
      if (retryErr.name === 'TruncatedOutputError') {
        throw new TruncatedOutputError(retryErr.partial,
          truncationMessage(providerConfig.model, retryBudget, retryErr.thinkingChars || 0, true));
      }
      throw retryErr;
    }
  }
}

function truncated(model, budget, partial, thinkingChars) {
  const err = new TruncatedOutputError(partial, truncationMessage(model, budget, thinkingChars));
  err.thinkingChars = thinkingChars;
  return err;
}

export const provider = {
  name: 'ollama',

  isAvailable(providerConfig) {
    return !!providerConfig.url;
  },

  async checkHealth(providerConfig) {
    try {
      const res = await fetch(`${providerConfig.url}/api/tags`, {
        signal: AbortSignal.timeout(3000),
      });
      return res.ok;
    } catch {
      return false;
    }
  },

  async generate(messages, providerConfig, options = {}) {
    return withThinkingRetry((opts) => provider.generateOnce(messages, providerConfig, opts), providerConfig, options);
  },

  async generateOnce(messages, providerConfig, options = {}) {
    // Ollama uses a single prompt string, not messages array
    const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
    const turns = messages.filter(m => m.role !== 'system');
    // Single turn: plain request. Multi-turn (e.g. a correction round):
    // replay the conversation so the model sees its own answer and the feedback.
    const convo = turns.length === 1
      ? `User request: ${turns[0].content}`
      : turns.map(m => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`).join('\n\n') + '\n\nAssistant:';
    const prompt = system ? `${system}\n\n${convo}` : convo;

    let res;
    try {
      res = await fetch(`${providerConfig.url}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: providerConfig.model,
          prompt,
          ...(options.think !== undefined ? { think: options.think } : {}),
          // Stream only when someone is watching (live generation view)
          stream: !!options.onText,
          options: {
            temperature: options.temperature ?? 0.4,
            num_predict: options.maxTokens ?? 16384,
            // Ollama's default context (2-4k) silently truncates the system
            // prompt + a full app. Give it room for both.
            num_ctx: options.numCtx ?? 32768,
          },
        }),
      });
    } catch (err) {
      const url = providerConfig.url;
      if (err.cause?.code === 'ECONNREFUSED' || err.message?.includes('fetch failed')) {
        throw new Error(`Cannot reach Ollama at ${url} — is it running? Check OLLAMA_URL in .env`);
      }
      throw new Error(`Ollama connection failed (${url}): ${err.message}`);
    }

    if (!res.ok) {
      const text = await res.text();
      if (res.status === 404 && text.includes('not found')) {
        throw new Error(`Model "${providerConfig.model}" not found. Run: ollama pull ${providerConfig.model}`);
      }
      throw new Error(`Ollama error: ${res.status} ${text}`);
    }
    let data;
    if (options.onText) {
      // NDJSON: one {response, done, done_reason} object per line
      const decoder = new TextDecoder();
      let buf = '', text = '', thinkingChars = 0;
      data = {};
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const lineStr = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!lineStr) continue;
          const part = JSON.parse(lineStr);
          if (part.error) throw new Error(`Ollama error: ${part.error}`);
          if (part.thinking) thinkingChars += part.thinking.length;
          if (part.response) {
            text += part.response;
            options.onText(part.response, text.length);
          }
          if (part.done) data = part;
        }
      }
      data.response = text;
      data.thinkingChars = thinkingChars;
    } else {
      data = await res.json();
    }
    if (data.prompt_eval_count || data.eval_count) {
      options.onUsage?.({ inputTokens: data.prompt_eval_count || 0, outputTokens: data.eval_count || 0 });
    }
    if (data.done_reason === 'length') {
      throw truncated(providerConfig.model, options.maxTokens ?? 16384, data.response,
        data.thinkingChars ?? (data.thinking?.length || 0));
    }
    return data.response;
  },

  /**
   * One /api/chat round with tool definitions. Returns the assistant
   * message: { content, toolCalls: [{ name, arguments }], usage }.
   * Content streams through options.onText when set, so the final code
   * round is live in the shell exactly like plain generation.
   */
  async chat(messages, providerConfig, options = {}) {
    return withThinkingRetry((opts) => provider.chatOnce(messages, providerConfig, opts), providerConfig, options);
  },

  async chatOnce(messages, providerConfig, options = {}) {
    let res;
    try {
      res = await fetch(`${providerConfig.url}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: providerConfig.model,
          messages,
          ...(options.think !== undefined ? { think: options.think } : {}),
          ...(options.tools?.length ? { tools: options.tools } : {}),
          stream: !!options.onText,
          options: {
            temperature: options.temperature ?? 0.4,
            num_predict: options.maxTokens ?? 16384,
            num_ctx: options.numCtx ?? 32768,
          },
        }),
      });
    } catch (err) {
      const url = providerConfig.url;
      if (err.cause?.code === 'ECONNREFUSED' || err.message?.includes('fetch failed')) {
        throw new Error(`Cannot reach Ollama at ${url} — is it running? Check OLLAMA_URL in .env`);
      }
      throw new Error(`Ollama connection failed (${url}): ${err.message}`);
    }
    if (!res.ok) {
      const text = await res.text();
      if (res.status === 404 && text.includes('not found')) {
        throw new Error(`Model "${providerConfig.model}" not found. Run: ollama pull ${providerConfig.model}`);
      }
      throw new Error(`Ollama error: ${res.status} ${text}`);
    }

    let content = '';
    const toolCalls = [];
    let usage = null;
    let doneReason = null;
    let thinkingChars = 0;
    const absorb = (part) => {
      const msg = part.message || {};
      if (msg.thinking) thinkingChars += msg.thinking.length;
      if (msg.content) {
        content += msg.content;
        options.onText?.(msg.content, content.length);
      }
      for (const call of msg.tool_calls || []) {
        const fn = call.function || {};
        if (!fn.name) continue;
        let args = fn.arguments ?? {};
        if (typeof args === 'string') {
          try { args = JSON.parse(args); } catch { args = {}; }
        }
        toolCalls.push({ name: fn.name, arguments: args });
      }
      if (part.prompt_eval_count || part.eval_count) {
        usage = { inputTokens: part.prompt_eval_count || 0, outputTokens: part.eval_count || 0 };
      }
      if (part.done_reason) doneReason = part.done_reason;
    };

    if (options.onText) {
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const lineStr = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!lineStr) continue;
          const part = JSON.parse(lineStr);
          if (part.error) throw new Error(`Ollama error: ${part.error}`);
          absorb(part);
        }
      }
    } else {
      absorb(await res.json());
    }
    if (usage) options.onUsage?.(usage);
    if (doneReason === 'length' && !toolCalls.length) {
      throw truncated(providerConfig.model, options.maxTokens ?? 16384, content, thinkingChars);
    }
    return { content, toolCalls, usage };
  },
};
