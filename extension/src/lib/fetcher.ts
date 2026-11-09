/**
 * Resource downloader used by the background while building an archive.
 *
 * Runs in the background (Chrome service worker / Firefox event page): thanks to the
 * extension host permissions, requests are not subject to the page CORS policy.
 * Every URL is downloaded at most once, with limited concurrency, a timeout per request
 * and a global time budget so a single slow resource can never block the capture.
 */

import type { PageFetchMode } from '../types';

export interface FetcherOptions {
    concurrency: number;
    requestTimeoutMs: number;
    budgetMs: number;
}

export interface FetcherStats {
    requests: number;
    failures: number;
    bytes: number;
    failedUrls: string[];
    /** Resources the background could not get but the page could */
    fromPage: number;
}

/** Downloads a resource from the page context (sends the page Referer and cookies) */
export type PageFetcher = (url: string, mode: PageFetchMode) => Promise<string | null>;

interface Downloaded {
    blob: Blob;
    type: string;
    finalUrl: string;
}

const DEFAULT_OPTIONS: FetcherOptions = {
    concurrency: 8,
    requestTimeoutMs: 15_000,
    budgetMs: 90_000,
};

const MIME_BY_EXTENSION: Record<string, string> = {
    woff2: 'font/woff2',
    woff: 'font/woff',
    ttf: 'font/ttf',
    otf: 'font/otf',
    eot: 'application/vnd.ms-fontobject',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    avif: 'image/avif',
    ico: 'image/x-icon',
    bmp: 'image/bmp',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    ogg: 'audio/ogg',
    vtt: 'text/vtt',
    css: 'text/css',
};

function guessMimeType(url: string, contentType: string | null): string {
    const type = contentType?.split(';')[0].trim().toLowerCase() ?? '';
    const extension = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(new URL(url).pathname)?.[1]?.toLowerCase();
    const guessed = extension ? MIME_BY_EXTENSION[extension] : undefined;
    // Servers often send fonts and SVG with a generic type, which browsers then refuse
    if (!type || type === 'application/octet-stream' || type === 'text/plain' || type === 'binary/octet-stream') {
        return guessed ?? (type || 'application/octet-stream');
    }
    return type;
}

async function blobToDataUri(blob: Blob, type: string): Promise<string> {
    const typed = blob.type === type ? blob : new Blob([blob], { type });
    if (typeof FileReader !== 'undefined') {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as string);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(typed);
        });
    }
    const bytes = new Uint8Array(await typed.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return `data:${type};base64,${btoa(binary)}`;
}

export class ResourceFetcher {
    readonly stats: FetcherStats = { requests: 0, failures: 0, bytes: 0, failedUrls: [], fromPage: 0 };
    private readonly options: FetcherOptions;
    private readonly deadline: number;
    private readonly downloads = new Map<string, Promise<Downloaded | null>>();
    private readonly dataUris = new Map<string, Promise<string | null>>();
    private active = 0;
    private readonly queue: Array<() => void> = [];
    private readonly errors = new Map<string, string>();

    constructor(private readonly pageFetcher: PageFetcher | null = null, options: Partial<FetcherOptions> = {}) {
        this.options = { ...DEFAULT_OPTIONS, ...options };
        this.deadline = Date.now() + this.options.budgetMs;
    }

    private async acquire(): Promise<void> {
        if (this.active < this.options.concurrency) {
            this.active++;
            return;
        }
        await new Promise<void>((resolve) => this.queue.push(resolve));
        this.active++;
    }

    private release(): void {
        this.active--;
        this.queue.shift()?.();
    }

    private download(url: string): Promise<Downloaded | null> {
        let pending = this.downloads.get(url);
        if (!pending) {
            pending = this.doDownload(url);
            this.downloads.set(url, pending);
        }
        return pending;
    }

    private async doDownload(url: string): Promise<Downloaded | null> {
        await this.acquire();
        try {
            const remaining = this.deadline - Date.now();
            if (remaining <= 0) {
                throw new Error('capture time budget exceeded');
            }
            this.stats.requests++;
            const response = await fetch(url, {
                credentials: 'include',
                cache: 'force-cache',
                redirect: 'follow',
                signal: AbortSignal.timeout(Math.min(this.options.requestTimeoutMs, remaining)),
            });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const blob = await response.blob();
            this.stats.bytes += blob.size;
            const finalUrl = response.url || url;
            return { blob, finalUrl, type: guessMimeType(finalUrl, response.headers.get('content-type')) };
        } catch (error) {
            this.errors.set(url, error instanceof Error ? error.message : String(error));
            return null;
        } finally {
            this.release();
        }
    }

    /**
     * Retries through the page when the background request failed: some servers refuse
     * requests without the page Referer (hotlink protection) or the page cookies.
     */
    private async fromPage(url: string, mode: PageFetchMode): Promise<string | null> {
        const value = this.pageFetcher && Date.now() < this.deadline ? await this.pageFetcher(url, mode) : null;
        if (value !== null) {
            this.stats.fromPage++;
            return value;
        }
        this.stats.failures++;
        if (this.stats.failedUrls.length < 20) {
            this.stats.failedUrls.push(`${url} (${this.errors.get(url) ?? 'unknown error'})`);
        }
        return null;
    }

    /** Downloads a resource as a data URI, or null on failure. */
    dataUri(url: string): Promise<string | null> {
        let pending = this.dataUris.get(url);
        if (!pending) {
            pending = this.download(url).then((downloaded) =>
                downloaded ? blobToDataUri(downloaded.blob, downloaded.type).catch(() => null) : this.fromPage(url, 'dataUri')
            );
            this.dataUris.set(url, pending);
        }
        return pending;
    }

    /** Downloads a text resource; `url` is the final URL after redirects (base for relative URLs). */
    async text(url: string): Promise<{ text: string; url: string } | null> {
        const downloaded = await this.download(url);
        if (!downloaded) {
            const text = await this.fromPage(url, 'text');
            return text === null ? null : { text, url };
        }
        return { text: await downloaded.blob.text(), url: downloaded.finalUrl };
    }
}
