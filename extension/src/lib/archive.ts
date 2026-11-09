/**
 * Builds the final archive in the background: downloads every resource referenced by
 * the captured HTML, substitutes the tokens, and gzips the result.
 */

import {
    finalizeCss,
    replaceImports,
    resolveFetchableUrl,
    rewriteCssUrls,
    trimFontFaceSources,
    wrapCss,
} from './cssText';
import type { CssConditions } from './cssText';
import { ResourceFetcher } from './fetcher';
import type { PageFetcher } from './fetcher';
import { ATTR_TOKEN_PREFIX, tokenRegExp } from './registry';
import type { ResourceItem } from '../types';

const MAX_IMPORT_DEPTH = 5;

export interface ArchiveStats {
    resources: number;
    requests: number;
    failures: number;
    fromPage: number;
    bytes: number;
    failedUrls: string[];
}

function escapeAttribute(value: string): string {
    return value.replace(/[&"]/g, (c) => (c === '&' ? '&amp;' : '&quot;'));
}

function importFallback(url: string, conditions?: CssConditions): string {
    const media = conditions?.media?.trim();
    return `@import url("${url.replace(/"/g, '%22')}")${media ? ' ' + media : ''};`;
}

/**
 * Downloads a stylesheet and returns it ready to be inlined: @import inlined
 * recursively, url() embedded as data URIs, original conditions preserved.
 */
async function processRemoteCss(
    url: string,
    conditions: CssConditions | undefined,
    fetcher: ResourceFetcher,
    visited: Set<string>,
    depth = 0
): Promise<string> {
    if (visited.has(url) || depth > MAX_IMPORT_DEPTH) {
        return '';
    }
    visited.add(url);

    const downloaded = await fetcher.text(url);
    if (!downloaded) {
        return importFallback(url, conditions);
    }
    const base = downloaded.url;

    // 1. Inline @import (in parallel)
    const imports = new Map<string, Promise<string>>();
    replaceImports(downloaded.text, (statement) => {
        const importUrl = resolveFetchableUrl(statement.url, base);
        if (importUrl) {
            const key = importUrl + JSON.stringify(statement.conditions);
            if (!imports.has(key)) {
                imports.set(key, processRemoteCss(importUrl, statement.conditions, fetcher, visited, depth + 1));
            }
        }
        return '';
    });
    const importedCss = new Map<string, string>();
    await Promise.all(Array.from(imports.entries()).map(async ([key, pending]) => importedCss.set(key, await pending)));
    let css = replaceImports(downloaded.text, (statement) => {
        const importUrl = resolveFetchableUrl(statement.url, base);
        return importUrl ? importedCss.get(importUrl + JSON.stringify(statement.conditions)) ?? '' : '';
    });

    // 2. Embed url() resources (collect, download in parallel, then substitute in one pass)
    css = trimFontFaceSources(css);
    const urls = new Set<string>();
    rewriteCssUrls(css, (raw) => {
        const resolved = resolveFetchableUrl(raw, base);
        if (resolved) urls.add(resolved);
        return null;
    });
    const dataUris = new Map<string, string | null>();
    await Promise.all(Array.from(urls).map(async (resource) => dataUris.set(resource, await fetcher.dataUri(resource))));
    css = rewriteCssUrls(css, (raw) => {
        const resolved = resolveFetchableUrl(raw, base);
        // Fall back to the absolute URL: a relative one would be broken in the archive
        return resolved ? dataUris.get(resolved) ?? resolved : null;
    });

    return wrapCss(finalizeCss(css), conditions);
}

/**
 * Downloads an external SVG sprite and returns its inner markup (without scripts).
 */
async function processSprite(url: string, fetcher: ResourceFetcher): Promise<string> {
    const downloaded = await fetcher.text(url);
    if (!downloaded) {
        return '';
    }
    const text = downloaded.text;
    const open = /<svg\b[^>]*>/i.exec(text);
    const close = text.toLowerCase().lastIndexOf('</svg>');
    if (!open || close < 0) {
        return '';
    }
    return text
        .slice(open.index + open[0].length, close)
        .replace(/<script\b[\s\S]*?<\/script>/gi, '')
        .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

async function resolveItem(item: ResourceItem, fetcher: ResourceFetcher, visited: Set<string>): Promise<string> {
    switch (item.kind) {
        case 'binary':
            return (await fetcher.dataUri(item.url)) ?? item.url;
        case 'css':
            return processRemoteCss(item.url, item.conditions, fetcher, visited);
        case 'sprite':
            return processSprite(item.url, fetcher);
    }
}

/**
 * Builds the gzipped archive from the captured HTML and its resources.
 */
export async function buildArchive(
    html: string,
    items: ResourceItem[],
    nonce: string,
    pageFetcher: PageFetcher,
    onProgress: (done: number, total: number) => void
): Promise<{ archive: Blob; stats: ArchiveStats; htmlBytes: number }> {
    const fetcher = new ResourceFetcher(pageFetcher);
    const values = new Map<number, string>();
    let done = 0;
    onProgress(0, items.length);

    await Promise.all(items.map(async (item) => {
        // Each @import chain gets its own cycle guard
        values.set(item.id, await resolveItem(item, fetcher, new Set()));
        done++;
        onProgress(done, items.length);
    }));

    // Substitute tokens without building intermediate giant strings
    const parts: string[] = [];
    const re = tokenRegExp(nonce);
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(html)) !== null) {
        parts.push(html.slice(last, match.index));
        const value = values.get(parseInt(match[2], 10)) ?? '';
        parts.push(match[1] === ATTR_TOKEN_PREFIX ? escapeAttribute(value) : value);
        last = match.index + match[0].length;
    }
    parts.push(html.slice(last));

    const page = new Blob(parts, { type: 'text/html' });
    const compressed = await new Response(page.stream().pipeThrough(new CompressionStream('gzip'))).blob();

    return {
        archive: new Blob([compressed], { type: 'application/gzip' }),
        htmlBytes: page.size,
        stats: {
            resources: items.length,
            requests: fetcher.stats.requests,
            failures: fetcher.stats.failures,
            fromPage: fetcher.stats.fromPage,
            bytes: fetcher.stats.bytes,
            failedUrls: fetcher.stats.failedUrls,
        },
    };
}
