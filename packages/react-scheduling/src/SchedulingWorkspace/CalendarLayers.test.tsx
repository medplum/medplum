// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { JSX } from 'react';
import { fireEvent, render, screen } from '../test-utils/render';
import type { DateTimeRange } from '../types';
import {
  CalendarClicks,
  CalendarHighlight,
  CalendarLayersActive,
  CalendarLayersProvider,
  useCalendarLayers,
} from './CalendarLayers';

const NOON = { start: new Date('2026-08-18T12:00:00Z'), end: new Date('2026-08-18T13:00:00Z') };
const THREE = { start: new Date('2026-08-18T15:00:00Z'), end: new Date('2026-08-18T16:00:00Z') };

/**
 * Stands in for the calendar: shows the highlight, and clicks at noon.
 * @returns The highlight as text, and a button that clicks.
 */
function Reader(): JSX.Element {
  const { highlight, clicks } = useCalendarLayers();
  return (
    <>
      <div data-testid="highlight">
        {highlight ? `${highlight.start.toISOString()}/${highlight.end.toISOString()}` : 'none'}
      </div>
      <button type="button" disabled={!clicks} onClick={() => clicks?.(NOON)}>
        click
      </button>
    </>
  );
}

function renderLayers(layers: JSX.Element): (next: JSX.Element) => void {
  const { rerender } = render(
    <CalendarLayersProvider>
      <Reader />
      {layers}
    </CalendarLayersProvider>
  );
  return (next) =>
    rerender(
      <CalendarLayersProvider>
        <Reader />
        {next}
      </CalendarLayersProvider>
    );
}

function highlight(): string {
  return screen.getByTestId('highlight').textContent ?? '';
}

describe('CalendarLayers', () => {
  test('Shows each layer registered, and clears it on unmount', () => {
    const onSelect = vi.fn();
    const rerender = renderLayers(
      <>
        <CalendarHighlight range={NOON} />
        <CalendarClicks onSelect={onSelect} />
      </>
    );
    expect(highlight()).toBe('2026-08-18T12:00:00.000Z/2026-08-18T13:00:00.000Z');
    fireEvent.click(screen.getByRole('button', { name: 'click' }));
    expect(onSelect).toHaveBeenCalledWith(NOON);

    rerender(<></>);
    expect(highlight()).toBe('none');
    expect(screen.getByRole('button', { name: 'click' })).toBeDisabled();
  });

  test.each<[string, (range: DateTimeRange) => JSX.Element]>([
    ['a new value', (range) => <CalendarHighlight range={range} />],
    ['another component', (range) => <CalendarHighlight key={range.start.toISOString()} range={range} />],
  ])('Replaces a layer with %s', (_name, layer) => {
    const rerender = renderLayers(layer(NOON));
    rerender(layer(THREE));
    expect(highlight()).toBe('2026-08-18T15:00:00.000Z/2026-08-18T16:00:00.000Z');
  });

  test('Registers a layer only while it is active', () => {
    const layer = (active: boolean): JSX.Element => (
      <CalendarLayersActive.Provider value={active}>
        <CalendarHighlight range={NOON} />
      </CalendarLayersActive.Provider>
    );
    const rerender = renderLayers(layer(false));
    expect(highlight()).toBe('none');
    rerender(layer(true));
    expect(highlight()).toBe('2026-08-18T12:00:00.000Z/2026-08-18T13:00:00.000Z');
    rerender(layer(false));
    expect(highlight()).toBe('none');
  });

  test('Throws on a second layer of one kind', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() =>
      renderLayers(
        <>
          <CalendarHighlight range={NOON} />
          <CalendarHighlight range={THREE} />
        </>
      )
    ).toThrow('A "highlight" calendar layer is already registered');
  });
});
