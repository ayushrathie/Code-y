import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { estimateCloudRequestCostUsd } from '../providers/cloudPresets';
import { computeEstimateErrorPct } from '../context/tokenizer';
import { stripSecrets } from './sanitizer';

export interface UsageLogEntry {
  timestamp: string;
  route: 'local' | 'cloud';
  model: string;
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  estimatedPromptTokens?: number;
  providerReportedPromptTokens?: number;
  estimateErrorPct?: number;
  baselineBPromptTokens?: number;
  baselineBCompletionTokens?: number;
  baselineBCachedTokens?: number;
  baselineAPromptTokens?: number;
  baselineACompletionTokens?: number;
  expansionCalls?: number;
  expansionTokens?: number;
  estimatedCostUsd?: number;
  technique?: string;
  simulated?: boolean;
  latencyMs: number;
  escalated: boolean;
  escalationReason?: string;
}

export interface SavingsSummary {
  requestCountToday: number;
  cloudRequestsToday: number;
  hasSimulatedEntries: boolean;
  localOffloadedRequestsToday: number;
  localOffloadedTokensToday: number;
  offloadRatePct: number;
  actualCloudPromptTokens: number;
  actualCloudCompletionTokens: number;
  actualCloudCachedTokens: number;
  cachedSharePct: number;
  estimatedBaselineBTotalTokens: number;
  estimatedBaselineBCostUsd: number;
  estimatedBaselineATotalTokens: number;
  estimatedBaselineACostUsd: number;
  estimatedCloudSavedVsBaselineB: number;
  estimatedCloudSavedVsBaselineA: number;
  expansionCallsToday: number;
  expansionTokensToday: number;
  escalationCountToday: number;
  escalationTokensToday: number;
  escalationCostUsdToday: number;
  estimatedCloudCostUsdToday: number;
  estimateErrorMinPct?: number;
  estimateErrorMaxPct?: number;
  estimateErrorSampleCount: number;
}

export class UsageLogger {
  private entries: UsageLogEntry[] = [];
  private loaded = false;

  constructor(private readonly storageFilePath: string) {}

  async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    try {
      const raw = await fs.readFile(this.storageFilePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        this.entries = parsed as UsageLogEntry[];
      }
    } catch {
      this.entries = [];
    }
    this.loaded = true;
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.storageFilePath), { recursive: true, mode: 0o700 });
    await fs.writeFile(
      this.storageFilePath,
      JSON.stringify(this.entries, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );
    await fs.chmod(this.storageFilePath, 0o600).catch(() => {});
  }

  async logRequest(entry: Omit<UsageLogEntry, 'timestamp'>): Promise<void> {
    await this.load();
    this.entries.push({
      ...entry,
      timestamp: new Date().toISOString(),
      escalationReason: entry.escalationReason
        ? stripSecrets(entry.escalationReason)
        : undefined,
    });
    if (this.entries.length > 2000) {
      this.entries = this.entries.slice(-2000);
    }
    await this.save();
  }

  /**
   * Computes cloud tokens saved today vs an all-cloud baseline
   * (sum of prompt + completion tokens handled locally without escalation).
   */
  async getSavedCloudTokensToday(now = new Date()): Promise<number> {
    await this.load();
    const todayPrefix = now.toISOString().slice(0, 10);
    let saved = 0;
    for (const item of this.entries) {
      if (
        item.timestamp.startsWith(todayPrefix) &&
        item.route === 'local' &&
        !item.escalated
      ) {
        saved += Math.max(0, item.promptTokens) + Math.max(0, item.completionTokens);
      }
    }
    return saved;
  }

  async getSavingsSummary(now = new Date()): Promise<SavingsSummary> {
    await this.load();
    const todayPrefix = now.toISOString().slice(0, 10);
    const out: SavingsSummary = {
      requestCountToday: 0,
      cloudRequestsToday: 0,
      hasSimulatedEntries: false,
      localOffloadedRequestsToday: 0,
      localOffloadedTokensToday: 0,
      offloadRatePct: 0,
      actualCloudPromptTokens: 0,
      actualCloudCompletionTokens: 0,
      actualCloudCachedTokens: 0,
      cachedSharePct: 0,
      estimatedBaselineBTotalTokens: 0,
      estimatedBaselineBCostUsd: 0,
      estimatedBaselineATotalTokens: 0,
      estimatedBaselineACostUsd: 0,
      estimatedCloudSavedVsBaselineB: 0,
      estimatedCloudSavedVsBaselineA: 0,
      expansionCallsToday: 0,
      expansionTokensToday: 0,
      escalationCountToday: 0,
      escalationTokensToday: 0,
      escalationCostUsdToday: 0,
      estimatedCloudCostUsdToday: 0,
      estimateErrorSampleCount: 0,
    };

    const errors: number[] = [];

    for (const item of this.entries) {
      if (!item.timestamp.startsWith(todayPrefix)) {
        continue;
      }
      out.requestCountToday++;
      if (item.simulated) {
        out.hasSimulatedEntries = true;
      }
      const actualPrompt = Math.max(0, item.promptTokens);
      const actualCompletion = Math.max(0, item.completionTokens);
      const expansionTok = Math.max(0, item.expansionTokens ?? 0);
      const totalActual = actualPrompt + actualCompletion;

      if (item.estimatedPromptTokens !== undefined && item.providerReportedPromptTokens !== undefined) {
        const err = computeEstimateErrorPct(
          item.estimatedPromptTokens,
          item.providerReportedPromptTokens,
        );
        if (err !== undefined) errors.push(err);
      } else if (item.estimateErrorPct !== undefined) {
        errors.push(item.estimateErrorPct);
      }

      if (item.route === 'local') {
        if (!item.escalated) {
          out.localOffloadedRequestsToday++;
          out.localOffloadedTokensToday += totalActual;
        }
        continue;
      }

      out.cloudRequestsToday++;
      out.actualCloudPromptTokens += actualPrompt;
      out.actualCloudCompletionTokens += actualCompletion;
      out.actualCloudCachedTokens += Math.max(0, item.cachedTokens ?? 0);
      out.expansionCallsToday += Math.max(0, item.expansionCalls ?? 0);
      out.expansionTokensToday += expansionTok;
      const reqCost =
        item.estimatedCostUsd ??
        estimateCloudRequestCostUsd({
          model: item.model,
          promptTokens: actualPrompt,
          cachedTokens: item.cachedTokens,
          completionTokens: actualCompletion,
        });
      out.estimatedCloudCostUsdToday += Math.max(0, reqCost);

      if (item.escalated || item.escalationReason) {
        out.escalationCountToday++;
        out.escalationTokensToday += totalActual;
        out.escalationCostUsdToday += Math.max(0, reqCost);
      }

      const estBaseBP = item.baselineBPromptTokens ?? actualPrompt;
      const estBaseBC = item.baselineBCompletionTokens ?? actualCompletion;
      const estBaseBCached = item.baselineBCachedTokens ?? 0;
      const estBaseAP = item.baselineAPromptTokens ?? estBaseBP;
      const estBaseAC = item.baselineACompletionTokens ?? actualCompletion;

      out.estimatedBaselineBTotalTokens += estBaseBP + estBaseBC;
      out.estimatedBaselineATotalTokens += estBaseAP + estBaseAC;
      out.estimatedBaselineBCostUsd += estimateCloudRequestCostUsd({
        model: item.model,
        promptTokens: estBaseBP,
        cachedTokens: estBaseBCached,
        completionTokens: estBaseBC,
      });
      out.estimatedBaselineACostUsd += estimateCloudRequestCostUsd({
        model: item.model,
        promptTokens: estBaseAP,
        cachedTokens: 0,
        completionTokens: estBaseAC,
      });
    }

    const totalActualCloud = out.actualCloudPromptTokens + out.actualCloudCompletionTokens;
    out.estimatedCloudSavedVsBaselineB = out.estimatedBaselineBTotalTokens - totalActualCloud;
    out.estimatedCloudSavedVsBaselineA = out.estimatedBaselineATotalTokens - totalActualCloud;
    out.cachedSharePct =
      out.actualCloudPromptTokens > 0
        ? Number(((out.actualCloudCachedTokens / out.actualCloudPromptTokens) * 100).toFixed(1))
        : 0;
    out.offloadRatePct =
      out.requestCountToday > 0
        ? Number(((out.localOffloadedRequestsToday / out.requestCountToday) * 100).toFixed(1))
        : 0;
    out.estimatedCloudCostUsdToday = Number(out.estimatedCloudCostUsdToday.toFixed(6));
    out.estimatedBaselineBCostUsd = Number(out.estimatedBaselineBCostUsd.toFixed(6));
    out.estimatedBaselineACostUsd = Number(out.estimatedBaselineACostUsd.toFixed(6));
    out.escalationCostUsdToday = Number(out.escalationCostUsdToday.toFixed(6));
    if (errors.length > 0) {
      out.estimateErrorMinPct = Math.min(...errors);
      out.estimateErrorMaxPct = Math.max(...errors);
      out.estimateErrorSampleCount = errors.length;
    }
    return out;
  }

  formatSavingsReport(summary: SavingsSummary): string {
    const actualCloudTotal = summary.actualCloudPromptTokens + summary.actualCloudCompletionTokens;
    const simTag = summary.hasSimulatedEntries ? ' [SIMULATED]' : '';
    const usageSourceLabel = summary.hasSimulatedEntries
      ? '*(simulated)*'
      : 'provider-reported usage';
    const errorLine =
      summary.estimateErrorSampleCount > 0
        ? `${summary.estimateErrorMinPct}% to ${summary.estimateErrorMaxPct}% across ${summary.estimateErrorSampleCount} calibrated request(s)`
        : 'Not calibrated yet (no provider-reported usage recorded)';
    return [
      `# Code-Y: Usage & Token Report (Today)${simTag}`,
      '',
      summary.hasSimulatedEntries
        ? '> **[SIMULATED]** Includes simulated replay data. All baseline totals are **estimated**; simulated run counts are **simulated** (do not publish savings percentages from simulated runs).'
        : '> Baseline totals and cost figures below are **estimated** using the model family BPE tokenizer; Cloud usage reflects **provider-reported usage** where available (including expansion calls and escalations).',
      '',
      '## Primary Comparison (Lead: Baseline (b) — Trimmed Context + Provider Caching)',
      `- **Cloud requests today:** ${summary.cloudRequestsToday}`,
      `- **Estimated Baseline (b):** ${summary.estimatedBaselineBTotalTokens.toLocaleString()} tok (\$${summary.estimatedBaselineBCostUsd.toFixed(4)} est.) *(estimated)*`,
      `- **Cloud total (${usageSourceLabel}, incl. expansion & escalation):** ${actualCloudTotal.toLocaleString()} tok (\$${summary.estimatedCloudCostUsdToday.toFixed(4)} est.) — ${summary.actualCloudPromptTokens.toLocaleString()} prompt + ${summary.actualCloudCompletionTokens.toLocaleString()} completion; ${summary.actualCloudCachedTokens.toLocaleString()} cached (${summary.cachedSharePct}% of prompt billed cached)`,
      `- **Token delta vs. Baseline (b):** ${summary.estimatedCloudSavedVsBaselineB.toLocaleString()} tok *(estimated)*`,
      '',
      '## Secondary Reference (Baseline (a) — Naive Whole-File + Full History)',
      `- **Estimated Baseline (a):** ${summary.estimatedBaselineATotalTokens.toLocaleString()} tok (\$${summary.estimatedBaselineACostUsd.toFixed(4)} est.) *(estimated)*`,
      `- **Token delta vs. Baseline (a):** ${summary.estimatedCloudSavedVsBaselineA.toLocaleString()} tok *(estimated)*`,
      '',
      '## Calibration, Overhead & Local Offload',
      `- **Tokenizer estimate error range (est vs. prompt_tokens):** ${errorLine}`,
      `- **On-demand expansion calls:** ${summary.expansionCallsToday} (${summary.expansionTokensToday.toLocaleString()} tok included above)`,
      `- **Cloud escalations:** ${summary.escalationCountToday} (${summary.escalationTokensToday.toLocaleString()} tok, \$${summary.escalationCostUsdToday.toFixed(4)} est.)`,
      `- **Local offload tier:** ${summary.localOffloadedRequestsToday}/${summary.requestCountToday} requests (${summary.offloadRatePct}% offload rate; ${summary.localOffloadedTokensToday.toLocaleString()} local tok)`,
    ].join('\n');
  }

  async getAllEntries(): Promise<UsageLogEntry[]> {
    await this.load();
    return [...this.entries];
  }

  async clearAll(): Promise<void> {
    this.entries = [];
    this.loaded = true;
    await this.save();
  }
}
