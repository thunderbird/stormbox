const CID_URL_RE = /cid:\s*(?:<([^>]+)>|([^"'\s)>]+))/gi;

function stripCidBrackets(value: string): string {
  return value.trim().replace(/^<\s*/, '').replace(/\s*>$/, '').trim();
}

function decodeCidComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Normalize a MIME Content-ID or cid: URL payload for comparison. Mirrors
 * the practical cases Roundcube handles: Content-ID headers commonly arrive
 * wrapped in angle brackets, while HTML may reference the same id as
 * `cid:foo`, `cid:<foo>`, or a percent-encoded URL component.
 */
export function normalizeContentId(value: string | null | undefined): string {
  if (value == null) return '';
  const trimmed = String(value).trim().replace(/^cid:/i, '');
  return stripCidBrackets(decodeCidComponent(stripCidBrackets(trimmed))).toLowerCase();
}

export function cidUrlContentId(value: string | null | undefined): string {
  const raw = String(value ?? '').trim();
  if (!/^cid:/i.test(raw)) return '';
  return normalizeContentId(raw.slice(4));
}

function addCidReference(out: Set<string>, value: string | null | undefined) {
  const id = cidUrlContentId(value);
  if (id) out.add(id);
}

function addCidReferencesInText(out: Set<string>, value: string | null | undefined) {
  if (!value) return;
  for (const match of String(value).matchAll(CID_URL_RE)) {
    const id = normalizeContentId(match[1] ?? match[2] ?? '');
    if (id) out.add(id);
  }
}

/**
 * Return Content-IDs referenced by cid: URLs in an HTML body. This is used
 * both to decide which JMAP blobs to fetch for inline rendering and which
 * referenced image parts should not be duplicated in the attachment list.
 */
export function referencedContentIds(html: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!html) return out;

  if (typeof DOMParser === 'function') {
    const doc = new DOMParser().parseFromString(String(html), 'text/html');
    doc.querySelectorAll('*').forEach((node) => {
      if (!(node instanceof Element)) return;
      addCidReference(out, node.getAttribute('src'));
      addCidReference(out, node.getAttribute('poster'));
      addCidReference(out, node.getAttribute('href'));
      addCidReference(out, node.getAttribute('xlink:href'));
      const srcset = node.getAttribute('srcset');
      if (srcset) {
        for (const candidate of srcset.split(',')) {
          addCidReference(out, candidate.trim().split(/\s+/)[0]);
        }
      }
      addCidReferencesInText(out, node.getAttribute('style'));
    });
  } else {
    addCidReferencesInText(out, html);
  }

  return out;
}

/**
 * Return only cid references that the renderer can author in place.
 * sanitizeMessageMarkup rewrites IMG src attributes; references in links,
 * CSS, poster, or srcset remain inert and do not justify hiding a part from
 * the attachment bar.
 */
export function referencedInlineImageContentIds(
  html: string | null | undefined,
): Set<string> {
  const out = new Set<string>();
  if (!html) return out;

  if (typeof DOMParser === 'function') {
    const doc = new DOMParser().parseFromString(String(html), 'text/html');
    doc.querySelectorAll('img[src]').forEach((node) => {
      addCidReference(out, node.getAttribute('src'));
    });
    return out;
  }

  // A malformed tag must not scan across later tag openers in the worker.
  const imageSource = /<img(?=\s)[^<>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s<>]+))/gi;
  for (const match of String(html).matchAll(imageSource)) {
    addCidReference(out, match[1] ?? match[2] ?? match[3]);
  }
  return out;
}
