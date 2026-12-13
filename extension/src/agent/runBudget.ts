import { estimateCloudRequestCostUsd } from '../providers/cloudPresets';

export interface AgentRunCaps {
  maxSteps: number;
  maxTokensPerRun: number;
  maxMinutesPerRun: number;
  maxCostUsdPerRun: number;
}

export type BudgetStopReason = 'step_cap' | 'token_cap' | 'time_cap' | 'cost_cap';

export interface AgentBudgetSnapshot {
  stepsUsed: number;
  maxSteps: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  maxTokensPerRun: number;
  elapsedMs: number;
  maxMinutesPerRun: number;
  lastStepCostUsd: number;
  totalCostUsd: number;
  maxCostUsdPerRun: number;
  isEstimatedCost: boolean;
}

export class AgentRunBudget {
  private stepsUsed = 0;
  private promptTokens = 0;
  private completionTokens = 0;
  private totalCostUsd = 0;
  private lastStepCostUsd = 0;
  private hasUnreportedUsage = false;

  constructor(
    private readonly caps: AgentRunCaps,
    private readonly route: 'local' | 'cloud',
    private readonly model: string,
    private readonly startedAtMs: number = Date.now(),
  ) {}

  checkCanStartStep(
    nowMs = Date.now(),
    estimatedNextPromptTokens = 0,
  ):
    | { allowed: true }
    | { allowed: false; reason: BudgetStopReason; message: string } {
    if (this.stepsUsed >= this.caps.maxSteps) {
      return {
        allowed: false,
        reason: 'step_cap',
        message: `Stopped Agent run: reached step cap (${this.caps.maxSteps} steps).`,
      };
    }
    const totalTokens = this.promptTokens + this.completionTokens;
    if (totalTokens >= this.caps.maxTokensPerRun) {
      return {
        allowed: false,
        reason: 'token_cap',
        message: `Stopped Agent run: reached token cap (${totalTokens.toLocaleString()} / ${this.caps.maxTokensPerRun.toLocaleString()} tok).`,
      };
    }
    if (
      estimatedNextPromptTokens > 0 &&
      totalTokens + estimatedNextPromptTokens > this.caps.maxTokensPerRun
    ) {
      return {
        allowed: false,
        reason: 'token_cap',
        message: `Stopped Agent run: next step (~${estimatedNextPromptTokens.toLocaleString()} tok) would exceed token cap (${totalTokens.toLocaleString()} / ${this.caps.maxTokensPerRun.toLocaleString()} tok).`,
      };
    }
    const maxMs = Math.max(1, this.caps.maxMinutesPerRun) * 60_000;
    const elapsedMs = Math.max(0, nowMs - this.startedAtMs);
    if (elapsedMs >= maxMs) {
      return {
        allowed: false,
        reason: 'time_cap',
        message: `Stopped Agent run: reached time cap (${this.caps.maxMinutesPerRun} min).`,
      };
    }
    if (this.route === 'cloud' && this.caps.maxCostUsdPerRun > 0 && this.totalCostUsd >= this.caps.maxCostUsdPerRun) {
      return {
        allowed: false,
        reason: 'cost_cap',
        message: `Stopped Agent run: reached cost cap (\$${this.totalCostUsd.toFixed(4)} / \$${this.caps.maxCostUsdPerRun.toFixed(2)}).`,
      };
    }
    return { allowed: true };
  }

  recordModelStep(usage: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens?: number;
    providerReported: boolean;
  }): void {
    this.stepsUsed++;
    const pTok = Math.max(0, usage.promptTokens);
    const cTok = Math.max(0, usage.completionTokens);
    this.promptTokens += pTok;
    this.completionTokens += cTok;
    if (!usage.providerReported) {
      this.hasUnreportedUsage = true;
    }

    const stepCost =
      this.route === 'cloud'
        ? estimateCloudRequestCostUsd({
            model: this.model,
            promptTokens: pTok,
            cachedTokens: usage.cachedTokens,
            completionTokens: cTok,
          })
        : 0;
    this.lastStepCostUsd = stepCost;
    this.totalCostUsd = Number((this.totalCostUsd + stepCost).toFixed(6));
  }

  snapshot(nowMs = Date.now()): AgentBudgetSnapshot {
    return {
      stepsUsed: this.stepsUsed,
      maxSteps: this.caps.maxSteps,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      totalTokens: this.promptTokens + this.completionTokens,
      maxTokensPerRun: this.caps.maxTokensPerRun,
      elapsedMs: Math.max(0, nowMs - this.startedAtMs),
      maxMinutesPerRun: this.caps.maxMinutesPerRun,
      lastStepCostUsd: this.lastStepCostUsd,
      totalCostUsd: this.totalCostUsd,
      maxCostUsdPerRun: this.caps.maxCostUsdPerRun,
      isEstimatedCost: this.route === 'cloud' ? true : this.hasUnreportedUsage,
    };
  }

  formatMeterText(nowMs = Date.now()): string {
    const s = this.snapshot(nowMs);
    const secs = Math.floor(s.elapsedMs / 1000);
    const mm = Math.floor(secs / 60);
    const ss = String(secs % 60).padStart(2, '0');
    const costPart =
      this.route === 'local'
        ? '$0.0000 (local)'
        : s.lastStepCostUsd > 0
          ? `\$${s.totalCostUsd.toFixed(4)} (step +\$${s.lastStepCostUsd.toFixed(4)}; ${this.hasUnreportedUsage ? 'estimated' : 'est. rates'})`
          : `\$${s.totalCostUsd.toFixed(4)} (${this.hasUnreportedUsage ? 'estimated' : 'est. rates'})`;
    return `Step ${s.stepsUsed}/${s.maxSteps} · ${s.totalTokens.toLocaleString()}/${s.maxTokensPerRun.toLocaleString()} tok · ${costPart} · ${mm}:${ss}/${s.maxMinutesPerRun}:00`;
  }
}
