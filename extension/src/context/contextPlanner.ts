import * as path from 'node:path';
import { isSensitiveRelativePath } from '../tools/permissions';
import { countTextTokensExact } from './tokenizer';

export type PlannerTaskClass = 'explain' | 'small_edit' | 'multi_file' | 'debug';

export interface ContextBudgetPlan {
  taskClass: PlannerTaskClass;
  inputTokenBudget: number;
  maxOutputTokens: number;
  windowRadiusLines: number;
  maxRelatedFiles: number;
}

export interface ScoredContextCandidate {
  path: string;
  content: string;
  score: number;
  reason: string;
}

export interface PlannedContextSelection {
  plan: ContextBudgetPlan;
  activeWindow: {
    startLine: number;
    endLine: number;
    totalLines: number;
    text: string;
    headerLines?: string;
  };
  includedFiles: ScoredContextCandidate[];
  omittedCandidatePaths: string[];
  estimatedInputTokens: number;
}

const SKIP_GENERATED_RE =
  /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|output\.css|.*\.min\.(?:js|css)|dist\/.+|dist-test\/.+)$/i;

/**
 * Classifies a prompt into one of the four Token Saver input/output budget classes.
 *
 * Future Stage (b/c) invariants recorded by design (not implemented in Stage a):
 * - Session dedupe must reference only ranges still present in retained history and re-send in full at epoch boundaries.
 * - History compaction must run in the background off the critical path (no synchronous timeout blocking cloud calls).
 * - Exact response cache keys must hash only the files actually included in the prompt.
 */
export function classifyPlannerTask(params: {
  prompt: string;
  isDebug?: boolean;
  mentionedFilesCount?: number;
  hasTerminalOutput?: boolean;
}): ContextBudgetPlan {
  const { prompt, isDebug, mentionedFilesCount = 0, hasTerminalOutput } = params;
  const trimmed = prompt.trim();

  if (
    isDebug ||
    hasTerminalOutput ||
    /\b(stack\s*trace|traceback|exception|TypeError|ReferenceError|SyntaxError|failing\s+test|debug|why\s+is\s+.+\s+failing)\b/i.test(
      trimmed,
    )
  ) {
    return {
      taskClass: 'debug',
      inputTokenBudget: 4000,
      maxOutputTokens: 768,
      windowRadiusLines: 65,
      maxRelatedFiles: 3,
    };
  }

  if (
    mentionedFilesCount > 1 ||
    /\b(across\s+all\s+files|multi-?file|refactor\s+.+\s+across|caller|callers|all\s+references|update\s+both|connect\s+.+\s+to)\b/i.test(
      trimmed,
    )
  ) {
    return {
      taskClass: 'multi_file',
      inputTokenBudget: 5600,
      maxOutputTokens: 1200,
      windowRadiusLines: 65,
      maxRelatedFiles: 4,
    };
  }

  if (
    /^\s*(explain|summarize|describe|review|what\s+does|why\s+does|how\s+does)\b/i.test(trimmed)
  ) {
    return {
      taskClass: 'explain',
      inputTokenBudget: 1800,
      maxOutputTokens: 512,
      windowRadiusLines: 45,
      maxRelatedFiles: 1,
    };
  }

  return {
    taskClass: 'small_edit',
    inputTokenBudget: 2400,
    maxOutputTokens: 450,
    windowRadiusLines: 50,
    maxRelatedFiles: 2,
  };
}

export function estimateApproxTokens(text: string, modelId = 'gpt-4o-mini'): number {
  return Math.max(1, countTextTokensExact(text, modelId).tokens);
}

/**
 * Extracts a symbol-aware window around `cursorLineZeroBased`, preserving top import/package
 * lines and expanding to cover the enclosing function/class when within budget.
 */
export function buildSymbolAwareWindow(
  documentText: string,
  cursorLineZeroBased: number,
  radiusLines = 50,
): { startLine: number; endLine: number; totalLines: number; text: string; headerLines?: string } {
  const lines = documentText.replace(/\r\n/g, '\n').split('\n');
  const totalLines = lines.length;
  const cursor = Math.max(0, Math.min(cursorLineZeroBased, totalLines - 1));

  const declStartRe =
    /^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|def|func|fn)\b/;
  let start = Math.max(0, cursor - radiusLines);
  let end = Math.min(totalLines, cursor + radiusLines + 1);

  // Pull start upward slightly if the enclosing declaration starts just above the radius window
  for (let i = cursor; i >= Math.max(0, cursor - Math.round(radiusLines * 1.4)); i--) {
    if (declStartRe.test(lines[i])) {
      start = Math.min(start, i);
      break;
    }
  }

  // Collect leading import/header lines when the window starts further down the file
  let headerLines: string | undefined;
  if (start > 3) {
    const headerCandidates: string[] = [];
    for (let i = 0; i < Math.min(start, 24); i++) {
      if (/^\s*(?:import|from\s+\S+\s+import|const\s+\S+\s*=\s*require|package|use\s+|#include)/.test(lines[i])) {
        headerCandidates.push(lines[i]);
      }
    }
    if (headerCandidates.length > 0) {
      headerLines = headerCandidates.join('\n');
    }
  }

  return {
    startLine: start + 1,
    endLine: end,
    totalLines,
    text: lines.slice(start, end).join('\n'),
    headerLines,
  };
}

function extractQueryTerms(text: string): string[] {
  const tokens = text
    .split(/[^A-Za-z0-9_]+/)
    .flatMap((tok) => tok.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[\s_]+/))
    .map((t) => t.toLowerCase())
    .filter((t) => t.length >= 3);
  return Array.from(new Set(tokens));
}

function extractRelativeImportTargets(code: string, currentRelPath: string): Set<string> {
  const targets = new Set<string>();
  const dir = path.posix.dirname(currentRelPath.replace(/\\/g, '/'));
  const importRe = /(?:from\s+|require\s*\(\s*|import\s*\(\s*)['"](\.[^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(code)) !== null) {
    const joined = path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, m[1]));
    targets.add(joined);
  }
  return targets;
}

/**
 * Selects related workspace files using Stage (a) filename + symbol/import scoring ONLY
 * (no embeddings), strictly honoring deny rules across every retrieval path.
 */
export function selectContextByRelevance(params: {
  prompt: string;
  activeFilePath?: string;
  activeFileContent?: string;
  cursorLineZeroBased?: number;
  openTabs: string[];
  files: Array<{ path: string; content: string }>;
  explicitMentions?: string[];
  plan: ContextBudgetPlan;
}): PlannedContextSelection {
  const {
    prompt,
    activeFilePath,
    activeFileContent = '',
    cursorLineZeroBased = 0,
    openTabs,
    files,
    explicitMentions = [],
    plan,
  } = params;

  const activeWindow = buildSymbolAwareWindow(
    activeFileContent,
    cursorLineZeroBased,
    plan.windowRadiusLines,
  );
  let remainingTokens = Math.max(
    400,
    plan.inputTokenBudget - estimateApproxTokens(activeWindow.text) - estimateApproxTokens(prompt),
  );

  const queryTerms = extractQueryTerms(prompt);
  const explicitSet = new Set(explicitMentions.map((p) => p.replace(/\\/g, '/')));
  const openSet = new Set(openTabs.map((p) => p.replace(/\\/g, '/')));
  const importTargets = activeFilePath
    ? extractRelativeImportTargets(activeFileContent, activeFilePath)
    : new Set<string>();

  const candidates: ScoredContextCandidate[] = [];

  for (const f of files) {
    const normPath = f.path.replace(/\\/g, '/');
    if (normPath === activeFilePath?.replace(/\\/g, '/')) {
      continue;
    }
    if (isSensitiveRelativePath(normPath) || SKIP_GENERATED_RE.test(normPath)) {
      continue;
    }

    let score = 0;
    const reasons: string[] = [];
    const lowerPath = normPath.toLowerCase();
    const baseNoExt = path.posix.basename(lowerPath, path.posix.extname(lowerPath));

    if (explicitSet.has(normPath)) {
      score += 120;
      reasons.push('mentioned');
    }

    const noExtNorm = normPath.replace(/\.[^.]+$/, '');
    if (importTargets.has(normPath) || importTargets.has(noExtNorm)) {
      score += 65;
      reasons.push('imported');
    }

    if (openSet.has(normPath)) {
      score += 20;
      reasons.push('open_tab');
    }

    for (const term of queryTerms) {
      if (baseNoExt === term) {
        score += 40;
        reasons.push(`filename:${term}`);
      } else if (lowerPath.includes(term)) {
        score += 18;
      }
    }

    // Score symbol declarations in the candidate content (first ~160 lines)
    const headSnippet = f.content.split('\n').slice(0, 160).join('\n').toLowerCase();
    let symbolHits = 0;
    for (const term of queryTerms) {
      if (headSnippet.includes(term)) {
        symbolHits++;
      }
    }
    if (symbolHits > 0) {
      score += Math.min(45, symbolHits * 10);
      reasons.push(`symbols:${symbolHits}`);
    }

    if (score > 0 || explicitSet.has(normPath)) {
      candidates.push({
        path: f.path,
        content: f.content,
        score,
        reason: reasons.join(', ') || 'relevance',
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  const includedFiles: ScoredContextCandidate[] = [];
  const omittedCandidatePaths: string[] = [];

  for (const cand of candidates) {
    if (includedFiles.length >= plan.maxRelatedFiles || remainingTokens < 160) {
      omittedCandidatePaths.push(cand.path);
      continue;
    }
    const maxChars = remainingTokens * 4;
    const trimmedContent =
      cand.content.length <= maxChars
        ? cand.content
        : cand.content.slice(0, maxChars) + '\n// ... (use read_file tool for rest of file)';
    const tokCost = estimateApproxTokens(trimmedContent);
    if (tokCost > remainingTokens) {
      omittedCandidatePaths.push(cand.path);
      continue;
    }
    remainingTokens -= tokCost;
    includedFiles.push({ ...cand, content: trimmedContent });
  }

  const estimatedInputTokens =
    estimateApproxTokens(prompt) +
    estimateApproxTokens(activeWindow.text) +
    includedFiles.reduce((s, f) => s + estimateApproxTokens(f.content), 0);

  return {
    plan,
    activeWindow,
    includedFiles,
    omittedCandidatePaths,
    estimatedInputTokens,
  };
}
