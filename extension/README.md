# HiveCache browser extension

Development guide: [docs/src/Development/Extension.md](../docs/src/Development/Extension.md).

## Release

The same package is published on the Firefox Add-ons store and on the Chrome Web Store.

### 1. Prepare

1. Bump `version` in `manifest.json`, `manifest-dev.json`, `manifest-prod.json` and `package.json`.
   The stores refuse a version that is not greater than the published one.
2. Commit. The Firefox source zip is built from `HEAD`.
3. Build the packages:

   ```bash
   castor extension:release
   ```

   It produces:
   - `extension/hivecache-extension.zip`: the extension, with `manifest-prod.json` as `manifest.json`
   - `extension/hivecache-extension-source.zip`: the source code, required by the Firefox review because the code is bundled with esbuild

4. Optional: unzip `hivecache-extension.zip` and load it unpacked in Chrome and Firefox to check it.

### 2. Firefox Add-ons

<https://addons.mozilla.org/developers/addon/hivecache/versions/submit/>

1. Upload `hivecache-extension.zip`, platform "Firefox" (desktop and Android only if tested).
2. "Do you need to submit source code?": **Yes**, upload `hivecache-extension-source.zip`.
3. "Notes to Reviewer":

   ```text
   The code is bundled (not minified) with esbuild. To rebuild it from the source zip
   (Node.js 20+, Yarn 1):

     cd shared && yarn install --frozen-lockfile
     cd ../extension && yarn install --frozen-lockfile && yarn build
     cp manifest-prod.json manifest.json

   background.js, content.js, popup.js and options.js are then identical to the package.
   lib/tom-select.* are copied unchanged from the tom-select npm package.

   The <all_urls> host permission is used to download the resources (images, fonts,
   stylesheets) of the page the user archives, so the archive is standalone.
   The archive is only sent to the HiveCache instance configured by the user.
   ```

4. Release notes: the changelog of the version (see below).

### 3. Chrome Web Store

<https://chrome.google.com/webstore/devconsole> → HiveCache

1. "Package" → "Upload new package" → `hivecache-extension.zip`.
2. "Privacy practices", update the justifications when permissions change:

   | Field | Text |
   | --- | --- |
   | Single purpose | Save the current page as a bookmark, with a standalone archive of the page, on the user's HiveCache instance. |
   | activeTab | Read the title, description and image of the current tab, and capture it when the user clicks "Save". |
   | scripting | Inject the capture script into the current tab, only when the user opens the popup or saves the page. |
   | storage | Store the instance URL and the authentication token. |
   | Host permission | Download the resources (images, fonts, stylesheets) of the archived page so the archive works offline, including resources hosted on other domains (CDN). |
   | Remote code | No, all the code is in the package. |
   | Data usage | "Website content" and "Authentication information": only sent to the HiveCache instance configured by the user. Not sold, not used for anything else. |

3. "Submit for review". Publication is automatic after the review unless "deferred publishing" is selected.

### Changelog

#### 0.3

- Faster page capture (parallel downloads, timeouts, no more page reload)
- More faithful archives: CSS-in-JS styles, shadow DOM, fonts, responsive and lazy-loaded images, canvas, form values
- Archives are fully standalone (no external request)
- The save goes on when the popup is closed; the result is shown on the toolbar icon
- Works on Chrome (background service worker)
- Fewer permissions: `tabs` removed, the content script is only injected on demand
