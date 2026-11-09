/**
 * Script injected on demand into the active tab (scripting.executeScript).
 *
 * It exposes two entry points on the isolated world's global object:
 * - metadata(): returns the page metadata (title, description, image) synchronously,
 * - capture(jobId): serializes the page and streams it to the background over a port.
 *
 * The page itself is never modified.
 */

import { extractPageMetadata } from './lib/metadata';
import { ResourceRegistry } from './lib/registry';
import { serializeDocument } from './lib/serializer';
import { getBrowserRuntime } from './lib/browser';
import { CAPTURE_PORT_PREFIX } from './types';
import type { BackgroundToCaptureMessage, CaptureToBackgroundMessage, PageData, PageFetchMode } from './types';

/** Max characters per port message: Chrome serializes messages as JSON and caps them at 64 MiB */
const HTML_CHUNK_SIZE = 4 * 1024 * 1024;
const ITEMS_CHUNK_SIZE = 1000;
const FETCH_TIMEOUT_MS = 15_000;

interface HiveCacheContentApi {
    metadata(): PageData;
    capture(jobId: string): boolean;
}

declare global {
    var __hivecache: HiveCacheContentApi | undefined;
}

async function fetchFromPage(url: string, mode: PageFetchMode): Promise<string | null> {
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (!response.ok) {
            return null;
        }
        if (mode === 'text') {
            return await response.text();
        }
        const blob = await response.blob();
        return await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as string);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
        });
    } catch {
        return null;
    }
}

function capture(jobId: string): void {
    const port = getBrowserRuntime().connect({ name: CAPTURE_PORT_PREFIX + jobId });
    const send = (message: CaptureToBackgroundMessage) => port.postMessage(message);

    let started = false;
    port.onMessage.addListener((message: BackgroundToCaptureMessage) => {
        if (message.type === 'start' && !started) {
            started = true;
            serialize(send);
        } else if (message.type === 'fetch') {
            fetchFromPage(message.url, message.mode).then((value) => {
                send({ type: 'fetched', requestId: message.requestId, value });
            });
        }
    });
}

function serialize(send: (message: CaptureToBackgroundMessage) => void): void {
    try {
        const start = performance.now();
        const registry = new ResourceRegistry();
        const html = serializeDocument(document, registry);
        const serializeMs = Math.round(performance.now() - start);

        for (let i = 0; i < registry.items.length; i += ITEMS_CHUNK_SIZE) {
            send({ type: 'resources', items: registry.items.slice(i, i + ITEMS_CHUNK_SIZE) });
        }
        for (let i = 0; i < html.length; i += HTML_CHUNK_SIZE) {
            send({ type: 'html', chunk: html.slice(i, i + HTML_CHUNK_SIZE) });
        }
        send({ type: 'done', nonce: registry.nonce, serializeMs });
    } catch (error) {
        send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
}

if (!globalThis.__hivecache) {
    globalThis.__hivecache = {
        metadata: extractPageMetadata,
        capture(jobId: string): boolean {
            capture(jobId);
            return true;
        },
    };
}
