import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export interface ProjectTestCommand {
  command: string;
  source: string;
}

/**
 * Detects a standard project test runner command without executing anything.
 * Never executes without ToolExecutor approval and never runs in untrusted workspaces.
 */
export async function detectProjectTestCommand(
  workspaceRoot: string,
): Promise<ProjectTestCommand | undefined> {
  try {
    const pkgRaw = await fs.readFile(path.join(workspaceRoot, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as { scripts?: Record<string, string> };
    const testScript = pkg.scripts?.test?.trim();
    if (testScript && !/no test specified/i.test(testScript)) {
      return { command: 'npm test', source: 'package.json' };
    }
  } catch {
    // No package.json
  }

  for (const pyMarker of ['pytest.ini', 'pyproject.toml', 'setup.cfg']) {
    try {
      await fs.access(path.join(workspaceRoot, pyMarker));
      return { command: 'pytest', source: pyMarker };
    } catch {
      // Not present
    }
  }

  try {
    await fs.access(path.join(workspaceRoot, 'go.mod'));
    return { command: 'go test ./...', source: 'go.mod' };
  } catch {
    // Not a Go module
  }

  try {
    await fs.access(path.join(workspaceRoot, 'Cargo.toml'));
    return { command: 'cargo test', source: 'Cargo.toml' };
  } catch {
    // Not a Cargo crate
  }

  return undefined;
}

/**
 * Normalizes diagnostic + test failure details into a stable signature so repeated
 * identical verify failures stop retrying immediately instead of looping.
 */
export function normalizeVerifyFailureSignature(params: {
  diagnosticErrors: string[];
  testFailureOutput?: string;
}): string {
  const diagPart = params.diagnosticErrors
    .map((e) => e.trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .slice(0, 6)
    .join('|');
  const testPart = (params.testFailureOutput ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /\b(error|fail|failed|exception|traceback|assertion|syntaxerror|typeerror)\b/i.test(l))
    .slice(0, 6)
    .join('|')
    .replace(/\d+ms\b/gi, '<ms>');

  return `${diagPart}::${testPart}`.trim();
}
