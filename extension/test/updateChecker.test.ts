import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkForUpdate,
  compareSemver,
  GITHUB_LATEST_RELEASE_URL,
  shouldCheckForUpdates,
} from '../src/actions/updateChecker';

test('compareSemver orders major, minor, patch, and prerelease tags accurately', () => {
  assert.equal(compareSemver('v0.2.0', '0.1.0'), 1);
  assert.equal(compareSemver('v1.0.0', 'v0.9.9'), 1);
  assert.equal(compareSemver('v0.1.1', '0.1.0'), 1);
  assert.equal(compareSemver('v0.1.0', '0.1.0'), 0);
  assert.equal(compareSemver('v0.1.0-beta.1', '0.1.0'), -1);
  assert.equal(compareSemver('0.1.0', 'v0.1.0-rc.1'), 1);
  assert.equal(compareSemver('v0.0.9', '0.1.0'), -1);
});

test('shouldCheckForUpdates enforces 24-hour rate limit', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(shouldCheckForUpdates(undefined, now), true);
  assert.equal(shouldCheckForUpdates('invalid-date', now), true);
  assert.equal(shouldCheckForUpdates('2026-12-05T06:00:00Z', now), false);
  assert.equal(shouldCheckForUpdates('2026-12-04T12:00:00Z', now), true);
});

test('checkForUpdate fetches GitHub releases without identifying headers and detects newer tags', async () => {
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};

  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
    return new Response(
      JSON.stringify({
        tag_name: 'v0.2.0',
        html_url: 'https://github.com/ayushrathie/Code-y/releases/tag/v0.2.0',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const result = await checkForUpdate({
    currentVersion: '0.1.0',
    fetchFn: fakeFetch,
  });

  assert.equal(capturedUrl, GITHUB_LATEST_RELEASE_URL);
  assert.equal(capturedHeaders['User-Agent'], 'Code-Y');
  assert.equal(Object.keys(capturedHeaders).length, 2);
  assert.equal(result.checked, true);
  assert.equal(result.updateAvailable, true);
  assert.equal(result.latestTag, 'v0.2.0');

  const sameVersion = await checkForUpdate({
    currentVersion: '0.2.0',
    fetchFn: fakeFetch,
  });
  assert.equal(sameVersion.updateAvailable, false);
});
