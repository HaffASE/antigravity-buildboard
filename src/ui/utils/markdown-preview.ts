import { Marked, type TokenizerAndRendererExtension, type Tokens } from "marked";

const SAFE_SCHEMES = new Set(["http:", "https:", "mailto:"]);

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isSafeUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return SAFE_SCHEMES.has(parsed.protocol);
  } catch {
    return false;
  }
}

interface WikiLinkToken extends Tokens.Generic {
  type: "wikilink";
  raw: string;
  target: string;
  label: string;
}

/**
 * Token-level inline extension for `[[target]]` and `[[target|label]]`.
 * Because Marked tokenizes code blocks, inline code, and URLs separately,
 * wiki-link parsing NEVER corrupts code spans or generated HTML attributes.
 */
const wikiLinkExtension: TokenizerAndRendererExtension = {
  name: "wikilink",
  level: "inline",
  start(src: string) {
    const idx = src.indexOf("[[");
    return idx >= 0 ? idx : undefined;
  },
  tokenizer(src: string): WikiLinkToken | undefined {
    const match = /^\[\[([^\[\]|\n]+)(?:\|([^\[\]\n]+))?\]\]/.exec(src);
    if (!match) return undefined;
    const target = match[1].trim();
    const label = (match[2] ?? match[1]).trim();
    if (!target) return undefined;
    return {
      type: "wikilink",
      raw: match[0],
      target,
      label,
    };
  },
  renderer(token: Tokens.Generic): string {
    const wl = token as WikiLinkToken;
    const safeTarget = escapeHtml(wl.target);
    const safeLabel = escapeHtml(wl.label);
    return `<button type="button" class="bb-wikilink" data-wiki-target="${safeTarget}">${safeLabel}</button>`;
  },
};

/**
 * Render Markdown safely under strict MCP App CSP (`default-src 'none'`):
 * - Raw HTML in Markdown is escaped, never interpreted.
 * - Links are restricted to http/https/mailto only.
 * - Remote images are blocked (rendered as safe alt-text badges).
 * - `[[wiki-links]]` are parsed at token level (never corrupting code blocks or URLs).
 */
export function renderSafeMarkdown(markdown: string): string {
  const marked = new Marked({
    gfm: true,
    breaks: true,
  });

  marked.use({
    extensions: [wikiLinkExtension],
    renderer: {
      html(token: Tokens.HTML | Tokens.Tag): string {
        return escapeHtml(token.text);
      },
      link(token: Tokens.Link): string {
        const label = this.parser.parseInline(token.tokens);
        if (!isSafeUrl(token.href)) {
          return `<span>${label}</span>`;
        }
        const safeHref = escapeHtml(token.href);
        return `<a href="${safeHref}" data-external-link="${safeHref}" rel="noopener noreferrer">${label}</a>`;
      },
      image(token: Tokens.Image): string {
        const alt = escapeHtml(token.text || "image");
        return `<span class="bb-status-pill">[image: ${alt}]</span>`;
      },
    },
  });

  return marked.parse(markdown, { async: false });
}
