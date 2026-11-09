/**
 * Stylesheet serialization from the CSSOM (capture side).
 *
 * Reading the CSSOM instead of <style> text is what keeps CSS-in-JS styles
 * (styled-components, emotion, MUI...) which are injected with insertRule() and never
 * appear in the markup. Cross-origin sheets cannot be read here: they are delegated to
 * the background through the registry.
 */

import { finalizeCss, resolveFetchableUrl, rewriteCssUrls, trimFontFaceSources, wrapCss } from './cssText';
import type { CssConditions } from './cssText';
import type { ResourceRegistry } from './registry';

const IMPORT_RULE = 3;
const MAX_IMPORT_DEPTH = 10;

interface ImportRuleLike extends CSSRule {
    href: string;
    media: MediaList;
    styleSheet: CSSStyleSheet | null;
    layerName?: string | null;
    supportsText?: string | null;
}

/**
 * Rewrites the URLs of a CSS block into registry tokens, resolved against `base`.
 */
export function processCssBlock(css: string, base: string, registry: ResourceRegistry): string {
    const trimmed = trimFontFaceSources(css);
    return finalizeCss(rewriteCssUrls(trimmed, (raw) => {
        const url = resolveFetchableUrl(raw, base);
        return url ? registry.binary(url) : null;
    }));
}

/**
 * Rewrites the URLs of an inline `style` attribute.
 */
export function processInlineStyle(style: string, base: string, registry: ResourceRegistry): string {
    if (!/url\(|image-set\(/i.test(style)) {
        return style;
    }
    return rewriteCssUrls(style, (raw) => {
        const url = resolveFetchableUrl(raw, base);
        return url ? registry.binary(url) : null;
    });
}

const STYLE_RULE = 1;
const KEYFRAME_RULE = 8;
const EMPTY_DECLARATION = /:\s*;/;
const SHORTHAND_BY_LONGHAND: Record<string, string[]> = {
    top: ['inset'], right: ['inset'], bottom: ['inset'], left: ['inset'],
    'row-gap': ['gap'], 'column-gap': ['gap'],
    'align-items': ['place-items'], 'justify-items': ['place-items'],
    'align-content': ['place-content'], 'justify-content': ['place-content'],
    'align-self': ['place-self'], 'justify-self': ['place-self'],
    'border-top-left-radius': ['border-radius'], 'border-top-right-radius': ['border-radius'],
    'border-bottom-left-radius': ['border-radius'], 'border-bottom-right-radius': ['border-radius'],
};

function shorthandCandidates(property: string): string[] {
    const parts = property.split('-');
    const prefixes: string[] = [];
    for (let i = parts.length - 1; i > 0; i--) {
        const prefix = parts.slice(0, i).join('-');
        if (prefix && prefix !== '-webkit' && prefix !== '-moz') prefixes.push(prefix);
    }
    return [...(SHORTHAND_BY_LONGHAND[property] ?? []), ...prefixes];
}

/**
 * Chrome serializes a shorthand containing var() as longhands with empty values
 * (`background: var(--x)` becomes `background-image: ;`), which drops the declaration.
 * Rebuilds the declarations, using the shorthand value for those longhands.
 */
function serializeDeclarations(style: CSSStyleDeclaration): string {
    const declarations: string[] = [];
    const shorthands = new Set<string>();
    for (let i = 0; i < style.length; i++) {
        const property = style[i];
        const value = style.getPropertyValue(property);
        const important = style.getPropertyPriority(property) ? ' !important' : '';
        if (value) {
            declarations.push(`${property}: ${value}${important}`);
            continue;
        }
        const shorthand = shorthandCandidates(property).find((candidate) => style.getPropertyValue(candidate));
        if (shorthand && !shorthands.has(shorthand)) {
            shorthands.add(shorthand);
            declarations.push(`${shorthand}: ${style.getPropertyValue(shorthand)}${important}`);
        }
    }
    return declarations.join('; ');
}

function serializeRule(rule: CSSRule): string {
    const text = rule.cssText;
    if (!EMPTY_DECLARATION.test(text)) {
        return text;
    }
    const nested = (rule as CSSGroupingRule).cssRules;
    const nestedText = nested ? Array.from(nested, serializeRule).join('\n') : '';
    if (rule.type === STYLE_RULE || rule.type === KEYFRAME_RULE) {
        const selector = rule.type === STYLE_RULE ? (rule as CSSStyleRule).selectorText : (rule as CSSKeyframeRule).keyText;
        return `${selector} { ${serializeDeclarations((rule as CSSStyleRule).style)}${nestedText ? '\n' + nestedText : ''} }`;
    }
    if (nested) {
        return `${text.slice(0, text.indexOf('{'))}{\n${nestedText}\n}`;
    }
    return text;
}

function readRules(sheet: CSSStyleSheet): CSSRuleList | null {
    try {
        return sheet.cssRules;
    } catch {
        return null;
    }
}

/**
 * Serializes a stylesheet with its imports inlined and its URLs tokenized.
 * Returns null when the sheet cannot be read (cross-origin without CORS).
 */
export function serializeSheet(
    sheet: CSSStyleSheet,
    registry: ResourceRegistry,
    fallbackBase: string,
    depth = 0
): string | null {
    const rules = readRules(sheet);
    if (!rules) {
        return null;
    }

    const base = sheet.href || fallbackBase;
    const imports: string[] = [];
    const body: string[] = [];

    for (let i = 0; i < rules.length; i++) {
        const rule = rules[i];
        if (rule.type !== IMPORT_RULE) {
            body.push(serializeRule(rule));
            continue;
        }

        const importRule = rule as ImportRuleLike;
        const conditions: CssConditions = {
            media: importRule.media?.mediaText || null,
            layer: importRule.layerName ?? null,
            supports: importRule.supportsText ?? null,
        };
        const inner = importRule.styleSheet && depth < MAX_IMPORT_DEPTH
            ? serializeSheet(importRule.styleSheet, registry, base, depth + 1)
            : null;

        if (inner !== null) {
            imports.push(wrapCss(inner, conditions));
        } else {
            const url = resolveFetchableUrl(importRule.href, base);
            if (url) {
                imports.push(registry.css(url, conditions));
            }
        }
    }

    const processedBody = processCssBlock(body.join('\n'), base, registry);
    return imports.length ? imports.join('\n') + '\n' + processedBody : processedBody;
}

/**
 * True when the <style> text still describes its sheet, i.e. no rule was added or
 * removed with insertRule()/deleteRule() (CSS-in-JS libraries in production mode).
 */
function textMatchesSheet(text: string, sheet: CSSStyleSheet): boolean {
    const rules = readRules(sheet);
    if (!rules || Array.from(rules).some((rule) => rule.type === IMPORT_RULE)) {
        return false;
    }
    try {
        const parsed = new CSSStyleSheet();
        parsed.replaceSync(text);
        return parsed.cssRules.length === rules.length;
    } catch {
        return false;
    }
}

/**
 * Serializes a <style> element. Its authored text is preferred over the CSSOM, whose
 * serialization is lossy (e.g. Chrome drops shorthands containing var()).
 */
export function serializeStyleElementSheet(
    text: string,
    sheet: CSSStyleSheet,
    registry: ResourceRegistry,
    base: string
): string {
    if (text.trim() && textMatchesSheet(text, sheet)) {
        return processCssBlock(text, base, registry);
    }
    return serializeSheetOrDelegate(sheet, registry, base);
}

/**
 * Serializes a sheet, delegating it to the background when it cannot be read.
 */
export function serializeSheetOrDelegate(
    sheet: CSSStyleSheet,
    registry: ResourceRegistry,
    fallbackBase: string
): string {
    const css = serializeSheet(sheet, registry, fallbackBase);
    if (css !== null) {
        return css;
    }
    const url = sheet.href ? resolveFetchableUrl(sheet.href, fallbackBase) : null;
    return url ? registry.css(url) : '';
}

/**
 * Serializes adopted stylesheets (constructed sheets used by web components and some
 * CSS-in-JS libraries) of a document or shadow root as <style> elements.
 */
export function serializeAdoptedSheets(
    owner: Document | ShadowRoot,
    registry: ResourceRegistry,
    base: string
): string {
    const sheets = (owner as { adoptedStyleSheets?: CSSStyleSheet[] }).adoptedStyleSheets;
    if (!sheets || sheets.length === 0) {
        return '';
    }
    return sheets
        .filter((sheet) => !sheet.disabled)
        .map((sheet) => {
            const media = sheet.media?.mediaText;
            const css = serializeSheetOrDelegate(sheet, registry, base);
            return `<style${media ? ` media="${media.replace(/"/g, '&quot;')}"` : ''}>${css}</style>`;
        })
        .join('');
}
