import * as fs from 'node:fs';
import * as path from 'node:path';

export type PermissionMode = 'read-only' | 'ask' | 'auto-edit';

export type ToolKind =
  | 'read_file'
  | 'list_files'
  | 'search_text'
  | 'edit_file'
  | 'create_file'
  | 'create_folder'
  | 'run_command';

export type PermissionVerdict = 'allow' | 'ask' | 'deny';

export interface PathSafetyResult {
  safe: boolean;
  sensitive: boolean;
  resolvedPath?: string;
  relativePath?: string;
  reason?: string;
}

export interface PermissionCheckResult {
  verdict: PermissionVerdict;
  reason: string;
  pathInfo?: PathSafetyResult;
  exactTarget: string;
}

const SENSITIVE_DIR_NAMES = new Set(['.git', 'node_modules', '.vscode', '.ssh', '.aws']);

const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p8$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /credentials\.json$/i,
  /service[-_]?account.*\.json$/i,
  /^secrets?\.(?:json|ya?ml|toml|env)$/i,
];

const SAFE_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'SHELL',
  'USER',
  'LOGNAME',
  'COLORTERM',
  'FORCE_COLOR',
  'CI',
]);

export function buildSanitizedChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = baseEnv[key];
    if (typeof val === 'string') {
      clean[key] = val;
    }
  }
  if (!clean.PATH) {
    clean.PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';
  }
  return clean;
}

const DISALLOWED_SHELL_UNQUOTED_RE = /(?:&&|\|\||[;|`<>]|\$\(|[\r\n])/;

/**
 * Parses a command string into `[program, args]` without invoking a shell.
 * Rejects shell chaining, pipes, redirections, and command substitutions.
 */
export function parseCommandArgs(
  rawCommand: string,
): { ok: true; program: string; args: string[]; display: string } | { ok: false; reason: string } {
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    return { ok: false, reason: 'Empty command.' };
  }
  if (trimmed.includes('\0')) {
    return { ok: false, reason: 'Null bytes are not permitted in commands.' };
  }

  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let inToken = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const next = trimmed[i + 1] ?? '';

    if (escaped) {
      cur += ch;
      escaped = false;
      inToken = true;
      continue;
    }

    if (ch === '\\' && quote !== "'") {
      escaped = true;
      inToken = true;
      continue;
    }

    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        if (quote === '"' && ch === '$' && next === '(') {
          return { ok: false, reason: 'Command substitution $(...) is not allowed.' };
        }
        if (quote === '"' && ch === '`') {
          return { ok: false, reason: 'Backtick command substitution is not allowed.' };
        }
        cur += ch;
      }
      inToken = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      return { ok: false, reason: 'Multi-line shell scripts are not allowed.' };
    }

    if (DISALLOWED_SHELL_UNQUOTED_RE.test(ch + next) || ch === ';' || ch === '|' || ch === '&' || ch === '<' || ch === '>' || ch === '`') {
      return {
        ok: false,
        reason: 'Shell operators (&&, ||, ;, |, &, redirection, command substitution) are not allowed.',
      };
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }

    if (ch === '~' && !inToken) {
      return { ok: false, reason: 'Tilde path expansion (~) is not permitted in commands.' };
    }

    cur += ch;
    inToken = true;
  }

  if (escaped) {
    return { ok: false, reason: 'Trailing escape character in command.' };
  }
  if (quote) {
    return { ok: false, reason: 'Unterminated quote in command.' };
  }
  if (inToken) {
    tokens.push(cur);
  }
  if (tokens.length === 0) {
    return { ok: false, reason: 'Empty command.' };
  }

  const [program, ...args] = tokens;
  if (/^(?:sh|bash|zsh|dash|ksh|fish|osascript)$/i.test(path.basename(program))) {
    return { ok: false, reason: `Direct shell launcher "${program}" is not permitted.` };
  }
  const display = [program, ...args].map((t) => (/\s/.test(t) ? JSON.stringify(t) : t)).join(' ');
  return { ok: true, program, args, display };
}

export function isSensitiveRelativePath(relPath: string): boolean {
  const nfc = relPath.normalize('NFC').replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = nfc.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.some((s) => SENSITIVE_DIR_NAMES.has(s.toLowerCase()))) {
    return true;
  }
  const base = segments[segments.length - 1] ?? '';
  return SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(base));
}

function resolveWithExistingAncestor(targetPath: string): string {
  const missingParts: string[] = [];
  let cursor = path.resolve(targetPath);
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return path.resolve(targetPath);
    }
    missingParts.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realBase = fs.realpathSync(cursor);
  return path.join(realBase, ...missingParts);
}

function normalizeForPlatformCompare(p: string): string {
  const nfc = p.normalize('NFC');
  return process.platform === 'darwin' || process.platform === 'win32'
    ? nfc.toLowerCase()
    : nfc;
}

/**
 * Resolves symlinks and validates that a path stays strictly inside workspaceRoot.
 */
export function checkWorkspacePathSafety(
  workspaceRoot: string,
  requestedPath: string,
  opts?: { protectedRoots?: string[] },
): PathSafetyResult {
  if (requestedPath.includes('\0')) {
    return { safe: false, sensitive: false, reason: 'Path contains null byte.' };
  }
  const trimmed = requestedPath.trim().normalize('NFC');
  if (!trimmed) {
    return { safe: false, sensitive: false, reason: 'Empty path.' };
  }
  if (/^~(?:$|[/\\])/.test(trimmed)) {
    return { safe: false, sensitive: false, reason: `Home directory path "${requestedPath}" is outside the workspace.` };
  }

  let realRoot: string;
  try {
    realRoot = fs.existsSync(workspaceRoot)
      ? fs.realpathSync(workspaceRoot)
      : resolveWithExistingAncestor(workspaceRoot);
  } catch {
    realRoot = path.resolve(workspaceRoot);
  }

  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(realRoot, trimmed);

  let realTarget: string;
  try {
    realTarget = fs.existsSync(candidate)
      ? fs.realpathSync(candidate)
      : resolveWithExistingAncestor(candidate);
  } catch {
    return { safe: false, sensitive: false, reason: `Cannot resolve path: ${requestedPath}` };
  }

  const cmpTarget = normalizeForPlatformCompare(realTarget);
  const cmpRoot = normalizeForPlatformCompare(realRoot);
  const cmpRootWithSep = cmpRoot.endsWith(path.sep) ? cmpRoot : cmpRoot + path.sep;
  if (cmpTarget !== cmpRoot && !cmpTarget.startsWith(cmpRootWithSep)) {
    return {
      safe: false,
      sensitive: false,
      reason: `Path "${requestedPath}" is outside the workspace root.`,
    };
  }

  if (opts?.protectedRoots) {
    for (const rawProt of opts.protectedRoots) {
      if (!rawProt) continue;
      let protReal: string;
      try {
        protReal = fs.existsSync(rawProt) ? fs.realpathSync(rawProt) : path.resolve(rawProt);
      } catch {
        protReal = path.resolve(rawProt);
      }
      const cmpProt = normalizeForPlatformCompare(protReal);
      const cmpProtSep = cmpProt.endsWith(path.sep) ? cmpProt : cmpProt + path.sep;
      if (cmpTarget === cmpProt || cmpTarget.startsWith(cmpProtSep)) {
        return {
          safe: false,
          sensitive: true,
          reason: 'Access to extension storage paths is blocked.',
        };
      }
    }
  }

  const rel = path.relative(realRoot, realTarget) || '.';
  const sensitive = isSensitiveRelativePath(rel);

  return {
    safe: true,
    sensitive,
    resolvedPath: realTarget,
    relativePath: rel,
    reason: sensitive
      ? `Path "${rel}" is protected (.env, key file, .git, .vscode, or node_modules).`
      : undefined,
  };
}

export function evaluateToolPermission(params: {
  mode: PermissionMode;
  tool: ToolKind;
  workspaceRoot: string;
  targetPath?: string;
  command?: string;
  isTrusted?: boolean;
  protectedRoots?: string[];
  alwaysAllowEditsForWorkspace?: boolean;
  approvedSensitivePaths?: Set<string>;
}): PermissionCheckResult {
  const {
    mode: rawMode,
    tool,
    workspaceRoot,
    targetPath,
    command,
    isTrusted = true,
    protectedRoots,
    alwaysAllowEditsForWorkspace = false,
    approvedSensitivePaths,
  } = params;
  const mode: PermissionMode = isTrusted ? rawMode : 'read-only';

  if (tool === 'run_command') {
    const parsedCmd = parseCommandArgs(command ?? '');
    if (!parsedCmd.ok) {
      return { verdict: 'deny', reason: parsedCmd.reason, exactTarget: (command ?? '').trim() };
    }
    if (mode === 'read-only') {
      return {
        verdict: 'deny',
        reason: isTrusted
          ? 'Commands are disabled in Read-only mode.'
          : 'Commands are disabled in untrusted workspaces.',
        exactTarget: parsedCmd.display,
      };
    }
    return {
      verdict: 'ask',
      reason: 'Terminal commands always require explicit approval.',
      exactTarget: parsedCmd.display,
    };
  }

  // list_files and search_text without a specific path operate on workspace root (already filtered)
  if ((tool === 'list_files' || tool === 'search_text') && !targetPath) {
    return {
      verdict: 'allow',
      reason: 'Workspace-scoped read/search is allowed.',
      exactTarget: '*',
    };
  }

  const pathInfo = checkWorkspacePathSafety(workspaceRoot, targetPath ?? '', { protectedRoots });
  if (!pathInfo.safe) {
    return {
      verdict: 'deny',
      reason: pathInfo.reason ?? 'Path is outside the workspace.',
      pathInfo,
      exactTarget: targetPath ?? '',
    };
  }

  const rel = pathInfo.relativePath ?? targetPath ?? '';

  if (mode === 'read-only' && (tool === 'edit_file' || tool === 'create_file' || tool === 'create_folder')) {
    return {
      verdict: 'deny',
      reason: 'File writes are disabled in Read-only mode.',
      pathInfo,
      exactTarget: rel,
    };
  }

  if (pathInfo.sensitive) {
    if (approvedSensitivePaths?.has(rel)) {
      return {
        verdict: 'allow',
        reason: `User approved sensitive path "${rel}".`,
        pathInfo,
        exactTarget: rel,
      };
    }
    return {
      verdict: 'ask',
      reason: pathInfo.reason ?? `Sensitive path "${rel}" requires explicit approval.`,
      pathInfo,
      exactTarget: rel,
    };
  }

  if (tool === 'read_file' || tool === 'list_files' || tool === 'search_text') {
    return {
      verdict: 'allow',
      reason: 'Read-only workspace inspection is allowed.',
      pathInfo,
      exactTarget: rel,
    };
  }

  if (mode === 'auto-edit' || alwaysAllowEditsForWorkspace) {
    return {
      verdict: 'allow',
      reason:
        mode === 'auto-edit'
          ? 'Allowed automatically in Auto-edit mode.'
          : 'Allowed via workspace "Always allow edits".',
      pathInfo,
      exactTarget: rel,
    };
  }

  return {
    verdict: 'ask',
    reason: `Approval required before ${tool} on "${rel}".`,
    pathInfo,
    exactTarget: rel,
  };
}
