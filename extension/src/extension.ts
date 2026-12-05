import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';

const execFileAsync = promisify(execFile);

function resolveOllamaBinary(): string {
  for (const candidate of ['/opt/homebrew/bin/ollama', '/usr/local/bin/ollama']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'ollama';
}
import { OllamaProvider } from './providers/ollamaProvider';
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
import {
  buildDeviceModelPlan,
  buildOllamaInstallCommand,
  detectDeviceHardware,
} from './actions/hardwareProfile';
import { checkForUpdate, INSTALL_COMMAND } from './actions/updateChecker';
import { resolveSafeWorkspacePath } from './actions/pathSafety';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Code-Y');
  context.subscriptions.push(output);
  output.appendLine(`[${new Date().toISOString()}] Activating Code-Y extension...`);

  try {
    const secretStore = new SecretStore(context.secrets);

    const ollamaProvider = new OllamaProvider(() => {
      const cfg = vscode.workspace.getConfiguration('code-y');
      return {
        baseUrl: cfg.get<string>('ollama.baseUrl', 'http://localhost:11434'),
        keepAlive: cfg.get<string>('ollama.keepAlive', '5m'),
        numCtx: cfg.get<number>('performance.numCtx', 6144),
        numPredict: cfg.get<number>('performance.numPredict', 1024),
      };
    });

    const cloudProvider = new OpenAICompatProvider(
      () => {
        const cfg = vscode.workspace.getConfiguration('code-y');
        const preset = cfg.get<CloudPresetId>('cloud.preset', 'openrouter');
        const resolved = resolveCloudEndpoint(
          preset,
          cfg.get<string>('cloud.baseUrl', ''),
          cfg.get<string>('cloud.model', ''),
        );
        return {
          preset,
          baseUrl: resolved.baseUrl,
          model: resolved.model,
          maxTokens: cfg.get<number>('performance.numPredict', 1024),
        };
      },
      () => secretStore.getCloudApiKey(),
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
    const homeView = new HomeViewProvider();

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
        await runOllamaBenchmarks(ollamaProvider);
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
        const ollamaBin = resolveOllamaBinary();
        const env = {
          ...process.env,
          OLLAMA_FLASH_ATTENTION: '1',
          OLLAMA_KV_CACHE_TYPE: 'q8_0',
          OLLAMA_NUM_PARALLEL: '1',
          OLLAMA_MAX_LOADED_MODELS: '1',
          PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin`,
        };
        try {
          const child = spawn(ollamaBin, ['serve'], {
            detached: true,
            stdio: 'ignore',
            env,
          });
          child.unref();
        } catch (err) {
          await chatViewProvider.refreshModels();
          void vscode.window.showErrorMessage(
            `Failed to start Ollama: ${err instanceof Error ? err.message : String(err)}`,
          );
          return;
        }
        for (let i = 0; i < 10; i++) {
          await new Promise((r) => setTimeout(r, 600));
          try {
            await ollamaProvider.listModels();
            await chatViewProvider.refreshModels();
            try {
              const { stdout } = await execFileAsync('pmset', ['-g']);
              if (/\blowpowermode\s+1\b/.test(stdout)) {
                void vscode.window.showWarningMessage(
                  'Code-Y: macOS Low Power Mode is ON and throttles local Ollama speed (~2-3x slower). Disable it in System Settings -> Battery for full Apple Silicon speed.',
                );
                return;
              }
            } catch {
              // Ignore pmset check errors
            }
            void vscode.window.showInformationMessage('Code-Y: Ollama is running.');
            return;
          } catch {
            // Keep polling until Ollama listens on 11434
          }
        }
        await chatViewProvider.refreshModels();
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
          ...plan.options.map((o) => ({
            label: o.tag,
            description: `[${o.tier.toUpperCase()} · ${o.role.toUpperCase()}] ${o.summary}`,
            option: o,
          })),
          {
            label: 'Custom model name...',
            description: `Recommended max size for this device: ~${plan.maxSafeModelGb} GB`,
            option: undefined,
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
            placeHolder: `e.g. ${plan.recommendedQuality}`,
          });
          if (!custom || !custom.trim()) {
            return;
          }
          modelName = custom.trim();
        }
        const cfg = vscode.workspace.getConfiguration('code-y');
        if (picked.option?.role === 'fast') {
          await cfg.update('models.fast', modelName, vscode.ConfigurationTarget.Global);
        } else {
          await cfg.update('models.quality', modelName, vscode.ConfigurationTarget.Global);
          await cfg.update('ollama.model', modelName, vscode.ConfigurationTarget.Global);
        }
        const term = vscode.window.createTerminal('Code-Y: Ollama Pull');
        term.show();
        term.sendText(buildOllamaInstallCommand([modelName]));
      }),
      wrapCommand('code-y.setupLocalModels', async () => {
        const plan = buildDeviceModelPlan(detectDeviceHardware());
        const targetModels =
          plan.recommendedFast === plan.recommendedQuality
            ? [plan.recommendedQuality]
            : [plan.recommendedFast, plan.recommendedQuality];
        const cmd = buildOllamaInstallCommand(targetModels);
        const choice = await vscode.window.showInformationMessage(
          `Detected ${plan.tierLabel} (${plan.spec.totalRamGb} GB RAM, ${plan.spec.freeDiskGb} GB free). ${plan.note} Recommended: Fast="${plan.recommendedFast}", Quality="${plan.recommendedQuality}".`,
          'Install Recommended Pair',
          'Copy Install Command',
          'Choose Custom Model',
        );
        if (choice === 'Install Recommended Pair') {
          const cfg = vscode.workspace.getConfiguration('code-y');
          await cfg.update('models.fast', plan.recommendedFast, vscode.ConfigurationTarget.Global);
          await cfg.update('models.quality', plan.recommendedQuality, vscode.ConfigurationTarget.Global);
          await cfg.update('ollama.model', plan.recommendedQuality, vscode.ConfigurationTarget.Global);
          const term = vscode.window.createTerminal('Code-Y: Device Model Setup');
          term.show();
          term.sendText(cmd);
        } else if (choice === 'Copy Install Command') {
          await vscode.env.clipboard.writeText(cmd);
          void vscode.window.showInformationMessage('Copied Ollama serve + pull command to clipboard.');
        } else if (choice === 'Choose Custom Model') {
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
        const feedbackUrl = cfg.get<string>('feedbackUrl', '').trim();
        if (feedbackUrl && /^https?:\/\//i.test(feedbackUrl)) {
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
