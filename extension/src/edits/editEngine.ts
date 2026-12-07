import * as vscode from 'vscode';
import * as path from 'path';
import { applySearchReplaceBlocks, matchSearchBlock, MatchStrategy } from './matcher';
import { SearchReplaceBlock } from './parser';
import { applyWithLiveVisualization } from './liveEditorWriter';
import { readUriErrorMessages, revertIfNewDiagnostics } from './diagnosticsGuard';
import { restoreRedactedInEditBlock } from '../storage/sanitizer';

const PREVIEW_SCHEME = 'code-y-preview';

export class PreviewDocumentProvider implements vscode.TextDocumentContentProvider {
  private readonly contents = new Map<string, string>();
  private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.onDidChangeEmitter.event;

  setContent(uri: vscode.Uri, text: string): void {
    this.contents.set(uri.toString(), text);
    this.onDidChangeEmitter.fire(uri);
  }

  deleteContent(uri: vscode.Uri): void {
    this.contents.delete(uri.toString());
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }
}

export interface ApplyPreviewResult {
  applied: boolean;
  revertedForDiagnostics?: boolean;
  newErrors?: string[];
}

export interface PendingEditPreview {
  targetUri: vscode.Uri;
  previewUri: vscode.Uri;
  blocks: SearchReplaceBlock[];
  cursorLine?: number;
  updatedText: string;
  strategies: MatchStrategy[];
}

export class EditEngine {
  private readonly previewProvider = new PreviewDocumentProvider();

  register(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, this.previewProvider),
    );
  }

  prepareEdit(
    document: vscode.TextDocument,
    blocks: SearchReplaceBlock[],
    hintLine?: number,
    redactionTable?: Map<string, string>,
  ): { ok: true; preview: PendingEditPreview } | { ok: false; error: string } {
    const originalText = document.getText();
    const restoredBlocks: SearchReplaceBlock[] = [];
    for (const b of blocks) {
      if (redactionTable || /\[REDACTED/i.test(b.search + '\n' + b.replace)) {
        const restored = restoreRedactedInEditBlock(
          b,
          redactionTable ?? new Map<string, string>(),
          originalText,
        );
        if (!restored.ok) {
          return { ok: false, error: restored.reason };
        }
        restoredBlocks.push({
          ...b,
          search: restored.search,
          replace: restored.replace,
        });
      } else {
        restoredBlocks.push(b);
      }
    }

    const result = applySearchReplaceBlocks(originalText, restoredBlocks, hintLine);
    if (!result.ok) {
      return { ok: false, error: result.error ?? 'Failed to match SEARCH/REPLACE block.' };
    }

    const fileName = path.basename(document.uri.fsPath || 'untitled');
    const previewUri = vscode.Uri.from({
      scheme: PREVIEW_SCHEME,
      path: `/proposed/${Date.now()}-${fileName}`,
      query: `target=${encodeURIComponent(document.uri.toString())}`,
    });
    this.previewProvider.setContent(previewUri, result.updatedText);

    return {
      ok: true,
      preview: {
        targetUri: document.uri,
        previewUri,
        blocks: restoredBlocks,
        cursorLine: hintLine,
        updatedText: result.updatedText,
        strategies: result.appliedStrategies,
      },
    };
  }

  async openDiff(preview: PendingEditPreview): Promise<void> {
    const baseName = path.basename(preview.targetUri.fsPath || 'file');
    await vscode.commands.executeCommand(
      'vscode.diff',
      preview.targetUri,
      preview.previewUri,
      `Code-Y Proposed Edit: ${baseName}`,
      { preview: true },
    );
  }

  async showDiffAndConfirm(
    preview: PendingEditPreview,
  ): Promise<'accepted' | 'rejected'> {
    const baseName = path.basename(preview.targetUri.fsPath || 'file');
    await this.openDiff(preview);

    const choice = await vscode.window.showInformationMessage(
      `Apply Code-Y edit to ${baseName}? (matched via ${preview.strategies.join(', ')})`,
      { modal: false },
      'Accept Edit',
      'Reject',
    );

    if (choice === 'Accept Edit') {
      const applied = await this.applyPreview(preview);
      return applied ? 'accepted' : 'rejected';
    }

    await this.rejectPreview(preview);
    return 'rejected';
  }

  async rejectPreview(preview: PendingEditPreview): Promise<void> {
    this.previewProvider.deleteContent(preview.previewUri);
    await this.closePreviewTab(preview.previewUri);
  }

  async applyPreview(preview: PendingEditPreview): Promise<boolean> {
    const res = await this.applyPreviewDetailed(preview);
    return res.applied;
  }

  async applyPreviewDetailed(preview: PendingEditPreview): Promise<ApplyPreviewResult> {
    const doc = await vscode.workspace.openTextDocument(preview.targetUri);
    const originalText = doc.getText();
    const beforeErrors = readUriErrorMessages(preview.targetUri);
    this.previewProvider.deleteContent(preview.previewUri);
    await this.closePreviewTab(preview.previewUri);

    let applied = false;
    // Animate block-by-block visibly in the editor when blocks match cleanly
    if (preview.blocks.length === 1) {
      const m = matchSearchBlock(originalText, preview.blocks[0], preview.cursorLine);
      if (m) {
        applied = await applyWithLiveVisualization({
          targetUri: preview.targetUri,
          startLine: m.startLine,
          endLineExclusive: m.endLine,
          replacementLines: m.replacementLines,
        });
      }
    }

    if (!applied) {
      const fullRange = new vscode.Range(
        doc.positionAt(0),
        doc.positionAt(originalText.length),
      );
      const edit = new vscode.WorkspaceEdit();
      edit.replace(preview.targetUri, fullRange, preview.updatedText);
      applied = await vscode.workspace.applyEdit(edit);
      if (applied) {
        await vscode.window.showTextDocument(doc);
      }
    }

    if (!applied) {
      return { applied: false };
    }

    const diagCheck = await revertIfNewDiagnostics({
      targetUri: preview.targetUri,
      originalText,
      beforeErrors,
    });
    if (diagCheck.reverted) {
      void vscode.window.showWarningMessage(
        `Code-Y reverted edit to ${path.basename(preview.targetUri.fsPath || 'file')} because it introduced new diagnostic error(s): ${diagCheck.newErrors.slice(0, 2).join('; ')}`,
      );
      return {
        applied: false,
        revertedForDiagnostics: true,
        newErrors: diagCheck.newErrors,
      };
    }
    return { applied: true };
  }

  async insertAtCursor(code: string): Promise<boolean> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showWarningMessage('Open a file in the editor to insert code.');
      return false;
    }

    return editor.edit((editBuilder) => {
      editBuilder.replace(editor.selection, code);
    });
  }

  private async closePreviewTab(previewUri: vscode.Uri): Promise<void> {
    const target = previewUri.toString();
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (
          tab.input instanceof vscode.TabInputTextDiff &&
          tab.input.modified.toString() === target
        ) {
          await vscode.window.tabGroups.close(tab);
        }
      }
    }
  }
}
