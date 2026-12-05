export interface SearchReplaceBlock {
  filePath?: string;
  search: string;
  replace: string;
}

export interface CodeBlock {
  lang: string;
  code: string;
}

export interface ProposedFile {
  path: string;
  content: string;
}

export interface ParsedResponse {
  editBlocks: SearchReplaceBlock[];
  codeBlocks: CodeBlock[];
  proposedFiles: ProposedFile[];
}

const SEARCH_MARKER = /^<<<<<<<\s*SEARCH\s*$/;
const DIVIDER_MARKER = /^=======\s*$/;
const REPLACE_MARKER = /^>>>>>>>\s*REPLACE\s*$/;

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

/**
 * Extracts SEARCH/REPLACE edit blocks and fallback fenced code blocks from an LLM reply.
 */
export function parseModelResponse(rawText: string): ParsedResponse {
  const text = normalizeLineEndings(rawText);
  const lines = text.split('\n');
  const editBlocks: SearchReplaceBlock[] = [];

  let i = 0;
  while (i < lines.length) {
    if (!SEARCH_MARKER.test(lines[i].trimEnd())) {
      i++;
      continue;
    }

    // Look one line above for an optional file hint like "File: src/foo.ts" or "`src/foo.ts`"
    let filePath: string | undefined;
    if (i > 0) {
      const prev = lines[i - 1].trim();
      const fileMatch = prev.match(/^(?:File:\s*)?`?([^\s`]+\.[A-Za-z0-9_-]+)`?:?$/i);
      if (fileMatch && !prev.startsWith('```')) {
        filePath = fileMatch[1];
      }
    }

    i++;
    const searchLines: string[] = [];
    let foundDivider = false;
    while (i < lines.length) {
      if (DIVIDER_MARKER.test(lines[i].trimEnd())) {
        foundDivider = true;
        i++;
        break;
      }
      searchLines.push(lines[i]);
      i++;
    }

    if (!foundDivider) {
      break;
    }

    const replaceLines: string[] = [];
    let foundReplaceEnd = false;
    while (i < lines.length) {
      if (REPLACE_MARKER.test(lines[i].trimEnd())) {
        foundReplaceEnd = true;
        i++;
        break;
      }
      replaceLines.push(lines[i]);
      i++;
    }

    if (!foundReplaceEnd) {
      break;
    }

    editBlocks.push({
      filePath,
      search: searchLines.join('\n'),
      replace: replaceLines.join('\n'),
    });
  }

  const codeBlocks: CodeBlock[] = [];
  const fenceRegex = /```([A-Za-z0-9_-]*)\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(text)) !== null) {
    const code = match[2].replace(/\n$/, '');
    // Skip fenced blocks that solely wrap a SEARCH/REPLACE block
    if (code.includes('<<<<<<< SEARCH') && code.includes('>>>>>>> REPLACE')) {
      continue;
    }
    codeBlocks.push({
      lang: match[1] || 'text',
      code,
    });
  }

  const proposedFiles: ProposedFile[] = [];
  const newFileRegex = /<<<NEW_FILE\s+path="([^"]+)">>>\n([\s\S]*?)<<<END_NEW_FILE>>>/g;
  let fileMatch: RegExpExecArray | null;
  while ((fileMatch = newFileRegex.exec(text)) !== null) {
    const relPath = fileMatch[1].trim();
    if (relPath) {
      proposedFiles.push({
        path: relPath,
        content: fileMatch[2].replace(/\n$/, '') + '\n',
      });
    }
  }

  return { editBlocks, codeBlocks, proposedFiles };
}
