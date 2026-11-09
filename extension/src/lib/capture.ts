/**
 * Background side of the page capture: injects the capture script into the tab,
 * receives the serialized page over a port, builds and uploads the archive.
 */

import { getBrowserAPI } from './browser';
import { buildArchive } from './archive';
import { uploadFileObject } from '../api';
import { CAPTURE_PORT_PREFIX } from '../types';
import type { BackgroundToCaptureMessage, CaptureToBackgroundMessage, PageFetchMode, ResourceItem, SaveProgress } from '../types';

const CONNECT_TIMEOUT_MS = 10_000;
const SERIALIZE_TIMEOUT_MS = 60_000;

const pendingConnections = new Map<string, (connection: CaptureConnection) => void>();

/**
 * Must be registered once at background startup.
 */
export function registerCapturePortListener(): void {
    getBrowserAPI().runtime.onConnect.addListener((port) => {
        if (!port.name.startsWith(CAPTURE_PORT_PREFIX)) {
            return;
        }
        const jobId = port.name.slice(CAPTURE_PORT_PREFIX.length);
        const resolve = pendingConnections.get(jobId);
        if (resolve) {
            pendingConnections.delete(jobId);
            resolve(new CaptureConnection(port));
        } else {
            port.disconnect();
        }
    });
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([
        promise,
        new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(message)), ms);
        }),
    ]).finally(() => clearTimeout(timer));
}

interface SerializedPage {
    html: string;
    items: ResourceItem[];
    nonce: string;
    serializeMs: number;
}

/**
 * Connection with the capture script: receives the serialized page, then stays open
 * so the background can ask the page to download resources it could not get itself.
 *
 * The capture script waits for "start" before serializing: Safari drops the messages
 * posted before the background listener is attached.
 */
class CaptureConnection {
    readonly page: Promise<SerializedPage>;
    private readonly pendingFetches = new Map<number, (value: string | null) => void>();
    private nextRequestId = 0;
    private connected = true;

    constructor(private readonly port: chrome.runtime.Port) {
        const chunks: string[] = [];
        const items: ResourceItem[] = [];

        this.page = new Promise((resolve, reject) => {
            port.onMessage.addListener((message: CaptureToBackgroundMessage) => {
                switch (message.type) {
                    case 'resources':
                        items.push(...message.items);
                        break;
                    case 'html':
                        chunks.push(message.chunk);
                        break;
                    case 'done':
                        resolve({ html: chunks.join(''), items, nonce: message.nonce, serializeMs: message.serializeMs });
                        break;
                    case 'error':
                        reject(new Error(message.message));
                        break;
                    case 'fetched':
                        this.pendingFetches.get(message.requestId)?.(message.value);
                        this.pendingFetches.delete(message.requestId);
                        break;
                }
            });
            port.onDisconnect.addListener(() => {
                this.connected = false;
                this.pendingFetches.forEach((resolveFetch) => resolveFetch(null));
                this.pendingFetches.clear();
                reject(new Error('The page was closed or navigated during the capture'));
            });
        });
        this.post({ type: 'start' });
    }

    private post(message: BackgroundToCaptureMessage): void {
        this.port.postMessage(message);
    }

    fetchFromPage(url: string, mode: PageFetchMode): Promise<string | null> {
        if (!this.connected) {
            return Promise.resolve(null);
        }
        const requestId = this.nextRequestId++;
        return new Promise((resolve) => {
            this.pendingFetches.set(requestId, resolve);
            this.post({ type: 'fetch', requestId, url, mode });
        });
    }

    close(): void {
        if (this.connected) {
            this.connected = false;
            this.port.disconnect();
        }
    }
}

/**
 * Captures the tab and uploads the archive. Returns the file object IRI.
 */
export async function captureTab(tabId: number, report: (progress: SaveProgress) => void): Promise<string> {
    const api = getBrowserAPI();
    const start = Date.now();
    const jobId = Math.random().toString(36).slice(2) + Date.now().toString(36);

    report({ phase: 'capturing' });
    let connection: CaptureConnection | null = null;
    const connected = new Promise<CaptureConnection>((resolve) => pendingConnections.set(jobId, resolve));

    try {
        await api.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
        await api.scripting.executeScript({
            target: { tabId },
            func: (id: string) => globalThis.__hivecache?.capture(id) ?? false,
            args: [jobId],
        });
        connection = await withTimeout(connected, CONNECT_TIMEOUT_MS, 'The capture script did not start');
        const page = await withTimeout(connection.page, SERIALIZE_TIMEOUT_MS, 'The page serialization timed out');
        const serializedAt = Date.now();

        const pageConnection = connection;
        const { archive, stats, htmlBytes } = await buildArchive(
            page.html,
            page.items,
            page.nonce,
            (url, mode) => pageConnection.fetchFromPage(url, mode),
            (done, total) => report({ phase: 'resources', done, total })
        );
        connection.close();
        const builtAt = Date.now();

        report({ phase: 'uploading-archive' });
        const fileObject = await uploadFileObject(archive);
        const uploadedAt = Date.now();

        console.info(
            `HiveCache capture: serialize ${page.serializeMs} ms (total ${serializedAt - start} ms), ` +
            `resources ${builtAt - serializedAt} ms (${stats.resources} resources, ${stats.requests} requests, ` +
            `${stats.failures} failures, ${stats.fromPage} via the page, ${(stats.bytes / 1e6).toFixed(1)} MB), ` +
            `html ${(htmlBytes / 1e6).toFixed(1)} MB -> gzip ${(archive.size / 1e6).toFixed(1)} MB, ` +
            `upload ${uploadedAt - builtAt} ms`,
            stats.failedUrls.length ? stats.failedUrls : ''
        );

        return fileObject['@iri'];
    } finally {
        pendingConnections.delete(jobId);
        connection?.close();
    }
}
