import * as vscode from 'vscode';

const activeLineDecoration = vscode.window.createTextEditorDecorationType({
  backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
  isWholeLine: true,
  borderWidth: '0 0 0 3px',
  borderStyle: 'solid',
  borderColor: new vscode.ThemeColor('charts.blue'),
  after: {
    contentText: '  ● Code-Y writing...',
    color: new vscode.ThemeColor('descriptionForeground'),
  },
});

const editedLineDecoration = vscode.window.createTextEditorDecorationType({
  backgroundColor: 'rgba(52, 211, 153, 0.14)',
  isWholeLine: true,
  borderWidth: '0 0 0 3px',
  borderStyle: 'solid',
  borderColor: 'rgba(52, 211, 153, 0.75)',
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Opens a file in the editor, highlights the target range, and writes changes visibly
 * line-by-line as a single undoable edit group (Cmd+Z undoes the entire edit at once).
 */
export async function applyWithLiveVisualization(params: {
  targetUri: vscode.Uri;
  startLine: number;
  endLineExclusive: number;
  replacementLines: string[];
  signal?: AbortSignal;
}): Promise<boolean> {
  const { targetUri, startLine, endLineExclusive, replacementLines, signal } = params;
  const doc = await vscode.workspace.openTextDocument(targetUri);
  const editor = await vscode.window.showTextDocument(doc, {
    viewColumn: vscode.ViewColumn.One,
    preserveFocus: true,
    preview: false,
  });

  const clampedStart = Math.max(0, Math.min(startLine, doc.lineCount));
  const clampedEnd = Math.max(clampedStart, Math.min(endLineExclusive, doc.lineCount));

  const targetStartPos = new vscode.Position(clampedStart, 0);
  const targetEndPos =
    clampedEnd < doc.lineCount
      ? new vscode.Position(clampedEnd, 0)
      : new vscode.Position(doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length);

  editor.revealRange(new vscode.Range(targetStartPos, targetEndPos), vscode.TextEditorRevealType.InCenter);
  editor.setDecorations(activeLineDecoration, [new vscode.Range(clampedStart, 0, Math.max(clampedStart, clampedEnd - 1), 0)]);

  await sleep(110);
  if (signal?.aborted) {
    editor.setDecorations(activeLineDecoration, []);
    return false;
  }

  const lineEnding = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
  const trailingNewline = clampedEnd < doc.lineCount ? lineEnding : '';

  if (replacementLines.length === 0) {
    const okDelete = await editor.edit(
      (eb) => {
        eb.delete(new vscode.Range(targetStartPos, targetEndPos));
      },
      { undoStopBefore: true, undoStopAfter: true },
    );
    editor.setDecorations(activeLineDecoration, []);
    return okDelete;
  }

  const linesToStream = replacementLines;
  // For edits larger than 25 lines, apply in a single atomic replace + highlight flash
  // so multi-call editor.edit loops never stall or race with user focus.
  if (linesToStream.length > 25) {
    const fullText = linesToStream.join(lineEnding) + trailingNewline;
    try {
      const okAtomic = await editor.edit(
        (eb) => {
          eb.replace(new vscode.Range(targetStartPos, targetEndPos), fullText);
        },
        { undoStopBefore: true, undoStopAfter: true },
      );
      if (!okAtomic) {
        return false;
      }
      const endHighlight = Math.max(clampedStart, clampedStart + linesToStream.length - 1);
      editor.setDecorations(editedLineDecoration, [new vscode.Range(clampedStart, 0, endHighlight, 0)]);
      setTimeout(() => {
        editor.setDecorations(editedLineDecoration, []);
      }, 1800);
      return true;
    } finally {
      editor.setDecorations(activeLineDecoration, []);
    }
  }

  const batchSize = linesToStream.length > 10 ? 3 : 1;
  const stepDelayMs = linesToStream.length > 10 ? 18 : 24;

  const firstBatch = linesToStream.slice(0, batchSize).join(lineEnding) + trailingNewline;
  const okInit = await editor.edit(
    (eb) => {
      eb.replace(new vscode.Range(targetStartPos, targetEndPos), firstBatch);
    },
    { undoStopBefore: true, undoStopAfter: linesToStream.length <= batchSize },
  );
  if (!okInit) {
    editor.setDecorations(activeLineDecoration, []);
    return false;
  }

  let writtenLines = Math.min(batchSize, linesToStream.length);
  const highlightEnd = () => Math.max(clampedStart, clampedStart + writtenLines - 1);
  editor.setDecorations(activeLineDecoration, [new vscode.Range(highlightEnd(), 0, highlightEnd(), 0)]);
  editor.setDecorations(editedLineDecoration, [new vscode.Range(clampedStart, 0, highlightEnd(), 0)]);

  // Subsequent batches continue inside the same undo group
  try {
    while (writtenLines < linesToStream.length) {
      if (signal?.aborted) {
        break;
      }
      await sleep(stepDelayMs);
      const nextEnd = Math.min(linesToStream.length, writtenLines + batchSize);
      const chunkText = lineEnding + linesToStream.slice(writtenLines, nextEnd).join(lineEnding);
      const insertLine = clampedStart + writtenLines - 1;
      if (insertLine >= editor.document.lineCount) {
        break;
      }
      const insertCol = editor.document.lineAt(insertLine).text.length;
      const isLast = nextEnd >= linesToStream.length;

      const stepOk = await editor.edit(
        (eb) => {
          eb.insert(new vscode.Position(insertLine, insertCol), chunkText);
        },
        { undoStopBefore: false, undoStopAfter: isLast },
      );
      if (!stepOk) {
        break;
      }

      writtenLines = nextEnd;
      const curLine = highlightEnd();
      editor.revealRange(new vscode.Range(curLine, 0, curLine, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      editor.setDecorations(activeLineDecoration, [new vscode.Range(curLine, 0, curLine, 0)]);
      editor.setDecorations(editedLineDecoration, [new vscode.Range(clampedStart, 0, curLine, 0)]);
    }
  } finally {
    editor.setDecorations(activeLineDecoration, []);
  }

  const endHighlight = Math.max(clampedStart, clampedStart + linesToStream.length - 1);
  editor.setDecorations(editedLineDecoration, [new vscode.Range(clampedStart, 0, endHighlight, 0)]);
  setTimeout(() => {
    editor.setDecorations(editedLineDecoration, []);
  }, 1800);

  return true;
}

/**
 * Briefly opens and highlights a file/range when the model reads it so the user sees live progress.
 */
export async function revealFileReadInEditor(
  targetUri: vscode.Uri,
  startLineOneBased = 1,
  endLineOneBased = 40,
): Promise<void> {
  try {
    const doc = await vscode.workspace.openTextDocument(targetUri);
    const editor = await vscode.window.showTextDocument(doc, {
      viewColumn: vscode.ViewColumn.One,
      preserveFocus: true,
      preview: true,
    });
    const start = Math.max(0, startLineOneBased - 1);
    const end = Math.min(doc.lineCount - 1, Math.max(start, endLineOneBased - 1));
    const range = new vscode.Range(start, 0, end, 0);
    editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  } catch {
    // Non-fatal visual hint
  }
}
