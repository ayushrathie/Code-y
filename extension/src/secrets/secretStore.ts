import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import * as vscode from 'vscode';

const execFileAsync = promisify(execFile);

const API_KEY_SECRET_ID = 'code-y.cloudApiKey';
const MAC_KEYCHAIN_SERVICE = 'Code-Y Cloud API Key';
const MAC_KEYCHAIN_ACCOUNT = 'default';

/**
 * Stores the user's cloud API key strictly in macOS Keychain / VS Code SecretStorage.
 * In packaged Code-Y.app (ad-hoc signed), uses /usr/bin/security directly so macOS
 * never prompts for the "VSCodium Safe Storage" Keychain item.
 */
export class SecretStore {
  constructor(private readonly secrets: vscode.SecretStorage) {}

  private shouldUseMacKeychainCli(): boolean {
    return (
      process.platform === 'darwin' &&
      process.env.CODEY_USE_MAC_KEYCHAIN_CLI === '1'
    );
  }

  async getCloudApiKey(): Promise<string | undefined> {
    if (this.shouldUseMacKeychainCli()) {
      try {
        const { stdout } = await execFileAsync('/usr/bin/security', [
          'find-generic-password',
          '-s',
          MAC_KEYCHAIN_SERVICE,
          '-a',
          MAC_KEYCHAIN_ACCOUNT,
          '-w',
        ]);
        const trimmed = stdout.trim();
        if (trimmed) {
          return trimmed;
        }
      } catch {
        // Fall through to VS Code SecretStorage
      }
    }

    const raw = await this.secrets.get(API_KEY_SECRET_ID);
    const trimmed = raw?.trim();
    return trimmed ? trimmed : undefined;
  }

  async hasCloudApiKey(): Promise<boolean> {
    return (await this.getCloudApiKey()) !== undefined;
  }

  async setCloudApiKey(apiKey: string): Promise<void> {
    const clean = apiKey.replace(/[\r\n]/g, '').trim();
    if (this.shouldUseMacKeychainCli()) {
      try {
        await new Promise<void>((resolve, reject) => {
          // Pass interactive script over stdin with hex encoding (-X) so the plaintext secret never appears in `ps` argv.
          const hexSecret = Buffer.from(clean, 'utf8').toString('hex');
          const proc = spawn('/usr/bin/security', ['-i'], {
            stdio: ['pipe', 'ignore', 'pipe'],
          });
          let stderr = '';
          proc.stderr?.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
          });
          proc.on('error', reject);
          proc.on('close', (code) => {
            if (code === 0) {
              resolve();
            } else {
              reject(new Error(stderr.trim() || `security -i exited with code ${code}`));
            }
          });
          const cmd = `add-generic-password -U -s "${MAC_KEYCHAIN_SERVICE}" -a "${MAC_KEYCHAIN_ACCOUNT}" -T "/usr/bin/security" -X ${hexSecret}\n`;
          proc.stdin?.end(cmd, 'utf8');
        });
        return;
      } catch {
        // Fall back to SecretStorage
      }
    }
    await this.secrets.store(API_KEY_SECRET_ID, clean);
  }

  async clearCloudApiKey(): Promise<void> {
    if (this.shouldUseMacKeychainCli()) {
      try {
        await execFileAsync('/usr/bin/security', [
          'delete-generic-password',
          '-s',
          MAC_KEYCHAIN_SERVICE,
          '-a',
          MAC_KEYCHAIN_ACCOUNT,
        ]);
      } catch {
        // Ignore if not present
      }
    }
    await this.secrets.delete(API_KEY_SECRET_ID);
  }
}
