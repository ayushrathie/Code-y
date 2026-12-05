const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|pk|rk)-(?:ant-|or-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:gsk|xai|ghp|gho|ghu|ghs|glpat)_[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi,
  /\b([A-Za-z0-9_]*(?:api[_-]?key|secret|token|password|passwd|auth)[A-Za-z0-9_]*)\s*[:=]\s*["']?([^\s"']{6,})["']?/gi,
];

/**
 * Strips API keys, tokens, passwords, and private key blocks before persisting or injecting text.
 */
export function stripSecrets(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (full, keyName) => {
      if (typeof keyName === 'string' && /^[A-Za-z0-9_]+$/.test(keyName)) {
        return `${keyName}=[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  return out;
}

/**
 * Normalizes a journal line into a single sanitized line of at most maxWords words.
 */
export function sanitizeJournalLine(input: string, maxWords = 25): string {
  const cleaned = stripSecrets(input)
    .replace(/[\r\n]+/g, ' ')
    .replace(/^["'`\-\s*]+|["'`\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return 'Completed coding task.';
  }

  const words = cleaned.split(' ');
  if (words.length <= maxWords) {
    return words.join(' ');
  }
  return words.slice(0, maxWords).join(' ');
}
