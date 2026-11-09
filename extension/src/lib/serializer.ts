/**
 * Serializes the live DOM into a self-contained, script-free HTML document.
 *
 * The page is never modified: the DOM is walked read-only and the HTML is built as a
 * string, which lets us capture runtime state that `outerHTML` loses (CSSOM-only
 * styles, shadow roots, canvas pixels, form values, the image actually displayed...).
 * External resources are replaced by registry tokens and embedded by the background.
 */

import { resolveFetchableUrl } from './cssText';
import { ResourceRegistry } from './registry';
import { processInlineStyle, serializeAdoptedSheets, serializeSheetOrDelegate, serializeStyleElementSheet } from './styles';

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SVG_NS = 'http://www.w3.org/2000/svg';

const VOID_ELEMENTS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
    'param', 'source', 'track', 'wbr', 'keygen',
]);

/** HTML elements dropped from the archive (scripts and active/embedded content) */
const SKIPPED_ELEMENTS = new Set([
    'script', 'noscript', 'base', 'object', 'embed', 'applet', 'frame', 'frameset', 'portal',
]);

/** <meta> names kept in the archive (they change rendering) */
const KEPT_META_NAMES = new Set(['viewport', 'color-scheme', 'theme-color']);

/** Attributes removed everywhere (handled separately or meaningless without scripts) */
const DROPPED_ATTRIBUTES = new Set(['nonce', 'integrity', 'action', 'formaction', 'ping']);

const MAX_IFRAME_DEPTH = 1;

interface Context {
    registry: ResourceRegistry;
    doc: Document;
    base: string;
    depth: number;
}

function escapeText(value: string): string {
    return value.replace(/[&<>\u00a0]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&nbsp;'));
}

function escapeAttribute(value: string): string {
    return value.replace(/[&"\u00a0]/g, (c) => (c === '&' ? '&amp;' : c === '"' ? '&quot;' : '&nbsp;'));
}

function serializeAttributes(attributes: Array<[string, string]>): string {
    let out = '';
    for (const [name, value] of attributes) {
        out += ` ${name}="${escapeAttribute(value)}"`;
    }
    return out;
}

function setAttribute(attributes: Array<[string, string]>, name: string, value: string): void {
    const existing = attributes.find(([n]) => n === name);
    if (existing) {
        existing[1] = value;
    } else {
        attributes.push([name, value]);
    }
}

function removeAttribute(attributes: Array<[string, string]>, name: string): void {
    const index = attributes.findIndex(([n]) => n === name);
    if (index >= 0) {
        attributes.splice(index, 1);
    }
}

function getShadowRoot(element: Element): ShadowRoot | null {
    if (element.shadowRoot) {
        return element.shadowRoot;
    }
    try {
        // Closed shadow roots are reachable from extensions (Firefox / Chrome)
        const firefoxRoot = (element as { openOrClosedShadowRoot?: ShadowRoot | null }).openOrClosedShadowRoot;
        if (firefoxRoot) {
            return firefoxRoot;
        }
        if (typeof chrome !== 'undefined' && chrome.dom?.openOrClosedShadowRoot) {
            return chrome.dom.openOrClosedShadowRoot(element as HTMLElement) ?? null;
        }
        return null;
    } catch {
        return null;
    }
}

// ============================================================================
// Images
// ============================================================================

interface SrcsetCandidate {
    url: string;
    width?: number;
    density?: number;
}

/**
 * Parses a srcset attribute (URLs may contain commas, e.g. CDN transformations).
 */
export function parseSrcset(srcset: string): SrcsetCandidate[] {
    const candidates: SrcsetCandidate[] = [];
    let i = 0;
    const n = srcset.length;
    while (i < n) {
        while (i < n && (/\s/.test(srcset[i]) || srcset[i] === ',')) i++;
        if (i >= n) break;
        let start = i;
        while (i < n && !/\s/.test(srcset[i])) i++;
        let url = srcset.slice(start, i);
        let descriptor = '';
        if (url.endsWith(',')) {
            url = url.replace(/,+$/, '');
        } else {
            start = i;
            let depth = 0;
            while (i < n && (srcset[i] !== ',' || depth > 0)) {
                if (srcset[i] === '(') depth++;
                if (srcset[i] === ')') depth--;
                i++;
            }
            descriptor = srcset.slice(start, i).trim();
        }
        const candidate: SrcsetCandidate = { url };
        const w = /(\d+)w/.exec(descriptor);
        const x = /([\d.]+)x/.exec(descriptor);
        if (w) candidate.width = parseInt(w[1], 10);
        else if (x) candidate.density = parseFloat(x[1]);
        if (url) candidates.push(candidate);
    }
    return candidates;
}

function pickFromSrcset(srcset: string, cssWidth: number, dpr: number): string | null {
    const candidates = parseSrcset(srcset);
    if (candidates.length === 0) return null;

    const widthCandidates = candidates.filter((c) => c.width).sort((a, b) => a.width! - b.width!);
    if (widthCandidates.length > 0) {
        const target = (cssWidth || 1000) * dpr;
        return (widthCandidates.find((c) => c.width! >= target) ?? widthCandidates[widthCandidates.length - 1]).url;
    }
    const densityCandidates = candidates.map((c) => ({ ...c, density: c.density ?? 1 })).sort((a, b) => a.density - b.density);
    return (densityCandidates.find((c) => c.density >= dpr) ?? densityCandidates[densityCandidates.length - 1]).url;
}

const LAZY_SRC_ATTRIBUTES = ['data-src', 'data-lazy-src', 'data-original', 'data-lazy', 'data-url'];
const LAZY_SRCSET_ATTRIBUTES = ['data-srcset', 'data-lazy-srcset'];

function firstAttribute(element: Element, names: string[]): string | null {
    for (const name of names) {
        const value = element.getAttribute(name);
        if (value && value.trim()) return value.trim();
    }
    return null;
}

/**
 * Chooses the URL of the image to embed: the one actually displayed when the image is
 * loaded, otherwise the lazy-loading source or the best srcset candidate.
 */
function pickImageSource(img: HTMLImageElement, ctx: Context): string | null {
    const view = ctx.doc.defaultView ?? window;
    const dpr = view.devicePixelRatio || 1;
    const width = img.getBoundingClientRect().width || img.width;
    const current = img.currentSrc;
    const lazySrc = firstAttribute(img, LAZY_SRC_ATTRIBUTES);
    const lazySrcset = firstAttribute(img, LAZY_SRCSET_ATTRIBUTES);
    const hasLazy = Boolean(lazySrc || lazySrcset);
    const loaded = img.complete && img.naturalWidth > 1;

    if (current && loaded && !(hasLazy && current.startsWith('data:'))) {
        return current;
    }
    if (lazySrcset) {
        const picked = pickFromSrcset(lazySrcset, width, dpr);
        if (picked) return picked;
    }
    if (lazySrc) {
        return lazySrc;
    }

    // Not loaded yet (native lazy-loading): pick what the browser would pick
    const picture = img.parentElement?.localName === 'picture' ? img.parentElement : null;
    if (picture) {
        for (const source of Array.from(picture.children)) {
            if (source.localName !== 'source') continue;
            const media = source.getAttribute('media');
            if (media && !view.matchMedia(media).matches) continue;
            const srcset = source.getAttribute('srcset') || firstAttribute(source, LAZY_SRCSET_ATTRIBUTES);
            const picked = srcset ? pickFromSrcset(srcset, width, dpr) : null;
            if (picked) return picked;
        }
    }
    const srcset = img.getAttribute('srcset');
    if (srcset) {
        const picked = pickFromSrcset(srcset, width, dpr);
        if (picked) return picked;
    }
    return current || img.getAttribute('src');
}

/**
 * Converts an already loaded image to a data URI (used for blob: images that the
 * background cannot download). Returns null if the canvas is tainted.
 */
function imageToDataUri(img: HTMLImageElement): string | null {
    try {
        const canvas = img.ownerDocument.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        canvas.getContext('2d')?.drawImage(img, 0, 0);
        return canvas.toDataURL('image/png');
    } catch {
        return null;
    }
}

/**
 * Captures the frame currently displayed by a video, used as poster when it has none.
 */
function videoFrameToDataUri(video: HTMLVideoElement): string | null {
    if (video.readyState < 2 || !video.videoWidth) {
        return null;
    }
    try {
        const canvas = video.ownerDocument.createElement('canvas');
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        canvas.getContext('2d')?.drawImage(video, 0, 0);
        return canvas.toDataURL('image/jpeg', 0.85);
    } catch {
        return null;
    }
}

/**
 * Returns the value to put in a URL attribute: a token for http(s) resources,
 * the original value for data: URIs, or null to drop the attribute.
 */
function embedUrl(raw: string | null, ctx: Context): string | null {
    if (!raw) return null;
    if (raw.startsWith('data:')) return raw;
    const url = resolveFetchableUrl(raw, ctx.base);
    return url ? ctx.registry.binary(url) : null;
}

function absoluteUrl(raw: string, base: string): string {
    try {
        return new URL(raw, base).href;
    } catch {
        return raw;
    }
}

// ============================================================================
// Elements
// ============================================================================

function collectAttributes(element: Element, ctx: Context): Array<[string, string]> {
    const attributes: Array<[string, string]> = [];
    for (const attr of Array.from(element.attributes)) {
        const lowerName = attr.name.toLowerCase();
        if (lowerName.startsWith('on') || DROPPED_ATTRIBUTES.has(lowerName)) {
            continue;
        }
        let value = attr.value;
        if (lowerName === 'style') {
            value = processInlineStyle(value, ctx.base, ctx.registry);
        } else if (/^\s*javascript:/i.test(value) && /href$|src$/.test(lowerName)) {
            continue;
        }
        attributes.push([attr.name, value]);
    }
    return attributes;
}

/**
 * Adapts attributes of a given element; returns false when the element must be skipped.
 */
function adaptAttributes(element: Element, tag: string, attributes: Array<[string, string]>, ctx: Context): boolean {
    switch (tag) {
        case 'a':
        case 'area': {
            const href = element.getAttribute('href');
            if (href && !href.startsWith('#') && !/^\s*javascript:/i.test(href)) {
                setAttribute(attributes, 'href', absoluteUrl(href, ctx.base));
                setAttribute(attributes, 'target', '_blank');
                setAttribute(attributes, 'rel', 'noopener noreferrer');
            }
            break;
        }

        case 'img': {
            const img = element as HTMLImageElement;
            for (const name of ['src', 'srcset', 'sizes', 'loading', ...LAZY_SRC_ATTRIBUTES, ...LAZY_SRCSET_ATTRIBUTES]) {
                removeAttribute(attributes, name);
            }
            const source = pickImageSource(img, ctx);
            let value: string | null = null;
            if (source?.startsWith('blob:')) {
                value = img.complete && img.naturalWidth > 0 ? imageToDataUri(img) : null;
            } else {
                value = embedUrl(source, ctx);
            }
            if (value) {
                attributes.unshift(['src', value]);
            }
            break;
        }

        case 'input': {
            const input = element as HTMLInputElement;
            removeAttribute(attributes, 'value');
            removeAttribute(attributes, 'checked');
            if (input.type === 'image') {
                const src = embedUrl(input.getAttribute('src'), ctx);
                if (src) setAttribute(attributes, 'src', src);
                else removeAttribute(attributes, 'src');
            } else if (input.type === 'checkbox' || input.type === 'radio') {
                if (input.checked) attributes.push(['checked', '']);
            } else if (input.type !== 'password' && input.type !== 'file' && input.value) {
                attributes.push(['value', input.value]);
            }
            break;
        }

        case 'option': {
            removeAttribute(attributes, 'selected');
            if ((element as HTMLOptionElement).selected) attributes.push(['selected', '']);
            break;
        }

        case 'video':
        case 'audio': {
            const media = element as HTMLMediaElement;
            removeAttribute(attributes, 'src');
            removeAttribute(attributes, 'autoplay');
            // Scripts often start media themselves: replay what was playing (muted only) and load the first frame
            setAttribute(attributes, 'preload', 'auto');
            if (!media.paused && media.muted) {
                attributes.push(['autoplay', '']);
            }
            let source: string | null = media.currentSrc || media.getAttribute('src');
            if (!source) {
                const firstSource = element.querySelector(':scope > source[src]');
                source = firstSource?.getAttribute('src') ?? null;
            }
            const src = source && !source.startsWith('blob:') ? embedUrl(source, ctx) : null;
            if (src) attributes.push(['src', src]);
            if (tag === 'video') {
                const poster = embedUrl(element.getAttribute('poster'), ctx) ?? videoFrameToDataUri(element as HTMLVideoElement);
                if (poster) setAttribute(attributes, 'poster', poster);
                else removeAttribute(attributes, 'poster');
            }
            break;
        }

        case 'track': {
            const src = embedUrl(element.getAttribute('src'), ctx);
            if (src) setAttribute(attributes, 'src', src);
            else removeAttribute(attributes, 'src');
            break;
        }

        case 'body':
        case 'table':
        case 'td':
        case 'th': {
            const background = element.getAttribute('background');
            if (background) {
                const value = embedUrl(background, ctx);
                if (value) setAttribute(attributes, 'background', value);
                else removeAttribute(attributes, 'background');
            }
            break;
        }

        case 'meta': {
            const name = element.getAttribute('name')?.toLowerCase();
            return Boolean(name && KEPT_META_NAMES.has(name));
        }
    }
    return true;
}

function adaptSvgAttributes(element: Element, tag: string, attributes: Array<[string, string]>, ctx: Context): void {
    const hrefName = element.hasAttribute('href') ? 'href' : element.hasAttribute('xlink:href') ? 'xlink:href' : null;
    if (!hrefName) return;
    const href = element.getAttribute(hrefName) ?? '';

    if (tag === 'image' || tag === 'feImage') {
        const value = embedUrl(href, ctx);
        if (value) setAttribute(attributes, hrefName, value);
        else removeAttribute(attributes, hrefName);
    } else if (tag === 'use' && href && !href.startsWith('#')) {
        // External sprite: inline the sprite file and point to the local symbol
        const url = resolveFetchableUrl(href, ctx.base);
        const hashIndex = href.indexOf('#');
        if (url && hashIndex >= 0) {
            spritesFor(ctx).add(url.split('#')[0]);
            setAttribute(attributes, hrefName, href.slice(hashIndex));
        }
    } else if (tag === 'a' && href && !href.startsWith('#')) {
        setAttribute(attributes, hrefName, absoluteUrl(href, ctx.base));
    }
}

const spriteSets = new WeakMap<Context, Set<string>>();
function spritesFor(ctx: Context): Set<string> {
    let set = spriteSets.get(ctx);
    if (!set) {
        set = new Set();
        spriteSets.set(ctx, set);
    }
    return set;
}

function serializeStyleElement(element: HTMLStyleElement | HTMLLinkElement | SVGStyleElement, ctx: Context, out: string[]): void {
    const sheet = element.sheet as CSSStyleSheet | null;
    if (!sheet || sheet.disabled) {
        return;
    }
    let css: string;
    if (element.localName === 'link') {
        // External sheets are downloaded by the background to get their authored text
        const url = sheet.href ? resolveFetchableUrl(sheet.href, ctx.base) : null;
        css = url ? ctx.registry.css(url) : serializeSheetOrDelegate(sheet, ctx.registry, ctx.base);
    } else {
        css = serializeStyleElementSheet(element.textContent ?? '', sheet, ctx.registry, ctx.base);
    }
    const media = element.getAttribute('media');
    out.push(`<style${media && media.trim() !== 'all' ? ` media="${escapeAttribute(media)}"` : ''}>`, css, '</style>');
}

function isStylesheetLink(element: Element): boolean {
    const rel = (element.getAttribute('rel') || '').toLowerCase().split(/\s+/);
    return rel.includes('stylesheet');
}

function serializeCanvas(canvas: HTMLCanvasElement, ctx: Context, out: string[]): void {
    const attributes = collectAttributes(canvas, ctx).filter(([name]) => name !== 'width' && name !== 'height');
    const view = ctx.doc.defaultView ?? window;
    const rect = canvas.getBoundingClientRect();
    const display = view.getComputedStyle(canvas).display;
    const sizeStyle = `display:${display === 'inline' ? 'inline-block' : display};width:${rect.width}px;height:${rect.height}px;`;
    setAttribute(attributes, 'style', sizeStyle + (canvas.getAttribute('style') ?? ''));

    let dataUri: string | null = null;
    try {
        dataUri = canvas.width > 0 && canvas.height > 0 ? canvas.toDataURL('image/png') : null;
    } catch {
        dataUri = null; // tainted canvas
    }
    if (dataUri) {
        out.push(`<img src="${dataUri}"${serializeAttributes(attributes)}>`);
    } else {
        out.push(`<div${serializeAttributes(attributes)}></div>`);
    }
}

function serializeIframe(iframe: HTMLIFrameElement, ctx: Context, out: string[]): void {
    const rect = iframe.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
        return;
    }

    let childDoc: Document | null = null;
    try {
        childDoc = iframe.contentDocument;
    } catch {
        childDoc = null;
    }

    const attributes = collectAttributes(iframe, ctx).filter(([name]) => !['src', 'srcdoc', 'sandbox', 'allow', 'loading'].includes(name.toLowerCase()));

    if (childDoc?.documentElement && ctx.depth < MAX_IFRAME_DEPTH) {
        const html = serializeDocument(childDoc, ctx.registry, ctx.depth + 1);
        attributes.push(['srcdoc', ctx.registry.toAttributeTokens(html)]);
        out.push(`<iframe${serializeAttributes(attributes)}></iframe>`);
        return;
    }

    // Cross-origin content cannot be captured: keep a placeholder of the same size
    const view = ctx.doc.defaultView ?? window;
    const display = view.getComputedStyle(iframe).display;
    const style = `display:${display === 'inline' ? 'inline-block' : display};width:${rect.width}px;height:${rect.height}px;` +
        'box-sizing:border-box;border:1px dashed #bbb;background:#f4f4f4;overflow:hidden;' + (iframe.getAttribute('style') ?? '');
    setAttribute(attributes, 'style', style);
    const src = iframe.getAttribute('src');
    const link = src ? resolveFetchableUrl(src, ctx.base) : null;
    out.push(`<div${serializeAttributes(attributes.filter(([name]) => !['width', 'height', 'frameborder', 'scrolling', 'allowfullscreen'].includes(name.toLowerCase())))}>`);
    if (link) {
        out.push(`<a href="${escapeAttribute(link)}" target="_blank" rel="noopener noreferrer" style="display:block;padding:8px;font:12px sans-serif;color:#666;word-break:break-all">${escapeText(link)}</a>`);
    }
    out.push('</div>');
}

function serializeChildren(parent: Node, ctx: Context, out: string[]): void {
    for (let child = parent.firstChild; child; child = child.nextSibling) {
        serializeNode(child, ctx, out);
    }
}

function serializeNode(node: Node, ctx: Context, out: string[]): void {
    switch (node.nodeType) {
        case Node.TEXT_NODE:
            out.push(escapeText((node as Text).data));
            return;
        case Node.CDATA_SECTION_NODE:
            out.push(escapeText((node as CDATASection).data));
            return;
        case Node.ELEMENT_NODE:
            serializeElement(node as Element, ctx, out);
            return;
        default:
            // Comments, processing instructions...
            return;
    }
}

function serializeElement(element: Element, ctx: Context, out: string[]): void {
    const tag = element.localName;
    const namespace = element.namespaceURI;
    const isHtml = namespace === HTML_NS;

    if (tag === 'script' || (isHtml && SKIPPED_ELEMENTS.has(tag))) {
        return;
    }
    if (tag === 'style') {
        serializeStyleElement(element as HTMLStyleElement, ctx, out);
        return;
    }

    if (isHtml) {
        if (tag === 'link') {
            if (isStylesheetLink(element)) {
                serializeStyleElement(element as HTMLLinkElement, ctx, out);
            }
            return;
        }
        if (tag === 'iframe') {
            serializeIframe(element as HTMLIFrameElement, ctx, out);
            return;
        }
        if (tag === 'canvas') {
            serializeCanvas(element as HTMLCanvasElement, ctx, out);
            return;
        }
        if (tag === 'source') {
            // <picture>/<video>/<audio> sources are resolved on their parent
            const parentTag = element.parentElement?.localName;
            if (parentTag === 'picture' || parentTag === 'video' || parentTag === 'audio') {
                return;
            }
        }
    }

    const attributes = collectAttributes(element, ctx);
    if (isHtml) {
        if (!adaptAttributes(element, tag, attributes, ctx)) {
            return;
        }
    } else if (namespace === SVG_NS) {
        adaptSvgAttributes(element, tag, attributes, ctx);
    }

    out.push(`<${tag}${serializeAttributes(attributes)}>`);

    if (isHtml && tag === 'head') {
        out.push('<meta charset="utf-8">');
    }

    const shadowRoot = getShadowRoot(element);
    if (shadowRoot) {
        out.push('<template shadowrootmode="open">');
        serializeChildren(shadowRoot, ctx, out);
        out.push(serializeAdoptedSheets(shadowRoot, ctx.registry, ctx.base));
        out.push('</template>');
    }

    if (isHtml && VOID_ELEMENTS.has(tag)) {
        return;
    }

    if (isHtml && tag === 'template') {
        serializeChildren((element as HTMLTemplateElement).content, ctx, out);
    } else if (isHtml && tag === 'textarea') {
        out.push(escapeText((element as HTMLTextAreaElement).value));
    } else {
        serializeChildren(element, ctx, out);
    }

    if (isHtml && tag === 'body') {
        // Adopted sheets apply after every other sheet of the document
        out.push(serializeAdoptedSheets(ctx.doc, ctx.registry, ctx.base));
        const sprites = spriteSets.get(ctx);
        if (sprites && sprites.size > 0) {
            out.push('<svg xmlns="http://www.w3.org/2000/svg" style="display:none" aria-hidden="true">');
            sprites.forEach((url) => out.push(ctx.registry.sprite(url)));
            out.push('</svg>');
        }
    }

    out.push(`</${tag}>`);
}

function serializeDoctype(doc: Document): string {
    const doctype = doc.doctype;
    if (!doctype) {
        return '';
    }
    let out = `<!DOCTYPE ${doctype.name}`;
    if (doctype.publicId) {
        out += ` PUBLIC "${doctype.publicId}"`;
    }
    if (doctype.systemId) {
        out += `${doctype.publicId ? '' : ' SYSTEM'} "${doctype.systemId}"`;
    }
    return out + '>\n';
}

/**
 * Serializes a document (the top page or a same-origin iframe).
 */
export function serializeDocument(doc: Document, registry: ResourceRegistry, depth = 0): string {
    const ctx: Context = { registry, doc, base: doc.baseURI, depth };
    const out: string[] = [serializeDoctype(doc)];
    serializeElement(doc.documentElement, ctx, out);
    return out.join('');
}
