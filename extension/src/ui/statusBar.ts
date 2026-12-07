import * as vscode from 'vscode';
import { UsageLogger } from '../storage/usageLogger';

export class SavingsStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;

  constructor(private readonly usageLogger: UsageLogger) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.item.command = 'code-y.showSavings';
    this.item.tooltip =
      'Code-Y estimated token savings vs baseline (click to open Show Savings breakdown)';
    this.item.text = 'Code-Y: 0 est. tok saved';
    this.item.show();
  }

  async refresh(): Promise<void> {
    const summary = await this.usageLogger.getSavingsSummary();
    const totalEstSaved =
      Math.max(0, summary.estimatedCloudSavedVsBaselineB) + summary.localOffloadedTokensToday;
    this.item.text = `Code-Y: ~${totalEstSaved.toLocaleString()} est. tok saved`;
  }

  dispose(): void {
    this.item.dispose();
  }
}
