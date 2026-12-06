import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { OllamaProvider } from '../providers/ollamaProvider';
import { OpenAICompatProvider } from '../providers/openaiCompatProvider';
import { CloudPresetId, resolveCloudEndpoint } from '../providers/cloudPresets';
import {
  pickPreferredLocalModel,
  resolveTieredLocalModel,
  selectInferenceBudgets,
} from '../providers/modelTiers';
import { buildDeviceModelPlan, detectDeviceHardware } from '../actions/hardwareProfile';
import { SecretStore } from '../secrets/secretStore';
import { ChatMessage, ComputeProvider, ModelInfo, ToolCall } from '../providers/types';
import { buildMessages, gatherEditorContext } from '../context/contextBuilder';
import {
  compactOlderToolResults,
  SessionPromptMemory,
  stripToolCallBlocksForDisplay,
} from '../context/promptMemory';
import { parseModelResponse, SearchReplaceBlock } from '../edits/parser';
import { EditEngine, PendingEditPreview } from '../edits/editEngine';
import {
  decideEscalation,
  decideInitialRoute,
  EscalationLogEntry,
  PrivacyLevel,
  RouteMode,
} from '../router/router';
import { classifyTaskKind, TaskKind, validateLocalReply } from '../router/validator';
import { TaskJournal } from '../storage/taskJournal';
import { UsageLogger } from '../storage/usageLogger';
import { WorkspaceChatHistory } from '../storage/chatHistory';
import {
  appendProjectNote,
  detectDurableFactCandidate,
  readProjectNotesBlock,
} from '../storage/projectNotes';
import { SavingsStatusBar } from './statusBar';
import { JournalViewProvider } from './journalViewProvider';
import { PermissionLogViewProvider } from './permissionLogView';
import { sanitizeJournalLine } from '../storage/sanitizer';
import { TerminalFailureTracker } from '../actions/debugHelper';
import { confirmAndCreateFile, resolveSafeWorkspacePath } from '../actions/fileActions';
import { confirmAndCommit } from '../actions/gitActions';
import { PermissionAuditLog } from '../tools/auditLog';
import { PermissionMode } from '../tools/permissions';
import { ApprovalDecision, ToolExecutor } from '../tools/toolExecutor';
import { AGENT_TOOL_DEFINITIONS, MAX_AGENT_STEPS, parseTextToolCalls } from '../tools/toolProtocol';

interface FileEditGroup {
  filePath: string;
  targetUri: vscode.Uri;
  blocks: SearchReplaceBlock[];
  cursorLine?: number;
  preview?: PendingEditPreview;
}

interface PendingMessageContext {
  fileGroups: Map<string, FileEditGroup>;
  promptText: string;
  taskKind: TaskKind;
  route: 'local' | 'cloud';
  model: string;
}

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'code-y.chatView';

  private view?: vscode.WebviewView;
  private activeAbort?: AbortController;
  private cachedModels: ModelInfo[] = [];
  private ollamaOnline = false;
  private selectedModel = '';
  private lastLoadedLocalModel = '';
  private lastWarmedModel = '';
  private lastWarmedAt = 0;
  private routeMode: RouteMode = 'auto';
  private permissionMode: PermissionMode = 'ask';
  private refreshTimer?: NodeJS.Timeout;
  private readonly pendingByMessage = new Map<string, PendingMessageContext>();
  private readonly pendingApprovals = new Map<string, (decision: ApprovalDecision) => void>();
  private readonly promptMemory = new SessionPromptMemory();
  private attachedTerminalOutput?: string;
  public readonly escalationLogs: EscalationLogEntry[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly ollamaProvider: OllamaProvider,
    private readonly cloudProvider: OpenAICompatProvider,
    private readonly secretStore: SecretStore,
    private readonly editEngine: EditEngine,
    private readonly taskJournal: TaskJournal,
    private readonly usageLogger: UsageLogger,
    private readonly chatHistory: WorkspaceChatHistory,
    private readonly statusBar: SavingsStatusBar,
    private readonly journalView: JournalViewProvider,
    private readonly auditLog: PermissionAuditLog,
    private readonly permissionLogView: PermissionLogViewProvider,
    private readonly workspaceState: vscode.Memento,
    private readonly terminalTracker?: TerminalFailureTracker,
  ) {
    const cfg = vscode.workspace.getConfiguration('code-y');
    this.selectedModel = cfg.get<string>('ollama.model', 'qwen2.5-coder:7b');
    this.routeMode = cfg.get<RouteMode>('routing.mode', 'auto');
    this.permissionMode = cfg.get<PermissionMode>('permissions.mode', 'ask');
  }

  private getWorkspaceKey(): string {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || 'default-workspace';
  }

  private getWorkspaceProjectName(): string {
    return vscode.workspace.workspaceFolders?.[0]?.name || 'default-workspace';
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'dist'),
        vscode.Uri.joinPath(this.extensionUri, 'webview'),
      ],
    };

    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
      try {
        switch (msg.type) {
        case 'ready': {
          const workspaceKey = this.getWorkspaceKey();
          const [history, ctxSnapshot, hasCloudKey] = await Promise.all([
            this.chatHistory.load(workspaceKey),
            gatherEditorContext(),
            this.secretStore.hasCloudApiKey(),
          ]);
          this.postMessage({
            type: 'init',
            routeMode: this.routeMode,
            permissionMode: this.permissionMode,
            privacyLevel: this.getPrivacyLevel(),
            cloudPreset: vscode.workspace.getConfiguration('code-y').get<CloudPresetId>('cloud.preset', 'openrouter'),
            hasCloudKey,
            history,
            workspaceFiles: ctxSnapshot.workspaceFiles,
            contextState: this.buildContextState(ctxSnapshot),
          });
          await this.refreshModels();
          break;
        }
        case 'refreshModels': {
          await this.refreshModels();
          break;
        }
        case 'startOllama': {
          this.postMessage({ type: 'status', state: 'loading', text: 'Starting Ollama...' });
          try {
            await vscode.commands.executeCommand('code-y.startOllama');
          } finally {
            await this.refreshModels();
          }
          break;
        }
        case 'stopOllama': {
          this.postMessage({ type: 'status', state: 'loading', text: 'Stopping Ollama...' });
          try {
            await vscode.commands.executeCommand('code-y.stopOllama');
          } finally {
            await this.refreshModels();
          }
          break;
        }
        case 'pullModel': {
          await vscode.commands.executeCommand('code-y.pullOllamaModel');
          break;
        }
        case 'setApiKey': {
          await vscode.commands.executeCommand('code-y.setApiKey');
          break;
        }
        case 'selectModel': {
          const model = String(msg.model ?? '');
          this.selectedModel = model;
          await vscode.workspace
            .getConfiguration('code-y')
            .update('ollama.model', model, vscode.ConfigurationTarget.Global);
          this.maybeWarmLocalModel(model);
          break;
        }
        case 'warmModel': {
          const model = String(msg.model ?? this.selectedModel ?? '');
          if (model && this.ollamaOnline && !this.activeAbort) {
            this.maybeWarmLocalModel(model);
          }
          break;
        }
        case 'selectRoute': {
          const route = msg.routeMode;
          if (route === 'auto' || route === 'local' || route === 'cloud') {
            this.routeMode = route;
            await vscode.workspace
              .getConfiguration('code-y')
              .update('routing.mode', route, vscode.ConfigurationTarget.Global);
          }
          break;
        }
        case 'selectPermission': {
          const mode = msg.permissionMode;
          if (mode === 'read-only' || mode === 'ask' || mode === 'auto-edit') {
            this.permissionMode = mode;
            await vscode.workspace
              .getConfiguration('code-y')
              .update('permissions.mode', mode, vscode.ConfigurationTarget.Global);
          }
          break;
        }
        case 'selectCloudPreset': {
          const preset = String(msg.preset ?? '');
          if (['custom', 'openrouter', 'groq', 'cerebras', 'deepseek', 'zai'].includes(preset)) {
            await vscode.workspace
              .getConfiguration('code-y')
              .update('cloud.preset', preset, vscode.ConfigurationTarget.Global);
            this.postMessage({
              type: 'status',
              state: 'idle',
              text: `Cloud preset: ${preset}`,
            });
          }
          break;
        }
        case 'cyclePrivacy': {
          const order: PrivacyLevel[] = ['local-only', 'ask-before-cloud', 'allow-cloud'];
          const current = this.getPrivacyLevel();
          const next = order[(order.indexOf(current) + 1) % order.length];
          await vscode.workspace
            .getConfiguration('code-y')
            .update('privacy.level', next, vscode.ConfigurationTarget.Global);
          this.postMessage({ type: 'privacyLevel', privacyLevel: next });
          break;
        }
        case 'moveChatRight': {
          await vscode.commands.executeCommand('code-y.moveChatRight');
          break;
        }
        case 'clearHistory': {
          this.promptMemory.reset();
          await this.chatHistory.clear(this.getWorkspaceKey());
          this.postMessage({ type: 'historyCleared' });
          break;
        }
        case 'attachTerminal': {
          const lastFailure = this.terminalTracker?.getLastFailure();
          const terminalText = await vscode.window.showInputBox({
            prompt: 'Attach terminal output to your next message',
            value: lastFailure?.output ?? this.attachedTerminalOutput ?? '',
            placeHolder: 'Paste failing terminal output...',
            ignoreFocusOut: true,
          });
          if (terminalText && terminalText.trim()) {
            this.attachedTerminalOutput = terminalText.trim();
            this.postMessage({
              type: 'terminalAttached',
              preview: this.attachedTerminalOutput.split('\n')[0].slice(0, 60),
            });
          }
          break;
        }
        case 'clearAttachedTerminal': {
          this.attachedTerminalOutput = undefined;
          break;
        }
        case 'clipboardCopy': {
          if (typeof msg.text === 'string' && msg.text.length > 0) {
            await vscode.env.clipboard.writeText(msg.text);
          }
          break;
        }
        case 'clipboardPasteRequest': {
          const text = await vscode.env.clipboard.readText();
          this.postMessage({ type: 'clipboardPasteText', text });
          break;
        }
        case 'send': {
          const text = String(msg.text ?? '').trim();
          const route = msg.routeMode;
          if (route === 'auto' || route === 'local' || route === 'cloud') {
            this.routeMode = route;
          }
          if (text) {
            const mentioned = Array.isArray(msg.mentionedFiles)
              ? msg.mentionedFiles.map(String)
              : [];
            const term = this.attachedTerminalOutput;
            this.attachedTerminalOutput = undefined;
            await this.handlePrompt(text, {
              userMarkedHard: Boolean(msg.hard),
              includeActiveFile: msg.includeActiveFile !== false,
              includeSelection: msg.includeSelection !== false,
              includeOpenTabs: msg.includeOpenTabs !== false,
              mentionedFiles: mentioned,
              terminalOutput: term,
            });
          }
          break;
        }
        case 'stop': {
          this.activeAbort?.abort();
          for (const [reqId, resolve] of this.pendingApprovals.entries()) {
            resolve('reject');
            this.pendingApprovals.delete(reqId);
          }
          break;
        }
        case 'approvalResponse': {
          const reqId = String(msg.requestId ?? '');
          const dec = msg.decision;
          const resolver = this.pendingApprovals.get(reqId);
          if (resolver && (dec === 'approve' || dec === 'always_workspace' || dec === 'reject')) {
            this.pendingApprovals.delete(reqId);
            resolver(dec);
          }
          break;
        }
        case 'applyFileEdit': {
          await this.handleFileEditAction(
            String(msg.messageId ?? ''),
            String(msg.filePath ?? ''),
            'apply',
          );
          break;
        }
        case 'viewFileDiff': {
          await this.handleFileEditAction(
            String(msg.messageId ?? ''),
            String(msg.filePath ?? ''),
            'diff',
          );
          break;
        }
        case 'rejectFileEdit': {
          await this.handleFileEditAction(
            String(msg.messageId ?? ''),
            String(msg.filePath ?? ''),
            'reject',
          );
          break;
        }
        case 'insertAtCursor': {
          const code = String(msg.code ?? '');
          const messageId = String(msg.messageId ?? '');
          if (code) {
            const inserted = await this.editEngine.insertAtCursor(code);
            if (inserted) {
              const activePath = vscode.window.activeTextEditor?.document.uri.fsPath;
              const pending = this.pendingByMessage.get(messageId);
              await this.recordTaskJournalEntry({
                filesTouched: activePath ? [vscode.workspace.asRelativePath(activePath)] : [],
                outcome: 'accepted',
                route: pending?.route ?? 'local',
                promptText: pending?.promptText ?? 'Insert code snippet at cursor',
                replyText: code,
              });
            }
          }
          break;
        }
        case 'createNewFile': {
          const filePath = String(msg.path ?? '').trim();
          const content = String(msg.content ?? '');
          const messageId = String(msg.messageId ?? '');
          if (filePath) {
            const created = await confirmAndCreateFile(filePath, content);
            if (created) {
              const pending = this.pendingByMessage.get(messageId);
              await this.recordTaskJournalEntry({
                filesTouched: [filePath],
                outcome: 'accepted',
                route: pending?.route ?? 'local',
                promptText: pending?.promptText ?? `Created file ${filePath}`,
                replyText: content.slice(0, 400),
              });
            }
          }
          break;
        }
        case 'commitGit': {
          const commitMessage = String(msg.message ?? '').trim();
          if (commitMessage) {
            await confirmAndCommit(commitMessage);
          }
          break;
        }
          case 'saveProjectNote': {
            const note = String(msg.note ?? '').trim();
            const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
            if (note && root) {
              await appendProjectNote(root, note);
              void vscode.window.showInformationMessage('Code-Y: Saved note to .code-y/notes.md');
            }
            break;
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.postMessage({ type: 'status', state: 'error', text: `Error: ${message}` });
        void vscode.window.showErrorMessage(`Code-Y error: ${message}`);
      }
    });

    const contextListener = vscode.window.onDidChangeActiveTextEditor(() => {
      void this.pushContextState();
    });
    const selectionListener = vscode.window.onDidChangeTextEditorSelection(() => {
      void this.pushContextState();
    });

    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        void this.refreshModels();
        void this.pushContextState();
      }
    });

    this.refreshTimer = setInterval(() => {
      if (this.view?.visible && !this.activeAbort) {
        void this.refreshModels();
      }
    }, 15000);

    webviewView.onDidDispose(() => {
      contextListener.dispose();
      selectionListener.dispose();
      if (this.refreshTimer) {
        clearInterval(this.refreshTimer);
      }
      this.activeAbort?.abort();
    });
  }

  private buildContextState(snapshot: Awaited<ReturnType<typeof gatherEditorContext>>) {
    return {
      activeFilePath: snapshot.activeFilePath,
      selectionLines: snapshot.selectedText
        ? snapshot.selectedText.split('\n').length
        : 0,
      openTabCount: snapshot.openTabs.length,
    };
  }

  private async pushContextState(): Promise<void> {
    if (!this.view?.visible) {
      return;
    }
    const snapshot = await gatherEditorContext();
    this.postMessage({
      type: 'contextState',
      contextState: this.buildContextState(snapshot),
      workspaceFiles: snapshot.workspaceFiles,
    });
  }

  public async refreshKeyStatus(): Promise<void> {
    const hasCloudKey = await this.secretStore.hasCloudApiKey();
    this.postMessage({ type: 'cloudKeyStatus', hasCloudKey });
  }

  private maybeWarmLocalModel(model: string): void {
    const now = Date.now();
    if (!model || !this.ollamaOnline) {
      return;
    }
    if (model === this.lastWarmedModel && now - this.lastWarmedAt < 90_000) {
      return;
    }
    this.lastWarmedModel = model;
    this.lastWarmedAt = now;
    void (async () => {
      const singleOnly = vscode.workspace
        .getConfiguration('code-y')
        .get<boolean>('models.singleLoadedOnly', true);
      if (singleOnly && this.lastLoadedLocalModel && this.lastLoadedLocalModel !== model) {
        await this.ollamaProvider.unloadModel(this.lastLoadedLocalModel);
      }
      this.lastLoadedLocalModel = model;
      await this.ollamaProvider.warmModel(model);
    })();
  }

  public async refreshModels(): Promise<ModelInfo[]> {
    try {
      const models = await this.ollamaProvider.listModels();
      this.cachedModels = models;
      this.ollamaOnline = true;
      if (models.length > 0 && !models.some((m) => m.id === this.selectedModel)) {
        const plan = buildDeviceModelPlan(detectDeviceHardware());
        this.selectedModel = pickPreferredLocalModel(models, plan.maxSafeModelGb) || models[0].id;
      }
      this.postMessage({
        type: 'models',
        models,
        selectedModel: this.selectedModel,
        ollamaOnline: true,
      });
      return models;
    } catch {
      this.cachedModels = [];
      this.ollamaOnline = false;
      this.postMessage({
        type: 'models',
        models: [],
        selectedModel: '',
        ollamaOnline: false,
      });
      return [];
    }
  }

  public async askFromCommand(promptText: string): Promise<void> {
    await vscode.commands.executeCommand('code-y.chatView.focus');
    await this.handlePrompt(promptText);
  }

  private getCloudModelName(): string {
    const cfg = vscode.workspace.getConfiguration('code-y');
    const preset = cfg.get<CloudPresetId>('cloud.preset', 'openrouter');
    return resolveCloudEndpoint(
      preset,
      cfg.get<string>('cloud.baseUrl', ''),
      cfg.get<string>('cloud.model', ''),
    ).model;
  }

  private getPrivacyLevel(): PrivacyLevel {
    return vscode.workspace
      .getConfiguration('code-y')
      .get<PrivacyLevel>('privacy.level', 'ask-before-cloud');
  }

  private async confirmCloudCall(reason: string): Promise<boolean> {
    const choice = await vscode.window.showInformationMessage(
      `Code-Y wants to call your configured cloud model (${reason}).`,
      { modal: false },
      'Allow Once',
      'Always Allow',
      'Cancel',
    );

    if (choice === 'Always Allow') {
      await vscode.workspace
        .getConfiguration('code-y')
        .update('privacy.level', 'allow-cloud', vscode.ConfigurationTarget.Global);
      this.postMessage({ type: 'privacyLevel', privacyLevel: 'allow-cloud' });
      return true;
    }
    return choice === 'Allow Once';
  }

  private async summarizeTaskWithLocalModel(
    promptText: string,
    replyText: string,
    filesTouched: string[],
  ): Promise<string | undefined> {
    const cfg = vscode.workspace.getConfiguration('code-y');
    const fastModel = cfg.get<string>('models.fast', '');
    const model =
      (fastModel && this.cachedModels.some((m) => m.id === fastModel) ? fastModel : '') ||
      this.selectedModel ||
      this.cachedModels[0]?.id;
    if (!model || !this.ollamaOnline) {
      return undefined;
    }

    try {
      let summary = '';
      for await (const ev of this.ollamaProvider.stream(
        [
          {
            role: 'system',
            content:
              'Summarize the completed code change in ONE short line (max 25 words), past tense, e.g. "Added retry logic to fetch_data() in api.py". Output ONLY the line.',
          },
          {
            role: 'user',
            content: `Files: ${filesTouched.join(', ') || 'none'}\nTask: ${promptText.slice(0, 300)}\nChange:\n${replyText.slice(0, 500)}`,
          },
        ],
        { model, numPredict: 64, numCtx: 2048, temperature: 0.1, think: false },
      )) {
        if (ev.type === 'delta') {
          summary += ev.text;
        }
      }
      return summary.trim() ? sanitizeJournalLine(summary, 25) : undefined;
    } catch {
      return undefined;
    }
  }

  private async recordTaskJournalEntry(params: {
    filesTouched: string[];
    outcome: 'accepted' | 'rejected' | 'escalated';
    route: 'local' | 'cloud';
    promptText: string;
    replyText: string;
  }): Promise<void> {
    let summary: string | undefined;
    if (params.outcome === 'accepted') {
      summary = await this.summarizeTaskWithLocalModel(
        params.promptText,
        params.replyText,
        params.filesTouched,
      );
      if (!summary) {
        return; // Skip silently when no local model is available
      }
    } else {
      summary = sanitizeJournalLine(
        `${params.outcome === 'escalated' ? 'Escalated' : 'Rejected'}: ${params.promptText}`,
        25,
      );
    }

    await this.taskJournal.addEntry({
      project: this.getWorkspaceProjectName(),
      filesTouched: params.filesTouched,
      outcome: params.outcome,
      route: params.route,
      summary,
    });
    await this.journalView.refreshIfOpen();
  }

  private recordEscalation(entry: EscalationLogEntry): void {
    this.escalationLogs.push(entry);
    if (this.escalationLogs.length > 200) {
      this.escalationLogs.shift();
    }
  }

  private async handleFileEditAction(
    messageId: string,
    filePath: string,
    action: 'apply' | 'diff' | 'reject',
  ): Promise<void> {
    const pending = this.pendingByMessage.get(messageId);
    const group = pending?.fileGroups.get(filePath);
    if (!pending || !group) {
      void vscode.window.showWarningMessage('Edit details are no longer available.');
      return;
    }

    const doc = await vscode.workspace.openTextDocument(group.targetUri);
    if (!group.preview) {
      const prepared = this.editEngine.prepareEdit(doc, group.blocks, group.cursorLine);
      if (!prepared.ok) {
        void vscode.window.showErrorMessage(`Could not match edit for ${filePath}: ${prepared.error}`);
        if (pending.route === 'local') {
          await this.tryEscalateToCloud(
            pending.promptText,
            pending.taskKind,
            pending.model,
            'edit_mismatch',
            prepared.error,
          );
        }
        return;
      }
      group.preview = prepared.preview;
    }

    if (action === 'diff') {
      await this.editEngine.openDiff(group.preview);
      return;
    }

    if (action === 'reject') {
      await this.editEngine.rejectPreview(group.preview);
      this.postMessage({ type: 'editOutcome', messageId, filePath, outcome: 'rejected' });
      await this.recordTaskJournalEntry({
        filesTouched: [filePath],
        outcome: 'rejected',
        route: pending.route,
        promptText: pending.promptText,
        replyText: '',
      });
      if (pending.route === 'local') {
        await this.tryEscalateToCloud(
          pending.promptText,
          pending.taskKind,
          pending.model,
          'user_rejected',
          `User rejected local edit for ${filePath}.`,
        );
      }
      return;
    }

    const errorsBefore = vscode.languages
      .getDiagnostics(group.targetUri)
      .filter((d) => d.severity === vscode.DiagnosticSeverity.Error).length;

    const applied = await this.editEngine.applyPreview(group.preview);
    if (!applied) {
      void vscode.window.showErrorMessage(`Failed to apply edit to ${filePath}.`);
      return;
    }

    this.postMessage({ type: 'editOutcome', messageId, filePath, outcome: 'applied' });
    this.promptMemory.invalidateFile(filePath);
    await this.recordTaskJournalEntry({
      filesTouched: [filePath],
      outcome: 'accepted',
      route: pending.route,
      promptText: pending.promptText,
      replyText: group.blocks.map((b) => b.replace).join('\n'),
    });

    await new Promise((r) => setTimeout(r, 300));
    const errorsAfter = vscode.languages
      .getDiagnostics(group.targetUri)
      .filter((d) => d.severity === vscode.DiagnosticSeverity.Error).length;

    if (errorsAfter > errorsBefore && pending.route === 'local') {
      const choice = await vscode.window.showWarningMessage(
        `Applied edit introduced ${errorsAfter - errorsBefore} new error(s) in ${filePath}. Escalate to cloud?`,
        'Escalate to Cloud',
        'Keep Edit',
      );
      if (choice === 'Escalate to Cloud') {
        await vscode.commands.executeCommand('undo');
        await this.tryEscalateToCloud(
          pending.promptText,
          pending.taskKind,
          pending.model,
          'syntax_error_after_apply',
          'Diagnostics reported new error(s) after applying local edit.',
        );
      }
    }
  }

  private async tryEscalateToCloud(
    promptText: string,
    taskKind: TaskKind,
    fromModel: string,
    failureReason: EscalationLogEntry['reason'],
    detail?: string,
  ): Promise<void> {
    const privacyLevel = this.getPrivacyLevel();
    const hasCloudKey = await this.secretStore.hasCloudApiKey();
    const esc = decideEscalation({
      mode: this.routeMode,
      privacyLevel,
      hasCloudKey,
      failureReason,
    });

    if (!esc.shouldEscalate) {
      this.postMessage({ type: 'status', state: 'error', text: esc.reason });
      return;
    }

    if (esc.requiresCloudApproval) {
      const approved = await this.confirmCloudCall(esc.reason);
      if (!approved) {
        this.postMessage({ type: 'status', state: 'idle', text: 'Cloud escalation cancelled.' });
        return;
      }
    }

    const cloudModel = this.getCloudModelName();
    this.recordEscalation({
      timestamp: new Date().toISOString(),
      reason: failureReason,
      fromModel,
      toModel: cloudModel,
      detail,
    });

    await this.runSingleRoute({
      route: 'cloud',
      model: cloudModel,
      promptText,
      taskKind,
      escalatedFrom: `${fromModel} (${failureReason})`,
      allowAutoEscalation: false,
    });
  }

  public async handlePrompt(
    promptText: string,
    opts?: {
      userMarkedHard?: boolean;
      terminalOutput?: string;
      isDebug?: boolean;
      includeActiveFile?: boolean;
      includeSelection?: boolean;
      includeOpenTabs?: boolean;
      mentionedFiles?: string[];
    },
  ): Promise<void> {
    if (this.activeAbort) {
      this.activeAbort.abort();
    }

    if (this.cachedModels.length === 0) {
      await this.refreshModels();
    }

    const privacyLevel = this.getPrivacyLevel();
    const hasCloudKey = await this.secretStore.hasCloudApiKey();
    const contextSnapshot = await gatherEditorContext(opts?.mentionedFiles ?? []);
    const taskKind = classifyTaskKind(promptText, opts?.isDebug);

    const decision = decideInitialRoute({
      mode: this.routeMode,
      privacyLevel,
      prompt: promptText,
      userMarkedHard: opts?.userMarkedHard,
      openFileCount: contextSnapshot.openTabs.length,
      contextLineCount: contextSnapshot.totalLines ?? 0,
      localAvailable: this.ollamaOnline && this.cachedModels.length > 0,
      hasCloudKey,
    });

    if (decision.route === 'blocked') {
      this.postMessage({ type: 'userMessage', text: promptText });
      const errMsgId = `err_${Date.now()}`;
      this.postMessage({
        type: 'assistantStart',
        messageId: errMsgId,
        route: this.routeMode === 'cloud' ? 'cloud' : 'local',
        model: 'system',
      });
      this.postMessage({
        type: 'assistantError',
        messageId: errMsgId,
        text: `${decision.reason} Click "Start Ollama" above or click "Add Key" to use a cloud model.`,
      });
      this.postMessage({ type: 'status', state: 'error', text: decision.reason });
      return;
    }

    if (decision.route === 'cloud' && decision.requiresCloudApproval) {
      const approved = await this.confirmCloudCall(decision.reason);
      if (!approved) {
        this.postMessage({ type: 'status', state: 'idle', text: 'Cloud request cancelled.' });
        return;
      }
    }

    if (decision.fallbackFromLocal && decision.route === 'cloud') {
      this.recordEscalation({
        timestamp: new Date().toISOString(),
        reason: 'local_unavailable',
        fromModel: this.selectedModel || 'ollama',
        toModel: this.getCloudModelName(),
        detail: decision.reason,
      });
    }

    this.postMessage({ type: 'userMessage', text: promptText });
    await this.chatHistory.append(this.getWorkspaceKey(), {
      id: `usr_${Date.now()}`,
      role: 'user',
      text: promptText,
    });

    const targetModel =
      decision.route === 'local'
        ? this.selectedModel || this.cachedModels[0]?.id
        : this.getCloudModelName();

    if (!targetModel) {
      const errMsgId = `err_${Date.now()}`;
      const msgText = 'No model available. Start Ollama and pull a model, or set a Cloud API key.';
      this.postMessage({
        type: 'assistantStart',
        messageId: errMsgId,
        route: decision.route,
        model: 'none',
      });
      this.postMessage({ type: 'assistantError', messageId: errMsgId, text: msgText });
      this.postMessage({ type: 'status', state: 'error', text: msgText });
      return;
    }

    await this.runSingleRoute({
      route: decision.route,
      model: targetModel,
      promptText,
      taskKind,
      terminalOutput: opts?.terminalOutput,
      escalatedFrom: decision.fallbackFromLocal ? 'ollama (offline)' : undefined,
      allowAutoEscalation: this.routeMode === 'auto' && decision.route === 'local',
      includeActiveFile: opts?.includeActiveFile,
      includeSelection: opts?.includeSelection,
      includeOpenTabs: opts?.includeOpenTabs,
      mentionedFiles: opts?.mentionedFiles,
    });
  }

  private async runSingleRoute(params: {
    route: 'local' | 'cloud';
    model: string;
    promptText: string;
    taskKind: TaskKind;
    terminalOutput?: string;
    escalatedFrom?: string;
    allowAutoEscalation: boolean;
    includeActiveFile?: boolean;
    includeSelection?: boolean;
    includeOpenTabs?: boolean;
    mentionedFiles?: string[];
  }): Promise<void> {
    const activeEditor = vscode.window.activeTextEditor;
    const targetUri = activeEditor?.document.uri;
    const targetDocText = activeEditor?.document.getText();
    const cursorLine = activeEditor?.selection.active.line;
    const contextSnapshot = await gatherEditorContext(params.mentionedFiles ?? []);
    const workspaceKey = this.getWorkspaceKey();
    await this.chatHistory.load(workspaceKey);

    const sendJournalToCloud = vscode.workspace
      .getConfiguration('code-y')
      .get<boolean>('privacy.sendJournalToCloud', false);

    const journalSummaryBlock =
      params.route === 'local' || sendJournalToCloud
        ? await this.taskJournal.buildPromptHistoryBlock(
            this.getWorkspaceProjectName(),
            params.promptText,
          )
        : undefined;

    const rootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const projectNotesBlock = rootPath
      ? await readProjectNotesBlock(rootPath)
      : undefined;

    const needsWorkspaceTools =
      params.taskKind === 'debug' ||
      /\b(create|new\s+file|mkdir|folder|run|test|build|install|search|find|grep|across|all\s+files|from\s+a\s+to\s+z|website|social\s+network|pages|refactor|connect)\b/i.test(
        params.promptText,
      ) ||
      Boolean(params.mentionedFiles && params.mentionedFiles.length > 0) ||
      !contextSnapshot.activeFilePath;
    const enableTools =
      params.taskKind !== 'commit' && params.taskKind !== 'explain' && needsWorkspaceTools;
    const dedup = this.promptMemory.checkAndRemember({
      workspaceFiles: contextSnapshot.workspaceFiles,
      activeFilePath: params.includeActiveFile === false ? undefined : contextSnapshot.activeFilePath,
      windowStartLine: contextSnapshot.windowStartLine,
      windowEndLine: contextSnapshot.windowEndLine,
      windowedCode: params.includeActiveFile === false ? undefined : contextSnapshot.windowedCode,
      mentionedFiles: contextSnapshot.mentionedFiles,
    });

    const loopMessages = buildMessages({
      userPrompt: params.promptText,
      context: contextSnapshot,
      journalSummaryBlock,
      projectNotesBlock,
      terminalOutput: params.terminalOutput,
      history: this.chatHistory.toPromptHistory(4),
      expectEdit: params.taskKind !== 'explain' && params.taskKind !== 'commit',
      enableTools,
      includeActiveFile: params.includeActiveFile,
      includeSelection: params.includeSelection,
      includeOpenTabs: params.includeOpenTabs,
      skipWorkspaceFiles: dedup.skipWorkspaceFiles,
      skipActiveFileContent: dedup.skipActiveFileContent,
      unchangedMentions: dedup.unchangedMentions,
    });

    const cfg = vscode.workspace.getConfiguration('code-y');
    const approxPromptChars = loopMessages.reduce((s, m) => s + m.content.length, 0);
    const budgets = selectInferenceBudgets({
      prompt: params.promptText,
      taskKind: params.taskKind,
      approxPromptTokens: Math.round(approxPromptChars / 4),
      configuredNumCtx: cfg.get<number>('performance.numCtx', 4096),
      configuredNumPredict: cfg.get<number>('performance.numPredict', 1024),
    });

    const activeModel =
      params.route === 'local'
        ? resolveTieredLocalModel({
            tier: budgets.tier,
            fastModel: cfg.get<string>('models.fast', ''),
            qualityModel: cfg.get<string>('models.quality', ''),
            selectedModel: params.model,
            installedModels: this.cachedModels.map((m) => m.id),
          })
        : params.model;

    if (params.route === 'local') {
      if (
        cfg.get<boolean>('models.singleLoadedOnly', true) &&
        this.lastLoadedLocalModel &&
        this.lastLoadedLocalModel !== activeModel
      ) {
        await this.ollamaProvider.unloadModel(this.lastLoadedLocalModel);
      }
      this.lastLoadedLocalModel = activeModel;

      const freeMb = Math.round(os.freemem() / (1024 * 1024));
      if (freeMb < 1536) {
        void vscode.window.showWarningMessage(
          `Code-Y: Low free RAM (${freeMb} MB). Close heavy apps or use a smaller model / cloud preset to avoid swap.`,
        );
      }
    }

    const provider: ComputeProvider =
      params.route === 'local' ? this.ollamaProvider : this.cloudProvider;

    const messageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const abort = new AbortController();
    this.activeAbort = abort;

    const alwaysAllowKey = `code-y.alwaysAllowEdits.${workspaceKey}`;
    const toolExecutor = new ToolExecutor(
      this.auditLog,
      this.permissionLogView,
      () => this.permissionMode,
      () => this.workspaceState.get<boolean>(alwaysAllowKey, false),
      async (allow) => {
        await this.workspaceState.update(alwaysAllowKey, allow);
      },
      (req) =>
        new Promise<ApprovalDecision>((resolve) => {
          const requestId = `apr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          this.pendingApprovals.set(requestId, resolve);
          this.postMessage({
            type: 'approvalRequest',
            requestId,
            messageId,
            toolName: req.toolName,
            summary: req.summary,
            detail: req.detail,
            allowAlwaysWorkspace: req.allowAlwaysWorkspace,
          });
        }),
      (activity) => {
        this.postMessage({
          type: 'activity',
          messageId,
          activity,
        });
      },
      abort.signal,
    );

    this.postMessage({
      type: 'assistantStart',
      messageId,
      route: params.route,
      model: activeModel,
      escalatedFrom: params.escalatedFrom,
    });

    let fullReply = '';
    let firstTokenSeen = false;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalLatencyMs = 0;
    let lastTps: number | undefined;
    const touchedFiles = new Set<string>();
    let allowThink = params.route === 'local' ? cfg.get<boolean>('ollama.think', false) : false;
    let stepNumPredict = budgets.numPredict;
    let didDirectRetry = false;
    const stepLimit = params.route === 'local' ? Math.min(4, MAX_AGENT_STEPS) : MAX_AGENT_STEPS;

    try {
      for (let step = 1; step <= stepLimit; step++) {
        if (abort.signal.aborted) {
          break;
        }

        let stepReply = '';
        let stepToolCalls: ToolCall[] = [];
        let stepDone = false;
        let stepDoneReason: string | undefined;
        let stepHadThinking = false;
        let stepError: { code: string; message: string } | undefined;
        let inThinkTag = false;
        let tagCarry = '';

        const emitSplitDelta = (rawDelta: string) => {
          let buf = tagCarry + rawDelta;
          tagCarry = '';

          while (buf.length > 0) {
            if (!inThinkTag) {
              const openIdx = buf.indexOf('<think>');
              if (openIdx !== -1) {
                const before = buf.slice(0, openIdx);
                if (before) {
                  stepReply += before;
                  fullReply += before;
                  this.postMessage({ type: 'assistantDelta', messageId, text: before });
                }
                inThinkTag = true;
                stepHadThinking = true;
                buf = buf.slice(openIdx + 7);
                continue;
              }
              // Keep potential partial "<think>" prefix at end of chunk
              const lastLt = buf.lastIndexOf('<');
              if (lastLt !== -1 && '<think>'.startsWith(buf.slice(lastLt))) {
                const safe = buf.slice(0, lastLt);
                if (safe) {
                  stepReply += safe;
                  fullReply += safe;
                  this.postMessage({ type: 'assistantDelta', messageId, text: safe });
                }
                tagCarry = buf.slice(lastLt);
                break;
              }
              stepReply += buf;
              fullReply += buf;
              this.postMessage({ type: 'assistantDelta', messageId, text: buf });
              break;
            } else {
              const closeIdx = buf.indexOf('</think>');
              if (closeIdx !== -1) {
                const thoughtPart = buf.slice(0, closeIdx);
                if (thoughtPart) {
                  this.postMessage({ type: 'thinkingDelta', messageId, text: thoughtPart });
                }
                inThinkTag = false;
                buf = buf.slice(closeIdx + 8);
                continue;
              }
              const lastLt = buf.lastIndexOf('<');
              if (lastLt !== -1 && '</think>'.startsWith(buf.slice(lastLt))) {
                const safeThought = buf.slice(0, lastLt);
                if (safeThought) {
                  this.postMessage({ type: 'thinkingDelta', messageId, text: safeThought });
                }
                tagCarry = buf.slice(lastLt);
                break;
              }
              this.postMessage({ type: 'thinkingDelta', messageId, text: buf });
              break;
            }
          }
        };

        const stepInputMessages = compactOlderToolResults(loopMessages, 2);
        for await (const event of provider.stream(stepInputMessages, {
          model: activeModel,
          numCtx: budgets.numCtx,
          numPredict: stepNumPredict,
          think: params.route === 'local' ? allowThink : undefined,
          tools: enableTools ? AGENT_TOOL_DEFINITIONS : undefined,
          signal: abort.signal,
        })) {
          if (event.type === 'loading') {
            this.postMessage({
              type: 'status',
              state: 'loading',
              text: `Loading ${event.model}...`,
            });
          } else if (event.type === 'thinking') {
            stepHadThinking = true;
            if (!firstTokenSeen) {
              firstTokenSeen = true;
              this.postMessage({
                type: 'status',
                state: 'running',
                text: `Thinking on ${activeModel}`,
              });
            }
            this.postMessage({
              type: 'thinkingDelta',
              messageId,
              text: event.text,
            });
          } else if (event.type === 'delta') {
            if (!firstTokenSeen) {
              firstTokenSeen = true;
              this.postMessage({
                type: 'status',
                state: 'running',
                text: `Running on ${activeModel}`,
              });
            }
            emitSplitDelta(event.text);
          } else if (event.type === 'tool_calls') {
            stepToolCalls = stepToolCalls.concat(event.calls);
          } else if (event.type === 'done') {
            if (tagCarry) {
              if (inThinkTag) {
                this.postMessage({ type: 'thinkingDelta', messageId, text: tagCarry });
              } else {
                stepReply += tagCarry;
                fullReply += tagCarry;
                this.postMessage({ type: 'assistantDelta', messageId, text: tagCarry });
              }
              tagCarry = '';
            }
            stepDone = true;
            stepDoneReason = event.doneReason;
            const approxPrompt = Math.max(
              1,
              Math.round(stepInputMessages.reduce((sum, m) => sum + m.content.length, 0) / 4),
            );
            totalPromptTokens += event.promptTokens ?? approxPrompt;
            totalCompletionTokens +=
              event.completionTokens ?? Math.max(1, Math.round(stepReply.length / 4));
            totalLatencyMs += event.latencyMs ?? 0;
            lastTps = event.tokensPerSec ?? lastTps;
          } else if (event.type === 'error') {
            stepError = { code: event.code, message: event.message };
          }
        }

        if (stepError) {
          this.postMessage({
            type: 'assistantError',
            messageId,
            text: stepError.message,
          });
          if (
            params.allowAutoEscalation &&
            stepError.code !== 'ABORTED' &&
            this.routeMode === 'auto' &&
            step === 1
          ) {
            await this.tryEscalateToCloud(
              params.promptText,
              params.taskKind,
              activeModel,
              stepError.code === 'UNREACHABLE' ? 'local_unavailable' : 'local_error',
              stepError.message,
            );
          }
          return;
        }

        if (!stepDone) {
          break;
        }

        const usedNativeTools = stepToolCalls.length > 0;
        if (!usedNativeTools && enableTools) {
          const textParsed = parseTextToolCalls(stepReply);
          stepToolCalls = textParsed.calls;
        }

        // If a reasoning model burned its token budget thinking without producing output or tools,
        // retry the step once in direct mode (think: false) with a larger output cap.
        if (
          params.route === 'local' &&
          !didDirectRetry &&
          stepReply.trim().length === 0 &&
          stepToolCalls.length === 0 &&
          (stepHadThinking || stepDoneReason === 'length')
        ) {
          didDirectRetry = true;
          allowThink = false;
          stepNumPredict = Math.max(stepNumPredict, 2048);
          firstTokenSeen = false;
          this.postMessage({
            type: 'status',
            state: 'running',
            text: `Retrying directly on ${activeModel} (think off)...`,
          });
          step--;
          continue;
        }

        if (stepDoneReason === 'length' && stepToolCalls.length === 0) {
          const truncNotice =
            stepReply.trim().length === 0
              ? `\n\nModel stopped at the output token limit (${stepNumPredict}) while thinking. Switch to qwen2.5-coder, keep code-y.ollama.think off, or use a Cloud preset.`
              : `\n\n> Output reached the ${stepNumPredict}-token limit. Ask to continue, or raise code-y.performance.numPredict.`;
          stepReply += truncNotice;
          fullReply += truncNotice;
          this.postMessage({ type: 'assistantDelta', messageId, text: truncNotice });
        }

        if (stepToolCalls.length > 0 && step < stepLimit) {
          loopMessages.push(
            usedNativeTools
              ? {
                  role: 'assistant',
                  content: stepReply,
                  tool_calls: stepToolCalls.map((c) => ({
                    id: c.id,
                    type: 'function',
                    function: { name: c.name, arguments: c.arguments },
                  })),
                }
              : { role: 'assistant', content: stepReply },
          );

          const READ_ONLY_TOOLS = new Set(['read_file', 'list_files', 'search_text']);
          const allReadOnly = stepToolCalls.every((tc) => READ_ONLY_TOOLS.has(tc.name));
          const execResults = allReadOnly
            ? await Promise.all(stepToolCalls.map((tc) => toolExecutor.execute(tc)))
            : await (async () => {
                const seq = [];
                for (const tc of stepToolCalls) {
                  seq.push(await toolExecutor.execute(tc));
                }
                return seq;
              })();

          for (let i = 0; i < stepToolCalls.length; i++) {
            const tc = stepToolCalls[i];
            const res = execResults[i];
            if (res.touchedFile) {
              touchedFiles.add(res.touchedFile);
              this.promptMemory.invalidateFile(res.touchedFile);
            }
            const argPreview =
              typeof tc.arguments.path === 'string'
                ? tc.arguments.path
                : typeof tc.arguments.cmd === 'string'
                  ? tc.arguments.cmd
                  : typeof tc.arguments.query === 'string'
                    ? tc.arguments.query
                    : '';
            const bytes = Buffer.byteLength(res.output, 'utf8');
            this.postMessage({
              type: 'stepLog',
              messageId,
              text: `Step ${step}/${MAX_AGENT_STEPS} · ${tc.name}(${argPreview}) → ${res.decision} (${bytes} B)`,
            });

            loopMessages.push(
              usedNativeTools
                ? {
                    role: 'tool',
                    tool_call_id: tc.id,
                    name: tc.name,
                    content: res.output,
                  }
                : {
                    role: 'user',
                    content: `Tool result for ${tc.name}:\n${res.output}\n\nContinue.`,
                  },
            );
          }
          fullReply += '\n';
          continue;
        }

        const tps = lastTps !== undefined ? `${lastTps} tok/s` : 'done';
        const memTag =
          dedup.stats.estimatedTokensSaved > 0
            ? ` · -${dedup.stats.estimatedTokensSaved} mem tok`
            : '';
        const speedHint =
          params.route === 'local' && lastTps !== undefined && lastTps < 12
            ? ' · pull qwen2.5-coder:7b or use Cloud for 5-40x speed'
            : '';
        const statusText = `${activeModel} · ${tps} · ${totalCompletionTokens} tokens${memTag}${speedHint}`;

        const validation = validateLocalReply({
          replyText: stepReply,
          taskKind: touchedFiles.size > 0 ? 'explain' : params.taskKind,
          documentText: targetDocText,
          cursorLine,
        });

        const willEscalate = Boolean(
          params.allowAutoEscalation &&
            touchedFiles.size === 0 &&
            !validation.valid &&
            validation.reason,
        );

        await this.usageLogger.logRequest({
          route: params.route,
          model: activeModel,
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
          latencyMs: totalLatencyMs,
          escalated: willEscalate,
          escalationReason: willEscalate ? validation.reason : undefined,
        });
        await this.statusBar.refresh();

        if (willEscalate && validation.reason) {
          await this.recordTaskJournalEntry({
            filesTouched: targetUri ? [vscode.workspace.asRelativePath(targetUri)] : [],
            outcome: 'escalated',
            route: params.route,
            promptText: params.promptText,
            replyText: '',
          });
          this.postMessage({
            type: 'assistantDone',
            messageId,
            statusText: `${statusText} (escalating: ${validation.reason})`,
          });
          await this.tryEscalateToCloud(
            params.promptText,
            params.taskKind,
            activeModel,
            validation.reason,
            validation.detail,
          );
          return;
        }

        if (touchedFiles.size > 0) {
          await this.recordTaskJournalEntry({
            filesTouched: Array.from(touchedFiles),
            outcome: 'accepted',
            route: params.route,
            promptText: params.promptText,
            replyText: stepReply,
          });
        }

        await this.chatHistory.append(workspaceKey, {
          id: messageId,
          role: 'assistant',
          text: stripToolCallBlocksForDisplay(fullReply),
          route: params.route,
          model: activeModel,
          escalatedFrom: params.escalatedFrom,
          statusText,
        });

        const fileGroups = this.groupBlocksByFile(
          validation.parsed.editBlocks,
          targetUri,
          cursorLine,
        );

        if (
          fileGroups.size > 0 ||
          validation.parsed.codeBlocks.length > 0 ||
          validation.parsed.proposedFiles.length > 0
        ) {
          this.pendingByMessage.set(messageId, {
            fileGroups,
            promptText: params.promptText,
            taskKind: params.taskKind,
            route: params.route,
            model: activeModel,
          });
        }

        const fileEdits = Array.from(fileGroups.values()).map((g) => ({
          filePath: g.filePath,
          blockCount: g.blocks.length,
        }));

        const proposedCommitMessage =
          params.taskKind === 'commit'
            ? stepReply
                .replace(/```[\s\S]*?```/g, (m) => m.replace(/```[^\n]*\n?|\n?```/g, ''))
                .trim()
                .split('\n')[0]
                ?.replace(/^["'`]+|["'`]+$/g, '')
            : undefined;

        const saveNoteCandidate = detectDurableFactCandidate(params.promptText);

        this.postMessage({
          type: 'assistantDone',
          messageId,
          statusText,
          fileEdits: fileEdits.length > 0 ? fileEdits : undefined,
          codeBlocks: fileEdits.length === 0 ? validation.parsed.codeBlocks : undefined,
          proposedFiles:
            validation.parsed.proposedFiles.length > 0
              ? validation.parsed.proposedFiles
              : undefined,
          proposedCommitMessage: proposedCommitMessage || undefined,
          saveNoteCandidate,
        });
        break;
      }
    } finally {
      if (this.activeAbort === abort) {
        this.activeAbort = undefined;
      }
    }
  }

  private groupBlocksByFile(
    blocks: SearchReplaceBlock[],
    fallbackUri?: vscode.Uri,
    cursorLine?: number,
  ): Map<string, FileEditGroup> {
    const groups = new Map<string, FileEditGroup>();
    const rootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

    for (const block of blocks) {
      let uri = fallbackUri;
      let label = fallbackUri ? vscode.workspace.asRelativePath(fallbackUri) : 'active-file';

      if (block.filePath && rootPath) {
        const resolved = resolveSafeWorkspacePath(rootPath, block.filePath);
        if (resolved) {
          uri = vscode.Uri.file(resolved);
          label = block.filePath;
        }
      }

      if (!uri) {
        continue;
      }

      const existing = groups.get(label);
      if (existing) {
        existing.blocks.push(block);
      } else {
        groups.set(label, {
          filePath: label,
          targetUri: uri,
          blocks: [block],
          cursorLine: uri.toString() === fallbackUri?.toString() ? cursorLine : undefined,
        });
      }
    }

    return groups;
  }

  private postMessage(message: unknown): void {
    void this.view?.webview.postMessage(message);
  }

  private getHtml(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.js'));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'webview', 'styles.css'));
    const nonce = getNonce();

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${styleUri}" rel="stylesheet" />
  <title>Code-Y</title>
</head>
<body>
  <div class="topbar">
    <div class="header-bar">
      <div class="header-actions">
        <span class="brand-dot" aria-hidden="true"></span>
        <button id="ollamaCtrlBtn" class="pill-btn" type="button" title="Start or Stop local Ollama server">Ollama</button>
        <button id="apiKeyBtn" class="pill-btn" type="button" title="Attach or update Cloud API Key">Add Key</button>
        <button id="privacyBadge" class="pill-btn" type="button" title="Cycle privacy level">Ask</button>
        <button id="refreshBtn" class="icon-only" type="button" title="Refresh local models" aria-label="Refresh local models">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.67"/><path d="M13.5 2.5v3h-3"/></svg>
        </button>
        <button id="dockRightBtn" class="icon-only" type="button" title="Move chat panel" aria-label="Move chat panel">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="11" rx="1.8"/><path d="M10 2.5v11"/></svg>
        </button>
        <button id="clearBtn" class="icon-only" type="button" title="New chat" aria-label="New chat">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg>
        </button>
      </div>
    </div>
    <div class="status-bar-row">
      <span id="statusLine" class="status-line idle">Ready</span>
      <button id="pullModelBtn" class="pill-btn hidden" type="button" title="Pull a local Ollama model">Pull Model</button>
    </div>
  </div>
  <div id="messages" class="messages" data-vscode-context='{"webviewSection":"messages","preventDefaultContextMenuItems":false}'></div>
  <div class="composer-wrap">
    <div class="composer">
      <div id="mentionPopup" class="mention-popup hidden"></div>
      <div id="contextChips" class="context-chips"></div>
      <textarea id="promptInput" rows="2" placeholder="Ask Code-Y to edit, explain, or build... (@ to mention files)" data-vscode-context='{"webviewSection":"input","preventDefaultContextMenuItems":false}'></textarea>
      <div class="composer-footer">
        <div class="composer-controls">
          <select id="routeSelect" class="mini-select" title="Routing mode">
            <option value="auto" selected>Auto</option>
            <option value="local">Local</option>
            <option value="cloud">Cloud</option>
          </select>
          <select id="modelSelect" class="mini-select model-select" title="Local Ollama model"></select>
          <select id="cloudPresetSelect" class="mini-select" title="Cloud preset">
            <option value="cerebras">Cerebras (Fast)</option>
            <option value="groq">Groq (Fast)</option>
            <option value="openrouter" selected>OpenRouter</option>
            <option value="deepseek">DeepSeek</option>
            <option value="zai">Z.AI</option>
            <option value="custom">Custom</option>
          </select>
          <select id="permissionSelect" class="mini-select" title="Tool permission mode">
            <option value="read-only">Read-only</option>
            <option value="ask" selected>Ask</option>
            <option value="auto-edit">Auto-edit</option>
          </select>
        </div>
        <div class="composer-actions">
          <button id="attachTerminalBtn" class="icon-only" type="button" title="Attach terminal output">&gt;_</button>
          <label class="hard-toggle" title="Route directly to Cloud">
            <input id="hardToggle" type="checkbox" />
            <span>Hard</span>
          </label>
          <button id="stopBtn" class="stop-btn hidden" type="button" title="Stop generation">Stop</button>
          <button id="sendBtn" class="send-btn" type="button" title="Send (Enter)" aria-label="Send message">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V3"/><path d="M3.5 7.5 8 3l4.5 4.5"/></svg>
          </button>
        </div>
      </div>
    </div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function getNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let value = '';
  for (let i = 0; i < 32; i++) {
    value += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return value;
}
