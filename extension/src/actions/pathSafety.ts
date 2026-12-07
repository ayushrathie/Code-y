import * as path from 'path';
import { checkWorkspacePathSafety } from '../tools/permissions';

/**
 * Resolves a proposed relative path safely inside the workspace root,
 * rejecting absolute paths, traversal (".."), `~`, symlinks outside root, and sensitive paths.
 */
export function resolveSafeWorkspacePath(
  workspaceRoot: string,
  proposedPath: string,
): string | null {
  const trimmed = proposedPath.trim();
  if (!trimmed || path.isAbsolute(trimmed)) {
    return null;
  }
  const safety = checkWorkspacePathSafety(workspaceRoot, trimmed);
  if (!safety.safe || safety.sensitive || !safety.resolvedPath) {
    return null;
  }
  return safety.resolvedPath;
}
