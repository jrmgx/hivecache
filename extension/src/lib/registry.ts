/**
 * Collects the external resources referenced by the captured page.
 *
 * The capture script never downloads anything itself: each resource is replaced by a
 * unique token in the HTML, and the background (which is not subject to the page CORS
 * policy) downloads it and substitutes the token with the final content. This keeps the
 * HTML sent between contexts small and lets every download be deduplicated.
 */

import type { CssConditions } from './cssText';
import type { ResourceItem, ResourceKind } from '../types';

export const TOKEN_PREFIX = 'hcres';
/** Prefix used for tokens placed inside an attribute value (iframe srcdoc): the substituted content must be attribute-escaped. */
export const ATTR_TOKEN_PREFIX = 'hcresq';

export function createNonce(): string {
    return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

export function tokenRegExp(nonce: string): RegExp {
    return new RegExp(`(${TOKEN_PREFIX}|${ATTR_TOKEN_PREFIX})-${nonce}-(\\d+)-`, 'g');
}

export class ResourceRegistry {
    readonly nonce = createNonce();
    readonly items: ResourceItem[] = [];
    private readonly ids = new Map<string, number>();

    private register(kind: ResourceKind, url: string, conditions?: CssConditions): string {
        const key = kind + ' ' + url + (conditions ? ' ' + JSON.stringify(conditions) : '');
        let id = this.ids.get(key);
        if (id === undefined) {
            id = this.items.length;
            this.ids.set(key, id);
            this.items.push(conditions ? { id, kind, url, conditions } : { id, kind, url });
        }
        return `${TOKEN_PREFIX}-${this.nonce}-${id}-`;
    }

    /** Image, font, media...: replaced by a data URI */
    binary(url: string): string {
        return this.register('binary', url);
    }

    /** Stylesheet: replaced by its processed text (imports inlined, resources embedded) */
    css(url: string, conditions?: CssConditions): string {
        return this.register('css', url, conditions);
    }

    /** External SVG sprite: replaced by the sprite's inner markup */
    sprite(url: string): string {
        return this.register('sprite', url);
    }

    /** Marks every token of `html` as being inside an attribute value. */
    toAttributeTokens(html: string): string {
        return html.split(`${TOKEN_PREFIX}-${this.nonce}-`).join(`${ATTR_TOKEN_PREFIX}-${this.nonce}-`);
    }
}
