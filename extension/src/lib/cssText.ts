/**
 * Pure CSS text helpers shared by the capture script (page) and the background.
 * No DOM access here: everything must also run in a Chrome service worker.
 */

export interface CssConditions {
    media?: string | null;
    /** null/undefined: no layer, '' : anonymous layer, otherwise layer name */
    layer?: string | null;
    supports?: string | null;
}

export type UrlMapper = (raw: string) => string | null;

const IDENT_CHAR = /[a-zA-Z0-9_-]/;
const IMAGE_SET_RE = /(?:-webkit-)?image-set\(/iy;

function findStringEnd(css: string, start: number): number {
    const quote = css[start];
    let i = start + 1;
    while (i < css.length) {
        const ch = css[i];
        if (ch === '\\') {
            i += 2;
            continue;
        }
        if (ch === quote || ch === '\n') {
            return i;
        }
        i++;
    }
    return css.length - 1;
}

function quoteUrl(url: string): string {
    return '"' + url.replace(/["\n\r]/g, (c) => (c === '"' ? '%22' : '')) + '"';
}

function isPrecededByIdent(css: string, i: number): boolean {
    return i > 0 && IDENT_CHAR.test(css[i - 1]);
}

/**
 * Rewrites every url(...) and every string inside image-set(...) in a single pass.
 * `map` receives the raw URL as written and returns the replacement, or null to keep it.
 */
export function rewriteCssUrls(css: string, map: UrlMapper): string {
    const out: string[] = [];
    let last = 0;
    let i = 0;
    let depth = 0;
    const imageSetDepths: number[] = [];
    const n = css.length;

    while (i < n) {
        const c = css.charCodeAt(i);

        // Comments
        if (c === 47 /* / */ && css.charCodeAt(i + 1) === 42 /* * */) {
            const end = css.indexOf('*/', i + 2);
            i = end < 0 ? n : end + 2;
            continue;
        }

        // Strings (only rewritten directly inside image-set())
        if (c === 34 /* " */ || c === 39 /* ' */) {
            const end = findStringEnd(css, i);
            if (imageSetDepths.length > 0 && imageSetDepths[imageSetDepths.length - 1] === depth) {
                const mapped = map(css.slice(i + 1, end));
                if (mapped !== null) {
                    out.push(css.slice(last, i), quoteUrl(mapped));
                    last = end + 1;
                }
            }
            i = end + 1;
            continue;
        }

        if (c === 40 /* ( */) {
            depth++;
            i++;
            continue;
        }

        if (c === 41 /* ) */) {
            if (imageSetDepths.length > 0 && imageSetDepths[imageSetDepths.length - 1] === depth) {
                imageSetDepths.pop();
            }
            depth--;
            i++;
            continue;
        }

        // url(
        if ((c === 117 || c === 85) && css.substr(i, 4).toLowerCase() === 'url(' && !isPrecededByIdent(css, i)) {
            let j = i + 4;
            while (j < n && /\s/.test(css[j])) j++;
            let raw: string;
            let close: number;
            if (css[j] === '"' || css[j] === "'") {
                const end = findStringEnd(css, j);
                raw = css.slice(j + 1, end);
                close = css.indexOf(')', end + 1);
            } else {
                close = css.indexOf(')', j);
                raw = css.slice(j, close < 0 ? n : close).trim();
            }
            if (close < 0) {
                break;
            }
            const mapped = map(raw);
            if (mapped !== null) {
                out.push(css.slice(last, i), 'url(', quoteUrl(mapped), ')');
                last = close + 1;
            }
            i = close + 1;
            continue;
        }

        // image-set( / -webkit-image-set(
        if ((c === 105 || c === 73 || c === 45) && !isPrecededByIdent(css, i)) {
            IMAGE_SET_RE.lastIndex = i;
            const m = IMAGE_SET_RE.exec(css);
            if (m) {
                depth++;
                imageSetDepths.push(depth);
                i += m[0].length;
                continue;
            }
        }

        i++;
    }

    if (last === 0) {
        return css;
    }
    out.push(css.slice(last));
    return out.join('');
}

/**
 * Splits a value on top-level commas (ignores commas inside parentheses and strings).
 */
function splitTopLevel(value: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        if (ch === '"' || ch === "'") {
            i = findStringEnd(value, i);
        } else if (ch === '(') {
            depth++;
        } else if (ch === ')') {
            depth--;
        } else if (ch === ',' && depth === 0) {
            parts.push(value.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(value.slice(start));
    return parts;
}

/**
 * Finds the end of a declaration value (next top-level `;` or `}`).
 */
function findDeclarationEnd(css: string, start: number): number {
    let depth = 0;
    for (let i = start; i < css.length; i++) {
        const ch = css[i];
        if (ch === '"' || ch === "'") {
            i = findStringEnd(css, i);
        } else if (ch === '(') {
            depth++;
        } else if (ch === ')') {
            depth--;
        } else if ((ch === ';' || ch === '}') && depth <= 0) {
            return i;
        }
    }
    return css.length;
}

function fontSourceRank(entry: string): number {
    if (/url\(\s*['"]?data:/i.test(entry)) return -1;
    const format = /format\(\s*['"]?([\w-]+)/i.exec(entry)?.[1]?.toLowerCase();
    switch (format) {
        case 'woff2':
            return 0;
        case 'woff':
            return 1;
        case 'truetype':
        case 'opentype':
            return 2;
        case undefined: {
            const ext = /url\(\s*['"]?[^'")?#]*\.(\w+)/i.exec(entry)?.[1]?.toLowerCase();
            if (ext === 'woff2') return 0;
            if (ext === 'woff') return 1;
            if (ext === 'ttf' || ext === 'otf') return 2;
            if (ext === 'eot' || ext === 'svg') return 9;
            return 3;
        }
        default:
            return 9;
    }
}

/**
 * In every @font-face, keeps only local() sources and the single best url() source
 * (woff2 > woff > ttf/otf), so only one file per font is downloaded and embedded.
 */
export function trimFontFaceSources(css: string): string {
    return css.replace(/(@font-face\s*\{)([^}]*)/gi, (_m, head: string, body: string) => {
            const srcRe = /(^|[;{\s])src\s*:/gi;
            let result = '';
            let last = 0;
            let m: RegExpExecArray | null;
            while ((m = srcRe.exec(body)) !== null) {
                const valueStart = m.index + m[0].length;
                const valueEnd = findDeclarationEnd(body, valueStart);
                const entries = splitTopLevel(body.slice(valueStart, valueEnd)).map((e) => e.trim()).filter(Boolean);
                const locals = entries.filter((e) => /^local\(/i.test(e));
                const urls = entries.filter((e) => !/^local\(/i.test(e));
                let best: string | null = null;
                let bestRank = Infinity;
                for (const entry of urls) {
                    const rank = fontSourceRank(entry);
                    if (rank < bestRank) {
                        best = entry;
                        bestRank = rank;
                    }
                }
                const kept = best ? [...locals, best] : locals;
                result += body.slice(last, valueStart) + ' ' + kept.join(', ');
                last = valueEnd;
                srcRe.lastIndex = valueEnd;
            }
            return head + result + body.slice(last);
        });
}

export interface ImportStatement {
    url: string;
    conditions: CssConditions;
}

const IMPORT_RE = /@import\s+(?:url\(\s*(['"]?)([^'")]*)\1\s*\)|(['"])([^'"]*)\3)([^;]*);/gi;

/**
 * Replaces each @import statement with the value returned by `replacer`.
 */
export function replaceImports(css: string, replacer: (statement: ImportStatement) => string): string {
    return css.replace(IMPORT_RE, (_m, _q1, url1: string | undefined, _q2, url2: string | undefined, rest: string) => {
        let remaining = rest || '';
        let layer: string | null = null;
        let supports: string | null = null;

        const layerMatch = /\blayer(?:\(\s*([^)]*?)\s*\))?/i.exec(remaining);
        if (layerMatch) {
            layer = layerMatch[1] ?? '';
            remaining = remaining.replace(layerMatch[0], '');
        }
        const supportsMatch = /\bsupports\(((?:[^()]|\([^()]*\))*)\)/i.exec(remaining);
        if (supportsMatch) {
            supports = supportsMatch[1].trim();
            remaining = remaining.replace(supportsMatch[0], '');
        }

        return replacer({
            url: (url1 ?? url2 ?? '').trim(),
            conditions: { media: remaining.trim() || null, layer, supports },
        });
    });
}

/**
 * Wraps CSS so it keeps the conditions of the @import / <link media> it came from.
 */
export function wrapCss(css: string, conditions?: CssConditions): string {
    if (!conditions) return css;
    let out = css;
    const media = conditions.media?.trim();
    if (media && media.toLowerCase() !== 'all') {
        out = `@media ${media} {\n${out}\n}`;
    }
    if (conditions.supports) {
        out = `@supports (${conditions.supports}) {\n${out}\n}`;
    }
    if (conditions.layer !== null && conditions.layer !== undefined) {
        out = `@layer${conditions.layer ? ' ' + conditions.layer : ''} {\n${out}\n}`;
    }
    return out;
}

/**
 * Final cleanups applied to every CSS block written into the archive:
 * - drops @charset (invalid once inlined),
 * - makes `:defined` always match: the archive has no JS, so custom elements are never
 *   defined and `x:not(:defined) { display: none }` would hide whole components,
 * - escapes `</style` so the text cannot close the surrounding <style> element.
 */
export function finalizeCss(css: string): string {
    return css
        .replace(/@charset\s+["'][^"']*["']\s*;/gi, '')
        .replace(/:defined(?![\w-])/g, ':is(*)')
        .replace(/<\/(style)/gi, '<\\/$1');
}

/**
 * Resolves a raw CSS/HTML URL to an absolute http(s) URL, or returns null when the URL
 * must be kept as-is (data:, fragment-only references, about:, javascript:, ...).
 */
export function resolveFetchableUrl(raw: string, base: string): string | null {
    const value = raw.trim();
    if (!value || value.startsWith('#') || /^(data|about|javascript|blob|mailto|tel):/i.test(value)) {
        return null;
    }
    try {
        const url = new URL(value, base);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            return null;
        }
        return url.href;
    } catch {
        return null;
    }
}
