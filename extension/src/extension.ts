import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';

const execFileAsync = promisify(execFile);

function resolveOllamaBinary(): string | undefined {
  for (const candidate of ['/opt/homebrew/bin/ollama', '/usr/local/bin/ollama']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function resolveBrewBinary(): string | undefined {
  for (const candidate of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

const DEFAULT_OLLAMA_ENV_BASE = {
  OLLAMA_FLASH_ATTENTION: '1',
  OLLAMA_KV_CACHE_TYPE: 'q8_0',
  OLLAMA_NUM_PARALLEL: '1',
  OLLAMA_MAX_LOADED_MODELS: '1',
};
import { OllamaProvider } from './providers/ollamaProvider';
import { LlamaServerProvider } from './providers/llamaServerProvider';
import { OpenAICompatProvider } from './providers/openaiCompatProvider';
import { CloudPresetId, CLOUD_PRESETS, resolveCloudEndpoint } from './providers/cloudPresets';
import { SecretStore } from './secrets/secretStore';
import { EditEngine } from './edits/editEngine';
import { ChatViewProvider } from './ui/chatViewProvider';
import { JournalViewProvider } from './ui/journalViewProvider';
import { PermissionLogViewProvider } from './ui/permissionLogView';
import { SavingsStatusBar } from './ui/statusBar';
import { HomeViewProvider } from './ui/homeViewProvider';
import { TaskJournal } from './storage/taskJournal';
import { UsageLogger } from './storage/usageLogger';
import { WorkspaceChatHistory } from './storage/chatHistory';
import { getProjectNotesPath } from './storage/projectNotes';
import { PermissionAuditLog } from './tools/auditLog';
import { getWorkspaceGitContext } from './actions/gitActions';
import { getRelevantFunctionSnippet, TerminalFailureTracker } from './actions/debugHelper';
import { runOllamaBenchmarks } from './actions/benchmark';
import { stopAllOllamaModels } from './actions/benchmarkCore';
import {
  buildDeviceModelPlan,
  detectDeviceHardware,
} from './actions/hardwareProfile';
import { checkForUpdate, INSTALL_COMMAND } from './actions/updateChecker';
import { resolveSafeWorkspacePath } from './actions/pathSafety';
import { AgentCheckpointManager } from './agent/checkpoint';
import { DEFAULT_LOCAL_MODEL } from './brand';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Code-Y');
  context.subscriptions.push(output);
  output.appendLine(`[${new Date().toISOString()}] Activating Code-Y extension...`);

  try {
    const secretStore = new SecretStore(context.secrets);

    const readAppStringSetting = (key: string, fallback = ''): string => {
      const cfg = vscode.workspace.getConfiguration('code-y');
      const inspected = cfg.inspect<string>(key);
      return (inspected?.globalValue ?? inspected?.defaultValue ?? fallback).trim();
    };

    const readAppNumberSetting = (key: string, fallback: number): number => {
      const cfg = vscode.workspace.getConfiguration('code-y');
      const inspected = cfg.inspect<number>(key);
      return inspected?.globalValue ?? inspected?.defaultValue ?? fallback;
    };

    const readAppBoolSetting = (key: string, fallback: boolean): boolean => {
      const cfg = vscode.workspace.getConfiguration('code-y');
      const inspected = cfg.inspect<boolean>(key);
      return inspected?.globalValue ?? inspected?.defaultValue ?? fallback;
    };

    const ollamaProvider = new OllamaProvider(() => {
      const cfg = vscode.workspace.getConfiguration('code-y');
      return {
        baseUrl: readAppStringSetting('ollama.baseUrl', 'http://localhost:11434'),
        keepAlive: cfg.get<string>('ollama.keepAlive', '5m'),
        numCtx: cfg.get<number>('performance.numCtx', 6144),
        numPredict: cfg.get<number>('performance.numPredict', 1024),
      };
    });

    const llamaServerProvider = new LlamaServerProvider(() => {
      const cfg = vscode.workspace.getConfiguration('code-y');
      return {
        enabled: readAppBoolSetting('llamaServer.enabled', false),
        speculativeEnabled: readAppBoolSetting('llamaServer.speculativeDecoding', false),
        isTrusted: vscode.workspace.isTrusted,
        binaryPath: readAppStringSetting('llamaServer.binaryPath'),
        modelPath: readAppStringSetting('llamaServer.modelPath'),
        draftModelPath: readAppStringSetting('llamaServer.draftModelPath'),
        draftMax: readAppNumberSetting('llamaServer.draftMax', 4),
        cacheReuse: readAppNumberSetting('llamaServer.cacheReuse', 0),
        numCtx: cfg.get<number>('performance.numCtx', 4096),
        defaultModelTag: cfg.get<string>('ollama.model', DEFAULT_LOCAL_MODEL) || DEFAULT_LOCAL_MODEL,
        onBeforeStart: () =>
          stopAllOllamaModels(
            ollamaProvider,
            readAppStringSetting('ollama.baseUrl', 'http://localhost:11434'),
          ),
      };
    });
    context.subscriptions.push({ dispose: () => void llamaServerProvider.stop() });

    const approvedHostsKey = 'code-y.approvedCloudHostsV1';
    const sessionDeniedHosts = new Set<string>();
    const cloudProvider = new OpenAICompatProvider(
      () => {
        const cfg = vscode.workspace.getConfiguration('code-y');
        const preset = readAppStringSetting('cloud.preset', 'openrouter') as CloudPresetId;
        const resolved = resolveCloudEndpoint(
          preset,
          readAppStringSetting('cloud.baseUrl', ''),
          readAppStringSetting('cloud.model', ''),
        );
        return {
          preset,
          baseUrl: resolved.baseUrl,
          model: resolved.model,
          maxTokens: cfg.get<number>('performance.numPredict', 1024),
        };
      },
      () => secretStore.getCloudApiKey(),
      {
        ensureHostApproved: async (host: string, fullUrl: string) => {
          const cleanHost = host.trim().toLowerCase();
          const { isBuiltInCloudHost } = await import('./providers/cloudPresets');
          if (isBuiltInCloudHost(cleanHost)) {
            return true;
          }
          const approved = context.globalState.get<string[]>(approvedHostsKey, []);
          if (approved.includes(cleanHost)) {
            return true;
          }
          if (sessionDeniedHosts.has(cleanHost)) {
            return false;
          }
          const choice = await vscode.window.showWarningMessage(
            `Send your Cloud API key (Bearer token) to custom endpoint "${fullUrl}"? Only approve hosts you control.`,
            { modal: true },
            'Trust Host',
            'Cancel',
          );
          if (choice === 'Trust Host') {
            await context.globalState.update(approvedHostsKey, [...approved, cleanHost]);
            return true;
          }
          sessionDeniedHosts.add(cleanHost);
          return false;
        },
      },
    );

    const editEngine = new EditEngine();
    editEngine.register(context);

    const terminalTracker = new TerminalFailureTracker();

    const storageDir = context.globalStorageUri.fsPath;
    output.appendLine(`Local storage path: ${storageDir}`);

    const taskJournal = new TaskJournal(path.join(storageDir, 'journal.json'));
    const usageLogger = new UsageLogger(path.join(storageDir, 'usage.json'));
    const chatHistory = new WorkspaceChatHistory(storageDir);
    const auditLog = new PermissionAuditLog(path.join(storageDir, 'permission-audit.json'));
    const statusBar = new SavingsStatusBar(usageLogger);
    statusBar.refresh().catch((err) => {
      const msg = err instanceof Error ? err.stack || err.message : String(err);
      output.appendLine(`Warning: failed to refresh savings status bar: ${msg}`);
    });
    const journalView = new JournalViewProvider(taskJournal);
    const permissionLogView = new PermissionLogViewProvider(auditLog);
    const homeView = new HomeViewProvider(async () => {
      try {
        const models = await ollamaProvider.listModels();
        const active =
          vscode.workspace.getConfiguration('code-y').get<string>('ollama.model', '').trim() ||
          models[0]?.id ||
          DEFAULT_LOCAL_MODEL;
        return { ollamaOnline: true, activeModel: active };
      } catch {
        return { ollamaOnline: false, activeModel: DEFAULT_LOCAL_MODEL };
      }
    });

    const chatViewProvider = new ChatViewProvider(
      context.extensionUri,
      ollamaProvider,
      cloudProvider,
      secretStore,
      editEngine,
      taskJournal,
      usageLogger,
      chatHistory,
      statusBar,
      journalView,
      auditLog,
      permissionLogView,
      context.workspaceState,
      terminalTracker,
      llamaServerProvider,
      storageDir,
      output,
    );

    const wrapCommand = (id: string, handler: (...args: unknown[]) => Promise<void> | void) =>
      vscode.commands.registerCommand(id, async (...args: unknown[]) => {
        try {
          await handler(...args);
        } catch (err) {
          const msg = err instanceof Error ? err.stack || err.message : String(err);
          output.appendLine(`[Command ${id} failed] ${msg}`);
          output.show(true);
          void vscode.window.showErrorMessage(
            `Code-Y command "${id}" failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });

    const checkOllamaReachable = async (): Promise<boolean> => {
      try {
        await ollamaProvider.listModels();
        return true;
      } catch {
        return false;
      }
    };

    const startOllamaDaemon = async (waitMs = 15000): Promise<boolean> => {
      const ollamaBin = resolveOllamaBinary() ?? 'ollama';
      const env = {
        ...process.env,
        ...DEFAULT_OLLAMA_ENV_BASE,
        PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin`,
      };
      try {
        const child = spawn(ollamaBin, ['serve'], {
          detached: true,
          stdio: 'ignore',
          env,
        });
        child.unref();
      } catch {
        return false;
      }
      const attempts = Math.max(1, Math.ceil(waitMs / 500));
      for (let i = 0; i < attempts; i++) {
        await new Promise((r) => setTimeout(r, 500));
        if (await checkOllamaReachable()) {
          return true;
        }
      }
      return false;
    };

    const ensureOllamaForSetup = async (
      progress: vscode.Progress<{ message?: string; increment?: number }>,
      token: vscode.CancellationToken,
    ): Promise<boolean> => {
      progress.report({ message: 'Checking local Ollama server...' });
      if (await checkOllamaReachable()) {
        return true;
      }

      let hasOllamaBinary = Boolean(resolveOllamaBinary());
      if (!hasOllamaBinary) {
        try {
          await execFileAsync('which', ['ollama']);
          hasOllamaBinary = true;
        } catch {
          hasOllamaBinary = false;
        }
      }

      if (!hasOllamaBinary) {
        const brewBin = resolveBrewBinary();
        if (brewBin) {
          const installChoice = await vscode.window.showInformationMessage(
            'Ollama is required to run local models. Install Ollama with Homebrew now, or download it from ollama.com?',
            { modal: true },
            'Install via Homebrew',
            'Open ollama.com/download',
          );
          if (installChoice === 'Open ollama.com/download') {
            await vscode.env.openExternal(vscode.Uri.parse('https://ollama.com/download'));
            return false;
          }
          if (installChoice !== 'Install via Homebrew') {
            return false;
          }
          progress.report({ message: 'Installing Ollama via Homebrew...' });
          const brewResult = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
            const proc = spawn(brewBin, ['install', 'ollama'], {
              env: { ...process.env, PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin` },
            });
            let lastErr = '';
            proc.stderr?.on('data', (chunk: Buffer) => {
              const line = chunk.toString('utf8').trim();
              if (line) lastErr = line.split('\n').pop() ?? line;
            });
            const sub = token.onCancellationRequested(() => {
              proc.kill('SIGTERM');
              resolve({ ok: false, error: 'Cancelled.' });
            });
            proc.on('error', (err) => {
              sub.dispose();
              resolve({ ok: false, error: err.message });
            });
            proc.on('close', (code) => {
              sub.dispose();
              if (code === 0) {
                resolve({ ok: true });
              } else {
                resolve({ ok: false, error: lastErr || `brew exited with code ${code}` });
              }
            });
          });
          if (!brewResult.ok) {
            if (brewResult.error !== 'Cancelled.') {
              void vscode.window.showErrorMessage(
                `Code-Y: Could not install Ollama via Homebrew (${brewResult.error}). Download it at https://ollama.com/download.`,
              );
            }
            return false;
          }
        } else {
          const downloadChoice = await vscode.window.showInformationMessage(
            'Ollama is required to run local models, and Homebrew was not found. Download Ollama from ollama.com, open it once, then run Set up local models again.',
            'Open ollama.com/download',
          );
          if (downloadChoice === 'Open ollama.com/download') {
            await vscode.env.openExternal(vscode.Uri.parse('https://ollama.com/download'));
          }
          return false;
        }
      }

      progress.report({ message: 'Starting Ollama server...' });
      const started = await startOllamaDaemon(20000);
      if (!started) {
        void vscode.window.showErrorMessage(
          'Code-Y: Ollama did not respond on http://localhost:11434 within 20 seconds. Open the Ollama app and try again.',
        );
        return false;
      }
      return true;
    };

    const pullModelWithGuiProgress = async (modelName: string): Promise<void> => {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Code-Y: Setting up ${modelName}`,
          cancellable: true,
        },
        async (progress, token) => {
          const ac = new AbortController();
          const cancelSub = token.onCancellationRequested(() => ac.abort());
          try {
            const ready = await ensureOllamaForSetup(progress, token);
            if (!ready || token.isCancellationRequested) {
              return;
            }

            let lastPercent = 0;
            progress.report({ message: `Pulling ${modelName}...` });
            await ollamaProvider.pullModel(
              modelName,
              ({ status, percent }) => {
                if (typeof percent === 'number' && percent > lastPercent) {
                  const inc = percent - lastPercent;
                  lastPercent = percent;
                  progress.report({ message: `${status} (${percent}%)`, increment: inc });
                } else {
                  progress.report({ message: status });
                }
              },
              ac.signal,
            );

            await vscode.workspace
              .getConfiguration('code-y')
              .update('ollama.model', modelName, vscode.ConfigurationTarget.Global);
            await chatViewProvider.refreshModels();
            void vscode.window.showInformationMessage(`Code-Y: ${modelName} is ready for local coding.`);
          } catch (err) {
            if (token.isCancellationRequested) {
              void vscode.window.showInformationMessage(`Code-Y: Cancelled download for ${modelName}.`);
            } else {
              void vscode.window.showErrorMessage(
                `Code-Y: Failed to pull ${modelName}: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          } finally {
            cancelSub.dispose();
          }
        },
      );
    };

    context.subscriptions.push(
      terminalTracker,
      statusBar,
      vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chatViewProvider, {
        webviewOptions: { retainContextWhenHidden: true },
      }),
      wrapCommand('code-y.focusChat', async () => {
        await vscode.commands.executeCommand('code-y.chatView.focus');
      }),
      wrapCommand('code-y.toggleRightChat', async () => {
        await vscode.commands.executeCommand('workbench.action.toggleAuxiliaryBar');
        await vscode.commands.executeCommand('code-y.chatView.focus');
      }),
      wrapCommand('code-y.moveChatRight', async () => {
        await vscode.commands.executeCommand('code-y.chatView.focus');
        await vscode.commands.executeCommand('workbench.action.moveFocusedView');
      }),
      wrapCommand('code-y.refreshModels', async () => {
        await chatViewProvider.refreshModels();
      }),
      wrapCommand('code-y.ask', async () => {
        const prompt = await vscode.window.showInputBox({
          prompt: 'Ask Code-Y',
          placeHolder: 'e.g. add a comment above the first line',
        });
        if (prompt && prompt.trim()) {
          await chatViewProvider.askFromCommand(prompt.trim());
        }
      }),
      wrapCommand('code-y.setApiKey', async () => {
        const cfg = vscode.workspace.getConfiguration('code-y');
        const preset = cfg.get<CloudPresetId>('cloud.preset', 'openrouter');
        const presetLabel = CLOUD_PRESETS[preset]?.label ?? preset;
        const key = await vscode.window.showInputBox({
          prompt: `Enter API key for ${presetLabel} (stored in macOS Keychain via VS Code SecretStorage)`,
          password: true,
          ignoreFocusOut: true,
          placeHolder: 'sk-...',
        });
        if (!key || !key.trim()) {
          return;
        }
        await secretStore.setCloudApiKey(key);
        await chatViewProvider.refreshKeyStatus();
        void vscode.window.showInformationMessage('Code-Y: Cloud API key saved securely.');
      }),
      wrapCommand('code-y.clearApiKey', async () => {
        await secretStore.clearCloudApiKey();
        await chatViewProvider.refreshKeyStatus();
        void vscode.window.showInformationMessage('Code-Y: Cloud API key removed.');
      }),
      wrapCommand('code-y.clearLocalData', async () => {
        const confirm = await vscode.window.showWarningMessage(
          'Clear all Code-Y local chat histories, task journal entries, usage logs, and permission audit logs on this device?',
          { modal: true },
          'Clear All Local Data',
          'Cancel',
        );
        if (confirm !== 'Clear All Local Data') {
          return;
        }
        await Promise.all([
          chatHistory.clearAllWorkspaces(),
          taskJournal.clearAll(),
          usageLogger.clearAll(),
          auditLog.clearAll(),
          AgentCheckpointManager.clearAllCheckpoints(storageDir),
        ]);
        chatViewProvider.resetInMemoryState();
        await statusBar.refresh();
        await Promise.all([journalView.refreshIfOpen(), permissionLogView.refreshIfOpen()]);
        void vscode.window.showInformationMessage(
          'Code-Y: Cleared all local chat histories, journal entries, usage logs, audit logs, and checkpoints.',
        );
      }),
      wrapCommand('code-y.clearCheckpoints', async () => {
        await AgentCheckpointManager.clearAllCheckpoints(storageDir);
        chatViewProvider.clearCheckpointsInMemory();
        void vscode.window.showInformationMessage('Code-Y: Cleared all stored Agent checkpoints.');
      }),
      wrapCommand('code-y.proposeCommit', async () => {
        const gitCtx = await getWorkspaceGitContext();
        if (!gitCtx) {
          void vscode.window.showWarningMessage('No git repository found in workspace.');
          return;
        }
        if (!gitCtx.status) {
          void vscode.window.showInformationMessage('Working tree is clean — nothing to commit.');
          return;
        }
        await vscode.commands.executeCommand('code-y.chatView.focus');
        await chatViewProvider.handlePrompt(
          `Write a concise one-line git commit message for these changes:\n\nStatus:\n${gitCtx.status}\n\nDiff:\n${gitCtx.diff}`,
        );
      }),
      wrapCommand('code-y.debugCommand', async () => {
        const lastFailure = terminalTracker.getLastFailure();
        const failureOutput = await vscode.window.showInputBox({
          prompt: 'Paste or confirm failing terminal output',
          value: lastFailure?.output ?? '',
          placeHolder: 'e.g. TypeError: Cannot read properties of undefined...',
          ignoreFocusOut: true,
        });
        if (!failureOutput || !failureOutput.trim()) {
          return;
        }

        const editor = vscode.window.activeTextEditor;
        const fnSnippet = editor ? await getRelevantFunctionSnippet(editor) : '';
        const prompt = fnSnippet
          ? `Fix the error shown in the failing terminal output. Relevant function:\n\`\`\`\n${fnSnippet}\n\`\`\``
          : 'Diagnose the error shown in the failing terminal output and propose a fix.';

        await vscode.commands.executeCommand('code-y.chatView.focus');
        await chatViewProvider.handlePrompt(prompt, {
          terminalOutput: failureOutput.trim(),
          isDebug: true,
        });
      }),
      wrapCommand('code-y.showJournal', async () => {
        await journalView.show();
      }),
      wrapCommand('code-y.showPermissionLog', async () => {
        await permissionLogView.show();
      }),
      wrapCommand('code-y.showSavings', async () => {
        const summary = await usageLogger.getSavingsSummary();
        const report = usageLogger.formatSavingsReport(summary);
        output.appendLine('--- Code-Y: Show Savings ---');
        output.appendLine(report);
        const doc = await vscode.workspace.openTextDocument({
          language: 'markdown',
          content: report,
        });
        await vscode.window.showTextDocument(doc, { preview: true });
      }),
      vscode.workspace.onDidChangeConfiguration(async (ev) => {
        if (!ev.affectsConfiguration('code-y.privacy.redactOutboundSecrets')) {
          return;
        }
        const cfg = vscode.workspace.getConfiguration('code-y');
        const current = cfg.get<boolean>('privacy.redactOutboundSecrets', true);
        if (!current) {
          const confirm = await vscode.window.showWarningMessage(
            'Disabling outbound secret redaction can expose API keys and private keys in cloud prompts. Keep disabled?',
            { modal: true },
            'Disable Redaction',
            'Keep Redaction ON',
          );
          if (confirm !== 'Disable Redaction') {
            await cfg.update('privacy.redactOutboundSecrets', true, vscode.ConfigurationTarget.Global);
            chatViewProvider.setConfirmedRedactionDisable(false);
          } else {
            chatViewProvider.setConfirmedRedactionDisable(true);
          }
        } else {
          chatViewProvider.setConfirmedRedactionDisable(false);
        }
      }),
      wrapCommand('code-y.openProjectNotes', async () => {
        const folder = vscode.workspace.workspaceFolders?.[0];
        if (!folder) {
          void vscode.window.showWarningMessage('Open a workspace folder first to edit .code-y/notes.md.');
          return;
        }
        const notesPath = getProjectNotesPath(folder.uri.fsPath);
        const notesUri = vscode.Uri.file(notesPath);
        try {
          await vscode.workspace.fs.stat(notesUri);
        } catch {
          await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(notesPath)));
          await vscode.workspace.fs.writeFile(
            notesUri,
            Buffer.from('# Project Notes\n- Stack: \n- Tests: \n', 'utf8'),
          );
        }
        const doc = await vscode.workspace.openTextDocument(notesUri);
        await vscode.window.showTextDocument(doc);
      }),
      wrapCommand('code-y.optimizeOllama', async () => {
        const cmd =
          'launchctl setenv OLLAMA_FLASH_ATTENTION 1 && launchctl setenv OLLAMA_KV_CACHE_TYPE q8_0 && launchctl setenv OLLAMA_NUM_PARALLEL 1 && launchctl setenv OLLAMA_MAX_LOADED_MODELS 1\n' +
          '# Or run Ollama directly in Terminal:\n' +
          'OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 ollama serve';
        output.appendLine('--- Optimize Ollama for 16 GB Apple Silicon ---');
        output.appendLine(cmd);
        output.show(true);
        const choice = await vscode.window.showInformationMessage(
          'Apply OLLAMA_FLASH_ATTENTION=1, OLLAMA_KV_CACHE_TYPE=q8_0, and single-model limits for faster Apple Silicon inference.',
          'Apply & Restart Ollama',
          'Copy Terminal Command',
        );
        if (choice === 'Apply & Restart Ollama') {
          await Promise.allSettled([
            execFileAsync('launchctl', ['setenv', 'OLLAMA_FLASH_ATTENTION', '1']),
            execFileAsync('launchctl', ['setenv', 'OLLAMA_KV_CACHE_TYPE', 'q8_0']),
            execFileAsync('launchctl', ['setenv', 'OLLAMA_NUM_PARALLEL', '1']),
            execFileAsync('launchctl', ['setenv', 'OLLAMA_MAX_LOADED_MODELS', '1']),
          ]);
          await vscode.commands.executeCommand('code-y.stopOllama');
          await vscode.commands.executeCommand('code-y.startOllama');
        } else if (choice === 'Copy Terminal Command') {
          await vscode.env.clipboard.writeText(
            'OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 ollama serve',
          );
        }
      }),
      wrapCommand('code-y.benchmarkModels', async () => {
        await runOllamaBenchmarks(ollamaProvider, llamaServerProvider);
      }),
      wrapCommand('code-y.createFolder', async (uri?: unknown) => {
        const folder = vscode.workspace.workspaceFolders?.[0];
        if (!folder) {
          const pickedParent = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            defaultUri: vscode.Uri.file(path.join(os.homedir(), 'Desktop')),
            openLabel: 'Choose Parent Folder',
            title: 'Code-Y: Choose where to create the new folder',
          });
          if (!pickedParent || pickedParent.length === 0) {
            return;
          }
          const folderName = await vscode.window.showInputBox({
            prompt: `New folder name inside ${pickedParent[0].fsPath}`,
            placeHolder: 'e.g. my-project',
            ignoreFocusOut: true,
          });
          if (!folderName || !folderName.trim()) {
            return;
          }
          const safeNewPath = resolveSafeWorkspacePath(pickedParent[0].fsPath, folderName.trim());
          if (!safeNewPath) {
            void vscode.window.showErrorMessage(`Unsafe folder name: ${folderName}`);
            return;
          }
          const newUri = vscode.Uri.file(safeNewPath);
          await vscode.workspace.fs.createDirectory(newUri);
          const openChoice = await vscode.window.showInformationMessage(
            `Created folder "${path.basename(safeNewPath)}". Open it in Code-Y?`,
            'Open Folder',
            'Not Now',
          );
          if (openChoice === 'Open Folder') {
            await vscode.commands.executeCommand('vscode.openFolder', newUri, false);
          }
          return;
        }

        if (!vscode.workspace.isTrusted) {
          void vscode.window.showWarningMessage('Folder creation inside untrusted workspaces is disabled.');
          return;
        }
        const rootFs = folder.uri.fsPath;
        let defaultPrefix = '';
        if (uri instanceof vscode.Uri && uri.fsPath.startsWith(rootFs)) {
          const rel = path.relative(rootFs, uri.fsPath);
          if (rel) {
            defaultPrefix = `${rel}/`;
          }
        }
        const inputPath = await vscode.window.showInputBox({
          prompt: 'New folder path (relative to workspace root)',
          value: defaultPrefix,
          placeHolder: 'e.g. src/components',
          ignoreFocusOut: true,
        });
        if (!inputPath || !inputPath.trim()) {
          return;
        }
        const safePath = resolveSafeWorkspacePath(rootFs, inputPath.trim());
        if (!safePath) {
          void vscode.window.showErrorMessage(`Unsafe folder path: ${inputPath}`);
          return;
        }
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(safePath));
        void vscode.window.showInformationMessage(`Code-Y: Created folder ${inputPath.trim()}`);
      }),
      wrapCommand('code-y.startOllama', async () => {
        const started = await startOllamaDaemon(8000);
        await chatViewProvider.refreshModels();
        if (!started) {
          void vscode.window.showErrorMessage(
            'Code-Y: Could not start Ollama on http://localhost:11434. Install Ollama from https://ollama.com/download or run Setup.',
          );
          return;
        }
        try {
          const { stdout } = await execFileAsync('pmset', ['-g']);
          if (/\blowpowermode\s+1\b/.test(stdout)) {
            void vscode.window.showWarningMessage(
              'Code-Y: macOS Low Power Mode is ON and limits local Ollama speed. Disable it in System Settings -> Battery for full Apple Silicon performance.',
            );
            return;
          }
        } catch {
          // Ignore pmset check errors
        }
        void vscode.window.showInformationMessage('Code-Y: Ollama is running.');
      }),
      wrapCommand('code-y.stopOllama', async () => {
        try {
          await execFileAsync('pkill', ['-x', 'ollama']);
        } catch {
          // Ignore if already stopped or named differently
        }
        await new Promise((r) => setTimeout(r, 400));
        await chatViewProvider.refreshModels();
        void vscode.window.showInformationMessage('Code-Y: Stopped Ollama.');
      }),
      wrapCommand('code-y.pullOllamaModel', async () => {
        const plan = buildDeviceModelPlan(detectDeviceHardware());
        const items = [
          {
            label: DEFAULT_LOCAL_MODEL,
            description: 'Default local coding model (~4.4 GB)',
            role: 'quality' as const,
          },
          ...plan.options
            .filter((o) => o.tag !== DEFAULT_LOCAL_MODEL)
            .map((o) => ({
              label: o.tag,
              description: `[${o.tier.toUpperCase()} · ${o.role.toUpperCase()}] ${o.summary}`,
              role: o.role,
            })),
          {
            label: 'Custom model name...',
            description: `Recommended max size for this device: ~${plan.maxSafeModelGb} GB`,
            role: undefined,
          },
        ];
        const picked = await vscode.window.showQuickPick(items, {
          placeHolder: `${plan.tierLabel} (${plan.spec.totalRamGb} GB RAM, ${plan.spec.freeDiskGb} GB free)`,
        });
        if (!picked) {
          return;
        }
        let modelName = picked.label;
        if (modelName.startsWith('Custom')) {
          const custom = await vscode.window.showInputBox({
            prompt: 'Enter Ollama model tag to pull',
            placeHolder: `e.g. ${DEFAULT_LOCAL_MODEL}`,
          });
          if (!custom || !custom.trim()) {
            return;
          }
          modelName = custom.trim();
        }
        const cfg = vscode.workspace.getConfiguration('code-y');
        if (picked.role === 'fast') {
          await cfg.update('models.fast', modelName, vscode.ConfigurationTarget.Global);
        } else {
          await cfg.update('models.quality', modelName, vscode.ConfigurationTarget.Global);
          await cfg.update('ollama.model', modelName, vscode.ConfigurationTarget.Global);
        }
        await pullModelWithGuiProgress(modelName);
      }),
      wrapCommand('code-y.setupLocalModels', async () => {
        const plan = buildDeviceModelPlan(detectDeviceHardware());
        const choice = await vscode.window.showInformationMessage(
          `Detected ${plan.spec.totalRamGb} GB RAM and ${plan.spec.freeDiskGb} GB free storage. Set up local models with ${DEFAULT_LOCAL_MODEL} (no terminal required)?`,
          `Pull ${DEFAULT_LOCAL_MODEL}`,
          'Choose Another Model',
        );
        if (choice === `Pull ${DEFAULT_LOCAL_MODEL}`) {
          await pullModelWithGuiProgress(DEFAULT_LOCAL_MODEL);
        } else if (choice === 'Choose Another Model') {
          await vscode.commands.executeCommand('code-y.pullOllamaModel');
        }
      }),
      wrapCommand('code-y.sendFeedback', async () => {
        const plan = buildDeviceModelPlan(detectDeviceHardware());
        const cfg = vscode.workspace.getConfiguration('code-y');
        const extVersion = String(context.extension.packageJSON.version ?? '0.1.0');
        const summary = await vscode.window.showInputBox({
          prompt: 'Describe your bug report or feature feedback (no secrets or file contents included)',
          placeHolder: 'e.g. Model speed, UI issue, or feature suggestion...',
          ignoreFocusOut: true,
        });
        if (summary === undefined) {
          return;
        }
        const report = [
          '# Code-Y Feedback Report',
          `- Version: ${extVersion}`,
          `- App: ${vscode.env.appName}`,
          `- Platform: ${process.platform} (${process.arch})`,
          `- Device Tier: ${plan.tierLabel} (${plan.spec.totalRamGb} GB RAM, ${plan.spec.freeDiskGb} GB free)`,
          `- Route Mode: ${cfg.get<string>('routing.mode', 'auto')}`,
          `- Think Mode: ${cfg.get<boolean>('ollama.think', false) ? 'on' : 'off'}`,
          '',
          '## Feedback',
          summary.trim() || '(describe issue here)',
        ].join('\n');
        await vscode.env.clipboard.writeText(report);
        const doc = await vscode.workspace.openTextDocument({ content: report, language: 'markdown' });
        await vscode.window.showTextDocument(doc);
        const feedbackUrl = readAppStringSetting('feedbackUrl', '');
        if (feedbackUrl && /^https:\/\//i.test(feedbackUrl)) {
          const openWeb = await vscode.window.showInformationMessage(
            'Redacted feedback report copied to clipboard and opened.',
            'Open Feedback Page',
          );
          if (openWeb === 'Open Feedback Page') {
            await vscode.env.openExternal(vscode.Uri.parse(feedbackUrl));
          }
        } else {
          void vscode.window.showInformationMessage(
            'Redacted feedback report opened & copied to clipboard (zero personal paths or API keys included).',
          );
        }
      }),
      wrapCommand('code-y.applyTheme', async () => {
        await vscode.workspace
          .getConfiguration('workbench')
          .update('colorTheme', 'Code-Y Obsidian Green', vscode.ConfigurationTarget.Global);
        void vscode.window.showInformationMessage('Code-Y: Applied Obsidian Green (#000000 + #66EE00) theme.');
      }),
      wrapCommand('code-y.showHome', () => {
        homeView.show();
      }),
      wrapCommand('code-y.checkUpdates', async () => {
        const res = await checkForUpdate({
          currentVersion: String(context.extension.packageJSON.version ?? '0.1.0'),
          force: true,
        });
        if (res.updateAvailable && res.latestTag) {
          const picked = await vscode.window.showInformationMessage(
            `Update available: ${res.latestTag}`,
            'Install Update',
            'Later',
          );
          if (picked === 'Install Update') {
            const confirm = await vscode.window.showInformationMessage(
              `Run this command in Terminal?\n${INSTALL_COMMAND}`,
              { modal: true },
              'Run Command',
            );
            if (confirm === 'Run Command') {
              const term = vscode.window.createTerminal('Code-Y: Update');
              term.show();
              term.sendText(INSTALL_COMMAND);
            }
          }
        } else {
          void vscode.window.showInformationMessage('Code-Y is up to date.');
        }
      }),
    );

    // Opt-in daily update check (default OFF; ask once on first run)
    const updateOptInAskedKey = 'code-y.updates.optInAsked';
    const lastUpdateCheckKey = 'code-y.updates.lastCheckAt';
    void (async () => {
      const cfg = vscode.workspace.getConfiguration('code-y');
      let enabled = cfg.get<boolean>('updates.check', false);
      if (!context.globalState.get<boolean>(updateOptInAskedKey, false)) {
        await context.globalState.update(updateOptInAskedKey, true);
        if (!enabled) {
          const choice = await vscode.window.showInformationMessage(
            'Enable daily opt-in check for new Code-Y releases on GitHub? (Off by default; sends no identifiers.)',
            'Enable',
            'Keep Off',
          );
          if (choice === 'Enable') {
            await cfg.update('updates.check', true, vscode.ConfigurationTarget.Global);
            enabled = true;
          }
        }
      }

      if (!enabled) {
        return;
      }

      const lastCheckIso = context.globalState.get<string>(lastUpdateCheckKey);
      const res = await checkForUpdate({
        currentVersion: String(context.extension.packageJSON.version ?? '0.1.0'),
        lastCheckIso,
      });
      if (res.checked) {
        await context.globalState.update(lastUpdateCheckKey, new Date().toISOString());
      }
      if (res.updateAvailable && res.latestTag) {
        const picked = await vscode.window.showInformationMessage(
          `Update available: ${res.latestTag}`,
          'Update...',
        );
        if (picked === 'Update...') {
          const confirm = await vscode.window.showInformationMessage(
            `Run this command in Terminal?\n${INSTALL_COMMAND}`,
            { modal: true },
            'Run Command',
          );
          if (confirm === 'Run Command') {
            const term = vscode.window.createTerminal('Code-Y: Update');
            term.show();
            term.sendText(INSTALL_COMMAND);
          }
        }
      }
    })();

    // Prompt once on first launch if Ollama is not running or has no local models yet.
    const firstRunKey = 'code-y.firstRunSetupPromptedV1';
    if (!context.globalState.get<boolean>(firstRunKey, false)) {
      void (async () => {
        await context.globalState.update(firstRunKey, true);
        let hasLocalModels = false;
        try {
          const existing = await ollamaProvider.listModels();
          hasLocalModels = existing.length > 0;
        } catch {
          hasLocalModels = false;
        }
        if (!hasLocalModels) {
          const action = await vscode.window.showInformationMessage(
            `Welcome to Code-Y. Set up local models (${DEFAULT_LOCAL_MODEL}) or attach your own Cloud API key.`,
            'Set up local models',
            'Add API Key',
            'Later',
          );
          if (action === 'Set up local models') {
            await vscode.commands.executeCommand('code-y.setupLocalModels');
          } else if (action === 'Add API Key') {
            await vscode.commands.executeCommand('code-y.setApiKey');
          }
        }
      })();
    }

    // Show the black & Obsidian Green "Code-Y / By Rathee Clan" first page on startup & every new window
    let homeShownOnStartup = false;
    const ensureHomeSplashIfIdle = async () => {
      if (homeShownOnStartup && homeView.isOpen) {
        return;
      }
      const allTabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs);
      const welcomeTabs = allTabs.filter(
        (t) =>
          t.label === 'Welcome' ||
          (t.input instanceof vscode.TabInputWebview &&
            t.input.viewType.includes('walkThrough')),
      );
      if (welcomeTabs.length > 0) {
        try {
          await vscode.window.tabGroups.close(welcomeTabs, true);
        } catch {
          // Ignore close failures on transient welcome tabs
        }
      }

      const realTabs = vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .filter(
          (t) =>
            t.label !== 'Welcome' &&
            !(
              t.input instanceof vscode.TabInputWebview &&
              (t.input.viewType.includes('code-y.homeView') ||
                t.input.viewType.includes('walkThrough'))
            ),
        );

      if (realTabs.length === 0 && !vscode.window.activeTextEditor) {
        homeShownOnStartup = true;
        homeView.show();
      }
    };

    void ensureHomeSplashIfIdle();
    const homeRetryTimer = setTimeout(() => {
      if (!homeShownOnStartup || !homeView.isOpen) {
        void ensureHomeSplashIfIdle();
      }
    }, 1200);
    context.subscriptions.push({ dispose: () => clearTimeout(homeRetryTimer) });

    // Apply Code-Y Obsidian Green across the whole workbench on first launch of this version.
    const themeFlagKey = 'code-y.obsidianThemeAppliedV1';
    if (!context.globalState.get<boolean>(themeFlagKey, false)) {
      void (async () => {
        await context.globalState.update(themeFlagKey, true);
        if (vscode.env.appName === 'Code-Y') {
          await vscode.workspace
            .getConfiguration('workbench')
            .update('colorTheme', 'Code-Y Obsidian Green', vscode.ConfigurationTarget.Global);
        } else {
          const choice = await vscode.window.showInformationMessage(
            'Switch VS Code to the matching Code-Y Obsidian Green (black + #66EE00) workbench theme?',
            'Apply Theme',
            'Keep Current',
          );
          if (choice === 'Apply Theme') {
            await vscode.commands.executeCommand('code-y.applyTheme');
          }
        }
      })();
    }

    // Ensure the right-side Code-Y chat bar stays visible on startup and folder reloads
    void vscode.commands.executeCommand('code-y.chatView.focus');
    const chatFocusTimer = setTimeout(() => {
      void vscode.commands.executeCommand('code-y.chatView.focus');
    }, 500);
    context.subscriptions.push({ dispose: () => clearTimeout(chatFocusTimer) });

    output.appendLine(`[${new Date().toISOString()}] Code-Y activated successfully.`);
  } catch (err) {
    const detail = err instanceof Error ? err.stack || err.message : String(err);
    output.appendLine(`[FATAL] Code-Y activation failed:\n${detail}`);
    output.show(true);
    void vscode.window.showErrorMessage(
      `Code-Y failed to activate: ${err instanceof Error ? err.message : String(err)}`,
    );
    throw err;
  }
}

export function deactivate(): void {}
