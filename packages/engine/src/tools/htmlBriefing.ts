import { validatePublicWebUrl } from './webCommon.js';

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '-',
  mdash: '--',
  hellip: '...',
  copy: '(c)',
  reg: '(R)',
};

const SKIPPED_SUBTREE_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'iframe',
  'object',
  'embed',
  'canvas',
]);

const CHROME_TAGS = new Set(['nav', 'footer', 'aside']);

const BLOCK_BOUNDARY_TAGS = new Set([
  'p',
  'div',
  'section',
  'article',
  'main',
  'header',
  'blockquote',
  'pre',
  'ul',
  'ol',
  'li',
  'tr',
  'table',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);

const HEADING_PREFIX: Readonly<Record<string, string>> = {
  h1: '# ',
  h2: '## ',
  h3: '### ',
  h4: '#### ',
  h5: '##### ',
  h6: '###### ',
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[A-Za-z]+);/gu, (full, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      if (Number.isInteger(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      if (Number.isInteger(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    return NAMED_HTML_ENTITIES[body.toLowerCase()] ?? full;
  });
}

/**
 * Decodes response bytes using Content-Type charset, BOM, or HTML `<meta charset>`,
 * falling back to UTF-8.
 */
export function decodeWebBytes(bytes: Uint8Array, contentType: string, isHtml: boolean): string {
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }

  let charset = /charset\s*=\s*"?([A-Za-z0-9._-]+)/iu.exec(contentType)?.[1];
  if (!charset && isHtml) {
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
    charset = /<meta[^>]{0,200}charset\s*=\s*["']?([A-Za-z0-9._-]+)/iu.exec(head)?.[1] ?? undefined;
  }
  if (charset) {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      // Fall back to UTF-8 when an unknown charset label is declared.
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}

function extractAttrValue(attrSlice: string, attrName: string): string | undefined {
  const lower = attrSlice.toLowerCase();
  let idx = 0;
  while (idx < lower.length) {
    const found = lower.indexOf(attrName, idx);
    if (found < 0) {
      return undefined;
    }
    const before = found === 0 ? ' ' : (lower[found - 1] ?? ' ');
    if (!/[\s/]/u.test(before)) {
      idx = found + attrName.length;
      continue;
    }
    let cursor = found + attrName.length;
    while (cursor < attrSlice.length && /\s/u.test(attrSlice[cursor] ?? '')) {
      cursor += 1;
    }
    if (attrSlice[cursor] !== '=') {
      idx = cursor;
      continue;
    }
    cursor += 1;
    while (cursor < attrSlice.length && /\s/u.test(attrSlice[cursor] ?? '')) {
      cursor += 1;
    }
    const quote = attrSlice[cursor];
    if (quote === '"' || quote === "'") {
      const end = attrSlice.indexOf(quote, cursor + 1);
      return end >= 0 ? attrSlice.slice(cursor + 1, end) : attrSlice.slice(cursor + 1);
    }
    let end = cursor;
    while (end < attrSlice.length && !/[\s>]/u.test(attrSlice[end] ?? '')) {
      end += 1;
    }
    return attrSlice.slice(cursor, end);
  }
  return undefined;
}

function hasHiddenMarker(attrSlice: string): boolean {
  const lower = attrSlice.toLowerCase();
  if (/(?:^|\s)hidden(?:\s|=|$)/u.test(lower)) {
    return true;
  }
  const ariaHidden = extractAttrValue(attrSlice, 'aria-hidden');
  return ariaHidden?.trim().toLowerCase() === 'true';
}

function resolveSafeHttpLink(rawHref: string | undefined, baseUrl: string): string | undefined {
  if (!rawHref) {
    return undefined;
  }
  const trimmed = decodeHtmlEntities(rawHref).trim();
  if (!trimmed || trimmed.startsWith('#')) {
    return undefined;
  }
  try {
    const resolved = new URL(trimmed, baseUrl);
    validatePublicWebUrl(resolved.href, 'web_fetch');
    return resolved.href;
  } catch {
    return undefined;
  }
}

interface ExtractedRegion {
  readonly title?: string;
  readonly text: string;
}

const RAW_TEXT_SKIP_TAGS = new Set(['script', 'style', 'noscript']);

function findClosingRawTag(html: string, fromIndex: number, tagName: string): number {
  const lower = html.toLowerCase();
  const needle = `</${tagName}`;
  let idx = fromIndex;
  while (idx < lower.length) {
    const found = lower.indexOf(needle, idx);
    if (found < 0) {
      return html.length;
    }
    const nextChar = lower[found + needle.length] ?? '';
    if (nextChar === '>' || /\s/u.test(nextChar)) {
      const gt = html.indexOf('>', found + needle.length);
      return gt >= 0 ? gt + 1 : html.length;
    }
    idx = found + needle.length;
  }
  return html.length;
}

function extractBriefingFromSlice(
  html: string,
  baseUrl: string,
  skipChrome: boolean
): ExtractedRegion {
  const parts: string[] = [];
  let title: string | undefined;
  const skipStack: string[] = [];
  let inTitle = false;
  let titleBuffer = '';
  let preDepth = 0;
  let activeLinkHref: string | undefined;
  let activeLinkText = '';
  let inLink = false;

  const pushText = (chunk: string): void => {
    if (!chunk) {
      return;
    }
    if (inLink) {
      activeLinkText += chunk;
      return;
    }
    parts.push(chunk);
  };

  let pos = 0;
  while (pos < html.length) {
    const lt = html.indexOf('<', pos);
    if (lt < 0) {
      const tail = decodeHtmlEntities(html.slice(pos));
      if (inTitle) {
        titleBuffer += tail;
      } else if (skipStack.length === 0) {
        pushText(preDepth > 0 ? tail : tail.replace(/[ \t\r\n]+/gu, ' '));
      }
      break;
    }

    if (lt > pos) {
      const textChunk = decodeHtmlEntities(html.slice(pos, lt));
      if (inTitle) {
        titleBuffer += textChunk;
      } else if (skipStack.length === 0) {
        pushText(preDepth > 0 ? textChunk : textChunk.replace(/[ \t\r\n]+/gu, ' '));
      }
    }

    if (html.startsWith('<!--', lt)) {
      const commentEnd = html.indexOf('-->', lt + 4);
      pos = commentEnd >= 0 ? commentEnd + 3 : html.length;
      continue;
    }

    const gt = html.indexOf('>', lt + 1);
    if (gt < 0) {
      break;
    }
    pos = gt + 1;

    const rawTag = html.slice(lt + 1, gt).trim();
    if (!rawTag || rawTag.startsWith('!') || rawTag.startsWith('?')) {
      continue;
    }

    const isClosing = rawTag.startsWith('/');
    const tagBody = isClosing ? rawTag.slice(1).trim() : rawTag;
    const spaceIdx = tagBody.search(/[\s/]/u);
    const tagName = (spaceIdx >= 0 ? tagBody.slice(0, spaceIdx) : tagBody).toLowerCase();
    const attrSlice = spaceIdx >= 0 ? tagBody.slice(spaceIdx) : '';
    const selfClosing = !isClosing && rawTag.endsWith('/');

    if (isClosing) {
      if (tagName === 'title' && inTitle) {
        inTitle = false;
        const normalizedTitle = titleBuffer.replace(/\s+/gu, ' ').trim();
        if (normalizedTitle && !title) {
          title = normalizedTitle;
        }
        titleBuffer = '';
        continue;
      }
      if (skipStack.length > 0) {
        const lastIdx = skipStack.lastIndexOf(tagName);
        if (lastIdx >= 0) {
          skipStack.length = lastIdx;
        }
        continue;
      }
      if (tagName === 'pre' && preDepth > 0) {
        preDepth -= 1;
        pushText('\n```\n\n');
        continue;
      }
      if (tagName === 'code' && preDepth === 0) {
        pushText('`');
        continue;
      }
      if (tagName === 'a' && inLink) {
        const label = activeLinkText.replace(/\s+/gu, ' ').trim();
        inLink = false;
        if (label) {
          parts.push(activeLinkHref ? `[${label}](${activeLinkHref})` : label);
        }
        activeLinkHref = undefined;
        activeLinkText = '';
        continue;
      }
      if (BLOCK_BOUNDARY_TAGS.has(tagName)) {
        pushText('\n\n');
      }
      continue;
    }

    if (skipStack.length > 0) {
      if (!selfClosing && (SKIPPED_SUBTREE_TAGS.has(tagName) || skipStack.includes(tagName))) {
        skipStack.push(tagName);
      }
      continue;
    }

    if (tagName === 'title') {
      if (!selfClosing) {
        inTitle = true;
        titleBuffer = '';
      }
      continue;
    }

    if (
      SKIPPED_SUBTREE_TAGS.has(tagName) ||
      (skipChrome && CHROME_TAGS.has(tagName)) ||
      hasHiddenMarker(attrSlice)
    ) {
      if (!selfClosing) {
        if (RAW_TEXT_SKIP_TAGS.has(tagName)) {
          pos = findClosingRawTag(html, pos, tagName);
        } else {
          skipStack.push(tagName);
        }
      }
      continue;
    }

    if (tagName === 'br') {
      pushText('\n');
      continue;
    }
    if (tagName === 'hr') {
      pushText('\n\n---\n\n');
      continue;
    }
    if (tagName === 'pre') {
      pushText('\n\n```\n');
      if (!selfClosing) {
        preDepth += 1;
      }
      continue;
    }
    if (tagName === 'code' && preDepth === 0) {
      pushText('`');
      continue;
    }
    if (tagName === 'a' && !selfClosing) {
      inLink = true;
      activeLinkHref = resolveSafeHttpLink(extractAttrValue(attrSlice, 'href'), baseUrl);
      activeLinkText = '';
      continue;
    }

    const headingPrefix = HEADING_PREFIX[tagName];
    if (headingPrefix) {
      pushText(`\n\n${headingPrefix}`);
      continue;
    }
    if (tagName === 'li') {
      pushText('\n- ');
      continue;
    }
    if (tagName === 'blockquote') {
      pushText('\n\n> ');
      continue;
    }
    if (BLOCK_BOUNDARY_TAGS.has(tagName)) {
      pushText('\n\n');
    }
  }

  const normalizedLines = parts
    .join('')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/gu, '').replace(/^[ \t]+/gu, ''))
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();

  return {
    ...(title ? { title } : {}),
    text: normalizedLines,
  };
}

function findPrimaryContainerSlice(html: string): string | undefined {
  const lower = html.toLowerCase();
  for (const tag of ['main', 'article'] as const) {
    const startRegex = new RegExp(`<${tag}(?:\\s|>)`, 'iu');
    const match = startRegex.exec(lower);
    if (!match) {
      continue;
    }
    const openEnd = html.indexOf('>', match.index);
    if (openEnd < 0) {
      continue;
    }
    const closeIdx = lower.lastIndexOf(`</${tag}>`);
    if (closeIdx > openEnd) {
      return html.slice(match.index, closeIdx + tag.length + 3);
    }
  }
  return undefined;
}

/**
 * Lightweight linear-time HTML-to-briefing extractor.
 *
 * Used when optional offline Readability/DOM/Turndown packages are not present in the
 * local cache; strips scripts/styles/hidden elements, extracts `<title>`, prefers `<main>`/
 * `<article>` when substantial, and emits clean bounded Markdown/text without running scripts.
 */
export function extractHtmlBriefing(
  html: string,
  baseUrl: string
): { readonly title?: string; readonly markdown: string } {
  const full = extractBriefingFromSlice(html, baseUrl, false);
  const primarySlice = findPrimaryContainerSlice(html);
  if (primarySlice) {
    const focused = extractBriefingFromSlice(primarySlice, baseUrl, true);
    if (focused.text.length >= 120 || focused.text.length >= full.text.length * 0.4) {
      return {
        ...(full.title ? { title: full.title } : {}),
        markdown: focused.text,
      };
    }
  }
  const strippedChrome = extractBriefingFromSlice(html, baseUrl, true);
  const chosenText =
    strippedChrome.text.length >= 80 || full.text.length === 0 ? strippedChrome.text : full.text;
  return {
    ...(full.title ? { title: full.title } : {}),
    markdown: chosenText,
  };
}
