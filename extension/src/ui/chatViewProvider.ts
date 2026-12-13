import * as crypto from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { OllamaProvider } from '../providers/ollamaProvider';
import { LlamaServerProvider } from '../providers/llamaServerProvider';
import { APP_BYLINE, DEFAULT_LOCAL_MODEL } from '../brand';
import { OpenAICompatProvider } from '../providers/openaiCompatProvider';
import {
  estimateCloudRequestCostUsd,
  resolveCloudEndpoint,
  validateOllamaBaseUrl,
} from '../providers/cloudPresets';
import { CloudPresetId } from '../providers/cloudPresets';
import {
  classifyPlannerTask,
  selectContextByRelevance,
} from '../context/contextPlanner';
import {
  computeEstimateErrorPct,
  countMessagesTokensExact,
  countTextTokensExact,
} from '../context/tokenizer';
import { HistoryCompactor } from '../context/historyCompactor';
import { stripSecretsWithMap } from '../storage/sanitizer';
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
  SessionPromptMemory,
  stripToolCallBlocksForDisplay,
} from '../context/promptMemory';
import {
  budgetPromptMessages,
  estimateToolSchemaTokens,
  sanitizeHistoryForMode,
} from '../context/promptBudget';
import { parseModelResponse, SearchReplaceBlock } from '../edits/parser';
import {
  buildEditResponseGrammar,
  inspectEditCompletion,
  isEditIntentRequest,
  SEARCH_REPLACE_JSON_SCHEMA,
} from '../edits/editGrammar';
import {
  findNewDiagnosticErrors,
  readUriErrorMessages,
} from '../edits/diagnosticsGuard';
import {
  findSymbolPositionsInDocument,
  parseRenameRequest,
} from '../edits/renameHelper';
import { EditEngine, PendingEditPreview } from '../edits/editEngine';
import {
  ChatMode,
  decideEscalation,
  decideInitialRoute,
  EscalationLogEntry,
  PrivacyLevel,
  RouteMode,
} from '../router/router';
import { AgentCheckpointManager, UNDO_SCOPE_DISCLAIMER } from '../agent/checkpoint';
import { extractPlanFromModelTurn } from '../agent/planParser';
import { AgentRunBudget } from '../agent/runBudget';
import {
  detectProjectTestCommand,
  normalizeVerifyFailureSignature,
} from '../agent/verifyRunner';
import { truncateToolOutput } from '../tools/outputTruncator';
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
import {
  checkWorkspacePathSafety,
  isSensitiveRelativePath,
  PermissionMode,
} from '../tools/permissions';
import { ApprovalDecision, ToolExecutor } from '../tools/toolExecutor';
import {
  AGENT_TOOL_CALL_JSON_SCHEMA,
  AGENT_TOOL_DEFINITIONS,
  MAX_AGENT_STEPS,
  parseStructuredAgentToolResponse,
  parseTextToolCalls,
} from '../tools/toolProtocol';

const WEB_PAGE_HINT_RE = /\b(web\s*page|landing\s*page|webpage|homepage|website)\b/i;
const WEB_PAGE_CANDIDATES = [
  'docs/index.html',
  'index.html',
  'src/app/page.tsx',
  'src/app/page.jsx',
  'src/app/page.js',
  'app/page.tsx',
  'app/page.js',
  'pages/index.tsx',
  'pages/index.js',
];

/**
 * Matches workspace files referenced in natural language (or web-page synonyms) without requiring `@file`,
 * while always excluding sensitive deny-listed paths.
 */
export function resolveImplicitMentionedPaths(
  promptText: string,
  workspaceFiles: string[],
  existingMentions: string[] = [],
  activeFilePath?: string,
): string[] {
  const already = new Set([...existingMentions, ...(activeFilePath ? [activeFilePath] : [])]);
  const lowerPrompt = promptText.toLowerCase();
  const matches: string[] = [];

  const addIfSafe = (rel: string) => {
    if (matches.length >= 2 || already.has(rel) || isSensitiveRelativePath(rel)) {
      return;
    }
    already.add(rel);
    matches.push(rel);
  };

  for (const rel of workspaceFiles) {
    if (matches.length >= 2) break;
    const base = path.posix.basename(rel);
    if (
      (rel.includes('/') && lowerPrompt.includes(rel.toLowerCase())) ||
      (base.includes('.') && base.length >= 4 && new RegExp(`\\b${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(promptText))
    ) {
      addIfSafe(rel);
    }
  }

  if (matches.length === 0 && WEB_PAGE_HINT_RE.test(promptText)) {
    for (const candidate of WEB_PAGE_CANDIDATES) {
      if (workspaceFiles.includes(candidate)) {
        addIfSafe(candidate);
        break;
      }
    }
    if (matches.length === 0) {
      const anyHtml = workspaceFiles.find((f) => /\.html?$/i.test(f));
      if (anyHtml) {
        addIfSafe(anyHtml);
      }
    }
  }

  return matches;
}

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
  redactionTable?: Map<string, string>;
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
  private chatMode: ChatMode = 'edit';
  private permissionMode: PermissionMode = 'ask';
  private confirmedRedactionDisable = false;
  private refreshTimer?: NodeJS.Timeout;
  private readonly pendingByMessage = new Map<string, PendingMessageContext>();
  private readonly pendingApprovals = new Map<string, (decision: ApprovalDecision) => void>();
  private readonly pendingQuestions = new Map<string, (answer: string | null) => void>();
  private readonly pendingPromptCleanups = new Set<() => void>();
  private readonly checkpointsByRun = new Map<string, AgentCheckpointManager>();
  private readonly promptMemory = new SessionPromptMemory();
  private readonly historyCompactor = new HistoryCompactor({ keepRecentTurns: 4, epochSizeTurns: 4 });
  private attachedTerminalOutput?: string;
  private activeRunPromise?: Promise<void>;
  private lastLocalNumCtx = 6144;
  private readonly promptCalibrationByModel = new Map<string, number>();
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
    private readonly llamaServerProvider?: LlamaServerProvider,
    private readonly storageDir?: string,
    private readonly outputChannel?: vscode.OutputChannel,
    private readonly runtimeOptions?: {
      approvalTimeoutMs?: number;
      connectTimeoutMs?: number;
      firstTokenTimeoutMs?: number;
      idleTimeoutMs?: number;
    },
  ) {
    this.selectedModel = this.readGlobalOrDefault('ollama.model', DEFAULT_LOCAL_MODEL);
    this.routeMode = this.readGlobalOrDefault<RouteMode>('routing.mode', 'auto');
    const configuredChat = this.readGlobalOrDefault<ChatMode>('chat.mode', 'edit');
    this.chatMode = configuredChat === 'ask' || configuredChat === 'agent' ? configuredChat : 'edit';
    const configuredPerm = this.readGlobalOrDefault<PermissionMode>('permissions.mode', 'ask');
    this.permissionMode = vscode.workspace.isTrusted ? configuredPerm : 'read-only';
  }

  private readGlobalOrDefault<T>(key: string, fallback: T): T {
    const inspected = vscode.workspace.getConfiguration('code-y').inspect<T>(key);
    return inspected?.globalValue ?? inspected?.defaultValue ?? fallback;
  }

  private async updateGlobalConfig(key: string, value: unknown): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('code-y');
    const inspected = cfg.inspect(key);
    if (!inspected || inspected.defaultValue === undefined) {
      this.debugLog('config.skipUnregistered', { key });
      return;
    }
    try {
      await cfg.update(key, value, vscode.ConfigurationTarget.Global);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/not a registered configuration/i.test(msg)) {
        this.debugLog('config.unregistered', { key });
        return;
      }
      throw err;
    }
  }

  private cancelActiveRun(): void {
    this.activeAbort?.abort();
    for (const cleanup of [...this.pendingPromptCleanups]) {
      cleanup();
    }
    this.pendingPromptCleanups.clear();
    for (const [reqId, resolve] of this.pendingApprovals.entries()) {
      this.pendingApprovals.delete(reqId);
      this.postMessage({ type: 'dismissPrompt', requestId: reqId });
      resolve('reject');
    }
    for (const [qId, resolve] of this.pendingQuestions.entries()) {
      this.pendingQuestions.delete(qId);
      this.postMessage({ type: 'dismissPrompt', requestId: qId });
      resolve(null);
    }
  }

  private prunePendingByMessage(maxKeep = 20): void {
    while (this.pendingByMessage.size > maxKeep) {
      const oldestKey = this.pendingByMessage.keys().next().value;
      if (!oldestKey) break;
      this.pendingByMessage.delete(oldestKey);
    }
  }

  private waitForUserPrompt<T>(params: {
    requestId: string;
    messageId: string;
    waitingText: string;
    timeoutFallback: T;
    abortFallback: T;
    signal: AbortSignal;
    registry: Map<string, (value: T) => void>;
    onTimeoutMessage: () => void;
    sendPrompt: () => void;
  }): Promise<T> {
    const timeoutMs = this.runtimeOptions?.approvalTimeoutMs ?? 120_000;
    return new Promise<T>((resolve) => {
      if (params.signal.aborted) {
        resolve(params.abortFallback);
        return;
      }
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (value: T) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        params.signal.removeEventListener('abort', onAbort);
        params.registry.delete(params.requestId);
        this.pendingPromptCleanups.delete(cleanupOnStop);
        resolve(value);
      };

      const onAbort = () => {
        this.postMessage({ type: 'dismissPrompt', requestId: params.requestId });
        finish(params.abortFallback);
      };

      const cleanupOnStop = () => onAbort();
      this.pendingPromptCleanups.add(cleanupOnStop);
      params.signal.addEventListener('abort', onAbort, { once: true });

      params.registry.set(params.requestId, (val) => finish(val));
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.postMessage({ type: 'dismissPrompt', requestId: params.requestId });
          params.onTimeoutMessage();
          finish(params.timeoutFallback);
        }, timeoutMs);
      }

      this.postMessage({ type: 'status', state: 'loading', text: params.waitingText });
      params.sendPrompt();
    });
  }

  private debugLog(event: string, meta?: Record<string, unknown>): void {
    if (!this.outputChannel) {
      return;
    }
    const suffix = meta ? ` ${JSON.stringify(meta)}` : '';
    this.outputChannel.appendLine(`[${new Date().toISOString()}] ${event}${suffix}`);
  }

  public clearCheckpointsInMemory(): void {
    this.checkpointsByRun.clear();
  }

  public resetInMemoryState(): void {
    this.promptMemory.reset();
    this.historyCompactor.reset();
    this.pendingByMessage.clear();
    this.checkpointsByRun.clear();
    this.postMessage({ type: 'historyCleared' });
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
            byline: APP_BYLINE,
            chatMode: this.chatMode,
            routeMode: this.routeMode,
            permissionMode: vscode.workspace.isTrusted ? this.permissionMode : 'read-only',
            privacyLevel: this.getPrivacyLevel(),
            cloudPreset: this.readGlobalOrDefault<CloudPresetId>('cloud.preset', 'openrouter'),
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
          await this.updateGlobalConfig('ollama.model', model);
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
            await this.updateGlobalConfig('routing.mode', route);
          }
          break;
        }
        case 'selectChatMode': {
          const cm = msg.chatMode;
          if (cm === 'ask' || cm === 'edit' || cm === 'agent') {
            this.chatMode = cm;
            await this.updateGlobalConfig('chat.mode', cm);
          }
          break;
        }
        case 'selectPermission': {
          const mode = msg.permissionMode;
          if (!vscode.workspace.isTrusted) {
            this.permissionMode = 'read-only';
            this.postMessage({ type: 'permissionMode', permissionMode: 'read-only' });
            this.postMessage({
              type: 'status',
              state: 'error',
              text: 'Workspace is untrusted: permission mode is locked to Read-only.',
            });
            break;
          }
          if (mode === 'read-only' || mode === 'ask' || mode === 'auto-edit') {
            this.permissionMode = mode;
            await this.updateGlobalConfig('permissions.mode', mode);
          }
          break;
        }
        case 'selectCloudPreset': {
          const preset = String(msg.preset ?? '');
          if (['custom', 'openrouter', 'groq', 'cerebras', 'deepseek', 'zai'].includes(preset)) {
            await this.updateGlobalConfig('cloud.preset', preset);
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
          await this.updateGlobalConfig('privacy.level', next);
          this.postMessage({ type: 'privacyLevel', privacyLevel: next });
          break;
        }
        case 'moveChatRight': {
          await vscode.commands.executeCommand('code-y.moveChatRight');
          break;
        }
        case 'clearHistory': {
          this.promptMemory.reset();
          this.historyCompactor.reset();
          this.pendingByMessage.clear();
          await this.chatHistory.clear(this.getWorkspaceKey());
          this.postMessage({ type: 'contextBudgetHint', show: false });
          this.postMessage({ type: 'historyCleared' });
          break;
        }
        case 'newChatWithSummary': {
          if (this.activeAbort) {
            this.cancelActiveRun();
            if (this.activeRunPromise) {
              await Promise.race([
                this.activeRunPromise.catch(() => {}),
                new Promise<void>((r) => setTimeout(r, 300)),
              ]);
            }
          }
          const workspaceKey = this.getWorkspaceKey();
          await this.chatHistory.load(workspaceKey);
          const allMsgs = this.chatHistory.toAllMessages();
          const summary =
            allMsgs.length > 0 ? this.historyCompactor.buildCarryOverSummary(allMsgs) : '';
          this.promptMemory.reset();
          this.historyCompactor.reset();
          this.pendingByMessage.clear();
          await this.chatHistory.clear(workspaceKey);
          this.postMessage({ type: 'contextBudgetHint', show: false });
          this.postMessage({ type: 'historyCleared' });
          if (summary) {
            const summaryId = `sum_${Date.now()}`;
            const carryText = `**Session Summary (carried over)**\n\n${summary}`;
            await this.chatHistory.append(workspaceKey, {
              id: summaryId,
              role: 'assistant',
              text: carryText,
              chatMode: this.chatMode,
              route: 'local',
              model: 'session-summary',
              statusText: 'Carry-over summary',
            });
            this.postMessage({
              type: 'assistantStart',
              messageId: summaryId,
              route: 'local',
              model: 'session-summary',
              chatMode: this.chatMode,
            });
            this.postMessage({ type: 'assistantDelta', messageId: summaryId, text: carryText });
            this.postMessage({
              type: 'assistantDone',
              messageId: summaryId,
              statusText: 'Carry-over summary ready',
            });
          }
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
          const cm = msg.chatMode;
          if (cm === 'ask' || cm === 'edit' || cm === 'agent') {
            this.chatMode = cm;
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
        case 'editPrompt': {
          const targetId = String(msg.messageId ?? '').trim();
          const newText = String(msg.text ?? '').trim();
          const route = msg.routeMode;
          if (route === 'auto' || route === 'local' || route === 'cloud') {
            this.routeMode = route;
          }
          const cm = msg.chatMode;
          if (cm === 'ask' || cm === 'edit' || cm === 'agent') {
            this.chatMode = cm;
          }
          if (targetId && newText) {
            if (this.activeAbort) {
              this.cancelActiveRun();
            }
            const workspaceKey = this.getWorkspaceKey();
            await this.chatHistory.truncateFrom(workspaceKey, targetId);
            this.promptMemory.reset();
            this.historyCompactor.reset();
            this.postMessage({ type: 'rewindTo', messageId: targetId });
            const mentioned = Array.isArray(msg.mentionedFiles)
              ? msg.mentionedFiles.map(String)
              : [];
            const term = this.attachedTerminalOutput;
            this.attachedTerminalOutput = undefined;
            await this.handlePrompt(newText, {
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
          this.cancelActiveRun();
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
        case 'agentQuestionResponse': {
          const qId = String(msg.requestId ?? '');
          const resolver = this.pendingQuestions.get(qId);
          if (resolver) {
            this.pendingQuestions.delete(qId);
            const ans = typeof msg.answer === 'string' ? msg.answer.trim().slice(0, 2000) : '';
            resolver(ans || null);
          }
          break;
        }
        case 'undoAgentRun': {
          if (!vscode.workspace.isTrusted) {
            void vscode.window.showWarningMessage('Undo checkpoint restore is disabled in untrusted workspaces.');
            break;
          }
          const runId = String(msg.messageId ?? '');
          const cp = this.checkpointsByRun.get(runId);
          if (!cp) {
            void vscode.window.showWarningMessage('Checkpoint for this run is no longer available.');
            break;
          }
          const restore = await cp.restoreAll();
          for (const rel of [...restore.restoredFiles, ...restore.deletedFiles]) {
            this.promptMemory.invalidateFile(rel);
          }
          this.checkpointsByRun.delete(runId);
          this.postMessage({
            type: 'agentUndoDone',
            messageId: runId,
            restoredCount: restore.restoredFiles.length,
            deletedCount: restore.deletedFiles.length,
            warnings: restore.externalChangeWarnings,
          });
          if (restore.externalChangeWarnings.length > 0) {
            void vscode.window.showWarningMessage(
              `Workspace files restored, but command side effects outside workspace remain: ${restore.externalChangeWarnings.join('; ')}`,
            );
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
          if (!vscode.workspace.isTrusted) {
            void vscode.window.showWarningMessage('File creation is disabled in untrusted workspaces.');
            break;
          }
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
          if (!vscode.workspace.isTrusted) {
            void vscode.window.showWarningMessage('Git commits are disabled in untrusted workspaces.');
            break;
          }
          const commitMessage = String(msg.message ?? '').trim();
          if (commitMessage) {
            await confirmAndCommit(commitMessage);
          }
          break;
        }
          case 'saveProjectNote': {
            if (!vscode.workspace.isTrusted) {
              void vscode.window.showWarningMessage('Project notes are disabled in untrusted workspaces.');
              break;
            }
            const note = String(msg.note ?? '').trim().slice(0, 500);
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
    const docChangeListener = vscode.workspace.onDidChangeTextDocument?.((e) => {
      if (e.document?.uri?.scheme === 'file') {
        this.promptMemory.invalidateFile(vscode.workspace.asRelativePath(e.document.uri));
      }
    });
    const docSaveListener = vscode.workspace.onDidSaveTextDocument?.((doc) => {
      if (doc?.uri?.scheme === 'file') {
        this.promptMemory.invalidateFile(vscode.workspace.asRelativePath(doc.uri));
      }
    });
    const renameListener = vscode.workspace.onDidRenameFiles?.((e) => {
      for (const f of e.files) {
        this.promptMemory.invalidateFile(vscode.workspace.asRelativePath(f.oldUri));
        this.promptMemory.invalidateFile(vscode.workspace.asRelativePath(f.newUri));
      }
    });
    const deleteListener = vscode.workspace.onDidDeleteFiles?.((e) => {
      for (const f of e.files) {
        this.promptMemory.invalidateFile(vscode.workspace.asRelativePath(f));
      }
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
      docChangeListener?.dispose();
      docSaveListener?.dispose();
      renameListener?.dispose();
      deleteListener?.dispose();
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
    if (!model || !this.ollamaOnline || this.activeAbort) {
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
    const preset = this.readGlobalOrDefault<CloudPresetId>('cloud.preset', 'openrouter');
    return resolveCloudEndpoint(
      preset,
      this.readGlobalOrDefault<string>('cloud.baseUrl', ''),
      this.readGlobalOrDefault<string>('cloud.model', ''),
    ).model;
  }

  private getCloudDestinationSummary(): { host: string; model: string } {
    const preset = this.readGlobalOrDefault<CloudPresetId>('cloud.preset', 'openrouter');
    const resolved = resolveCloudEndpoint(
      preset,
      this.readGlobalOrDefault<string>('cloud.baseUrl', ''),
      this.readGlobalOrDefault<string>('cloud.model', ''),
    );
    let host = resolved.baseUrl;
    try {
      host = new URL(resolved.baseUrl).host;
    } catch {
      // Keep raw string if invalid; OpenAICompatProvider validates strictly before sending
    }
    return { host, model: resolved.model };
  }

  private getPrivacyLevel(): PrivacyLevel {
    return this.readGlobalOrDefault<PrivacyLevel>('privacy.level', 'ask-before-cloud');
  }

  private async confirmCloudCall(reason: string, contextSummary?: string): Promise<boolean> {
    const dest = this.getCloudDestinationSummary();
    const detailLine = contextSummary ? `\nContext: ${contextSummary}` : '';
    const choice = await vscode.window.showInformationMessage(
      `Code-Y wants to call cloud host "${dest.host}" (${dest.model}) — ${reason}.${detailLine}`,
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

  private buildDeterministicJournalSummary(params: {
    filesTouched: string[];
    outcome: 'accepted' | 'rejected' | 'escalated';
    promptText: string;
  }): string {
    const outcomeLabel =
      params.outcome === 'accepted'
        ? 'Applied'
        : params.outcome === 'escalated'
          ? 'Escalated'
          : 'Rejected';
    const fileLabel = params.filesTouched.length > 0 ? params.filesTouched.slice(0, 3).join(', ') : 'chat';
    const firstWords = params.promptText.replace(/\s+/g, ' ').trim().split(' ').slice(0, 10).join(' ');
    return sanitizeJournalLine(`${outcomeLabel} (${this.chatMode}) ${fileLabel}: ${firstWords}`, 25);
  }

  private async summarizeTaskWithLocalModel(
    promptText: string,
    replyText: string,
    filesTouched: string[],
  ): Promise<string | undefined> {
    // Only run when opt-in, idle (never during a foreground run), and using the already-loaded
    // model + fixed num_ctx (never swap to models.fast mid-session).
    if (this.activeAbort || !this.ollamaOnline) {
      return undefined;
    }
    const model =
      this.lastLoadedLocalModel ||
      this.selectedModel ||
      this.cachedModels[0]?.id;
    if (!model) {
      return undefined;
    }
    const fixedNumCtx = this.lastLocalNumCtx || this.readGlobalOrDefault<number>('performance.numCtx', 6144);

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
        { model, numPredict: 64, numCtx: fixedNumCtx, temperature: 0.1, think: false },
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
    let summary = this.buildDeterministicJournalSummary({
      filesTouched: params.filesTouched,
      outcome: params.outcome,
      promptText: params.promptText,
    });
    const useModelSummary = this.readGlobalOrDefault<boolean>('journal.modelSummaries', false);
    if (params.outcome === 'accepted' && useModelSummary && !this.activeAbort && this.ollamaOnline) {
      const modelLine = await this.summarizeTaskWithLocalModel(
        params.promptText,
        params.replyText,
        params.filesTouched,
      );
      if (modelLine) {
        summary = modelLine;
      }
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

  setConfirmedRedactionDisable(confirmed: boolean): void {
    this.confirmedRedactionDisable = confirmed;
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
      const prepared = this.editEngine.prepareEdit(
        doc,
        group.blocks,
        group.cursorLine,
        pending.redactionTable,
      );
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
      this.historyCompactor.pinDecision(`Rejected edit to ${filePath}`);
      this.historyCompactor.pinFile(filePath);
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

    const applyRes = await this.editEngine.applyPreviewDetailed(group.preview);
    if (!applyRes.applied) {
      if (applyRes.revertedForDiagnostics) {
        const detail =
          applyRes.newErrors?.slice(0, 3).join('; ') ||
          'Diagnostics reported new error(s) after applying edit.';
        this.historyCompactor.pinDecision(`Reverted edit to ${filePath}`);
        this.historyCompactor.pinError(detail);
        this.historyCompactor.pinFile(filePath);
        this.postMessage({ type: 'editOutcome', messageId, filePath, outcome: 'rejected' });
        this.postMessage({
          type: 'status',
          state: 'error',
          text: `Reverted edit to ${filePath}: ${detail}`,
        });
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
            'syntax_error_after_apply',
            detail,
          );
        }
        return;
      }
      void vscode.window.showErrorMessage(`Failed to apply edit to ${filePath}.`);
      return;
    }

    this.postMessage({ type: 'editOutcome', messageId, filePath, outcome: 'applied' });
    this.promptMemory.invalidateFile(filePath);
    await this.chatHistory.appendOutcomeNote(this.getWorkspaceKey(), messageId, `Applied edit to ${filePath}`);
    await this.recordTaskJournalEntry({
      filesTouched: [filePath],
      outcome: 'accepted',
      route: pending.route,
      promptText: pending.promptText,
      replyText: group.blocks.map((b) => b.replace).join('\n'),
    });
  }

  private async tryEscalateToCloud(
    promptText: string,
    taskKind: TaskKind,
    fromModel: string,
    failureReason: EscalationLogEntry['reason'],
    detail?: string,
  ): Promise<boolean> {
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
      return false;
    }

    if (esc.requiresCloudApproval) {
      const approved = await this.confirmCloudCall(esc.reason);
      if (!approved) {
        this.postMessage({ type: 'status', state: 'idle', text: 'Cloud escalation cancelled.' });
        return false;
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
    return true;
  }

  private async tryHandleRenameRequest(promptText: string): Promise<boolean> {
    const parsed = parseRenameRequest(promptText);
    const editor = vscode.window.activeTextEditor;
    if (!parsed || !editor || !vscode.workspace.isTrusted || this.permissionMode === 'read-only') {
      return false;
    }

    const doc = editor.document;
    const positions = findSymbolPositionsInDocument(
      doc.getText(),
      parsed.fromName,
      editor.selection.active.line,
    );
    if (positions.length === 0) {
      return false;
    }

    let workspaceEdit: vscode.WorkspaceEdit | undefined;
    for (const candidate of positions.slice(0, 3)) {
      try {
        const res = await vscode.commands.executeCommand<vscode.WorkspaceEdit | undefined>(
          'vscode.executeDocumentRenameProvider',
          doc.uri,
          new vscode.Position(candidate.line, candidate.character),
          parsed.toName,
        );
        if (res && res.size > 0) {
          workspaceEdit = res;
          break;
        }
      } catch {
        // No rename provider at this position or language has no rename support; try next or fall back to model.
      }
    }

    if (!workspaceEdit) {
      return false;
    }

    const snapshots: Array<{ uri: vscode.Uri; originalText: string; beforeErrors: string[] }> = [];
    for (const [uri] of workspaceEdit.entries()) {
      const targetDoc = await vscode.workspace.openTextDocument(uri);
      snapshots.push({
        uri,
        originalText: targetDoc.getText(),
        beforeErrors: readUriErrorMessages(uri),
      });
    }

    const applied = await vscode.workspace.applyEdit(workspaceEdit);
    if (!applied) {
      return false;
    }

    await new Promise((r) => setTimeout(r, 250));
    const addedErrors: string[] = [];
    for (const snap of snapshots) {
      const afterErrors = readUriErrorMessages(snap.uri);
      addedErrors.push(...findNewDiagnosticErrors(snap.beforeErrors, afterErrors));
    }

    if (addedErrors.length > 0) {
      const revertEdit = new vscode.WorkspaceEdit();
      for (const snap of snapshots) {
        const curDoc = await vscode.workspace.openTextDocument(snap.uri);
        const fullRange = new vscode.Range(
          curDoc.positionAt(0),
          curDoc.positionAt(curDoc.getText().length),
        );
        revertEdit.replace(snap.uri, fullRange, snap.originalText);
      }
      await vscode.workspace.applyEdit(revertEdit);
      void vscode.window.showWarningMessage(
        `Code-Y reverted rename "${parsed.fromName}" -> "${parsed.toName}" because diagnostics reported new error(s): ${addedErrors.slice(0, 2).join('; ')}`,
      );
      return false;
    }

    const touchedPaths = snapshots.map((s) => vscode.workspace.asRelativePath(s.uri));
    for (const rel of touchedPaths) {
      this.promptMemory.invalidateFile(rel);
    }

    const workspaceKey = this.getWorkspaceKey();
    const messageId = `rename_${Date.now()}`;
    const summaryText = `Renamed \`${parsed.fromName}\` to \`${parsed.toName}\` across ${touchedPaths.length} file(s) using VS Code's rename provider (undoable with Cmd+Z).`;

    const userMessageId = `usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    this.postMessage({ type: 'userMessage', messageId: userMessageId, text: promptText });
    this.postMessage({
      type: 'assistantStart',
      messageId,
      route: 'local',
      model: 'vscode-rename',
      chatMode: this.chatMode,
    });
    this.postMessage({ type: 'assistantDelta', messageId, text: summaryText });
    this.postMessage({
      type: 'assistantDone',
      messageId,
      statusText: 'VS Code Rename Provider',
    });

    await this.chatHistory.append(workspaceKey, {
      id: userMessageId,
      role: 'user',
      text: promptText,
      chatMode: this.chatMode,
    });
    await this.chatHistory.append(workspaceKey, {
      id: messageId,
      role: 'assistant',
      text: summaryText,
      chatMode: this.chatMode,
      route: 'local',
      model: 'vscode-rename',
      statusText: 'VS Code Rename Provider',
    });
    await this.recordTaskJournalEntry({
      filesTouched: touchedPaths,
      outcome: 'accepted',
      route: 'local',
      promptText,
      replyText: summaryText,
    });
    return true;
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
      this.cancelActiveRun();
      if (this.activeRunPromise) {
        await Promise.race([
          this.activeRunPromise.catch(() => {}),
          new Promise<void>((r) => setTimeout(r, 300)),
        ]);
      }
    }

    try {
    if (this.chatMode !== 'ask' && (await this.tryHandleRenameRequest(promptText))) {
      return;
    }

    if (this.cachedModels.length === 0) {
      await this.refreshModels();
    }

    const privacyLevel = this.getPrivacyLevel();
    const hasCloudKey = await this.secretStore.hasCloudApiKey();
    const contextSnapshot = await gatherEditorContext(opts?.mentionedFiles ?? []);
    const implicitMentions = resolveImplicitMentionedPaths(
      promptText,
      contextSnapshot.workspaceFiles,
      opts?.mentionedFiles ?? [],
      contextSnapshot.activeFilePath,
    );
    const effectiveMentionedFiles = [...(opts?.mentionedFiles ?? []), ...implicitMentions];
    const taskKind =
      this.chatMode === 'ask' ? 'explain' : classifyTaskKind(promptText, opts?.isDebug);

    const decision = decideInitialRoute({
      mode: this.routeMode,
      chatMode: this.chatMode,
      privacyLevel,
      prompt: promptText,
      userMarkedHard: opts?.userMarkedHard,
      openFileCount: contextSnapshot.openTabs.length,
      contextLineCount: contextSnapshot.totalLines ?? 0,
      localAvailable: this.ollamaOnline && this.cachedModels.length > 0,
      hasCloudKey,
    });

    if (decision.route === 'blocked') {
      const blockedUserId = `usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      this.postMessage({ type: 'userMessage', messageId: blockedUserId, text: promptText });
      const errMsgId = `err_${Date.now()}`;
      this.postMessage({
        type: 'assistantStart',
        messageId: errMsgId,
        route: this.routeMode === 'cloud' ? 'cloud' : 'local',
        model: 'system',
        chatMode: this.chatMode,
      });
      this.postMessage({
        type: 'assistantError',
        messageId: errMsgId,
        text: `${decision.reason} Click "Start Ollama" or open Settings (⚙) to add a cloud API key.`,
        canRetry: true,
        promptText,
      });
      this.postMessage({ type: 'status', state: 'error', text: decision.reason });
      return;
    }

    if (decision.route === 'cloud' && decision.requiresCloudApproval) {
      const ctxParts = [
        contextSnapshot.activeFilePath ? `active: ${contextSnapshot.activeFilePath}` : '',
        opts?.mentionedFiles?.length ? `${opts.mentionedFiles.length} @file(s)` : '',
        opts?.terminalOutput ? 'terminal output' : '',
      ].filter(Boolean);
      const approved = await this.confirmCloudCall(
        decision.reason,
        ctxParts.length > 0 ? ctxParts.join(', ') : 'prompt only',
      );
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

    const userMessageId = `usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    this.postMessage({ type: 'userMessage', messageId: userMessageId, text: promptText });
    await this.chatHistory.append(this.getWorkspaceKey(), {
      id: userMessageId,
      role: 'user',
      text: promptText,
      chatMode: this.chatMode,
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
        chatMode: this.chatMode,
      });
      this.postMessage({
        type: 'assistantError',
        messageId: errMsgId,
        text: msgText,
        canRetry: true,
        promptText,
      });
      this.postMessage({ type: 'status', state: 'error', text: msgText });
      return;
    }

    await this.runSingleRoute({
      route: decision.route,
      model: targetModel,
      promptText,
      taskKind,
      userMessageId,
      terminalOutput: opts?.terminalOutput,
      escalatedFrom: decision.fallbackFromLocal ? 'ollama (offline)' : undefined,
      allowAutoEscalation: this.routeMode === 'auto' && decision.route === 'local',
      includeActiveFile: opts?.includeActiveFile,
      includeSelection: opts?.includeSelection,
      includeOpenTabs: opts?.includeOpenTabs,
      mentionedFiles: effectiveMentionedFiles,
    });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errMsgId = `err_${Date.now()}`;
      this.postMessage({
        type: 'assistantStart',
        messageId: errMsgId,
        route: this.routeMode === 'cloud' ? 'cloud' : 'local',
        model: 'system',
        chatMode: this.chatMode,
      });
      this.postMessage({
        type: 'assistantError',
        messageId: errMsgId,
        text: msg || 'Request failed before starting.',
        canRetry: true,
        promptText,
      });
      this.postMessage({ type: 'status', state: 'error', text: msg });
    }
  }

  private async runSingleRoute(params: {
    route: 'local' | 'cloud';
    model: string;
    promptText: string;
    taskKind: TaskKind;
    userMessageId?: string;
    terminalOutput?: string;
    escalatedFrom?: string;
    allowAutoEscalation: boolean;
    includeActiveFile?: boolean;
    includeSelection?: boolean;
    includeOpenTabs?: boolean;
    mentionedFiles?: string[];
  }): Promise<void> {
    const messageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const abort = new AbortController();
    this.activeAbort = abort;
    let startedCard = false;
    let terminalSent = false;
    let agentCheckpoint: AgentCheckpointManager | undefined;
    let activeModel = params.model;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    const touchedFiles = new Set<string>();

    const checkpointExtras = () => {
      const hasCheckpoint = Boolean(agentCheckpoint?.hasMutations());
      if (hasCheckpoint && agentCheckpoint) {
        this.checkpointsByRun.set(messageId, agentCheckpoint);
      }
      return {
        hasCheckpoint,
        undoDisclaimer: hasCheckpoint ? UNDO_SCOPE_DISCLAIMER : undefined,
        externalWarnings: agentCheckpoint?.getExternalChangeWarnings(),
      };
    };

    const ensureAssistantCard = () => {
      if (startedCard) return;
      startedCard = true;
      this.postMessage({
        type: 'assistantStart',
        messageId,
        route: params.route,
        model: activeModel,
        chatMode: this.chatMode,
        escalatedFrom: params.escalatedFrom,
      });
    };

    const sendTerminalDone = (payload: Record<string, unknown>) => {
      if (terminalSent) return;
      terminalSent = true;
      ensureAssistantCard();
      this.postMessage({
        type: 'assistantDone',
        messageId,
        ...checkpointExtras(),
        ...payload,
      });
    };

    const sendTerminalError = (text: string, code: string) => {
      if (terminalSent) return;
      terminalSent = true;
      ensureAssistantCard();
      this.postMessage({
        type: 'assistantError',
        messageId,
        text,
        canRetry: code !== 'ABORTED' && code !== 'AUTH',
        promptText: params.promptText,
        ...checkpointExtras(),
      });
    };

    const runWork = (async () => {
    try {
    const activeEditor = vscode.window.activeTextEditor;
    const targetUri = activeEditor?.document.uri;
    const targetDocText = activeEditor?.document.getText();
    const cursorLine = activeEditor?.selection.active.line;
    const contextSnapshot = await gatherEditorContext(params.mentionedFiles ?? []);
    const workspaceKey = this.getWorkspaceKey();
    await this.chatHistory.load(workspaceKey);

    const sendJournalToCloud = this.readGlobalOrDefault<boolean>('privacy.sendJournalToCloud', false);

    const journalSummaryBlock =
      params.route === 'local' || sendJournalToCloud
        ? await this.taskJournal.buildPromptHistoryBlock(
            this.getWorkspaceProjectName(),
            params.promptText,
          )
        : undefined;

    const rootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const projectNotesBlock = rootPath
      ? await readProjectNotesBlock(rootPath, vscode.workspace.isTrusted)
      : undefined;

    const needsWorkspaceTools =
      params.taskKind === 'debug' ||
      /\b(create|new\s+file|mkdir|folder|run|test|build|install|search|find|grep|across|all\s+files|from\s+a\s+to\s+z|website|social\s+network|pages|refactor|connect)\b/i.test(
        params.promptText,
      ) ||
      Boolean(params.mentionedFiles && params.mentionedFiles.length > 0) ||
      !contextSnapshot.activeFilePath;
    const enableTools =
      vscode.workspace.isTrusted &&
      this.chatMode !== 'ask' &&
      (this.chatMode === 'agent' ||
        (params.taskKind !== 'commit' && params.taskKind !== 'explain' && needsWorkspaceTools));

    const cfg = vscode.workspace.getConfiguration('code-y');
    const appBool = (key: string, fallback: boolean): boolean => {
      const inspected = cfg.inspect<boolean>(key);
      return inspected?.globalValue ?? inspected?.defaultValue ?? fallback;
    };
    const appString = (key: string, fallback = ''): string => {
      const inspected = cfg.inspect<string>(key);
      return (inspected?.globalValue ?? inspected?.defaultValue ?? fallback).trim();
    };
    const appNumber = (key: string, fallback: number): number => {
      const inspected = cfg.inspect<number>(key);
      return inspected?.globalValue ?? inspected?.defaultValue ?? fallback;
    };

    const experimentalLlamaEnabled =
      params.route === 'local' &&
      vscode.workspace.isTrusted &&
      Boolean(this.llamaServerProvider) &&
      appBool('llamaServer.enabled', false);
    const experimentalLlamaModels = experimentalLlamaEnabled
      ? await this.llamaServerProvider!.listModels().catch(() => [])
      : [];
    const usingLlamaServer = experimentalLlamaModels.length > 0;

    const isDirectLocalEdit =
      params.route === 'local' &&
      this.chatMode !== 'agent' &&
      !enableTools &&
      Boolean(targetDocText) &&
      params.taskKind !== 'new_file' &&
      isEditIntentRequest(params.taskKind, params.promptText);

    const useOllamaJsonSchema = isDirectLocalEdit && !usingLlamaServer;
    const useOllamaAgentSchema = params.route === 'local' && enableTools && !usingLlamaServer;
    const useLlamaGrammar =
      isDirectLocalEdit && usingLlamaServer && appBool('llamaServer.useGrammar', true);

    const tokenSaverEnabled =
      params.route === 'cloud' && this.readGlobalOrDefault<boolean>('tokenSaver.enabled', true);
    const useContextPlanner =
      tokenSaverEnabled && this.readGlobalOrDefault<boolean>('tokenSaver.contextPlanner', true);
    const useOutputControl =
      tokenSaverEnabled && this.readGlobalOrDefault<boolean>('tokenSaver.outputControl', true);
    const usePromptCacheParams =
      tokenSaverEnabled && this.readGlobalOrDefault<boolean>('tokenSaver.promptCacheParams', true);
    const useToolOutputTruncation =
      tokenSaverEnabled && this.readGlobalOrDefault<boolean>('tokenSaver.toolOutputTruncation', true);
    const useHistoryCompaction =
      tokenSaverEnabled && this.readGlobalOrDefault<boolean>('tokenSaver.historyCompaction', true);

    const plannerBudget = classifyPlannerTask({
      prompt: params.promptText,
      isDebug: params.taskKind === 'debug',
      mentionedFilesCount: params.mentionedFiles?.length ?? 0,
      hasTerminalOutput: Boolean(params.terminalOutput),
    });

    let plannedContext = contextSnapshot;
    let activeHeaderLines: string | undefined;
    let omittedCandidatePaths: string[] | undefined;

    if (useContextPlanner && rootPath) {
      const activeText = targetDocText ?? '';
      const candidateFiles: Array<{ path: string; content: string }> = [
        ...(contextSnapshot.mentionedFiles ?? []),
      ];
      const seenPaths = new Set(candidateFiles.map((f) => f.path));
      for (const rel of contextSnapshot.workspaceFiles.slice(0, 35)) {
        if (seenPaths.has(rel)) {
          continue;
        }
        try {
          const safe = resolveSafeWorkspacePath(rootPath, rel);
          if (!safe) continue;
          const raw = await vscode.workspace.fs.readFile(vscode.Uri.file(safe));
          const text = Buffer.from(raw).toString('utf8');
          if (!text.includes('\u0000')) {
            candidateFiles.push({ path: rel, content: text.slice(0, 6000) });
            seenPaths.add(rel);
          }
        } catch {
          // Skip unreadable files cleanly
        }
      }

      const selected = selectContextByRelevance({
        prompt: params.promptText,
        activeFilePath: contextSnapshot.activeFilePath,
        activeFileContent: activeText,
        cursorLineZeroBased: cursorLine ?? 0,
        openTabs: contextSnapshot.openTabs,
        files: candidateFiles,
        explicitMentions: params.mentionedFiles ?? [],
        plan: plannerBudget,
      });

      activeHeaderLines = selected.activeWindow.headerLines;
      omittedCandidatePaths = selected.omittedCandidatePaths;
      plannedContext = {
        ...contextSnapshot,
        windowStartLine: selected.activeWindow.startLine,
        windowEndLine: selected.activeWindow.endLine,
        windowedCode: contextSnapshot.activeFilePath ? selected.activeWindow.text : undefined,
        mentionedFiles: selected.includedFiles.map((f) => ({
          path: f.path,
          content: f.content,
        })),
      };
    }

    const naiveHistoryText = this.chatHistory
      .toPromptHistory(20)
      .map((m) => m.content)
      .join('\n');
    const fullActiveText = targetDocText ?? contextSnapshot.windowedCode ?? '';
    const estBaselineAPromptTokens = Math.max(
      1,
      countTextTokensExact(fullActiveText + '\n' + naiveHistoryText + '\n' + params.promptText, params.model)
        .tokens + 350,
    );
    const estBaselineBPromptTokens = Math.max(
      1,
      countTextTokensExact(
        (contextSnapshot.windowedCode ?? '') +
          '\n' +
          (contextSnapshot.mentionedFiles ?? []).map((m) => m.content).join('\n') +
          '\n' +
          params.promptText,
        params.model,
      ).tokens + 300,
    );

    const rawRetainedHistory =
      params.route === 'cloud' && useHistoryCompaction
        ? this.historyCompactor.getHistoryMessages(this.chatHistory.toAllMessages(params.userMessageId))
        : this.chatHistory.toPromptHistoryExcluding(params.userMessageId, 10);
    const sanitizedHistory = sanitizeHistoryForMode(rawRetainedHistory, this.chatMode);

    if (params.route === 'cloud') {
      this.promptMemory.syncEpoch(this.historyCompactor.getFrozenEpochCoveredCount());
    }
    const dedup =
      params.route === 'cloud'
        ? this.promptMemory.checkAndRemember({
            workspaceFiles: contextSnapshot.workspaceFiles,
            activeFilePath: params.includeActiveFile === false ? undefined : contextSnapshot.activeFilePath,
            windowStartLine: contextSnapshot.windowStartLine,
            windowEndLine: contextSnapshot.windowEndLine,
            windowedCode: params.includeActiveFile === false ? undefined : contextSnapshot.windowedCode,
            mentionedFiles: contextSnapshot.mentionedFiles,
            retainedHistory: sanitizedHistory,
          })
        : {
            skipWorkspaceFiles: false,
            skipActiveFileContent: false,
            unchangedMentions: new Set<string>(),
            stats: { workspaceDeduplicated: false, activeFileDeduplicated: false, estimatedTokensSaved: 0 },
          };

    const loopMessages = buildMessages({
      userPrompt: params.promptText,
      context: plannedContext,
      journalSummaryBlock,
      projectNotesBlock,
      terminalOutput: params.terminalOutput,
      history: sanitizedHistory,
      preserveFullHistory: true,
      chatMode: this.chatMode,
      expectEdit: this.chatMode === 'edit' && isEditIntentRequest(params.taskKind, params.promptText),
      editFormat: useOllamaJsonSchema ? 'json-schema' : 'search-replace',
      enableTools,
      agentToolFormat: useOllamaAgentSchema ? 'json-schema' : 'text',
      includeActiveFile: params.includeActiveFile,
      includeSelection: params.includeSelection,
      includeOpenTabs: params.includeOpenTabs,
      skipWorkspaceFiles: dedup.skipWorkspaceFiles,
      skipActiveFileContent:
        this.chatMode !== 'ask' && isEditIntentRequest(params.taskKind, params.promptText)
          ? false
          : dedup.skipActiveFileContent,
      unchangedMentions: dedup.unchangedMentions,
      omittedCandidatePaths,
      activeHeaderLines,
      truncateTerminalOutput: useToolOutputTruncation,
    });

    const configuredNumCtx = this.readGlobalOrDefault<number>('performance.numCtx', 6144);
    const approxPromptChars = loopMessages.reduce((s, m) => s + m.content.length, 0);
    const budgets = selectInferenceBudgets({
      prompt: params.promptText,
      taskKind: params.taskKind,
      approxPromptTokens: Math.round(approxPromptChars / 4),
      configuredNumCtx,
      configuredNumPredict: cfg.get<number>('performance.numPredict', 1024),
    });

    if (params.route === 'cloud' && useOutputControl) {
      budgets.numPredict = plannerBudget.maxOutputTokens;
    } else if (this.chatMode === 'agent') {
      budgets.numPredict = Math.max(budgets.numPredict, cfg.get<number>('performance.numPredict', 1024));
    }
    if (params.route === 'local') {
      // Strictly keep ONE fixed num_ctx across all local requests (Ask, Edit, Agent, Journal)
      budgets.numCtx = configuredNumCtx;
      this.lastLocalNumCtx = configuredNumCtx;
    }

    activeModel =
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
        !usingLlamaServer &&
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
      params.route === 'local'
        ? usingLlamaServer
          ? this.llamaServerProvider!
          : this.ollamaProvider
        : this.cloudProvider;

    const alwaysAllowKey = `code-y.alwaysAllowEdits.${workspaceKey}`;
    const redactionTable = new Map<string, string>();
    const redactOutbound =
      this.readGlobalOrDefault<boolean>('privacy.redactOutboundSecrets', true) ||
      !this.confirmedRedactionDisable;
    const isAgentMode = this.chatMode === 'agent';
    agentCheckpoint =
      isAgentMode && rootPath && this.storageDir
        ? new AgentCheckpointManager(rootPath, this.storageDir, messageId)
        : undefined;
    const agentBudget = isAgentMode
      ? new AgentRunBudget(
          {
            maxSteps: this.readGlobalOrDefault<number>('agent.maxSteps', 12),
            maxTokensPerRun: this.readGlobalOrDefault<number>('agent.maxTokensPerRun', 50000),
            maxMinutesPerRun: this.readGlobalOrDefault<number>('agent.maxMinutesPerRun', 5),
            maxCostUsdPerRun: this.readGlobalOrDefault<number>('agent.maxCostUsdPerRun', 0.25),
          },
          params.route,
          activeModel,
        )
      : undefined;

    const toolExecutor = new ToolExecutor(
      this.auditLog,
      this.permissionLogView,
      () => (vscode.workspace.isTrusted ? this.permissionMode : 'read-only'),
      () => (vscode.workspace.isTrusted ? this.workspaceState.get<boolean>(alwaysAllowKey, false) : false),
      async (allow) => {
        if (vscode.workspace.isTrusted) {
          await this.workspaceState.update(alwaysAllowKey, allow);
        }
      },
      async (req) => {
        const requestId = `apr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const decision = await this.waitForUserPrompt<ApprovalDecision>({
          requestId,
          messageId,
          waitingText: `Waiting for approval (${req.toolName})...`,
          timeoutFallback: 'reject',
          abortFallback: 'reject',
          signal: abort.signal,
          registry: this.pendingApprovals,
          onTimeoutMessage: () => {
            this.postMessage({
              type: 'stepLog',
              messageId,
              text: `Approval timed out for ${req.toolName}.`,
            });
          },
          sendPrompt: () => {
            this.postMessage({
              type: 'approvalRequest',
              requestId,
              messageId,
              toolName: req.toolName,
              summary: req.summary,
              detail: req.detail,
              allowAlwaysWorkspace: req.allowAlwaysWorkspace,
            });
          },
        });
        if (!abort.signal.aborted) {
          this.postMessage({ type: 'status', state: 'running', text: `Running on ${activeModel}` });
        }
        return decision;
      },
      (activity) => {
        this.postMessage({
          type: 'activity',
          messageId,
          activity,
        });
      },
      abort.signal,
      redactionTable,
      () => vscode.workspace.isTrusted,
      this.storageDir ? [this.storageDir] : [],
      agentCheckpoint,
    );

    this.debugLog('run.start', {
      messageId,
      chatMode: this.chatMode,
      route: params.route,
      model: activeModel,
      taskKind: params.taskKind,
      enableTools,
      useOllamaJsonSchema,
      useLlamaGrammar,
      numCtx: budgets.numCtx,
      numPredict: budgets.numPredict,
      approxPromptTokens: Math.round(approxPromptChars / 4),
    });

    ensureAssistantCard();
    if (agentBudget) {
      this.postMessage({
        type: 'agentMeter',
        messageId,
        meterText: agentBudget.formatMeterText(),
        snapshot: agentBudget.snapshot(),
      });
    }

    let fullReply = '';
    let firstTokenSeen = false;
    let totalCachedTokens = 0;
    let totalEstimatedPromptTokens = 0;
    let totalProviderReportedPromptTokens = 0;
    let hasProviderReportedPrompt = false;
    let expansionCalls = 0;
    let expansionTokens = 0;
    let pendingExpansionStep = false;
    let didContinueTruncated = false;
    let totalLatencyMs = 0;
    let lastTps: number | undefined;
    let sawDiagnosticRevert = false;
    let diagnosticRevertDetail = '';
    let allowThink =
      params.route === 'local' && !useOllamaJsonSchema && !useOllamaAgentSchema && !useLlamaGrammar
        ? cfg.get<boolean>('ollama.think', false)
        : false;
    let stepNumPredict = budgets.numPredict;
    let didDirectRetry = false;
    let didToolParseRetry = false;
    let verifyRetries = 0;
    let lastVerifySignature = '';
    let stepCachedTokens = 0;
    let stepHadProviderUsage = false;
    let didContextOverflowRetry = false;
    let forceNextShrink = false;
    let maxBudgetExceeded = false;
    const configuredMaxSteps = agentBudget ? Math.max(1, agentBudget.snapshot().maxSteps) : MAX_AGENT_STEPS;
    const stepLimit = agentBudget
      ? configuredMaxSteps
      : params.route === 'local'
        ? Math.min(4, MAX_AGENT_STEPS)
        : MAX_AGENT_STEPS;
    const maxLoopIters = agentBudget ? stepLimit + 1 : stepLimit;
    const seenReadCallsInRun = new Map<string, string>();
    const toolResultRepeatCounts = new Map<string, number>();

    const finishWithAgentSummary = async (headline: string) => {
      const touchedList = Array.from(touchedFiles);
      const summaryLines = [
        `\n\n> **${headline}**`,
        agentBudget
          ? `- Steps used: ${agentBudget.snapshot().stepsUsed}/${agentBudget.snapshot().maxSteps}`
          : '',
        `- Files modified: ${touchedList.length > 0 ? touchedList.join(', ') : 'none'}`,
        touchedList.length > 0 || agentCheckpoint?.hasMutations()
          ? '- Workspace edits from this run can be reverted with **Undo all Agent edits** below.'
          : '',
      ]
        .filter(Boolean)
        .join('\n');
      fullReply += summaryLines;
      this.postMessage({ type: 'assistantDelta', messageId, text: summaryLines });
      this.postMessage({ type: 'stepLog', messageId, text: headline });
      await this.chatHistory.append(workspaceKey, {
        id: messageId,
        role: 'assistant',
        text: stripToolCallBlocksForDisplay(fullReply),
        chatMode: this.chatMode,
        route: params.route,
        model: activeModel,
        escalatedFrom: params.escalatedFrom,
        statusText: headline,
      });
      sendTerminalDone({ statusText: headline });
    };

      for (let step = 1; step <= maxLoopIters; step++) {
        if (abort.signal.aborted) {
          break;
        }
        if (agentBudget) {
          const gate = agentBudget.checkCanStartStep();
          if (!gate.allowed) {
            await finishWithAgentSummary(gate.message);
            break;
          }
        }
        stepCachedTokens = 0;
        stepHadProviderUsage = false;
        const prevFullReplyLen = fullReply.length;
        if (agentBudget && step > 1) {
          const snap = agentBudget.snapshot();
          this.postMessage({
            type: 'status',
            state: 'running',
            text: `Agent step ${step}/${snap.maxSteps} on ${activeModel}...`,
          });
          this.postMessage({
            type: 'agentMeter',
            messageId,
            meterText: `Step ${step}/${snap.maxSteps} · Thinking... · ${snap.totalTokens.toLocaleString()} tok`,
            snapshot: snap,
          });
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

        // Keep ONE fixed numCtx for local requests and stay strictly below 85% of numCtx pre-flight.
        // Return loopMessages byte-identical whenever they fit so Ollama's KV prefix cache hits;
        // shrink only in ordered priority (older tools -> older history -> middle context), never Task/rules.
        const stepNumCtx = budgets.numCtx;
        const stepTools = enableTools ? AGENT_TOOL_DEFINITIONS : undefined;
        const calibration =
          params.route === 'local'
            ? (this.promptCalibrationByModel.get(activeModel) ?? 1.0)
            : 1.0;
        const budgetResult = budgetPromptMessages({
          messages: loopMessages,
          modelId: activeModel,
          numCtx: stepNumCtx,
          numPredict: stepNumPredict,
          tools: stepTools,
          route: params.route,
          calibrationFactor: calibration,
          forceAggressiveShrink: forceNextShrink,
        });
        forceNextShrink = false;
        const rawStepInputMessages = budgetResult.messages;
        if (budgetResult.isLongContext) {
          maxBudgetExceeded = true;
          this.postMessage({
            type: 'contextBudgetHint',
            show: true,
            usagePct: Math.round(budgetResult.usageRatio * 100),
            reason: 'Context is getting long: start a new chat',
          });
        }
        if (budgetResult.shrunk) {
          this.postMessage({
            type: 'stepLog',
            messageId,
            text: `Trimmed older context (${budgetResult.estimatedTokens} est tok) to fit ${stepNumCtx}-token limit (step ${step}).`,
          });
        }
        if (agentBudget) {
          const preCallGate = agentBudget.checkCanStartStep(Date.now(), budgetResult.estimatedTokens);
          if (!preCallGate.allowed) {
            await finishWithAgentSummary(preCallGate.message);
            break;
          }
        }
        const stepInputMessages =
          params.route === 'cloud' && redactOutbound
            ? rawStepInputMessages.map((m) => ({
                ...m,
                content: stripSecretsWithMap(m.content, redactionTable).redacted,
              }))
            : rawStepInputMessages;

        const streamIterable = usingLlamaServer
          ? this.llamaServerProvider!.stream(stepInputMessages, {
              model: activeModel,
              numCtx: stepNumCtx,
              numPredict: stepNumPredict,
              temperature: useLlamaGrammar ? 0.2 : undefined,
              grammar: useLlamaGrammar ? buildEditResponseGrammar() : undefined,
              draftModelPath: appBool('llamaServer.speculativeDecoding', false)
                ? appString('llamaServer.draftModelPath')
                : '',
              draftMax: appNumber('llamaServer.draftMax', 4),
              signal: abort.signal,
              connectTimeoutMs: this.runtimeOptions?.connectTimeoutMs,
              firstTokenTimeoutMs: this.runtimeOptions?.firstTokenTimeoutMs,
              idleTimeoutMs: this.runtimeOptions?.idleTimeoutMs,
            })
          : provider.stream(stepInputMessages, {
              model: activeModel,
              numCtx: stepNumCtx,
              numPredict: stepNumPredict,
              temperature:
                params.route === 'cloud' && useOutputControl
                  ? 0
                  : useOllamaJsonSchema || useOllamaAgentSchema
                    ? 0.2
                    : undefined,
              format: useOllamaAgentSchema
                ? AGENT_TOOL_CALL_JSON_SCHEMA
                : useOllamaJsonSchema
                  ? SEARCH_REPLACE_JSON_SCHEMA
                  : undefined,
              cacheKey:
                params.route === 'cloud' && usePromptCacheParams
                  ? `${workspaceKey}:${plannerBudget.taskClass}`
                  : undefined,
              think: params.route === 'local' ? allowThink : undefined,
              tools: enableTools ? AGENT_TOOL_DEFINITIONS : undefined,
              signal: abort.signal,
              connectTimeoutMs: this.runtimeOptions?.connectTimeoutMs,
              firstTokenTimeoutMs: this.runtimeOptions?.firstTokenTimeoutMs,
              idleTimeoutMs: this.runtimeOptions?.idleTimeoutMs,
            });
        this.debugLog('step.request', {
          messageId,
          step,
          model: activeModel,
          numCtx: stepNumCtx,
          numPredict: stepNumPredict,
          allowThink,
          useOllamaJsonSchema,
          enableTools,
          messageCount: stepInputMessages.length,
        });
        for await (const event of streamIterable) {
          if (event.type !== 'delta' && event.type !== 'thinking') {
            this.debugLog('stream.event', {
              messageId,
              step,
              type: event.type,
              ...(event.type === 'error' ? { code: event.code, message: event.message } : {}),
              ...(event.type === 'tool_calls' ? { count: event.calls.length, names: event.calls.map((c) => c.name) } : {}),
              ...(event.type === 'done'
                ? {
                    doneReason: event.doneReason,
                    promptTokens: event.promptTokens,
                    completionTokens: event.completionTokens,
                    latencyMs: event.latencyMs,
                  }
                : {}),
            });
          }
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
            const unscaledMsgTokens = countMessagesTokensExact(rawStepInputMessages, activeModel).tokens;
            const unscaledWithTools =
              unscaledMsgTokens + (stepTools ? estimateToolSchemaTokens(stepTools, activeModel) : 0);
            const ollamaTruncated =
              event.promptTokens !== undefined && event.promptTokens >= stepNumCtx;

            if (ollamaTruncated) {
              stepError = {
                code: 'CONTEXT_OVERFLOW',
                message: `Prompt reached ${stepNumCtx}-token context limit (prompt_eval_count=${event.promptTokens}).`,
              };
              const bumpedCal = Math.min(1.6, Math.max(calibration, 1.35));
              this.promptCalibrationByModel.set(activeModel, bumpedCal);
              continue;
            }

            if (params.route === 'local' && event.promptTokens !== undefined && unscaledWithTools > 0) {
              const observedRatio = Math.min(1.6, Math.max(1.0, event.promptTokens / unscaledWithTools));
              this.promptCalibrationByModel.set(activeModel, observedRatio);
            }
            if (
              (event.promptTokens !== undefined && event.promptTokens >= Math.floor(stepNumCtx * 0.75)) ||
              maxBudgetExceeded
            ) {
              const pct = event.promptTokens !== undefined
                ? Math.round((event.promptTokens / Math.max(1, stepNumCtx)) * 100)
                : Math.round(budgetResult.usageRatio * 100);
              this.postMessage({
                type: 'contextBudgetHint',
                show: true,
                usagePct: pct,
                reason: 'Context is getting long: start a new chat',
              });
            }

            const approxPrompt = Math.max(1, unscaledWithTools);
            const stepPromptTok = event.promptTokens ?? approxPrompt;
            const stepCompTok =
              event.completionTokens ?? Math.max(1, countTextTokensExact(stepReply, activeModel).tokens);
            totalEstimatedPromptTokens += approxPrompt;
            if (event.promptTokens !== undefined || event.completionTokens !== undefined) {
              stepHadProviderUsage = true;
            }
            if (event.promptTokens !== undefined) {
              hasProviderReportedPrompt = true;
              totalProviderReportedPromptTokens += event.promptTokens;
            }
            totalPromptTokens += stepPromptTok;
            totalCompletionTokens += stepCompTok;
            stepCachedTokens = event.cachedTokens ?? 0;
            totalCachedTokens += stepCachedTokens;
            if (agentBudget) {
              agentBudget.recordModelStep({
                promptTokens: stepPromptTok,
                completionTokens: stepCompTok,
                cachedTokens: stepCachedTokens,
                providerReported: stepHadProviderUsage,
              });
              this.postMessage({
                type: 'agentMeter',
                messageId,
                meterText: agentBudget.formatMeterText(),
                snapshot: agentBudget.snapshot(),
              });
            }
            if (pendingExpansionStep) {
              expansionTokens += stepPromptTok + stepCompTok;
              pendingExpansionStep = false;
            }
            totalLatencyMs += event.latencyMs ?? 0;
            lastTps = event.tokensPerSec ?? lastTps;
          } else if (event.type === 'error') {
            stepError = { code: event.code, message: event.message };
          }
        }

        if (stepError?.code === 'CONTEXT_OVERFLOW') {
          this.debugLog('context.overflow', {
            messageId,
            step,
            numCtx: stepNumCtx,
            message: stepError.message,
          });
          if (!didContextOverflowRetry) {
            didContextOverflowRetry = true;
            forceNextShrink = true;
            fullReply = fullReply.slice(0, prevFullReplyLen);
            this.postMessage({
              type: 'stepLog',
              messageId,
              text: `${stepError.message} Retrying once with smaller prompt.`,
            });
            step--;
            continue;
          }
          this.postMessage({
            type: 'contextBudgetHint',
            show: true,
            usagePct: 100,
            reason: 'Prompt overflowed context window: start a new chat',
          });
          sendTerminalError(
            `${stepError.message} Even after shrinking context, the prompt is too large. Click "New chat with a summary" to continue cleanly.`,
            'API_ERROR',
          );
          return;
        }

        if (stepError) {
          this.debugLog('stream.error', {
            messageId,
            step,
            code: stepError.code,
            message: stepError.message,
          });
          if (
            params.allowAutoEscalation &&
            stepError.code !== 'ABORTED' &&
            this.routeMode === 'auto' &&
            step === 1
          ) {
            sendTerminalError(stepError.message, stepError.code);
            await this.tryEscalateToCloud(
              params.promptText,
              params.taskKind,
              activeModel,
              stepError.code === 'UNREACHABLE' ? 'local_unavailable' : 'local_error',
              stepError.message,
            );
            return;
          }
          if (stepError.code === 'ABORTED') {
            sendTerminalDone({ statusText: `${activeModel} · stopped` });
          } else {
            sendTerminalError(stepError.message, stepError.code);
          }
          return;
        }

        if (abort.signal.aborted) {
          break;
        }

        if (!stepDone) {
          sendTerminalError('Model stream ended unexpectedly without completing.', 'API_ERROR');
          return;
        }

        const usedNativeTools = stepToolCalls.length > 0;
        let rawStepContentForLoop = stepReply;
        if (!usedNativeTools && enableTools) {
          let malformedCount = 0;
          const trimmedReply = stepReply.trim();
          if (useOllamaAgentSchema || trimmedReply.startsWith('{')) {
            const structured = parseStructuredAgentToolResponse(stepReply);
            if (structured.kind === 'answer') {
              stepReply = structured.answer;
              fullReply = `${fullReply.slice(0, prevFullReplyLen)}${structured.answer}`;
              this.postMessage({
                type: 'assistantReplace',
                messageId,
                text: stripToolCallBlocksForDisplay(fullReply),
              });
              stepToolCalls = [];
            } else if (structured.kind === 'tool') {
              stepToolCalls = [structured.call];
              fullReply = fullReply.slice(0, prevFullReplyLen);
              this.postMessage({
                type: 'assistantReplace',
                messageId,
                text: stripToolCallBlocksForDisplay(fullReply),
              });
            } else {
              const fallbackParsed = parseTextToolCalls(stepReply);
              stepToolCalls = fallbackParsed.calls;
              malformedCount =
                stepToolCalls.length === 0
                  ? Math.max(fallbackParsed.malformedCount, trimmedReply.startsWith('{') ? 1 : 0)
                  : 0;
            }
          } else {
            const textParsed = parseTextToolCalls(stepReply);
            stepToolCalls = textParsed.calls;
            malformedCount = textParsed.malformedCount;
          }

          if (stepToolCalls.length === 0 && malformedCount > 0) {
            if (!didToolParseRetry && step < stepLimit) {
              didToolParseRetry = true;
              fullReply = fullReply.slice(0, prevFullReplyLen);
              this.postMessage({
                type: 'assistantReplace',
                messageId,
                text: stripToolCallBlocksForDisplay(fullReply),
              });
              this.postMessage({
                type: 'stepLog',
                messageId,
                text: `Malformed tool call in step ${step}; retrying once.`,
              });
              loopMessages.push(
                { role: 'assistant', content: rawStepContentForLoop },
                {
                  role: 'user',
                  content: useOllamaAgentSchema
                    ? 'Your tool JSON was invalid. Respond ONLY with valid JSON: {"tool": "<name>", "arguments": {...}}. For edit_file set arguments.path and arguments.edits = [{"search": "...", "replace": "..."}].'
                    : 'Your tool call JSON was malformed or missing a valid tool name. Re-emit a single valid ```tool JSON block, or answer concisely if no tool is needed.',
                },
              );
              continue;
            }
            if (loopMessages.length > 6) {
              this.postMessage({
                type: 'contextBudgetHint',
                show: true,
                reason: 'Repeated malformed tool calls in long history: start a fresh chat',
              });
            }
            sendTerminalError('Agent stopped: model emitted an invalid tool call twice.', 'API_ERROR');
            return;
          }
        }

        if (isAgentMode) {
          const planToolArgs = stepToolCalls
            .filter((tc) => tc.name === 'update_plan')
            .map((tc) => tc.arguments as { steps?: unknown });
          const extractedPlan = extractPlanFromModelTurn({
            modelReplyText: stepReply,
            planToolArgs,
          });
          if (extractedPlan) {
            this.postMessage({ type: 'agentPlan', messageId, steps: extractedPlan });
          }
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

        const completionCheck = inspectEditCompletion(stepReply, stepDoneReason);
        if (
          params.route === 'cloud' &&
          useOutputControl &&
          completionCheck.truncated &&
          stepToolCalls.length === 0 &&
          !didContinueTruncated &&
          step < stepLimit
        ) {
          didContinueTruncated = true;
          loopMessages.push(
            { role: 'assistant', content: stepReply },
            {
              role: 'user',
              content:
                'Your previous edit output reached the token limit. Continue once and finish the incomplete SEARCH/REPLACE block concisely.',
            },
          );
          continue;
        }
        if (completionCheck.truncated && stepToolCalls.length === 0) {
          const truncNotice =
            stepReply.trim().length === 0
              ? `\n\nModel stopped at the output token limit (${stepNumPredict}) while thinking. Switch to qwen2.5-coder, keep code-y.ollama.think off, or use a Cloud preset.`
              : `\n\n> Edit output was incomplete or reached the ${stepNumPredict}-token limit. Ask to continue, or raise code-y.performance.numPredict.`;
          stepReply += truncNotice;
          fullReply += truncNotice;
          this.postMessage({ type: 'assistantDelta', messageId, text: truncNotice });
        }

        if (stepToolCalls.length > 0 && step <= stepLimit) {
          const EXPANSION_TOOLS = new Set(['read_file', 'list_files', 'search_text']);
          const expansionCallsInStep = stepToolCalls.filter((tc) => EXPANSION_TOOLS.has(tc.name)).length;
          if (expansionCallsInStep > 0) {
            expansionCalls += expansionCallsInStep;
            pendingExpansionStep = true;
          }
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

          const askUserAndPlanHandler = async (tc: ToolCall) => {
            if (tc.name === 'update_plan') {
              return { ok: true, output: 'Plan updated.', decision: 'auto' as const };
            }
            if (tc.name === 'ask_user') {
              const question = String(tc.arguments.question ?? 'Please clarify how to proceed:').slice(0, 600);
              const options = Array.isArray(tc.arguments.options)
                ? tc.arguments.options.map((o) => String(o).slice(0, 80)).slice(0, 5)
                : undefined;
              const reqId = `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
              const answer = await this.waitForUserPrompt<string | null>({
                requestId: reqId,
                messageId,
                waitingText: 'Waiting for your reply...',
                timeoutFallback: null,
                abortFallback: null,
                signal: abort.signal,
                registry: this.pendingQuestions,
                onTimeoutMessage: () => {
                  this.postMessage({
                    type: 'stepLog',
                    messageId,
                    text: 'Clarification request timed out.',
                  });
                },
                sendPrompt: () => {
                  this.postMessage({
                    type: 'agentQuestion',
                    requestId: reqId,
                    messageId,
                    question,
                    options,
                  });
                },
              });
              if (!abort.signal.aborted) {
                this.postMessage({ type: 'status', state: 'running', text: `Running on ${activeModel}` });
              }
              if (answer === null) {
                return { ok: false, output: 'User stopped or clarification timed out.', decision: 'rejected' as const };
              }
              return { ok: true, output: `User answered: ${answer}`, decision: 'approved' as const };
            }
            if (tc.name === 'read_file' || tc.name === 'list_files' || tc.name === 'search_text') {
              const sig = `${tc.name}:${JSON.stringify(tc.arguments ?? {})}`;
              const cachedOut = seenReadCallsInRun.get(sig);
              if (cachedOut !== undefined) {
                const argStr = String(tc.arguments?.path ?? tc.arguments?.glob ?? tc.arguments?.query ?? '');
                return {
                  ok: true,
                  output:
                    !budgetResult.compactedToolOutputs && budgetResult.droppedHistoryCount === 0
                      ? `Already fetched ${tc.name}(${argStr}) in an earlier step above. Do not repeat the same read; inspect another range or answer/edit now.`
                      : cachedOut,
                  decision: 'auto' as const,
                };
              }
              const res = await toolExecutor.execute(tc);
              if (res.ok) {
                seenReadCallsInRun.set(sig, res.output);
              }
              return res;
            }
            return toolExecutor.execute(tc);
          };

          const READ_ONLY_TOOLS = new Set(['read_file', 'list_files', 'search_text', 'update_plan']);
          const allReadOnly = stepToolCalls.every((tc) => READ_ONLY_TOOLS.has(tc.name));
          const execResults = allReadOnly
            ? await Promise.all(stepToolCalls.map((tc) => askUserAndPlanHandler(tc)))
            : await (async () => {
                const seq = [];
                for (const tc of stepToolCalls) {
                  if (abort.signal.aborted) break;
                  seq.push(await askUserAndPlanHandler(tc));
                }
                return seq;
              })();

          if (abort.signal.aborted) {
            break;
          }

          let maxRepeatInStep = 0;
          let stepAllRepeated = execResults.length > 0;
          for (let i = 0; i < Math.min(stepToolCalls.length, execResults.length); i++) {
            const tc = stepToolCalls[i];
            const res = execResults[i];
            if (res.touchedFile) {
              touchedFiles.add(res.touchedFile);
              this.promptMemory.invalidateFile(res.touchedFile);
              for (const sig of Array.from(seenReadCallsInRun.keys())) {
                if (sig.includes(res.touchedFile)) {
                  seenReadCallsInRun.delete(sig);
                }
              }
            }
            if (res.revertedForDiagnostics) {
              sawDiagnosticRevert = true;
              diagnosticRevertDetail = res.output;
            }
            const canonicalOut =
              tc.name === 'read_file' || tc.name === 'list_files' || tc.name === 'search_text'
                ? (seenReadCallsInRun.get(`${tc.name}:${JSON.stringify(tc.arguments ?? {})}`) ?? res.output)
                : res.output;
            const outHash = crypto.createHash('sha1').update(canonicalOut).digest('hex').slice(0, 12);
            const loopKey = `${tc.name}:${JSON.stringify(tc.arguments ?? {})}:${outHash}`;
            const repeatCount = (toolResultRepeatCounts.get(loopKey) ?? 0) + 1;
            toolResultRepeatCounts.set(loopKey, repeatCount);
            if (repeatCount > maxRepeatInStep) {
              maxRepeatInStep = repeatCount;
            }
            if (repeatCount < 3) {
              stepAllRepeated = false;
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
              text: `Step ${step}/${agentBudget ? agentBudget.snapshot().maxSteps : stepLimit} · ${tc.name}(${argPreview}) → ${res.decision} (${bytes} B)`,
            });

            const toolContent =
              repeatCount === 2
                ? `${res.output}\n\n[Nudge: You already called ${tc.name}(${argPreview}) with identical output. Do not repeat it; answer or edit now.]`
                : res.output;

            loopMessages.push(
              usedNativeTools
                ? {
                    role: 'tool',
                    tool_call_id: tc.id,
                    name: tc.name,
                    content: toolContent,
                  }
                : {
                    role: 'user',
                    content: `Tool result for ${tc.name}:\n${toolContent}\n\nContinue.`,
                  },
            );
          }
          if (stepAllRepeated && maxRepeatInStep >= 3) {
            await finishWithAgentSummary(
              `Stopped Agent run: repeated ${stepToolCalls[0].name} with identical results.`,
            );
            break;
          }
          fullReply += '\n';
          continue;
        }
        if (stepToolCalls.length > 0 && !agentBudget) {
          await finishWithAgentSummary(`Stopped run: reached step limit (${stepLimit} steps).`);
          break;
        }

        if (
          isAgentMode &&
          !abort.signal.aborted &&
          (touchedFiles.size > 0 || agentCheckpoint?.hasMutations()) &&
          step < stepLimit
        ) {
          const gate = agentBudget?.checkCanStartStep();
          if (!gate || gate.allowed) {
            const diagErrors: string[] = [];
            for (const rel of touchedFiles) {
              if (!rootPath) continue;
              const safe = resolveSafeWorkspacePath(rootPath, rel);
              if (safe) {
                diagErrors.push(...readUriErrorMessages(vscode.Uri.file(safe)));
              }
            }

            let testFailureOutput: string | undefined;
            const hasCodeMutation = Array.from(touchedFiles).some(
              (f) => !/\.(?:html?|css|md|txt|svg|png|jpg|jpeg|gif|webp|ico)$/i.test(f),
            );
            if (hasCodeMutation && rootPath && vscode.workspace.isTrusted && this.permissionMode !== 'read-only') {
              const detectedTest = await detectProjectTestCommand(rootPath);
              if (detectedTest) {
                const verifyCmdRes = await toolExecutor.execute({
                  id: `verify_${Date.now()}`,
                  name: 'run_command',
                  arguments: { cmd: detectedTest.command },
                });
                this.postMessage({
                  type: 'stepLog',
                  messageId,
                  text: `Verify (${detectedTest.command}) → ${verifyCmdRes.ok ? 'passed' : verifyCmdRes.decision}`,
                });
                if (!verifyCmdRes.ok && verifyCmdRes.decision !== 'rejected' && verifyCmdRes.decision !== 'blocked') {
                  testFailureOutput = verifyCmdRes.output;
                }
              }
            }

            if (diagErrors.length > 0 || testFailureOutput) {
              const failureSig = normalizeVerifyFailureSignature({
                diagnosticErrors: diagErrors,
                testFailureOutput,
              });
              if (lastVerifySignature && failureSig && failureSig === lastVerifySignature) {
                const repeatMsg =
                  '\n\n> Same verification failure repeated twice — stopping automatic retries. Reply with guidance or use Undo if needed.';
                fullReply += repeatMsg;
                this.postMessage({ type: 'assistantDelta', messageId, text: repeatMsg });
                this.postMessage({
                  type: 'stepLog',
                  messageId,
                  text: 'Verify stopped: repeated failure detected twice.',
                });
              } else if (verifyRetries < 2) {
                verifyRetries++;
                lastVerifySignature = failureSig;
                const failSummary = [
                  diagErrors.length > 0 ? `Diagnostics errors:\n${diagErrors.slice(0, 6).join('\n')}` : '',
                  testFailureOutput
                    ? `Test output:\n${truncateToolOutput(testFailureOutput, { maxChars: 3000 }).text}`
                    : '',
                ]
                  .filter(Boolean)
                  .join('\n\n');
                this.postMessage({
                  type: 'stepLog',
                  messageId,
                  text: `Verify retry ${verifyRetries}/2 scheduled after failure.`,
                });
                loopMessages.push(
                  { role: 'assistant', content: stepReply },
                  {
                    role: 'user',
                    content: `Verification failed (attempt ${verifyRetries}/2). Fix these errors or call ask_user if blocked:\n${failSummary}`,
                  },
                );
                continue;
              }
            } else if (touchedFiles.size > 0) {
              this.postMessage({
                type: 'stepLog',
                messageId,
                text: 'Verify passed (0 new diagnostics).',
              });
            }
          }
        }

        const tps = lastTps !== undefined ? `${lastTps} tok/s` : 'done';
        const memTag =
          dedup.stats.estimatedTokensSaved > 0
            ? ` · -${dedup.stats.estimatedTokensSaved} mem tok`
            : '';
        const speedHint =
          params.route === 'local' && lastTps !== undefined && lastTps < 12
            ? ` · pull ${DEFAULT_LOCAL_MODEL} or use Cloud`
            : '';
        const statusText = `${activeModel} · ${tps} · ${totalCompletionTokens} tokens${memTag}${speedHint}`;

        let validation = validateLocalReply({
          replyText: stepReply,
          taskKind: touchedFiles.size > 0 ? 'explain' : params.taskKind,
          documentText: targetDocText,
          cursorLine,
          structuredJson: useOllamaJsonSchema,
        });

        if (touchedFiles.size === 0 && sawDiagnosticRevert) {
          validation = {
            valid: false,
            reason: 'syntax_error_after_apply',
            detail: diagnosticRevertDetail || 'Edited code introduced new diagnostic error(s).',
            parsed: validation.parsed,
          };
        }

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
          cachedTokens: params.route === 'cloud' ? totalCachedTokens : undefined,
          estimatedPromptTokens:
            params.route === 'cloud' && hasProviderReportedPrompt
              ? totalEstimatedPromptTokens
              : undefined,
          providerReportedPromptTokens:
            params.route === 'cloud' && hasProviderReportedPrompt
              ? totalProviderReportedPromptTokens
              : undefined,
          estimateErrorPct:
            params.route === 'cloud' && hasProviderReportedPrompt
              ? computeEstimateErrorPct(
                  totalEstimatedPromptTokens,
                  totalProviderReportedPromptTokens,
                )
              : undefined,
          baselineAPromptTokens: params.route === 'cloud' ? estBaselineAPromptTokens : undefined,
          baselineACompletionTokens: params.route === 'cloud' ? totalCompletionTokens : undefined,
          baselineBPromptTokens: params.route === 'cloud' ? estBaselineBPromptTokens : undefined,
          baselineBCompletionTokens: params.route === 'cloud' ? totalCompletionTokens : undefined,
          expansionCalls: params.route === 'cloud' ? expansionCalls : undefined,
          expansionTokens: params.route === 'cloud' ? expansionTokens : undefined,
          estimatedCostUsd:
            params.route === 'cloud'
              ? estimateCloudRequestCostUsd({
                  model: activeModel,
                  promptTokens: totalPromptTokens,
                  cachedTokens: totalCachedTokens,
                  completionTokens: totalCompletionTokens,
                })
              : 0,
          technique: params.route === 'cloud' && tokenSaverEnabled ? 'stage-a' : 'baseline',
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
          sendTerminalDone({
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
          chatMode: this.chatMode,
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

        const appliedAutoFiles: string[] = [];
        if (vscode.workspace.isTrusted && this.permissionMode === 'auto-edit' && fileGroups.size > 0) {
          let autoFailureReason: 'edit_mismatch' | 'syntax_error_after_apply' | undefined;
          let autoFailureDetail = '';

          for (const [groupPath, group] of fileGroups.entries()) {
            if (rootPath) {
              const safety = checkWorkspacePathSafety(rootPath, group.targetUri.fsPath, {
                protectedRoots: this.storageDir ? [this.storageDir] : undefined,
              });
              if (!safety.safe || safety.sensitive) {
                autoFailureReason = 'edit_mismatch';
                autoFailureDetail = safety.reason ?? `Refused auto-edit on protected path ${groupPath}.`;
                break;
              }
            }
            if (agentCheckpoint) {
              await agentCheckpoint.recordFileBeforeWrite(groupPath);
            }
            const targetDoc = await vscode.workspace.openTextDocument(group.targetUri);
            const prepared = this.editEngine.prepareEdit(
              targetDoc,
              group.blocks,
              group.cursorLine,
              redactionTable,
            );
            if (!prepared.ok) {
              autoFailureReason = 'edit_mismatch';
              autoFailureDetail = prepared.error;
              break;
            }
            const applyRes = await this.editEngine.applyPreviewDetailed(prepared.preview);
            if (!applyRes.applied) {
              if (applyRes.revertedForDiagnostics) {
                autoFailureReason = 'syntax_error_after_apply';
                autoFailureDetail =
                  applyRes.newErrors?.slice(0, 3).join('; ') ||
                  `Reverted auto-edit to ${groupPath} due to new diagnostic error(s).`;
                break;
              }
              autoFailureReason = 'edit_mismatch';
              autoFailureDetail = `VS Code could not apply auto-edit to ${groupPath}.`;
              break;
            }
            appliedAutoFiles.push(groupPath);
            this.promptMemory.invalidateFile(groupPath);
          }

          if (autoFailureReason) {
            if (params.allowAutoEscalation && params.route === 'local') {
              await this.recordTaskJournalEntry({
                filesTouched: Array.from(fileGroups.keys()),
                outcome: 'escalated',
                route: params.route,
                promptText: params.promptText,
                replyText: '',
              });
              sendTerminalDone({
                statusText: `${statusText} (reverted; escalating: ${autoFailureReason})`,
              });
              await this.tryEscalateToCloud(
                params.promptText,
                params.taskKind,
                activeModel,
                autoFailureReason,
                autoFailureDetail,
              );
              return;
            }
            sendTerminalDone({
              statusText: `${statusText} (auto-edit reverted: ${autoFailureDetail})`,
            });
            break;
          }

          for (const appliedPath of appliedAutoFiles) {
            this.postMessage({
              type: 'activity',
              messageId,
              activity: {
                id: `auto_${appliedPath}`,
                tool: 'edit_file',
                label: 'Applied edit',
                target: appliedPath,
                status: 'done',
                detail: 'auto-edit',
              },
            });
          }
          await this.recordTaskJournalEntry({
            filesTouched: appliedAutoFiles,
            outcome: 'accepted',
            route: params.route,
            promptText: params.promptText,
            replyText: stepReply,
          });
          sendTerminalDone({
            statusText: `${statusText} · auto-applied`,
            saveNoteCandidate: detectDurableFactCandidate(params.promptText),
          });
          break;
        }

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
            redactionTable: params.route === 'cloud' ? redactionTable : undefined,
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

        sendTerminalDone({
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
        if (useHistoryCompaction && params.route === 'cloud' && !abort.signal.aborted) {
          const rawOllamaUrl = this.readGlobalOrDefault<string>('ollama.baseUrl', 'http://localhost:11434');
          const urlCheck = validateOllamaBaseUrl(rawOllamaUrl);
          if (urlCheck.valid) {
            const ollamaBaseUrl = urlCheck.url;
            const compactionModel = this.lastLoadedLocalModel || this.selectedModel || DEFAULT_LOCAL_MODEL;
            void this.historyCompactor.scheduleBackgroundCompaction({
              allMessages: this.chatHistory.toAllMessages(),
              routeMode: this.routeMode,
              localProvider: this.ollamaProvider,
              localModel: compactionModel,
              numCtx: this.lastLocalNumCtx || configuredNumCtx,
              hasForegroundActive: () => Boolean(this.activeAbort),
              hasWarmLocalModel: async () => {
                if (!this.ollamaOnline || this.activeAbort) return false;
                try {
                  const res = await fetch(`${ollamaBaseUrl}/api/ps`, {
                    signal: AbortSignal.timeout(1000),
                  });
                  if (!res.ok) return false;
                  const data = (await res.json()) as { models?: unknown[] };
                  return Array.isArray(data.models) && data.models.length > 0;
                } catch {
                  return false;
                }
              },
            });
          }
        }
        break;
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.debugLog('run.exception', { messageId, message: errMsg });
      sendTerminalError(errMsg || 'Unexpected error while running request.', 'API_ERROR');
    } finally {
      this.debugLog('run.finally', {
        messageId,
        aborted: abort.signal.aborted,
        terminalSent,
        totalPromptTokens,
        totalCompletionTokens,
        touchedCount: touchedFiles.size,
      });
      if (this.activeAbort === abort) {
        this.activeAbort = undefined;
      }
      for (const cleanup of [...this.pendingPromptCleanups]) {
        cleanup();
      }
      this.pendingPromptCleanups.clear();
      for (const [reqId, resolve] of this.pendingApprovals.entries()) {
        this.pendingApprovals.delete(reqId);
        this.postMessage({ type: 'dismissPrompt', requestId: reqId });
        resolve('reject');
      }
      for (const [qId, resolve] of this.pendingQuestions.entries()) {
        this.pendingQuestions.delete(qId);
        this.postMessage({ type: 'dismissPrompt', requestId: qId });
        resolve(null);
      }
      this.prunePendingByMessage(20);
      if (!terminalSent) {
        sendTerminalDone({
          statusText: abort.signal.aborted ? `${activeModel} · stopped` : `${activeModel} · done`,
        });
      }
    }
    })();
    this.activeRunPromise = runWork;
    try {
      await runWork;
    } finally {
      if (this.activeRunPromise === runWork) {
        this.activeRunPromise = undefined;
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

      if (block.filePath) {
        if (!rootPath) {
          continue;
        }
        const resolved = resolveSafeWorkspacePath(rootPath, block.filePath);
        if (!resolved) {
          // Reject traversal / outside-workspace / sensitive File headers instead of falling back to active file
          continue;
        }
        uri = vscode.Uri.file(resolved);
        label = block.filePath;
      } else if (uri && rootPath) {
        const safety = checkWorkspacePathSafety(rootPath, uri.fsPath, {
          protectedRoots: this.storageDir ? [this.storageDir] : undefined,
        });
        if (!safety.safe || safety.sensitive) {
          continue;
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
      <div class="brand-group">
        <span class="brand-dot" aria-hidden="true"></span>
        <span class="brand-name">CODE-Y</span>
      </div>
      <div class="header-right">
        <button id="ollamaStatusPill" class="pill-btn status-pill" type="button" title="Toggle local Ollama or view connection">Local</button>
        <button id="clearBtn" class="icon-only" type="button" title="New chat" aria-label="New chat">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg>
        </button>
        <button id="settingsBtn" class="icon-only" type="button" title="Settings &amp; Models" aria-label="Settings">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="2.2"/><path d="M13.2 8a5.2 5.2 0 0 0-.08-.9l1.38-1.06-1.2-2.08-1.66.44a5.3 5.3 0 0 0-1.56-.9L9.8 1.8H7.4l-.28 1.7a5.3 5.3 0 0 0-1.56.9l-1.66-.44-1.2 2.08 1.38 1.06a5.2 5.2 0 0 0 0 1.8L2.7 9.96l1.2 2.08 1.66-.44c.48.38 1 .68 1.56.9l.28 1.7h2.4l.28-1.7c.56-.22 1.08-.52 1.56-.9l1.66.44 1.2-2.08-1.38-1.06c.05-.3.08-.6.08-.9z"/></svg>
        </button>
      </div>
    </div>
    <div class="mode-strip" role="tablist" aria-label="Chat mode">
      <button id="modeAskBtn" class="mode-tab" data-mode="ask" type="button">Ask</button>
      <button id="modeEditBtn" class="mode-tab active" data-mode="edit" type="button">Edit</button>
      <button id="modeAgentBtn" class="mode-tab" data-mode="agent" type="button">Agent (Beta)</button>
    </div>
    <div id="settingsPopover" class="settings-popover hidden">
      <div class="settings-grid">
        <div class="setting-row">
          <span class="setting-label">Route</span>
          <select id="routeSelect" class="mini-select" title="Routing mode">
            <option value="auto" selected>Auto</option>
            <option value="local">Local</option>
            <option value="cloud">Cloud</option>
          </select>
        </div>
        <div class="setting-row">
          <span class="setting-label">Local model</span>
          <div class="setting-row-right">
            <select id="modelSelect" class="mini-select model-select" title="Local Ollama model"></select>
            <button id="refreshBtn" class="icon-only" type="button" title="Refresh local models" aria-label="Refresh local models">
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.67"/><path d="M13.5 2.5v3h-3"/></svg>
            </button>
          </div>
        </div>
        <div class="setting-row">
          <span class="setting-label">Cloud preset</span>
          <div class="setting-row-right">
            <select id="cloudPresetSelect" class="mini-select" title="Cloud preset">
              <option value="cerebras">Cerebras</option>
              <option value="groq">Groq</option>
              <option value="openrouter" selected>OpenRouter</option>
              <option value="deepseek">DeepSeek</option>
              <option value="zai">Z.AI</option>
              <option value="custom">Custom</option>
            </select>
            <button id="apiKeyBtn" class="pill-btn" type="button" title="Attach or update Cloud API Key">Add Key</button>
          </div>
        </div>
        <div class="setting-row">
          <span class="setting-label">Privacy &amp; guard</span>
          <div class="setting-row-right">
            <button id="privacyBadge" class="pill-btn" type="button" title="Cycle privacy level">Ask</button>
            <select id="permissionSelect" class="mini-select" title="Tool permission mode">
              <option value="read-only">Read-only</option>
              <option value="ask" selected>Ask</option>
              <option value="auto-edit">Auto-edit</option>
            </select>
          </div>
        </div>
        <div class="setting-actions">
          <button id="ollamaCtrlBtn" class="pill-btn" type="button" title="Start or Stop local Ollama server">Ollama</button>
          <button id="pullModelBtn" class="pill-btn hidden" type="button" title="Pull a local Ollama model">Pull Model</button>
          <button id="dockRightBtn" class="pill-btn" type="button" title="Move chat panel">Move Panel</button>
        </div>
      </div>
    </div>
  </div>
  <div id="messages" class="messages" data-vscode-context='{"webviewSection":"messages","preventDefaultContextMenuItems":false}'></div>
  <div class="composer-wrap">
    <div id="contextHintBanner" class="context-hint-banner hidden">
      <span id="contextHintText">Context is getting long: start a new chat</span>
      <div class="context-hint-actions">
        <button id="newChatSummaryBtn" class="pill-btn" type="button">New chat with a summary</button>
        <button id="dismissContextHintBtn" class="icon-only" type="button" title="Dismiss" aria-label="Dismiss">&times;</button>
      </div>
    </div>
    <div class="composer">
      <div id="mentionPopup" class="mention-popup hidden"></div>
      <div id="contextChips" class="context-chips"></div>
      <textarea id="promptInput" rows="2" placeholder="Ask Code-Y to edit, explain, or build... (@ files, ↑ recall)" data-vscode-context='{"webviewSection":"input","preventDefaultContextMenuItems":false}'></textarea>
      <div class="composer-footer">
        <div class="composer-controls">
          <select id="chatModeSelect" class="hidden" aria-hidden="true">
            <option value="ask">Ask</option>
            <option value="edit" selected>Edit</option>
            <option value="agent">Agent (Beta)</option>
          </select>
          <button id="targetSummaryBtn" class="pill-btn model-summary-pill" type="button" title="Switch model, route, or permissions">Auto · Ollama ▾</button>
          <span id="statusLine" class="status-line idle">Ready</span>
        </div>
        <div class="composer-actions">
          <button id="attachTerminalBtn" class="icon-only" type="button" title="Attach terminal output">&gt;_</button>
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
  return crypto.randomBytes(16).toString('hex');
}
