// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { act, renderHook } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import type { GeneratedComponent } from '../../types/spaces';
import type { UseSpaceInspectorOptions } from './useSpaceInspector';
import { useSpaceInspector } from './useSpaceInspector';

const chart: GeneratedComponent = { code: 'function Chart() {}', resources: [{ reference: 'Patient/p-1' }] };
const idle: UseSpaceInspectorOptions = { generating: false, generatedComponent: undefined };

describe('useSpaceInspector', () => {
  test('a resource opened from the thread while another panel is open has no Back', () => {
    const { result } = renderHook(useSpaceInspector, { initialProps: idle });

    act(() => result.current.openResults([{ reference: 'Patient/p-1' }]));
    act(() => result.current.openResource({ reference: 'Patient/p-9' }));
    expect(result.current.state).toEqual({ kind: 'resource', ref: { reference: 'Patient/p-9' } });
  });

  test('generation replaces the open panel, reopens for the result after a close, and does not reopen again', () => {
    const { result, rerender } = renderHook(useSpaceInspector, { initialProps: idle });

    act(() => result.current.openResults([{ reference: 'Patient/p-1' }]));
    rerender({ generating: true, generatedComponent: undefined });
    expect(result.current.state).toEqual({ kind: 'component', preview: { status: 'streaming' } });

    act(() => result.current.close());
    rerender({ generating: false, generatedComponent: chart });
    expect(result.current.state).toEqual({ kind: 'component', preview: { status: 'ready', component: chart } });

    act(() => result.current.openResults([{ reference: 'Patient/p-1' }]));
    rerender({ generating: false, generatedComponent: chart });
    expect(result.current.state).toEqual({ kind: 'results', refs: [{ reference: 'Patient/p-1' }] });
  });

  test('the finished component leaves a panel opened during generation in place', () => {
    const { result, rerender } = renderHook(useSpaceInspector, { initialProps: idle });

    rerender({ generating: true, generatedComponent: undefined });
    act(() => result.current.openResults([{ reference: 'Patient/p-1' }]));
    act(() => result.current.drillIn({ reference: 'Patient/p-1' }));
    rerender({ generating: false, generatedComponent: chart });
    expect(result.current.state).toEqual({
      kind: 'resource',
      ref: { reference: 'Patient/p-1' },
      back: { kind: 'results', refs: [{ reference: 'Patient/p-1' }] },
    });
  });

  test('switches from the streaming code to the finished component', () => {
    const { result, rerender } = renderHook(useSpaceInspector, { initialProps: idle });

    rerender({ generating: true, generatedComponent: undefined });
    rerender({ generating: false, generatedComponent: chart });
    expect(result.current.state).toEqual({ kind: 'component', preview: { status: 'ready', component: chart } });
  });

  test('closes the streaming panel when generation ends without a component, and leaves others open', () => {
    const { result, rerender } = renderHook(useSpaceInspector, { initialProps: idle });

    rerender({ generating: true, generatedComponent: undefined });
    rerender(idle);
    expect(result.current.state).toEqual({ kind: 'closed' });

    rerender({ generating: true, generatedComponent: undefined });
    act(() => result.current.openResource({ reference: 'Patient/p-1' }));
    rerender(idle);
    expect(result.current.state).toEqual({ kind: 'resource', ref: { reference: 'Patient/p-1' } });
  });
});
