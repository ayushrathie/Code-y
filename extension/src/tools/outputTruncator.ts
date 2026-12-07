export interface TruncateToolOutputOptions {
  maxLines?: number;
  maxChars?: number;
  headLines?: number;
  tailLines?: number;
  contextLines?: number;
  maxLineChars?: number;
  workspaceHints?: string[];
}

export interface TruncateToolOutputResult {
  text: string;
  wasTruncated: boolean;
  originalLines: number;
  originalChars: number;
  keptLines: number;
  omittedLines: number;
  omittedChars: number;
}

const SIGNAL_LINE_RE =
  /(?:\berror\b|\bfail(?:ed|ing|ure)?\b|\bexception\b|\btraceback\b|\bfatal\b|\bpanic\b|AssertionError|TypeError|ReferenceError|SyntaxError|\berrno\b|^\s*(?:✖|✘|×|FAIL\b|FAILED\b|--- FAIL:|not ok\b|●\s+))/i;

const SUMMARY_LINE_RE =
  /^\s*(?:ℹ\s*(?:tests|pass|fail)|Tests?:|Test Suites?:|Ran \d+ tests?|FAILED \(|PASS\b|Summary:|\d+\s+passing|\d+\s+failing)/i;

const STACK_FRAME_RE =
  /(?:^\s*at\s+|^\s*File\s+"|(?:\.[A-Za-z0-9]{1,5}):\d+(?::\d+)?)/;

const NON_WORKSPACE_FRAME_RE =
  /(?:node:internal\/|node_modules\/|site-packages\/|\/usr\/lib\/|\(node:)/i;

function isWorkspaceStackFrame(line: string, workspaceHints?: string[]): boolean {
  if (!STACK_FRAME_RE.test(line)) {
    return false;
  }
  if (NON_WORKSPACE_FRAME_RE.test(line)) {
    return false;
  }
  if (workspaceHints && workspaceHints.length > 0) {
    for (const hint of workspaceHints) {
      if (hint && line.includes(hint)) {
        return true;
      }
    }
  }
  return /(?:src\/|app\/|test\/|tests\/|lib\/|dist-test\/|\.[A-Za-z0-9]{1,5}:\d+)/.test(line);
}

function isFailingTestHeader(line: string): boolean {
  return /^\s*(?:✖|✘|×|FAIL\b|FAILED\b|--- FAIL:|not ok\b|●\s+)/i.test(line);
}

function clampSingleLine(line: string, maxLineChars: number): { text: string; omitted: number } {
  if (line.length <= maxLineChars || maxLineChars < 60) {
    return { text: line, omitted: 0 };
  }
  const match = line.match(SIGNAL_LINE_RE);
  if (match && match.index !== undefined && match.index > maxLineChars * 0.5) {
    const headLen = Math.floor(maxLineChars * 0.35);
    const tailBudget = maxLineChars - headLen - 40;
    const matchStart = Math.max(headLen + 1, match.index - Math.floor(tailBudget * 0.3));
    const matchSlice = line.slice(matchStart, matchStart + Math.max(40, tailBudget));
    const omittedBefore = matchStart - headLen;
    const omittedAfter = Math.max(0, line.length - (matchStart + matchSlice.length));
    const text =
      `${line.slice(0, headLen)} [... omitted ${omittedBefore} chars ...] ${matchSlice}` +
      (omittedAfter > 0 ? ` [... omitted ${omittedAfter} chars ...]` : '');
    return { text, omitted: omittedBefore + omittedAfter };
  }
  const headLen = Math.floor(maxLineChars * 0.6);
  const tailLen = Math.max(24, maxLineChars - headLen - 32);
  const omitted = line.length - headLen - tailLen;
  if (omitted <= 0) {
    return { text: line, omitted: 0 };
  }
  return {
    text: `${line.slice(0, headLen)} [... omitted ${omitted} chars in line ...] ${line.slice(line.length - tailLen)}`,
    omitted,
  };
}

/**
 * Truncates long terminal/tool outputs for the variable user section of a prompt:
 * keeps head, tail, signal lines (`error|fail|exception|traceback|fatal`) with context,
 * failing test names, workspace-touching stack frames, and the final summary line,
 * replacing omitted blocks with explicit line/char counts.
 */
export function truncateToolOutput(
  rawOutput: string,
  opts: TruncateToolOutputOptions = {},
): TruncateToolOutputResult {
  const normalized = rawOutput.replace(/\r\n/g, '\n');
  const rawLines = normalized.split('\n');
  const originalLines = rawLines.length;
  const originalChars = normalized.length;

  const maxLines = Math.max(12, opts.maxLines ?? 75);
  const maxChars = Math.max(600, opts.maxChars ?? 4200);
  const headLines = Math.max(3, opts.headLines ?? 14);
  const tailLines = Math.max(4, opts.tailLines ?? 18);
  const contextLines = Math.max(0, opts.contextLines ?? 2);
  const maxLineChars = Math.max(80, opts.maxLineChars ?? 360);

  const longLinesClamped = rawLines.map((l) => clampSingleLine(l, maxLineChars));
  const anyLongLineClamped = longLinesClamped.some((c) => c.omitted > 0);
  const totalClampedChars = longLinesClamped.reduce((s, c) => s + c.text.length + 1, 0);

  if (originalLines <= maxLines && totalClampedChars <= maxChars && !anyLongLineClamped) {
    return {
      text: normalized,
      wasTruncated: false,
      originalLines,
      originalChars,
      keptLines: originalLines,
      omittedLines: 0,
      omittedChars: 0,
    };
  }

  // Always classify raw line content before line clamping so trailing error text is never missed
  const priorityIndices = new Set<number>();
  const contextIndices = new Set<number>();

  // Find last non-empty line (final summary line)
  let lastNonEmpty = originalLines - 1;
  while (lastNonEmpty > 0 && rawLines[lastNonEmpty].trim() === '') {
    lastNonEmpty--;
  }
  priorityIndices.add(lastNonEmpty);

  for (let i = 0; i < Math.min(headLines, originalLines); i++) {
    priorityIndices.add(i);
  }
  for (let i = Math.max(0, originalLines - tailLines); i < originalLines; i++) {
    priorityIndices.add(i);
  }

  for (let i = 0; i < originalLines; i++) {
    const line = rawLines[i];
    const hitSignal = SIGNAL_LINE_RE.test(line);
    const hitSummary = SUMMARY_LINE_RE.test(line);
    const hitFrame = isWorkspaceStackFrame(line, opts.workspaceHints);
    const hitFailName = isFailingTestHeader(line);

    if (hitSignal || hitSummary || hitFrame || hitFailName) {
      priorityIndices.add(i);
      // Look backwards up to 4 lines for preceding failing test header if nearby
      for (let b = Math.max(0, i - 4); b < i; b++) {
        if (isFailingTestHeader(rawLines[b])) {
          priorityIndices.add(b);
        }
      }
      if (hitSignal || hitFailName) {
        for (let c = Math.max(0, i - contextLines); c <= Math.min(originalLines - 1, i + contextLines); c++) {
          contextIndices.add(c);
        }
      }
    }
  }

  // Merge priority + context, trimming context-only lines first if still over maxLines/maxChars
  const selected = new Set<number>([...priorityIndices, ...contextIndices]);

  if (selected.size > maxLines) {
    const sortedCtxOnly = Array.from(contextIndices)
      .filter((idx) => !priorityIndices.has(idx))
      .sort((a, b) => a - b);
    for (const idx of sortedCtxOnly) {
      if (selected.size <= maxLines) break;
      selected.delete(idx);
    }
  }

  // If pure priority signal matches still exceed maxLines (e.g. hundreds of errors),
  // protect head, tail, final summary, workspace stack frames, and first/last errors.
  if (selected.size > maxLines) {
    const protectedSet = new Set<number>();
    protectedSet.add(lastNonEmpty);
    for (let i = 0; i < Math.min(headLines, originalLines); i++) protectedSet.add(i);
    for (let i = Math.max(0, originalLines - tailLines); i < originalLines; i++) protectedSet.add(i);
    for (const idx of selected) {
      if (isWorkspaceStackFrame(rawLines[idx], opts.workspaceHints) || SUMMARY_LINE_RE.test(rawLines[idx]) || isFailingTestHeader(rawLines[idx])) {
        protectedSet.add(idx);
      }
    }
    const middlePriority = Array.from(selected)
      .filter((idx) => !protectedSet.has(idx))
      .sort((a, b) => a - b);
    const remainingSlots = Math.max(0, maxLines - protectedSet.size);
    const half = Math.floor(remainingSlots / 2);
    const keepMiddle = new Set<number>([
      ...middlePriority.slice(0, half),
      ...middlePriority.slice(Math.max(half, middlePriority.length - (remainingSlots - half))),
    ]);
    selected.clear();
    for (const idx of protectedSet) selected.add(idx);
    for (const idx of keepMiddle) selected.add(idx);
  }

  const keptSorted = Array.from(selected).sort((a, b) => a - b);

  // Enforce maxChars by dropping non-protected context/middle lines if needed
  const currentCharsFor = (indices: number[]): number =>
    indices.reduce((sum, idx) => sum + longLinesClamped[idx].text.length + 1, 0);

  if (currentCharsFor(keptSorted) > maxChars) {
    const isEssential = (idx: number) =>
      idx === lastNonEmpty ||
      idx < Math.min(8, headLines) ||
      idx >= originalLines - Math.min(10, tailLines) ||
      isWorkspaceStackFrame(rawLines[idx], opts.workspaceHints) ||
      SUMMARY_LINE_RE.test(rawLines[idx]) ||
      isFailingTestHeader(rawLines[idx]);

    for (let i = keptSorted.length - 1; i >= 0 && currentCharsFor(keptSorted) > maxChars; i--) {
      if (!isEssential(keptSorted[i])) {
        keptSorted.splice(i, 1);
      }
    }
  }

  const parts: string[] = [];
  let cursor = 0;
  let omittedLines = 0;
  let omittedChars = 0;

  for (const idx of keptSorted) {
    if (idx > cursor) {
      const gapLines = idx - cursor;
      let gapChars = 0;
      for (let g = cursor; g < idx; g++) {
        gapChars += rawLines[g].length + 1;
      }
      omittedLines += gapLines;
      omittedChars += gapChars;
      parts.push(`[... omitted ${gapLines} lines / ${gapChars} chars ...]`);
    }
    const clamped = longLinesClamped[idx];
    omittedChars += clamped.omitted;
    parts.push(clamped.text);
    cursor = idx + 1;
  }

  if (cursor < originalLines) {
    const gapLines = originalLines - cursor;
    let gapChars = 0;
    for (let g = cursor; g < originalLines; g++) {
      gapChars += rawLines[g].length + 1;
    }
    omittedLines += gapLines;
    omittedChars += gapChars;
    parts.push(`[... omitted ${gapLines} lines / ${gapChars} chars ...]`);
  }

  const text = parts.join('\n');
  return {
    text,
    wasTruncated: omittedLines > 0 || anyLongLineClamped,
    originalLines,
    originalChars,
    keptLines: keptSorted.length,
    omittedLines,
    omittedChars,
  };
}
