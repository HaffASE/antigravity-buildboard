export const MAX_XML_BYTES = 720_000;
export const MAX_XML_DEPTH = 64;
export const MAX_XML_NODES = 12_000;
export const MAX_ATTR_LENGTH = 65_536;

const UTF8_ENCODER = new TextEncoder();

export function utf8ByteLength(input: string): number {
  return UTF8_ENCODER.encode(input).byteLength;
}

export class XmlParseError extends Error {
  readonly code:
    | "XML_TOO_LARGE"
    | "XML_FORBIDDEN_DOCTYPE"
    | "XML_MALFORMED"
    | "XML_DEPTH_EXCEEDED"
    | "XML_NODE_LIMIT"
    | "XML_ATTR_TOO_LONG";

  constructor(
    code: XmlParseError["code"],
    message: string,
  ) {
    super(message);
    this.name = "XmlParseError";
    this.code = code;
  }
}

export interface XmlAttrSpan {
  name: string;
  value: string;
  start: number;
  end: number;
  valueStart: number;
  valueEnd: number;
  quote: '"' | "'";
}

export interface XmlElement {
  tag: string;
  attrs: Record<string, string>;
  rawAttrs: XmlAttrSpan[];
  start: number;
  openEnd: number;
  end: number;
  selfClosing: boolean;
  children: XmlElement[];
  text: string;
}

export interface SourceSpanEdit {
  start: number;
  end: number;
  replacement: string;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeXmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const cp = Number.parseInt(body.slice(2), 16);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
        try {
          return String.fromCodePoint(cp);
        } catch {
          return full;
        }
      }
      return full;
    }
    if (body.startsWith("#")) {
      const cp = Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
        try {
          return String.fromCodePoint(cp);
        } catch {
          return full;
        }
      }
      return full;
    }
    return NAMED_ENTITIES[body] ?? full;
  });
}

export function encodeXmlAttr(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Convert an HTML-formatted Draw.io label to safe plain text (never executed as HTML).
 */
export function stripHtmlToText(raw: string): string {
  if (!raw) return "";
  // Decode once (for XML attribute values that already decoded once in parseXml,
  // or inner HTML entities like &amp; / &nbsp; / &#10;)
  const withBreaks = raw
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(div|p|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeXmlEntities(withBreaks)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && idx < arr.length - 1 && arr[idx - 1]!.length > 0))
    .join("\n")
    .trim();
}

function isNameStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    ch === "_" ||
    ch === ":"
  );
}

function isNameChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    isNameStart(ch) ||
    (code >= 48 && code <= 57) || // 0-9
    ch === "-" ||
    ch === "."
  );
}

function isWs(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

/**
 * Strict, bounded, zero-dependency XML parser that preserves exact UTF-16 source
 * offsets for surgical source-preserving mutations.
 * Rejects <!DOCTYPE and <!ENTITY to prevent XXE / entity expansion attacks.
 */
export function parseXml(source: string): XmlElement {
  const byteLen = utf8ByteLength(source);
  if (byteLen > MAX_XML_BYTES) {
    throw new XmlParseError(
      "XML_TOO_LARGE",
      `XML payload is ${byteLen} bytes (limit: ${MAX_XML_BYTES} bytes)`,
    );
  }

  let i = 0;
  const len = source.length;
  // Skip UTF-8 BOM if present
  if (source.charCodeAt(0) === 0xfeff) i = 1;

  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;
  let nodeCount = 0;

  const skipWs = (): void => {
    while (i < len && isWs(source[i]!)) i++;
  };

  while (i < len) {
    const lt = source.indexOf("<", i);
    if (lt === -1) {
      const trailing = source.slice(i);
      if (stack.length > 0) {
        stack[stack.length - 1]!.text += decodeXmlEntities(trailing);
      } else if (trailing.trim().length > 0) {
        throw new XmlParseError("XML_MALFORMED", "Unexpected trailing text outside XML root");
      }
      break;
    }

    if (lt > i) {
      const chunk = source.slice(i, lt);
      if (stack.length > 0) {
        stack[stack.length - 1]!.text += decodeXmlEntities(chunk);
      } else if (chunk.trim().length > 0) {
        throw new XmlParseError("XML_MALFORMED", "Unexpected text before XML root element");
      }
      i = lt;
    }

    // Comment <!-- ... -->
    if (source.startsWith("<!--", i)) {
      const end = source.indexOf("-->", i + 4);
      if (end === -1) {
        throw new XmlParseError("XML_MALFORMED", "Unterminated XML comment");
      }
      i = end + 3;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (source.startsWith("<![CDATA[", i)) {
      const end = source.indexOf("]]>", i + 9);
      if (end === -1) {
        throw new XmlParseError("XML_MALFORMED", "Unterminated CDATA section");
      }
      if (stack.length === 0) {
        throw new XmlParseError("XML_MALFORMED", "CDATA section outside XML root");
      }
      stack[stack.length - 1]!.text += source.slice(i + 9, end);
      i = end + 3;
      continue;
    }

    // Processing instruction <? ... ?>
    if (source.startsWith("<?", i)) {
      const end = source.indexOf("?>", i + 2);
      if (end === -1) {
        throw new XmlParseError("XML_MALFORMED", "Unterminated processing instruction");
      }
      i = end + 2;
      continue;
    }

    // Reject <!DOCTYPE, <!ENTITY, or any other DTD declaration
    if (source.startsWith("<!", i)) {
      const head = source.slice(i, i + 16).toUpperCase();
      if (head.startsWith("<!DOCTYPE") || head.startsWith("<!ENTITY")) {
        throw new XmlParseError(
          "XML_FORBIDDEN_DOCTYPE",
          "DOCTYPE and ENTITY declarations are forbidden for XML security",
        );
      }
      throw new XmlParseError(
        "XML_FORBIDDEN_DOCTYPE",
        "XML declarations (<!...>) other than comments and CDATA are forbidden",
      );
    }

    // Closing tag </name>
    if (source.startsWith("</", i)) {
      i += 2;
      const nameStart = i;
      if (i >= len || !isNameStart(source[i]!)) {
        throw new XmlParseError("XML_MALFORMED", `Invalid closing tag at offset ${i}`);
      }
      while (i < len && isNameChar(source[i]!)) i++;
      const closeName = source.slice(nameStart, i);
      skipWs();
      if (i >= len || source[i] !== ">") {
        throw new XmlParseError("XML_MALFORMED", `Expected '>' closing </${closeName}> at offset ${i}`);
      }
      i += 1;
      const open = stack.pop();
      if (!open || open.tag !== closeName) {
        throw new XmlParseError(
          "XML_MALFORMED",
          `Mismatched closing tag </${closeName}> (expected </${open?.tag ?? "none"}>)`,
        );
      }
      open.end = i;
      continue;
    }

    // Opening tag <name ...> or <name ... />
    const tagStart = i;
    i += 1;
    const nameStart = i;
    if (i >= len || !isNameStart(source[i]!)) {
      throw new XmlParseError("XML_MALFORMED", `Invalid tag name at offset ${tagStart}`);
    }
    while (i < len && isNameChar(source[i]!)) i++;
    const tagName = source.slice(nameStart, i);

    nodeCount += 1;
    if (nodeCount > MAX_XML_NODES) {
      throw new XmlParseError(
        "XML_NODE_LIMIT",
        `XML exceeds maximum element count (${MAX_XML_NODES})`,
      );
    }

    if (stack.length >= MAX_XML_DEPTH) {
      throw new XmlParseError(
        "XML_DEPTH_EXCEEDED",
        `XML nesting depth exceeds limit (${MAX_XML_DEPTH})`,
      );
    }

    const attrs: Record<string, string> = {};
    const rawAttrs: XmlAttrSpan[] = [];
    let selfClosing = false;
    let sawSpace = false;

    while (i < len) {
      const beforeWs = i;
      skipWs();
      sawSpace = i > beforeWs;
      if (i >= len) {
        throw new XmlParseError("XML_MALFORMED", `Unterminated start tag <${tagName}>`);
      }
      if (source[i] === ">") {
        i += 1;
        break;
      }
      if (source.startsWith("/>", i)) {
        selfClosing = true;
        i += 2;
        break;
      }
      if (!sawSpace) {
        throw new XmlParseError(
          "XML_MALFORMED",
          `Missing whitespace before attribute in <${tagName}> at offset ${i}`,
        );
      }

      const attrStart = i;
      if (!isNameStart(source[i]!)) {
        throw new XmlParseError(
          "XML_MALFORMED",
          `Invalid attribute name in <${tagName}> at offset ${i}`,
        );
      }
      while (i < len && isNameChar(source[i]!)) i++;
      const attrName = source.slice(attrStart, i);
      skipWs();
      if (i >= len || source[i] !== "=") {
        throw new XmlParseError(
          "XML_MALFORMED",
          `Expected '=' after attribute "${attrName}" in <${tagName}>`,
        );
      }
      i += 1;
      skipWs();
      const quote = source[i];
      if (quote !== '"' && quote !== "'") {
        throw new XmlParseError(
          "XML_MALFORMED",
          `Expected quoted value for attribute "${attrName}" in <${tagName}>`,
        );
      }
      i += 1;
      const valStart = i;
      const closeQuote = source.indexOf(quote, valStart);
      if (closeQuote === -1) {
        throw new XmlParseError(
          "XML_MALFORMED",
          `Unterminated attribute value for "${attrName}" in <${tagName}>`,
        );
      }
      if (closeQuote - valStart > MAX_ATTR_LENGTH) {
        throw new XmlParseError(
          "XML_ATTR_TOO_LONG",
          `Attribute "${attrName}" in <${tagName}> exceeds max length (${MAX_ATTR_LENGTH})`,
        );
      }
      const rawVal = source.slice(valStart, closeQuote);
      if (rawVal.includes("<")) {
        throw new XmlParseError(
          "XML_MALFORMED",
          `Unescaped '<' inside attribute "${attrName}" in <${tagName}>`,
        );
      }
      const decoded = decodeXmlEntities(rawVal);
      i = closeQuote + 1;
      if (Object.prototype.hasOwnProperty.call(attrs, attrName)) {
        throw new XmlParseError(
          "XML_MALFORMED",
          `Duplicate attribute "${attrName}" on <${tagName}>`,
        );
      }
      attrs[attrName] = decoded;
      rawAttrs.push({
        name: attrName,
        value: decoded,
        start: attrStart,
        end: i,
        valueStart: valStart,
        valueEnd: closeQuote,
        quote,
      });
    }

    const elem: XmlElement = {
      tag: tagName,
      attrs,
      rawAttrs,
      start: tagStart,
      openEnd: i,
      end: i,
      selfClosing,
      children: [],
      text: "",
    };

    if (stack.length > 0) {
      stack[stack.length - 1]!.children.push(elem);
    } else {
      if (root) {
        throw new XmlParseError("XML_MALFORMED", "Multiple root XML elements found");
      }
      root = elem;
    }

    if (!selfClosing) {
      stack.push(elem);
    }
  }

  if (stack.length > 0) {
    throw new XmlParseError(
      "XML_MALFORMED",
      `Unclosed XML element <${stack[stack.length - 1]!.tag}>`,
    );
  }
  if (!root) {
    throw new XmlParseError("XML_MALFORMED", "Empty XML document");
  }
  return root;
}

/**
 * Apply non-overlapping source span edits in reverse offset order,
 * preserving all untouched regions byte-for-byte.
 */
export function applySourceSpans(source: string, edits: SourceSpanEdit[]): string {
  if (edits.length === 0) return source;
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  for (let idx = 0; idx < sorted.length; idx++) {
    const cur = sorted[idx]!;
    if (cur.start < 0 || cur.end < cur.start || cur.end > source.length) {
      throw new Error(`Invalid XML edit span [${cur.start}, ${cur.end}]`);
    }
    if (idx > 0) {
      const prev = sorted[idx - 1]!;
      // Since sorted descending by start, cur.end must not exceed prev.start
      if (cur.end > prev.start) {
        throw new Error(
          `Overlapping XML edit spans [${cur.start}, ${cur.end}] and [${prev.start}, ${prev.end}]`,
        );
      }
    }
  }

  let out = source;
  for (const edit of sorted) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  }
  return out;
}
