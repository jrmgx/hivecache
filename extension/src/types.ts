/**
 * Type definitions and interfaces for the extension
 * Re-exports shared types and adds extension-specific types
 */

import type { CssConditions } from './lib/cssText';

// Re-export shared types
export type {
  ApiTag,
  Tag,
  TagCollection,
  FileObject,
  BookmarkCreate as BookmarkPayload,
  AuthRequest,
  AuthResponse,
} from '@shared';

// ============================================================================
// Page data
// ============================================================================

export interface PageData {
  title: string;
  url: string;
  description: string | null;
  image: string | null; // og:image if available, otherwise favicon as fallback, or null
}

// ============================================================================
// Capture (content script <-> background, over a runtime port)
// ============================================================================

export type ResourceKind = 'binary' | 'css' | 'sprite';

/**
 * A resource referenced in the captured HTML by a token (see ResourceRegistry).
 * The background downloads it and substitutes the token with its content.
 */
export interface ResourceItem {
  id: number;
  kind: ResourceKind;
  url: string;
  /** Only for `css`: conditions of the original <link>/@import */
  conditions?: CssConditions;
}

export type CaptureToBackgroundMessage =
  | { type: 'resources'; items: ResourceItem[] }
  | { type: 'html'; chunk: string }
  | { type: 'done'; nonce: string; serializeMs: number }
  | { type: 'error'; message: string }
  | { type: 'fetched'; requestId: number; value: string | null };

/**
 * Asks the page to download a resource the background could not get
 * (e.g. CDNs refusing requests without the page Referer).
 */
export type PageFetchMode = 'dataUri' | 'text';
export type BackgroundToCaptureMessage =
    | { type: 'start' }
    | { type: 'fetch'; requestId: number; url: string; mode: PageFetchMode };

export const CAPTURE_PORT_PREFIX = 'hivecache-capture:';
export const POPUP_PORT_NAME = 'hivecache-popup';

// ============================================================================
// Save flow (popup <-> background, over a runtime port)
// ============================================================================

export interface SaveRequest {
  tabId: number;
  title: string;
  url: string;
  imageUrl: string | null;
  isPublic: boolean;
  tags: string[];
  skipArchive: boolean;
}

export type SavePhase =
  | 'starting'
  | 'capturing'
  | 'resources'
  | 'compressing'
  | 'uploading-archive'
  | 'uploading-image'
  | 'tags'
  | 'saving';

export interface SaveProgress {
  phase: SavePhase;
  done?: number;
  total?: number;
}

export type SaveErrorCode = 'host' | 'auth' | 'error';

export type SaveResult =
  | { ok: true; warnings: string[] }
  | { ok: false; code: SaveErrorCode; message: string };

export type PopupToBackgroundMessage = { type: 'save'; request: SaveRequest };

export type BackgroundToPopupMessage =
  | { type: 'progress'; progress: SaveProgress }
  | { type: 'result'; result: SaveResult };
