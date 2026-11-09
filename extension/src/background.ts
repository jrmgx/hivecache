/**
 * Background script (Chrome service worker / Firefox event page).
 *
 * Runs the whole "save bookmark" flow so it survives the popup being closed, and
 * reports progress to the popup when it is still open, and on the action badge.
 */

import { getBrowserAPI } from './lib/browser';
import { registerCapturePortListener } from './lib/capture';
import { saveBookmark } from './lib/save';
import { POPUP_PORT_NAME } from './types';
import type { BackgroundToPopupMessage, PopupToBackgroundMessage, SaveResult } from './types';

const api = getBrowserAPI();
const KEEP_ALIVE_INTERVAL_MS = 20_000;

let runningJobs = 0;
let keepAliveTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Chrome stops an idle service worker after 30 s; any extension API call resets the
 * timer, so ping one while a save is running (long downloads/uploads emit no event).
 */
function startKeepAlive(): void {
    runningJobs++;
    if (!keepAliveTimer) {
        keepAliveTimer = setInterval(() => {
            void api.runtime.getPlatformInfo();
        }, KEEP_ALIVE_INTERVAL_MS);
    }
}

function stopKeepAlive(): void {
    runningJobs = Math.max(0, runningJobs - 1);
    if (runningJobs === 0 && keepAliveTimer) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
    }
}

function setBadge(tabId: number, text: string, color: string, title?: string): void {
    const action = api.action;
    if (!action) return;
    void action.setBadgeText({ tabId, text }).catch(() => undefined);
    void action.setBadgeBackgroundColor({ tabId, color }).catch(() => undefined);
    if (title !== undefined) {
        void action.setTitle({ tabId, title }).catch(() => undefined);
    }
}

function showResultOnBadge(tabId: number, result: SaveResult): void {
    if (result.ok && result.warnings.length === 0) {
        setBadge(tabId, '✓', '#2e7d32', 'Bookmark saved');
        setTimeout(() => setBadge(tabId, '', '#2e7d32', 'Add Bookmark'), 5000);
    } else if (result.ok) {
        setBadge(tabId, '!', '#ef6c00', `Bookmark saved. ${result.warnings.join(' ')}`);
    } else {
        setBadge(tabId, '✗', '#c62828', `Bookmark not saved: ${result.message}`);
    }
}

api.runtime.onConnect.addListener((port) => {
    if (port.name !== POPUP_PORT_NAME) {
        return;
    }

    let popupOpen = true;
    port.onDisconnect.addListener(() => {
        popupOpen = false;
    });
    const send = (message: BackgroundToPopupMessage) => {
        if (!popupOpen) return;
        try {
            port.postMessage(message);
        } catch {
            popupOpen = false;
        }
    };

    // One save per popup connection: Safari delivers port messages twice
    let saving = false;
    port.onMessage.addListener((message: PopupToBackgroundMessage) => {
        if (message.type !== 'save' || saving) {
            return;
        }
        saving = true;
        const { request } = message;
        startKeepAlive();
        setBadge(request.tabId, '…', '#546e7a', 'Saving bookmark…');

        saveBookmark(request, (progress) => send({ type: 'progress', progress }))
            .then((result) => {
                showResultOnBadge(request.tabId, result);
                send({ type: 'result', result });
            })
            .finally(stopKeepAlive);
    });
});

registerCapturePortListener();
