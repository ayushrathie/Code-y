import { parseStructuredJsonEditResponse } from '../edits/editGrammar';
import { applySearchReplaceBlocks } from '../edits/matcher';
import { parseModelResponse, ParsedResponse } from '../edits/parser';

export type TaskKind = 'edit' | 'explain' | 'commit' | 'new_file' | 'debug';

export type ValidationFailureReason =
  | 'empty_response'
  | 'no_parseable_edit'
  | 'edit_mismatch'
  | 'syntax_error_after_apply'
  | 'user_rejected';

export interface ReplyValidationResult {
  valid: boolean;
  reason?: ValidationFailureReason;
  detail?: string;
  parsed: ParsedResponse;
}

const EXPLICIT_EDIT_VERB_RE =
  /\b(add|fix|change|update|edit|modify|refactor|replace|remove|delete|rename|create|implement|write|insert|wrap|convert|migrate|apply|build|make)\b/i;

const ADVISORY_ONLY_RE =
  /\b(explain this|explain the|commit message|suggest|recommend|advise|audit|what\s+(?:can|should)\s+(?:we|i))\b/i;

const NON_EDIT_LEAD_RE =
  /^\s*(explain|what\s+(?:does|is|are|can|should)|why\s+(?:does|is|are)|how\s+(?:does|do|is|are|can)|summarize|describe|review|inspect|audit|check\s+out|compare|find|where\s+is|list|tell\s+me|show\s+me)\b/i;

const NEW_FILE_PATTERNS = [
  /\b(create|new|generate)\s+(a\s+)?(new\s+)?file\b/i,
];

export function classifyTaskKind(prompt: string, isDebug = false): TaskKind {
  if (isDebug) {
    return 'debug';
  }
  if (/\bcommit\s+message\b/i.test(prompt)) {
    return 'commit';
  }
  if (NEW_FILE_PATTERNS.some((re) => re.test(prompt))) {
    return 'new_file';
  }
  const hasExplicitEdit = EXPLICIT_EDIT_VERB_RE.test(prompt);
  if (ADVISORY_ONLY_RE.test(prompt)) {
    return 'explain';
  }
  if (NON_EDIT_LEAD_RE.test(prompt) && !hasExplicitEdit) {
    return 'explain';
  }
  if (prompt.trim().endsWith('?') && !hasExplicitEdit) {
    return 'explain';
  }
  return 'edit';
}

export function validateLocalReply(params: {
  replyText: string;
  taskKind: TaskKind;
  documentText?: string;
  cursorLine?: number;
  structuredJson?: boolean;
}): ReplyValidationResult {
  const { replyText, taskKind, documentText, cursorLine, structuredJson } = params;
  const parsed = parseModelResponse(replyText);

  if (!replyText.trim()) {
    return {
      valid: false,
      reason: 'empty_response',
      detail: 'Model returned an empty reply.',
      parsed,
    };
  }

  if (taskKind === 'explain' || taskKind === 'commit') {
    return { valid: true, parsed };
  }

  if (structuredJson || (parsed.editBlocks.length === 0 && parsed.codeBlocks.length === 0 && replyText.trim().startsWith('{'))) {
    const jsonParsed = parseStructuredJsonEditResponse(replyText);
    if (!jsonParsed.parseError) {
      const meaningfulEdits = jsonParsed.editBlocks.filter((b) => b.search !== b.replace);
      if (meaningfulEdits.length > 0) {
        parsed.editBlocks = meaningfulEdits;
      } else if (jsonParsed.noChangeReason) {
        return { valid: true, parsed };
      } else if (jsonParsed.editBlocks.length > 0 && !jsonParsed.noChangeReason) {
        parsed.editBlocks = jsonParsed.editBlocks;
      }
    }
    // If structured JSON failed to parse, fall through to free-form SEARCH/REPLACE or code blocks.
  }

  if (/^NO_CHANGE:\s*.+$/im.test(replyText.trim())) {
    return { valid: true, parsed };
  }

  if (parsed.editBlocks.length > 0) {
    if (documentText !== undefined) {
      const check = applySearchReplaceBlocks(documentText, parsed.editBlocks, cursorLine);
      if (!check.ok) {
        return {
          valid: false,
          reason: 'edit_mismatch',
          detail: check.error ?? 'SEARCH/REPLACE block did not match target document.',
          parsed,
        };
      }
    }
    return { valid: true, parsed };
  }

  // Allow code block fallback for "Insert at cursor" or <<<NEW_FILE>>> proposals
  if (parsed.codeBlocks.length > 0 || /<<<NEW_FILE\s+path="[^"]+">>>/i.test(replyText)) {
    return { valid: true, parsed };
  }

  return {
    valid: false,
    reason: 'no_parseable_edit',
    detail: 'Reply contained neither SEARCH/REPLACE edit blocks nor code blocks.',
    parsed,
  };
}
