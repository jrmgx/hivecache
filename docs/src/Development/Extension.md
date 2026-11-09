# Extension Development Guide

> [!NOTE]
> Extension and client share some code and best practices. Please read both documentations.

The HiveCache browser extension allows users to quickly capture and bookmark web pages directly from their browser.

## Technical Stack

- Language: TypeScript
- Build Tool: esbuild
- Package Manager: Yarn
- Browser APIs: Chrome Extension Manifest V3

## Requirements

You will need:
- Node.js (v16 or higher)
- Yarn

## Project Structure

This project uses TypeScript, all source files are in the `src/` directory:
- Edit `.ts` files in `src/`
- Run `yarn build` to compile to `.js` files
- The compiled `.js` files are what the browser extension uses

## Installation

Install dependencies:

```bash
castor extension:install
```

## Building the Extension

Build the extension:

```bash
castor extension:build
```

## Development Workflow

- Build once: `castor extension:build`
- Watch mode (auto-rebuild on changes): `castor extension:watch`
- Clean compiled files: `castor extension:clean`

## Loading the Extension in Your Browser

### Chrome/Chromium

1. Go to `chrome://extensions/`
2. Enable "Developer mode" (toggle in the top right)
3. Click "Load unpacked"
4. Select the `extension/` directory

### Firefox

1. Go to `about:debugging`
2. Click "This Firefox" in the left sidebar
3. Click "Load Temporary Add-on"
4. Select `manifest.json` from the `extension/` directory

## Shared Code Architecture

This extension shares code with the web client through the `shared/` directory at the workspace root.
The shared package contains:

- Unified API client (`shared/src/api/client.ts`) - Single API client used by both extension and client
- Type definitions (`shared/src/types/`) - Types matching the OpenAPI specification exactly
- Storage adapters (`shared/src/storage/`) - Abstracted storage for browser.storage (extension) and localStorage (client)
- Tag transformations (`shared/src/tag/transform.ts`) - Functions to transform tags between API and internal formats
- Utilities (`shared/src/utils/`) - Shared utility functions

### Storage Adapter Pattern

The extension uses the `browserStorage` adapter which wraps `chrome.storage.local` for token and configuration storage.
The API client is configured with this adapter in `src/api.ts`:

```typescript
const adapter = createBrowserStorageAdapter();
const apiClient = createApiClient({
  baseUrl: apiHost,
  storage: adapter,
  enableCache: false,
});
```

### Build Process

The build process uses esbuild to bundle TypeScript files.
TypeScript path aliases (`@shared/*`) are configured in `tsconfig.json` to import from the shared package.
Esbuild resolves these imports automatically when bundling.

## Extension Components

- Popup (`popup.html`, `src/popup.ts`) - The main UI when clicking the extension icon; sends the form to the background
- Options (`options.html`, `src/options.ts`) - Configuration page for instance URL and authentication
- Background (`background.js`, `src/background.ts`) - Runs the whole save flow (tags, image, archive, bookmark), so closing the popup does not abort it
- Content Script (`content.js`, `src/content.ts`) - Injected on demand with `scripting.executeScript` to extract metadata and capture the page

## Page Archive

The capture never modifies the page:

1. The content script serializes the live DOM into HTML (`src/lib/serializer.ts`): styles from `<style>` / CSSOM / adopted sheets, shadow roots as declarative shadow DOM, displayed image (`currentSrc`), canvas, form values. Scripts and event handlers are dropped.
2. Every external resource (image, font, stylesheet, media) is replaced by a token (`src/lib/registry.ts`).
3. The background downloads the resources (`src/lib/fetcher.ts`): no CORS restriction, deduplicated, limited concurrency, timeouts. When a server refuses the background request (e.g. missing Referer), the page downloads it instead.
4. Tokens are replaced by data URIs, the HTML is gzipped and uploaded (`src/lib/archive.ts`).

The background logs a timing summary of each capture in its console.

## Manifest

The extension uses Manifest V3. Key features:
- `activeTab` and `scripting` permissions to inject the content script on demand
- `storage` permission for saving configuration
- `<all_urls>` host permission to download page resources for the archive (Firefox and Safari users may have to grant it, the popup asks for it)
- `background` declares both `service_worker` (Chrome) and `scripts` (Firefox and Safari, as a non-persistent background page)
- `browser_specific_settings.safari.strict_min_version` is 16.4 (`CompressionStream`, declarative shadow DOM)
- `manifest-prod.json` (PNG icons, production add-on ID) replaces `manifest.json` in the release zip and in the Safari Release build

## Safari

The Xcode project `apple/HiveCache.xcodeproj` wraps the extension in a macOS and an iOS app. It references the built files of `extension/` directly, so run `yarn build` (or `castor extension:safari`) before building in Xcode.

Safari specificities handled by the code:
- Port messages can be delivered twice: the background handles a single save per popup connection
- Port messages posted before the receiver listener is attached are lost: the capture script waits for the background `start` message before serializing
- `permissions.contains({ origins: ['<all_urls>'] })` returns false even when granted: the popup checks `*://*/*`

To test, build the "HiveCache (macOS)" scheme and enable Safari > Settings > Developer > "Allow unsigned extensions", or build the "HiveCache (iOS)" scheme on a simulator and enable the extension in Safari > Manage Extensions.

## Release

See [extension/README.md](../../../extension/README.md#release) to publish a new version on the Firefox and Chrome stores and on the App Store (Safari).
