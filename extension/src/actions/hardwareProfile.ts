import * as fs from 'node:fs';
import * as os from 'node:os';

export type DeviceStorageTier = 'compact' | 'balanced' | 'performance';

export interface DeviceHardwareSpec {
  totalRamGb: number;
  freeDiskGb: number;
  tier: DeviceStorageTier;
}

export interface TierModelOption {
  tag: string;
  approxSizeGb: number;
  role: 'fast' | 'quality' | 'max';
  summary: string;
  tier: DeviceStorageTier;
}

export interface DeviceModelPlan {
  spec: DeviceHardwareSpec;
  tierLabel: string;
  recommendedFast: string;
  recommendedQuality: string;
  maxSafeModelGb: number;
  options: TierModelOption[];
  note: string;
}

/**
 * Classifies the host device purely from total RAM and available storage so low-storage
 * machines stay on lightweight models while high-RAM/storage machines unlock larger ones.
 */
export function classifyDeviceHardware(
  totalRamBytes: number,
  freeDiskBytes: number,
): DeviceHardwareSpec {
  const totalRamGb = Number((totalRamBytes / (1024 ** 3)).toFixed(1));
  const freeDiskGb = Number((freeDiskBytes / (1024 ** 3)).toFixed(1));

  let tier: DeviceStorageTier;
  if (totalRamGb <= 10 || freeDiskGb < 25) {
    tier = 'compact';
  } else if (totalRamGb >= 24 && freeDiskGb >= 45) {
    tier = 'performance';
  } else {
    tier = 'balanced';
  }

  return { totalRamGb, freeDiskGb, tier };
}

export function detectDeviceHardware(): DeviceHardwareSpec {
  const totalRamBytes = os.totalmem();
  let freeDiskBytes = 40 * 1024 ** 3;
  try {
    const stat = fs.statfsSync(os.homedir());
    freeDiskBytes = Number(stat.bavail) * Number(stat.bsize);
  } catch {
    // Fallback if statfsSync is unavailable in a sandboxed environment
  }
  return classifyDeviceHardware(totalRamBytes, freeDiskBytes);
}

/**
 * Returns a strict, non-merging model plan tailored to the machine's RAM and free storage.
 */
export function buildDeviceModelPlan(spec: DeviceHardwareSpec): DeviceModelPlan {
  if (spec.tier === 'compact') {
    return {
      spec,
      tierLabel: 'Low Storage / Compact Tier',
      recommendedFast: 'qwen2.5-coder:1.5b',
      recommendedQuality: 'qwen2.5-coder:3b',
      maxSafeModelGb: 2.5,
      note: 'Isolated compact tier: keeps downloads under ~2 GB to prevent SSD swap and storage pressure.',
      options: [
        {
          tag: 'qwen2.5-coder:1.5b',
          approxSizeGb: 1.0,
          role: 'fast',
          summary: 'Ultra-compact fast coder (~1.0 GB) — ideal for low-storage devices',
          tier: 'compact',
        },
        {
          tag: 'qwen2.5-coder:3b',
          approxSizeGb: 1.9,
          role: 'quality',
          summary: 'Compact quality coder (~1.9 GB) — fits cleanly without heavy swap',
          tier: 'compact',
        },
      ],
    };
  }

  if (spec.tier === 'performance') {
    const canRun32b = spec.totalRamGb >= 32 && spec.freeDiskGb >= 65;
    const options: TierModelOption[] = [
      {
        tag: 'qwen2.5-coder:3b',
        approxSizeGb: 1.9,
        role: 'fast',
        summary: 'Instant fast tier (~1.9 GB) — rapid comments, commits, and renames',
        tier: 'performance',
      },
      {
        tag: 'qwen2.5-coder:14b',
        approxSizeGb: 9.0,
        role: 'quality',
        summary: 'High-parameter coder (~9.0 GB) — stronger multi-line reasoning for >=24 GB Macs',
        tier: 'performance',
      },
      {
        tag: 'qwen2.5-coder:7b',
        approxSizeGb: 4.4,
        role: 'quality',
        summary: 'Mid-weight coder (~4.4 GB) — high speed on >=24 GB unified memory',
        tier: 'performance',
      },
    ];
    if (canRun32b) {
      options.push({
        tag: 'qwen2.5-coder:32b',
        approxSizeGb: 19.0,
        role: 'max',
        summary: 'Flagship local coder (~19 GB) — maximum accuracy for >=32 GB RAM & >=65 GB free storage',
        tier: 'performance',
      });
    }
    return {
      spec,
      tierLabel: 'High Storage & RAM Tier',
      recommendedFast: 'qwen2.5-coder:3b',
      recommendedQuality: canRun32b ? 'qwen2.5-coder:32b' : 'qwen2.5-coder:14b',
      maxSafeModelGb: canRun32b ? 20 : 10,
      note: 'Performance tier: system has enough RAM and free storage to run higher-parameter local models smoothly.',
      options,
    };
  }

  return {
    spec,
    tierLabel: 'Balanced Tier (16 GB / Standard Storage)',
    recommendedFast: 'qwen2.5-coder:1.5b',
    recommendedQuality: 'qwen2.5-coder:3b',
    maxSafeModelGb: 4.8,
    note: 'Balanced tier: keeps large 14B/32B models separated so 16 GB / smaller SSD Macs stay fast without heavy swap.',
    options: [
      {
        tag: 'qwen2.5-coder:3b',
        approxSizeGb: 1.9,
        role: 'quality',
        summary: 'Recommended quality coder (~1.9 GB) — 2-3x faster on 16 GB Apple Silicon',
        tier: 'balanced',
      },
      {
        tag: 'qwen2.5-coder:1.5b',
        approxSizeGb: 1.0,
        role: 'fast',
        summary: 'Fast small tier (~1.0 GB) — near-instant small edits & commits',
        tier: 'balanced',
      },
      {
        tag: 'qwen2.5-coder:7b',
        approxSizeGb: 4.4,
        role: 'quality',
        summary: 'Higher-accuracy 7B (~4.4 GB) — slower tok/s under active RAM load',
        tier: 'balanced',
      },
    ],
  };
}

/**
 * Builds a zsh/bash-compatible command that ensures `ollama serve` is running with
 * Apple Silicon optimizations before running `ollama pull` so downloads never fail with
 * "could not connect to ollama server".
 */
export function buildOllamaInstallCommand(models: string[]): string {
  const unique = Array.from(
    new Set(
      models
        .map((m) => m.trim().replace(/[^a-zA-Z0-9._:/-]/g, ''))
        .filter(Boolean),
    ),
  );
  const pulls = unique.map((m) => `ollama pull ${m}`).join(' && ');
  const ensureServe =
    '(curl -sf http://127.0.0.1:11434/api/tags >/dev/null || (OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 ollama serve >/tmp/code-y-ollama.log 2>&1 & for i in 1 2 3 4 5 6 7 8 9 10 11 12; do curl -sf http://127.0.0.1:11434/api/tags >/dev/null && break; sleep 0.5; done))';
  return pulls ? `${ensureServe} && ${pulls}` : ensureServe;
}
