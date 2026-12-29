// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { vi } from 'vitest';
import { getBuffer, getWindow, isBrowserEnvironment, isNodeEnvironment, locationUtils } from './environment';

describe('Environment utils', () => {
  beforeAll(() => {
    // Suppress JSDOM warnings about location assignment
    console.error = vi.fn();
  });

  test('should run tests', () => {
    expect(() => isBrowserEnvironment()).not.toThrow();
    expect(() => isNodeEnvironment()).not.toThrow();
    expect(() => getWindow()).not.toThrow();
    expect(() => getBuffer()).not.toThrow();
    expect(() => locationUtils.assign('#foo')).not.toThrow();
    expect(() => locationUtils.reload()).not.toThrow();
    expect(() => locationUtils.getSearch()).not.toThrow();
    expect(() => locationUtils.getPathname()).not.toThrow();
    expect(() => locationUtils.getOrigin()).not.toThrow();
    expect(() => locationUtils.getLocation()).not.toThrow();
  });

  test('assign rejects script URLs', () => {
    expect(() => locationUtils.assign(' JaVaScRiPt:alert(1)')).toThrow('Unsupported URL');
    expect(() => locationUtils.assign('data:text/html,hi')).toThrow('Unsupported URL');
    expect(() => locationUtils.assign('myapp://callback')).not.toThrow();
  });

  test('openInNewTab', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    expect(locationUtils.openInNewTab(undefined)).toBe(false);
    expect(locationUtils.openInNewTab('java\tscript:alert(1)')).toBe(false);
    expect(locationUtils.openInNewTab('data:text/html,hi')).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(locationUtils.openInNewTab('/Patient/123')).toBe(true);
    expect(open).toHaveBeenCalledWith('/Patient/123', '_blank', 'noopener,noreferrer');
    open.mockRestore();
  });
});
