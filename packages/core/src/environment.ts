// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Environment detection utilities that can be mocked in tests (e.g. `vi.mock` in Vitest).
 * These functions replace direct checks of global objects to avoid
 * manipulating non-configurable `globalThis.window` under JSDOM 23+.
 */

/**
 * Returns true if running in a browser environment with window available.
 * @returns True if in browser environment.
 */
export function isBrowserEnvironment(): boolean {
  return typeof window !== 'undefined';
}

/**
 * Returns true if running in Node.js environment with Buffer available.
 * @returns True if in Node.js environment.
 */
export function isNodeEnvironment(): boolean {
  return typeof Buffer !== 'undefined';
}

/**
 * Returns the global window object if available.
 * @returns The window object or undefined.
 */
export function getWindow(): Window | undefined {
  return typeof window !== 'undefined' ? window : undefined;
}

/**
 * Returns the global Buffer constructor if available.
 * @returns The Buffer constructor or undefined.
 */
export function getBuffer(): typeof Buffer | undefined {
  return typeof Buffer !== 'undefined' ? Buffer : undefined;
}

const NEW_TAB_PROTOCOLS = ['http:', 'https:', 'blob:'];

// Custom schemes stay allowed for native app redirects such as OAuth callbacks
const BLOCKED_ASSIGN_PROTOCOLS = ['javascript:', 'data:', 'vbscript:'];

/**
 * Returns the URL's protocol, resolving relative URLs against the current location.
 * Parsing normalizes case and whitespace, so callers can compare against lowercase protocols.
 * @param url - The URL to parse.
 * @returns The lowercase protocol including the trailing colon, or undefined if the URL is invalid.
 */
function getProtocol(url: string): string | undefined {
  try {
    return new URL(url, globalThis.location.href).protocol;
  } catch {
    return undefined;
  }
}

/**
 * Location helpers that can be mocked alongside the rest of this module.
 * Centralizes `location` and `window.open` access, so every navigation goes through the same URL checks.
 * Lint rules disallow calling `window.open` and `location.assign` directly.
 */
export const locationUtils = {
  /**
   * Navigates the current window to the URL.
   * @param url - The URL to navigate to. May be relative to the current location.
   * @throws Error if the URL is invalid or uses a javascript, data, or vbscript scheme.
   */
  assign(url: string): void {
    if (isBrowserEnvironment()) {
      const protocol = getProtocol(url);
      if (!protocol || BLOCKED_ASSIGN_PROTOCOLS.includes(protocol)) {
        throw new Error('Unsupported URL');
      }
      // eslint-disable-next-line no-restricted-syntax -- the one allowed caller
      globalThis.location.assign(url);
    }
  },

  /**
   * Opens the URL in a new tab with `noopener` and `noreferrer`.
   * Only http, https, and blob URLs are opened.
   * @param url - The URL to open. May be relative to the current location.
   * @returns True if the URL was opened; false if it was missing, invalid, or used another scheme.
   */
  openInNewTab(url: string | undefined): boolean {
    if (!url || !isBrowserEnvironment()) {
      return false;
    }
    const protocol = getProtocol(url);
    if (!protocol || !NEW_TAB_PROTOCOLS.includes(protocol)) {
      return false;
    }
    // eslint-disable-next-line no-restricted-properties -- the one allowed caller
    globalThis.open(url, '_blank', 'noopener,noreferrer');
    return true;
  },

  reload(): void {
    if (isBrowserEnvironment()) {
      globalThis.location.reload();
    }
  },

  getSearch(): string {
    return isBrowserEnvironment() ? globalThis.location.search : '';
  },

  getPathname(): string {
    return isBrowserEnvironment() ? globalThis.location.pathname : '';
  },

  getLocation(): string {
    return isBrowserEnvironment() ? globalThis.location.toString() : '';
  },

  getOrigin(): string {
    return isBrowserEnvironment() ? globalThis.location.protocol + '//' + globalThis.location.host + '/' : '';
  },
};
