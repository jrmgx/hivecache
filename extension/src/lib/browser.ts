/**
 * Browser API compatibility helper
 */

export function getBrowserAPI(): typeof chrome {
    // @ts-expect-error - browser may not be defined in Chrome/Edge
    return typeof browser !== 'undefined' ? browser : chrome;
}

export function getBrowserRuntime(): typeof chrome.runtime {
    return getBrowserAPI().runtime;
}

