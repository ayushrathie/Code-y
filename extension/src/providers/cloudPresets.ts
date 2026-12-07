export type CloudPresetId = 'custom' | 'openrouter' | 'groq' | 'cerebras' | 'deepseek' | 'zai';

/**
 * Documented optional prompt-cache parameter per OpenAI-compatible provider:
 * - 'prompt_cache_key': OpenAI and Cerebras document `prompt_cache_key` for sticky routing.
 * - 'session_id': OpenRouter documents `session_id` for provider sticky cache routing.
 * - 'implicit_only': Groq, DeepSeek, Z.AI perform automatic prefix caching with no extra field.
 */
export type CacheParamMode = 'prompt_cache_key' | 'session_id' | 'implicit_only';

export function resolveProviderCacheParam(
  preset: CloudPresetId,
  baseUrl: string,
): CacheParamMode {
  if (preset === 'cerebras') {
    return 'prompt_cache_key';
  }
  if (preset === 'openrouter') {
    return 'session_id';
  }
  if (preset === 'custom' && /\bapi\.openai\.com\b/i.test(baseUrl)) {
    return 'prompt_cache_key';
  }
  return 'implicit_only';
}

export interface ModelPricingPer1M {
  inputUsd: number;
  cachedInputUsd: number;
  outputUsd: number;
}

export const DEFAULT_FALLBACK_PRICING: ModelPricingPer1M = {
  inputUsd: 0.6,
  cachedInputUsd: 0.15,
  outputUsd: 2.4,
};

export const MODEL_PRICING_TABLE: ReadonlyArray<{ pattern: string; label: string; pricing: ModelPricingPer1M }> = [
  { pattern: 'gpt-4o-mini', label: 'gpt-4o-mini', pricing: { inputUsd: 0.15, cachedInputUsd: 0.075, outputUsd: 0.6 } },
  { pattern: 'gpt-4o', label: 'gpt-4o', pricing: { inputUsd: 2.5, cachedInputUsd: 1.25, outputUsd: 10.0 } },
  { pattern: 'deepseek', label: 'deepseek-chat / deepseek-v3', pricing: { inputUsd: 0.27, cachedInputUsd: 0.07, outputUsd: 1.1 } },
  { pattern: 'sonnet', label: 'claude-3.5-sonnet', pricing: { inputUsd: 3.0, cachedInputUsd: 0.3, outputUsd: 15.0 } },
  { pattern: 'llama-3.3-70b', label: 'llama-3.3-70b', pricing: { inputUsd: 0.59, cachedInputUsd: 0.3, outputUsd: 0.79 } },
];

export function getEstimatedPricingPer1M(modelId: string): ModelPricingPer1M {
  const id = modelId.toLowerCase();
  if (id.includes('deepseek-chat') || id.includes('deepseek-v3')) {
    return MODEL_PRICING_TABLE[2].pricing;
  }
  if (id.includes('claude-3.5-sonnet') || id.includes('claude-3-5-sonnet') || id.includes('sonnet')) {
    return MODEL_PRICING_TABLE[3].pricing;
  }
  if (id.includes('gpt-4o-mini')) {
    return MODEL_PRICING_TABLE[0].pricing;
  }
  if (id.includes('gpt-4o')) {
    return MODEL_PRICING_TABLE[1].pricing;
  }
  if (id.includes('llama-3.3-70b')) {
    return MODEL_PRICING_TABLE[4].pricing;
  }
  return DEFAULT_FALLBACK_PRICING;
}

export function estimateCloudRequestCostUsd(params: {
  model: string;
  promptTokens: number;
  cachedTokens?: number;
  completionTokens: number;
}): number {
  const pricing = getEstimatedPricingPer1M(params.model);
  const cached = Math.min(Math.max(0, params.cachedTokens ?? 0), Math.max(0, params.promptTokens));
  const uncached = Math.max(0, params.promptTokens - cached);
  const cost =
    (uncached / 1_000_000) * pricing.inputUsd +
    (cached / 1_000_000) * pricing.cachedInputUsd +
    (Math.max(0, params.completionTokens) / 1_000_000) * pricing.outputUsd;
  return Number(cost.toFixed(6));
}

export interface CloudPreset {
  id: CloudPresetId;
  label: string;
  baseUrl: string;
  defaultModel: string;
}

export const CLOUD_PRESETS: Record<CloudPresetId, CloudPreset> = {
  custom: {
    id: 'custom',
    label: 'Custom OpenAI-Compatible',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-3.5-sonnet',
  },
  groq: {
    id: 'groq',
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
  },
  cerebras: {
    id: 'cerebras',
    label: 'Cerebras',
    baseUrl: 'https://api.cerebras.ai/v1',
    defaultModel: 'llama-3.3-70b',
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
  },
  zai: {
    id: 'zai',
    label: 'Z.AI',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    defaultModel: 'glm-4.5',
  },
};

export function resolveCloudEndpoint(
  preset: CloudPresetId,
  configuredBaseUrl?: string,
  configuredModel?: string,
): { baseUrl: string; model: string } {
  const presetInfo = CLOUD_PRESETS[preset] ?? CLOUD_PRESETS.custom;
  const baseUrl =
    preset !== 'custom' && (!configuredBaseUrl || configuredBaseUrl.trim() === '')
      ? presetInfo.baseUrl
      : (configuredBaseUrl?.trim() || presetInfo.baseUrl);
  const model = configuredModel?.trim() || presetInfo.defaultModel;
  return { baseUrl, model };
}

export function buildChatCompletionsUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) {
    return clean;
  }
  if (/\/v\d+$/.test(clean)) {
    return `${clean}/chat/completions`;
  }
  return `${clean}/v1/chat/completions`;
}

export function buildModelsUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (clean.endsWith('/models')) {
    return clean;
  }
  if (/\/v\d+$/.test(clean)) {
    return `${clean}/models`;
  }
  return `${clean}/v1/models`;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const BUILTIN_CLOUD_HOSTS = new Set(
  Object.values(CLOUD_PRESETS).map((p) => new URL(p.baseUrl).hostname.toLowerCase()),
);

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(lower);
}

export function isBuiltInCloudHost(host: string): boolean {
  return BUILTIN_CLOUD_HOSTS.has(host.trim().toLowerCase());
}

/**
 * Validates cloud endpoints: strictly requires HTTPS (rejects plaintext HTTP and non-HTTP schemes),
 * with optional loopback HTTP escape strictly reserved for local test harnesses.
 */
export function validateCloudBaseUrl(
  rawUrl: string,
  opts?: { allowLoopbackHttp?: boolean },
): { valid: true; url: string; host: string } | { valid: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, reason: 'Cloud base URL cannot be empty.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: `Invalid cloud base URL: "${trimmed}"` };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'Cloud base URL must not contain embedded credentials.' };
  }
  const hostname = parsed.hostname.toLowerCase();
  if (parsed.protocol === 'https:') {
    return { valid: true, url: trimmed.replace(/\/+$/, ''), host: hostname };
  }
  if (parsed.protocol === 'http:' && opts?.allowLoopbackHttp && isLoopbackHostname(hostname)) {
    return { valid: true, url: trimmed.replace(/\/+$/, ''), host: hostname };
  }
  return {
    valid: false,
    reason: `Cloud endpoint "${trimmed}" must use HTTPS to protect your API key.`,
  };
}

/**
 * Validates Ollama endpoints: strictly allows localhost / loopback addresses only.
 */
export function validateOllamaBaseUrl(
  rawUrl: string,
): { valid: true; url: string } | { valid: false; reason: string } {
  const trimmed = (rawUrl.trim() || 'http://localhost:11434').replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: `Invalid Ollama base URL: "${trimmed}"` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, reason: `Unsupported Ollama URL scheme "${parsed.protocol}".` };
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    return {
      valid: false,
      reason: `Refusing non-local Ollama URL "${trimmed}". Only localhost / 127.0.0.1 / [::1] are permitted.`,
    };
  }
  return { valid: true, url: trimmed };
}
