import { TaskKind } from '../router/validator';
import { SearchReplaceBlock } from './parser';

/**
 * Enables GBNF edit grammar strictly on edit-intent requests so chat/explain/commit
 * responses remain natural free-form text.
 */
export function isEditIntentRequest(taskKind: TaskKind, prompt: string): boolean {
  if (taskKind === 'explain' || taskKind === 'commit') {
    return false;
  }
  if (
    /^\s*(explain|summarize|describe|review|what\s+does|why\s+does|how\s+does)\b/i.test(prompt) ||
    /\b(suggest|recommend|advise|check\s+out|inspect|audit|what\s+(can|should)\s+we)\b/i.test(prompt)
  ) {
    return false;
  }
  return taskKind === 'edit' || taskKind === 'new_file' || taskKind === 'debug';
}

/**
 * GBNF grammar constraining replies to valid SEARCH/REPLACE blocks, NEW_FILE blocks,
 * or an explicit `NO_CHANGE: <reason>` line.
 */
export function buildEditResponseGrammar(): string {
  return [
    'root ::= search-replace-list | new-file-list | no-change',
    'search-replace-list ::= search-replace-block ("\\n" search-replace-block)* "\\n"?',
    'search-replace-block ::= file-header? "<<<<<<< SEARCH\\n" body-lines "=======\\n" body-lines ">>>>>>> REPLACE"',
    'file-header ::= "File: " [^\\n]+ "\\n"',
    'new-file-list ::= new-file-block ("\\n" new-file-block)* "\\n"?',
    'new-file-block ::= "<<<NEW_FILE path=\\"" [^\\n"]+ "\\">>>\\n" body-lines "<<<END_NEW_FILE>>>"',
    'no-change ::= "NO_CHANGE: " [^\\n]+ "\\n"?',
    'body-lines ::= (safe-line "\\n")*',
    'safe-line ::= "" | [^<=>\\n] [^\\n]* | "<" ([^<\\n] [^\\n]* | "<" ([^<\\n] [^\\n]*)?)? | "=" ([^=\\n] [^\\n]* | "=" ([^=\\n] [^\\n]* | "=" ([^=\\n] [^\\n]*)?)?)? | ">" ([^>\\n] [^\\n]* | ">" ([^>\\n] [^\\n]*)?)?',
  ].join('\n');
}

/**
 * Structured JSON Schema for Ollama's `/api/chat` `format` parameter, producing
 * deterministic SEARCH/REPLACE blocks or `noChangeReason`.
 */
export const SEARCH_REPLACE_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    edits: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          filePath: { type: 'string' },
          search: { type: 'string' },
          replace: { type: 'string' },
        },
        required: ['search', 'replace'],
        additionalProperties: false,
      },
    },
    noChangeReason: { type: 'string' },
  },
  required: ['edits'],
  additionalProperties: false,
};

export function parseStructuredJsonEditResponse(rawText: string): {
  editBlocks: SearchReplaceBlock[];
  noChangeReason?: string;
  parseError?: string;
} {
  try {
    const parsed = JSON.parse(rawText.trim()) as {
      edits?: Array<{ filePath?: unknown; search?: unknown; replace?: unknown }>;
      noChangeReason?: unknown;
    };
    const noChangeReason =
      typeof parsed.noChangeReason === 'string' && parsed.noChangeReason.trim()
        ? parsed.noChangeReason.trim()
        : undefined;
    const rawEdits = Array.isArray(parsed.edits) ? parsed.edits : [];
    const editBlocks: SearchReplaceBlock[] = [];
    for (const item of rawEdits) {
      if (item && typeof item.search === 'string' && typeof item.replace === 'string' && item.search.length > 0) {
        editBlocks.push({
          filePath: typeof item.filePath === 'string' && item.filePath.trim() ? item.filePath.trim() : undefined,
          search: item.search,
          replace: item.replace,
        });
      }
    }
    return { editBlocks, noChangeReason };
  } catch (err) {
    return {
      editBlocks: [],
      parseError: err instanceof Error ? err.message : 'Invalid JSON',
    };
  }
}

export function findNewDiagnosticErrors(beforeMessages: string[], afterMessages: string[]): string[] {
  const beforeCounts = new Map<string, number>();
  for (const msg of beforeMessages) {
    beforeCounts.set(msg, (beforeCounts.get(msg) ?? 0) + 1);
  }
  const added: string[] = [];
  for (const msg of afterMessages) {
    const left = beforeCounts.get(msg) ?? 0;
    if (left > 0) {
      beforeCounts.set(msg, left - 1);
    } else {
      added.push(msg);
    }
  }
  return added;
}

/**
 * Detects `NO_CHANGE: <reason>` or incomplete edit output truncated by token limits.
 */
export function inspectEditCompletion(
  rawText: string,
  doneReason?: string,
): { noChangeReason?: string; truncated: boolean } {
  const trimmed = rawText.trim();
  const noChangeMatch = trimmed.match(/^NO_CHANGE:\s*(.+)$/i);
  if (noChangeMatch) {
    return { noChangeReason: noChangeMatch[1].trim(), truncated: false };
  }

  if (trimmed.startsWith('{')) {
    const jsonRes = parseStructuredJsonEditResponse(trimmed);
    if (!jsonRes.parseError) {
      return {
        noChangeReason: jsonRes.noChangeReason,
        truncated: doneReason === 'length',
      };
    }
    return {
      truncated: doneReason === 'length' || jsonRes.editBlocks.length === 0,
    };
  }

  const hasOpenSearch = /<<<<<<<\s*SEARCH/i.test(trimmed);
  const hasCloseReplace = />>>>>>>\s*REPLACE/i.test(trimmed);
  const hasOpenNewFile = /<<<NEW_FILE\s+path=/i.test(trimmed);
  const hasCloseNewFile = /<<<END_NEW_FILE>>>/i.test(trimmed);

  const unclosed =
    (hasOpenSearch && !hasCloseReplace) ||
    (hasOpenNewFile && !hasCloseNewFile);

  return {
    truncated: doneReason === 'length' || unclosed,
  };
}
