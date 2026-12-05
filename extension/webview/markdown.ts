function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderInlineMarkdown(escapedLine: string): string {
  return escapedLine
    .replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
}

function renderProseSegment(rawText: string): string {
  const lines = rawText.split('\n');
  const out: string[] = [];
  let inList = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    const listMatch = trimmed.match(/^[-*]\s+(.+)$/);

    if (headingMatch) {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      const level = headingMatch[1].length + 2; // h3..h5 inside chat card
      out.push(`<h${level}>${renderInlineMarkdown(escapeHtml(headingMatch[2]))}</h${level}>`);
    } else if (listMatch) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      out.push(`<li>${renderInlineMarkdown(escapeHtml(listMatch[1]))}</li>`);
    } else {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      if (trimmed === '') {
        out.push('<div class="md-spacer"></div>');
      } else {
        out.push(`<p>${renderInlineMarkdown(escapeHtml(rawLine))}</p>`);
      }
    }
  }

  if (inList) {
    out.push('</ul>');
  }
  return out.join('');
}

/**
 * Lightweight, XSS-safe markdown renderer for chat messages with Copy buttons on fenced code blocks.
 */
export function renderMarkdownInto(container: HTMLElement, rawMarkdown: string): void {
  const normalized = rawMarkdown.replace(/\r\n/g, '\n');
  const fenceRegex = /```([A-Za-z0-9_-]*)\n([\s\S]*?)(?:```|$)/g;
  const htmlParts: string[] = [];
  const codeSnippets: string[] = [];

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      htmlParts.push(renderProseSegment(normalized.slice(lastIndex, match.index)));
    }
    const lang = match[1] || 'text';
    const code = match[2].replace(/\n$/, '');
    const codeIdx = codeSnippets.length;
    codeSnippets.push(code);

    htmlParts.push(
      `<div class="code-block">` +
        `<div class="code-header">` +
          `<span class="code-lang">${escapeHtml(lang)}</span>` +
          `<button class="copy-code-btn secondary" data-code-idx="${codeIdx}" type="button">Copy</button>` +
        `</div>` +
        `<pre><code>${escapeHtml(code)}</code></pre>` +
      `</div>`,
    );
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < normalized.length) {
    htmlParts.push(renderProseSegment(normalized.slice(lastIndex)));
  }

  container.innerHTML = htmlParts.join('');

  const buttons = container.querySelectorAll<HTMLButtonElement>('.copy-code-btn');
  buttons.forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.codeIdx ?? '-1');
      const code = codeSnippets[idx] ?? '';
      try {
        await navigator.clipboard.writeText(code);
        btn.textContent = 'Copied';
        setTimeout(() => {
          btn.textContent = 'Copy';
        }, 1200);
      } catch {
        btn.textContent = 'Copy';
      }
    });
  });
}
