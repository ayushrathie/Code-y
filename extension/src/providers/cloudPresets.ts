export type CloudPresetId = 'custom' | 'openrouter' | 'groq' | 'cerebras' | 'deepseek' | 'zai';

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
