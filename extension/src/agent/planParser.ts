export type AgentPlanStepStatus = 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped';

export interface AgentPlanStep {
  title: string;
  status: AgentPlanStepStatus;
}

const VALID_STATUSES = new Set<AgentPlanStepStatus>([
  'pending',
  'in_progress',
  'done',
  'failed',
  'skipped',
]);

/**
 * Extracts plan checklist items ONLY from the model's own assistant turn text or
 * explicit `update_plan` tool calls (never from file contents or tool outputs).
 */
export function extractPlanFromModelTurn(params: {
  modelReplyText?: string;
  planToolArgs?: Array<{ steps?: unknown }>;
}): AgentPlanStep[] | undefined {
  if (params.planToolArgs && params.planToolArgs.length > 0) {
    const latest = params.planToolArgs[params.planToolArgs.length - 1];
    if (Array.isArray(latest.steps)) {
      const normalized: AgentPlanStep[] = [];
      for (const raw of latest.steps.slice(0, 10)) {
        if (!raw || typeof raw !== 'object') continue;
        const obj = raw as Record<string, unknown>;
        const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 120) : '';
        const status = VALID_STATUSES.has(obj.status as AgentPlanStepStatus)
          ? (obj.status as AgentPlanStepStatus)
          : 'pending';
        if (title) {
          normalized.push({ title, status });
        }
      }
      if (normalized.length > 0) {
        return normalized;
      }
    }
  }

  const text = (params.modelReplyText ?? '').trim();
  if (!text) {
    return undefined;
  }

  const lines = text.split('\n');
  const planHeaderIdx = lines.findIndex((l) => /^\s*(?:#{1,3}\s*)?plan\s*:?\s*$/i.test(l));
  if (planHeaderIdx === -1) {
    return undefined;
  }

  const steps: AgentPlanStep[] = [];
  for (let i = planHeaderIdx + 1; i < lines.length && steps.length < 10; i++) {
    const line = lines[i].trim();
    if (!line) {
      if (steps.length > 0) break;
      continue;
    }
    if (line.startsWith('```') || line.startsWith('<<<<<<<')) {
      break;
    }
    const checkbox = line.match(/^(?:[-*]|\d+\.)\s+\[([ xX~!-])\]\s+(.+)$/);
    if (checkbox) {
      const mark = checkbox[1].toLowerCase();
      const status: AgentPlanStepStatus =
        mark === 'x'
          ? 'done'
          : mark === '~'
            ? 'in_progress'
            : mark === '!'
              ? 'failed'
              : mark === '-'
                ? 'skipped'
                : 'pending';
      steps.push({ title: checkbox[2].trim().slice(0, 120), status });
      continue;
    }
    const bullet = line.match(/^(?:[-*]|\d+\.)\s+(.+)$/);
    if (bullet) {
      steps.push({ title: bullet[1].trim().slice(0, 120), status: 'pending' });
      continue;
    }
    break;
  }

  return steps.length > 0 ? steps : undefined;
}
