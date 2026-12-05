import { ChatMessage } from '../providers/types';
import { TEXT_TOOL_PROTOCOL_FOOTER } from '../tools/toolProtocol';

export interface MentionedFileContext {
  path: string;
  content: string;
}

export interface EditorContextSnapshot {
  activeFilePath?: string;
  activeLanguageId?: string;
  cursorLine?: number;
  totalLines?: number;
  windowStartLine?: number;
  windowEndLine?: number;
  windowedCode?: string;
  selectedText?: string;
  openTabs: string[];
  workspaceFiles: string[];
  mentionedFiles?: MentionedFileContext[];
}

export interface PromptBuildInput {
  userPrompt: string;
  context: EditorContextSnapshot;
  journalSummaryBlock?: string;
  projectNotesBlock?: string;
  terminalOutput?: string;
  history?: ChatMessage[];
  expectEdit?: boolean;
  enableTools?: boolean;
  includeActiveFile?: boolean;
  includeSelection?: boolean;
  includeOpenTabs?: boolean;
  skipWorkspaceFiles?: boolean;
  skipActiveFileContent?: boolean;
  unchangedMentions?: Set<string>;
}

export const WINDOW_RADIUS_LINES = 60; // ~120 lines total around cursor

export const EDIT_FORMAT_RULES_FOOTER = `
When proposing changes to an existing file, respond ONLY with one or more SEARCH/REPLACE blocks matching exact existing lines.
Format:
<<<<<<< SEARCH
exact existing lines
=======
new lines
>>>>>>> REPLACE

Short example:
<<<<<<< SEARCH
function greet() {
  return "hi";
}
=======
// Returns a friendly greeting
function greet() {
  return "hello";
}
>>>>>>> REPLACE

If creating a new file, wrap it as:
<<<NEW_FILE path="relative/path.ext">>>
file contents
<<<END_NEW_FILE>>>
`.trim();

export function extractCursorWindow(
  documentText: string,
  cursorLineZeroBased: number,
  radius = WINDOW_RADIUS_LINES,
): { startLine: number; endLine: number; totalLines: number; text: string } {
  const lines = documentText.replace(/\r\n/g, '\n').split('\n');
  const totalLines = lines.length;
  const clampedCursor = Math.max(0, Math.min(cursorLineZeroBased, totalLines - 1));
  const start = Math.max(0, clampedCursor - radius);
  const end = Math.min(totalLines, clampedCursor + radius + 1);
  return {
    startLine: start + 1,
    endLine: end,
    totalLines,
    text: lines.slice(start, end).join('\n'),
  };
}

/**
 * Builds messages with stable context first (for Ollama prompt-cache reuse)
 * and edit-format rules + example at the VERY END so small models follow them.
 */
export function buildMessages(input: PromptBuildInput): ChatMessage[] {
  const {
    context,
    userPrompt,
    journalSummaryBlock,
    projectNotesBlock,
    terminalOutput,
    history,
    expectEdit = true,
    enableTools = false,
    includeActiveFile = true,
    includeSelection = true,
    includeOpenTabs = true,
    skipWorkspaceFiles = false,
    skipActiveFileContent = false,
    unchangedMentions,
  } = input;

  // Keep system message 100% static across turns so Ollama's KV prefix cache always hits.
  const systemParts: string[] = [
    'You are Code-Y, a fast, precise coding assistant inside VS Code.',
    'Work efficiently: never narrate steps or repeat the prompt. Active file and file list are already attached; never re-read them or generated lock/min/dist files. Batch any needed reads together, edit directly, then summarize in 1-2 sentences.',
  ];

  if (projectNotesBlock) {
    systemParts.push(projectNotesBlock);
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: systemParts.join('\n\n') },
  ];

  if (history && history.length > 0) {
    messages.push(...history.slice(-4));
  }

  const userParts: string[] = [];

  if (context.workspaceFiles.length > 0 && !skipWorkspaceFiles) {
    userParts.push(`Workspace files:\n${context.workspaceFiles.slice(0, 40).join('\n')}`);
  } else if (skipWorkspaceFiles) {
    userParts.push(`Workspace files: [unchanged (${context.workspaceFiles.length} files) in session memory]`);
  }

  if (journalSummaryBlock) {
    userParts.push(journalSummaryBlock);
  }

  if (includeOpenTabs && context.openTabs.length > 0) {
    userParts.push(`Open tabs:\n${context.openTabs.join('\n')}`);
  }

  if (includeActiveFile && context.activeFilePath && context.windowedCode !== undefined) {
    if (skipActiveFileContent) {
      userParts.push(
        `Active file: ${context.activeFilePath} (cursor line ${context.cursorLine}; lines ${context.windowStartLine}-${context.windowEndLine} unchanged in session memory).`,
      );
    } else {
      userParts.push(
        `Active file: ${context.activeFilePath} (${context.activeLanguageId ?? 'text'}), cursor at line ${context.cursorLine} (showing lines ${context.windowStartLine}-${context.windowEndLine} of ${context.totalLines}):\n\`\`\`${context.activeLanguageId ?? ''}\n${context.windowedCode}\n\`\`\``,
      );
    }
  }

  if (includeSelection && context.selectedText) {
    userParts.push(`Selected text:\n\`\`\`\n${context.selectedText}\n\`\`\``);
  }

  if (context.mentionedFiles && context.mentionedFiles.length > 0) {
    for (const mf of context.mentionedFiles) {
      if (unchangedMentions?.has(mf.path)) {
        userParts.push(`Referenced file ${mf.path}: [unchanged in session memory]`);
      } else {
        userParts.push(`Referenced file ${mf.path}:\n\`\`\`\n${mf.content}\n\`\`\``);
      }
    }
  }

  if (terminalOutput) {
    userParts.push(`Failing terminal output:\n\`\`\`\n${terminalOutput}\n\`\`\``);
  }

  userParts.push(`Task:\n${userPrompt}`);

  if (expectEdit) {
    userParts.push(EDIT_FORMAT_RULES_FOOTER);
  }

  if (enableTools) {
    userParts.push(TEXT_TOOL_PROTOCOL_FOOTER);
  }

  messages.push({ role: 'user', content: userParts.join('\n\n') });
  return messages;
}
