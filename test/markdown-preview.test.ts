import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderSafeMarkdown } from "../src/ui/utils/markdown-preview.js";

describe("markdown preview sanitization", () => {
  it("escapes raw HTML, blocks javascript: links and remote images, and renders safe wiki-links", () => {
    const md = [
      "Hello <script>alert(1)</script> world.",
      "[click me](javascript:alert(2))",
      "[safe](https://example.com/docs)",
      "![evil](https://tracker.evil/pixel.png)",
      "Inline code `[[NotALink]]` and fenced block:",
      "```ts\nconst x = '[[AlsoNotALink]]';\n```",
      "See [[Auth Service|Auth]] and [[<img src=x onerror=alert(3)>]].",
    ].join("\n\n");

    const html = renderSafeMarkdown(md);
    assert.equal(html.includes("<script>"), false, "must escape raw <script> tags");
    assert.equal(html.includes("javascript:"), false, "must strip javascript: links");
    assert.equal(html.includes("<img"), false, "must block remote <img> elements");
    assert.match(html, /\[image: evil\]/);
    assert.match(html, /href="https:\/\/example\.com\/docs"/);
    assert.match(html, /data-wiki-target="Auth Service"/);
    assert.match(html, /&lt;img src=x onerror=alert\(3\)&gt;/);
    assert.equal(html.includes("<img"), false, "must not produce raw <img> tag from wiki-links");
    assert.equal(html.includes('data-wiki-target="NotALink"'), false, "must not transform inline code wiki-links");
    assert.equal(html.includes('data-wiki-target="AlsoNotALink"'), false, "must not transform fenced code wiki-links");
  });
});
