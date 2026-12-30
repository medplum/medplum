// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { formatDateTimeInTimeZone } from '@medplum/health-gorilla-core';
import { getBrowserTimezone } from '@medplum/react-scheduling';
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { render } from '../../test-utils/render';
import { findTimeZoneForDateTime, instantToWallClock, wallClockToInstant } from '../../utils/specimenTimeZone';
import type { SpecimenCollectionTimeInputProps } from './SpecimenCollectionTimeInput';
import { SpecimenCollectionTimeInput } from './SpecimenCollectionTimeInput';

describe('SpecimenCollectionTimeInput', () => {
  function setup(props?: Partial<SpecimenCollectionTimeInputProps>): SpecimenCollectionTimeInputProps['onChange'] {
    const onChange = vi.fn();
    render(<SpecimenCollectionTimeInput onChange={onChange} {...props} />);
    return onChange;
  }

  async function selectTimeZone(name: string): Promise<void> {
    fireEvent.click(screen.getByRole('textbox', { name: 'Collection time zone' }));
    fireEvent.click(await screen.findByRole('option', { name }));
  }

  test('defaults to the browser time zone', () => {
    const onChange = setup();
    fireEvent.change(screen.getByLabelText('Specimen collection time'), { target: { value: '2026-01-15T09:00:00' } });
    expect(onChange).toHaveBeenLastCalledWith(new Date(2026, 0, 15, 9), getBrowserTimezone());
  });

  test('keeps the entered time when the time zone changes', async () => {
    const onChange = setup();
    const input = screen.getByLabelText('Specimen collection time');
    fireEvent.change(input, { target: { value: '2026-01-15T09:00:00' } });

    await selectTimeZone('(CT) Central Time');
    expect(onChange).toHaveBeenLastCalledWith(new Date('2026-01-15T09:00:00-06:00'), 'America/Chicago');
    await selectTimeZone('(ET) Eastern Time');
    expect(onChange).toHaveBeenLastCalledWith(new Date('2026-01-15T09:00:00-05:00'), 'America/New_York');
    expect(input).toHaveValue('2026-01-15T09:00:00');
  });

  test('shows a saved time in its own time zone', () => {
    setup({ defaultValue: new Date('2026-01-15T09:00:00-06:00'), defaultTimeZone: 'America/Chicago' });
    expect(screen.getByLabelText('Specimen collection time')).toHaveValue('2026-01-15T09:00:00');
    expect(screen.getByRole('textbox', { name: 'Collection time zone' })).toHaveValue('(CT) Central Time');
  });

  test('reports a cleared time', () => {
    const onChange = setup({ defaultValue: new Date(), defaultTimeZone: 'America/Chicago' });
    fireEvent.change(screen.getByLabelText('Specimen collection time'), { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith(undefined, 'America/Chicago');
  });
});

describe('specimenTimeZone', () => {
  test.each([
    ['America/New_York', '2026-01-15T09:00:00-05:00'],
    ['America/New_York', '2026-07-15T09:00:00-04:00'],
    // Either side of the change to daylight saving time
    ['America/New_York', '2026-03-08T01:30:00-05:00'],
    ['America/New_York', '2026-03-08T03:30:00-04:00'],
    ['Asia/Kolkata', '2026-01-15T09:00:00+05:30'],
  ])('converts wall-clock time in %s: %s', (timeZone, expected) => {
    const wallClock = new Date(expected.slice(0, 19));
    const instant = wallClockToInstant(wallClock, timeZone);
    expect(formatDateTimeInTimeZone(instant, timeZone)).toBe(expected);
    expect(instantToWallClock(instant, timeZone)).toEqual(wallClock);
  });

  test('finds a time zone with the saved offset', () => {
    for (const dateTime of ['2026-01-15T09:00:00-06:00', '2026-07-15T09:00:00-04:00', '2026-01-15T09:00:00+05:30']) {
      const timeZone = findTimeZoneForDateTime(dateTime);
      expect(formatDateTimeInTimeZone(new Date(dateTime), timeZone)).toBe(dateTime);
    }
    expect(findTimeZoneForDateTime('2026-01-15T09:00:00Z')).toBeUndefined();
  });
});
