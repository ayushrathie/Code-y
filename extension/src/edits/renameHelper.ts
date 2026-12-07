export interface ParsedRenameRequest {
  fromName: string;
  toName: string;
}

export interface DocumentPosition {
  line: number;
  character: number;
}

const RENAME_PROMPT_RE =
  /^\s*(?:please\s+)?rename\s+(?:(?:the|a)\s+)?(?:(?:variable|const|let|var|function|fn|method|class|interface|type|parameter|param|identifier|symbol)\s+)?[`'"]?([A-Za-z_$][A-Za-z0-9_$]*)[`'"]?\s+(?:to|into|as)\s+[`'"]?([A-Za-z_$][A-Za-z0-9_$]*)[`'"]?(?:\s+(?:in\s+(?:this|the)\s+file|across\s+files|everywhere))?[.!?]?\s*$/i;

/**
 * Parses direct symbol rename prompts like "rename variable X to Y".
 */
export function parseRenameRequest(prompt: string): ParsedRenameRequest | undefined {
  const m = prompt.trim().match(RENAME_PROMPT_RE);
  if (!m) {
    return undefined;
  }
  const fromName = m[1];
  const toName = m[2];
  if (!fromName || !toName || fromName === toName) {
    return undefined;
  }
  return { fromName, toName };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Finds whole-word identifier positions in a document, ordered nearest to `preferredLine`.
 */
export function findSymbolPositionsInDocument(
  documentText: string,
  symbolName: string,
  preferredLine = 0,
): DocumentPosition[] {
  const lines = documentText.replace(/\r\n/g, '\n').split('\n');
  const wordRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(symbolName)}(?![A-Za-z0-9_$])`, 'g');
  const positions: DocumentPosition[] = [];

  for (let line = 0; line < lines.length; line++) {
    const text = lines[line];
    wordRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = wordRe.exec(text)) !== null) {
      positions.push({ line, character: m.index });
    }
  }

  positions.sort(
    (a, b) =>
      Math.abs(a.line - preferredLine) - Math.abs(b.line - preferredLine) ||
      a.line - b.line ||
      a.character - b.character,
  );
  return positions;
}
