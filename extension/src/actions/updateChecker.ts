export const GITHUB_LATEST_RELEASE_URL =
  'https://api.github.com/repos/ayushrathie/Code-y/releases/latest';
export const INSTALL_COMMAND =
  'curl -fsSL https://codey.ratheefamily.com/install.sh | bash';
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

export function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, '');
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? '',
  };
}

/**
 * Returns > 0 if `a` is newer than `b`, 0 if equal, < 0 if older.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return 0;
  }
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  // Release without prerelease is newer than prerelease on same X.Y.Z
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (pa.prerelease === pb.prerelease) return 0;
  return pa.prerelease > pb.prerelease ? 1 : -1;
}

export function shouldCheckForUpdates(
  lastCheckIso: string | undefined,
  nowMs = Date.now(),
): boolean {
  if (!lastCheckIso) {
    return true;
  }
  const parsed = Date.parse(lastCheckIso);
  if (!Number.isFinite(parsed)) {
    return true;
  }
  return nowMs - parsed >= ONE_DAY_MS;
}

export interface UpdateCheckResult {
  checked: boolean;
  updateAvailable: boolean;
  latestTag?: string;
  releaseUrl?: string;
}

export async function checkForUpdate(params: {
  currentVersion: string;
  lastCheckIso?: string;
  nowMs?: number;
  force?: boolean;
  fetchFn?: typeof fetch;
}): Promise<UpdateCheckResult> {
  if (!params.force && !shouldCheckForUpdates(params.lastCheckIso, params.nowMs)) {
    return { checked: false, updateAvailable: false };
  }

  const doFetch = params.fetchFn ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await doFetch(GITHUB_LATEST_RELEASE_URL, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Code-Y',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      return { checked: true, updateAvailable: false };
    }
    const data = (await res.json()) as { tag_name?: string; html_url?: string };
    const latestTag = typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
    if (!latestTag) {
      return { checked: true, updateAvailable: false };
    }
    const isNewer = compareSemver(latestTag, params.currentVersion) > 0;
    return {
      checked: true,
      updateAvailable: isNewer,
      latestTag,
      releaseUrl: typeof data.html_url === 'string' ? data.html_url : undefined,
    };
  } catch {
    return { checked: true, updateAvailable: false };
  } finally {
    clearTimeout(timer);
  }
}
