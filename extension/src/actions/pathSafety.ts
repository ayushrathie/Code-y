import * as path from 'path';

/**
 * Resolves a proposed relative path safely inside the workspace root.
 * Rejects absolute paths and directory traversal ("..").
 */
export function resolveSafeWorkspacePath(
  workspaceRoot: string,
  proposedPath: string,
): string | null {
  const trimmed = proposedPath.trim();
  if (!trimmed || path.isAbsolute(trimmed)) {
    return null;
  }
  const resolved = path.resolve(workspaceRoot, trimmed);
  const rootWithSep = workspaceRoot.endsWith(path.sep)
    ? workspaceRoot
    : workspaceRoot + path.sep;
  if (resolved !== workspaceRoot && !resolved.startsWith(rootWithSep)) {
    return null;
  }
  return resolved;
}
