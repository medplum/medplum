// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { JSX } from 'react';
import { fireEvent, render, screen } from '../test-utils/render';
import type { DateTimeRange } from '../types';
import {
  CalendarClicks,
  CalendarControlActive,
  CalendarControlProvider,
  CalendarHighlight,
  useCalendarControls,
} from './CalendarControl';

const NOON = { start: new Date('2026-08-18T12:00:00Z'), end: new Date('2026-08-18T13:00:00Z') };
const THREE = { start: new Date('2026-08-18T15:00:00Z'), end: new Date('2026-08-18T16:00:00Z') };

/**
 * Stands in for the calendar: shows the highlight, and clicks at noon.
 * @returns The highlight as text, and a button that clicks.
 */
function Reader(): JSX.Element {
  const { highlight, clicks } = useCalendarControls();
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

function renderControls(controls: JSX.Element): (next: JSX.Element) => void {
  const { rerender } = render(
    <CalendarControlProvider>
      <Reader />
      {controls}
    </CalendarControlProvider>
  );
  return (next) =>
    rerender(
      <CalendarControlProvider>
        <Reader />
        {next}
      </CalendarControlProvider>
    );
}

function highlight(): string {
  return screen.getByTestId('highlight').textContent ?? '';
}

describe('CalendarControl', () => {
  test('Shows each control registered, and clears it on unmount', () => {
    const onSelect = vi.fn();
    const rerender = renderControls(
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
  ])('Replaces a control with %s', (_name, control) => {
    const rerender = renderControls(control(NOON));
    rerender(control(THREE));
    expect(highlight()).toBe('2026-08-18T15:00:00.000Z/2026-08-18T16:00:00.000Z');
  });

  test('Registers a control only while it is active', () => {
    const control = (active: boolean): JSX.Element => (
      <CalendarControlActive.Provider value={active}>
        <CalendarHighlight range={NOON} />
      </CalendarControlActive.Provider>
    );
    const rerender = renderControls(control(false));
    expect(highlight()).toBe('none');
    rerender(control(true));
    expect(highlight()).toBe('2026-08-18T12:00:00.000Z/2026-08-18T13:00:00.000Z');
    rerender(control(false));
    expect(highlight()).toBe('none');
  });

  test('Throws on a second control of one kind', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() =>
      renderControls(
        <>
          <CalendarHighlight range={NOON} />
          <CalendarHighlight range={THREE} />
        </>
      )
    ).toThrow('A "highlight" calendar control is already registered');
    consoleError.mockRestore();
  });
});
