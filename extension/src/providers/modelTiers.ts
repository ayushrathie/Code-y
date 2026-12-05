import { TaskKind } from '../router/validator';
import { ModelInfo } from './types';

export type LocalModelTier = 'fast' | 'quality';

const SMALL_EDIT_PATTERNS = [
  /\b(add\s+(a\s+)?comment|comment\s+above|docstring|rename|typo|commit\s+message|explain\s+this\s+line)\b/i,
];

const HEAVY_BUILD_PATTERNS = [
  /\b(from\s+a\s+to\s+z|full\s+app|website|social\s+network|scaffold|multi-?file|create\s+.+\s+and\s+connect)\b/i,
];

export function selectLocalTier(prompt: string, taskKind: TaskKind): LocalModelTier {
  if (taskKind === 'commit') {
    return 'fast';
  }
  if (SMALL_EDIT_PATTERNS.some((re) => re.test(prompt)) && prompt.length < 220) {
    return 'fast';
  }
  return 'quality';
}

export function selectInferenceBudgets(params: {
  prompt: string;
  taskKind: TaskKind;
  approxPromptTokens: number;
  configuredNumCtx: number;
  configuredNumPredict: number;
}): { numCtx: number; numPredict: number; tier: LocalModelTier } {
  const tier = selectLocalTier(params.prompt, params.taskKind);

  // Keep num_ctx at 4096 by default; only bump when prompt actually needs more room.
  const baseCtx = Math.min(params.configuredNumCtx || 4096, 4096);
  const numCtx =
    params.approxPromptTokens > 3000
      ? Math.min(8192, Math.max(params.configuredNumCtx || 6144, params.approxPromptTokens + 1024))
      : baseCtx;

  const basePredict = params.configuredNumPredict || 1024;
  const needsBiggerOutput = HEAVY_BUILD_PATTERNS.some((re) => re.test(params.prompt));
  const numPredict =
    tier === 'fast'
      ? Math.min(basePredict, 300)
      : needsBiggerOutput
        ? Math.max(basePredict, 2048)
        : basePredict;

  return { numCtx, numPredict, tier };
}

/**
 * Prefers dedicated coding models and compact parameter sizes over heavy reasoning models
 * when choosing an initial default local model.
 */
export function pickPreferredLocalModel(models: ModelInfo[], maxSafeModelGb = 4.8): string {
  if (models.length === 0) {
    return '';
  }
  const maxBytes = maxSafeModelGb * 1024 ** 3;
  const score = (m: ModelInfo): number => {
    const id = m.id.toLowerCase();
    let s = 0;
    if (/coder|codellama|deepseek-coder|starcoder|qwen2\.5-coder/.test(id)) s += 100;
    if (/:3b\b/.test(id)) s += 30;
    else if (/:1\.5b\b/.test(id)) s += 25;
    else if (/:7b\b/.test(id)) s += 15;
    else if (/:(14b|32b)\b/.test(id) && maxSafeModelGb >= 9) s += 35;
    if (/granite|qwen3\.5|deepseek-r1/.test(id)) s -= 15;
    if (m.sizeBytes && m.sizeBytes > maxBytes) s -= 60;
    return s;
  };
  return [...models].sort((a, b) => score(b) - score(a))[0].id;
}

export function resolveTieredLocalModel(params: {
  tier: LocalModelTier;
  fastModel: string;
  qualityModel: string;
  selectedModel: string;
  installedModels: string[];
}): string {
  const has = (name: string) => Boolean(name && params.installedModels.includes(name));

  if (params.tier === 'fast' && has(params.fastModel)) {
    return params.fastModel;
  }
  if (params.tier === 'quality' && has(params.qualityModel)) {
    return params.qualityModel;
  }
  if (has(params.selectedModel)) {
    return params.selectedModel;
  }
  return params.installedModels[0] ?? params.selectedModel ?? '';
}
