import type * as cl100kType from 'gpt-tokenizer/cjs/encoding/cl100k_base';
import type * as o200kType from 'gpt-tokenizer/cjs/encoding/o200k_base';
const { countTokens: countCl100kTokens } = require('gpt-tokenizer/cjs/encoding/cl100k_base') as typeof cl100kType;
const { countTokens: countO200kTokens } = require('gpt-tokenizer/cjs/encoding/o200k_base') as typeof o200kType;
import { ChatMessage } from '../providers/types';

export type TokenizerFamily = 'o200k_base' | 'cl100k_base' | 'gguf_tokenize' | 'chars_fallback';

/**
 * Selects the closest BPE tokenizer encoding for the target model family.
 */
export function selectTokenizerFamily(modelId: string): 'o200k_base' | 'cl100k_base' {
  const id = modelId.toLowerCase();
  if (/(?:^|\/|-)(?:gpt-4o|gpt-4\.1|gpt-5|o1|o3|o4)\b/.test(id)) {
    return 'o200k_base';
  }
  return 'cl100k_base';
}

export function countTextTokensExact(
  text: string,
  modelId = 'gpt-4o-mini',
): { tokens: number; family: TokenizerFamily } {
  if (!text) {
    return { tokens: 0, family: selectTokenizerFamily(modelId) };
  }
  const family = selectTokenizerFamily(modelId);
  try {
    const tokens = family === 'o200k_base' ? countO200kTokens(text) : countCl100kTokens(text);
    return { tokens, family };
  } catch {
    return {
      tokens: Math.max(1, Math.ceil(text.length / 4)),
      family: 'chars_fallback',
    };
  }
}

/**
 * Estimates chat prompt tokens using the target model family's BPE encoding plus per-message framing overhead.
 */
export function countMessagesTokensExact(
  messages: ChatMessage[],
  modelId = 'gpt-4o-mini',
): { tokens: number; family: TokenizerFamily } {
  if (messages.length === 0) {
    return { tokens: 0, family: selectTokenizerFamily(modelId) };
  }
  const family = selectTokenizerFamily(modelId);
  const countFn = family === 'o200k_base' ? countO200kTokens : countCl100kTokens;
  try {
    let total = 3; // reply priming overhead
    for (const m of messages) {
      total += 4; // role + message framing
      total += countFn(m.role);
      if (m.content) {
        total += countFn(m.content);
      }
      if (m.name) {
        total += countFn(m.name);
      }
    }
    return { tokens: total, family };
  } catch {
    const chars = messages.reduce((sum, m) => sum + m.content.length + 12, 0);
    return { tokens: Math.max(1, Math.ceil(chars / 4)), family: 'chars_fallback' };
  }
}

/**
 * Optionally queries a local llama-server `/tokenize` endpoint for exact GGUF tokenization
 * when available, falling back cleanly to the BPE tokenizer.
 */
export async function countMessagesTokensWithLocalFallback(params: {
  messages: ChatMessage[];
  modelId: string;
  llamaBaseUrl?: string;
  llamaApiKey?: string;
}): Promise<{ tokens: number; family: TokenizerFamily }> {
  const { messages, modelId, llamaBaseUrl, llamaApiKey } = params;
  if (llamaBaseUrl) {
    try {
      const joined = messages.map((m) => `<|im_start|>${m.role}\n${m.content}<|im_end|>`).join('\n');
      const res = await fetch(`${llamaBaseUrl.replace(/\/+$/, '')}/tokenize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(llamaApiKey ? { Authorization: `Bearer ${llamaApiKey}` } : {}),
        },
        body: JSON.stringify({ content: joined }),
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const data = (await res.json()) as { tokens?: unknown[] };
        if (Array.isArray(data.tokens)) {
          return { tokens: data.tokens.length + 4, family: 'gguf_tokenize' };
        }
      }
    } catch {
      // Fall through cleanly to local BPE tokenizer
    }
  }
  return countMessagesTokensExact(messages, modelId);
}

/**
 * Returns signed relative percentage error: ((estimated - actual) / actual) * 100.
 */
export function computeEstimateErrorPct(estimatedTokens: number, actualTokens: number): number | undefined {
  if (!Number.isFinite(estimatedTokens) || !Number.isFinite(actualTokens) || actualTokens <= 0) {
    return undefined;
  }
  return Number((((estimatedTokens - actualTokens) / actualTokens) * 100).toFixed(1));
}
