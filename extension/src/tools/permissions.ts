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

const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /credentials\.json$/i,
  /service[-_]?account.*\.json$/i,
];

export function isSensitiveRelativePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalized.split('/');
  if (segments.includes('.git') || segments.includes('node_modules')) {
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

/**
 * Resolves symlinks and validates that a path stays strictly inside workspaceRoot.
 */
export function checkWorkspacePathSafety(
  workspaceRoot: string,
  requestedPath: string,
): PathSafetyResult {
  const trimmed = requestedPath.trim();
  if (!trimmed) {
    return { safe: false, sensitive: false, reason: 'Empty path.' };
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(workspaceRoot);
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

  const rootWithSep = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  if (realTarget !== realRoot && !realTarget.startsWith(rootWithSep)) {
    return {
      safe: false,
      sensitive: false,
      reason: `Path "${requestedPath}" is outside the workspace root.`,
    };
  }

  const rel = path.relative(realRoot, realTarget) || '.';
  const sensitive = isSensitiveRelativePath(rel);

  return {
    safe: true,
    sensitive,
    resolvedPath: realTarget,
    relativePath: rel,
    reason: sensitive
      ? `Path "${rel}" is protected (.env, key file, .git, or node_modules).`
      : undefined,
  };
}

export function evaluateToolPermission(params: {
  mode: PermissionMode;
  tool: ToolKind;
  workspaceRoot: string;
  targetPath?: string;
  command?: string;
  alwaysAllowEditsForWorkspace?: boolean;
  approvedSensitivePaths?: Set<string>;
}): PermissionCheckResult {
  const {
    mode,
    tool,
    workspaceRoot,
    targetPath,
    command,
    alwaysAllowEditsForWorkspace = false,
    approvedSensitivePaths,
  } = params;

  if (tool === 'run_command') {
    const cmd = (command ?? '').trim();
    if (!cmd) {
      return { verdict: 'deny', reason: 'Empty command.', exactTarget: '' };
    }
    if (mode === 'read-only') {
      return {
        verdict: 'deny',
        reason: 'Commands are disabled in Read-only mode.',
        exactTarget: cmd,
      };
    }
    return {
      verdict: 'ask',
      reason: 'Terminal commands always require explicit approval.',
      exactTarget: cmd,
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

  const pathInfo = checkWorkspacePathSafety(workspaceRoot, targetPath ?? '');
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
