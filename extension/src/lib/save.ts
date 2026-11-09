/**
 * Complete "save bookmark" flow, run in the background so that closing the popup
 * does not abort it.
 */

import { ApiError } from '@shared';
import { createBookmark, ensureTagsExist, fetchUserTags, getAPIHost, getJWTToken, uploadFileObject } from '../api';
import { captureTab } from './capture';
import type { SaveProgress, SaveRequest, SaveResult } from '../types';

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isAuthError(error: unknown): boolean {
    return error instanceof ApiError && error.status === 401;
}

async function uploadMainImage(imageUrl: string): Promise<string> {
    const response = await fetch(imageUrl, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) {
        throw new Error(`Failed to fetch image: HTTP ${response.status}`);
    }
    const fileObject = await uploadFileObject(await response.blob());
    return fileObject['@iri'];
}

export async function saveBookmark(request: SaveRequest, report: (progress: SaveProgress) => void): Promise<SaveResult> {
    const warnings: string[] = [];

    try {
        if (!(await getAPIHost())) {
            return { ok: false, code: 'host', message: 'API host not configured' };
        }
        if (!(await getJWTToken())) {
            return { ok: false, code: 'auth', message: 'Not logged in' };
        }

        report({ phase: 'starting' });

        // The capture starts first and runs in parallel: the page must still be displayed
        const archivePromise = request.skipArchive
            ? Promise.resolve(null)
            : captureTab(request.tabId, report).catch((error) => {
                if (isAuthError(error)) throw error;
                console.error('HiveCache: archive failed', error);
                warnings.push(`Page not archived: ${errorMessage(error)}`);
                return null;
            });

        const tagsPromise = request.tags.length > 0
            ? fetchUserTags().then((existing) => ensureTagsExist(request.tags, existing))
            : Promise.resolve([] as string[]);

        const imagePromise = request.imageUrl
            ? uploadMainImage(request.imageUrl).catch((error) => {
                if (isAuthError(error)) throw error;
                console.error('HiveCache: image upload failed', error);
                warnings.push(`Image not saved: ${errorMessage(error)}`);
                return null;
            })
            : Promise.resolve(null);

        const [tags, mainImage, archive] = await Promise.all([tagsPromise, imagePromise, archivePromise]);

        report({ phase: 'saving' });
        await createBookmark({
            title: request.title,
            url: request.url,
            isPublic: request.isPublic,
            tags,
            ...(mainImage ? { mainImage } : {}),
            ...(archive ? { archive } : {}),
        });

        return { ok: true, warnings };
    } catch (error) {
        if (isAuthError(error)) {
            return { ok: false, code: 'auth', message: errorMessage(error) };
        }
        if (errorMessage(error).includes('API host not configured')) {
            return { ok: false, code: 'host', message: errorMessage(error) };
        }
        console.error('HiveCache: save failed', error);
        return { ok: false, code: 'error', message: errorMessage(error) };
    }
}
