import * as vscode from 'vscode';
import { UsageLogger } from '../storage/usageLogger';

export class SavingsStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;

  constructor(private readonly usageLogger: UsageLogger) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.item.command = 'code-y.showJournal';
    this.item.tooltip = 'Code-Y local savings vs. all-cloud baseline (click to open Task Journal)';
    this.item.text = 'Code-Y: 0 cloud tok saved';
    this.item.show();
  }

  async refresh(): Promise<void> {
    const saved = await this.usageLogger.getSavedCloudTokensToday();
    this.item.text = `Code-Y: ${saved.toLocaleString()} cloud tok saved`;
  }

  dispose(): void {
    this.item.dispose();
  }
}
