// Type declaration for TomSelect (loaded by popup.html before this script)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const TomSelect: any;

import { ApiError, formatTagName } from '@shared';
import { fetchUserTags } from './api';
import { showStatus as showStatusLib, showApiHostRequiredError, showLoginRequiredError, startClockAnimation } from './lib/ui';
import { getBrowserAPI } from './lib/browser';
import { POPUP_PORT_NAME } from './types';
import type { BackgroundToPopupMessage, PageData, PopupToBackgroundMessage, SaveProgress, Tag } from './types';

const api = getBrowserAPI();
// Safari answers false for '<all_urls>' even when it is granted
const ALL_SITES = { origins: ['*://*/*'] };

document.addEventListener('DOMContentLoaded', () => {
    let userTags: Tag[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let tagsSelect: any = null;
    let currentUrl = '';
    let activeTabId: number | null = null;

    const bookmarkForm = document.getElementById('bookmarkForm') as HTMLFormElement | null;
    const optionsLink = document.getElementById('optionsLink');
    const titleInput = document.getElementById('title') as HTMLInputElement | null;
    const tagsSelectElement = document.getElementById('tags') as HTMLSelectElement | null;
    const imageUrlInput = document.getElementById('imageUrl') as HTMLInputElement | null;
    const isPublicCheckbox = document.getElementById('isPublic') as HTMLInputElement | null;
    const skipArchiveCheckbox = document.getElementById('skipArchive') as HTMLInputElement | null;
    const imageUrlLabel = document.getElementById('imageUrlLabel') as HTMLLabelElement | null;
    const imagePreviewContainer = document.getElementById('imagePreviewContainer') as HTMLElement | null;
    const imagePreview = document.getElementById('imagePreview') as HTMLImageElement | null;
    const manualImageButton = document.getElementById('manualImageButton') as HTMLButtonElement | null;
    const submitButton = document.getElementById('submitButton') as HTMLButtonElement | null;
    const statusMessage = document.getElementById('statusMessage') as HTMLElement | null;
    const permissionBanner = document.getElementById('permissionBanner') as HTMLElement | null;
    const permissionButton = document.getElementById('permissionButton') as HTMLButtonElement | null;

    function showStatus(message: string, type: 'success' | 'error', keepOpen = false): void {
        if (statusMessage) showStatusLib(statusMessage, message, type, keepOpen);
    }

    function showHostError(): void {
        if (statusMessage) showApiHostRequiredError(statusMessage, api.runtime);
    }

    function showLoginError(): void {
        if (statusMessage) showLoginRequiredError(statusMessage, api.runtime);
    }

    function makeAbsoluteUrl(url: string, baseUrl: string): string {
        if (!url) return url;
        try {
            return new URL(url, baseUrl).href;
        } catch {
            return url;
        }
    }

    function showManualImageInput(): void {
        if (imagePreviewContainer) imagePreviewContainer.style.display = 'none';
        if (imageUrlInput) {
            imageUrlInput.style.display = 'block';
            imageUrlInput.type = 'text';
        }
        if (imageUrlLabel) imageUrlLabel.style.display = 'block';
    }

    function updateImagePreview(imageUrl: string, pageUrl: string): void {
        if (!imagePreviewContainer || !imagePreview || !imageUrlInput || !imageUrlLabel) return;

        const absoluteImageUrl = makeAbsoluteUrl(imageUrl, pageUrl);
        if (!absoluteImageUrl) {
            showManualImageInput();
            return;
        }

        // The image is validated by displaying it: if it fails, let the user pick another one
        imagePreview.onerror = () => {
            imageUrlInput.value = '';
            showManualImageInput();
        };
        imagePreview.src = absoluteImageUrl;
        imagePreviewContainer.style.display = 'block';
        imageUrlInput.style.display = 'none';
        imageUrlInput.value = absoluteImageUrl;
        imageUrlLabel.style.display = 'none';
    }

    function disableArchive(reason: string): void {
        if (!skipArchiveCheckbox) return;
        skipArchiveCheckbox.checked = true;
        skipArchiveCheckbox.disabled = true;
        skipArchiveCheckbox.title = reason;
    }

    async function getActiveTab(): Promise<chrome.tabs.Tab | undefined> {
        const [tab] = await api.tabs.query({ active: true, currentWindow: true });
        return tab;
    }

    async function autoFillForm(): Promise<void> {
        const tab = await getActiveTab();
        if (!tab?.id) return;
        activeTabId = tab.id;

        let pageData: PageData | null = null;
        try {
            await api.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
            const [injection] = await api.scripting.executeScript({
                target: { tabId: tab.id },
                func: () => globalThis.__hivecache?.metadata() ?? null,
            });
            pageData = (injection?.result as PageData | null) ?? null;
        } catch (error) {
            // Browser-internal pages (about:, chrome://, extension stores...) cannot be scripted
            console.warn('Cannot access page content:', error);
            disableArchive('This page cannot be archived');
        }

        const title = pageData?.title || tab.title || '';
        currentUrl = pageData?.url || tab.url || '';
        if (titleInput) titleInput.value = title;

        if (pageData?.image) {
            updateImagePreview(pageData.image, currentUrl);
        } else {
            showManualImageInput();
        }
    }

    /**
     * Firefox (MV3) lets users withhold host permissions, which the archive needs to
     * download page resources. Ask for them explicitly when they are missing.
     */
    async function checkHostPermission(): Promise<void> {
        if (!api.permissions || !permissionBanner || !permissionButton) return;
        try {
            if (await api.permissions.contains(ALL_SITES)) return;
        } catch {
            return;
        }
        permissionBanner.style.display = 'block';
        permissionButton.addEventListener('click', async () => {
            const granted = await api.permissions.request(ALL_SITES).catch(() => false);
            if (granted) permissionBanner.style.display = 'none';
        });
    }

    function tagOptions() {
        return userTags.map((tag) => ({ value: tag.name, text: formatTagName(tag), icon: tag.icon }));
    }

    function initializeTomSelect(): void {
        if (!tagsSelectElement || typeof TomSelect === 'undefined') {
            return;
        }
        tagsSelect = new TomSelect(tagsSelectElement, {
            plugins: ['remove_button', 'restore_on_backspace', 'clear_button'],
            options: tagOptions(),
            valueField: 'value',
            labelField: 'text',
            searchField: 'text',
            create: true,
            placeholder: 'Select or create tags',
            maxItems: null,
            maxOptions: null,
            closeAfterSelect: true,
            render: {
                option: (data: { text: string }, escape: (str: string) => string) => `<div class="ts-option-text">${escape(data.text)}</div>`,
                item: (data: { text: string }, escape: (str: string) => string) => `<div class="ts-item-text">${escape(data.text)}</div>`,
            },
        });
    }

    async function loadUserTags(): Promise<void> {
        try {
            userTags = await fetchUserTags();
            if (tagsSelect) {
                tagsSelect.clearOptions();
                tagsSelect.addOptions(tagOptions());
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (message.includes('API host not configured')) {
                showHostError();
            } else if (error instanceof ApiError && error.status === 401) {
                showLoginError();
            } else {
                console.error('Error fetching user tags:', error);
            }
        }
    }

    function progressLabel(progress: SaveProgress): string {
        switch (progress.phase) {
            case 'capturing':
                return 'Capturing page...';
            case 'resources':
                return progress.total ? `Downloading resources ${progress.done ?? 0}/${progress.total}...` : 'Downloading resources...';
            case 'compressing':
                return 'Compressing...';
            case 'uploading-archive':
                return 'Uploading archive...';
            case 'uploading-image':
                return 'Uploading image...';
            case 'tags':
                return 'Creating tags...';
            case 'saving':
                return 'Saving bookmark...';
            default:
                return 'Saving...';
        }
    }

    async function submit(event: SubmitEvent): Promise<void> {
        event.preventDefault();
        if (!titleInput || !imageUrlInput || !submitButton || activeTabId === null) {
            showStatus('Form not ready', 'error');
            return;
        }

        const title = titleInput.value.trim();
        const url = currentUrl.trim();
        if (!title || !url) {
            showStatus('Please fill in title and URL', 'error');
            return;
        }
        const imageUrl = imageUrlInput.value.trim();

        const message: PopupToBackgroundMessage = {
            type: 'save',
            request: {
                tabId: activeTabId,
                title,
                url,
                imageUrl: imageUrl ? makeAbsoluteUrl(imageUrl, url) : null,
                isPublic: isPublicCheckbox?.checked ?? false,
                tags: tagsSelect ? tagsSelect.getValue() : [],
                skipArchive: skipArchiveCheckbox?.checked ?? false,
            },
        };

        submitButton.disabled = true;
        let label = 'Saving...';
        submitButton.textContent = label;
        let stopAnimation = startClockAnimation(submitButton, label);

        // The background runs the save: closing the popup no longer aborts it
        const port = api.runtime.connect({ name: POPUP_PORT_NAME });
        port.onMessage.addListener((response: BackgroundToPopupMessage) => {
            if (response.type === 'progress') {
                const next = progressLabel(response.progress);
                if (next !== label) {
                    label = next;
                    stopAnimation();
                    stopAnimation = startClockAnimation(submitButton, label);
                }
                return;
            }

            stopAnimation();
            port.disconnect();
            const result = response.result;
            if (result.ok) {
                submitButton.textContent = 'Bookmark saved!';
                if (bookmarkForm) bookmarkForm.style.display = 'none';
                if (result.warnings.length > 0) {
                    showStatus(`Bookmark saved. ${result.warnings.join(' ')}`, 'error', true);
                } else {
                    showStatus('Bookmark saved successfully!', 'success');
                    setTimeout(() => window.close(), 1000);
                }
                return;
            }

            submitButton.disabled = false;
            submitButton.textContent = 'Save Bookmark';
            if (result.code === 'host') showHostError();
            else if (result.code === 'auth') showLoginError();
            else showStatus(`Error: ${result.message}`, 'error', true);
        });
        port.postMessage(message);
    }

    manualImageButton?.addEventListener('click', showManualImageInput);

    bookmarkForm?.addEventListener('submit', (event) => void submit(event as SubmitEvent));

    optionsLink?.addEventListener('click', (event) => {
        event.preventDefault();
        void api.runtime.openOptionsPage();
    });

    initializeTomSelect();
    void autoFillForm();
    void loadUserTags();
    void checkHostPermission();
});
