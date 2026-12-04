// @vitest-environment jsdom
/**
 * Unit tests for the message-view iframe srcdoc builder.
 *
 * The MessageView component renders incoming HTML inside a sandboxed
 * iframe so that:
 *   - <style> blocks shipped by the email don't leak into the host
 *     webmail UI (which used to cause every email to render at one
 *     fixed width — whichever email's <style> last won the cascade),
 *   - any stray <script> survives only inert (no allow-scripts in
 *     the sandbox, no script-src in the CSP),
 *   - the email's own design is mostly preserved, but fixed-width
 *     content is constrained to the iframe width so the reading pane
 *     never needs horizontal scrolling.
 *
 * Exercise the iframe builder and DOMPurify with a DOM implementation
 * supported by DOMPurify.
 */

import { describe, it, expect } from 'vitest';
import {
  ALLOWED_URI_REGEXP,
  IFRAME_CSP,
  IFRAME_SANDBOX,
  BODY_THEME_COLORS,
  buildBodyCss,
  buildInlineImageDataUrl,
  buildMessageSrcDoc,
  isInlineImageType,
  normalizeContentId,
  referencedContentIds,
  referencedInlineImageContentIds,
  sanitizeMessageDocument,
  sanitizeMessageHtml,
} from '../../../src/utils/message-html';

function parseSrcDoc(srcdoc) {
  return new DOMParser().parseFromString(srcdoc, 'text/html');
}

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('buildMessageSrcDoc', () => {
  it('returns a complete HTML document with utf-8 charset and viewport', () => {
    const out = buildMessageSrcDoc('<p>hi</p>');
    expect(out.startsWith('<!DOCTYPE html>')).toBe(true);

    const doc = parseSrcDoc(out);
    const charset = doc.querySelector('meta[charset]');
    expect(charset?.getAttribute('charset')).toBe('utf-8');
    const viewport = doc.querySelector('meta[name="viewport"]');
    expect(viewport?.getAttribute('content')).toContain('width=device-width');
  });

  it('embeds the iframe Content-Security-Policy meta tag', () => {
    const doc = parseSrcDoc(buildMessageSrcDoc(''));
    const cspMeta = doc.querySelector('meta[http-equiv="Content-Security-Policy"]');
    expect(cspMeta).not.toBeNull();
    const csp = cspMeta.getAttribute('content') ?? '';
    expect(csp).toBe(IFRAME_CSP);

    // The CSP must forbid script-src by way of default-src 'none' and
    // never list a script-src whitelist. Anything else would let an
    // <script> survive the sanitizer and execute (inertness is a
    // belt-and-braces guarantee on top of the sandbox).
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toMatch(/script-src/);
    expect(csp).toMatch(/img-src[^;]*data:/);
    expect(csp).toMatch(/img-src[^;]*https:/);
    expect(csp).toMatch(/img-src[^;]*cid:/);
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).toContain("frame-src 'none'");
  });

  it('inlines a deliberately minimal themed stylesheet', () => {
    const doc = parseSrcDoc(buildMessageSrcDoc(''));
    const style = doc.querySelector('style');
    expect(style).not.toBeNull();
    const css = style.textContent ?? '';

    expect(css).toBe(buildBodyCss('light'));

    // We DO reset the user-agent's 8-px body margin, otherwise a
    // strip of host background bleeds through at every iframe edge.
    expect(css).toMatch(/html\s*\{[^}]*margin:\s*0/);
    expect(css).toMatch(/body\s*\{[^}]*margin:\s*0/);

    // The document canvas stays transparent so authored body backgrounds
    // propagate across the full iframe. The iframe element owns the themed
    // fallback for messages without their own background.
    expect(css).toMatch(/html\s*\{[^}]*background:\s*transparent/);
    expect(css).toContain(`color: ${BODY_THEME_COLORS.light.color};`);
    expect(css).not.toMatch(/body\s*\{[^}]*min-height:\s*100vh/);

    // We DO ship a sans-serif default for unstyled bodies. Almost all
    // marketing emails set their own font-family inline so this only
    // matters for plain HTML messages with no <style> at all.
    expect(css).toMatch(/font-family:/);

    // We DO constrain common fixed-width content so the message pane
    // never develops horizontal scrolling.
    expect(css).toMatch(/img,\s*video,\s*canvas,\s*svg\s*\{[^}]*max-width:\s*100%/);
    expect(css).toMatch(/table\s*\{[^}]*max-width:\s*100%/);
    expect(css).not.toMatch(/body\s*\*\s*\{/);

    // We must NOT add broad dark-mode hacks or re-style email-specific
    // elements. Anchor colour, blockquote borders, filters, and so on
    // are part of the email's design.
    expect(css).not.toMatch(/\bblockquote\b/);
    expect(css).not.toMatch(/\ba\s*\{/);
    expect(css).not.toMatch(/!important/);
    expect(css).not.toMatch(/\bfilter:/);
  });

  it('places the supplied HTML directly inside <body>', () => {
    const out = buildMessageSrcDoc('<p class="x">hello <b>world</b></p>');
    const doc = parseSrcDoc(out);
    const para = doc.querySelector('body > p.x');
    expect(para).not.toBeNull();
    expect(para.textContent).toBe('hello world');
    expect(para.querySelector('b')?.textContent).toBe('world');
  });

  it('preserves a sanitized document head and body presentation without nesting wrappers', () => {
    const email = [
      '<html class="email-root">',
      '<head><style>.content { background: #ddeeff; }</style></head>',
      '<body class="email-body" bgcolor="#f0f0f0" style="font-size:14px">',
      '<div class="content">hello</div>',
      '</body></html>',
    ].join('');
    const out = buildMessageSrcDoc(email);
    const doc = parseSrcDoc(out);

    expect(doc.querySelectorAll('html')).toHaveLength(1);
    expect(doc.querySelectorAll('head')).toHaveLength(1);
    expect(doc.querySelectorAll('body')).toHaveLength(1);
    expect(doc.documentElement.classList.contains('email-root')).toBe(true);
    expect(doc.body.classList.contains('email-body')).toBe(true);
    expect(doc.body.getAttribute('bgcolor')).toBe('#f0f0f0');
    expect(doc.body.getAttribute('style')).toContain('font-size:14px');

    const styles = doc.querySelectorAll('head > style');
    expect(styles).toHaveLength(2);
    expect(styles[0].textContent).toBe(buildBodyCss('light'));
    expect(styles[1].textContent).toContain('.content { background: #ddeeff; }');
    expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')).not.toBeNull();
  });

  it('does NOT re-sanitize: trusts the caller to have sanitized first', () => {
    // The builder is intentionally a passthrough on the body — the
    // MessageView component runs DOMPurify before calling us, and we
    // don't want to double-process. So if a (test-only) caller hands
    // us raw <script>, it goes through verbatim. The defence in depth
    // is the iframe sandbox + CSP, not the builder itself.
    const out = buildMessageSrcDoc('<p>hi</p><script>alert(1)</script>');
    expect(out).toContain('<script>alert(1)</script>');
    // But that script is inert at runtime: the sandbox attribute on
    // the <iframe> excludes allow-scripts, and the embedded CSP has
    // default-src 'none' with no script-src.
    expect(IFRAME_SANDBOX).not.toMatch(/allow-scripts/);
  });

  it('renders a usable empty document when no body is provided', () => {
    const out = buildMessageSrcDoc('');
    const doc = parseSrcDoc(out);
    expect(doc.body).not.toBeNull();
    // Whitespace only — no leftover placeholder, no thrown error from
    // a missing <body>.
    expect((doc.body.innerHTML ?? '').trim()).toBe('');
  });

  it('emits color-scheme=light by default and dark when requested', () => {
    const light = parseSrcDoc(buildMessageSrcDoc(''));
    expect(light.documentElement.getAttribute('style')).toContain('color-scheme: light');

    const dark = parseSrcDoc(buildMessageSrcDoc('', { colorScheme: 'dark' }));
    expect(dark.documentElement.getAttribute('style')).toContain('color-scheme: dark');
  });

  it('uses dark default canvas and text colors for simple HTML in dark mode', () => {
    const doc = parseSrcDoc(buildMessageSrcDoc('<p>test</p>', { colorScheme: 'dark' }));
    const css = doc.querySelector('style')?.textContent ?? '';

    expect(doc.documentElement.getAttribute('style')).toContain('color-scheme: dark');
    expect(css).toBe(buildBodyCss('dark'));
    expect(css).toMatch(/html\s*\{[^}]*background:\s*transparent/);
    expect(css).toContain(`color: ${BODY_THEME_COLORS.dark.color};`);
    expect(doc.querySelector('body > p')?.textContent).toBe('test');
  });

  it('rejects an unrecognised colorScheme value and falls back to light', () => {
    const out = buildMessageSrcDoc('', { colorScheme: 'javascript:alert(1)' });
    const doc = parseSrcDoc(out);
    expect(doc.documentElement.getAttribute('style')).toBe('color-scheme: light;');
    expect(doc.querySelector('style')?.textContent ?? '').toBe(buildBodyCss('light'));
    // The rogue value must NOT have ended up anywhere in the document.
    expect(out).not.toContain('javascript:');
  });
});

describe('IFRAME_SANDBOX', () => {
  it('pins the sandbox contract: same-origin + popups, no allow-scripts', () => {
    // Same-origin lets the parent measure the iframe height and rewrite
    // links. Popup permissions let target=_blank links open in a new
    // tab. No allow-scripts means any <script> that survives the
    // sanitizer is still inert at runtime (defence in depth on top of
    // the CSP).
    const tokens = IFRAME_SANDBOX.split(/\s+/).filter(Boolean).sort();
    expect(tokens).toEqual([
      'allow-popups',
      'allow-popups-to-escape-sandbox',
      'allow-same-origin',
    ]);
  });
});

describe('ALLOWED_URI_REGEXP', () => {
  it('permits the schemes a webmail message body can legitimately use', () => {
    expect(ALLOWED_URI_REGEXP.test('https://example.com')).toBe(true);
    expect(ALLOWED_URI_REGEXP.test('http://example.com')).toBe(true);
    expect(ALLOWED_URI_REGEXP.test('mailto:foo@bar.com')).toBe(true);
    expect(ALLOWED_URI_REGEXP.test('tel:+15555555555')).toBe(true);
    // CID is the message-internal scheme used for inline images, e.g.
    // <img src="cid:logo@example.com">. We need it through the
    // sanitizer because we may rewrite it to a blob URL later.
    expect(ALLOWED_URI_REGEXP.test('cid:logo@example.com')).toBe(true);
    // Relative URLs (no scheme) — the leading slash matches [^a-z].
    expect(ALLOWED_URI_REGEXP.test('/relative/path')).toBe(true);
    expect(ALLOWED_URI_REGEXP.test('#anchor')).toBe(true);
  });

  it('rejects javascript: and other dangerous schemes', () => {
    expect(ALLOWED_URI_REGEXP.test('javascript:alert(1)')).toBe(false);
    expect(ALLOWED_URI_REGEXP.test('vbscript:msgbox(1)')).toBe(false);
    // data: URLs are intentionally NOT allowed in href position by
    // this regexp (DOMPurify pairs it with attribute-context rules);
    // image-context data: URLs survive via CSP img-src.
    expect(ALLOWED_URI_REGEXP.test('data:text/html,<script>alert(1)</script>')).toBe(false);
  });
});

describe('integration: a real-world wide marketing email', () => {
  // The screenshot that motivated this change was a PledgeBox
  // newsletter built around the classic 640-px hero table with a
  // fixed-width image inside it. The current reading-pane contract is
  // that even these emails must not create horizontal message scrolling.
  const wideEmail = `
    <table width="640" cellpadding="0" cellspacing="0" align="center"
           style="width:640px; max-width:640px;">
      <tr>
        <td>
          <img src="https://example.com/hero.jpg" width="640" height="320"
               style="display:block;width:640px;height:auto;">
        </td>
      </tr>
      <tr>
        <td style="padding:24px;">
          <h1 style="font-size:32px;line-height:1.2;margin:0;">
            UltraPill — Tungsten Carbide Micro Cutter
          </h1>
        </td>
      </tr>
    </table>
  `;

  it('preserves the email markup while pairing it with overflow-prevention CSS', () => {
    const out = buildMessageSrcDoc(wideEmail);
    const doc = parseSrcDoc(out);

    const table = doc.querySelector('table');
    expect(table?.getAttribute('width')).toBe('640');
    expect(table?.getAttribute('align')).toBe('center');
    expect(table?.getAttribute('style')).toContain('width:640px');

    const img = doc.querySelector('img');
    expect(img?.getAttribute('width')).toBe('640');
    expect(img?.getAttribute('height')).toBe('320');
    expect(img?.getAttribute('style')).toContain('width:640px');

    const h1 = doc.querySelector('h1');
    expect(h1?.getAttribute('style')).toContain('font-size:32px');

    const css = doc.querySelector('style')?.textContent ?? '';
    expect(css).toMatch(/img,\s*video,\s*canvas,\s*svg\s*\{[^}]*max-width:\s*100%/);
    expect(css).toMatch(/table\s*\{[^}]*max-width:\s*100%/);
    // The iframe document must never own a scrollbar itself: the host
    // .message-view__body is the sole scroll container for the open
    // message, and a residual iframe-level scrollbar stacks beside the
    // host scrollbar as visual noise (and worse, can layer a horizontal
    // scrollbar inside the iframe when our zoom fit is even one pixel
    // off).
    expect(css).toMatch(/html\s*\{[\s\S]*?overflow:\s*hidden/);
    expect(css).toMatch(/body\s*\{[\s\S]*?overflow:\s*hidden/);
  });

  it('does NOT pair the email with broad override CSS beyond overflow prevention', () => {
    const out = buildMessageSrcDoc(wideEmail);
    const doc = parseSrcDoc(out);
    const css = doc.querySelector('style')?.textContent ?? '';

    expect(css).not.toMatch(/body\s*\*\s*\{/);
    expect(css).not.toMatch(/!important/);
    expect(css).not.toMatch(/\bfilter:/);
  });
});

describe('isInlineImageType', () => {
  it('accepts allowlisted raster types case-insensitively', () => {
    expect(isInlineImageType('image/png')).toBe(true);
    expect(isInlineImageType('IMAGE/JPEG')).toBe(true);
    expect(isInlineImageType(' image/gif ')).toBe(true);
    expect(isInlineImageType('image/webp')).toBe(true);
  });

  it('rejects svg, non-image, and malformed types', () => {
    expect(isInlineImageType('image/svg+xml')).toBe(false);
    expect(isInlineImageType('application/javascript')).toBe(false);
    expect(isInlineImageType('text/html')).toBe(false);
    expect(isInlineImageType('image/png" onerror="x')).toBe(false);
    expect(isInlineImageType('')).toBe(false);
    expect(isInlineImageType(null)).toBe(false);
  });
});

describe('buildInlineImageDataUrl', () => {
  it('builds a data: URL for an allowlisted raster image', () => {
    expect(buildInlineImageDataUrl(PNG_B64, 'image/png')).toBe(`data:image/png;base64,${PNG_B64}`);
  });

  it('refuses svg, non-image types, and bad base64', () => {
    expect(buildInlineImageDataUrl(PNG_B64, 'image/svg+xml')).toBeNull();
    expect(buildInlineImageDataUrl(PNG_B64, 'application/javascript')).toBeNull();
    expect(buildInlineImageDataUrl('not*valid*base64!', 'image/png')).toBeNull();
    expect(buildInlineImageDataUrl('', 'image/png')).toBeNull();
  });
});

describe('Content-ID matching helpers', () => {
  it('normalizes common Content-ID and cid: URL spellings', () => {
    expect(normalizeContentId('<logo@example.com>')).toBe('logo@example.com');
    expect(normalizeContentId(' < logo@example.com > ')).toBe('logo@example.com');
    expect(normalizeContentId('cid:%3Clogo%40example.com%3E')).toBe('logo@example.com');
    expect(normalizeContentId('cid:LOGO@EXAMPLE.COM')).toBe('logo@example.com');
  });

  it('finds cid references in HTML attributes without matching unrelated attachments', () => {
    const ids = referencedContentIds(`
      <img src="cid:%3Clogo%40example.com%3E">
      <picture><source srcset="cid:hero@example.com 1x, https://example.com/hero2.png 2x"></picture>
      <div style="background-image: url('cid:bg@example.com')"></div>
      <a href="mailto:person@example.com">not a cid</a>
    `);

    expect([...ids].sort()).toEqual([
      'bg@example.com',
      'hero@example.com',
      'logo@example.com',
    ]);
  });

  it('limits authored inline resolution to image src references', () => {
    const ids = referencedInlineImageContentIds(`
      <img src="cid:logo@example.com">
      <source srcset="cid:hero@example.com 1x">
      <a href="cid:download@example.com">download</a>
      <div style="background:url(cid:bg@example.com)"></div>
    `);

    expect([...ids]).toEqual(['logo@example.com']);
  });
});

describe('sanitizeMessageHtml', () => {
  function imgSrc(html, cidUrls = null) {
    const out = sanitizeMessageHtml(html, cidUrls);
    return new DOMParser().parseFromString(out, 'text/html').querySelector('img');
  }

  it('resolves a known cid: image to its mapped data: URL', () => {
    const dataUrl = `data:image/png;base64,${PNG_B64}`;
    const img = imgSrc('<p><img src="cid:logo@x"></p>', new Map([['logo@x', dataUrl]]));
    expect(img?.getAttribute('src')).toBe(dataUrl);
  });

  it('resolves angle-bracketed and percent-encoded cid: references', () => {
    const dataUrl = `data:image/png;base64,${PNG_B64}`;
    const img = imgSrc('<p><img src="cid:%3Clogo%40x%3E"></p>', new Map([['logo@x', dataUrl]]));
    expect(img?.getAttribute('src')).toBe(dataUrl);
  });

  it('leaves an unknown cid: reference untouched (renders broken, no fetch)', () => {
    const img = imgSrc('<img src="cid:missing@x">', new Map([['other@x', 'data:image/png;base64,AAAA']]));
    expect(img?.getAttribute('src')).toBe('cid:missing@x');
  });

  it('keeps an author-embedded raster data: image', () => {
    const src = `data:image/png;base64,${PNG_B64}`;
    const img = imgSrc(`<img src="${src}">`);
    expect(img?.getAttribute('src')).toBe(src);
  });

  it('strips an author-embedded data:image/svg+xml (the DATA_URI_TAGS gap)', () => {
    const img = imgSrc('<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">');
    // The img survives but its disallowed src is removed.
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBeNull();
  });

  it('strips non-image data: URLs smuggled onto an <img>', () => {
    const js = imgSrc('<img src="data:application/javascript;base64,YWxlcnQoMSk=">');
    expect(js?.getAttribute('src')).toBeNull();
    const html = imgSrc('<img src="data:text/html;base64,PHNjcmlwdD4=">');
    expect(html?.getAttribute('src')).toBeNull();
  });

  it('strips a disallowed data: image hidden in a <source> srcset sibling attribute', () => {
    const out = sanitizeMessageHtml('<picture><source src="data:image/svg+xml,foo"><img src="data:image/png;base64,' + PNG_B64 + '"></picture>');
    const doc = new DOMParser().parseFromString(out, 'text/html');
    const source = doc.querySelector('source');
    if (source) expect(source.getAttribute('src')).toBeNull();
    expect(doc.querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${PNG_B64}`);
  });

  it('never executes script: inline <script> is dropped', () => {
    const out = sanitizeMessageHtml('<p>hi</p><script>alert(1)</script>');
    expect(out).not.toMatch(/<script/i);
    expect(out).toContain('hi');
  });
});

describe('sanitizeMessageDocument', () => {
  it('preserves head styles and html/body presentation attributes', () => {
    const out = sanitizeMessageDocument(
      '<!doctype html><html class="email-root">'
      + '<head><style>.content{background:#ddeeff}.footer{background:#eef1f6}</style></head>'
      + '<body class="email-body" bgcolor="#ffffff" style="font-size:14px">'
      + '<div class="content">body</div><div class="footer">footer</div>'
      + '</body></html>',
    );
    const doc = parseSrcDoc(out);

    expect(doc.querySelector('head > style')?.textContent).toContain('.footer{background:#eef1f6}');
    expect(doc.documentElement.classList.contains('email-root')).toBe(true);
    expect(doc.body.classList.contains('email-body')).toBe(true);
    expect(doc.body.getAttribute('bgcolor')).toBe('#ffffff');
    expect(doc.body.getAttribute('style')).toContain('font-size:14px');
  });

  it('retains the fragment contract for reply and forward sanitization', () => {
    const fragment = sanitizeMessageHtml(
      '<html><head><style>.x{color:red}</style></head><body class="mail"><p>x</p></body></html>',
    );

    expect(fragment).not.toMatch(/<html|<head|<body/i);
    expect(fragment).toContain('<p>x</p>');
  });

  it('resolves inline cid images in whole-document mode', () => {
    const dataUrl = `data:image/png;base64,${PNG_B64}`;
    const out = sanitizeMessageDocument(
      '<html><body><img src="cid:logo@x"></body></html>',
      new Map([['logo@x', dataUrl]]),
    );

    expect(parseSrcDoc(out).querySelector('img')?.getAttribute('src')).toBe(dataUrl);
  });

  it('leaves CID images inert and strips author-supplied inline lookup attributes', () => {
    const doc = parseSrcDoc(sanitizeMessageDocument(
      '<img src="cid:%3CLogo%40Example.Org%3E" data-stormbox-inline-cid="ignored">'
      + '<img src="https://example.org/image.png" data-stormbox-inline-cid="spoofed">',
    ));
    const [inline, remote] = [...doc.querySelectorAll('img')];
    expect(inline.getAttribute('src')).toBeNull();
    expect(inline.getAttribute('data-stormbox-inline-cid')).toBe('logo@example.org');
    expect(remote.getAttribute('src')).toBe('https://example.org/image.png');
    expect(remote.hasAttribute('data-stormbox-inline-cid')).toBe(false);
  });

  it('opens links in SVG artwork in a separate tab', () => {
    const doc = parseSrcDoc(sanitizeMessageDocument(
      '<svg><a href="https://example.org"><text>Visit</text></a></svg>',
    ));
    const link = doc.querySelector('svg a[href]');
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
  });
});
