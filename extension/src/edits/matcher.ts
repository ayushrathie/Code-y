import { normalizeLineEndings, SearchReplaceBlock } from './parser';

export type MatchStrategy = 'exact' | 'trimmed' | 'indent-insensitive';

export interface MatchResult {
  startLine: number;
  endLine: number; // exclusive
  strategy: MatchStrategy;
  replacementLines: string[];
}

export interface ApplyBlocksResult {
  ok: boolean;
  updatedText: string;
  appliedStrategies: MatchStrategy[];
  error?: string;
}

function getLeadingWhitespace(line: string): string {
  const m = line.match(/^[ \t]*/);
  return m ? m[0] : '';
}

function stripEmptyEdgeLines(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') {
    start++;
  }
  while (end > start && lines[end - 1].trim() === '') {
    end--;
  }
  return lines.slice(start, end);
}

function reindentReplacement(
  docMatchedLines: string[],
  searchLines: string[],
  replaceLines: string[],
): string[] {
  const firstDocNonEmpty = docMatchedLines.find((l) => l.trim().length > 0);
  const firstSearchNonEmpty = searchLines.find((l) => l.trim().length > 0);
  if (firstDocNonEmpty === undefined || firstSearchNonEmpty === undefined) {
    return replaceLines;
  }

  const docIndent = getLeadingWhitespace(firstDocNonEmpty);
  const searchIndent = getLeadingWhitespace(firstSearchNonEmpty);
  if (docIndent === searchIndent) {
    return replaceLines;
  }

  return replaceLines.map((line) => {
    if (line.trim().length === 0) {
      return '';
    }
    if (searchIndent.length > 0 && line.startsWith(searchIndent)) {
      return docIndent + line.slice(searchIndent.length);
    }
    if (searchIndent.length === 0) {
      return docIndent + line;
    }
    return line;
  });
}

function findMatches(
  docLines: string[],
  searchLines: string[],
  predicate: (docLine: string, searchLine: string) => boolean,
): number[] {
  if (searchLines.length === 0 || searchLines.length > docLines.length) {
    return [];
  }

  const indices: number[] = [];
  const limit = docLines.length - searchLines.length;
  for (let i = 0; i <= limit; i++) {
    let matched = true;
    for (let j = 0; j < searchLines.length; j++) {
      if (!predicate(docLines[i + j], searchLines[j])) {
        matched = false;
        break;
      }
    }
    if (matched) {
      indices.push(i);
    }
  }
  return indices;
}

function pickClosestIndex(indices: number[], hintLine?: number): number {
  if (indices.length === 1 || hintLine === undefined) {
    return indices[0];
  }
  let best = indices[0];
  let bestDistance = Math.abs(indices[0] - hintLine);
  for (let i = 1; i < indices.length; i++) {
    const dist = Math.abs(indices[i] - hintLine);
    if (dist < bestDistance) {
      best = indices[i];
      bestDistance = dist;
    }
  }
  return best;
}

/**
 * Forgiving line-based matcher for SEARCH/REPLACE blocks:
 * 1) Exact line-by-line match
 * 2) Trimmed match (trims trailing whitespace per line and ignores blank edge lines in SEARCH)
 * 3) Line-by-line match ignoring leading/trailing indentation (re-indents replacement to match target)
 */
export function matchSearchBlock(
  documentText: string,
  block: SearchReplaceBlock,
  hintLine?: number,
): MatchResult | null {
  const docLines = normalizeLineEndings(documentText).split('\n');
  const rawSearchLines = normalizeLineEndings(block.search).split('\n');
  const rawReplaceLines = normalizeLineEndings(block.replace).split('\n');

  if (rawSearchLines.every((l) => l.trim() === '')) {
    return null;
  }

  // Tier 1: Exact match
  const exactHits = findMatches(docLines, rawSearchLines, (a, b) => a === b);
  if (exactHits.length > 0) {
    const startLine = pickClosestIndex(exactHits, hintLine);
    return {
      startLine,
      endLine: startLine + rawSearchLines.length,
      strategy: 'exact',
      replacementLines: rawReplaceLines,
    };
  }

  // Tier 2: Trimmed match (trailing whitespace per line & empty edge lines stripped from SEARCH)
  const trimmedSearch = stripEmptyEdgeLines(rawSearchLines);
  const trimmedHits = findMatches(
    docLines,
    trimmedSearch,
    (a, b) => a.trimEnd() === b.trimEnd(),
  );
  if (trimmedHits.length > 0) {
    const startLine = pickClosestIndex(trimmedHits, hintLine);
    return {
      startLine,
      endLine: startLine + trimmedSearch.length,
      strategy: 'trimmed',
      replacementLines: rawReplaceLines,
    };
  }

  // Tier 3: Line-by-line indentation-insensitive match
  const indentHits = findMatches(
    docLines,
    trimmedSearch,
    (a, b) => a.trim() === b.trim(),
  );
  if (indentHits.length > 0) {
    const startLine = pickClosestIndex(indentHits, hintLine);
    const endLine = startLine + trimmedSearch.length;
    const matchedDocSlice = docLines.slice(startLine, endLine);
    return {
      startLine,
      endLine,
      strategy: 'indent-insensitive',
      replacementLines: reindentReplacement(matchedDocSlice, trimmedSearch, rawReplaceLines),
    };
  }

  return null;
}

export function applySearchReplaceBlocks(
  documentText: string,
  blocks: SearchReplaceBlock[],
  hintLine?: number,
): ApplyBlocksResult {
  if (blocks.length === 0) {
    return {
      ok: false,
      updatedText: documentText,
      appliedStrategies: [],
      error: 'No SEARCH/REPLACE edit blocks found.',
    };
  }

  const lineEnding = documentText.includes('\r\n') ? '\r\n' : '\n';
  let currentLines = normalizeLineEndings(documentText).split('\n');
  const strategies: MatchStrategy[] = [];

  for (let idx = 0; idx < blocks.length; idx++) {
    const currentText = currentLines.join('\n');
    const match = matchSearchBlock(currentText, blocks[idx], hintLine);
    if (!match) {
      return {
        ok: false,
        updatedText: documentText,
        appliedStrategies: strategies,
        error: `Edit block #${idx + 1} did not match any lines in the document.`,
      };
    }

    currentLines = [
      ...currentLines.slice(0, match.startLine),
      ...match.replacementLines,
      ...currentLines.slice(match.endLine),
    ];
    strategies.push(match.strategy);
  }

  return {
    ok: true,
    updatedText: currentLines.join(lineEnding),
    appliedStrategies: strategies,
  };
}
