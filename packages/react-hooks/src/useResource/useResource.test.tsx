// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { createReference, getReferenceString } from '@medplum/core';
import type { Reference, Resource, ServiceRequest } from '@medplum/fhirtypes';
import { DrAliceSmith, HomerSimpson, MockClient } from '@medplum/mock';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { JSX, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { MemoryRouter } from 'react-router';
import { MedplumProvider } from '../MedplumProvider/MedplumProvider';
import { useResource } from './useResource';

interface TestComponentProps {
  value?: Reference | Resource;
  /** Optional max render count before failing the test. Defaults to 5 */
  maxRenders?: number;
}

function TestComponent(props: TestComponentProps): JSX.Element {
  const [resource, { loading, outcome }] = useResource(props.value);
  const renderCount = useRef(0);
  const maxRenders = props.maxRenders ?? 5;
  if (typeof maxRenders === 'number' && maxRenders > 0) {
    if (renderCount.current++ >= maxRenders) {
      throw new Error(`Rendered too many times: ${renderCount.current}`);
    }
  }
  return (
    <>
      <div data-testid="test-component">{JSON.stringify(resource)}</div>
      <div data-testid="loading">{String(loading)}</div>
      <div data-testid="outcome">{outcome?.issue?.[0]?.code}</div>
    </>
  );
}

describe('useResource', () => {
  beforeAll(() => {
    console.error = vi.fn();
  });

  describe.each([undefined, 0])('MedplumClient.cacheTime=%j', (cacheTime: number | undefined) => {
    async function setup(children: ReactNode): Promise<void> {
      const medplum = new MockClient({ cacheTime });
      await act(async () => {
        render(
          <MemoryRouter>
            <MedplumProvider medplum={medplum}>{children}</MedplumProvider>
          </MemoryRouter>
        );
      });
    }

    test('Renders null', async () => {
      await setup(<TestComponent value={null as unknown as Reference} />);
      const el = screen.getByTestId('test-component');
      expect(el).toBeInTheDocument();
      expect(el.innerHTML).toBe('');
    });

    test('Renders undefined', async () => {
      await setup(<TestComponent value={undefined} />);
      const el = screen.getByTestId('test-component');
      expect(el).toBeInTheDocument();
      expect(el.innerHTML).toBe('');
    });

    test('Handles invalid value', async () => {
      await setup(<TestComponent value={{}} />);
      const el = screen.getByTestId('test-component');
      expect(el).toBeInTheDocument();
      expect(el.innerHTML).toBe('');
    });

    test('Treats empty reference as no value', async () => {
      await setup(<TestComponent value={{ reference: '' }} />);
      expect(screen.getByTestId('loading').innerHTML).toBe('false');
      expect(screen.getByTestId('outcome').innerHTML).toBe('');
    });

    test('Renders resource', async () => {
      await setup(<TestComponent value={HomerSimpson} />);
      const el = screen.getByTestId('test-component');
      expect(el).toBeInTheDocument();
      expect(el.innerHTML).not.toBe('');
    });

    test('Renders reference', async () => {
      await setup(<TestComponent value={createReference(HomerSimpson)} />);
      const el = screen.getByTestId('test-component');
      expect(el).toBeInTheDocument();

      await waitFor(() => expect(screen.getByTestId('test-component').innerHTML).not.toBe(''));
      expect(screen.getByTestId('test-component').innerHTML).not.toBe('');
    });

    test('Renders system', async () => {
      await setup(<TestComponent value={{ reference: 'system' }} />);
      const el = screen.getByTestId('test-component');
      expect(el).toBeInTheDocument();
      expect(el.innerHTML).not.toBe('');
    });

    test('Handles 404 not found', async () => {
      await setup(<TestComponent value={{ reference: 'Patient/not-found' }} />);
      const el = screen.getByTestId('test-component');
      expect(el).toBeInTheDocument();
      expect(el.innerHTML).toBe('');
    });

    test('Loading until reference is read', async () => {
      const medplum = new MockClient({ cacheTime });
      render(
        <MedplumProvider medplum={medplum}>
          <TestComponent value={createReference(HomerSimpson)} />
        </MedplumProvider>
      );
      expect(screen.getByTestId('loading').innerHTML).toBe('true');
      expect(screen.getByTestId('test-component').innerHTML).toBe('');

      await waitFor(() => expect(screen.getByTestId('loading').innerHTML).toBe('false'));
      expect(screen.getByTestId('test-component').innerHTML).toContain(HomerSimpson.id);
      expect(screen.getByTestId('outcome').innerHTML).toBe('informational');
    });

    test('Not loading for resource value', async () => {
      await setup(<TestComponent value={HomerSimpson} />);
      expect(screen.getByTestId('loading').innerHTML).toBe('false');
      expect(screen.getByTestId('outcome').innerHTML).toBe('informational');
    });

    test('Set outcome on error', async () => {
      await setup(<TestComponent value={{ reference: 'Patient/not-found' }} />);
      await waitFor(() => expect(screen.getByTestId('outcome').innerHTML).toBe('not-found'));
      expect(screen.getByTestId('loading').innerHTML).toBe('false');
      expect(screen.getByTestId('test-component').innerHTML).toBe('');
    });

    test('Never returns the previous input result', async () => {
      const medplum = new MockClient({ cacheTime });
      const renders: { input?: string; resource?: string; loading: boolean; code?: string }[] = [];
      function Probe({ input }: { input?: string }): null {
        const [resource, { loading, outcome }] = useResource(input ? { reference: input } : undefined);
        renders.push({
          input,
          resource: resource && getReferenceString(resource),
          loading,
          code: outcome?.issue?.[0]?.code,
        });
        return null;
      }
      const { rerender } = render(
        <MedplumProvider medplum={medplum}>
          <Probe />
        </MedplumProvider>
      );
      async function switchTo(input: string): Promise<void> {
        rerender(
          <MedplumProvider medplum={medplum}>
            <Probe input={input} />
          </MedplumProvider>
        );
        await waitFor(() => expect(renders[renders.length - 1].loading).toBe(false));
      }

      await switchTo(`Patient/${HomerSimpson.id}`);
      await switchTo('Patient/not-found');
      await switchTo(`Practitioner/${DrAliceSmith.id}`);

      const stale = renders.filter(
        (r) =>
          (r.resource && r.resource !== r.input) ||
          (r.code === 'not-found' && r.input !== 'Patient/not-found') ||
          (r.input && !r.resource && !r.loading && !r.code)
      );
      expect(stale).toEqual([]);
    });

    test('Clears resource while loading a different reference', async () => {
      const medplum = new MockClient({ cacheTime });
      function TestComponentWrapper(): JSX.Element {
        const [reference, setReference] = useState(getReferenceString(HomerSimpson));
        return (
          <>
            <button onClick={() => setReference(getReferenceString(DrAliceSmith))}>Click</button>
            <TestComponent value={{ reference }} />
          </>
        );
      }
      render(
        <MedplumProvider medplum={medplum}>
          <TestComponentWrapper />
        </MedplumProvider>
      );
      await waitFor(() => expect(screen.getByTestId('test-component').innerHTML).toContain('Patient'));

      const readReference = vi.spyOn(medplum, 'readReference');
      act(() => {
        fireEvent.click(screen.getByText('Click'));
      });
      expect(screen.getByTestId('loading').innerHTML).toBe('true');
      expect(screen.getByTestId('test-component').innerHTML).toBe('');

      await waitFor(() => expect(screen.getByTestId('test-component').innerHTML).toContain('Practitioner'));
      expect(screen.getByTestId('loading').innerHTML).toBe('false');
      expect(readReference).toHaveBeenCalledTimes(1);
    });

    test('Status keeps its identity until it changes', async () => {
      const medplum = new MockClient({ cacheTime });
      const readReference = vi.spyOn(medplum, 'readReference');
      const { result, rerender } = renderHook((value: Reference) => useResource(value), {
        initialProps: { reference: `Patient/${HomerSimpson.id}` },
        wrapper: ({ children }) => <MedplumProvider medplum={medplum}>{children}</MedplumProvider>,
      });
      await waitFor(() => expect(result.current[1].loading).toBe(false));
      const status = result.current[1];

      // A new object for the same reference re-reads it when uncached
      rerender({ reference: `Patient/${HomerSimpson.id}` });
      await act(() => Promise.allSettled(readReference.mock.results.map((r) => r.value)));
      expect(readReference).toHaveBeenCalledTimes(cacheTime === 0 ? 2 : 1);
      expect(result.current[1]).toBe(status);
    });

    test('Uses a resource cached between render and effect', async () => {
      const medplum = new MockClient({ cacheTime });
      const homer = await medplum.readReference(createReference(HomerSimpson));
      let cached = false;
      vi.spyOn(medplum, 'getCachedReference').mockImplementation(() => (cached ? homer : undefined));
      // Sibling effects run in order, so this fills the cache after the hook renders but before its effect
      function FillCache(): null {
        useEffect(() => {
          cached = true;
        }, []);
        return null;
      }
      const { result } = renderHook(() => useResource({ reference: getReferenceString(HomerSimpson) }), {
        wrapper: ({ children }) => (
          <MedplumProvider medplum={medplum}>
            <FillCache />
            {children}
          </MedplumProvider>
        ),
      });
      await waitFor(() => expect(result.current[1].loading).toBe(false));
      expect(result.current[0]).toEqual(homer);
    });

    test('Responds to value change', async () => {
      function TestComponentWrapper(): JSX.Element {
        const [id, setId] = useState('123');
        return (
          <>
            <button onClick={() => setId('456')}>Click</button>
            <TestComponent value={{ id, resourceType: 'ServiceRequest' }} />
          </>
        );
      }

      await setup(<TestComponentWrapper />);

      const el = screen.getByTestId('test-component');
      expect(el).toBeInTheDocument();
      expect(el.innerHTML).toContain('123');

      await act(async () => {
        fireEvent.click(screen.getByText('Click'));
      });

      expect(el.innerHTML).toContain('456');
    });

    test('Responds to value edit', async () => {
      function TestComponentWrapper(): JSX.Element {
        const [resource, setResource] = useState<ServiceRequest>({
          resourceType: 'ServiceRequest',
          id: '123',
          status: 'draft',
          intent: 'order',
          code: { text: 'test' },
          subject: { reference: 'Patient/123' },
        });
        return (
          <>
            <button
              onClick={() => setResource((sr) => ({ ...sr, status: sr.status === 'active' ? 'draft' : 'active' }))}
            >
              Click
            </button>
            <TestComponent value={resource} />
          </>
        );
      }

      await setup(<TestComponentWrapper />);

      const el = screen.getByTestId('test-component');
      expect(el).toBeInTheDocument();
      expect(el.innerHTML).not.toContain('active');

      await act(async () => {
        fireEvent.click(screen.getByText('Click'));
      });
      expect(el.innerHTML).toContain('active');

      await act(async () => {
        fireEvent.click(screen.getByText('Click'));
      });
      expect(el.innerHTML).not.toContain('active');
    });

    test('Responds to value edit after cache', async () => {
      function TestComponentWrapper(): JSX.Element {
        // Call useResource with a reference to fill the cache
        useResource({ reference: 'ServiceRequest/123' });
        const [resource, setResource] = useState<ServiceRequest>({
          resourceType: 'ServiceRequest',
          id: '123',
          status: 'draft',
          intent: 'order',
          code: { text: 'test' },
          subject: { reference: 'Patient/123' },
        });

        return (
          <>
            <button
              onClick={() => {
                setResource((sr) => ({ ...sr, status: sr.status === 'active' ? 'draft' : 'active' }));
              }}
            >
              Click
            </button>
            <TestComponent value={resource} maxRenders={6} />
          </>
        );
      }

      await setup(<TestComponentWrapper />);

      const el = screen.getByTestId('test-component');
      expect(el).toBeInTheDocument();
      expect(el.innerHTML).not.toContain('active');

      await act(async () => {
        fireEvent.click(screen.getByText('Click'));
      });
      expect(el.innerHTML).toContain('active');

      await act(async () => {
        fireEvent.click(screen.getByText('Click'));
      });
      expect(el.innerHTML).not.toContain('active');
    });
  });
});
