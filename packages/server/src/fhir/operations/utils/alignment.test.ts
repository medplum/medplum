// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MidnightAlignment } from './alignment';
import { alignmentFromParameters, eachDayOfInterval, findAlignedSlotTimes, isAlignedToGrid } from './alignment';

describe('alignmentFromParameters', () => {
  test('builds alignment options from scheduling parameters', () => {
    expect(
      alignmentFromParameters({
        alignmentInterval: 20,
        alignmentOffset: 5,
        alignmentTimezone: 'America/Chicago',
      })
    ).toEqual({ kind: 'midnight', interval: 20, offset: 5, timezone: 'America/Chicago' });
  });
});

describe('eachDayOfInterval', () => {
  test('starts each day at its first instant, including after a day with no midnight', () => {
    // Havana springs forward at midnight on 2026-03-08, so that day starts at 1am.
    const days = eachDayOfInterval(
      { start: new Date('2026-03-07T12:00:00-05:00'), end: new Date('2026-03-10T00:30:00-04:00') },
      'America/Havana'
    );
    expect(days.map((day) => day.toString())).toEqual([
      '2026-03-07T00:00:00-05:00[America/Havana]',
      '2026-03-08T01:00:00-04:00[America/Havana]',
      '2026-03-09T00:00:00-04:00[America/Havana]',
      '2026-03-10T00:00:00-04:00[America/Havana]',
    ]);
  });
});

describe('isAlignedToGrid', () => {
  const opts: MidnightAlignment = { kind: 'midnight', interval: 60, offset: 0, timezone: 'Etc/UTC' };

  test('returns true for a date exactly on the hourly grid', () => {
    expect(isAlignedToGrid(new Date('2025-12-01T09:00:00Z'), opts)).toBe(true);
  });

  test('returns false for a date not on the grid', () => {
    expect(isAlignedToGrid(new Date('2025-12-01T09:37:00Z'), opts)).toBe(false);
  });

  test('returns false for a date with non-zero seconds', () => {
    expect(isAlignedToGrid(new Date('2025-12-01T09:00:30Z'), opts)).toBe(false);
  });

  test('returns false for a date with non-zero milliseconds', () => {
    expect(isAlignedToGrid(new Date('2025-12-01T09:00:00.500Z'), opts)).toBe(false);
  });

  test('respects alignmentOffset', () => {
    const withOffset: MidnightAlignment = { kind: 'midnight', interval: 20, offset: 5, timezone: 'Etc/UTC' };
    expect(isAlignedToGrid(new Date('2025-12-01T09:05:00Z'), withOffset)).toBe(true);
    expect(isAlignedToGrid(new Date('2025-12-01T09:25:00Z'), withOffset)).toBe(true);
    expect(isAlignedToGrid(new Date('2025-12-01T09:00:00Z'), withOffset)).toBe(false);
    expect(isAlignedToGrid(new Date('2025-12-01T09:10:00Z'), withOffset)).toBe(false);
  });

  test('anchors to local midnight for non-UTC timezones', () => {
    // America/Chicago in December is CST (UTC-6); local midnight = 06:00 UTC.
    // With 50-min alignment, the Chicago and UTC grids differ (360 % 50 = 10).
    // 09:20 UTC = 03:20 CST = 200 min since local midnight; 200 % 50 = 0 — on the Chicago grid
    expect(
      isAlignedToGrid(new Date('2025-12-01T09:20:00Z'), {
        kind: 'midnight',
        interval: 50,
        offset: 0,
        timezone: 'America/Chicago',
      })
    ).toBe(true);
    // 09:10 UTC = 03:10 CST = 190 min since local midnight; 190 % 50 = 40 — not on the Chicago grid
    expect(
      isAlignedToGrid(new Date('2025-12-01T09:10:00Z'), {
        kind: 'midnight',
        interval: 50,
        offset: 0,
        timezone: 'America/Chicago',
      })
    ).toBe(false);
  });

  test('re-anchors the grid at local midnight for slots spanning midnight', () => {
    // America/Chicago in December is CST (UTC-6); local midnight = 06:00 UTC.
    // With 50-min alignment, the last grid point on Dec 1 is 23:20 CST = 05:20 UTC Dec 2
    // (1400 min since Dec 1 midnight; 1400 % 50 = 0).
    const lastSlotDec1 = new Date('2025-12-02T05:20:00Z');
    expect(
      isAlignedToGrid(lastSlotDec1, { kind: 'midnight', interval: 50, offset: 0, timezone: 'America/Chicago' })
    ).toBe(true);

    // Naïve continuation past Dec 1's grid would land at 00:10 CST Dec 2 = 06:10 UTC Dec 2
    // (10 min since Dec 2 midnight; 10 % 50 = 10) — not on the re-anchored Dec 2 grid.
    const naiveContinuation = new Date('2025-12-02T06:10:00Z');
    expect(
      isAlignedToGrid(naiveContinuation, { kind: 'midnight', interval: 50, offset: 0, timezone: 'America/Chicago' })
    ).toBe(false);

    // The actual first slot on Dec 2 is 00:00 CST = 06:00 UTC Dec 2
    // (0 min since Dec 2 midnight; 0 % 50 = 0).
    const firstSlotDec2 = new Date('2025-12-02T06:00:00Z');
    expect(
      isAlignedToGrid(firstSlotDec2, { kind: 'midnight', interval: 50, offset: 0, timezone: 'America/Chicago' })
    ).toBe(true);
  });
});

describe('findAlignedSlotTimes', () => {
  test('finds each time once around a day with no midnight', () => {
    // Havana springs forward at midnight on 2026-03-08, so that day starts at 1am. The next day
    // starts at midnight again.
    const slots = findAlignedSlotTimes(
      { start: new Date('2026-03-08T22:00:00-04:00'), end: new Date('2026-03-09T02:00:00-04:00') },
      { alignment: { kind: 'midnight', interval: 30, offset: 0, timezone: 'America/Havana' }, durationMinutes: 30 }
    );
    expect(slots.map((slot) => slot.start.toISOString())).toEqual([
      '2026-03-09T02:00:00.000Z', // 10pm
      '2026-03-09T02:30:00.000Z',
      '2026-03-09T03:00:00.000Z',
      '2026-03-09T03:30:00.000Z',
      '2026-03-09T04:00:00.000Z', // midnight
      '2026-03-09T04:30:00.000Z',
      '2026-03-09T05:00:00.000Z',
      '2026-03-09T05:30:00.000Z',
    ]);
  });

  test('can find a slot that exactly coincides with the interval', () => {
    const slots = findAlignedSlotTimes(
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T01:00:00Z') },
      { alignment: { kind: 'midnight', interval: 60, offset: 0, timezone: 'Etc/UTC' }, durationMinutes: 60 }
    );
    expect(slots).toEqual([{ start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T01:00:00Z') }]);
  });

  test('returns empty when the interval is less than the duration', () => {
    const slots = findAlignedSlotTimes(
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T01:00:00Z') },
      { alignment: { kind: 'midnight', interval: 60, offset: 0, timezone: 'Etc/UTC' }, durationMinutes: 90 }
    );
    expect(slots).toEqual([]);
  });

  test('it finds slots aligned to hours', () => {
    const slots = findAlignedSlotTimes(
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T02:00:00Z') },
      { alignment: { kind: 'midnight', interval: 60, offset: 0, timezone: 'Etc/UTC' }, durationMinutes: 10 }
    );
    expect(slots).toEqual([
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T00:10:00Z') },
      { start: new Date('2025-12-01T01:00:00Z'), end: new Date('2025-12-01T01:10:00Z') },
    ]);
  });

  test('it finds slots aligned to half hours', () => {
    const slots = findAlignedSlotTimes(
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T02:00:00Z') },
      { alignment: { kind: 'midnight', interval: 30, offset: 0, timezone: 'Etc/UTC' }, durationMinutes: 10 }
    );
    expect(slots).toEqual([
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T00:10:00Z') },
      { start: new Date('2025-12-01T00:30:00Z'), end: new Date('2025-12-01T00:40:00Z') },
      { start: new Date('2025-12-01T01:00:00Z'), end: new Date('2025-12-01T01:10:00Z') },
      { start: new Date('2025-12-01T01:30:00Z'), end: new Date('2025-12-01T01:40:00Z') },
    ]);
  });

  test('it finds slots aligned to quarter hours', () => {
    const slots = findAlignedSlotTimes(
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T02:00:00Z') },
      { alignment: { kind: 'midnight', interval: 15, offset: 0, timezone: 'Etc/UTC' }, durationMinutes: 10 }
    );
    expect(slots).toEqual([
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T00:10:00Z') },
      { start: new Date('2025-12-01T00:15:00Z'), end: new Date('2025-12-01T00:25:00Z') },
      { start: new Date('2025-12-01T00:30:00Z'), end: new Date('2025-12-01T00:40:00Z') },
      { start: new Date('2025-12-01T00:45:00Z'), end: new Date('2025-12-01T00:55:00Z') },
      { start: new Date('2025-12-01T01:00:00Z'), end: new Date('2025-12-01T01:10:00Z') },
      { start: new Date('2025-12-01T01:15:00Z'), end: new Date('2025-12-01T01:25:00Z') },
      { start: new Date('2025-12-01T01:30:00Z'), end: new Date('2025-12-01T01:40:00Z') },
      { start: new Date('2025-12-01T01:45:00Z'), end: new Date('2025-12-01T01:55:00Z') },
    ]);
  });

  test('it finds slots aligned to ten minute marks', () => {
    const slots = findAlignedSlotTimes(
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T02:00:00Z') },
      { alignment: { kind: 'midnight', interval: 10, offset: 0, timezone: 'Etc/UTC' }, durationMinutes: 10 }
    );
    expect(slots).toEqual([
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T00:10:00Z') },
      { start: new Date('2025-12-01T00:10:00Z'), end: new Date('2025-12-01T00:20:00Z') },
      { start: new Date('2025-12-01T00:20:00Z'), end: new Date('2025-12-01T00:30:00Z') },
      { start: new Date('2025-12-01T00:30:00Z'), end: new Date('2025-12-01T00:40:00Z') },
      { start: new Date('2025-12-01T00:40:00Z'), end: new Date('2025-12-01T00:50:00Z') },
      { start: new Date('2025-12-01T00:50:00Z'), end: new Date('2025-12-01T01:00:00Z') },
      { start: new Date('2025-12-01T01:00:00Z'), end: new Date('2025-12-01T01:10:00Z') },
      { start: new Date('2025-12-01T01:10:00Z'), end: new Date('2025-12-01T01:20:00Z') },
      { start: new Date('2025-12-01T01:20:00Z'), end: new Date('2025-12-01T01:30:00Z') },
      { start: new Date('2025-12-01T01:30:00Z'), end: new Date('2025-12-01T01:40:00Z') },
      { start: new Date('2025-12-01T01:40:00Z'), end: new Date('2025-12-01T01:50:00Z') },
      { start: new Date('2025-12-01T01:50:00Z'), end: new Date('2025-12-01T02:00:00Z') },
    ]);
  });

  test('offsetting alignment by five minutes', () => {
    const slots = findAlignedSlotTimes(
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T02:00:00Z') },
      { alignment: { kind: 'midnight', interval: 15, offset: 5, timezone: 'Etc/UTC' }, durationMinutes: 10 }
    );
    expect(slots).toEqual([
      { start: new Date('2025-12-01T00:05:00Z'), end: new Date('2025-12-01T00:15:00Z') },
      { start: new Date('2025-12-01T00:20:00Z'), end: new Date('2025-12-01T00:30:00Z') },
      { start: new Date('2025-12-01T00:35:00Z'), end: new Date('2025-12-01T00:45:00Z') },
      { start: new Date('2025-12-01T00:50:00Z'), end: new Date('2025-12-01T01:00:00Z') },
      { start: new Date('2025-12-01T01:05:00Z'), end: new Date('2025-12-01T01:15:00Z') },
      { start: new Date('2025-12-01T01:20:00Z'), end: new Date('2025-12-01T01:30:00Z') },
      { start: new Date('2025-12-01T01:35:00Z'), end: new Date('2025-12-01T01:45:00Z') },
      { start: new Date('2025-12-01T01:50:00Z'), end: new Date('2025-12-01T02:00:00Z') },
    ]);
  });

  test('offsetting alignment by 20 minutes', () => {
    const slots = findAlignedSlotTimes(
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T02:00:00Z') },
      { alignment: { kind: 'midnight', interval: 30, offset: 20, timezone: 'Etc/UTC' }, durationMinutes: 10 }
    );
    expect(slots).toEqual([
      { start: new Date('2025-12-01T00:20:00Z'), end: new Date('2025-12-01T00:30:00Z') },
      { start: new Date('2025-12-01T00:50:00Z'), end: new Date('2025-12-01T01:00:00Z') },
      { start: new Date('2025-12-01T01:20:00Z'), end: new Date('2025-12-01T01:30:00Z') },
      { start: new Date('2025-12-01T01:50:00Z'), end: new Date('2025-12-01T02:00:00Z') },
    ]);
  });

  test('offsetting alignment by a negative number', () => {
    // While we don't expect users to offset by a negative number, doing so can be helpful
    // for situations like "bufferBefore", where we want to check that availability starts
    // some time before the resulting slot start time.
    const slots = findAlignedSlotTimes(
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T02:00:00Z') },
      { alignment: { kind: 'midnight', interval: 30, offset: -20, timezone: 'Etc/UTC' }, durationMinutes: 10 }
    );
    expect(slots).toEqual([
      { start: new Date('2025-12-01T00:10:00Z'), end: new Date('2025-12-01T00:20:00Z') },
      { start: new Date('2025-12-01T00:40:00Z'), end: new Date('2025-12-01T00:50:00Z') },
      { start: new Date('2025-12-01T01:10:00Z'), end: new Date('2025-12-01T01:20:00Z') },
      { start: new Date('2025-12-01T01:40:00Z'), end: new Date('2025-12-01T01:50:00Z') },
    ]);
  });

  test('slot alignment by values that do not evenly divide an hour', () => {
    // Slots are aligned to a fifty-minute grid. The first slot is found at `00:00`.
    const slots50Midnight = findAlignedSlotTimes(
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T03:00:00Z') },
      { alignment: { kind: 'midnight', interval: 50, offset: 0, timezone: 'Etc/UTC' }, durationMinutes: 10 }
    );
    expect(slots50Midnight).toEqual([
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T00:10:00Z') },
      { start: new Date('2025-12-01T00:50:00Z'), end: new Date('2025-12-01T01:00:00Z') },
      { start: new Date('2025-12-01T01:40:00Z'), end: new Date('2025-12-01T01:50:00Z') },
      { start: new Date('2025-12-01T02:30:00Z'), end: new Date('2025-12-01T02:40:00Z') },
    ]);

    // When searching does not start at midnight, we still find slots aligned
    // to the same fifty-minute grid.
    const slots50Later = findAlignedSlotTimes(
      { start: new Date('2025-12-01T01:00:00Z'), end: new Date('2025-12-01T03:00:00Z') },
      { alignment: { kind: 'midnight', interval: 50, offset: 0, timezone: 'Etc/UTC' }, durationMinutes: 10 }
    );
    expect(slots50Later).toEqual([
      { start: new Date('2025-12-01T01:40:00Z'), end: new Date('2025-12-01T01:50:00Z') },
      { start: new Date('2025-12-01T02:30:00Z'), end: new Date('2025-12-01T02:40:00Z') },
    ]);
  });

  test('re-anchors the UTC grid at each UTC midnight for multi-day intervals', () => {
    // Without re-anchoring, a 50-min grid starting on Dec 1 would place Dec 2
    // slots at 00:10 and 01:00 — 10 minutes off Dec 2's midnight-anchored grid.
    // Re-anchoring from Dec 2 midnight gives 00:00, 00:50, 01:40 (all 0 mod 50).
    const slots = findAlignedSlotTimes(
      { start: new Date('2025-12-01T23:10:00Z'), end: new Date('2025-12-02T01:50:00Z') },
      { alignment: { kind: 'midnight', interval: 50, offset: 0, timezone: 'Etc/UTC' }, durationMinutes: 10 }
    );
    expect(slots).toEqual([
      { start: new Date('2025-12-01T23:20:00Z'), end: new Date('2025-12-01T23:30:00Z') },
      { start: new Date('2025-12-02T00:00:00Z'), end: new Date('2025-12-02T00:10:00Z') },
      { start: new Date('2025-12-02T00:50:00Z'), end: new Date('2025-12-02T01:00:00Z') },
      { start: new Date('2025-12-02T01:40:00Z'), end: new Date('2025-12-02T01:50:00Z') },
    ]);
  });

  test('re-anchors the local grid at each local midnight for multi-day timezone intervals', () => {
    // America/New_York in December is EST (UTC-5); local midnight = 05:00 UTC.
    // Interval: 23:10 EST Dec 1 to 02:00 EST Dec 2 (= 04:10 UTC to 07:00 UTC).
    // Re-anchoring from local midnight gives 00:00, 00:50, 01:40 EST on Dec 2.
    const slots = findAlignedSlotTimes(
      { start: new Date('2025-12-02T04:10:00Z'), end: new Date('2025-12-02T07:00:00Z') },
      { alignment: { kind: 'midnight', interval: 50, offset: 0, timezone: 'America/New_York' }, durationMinutes: 10 }
    );
    expect(slots).toEqual([
      // 23:20 EST Dec 1 — on Dec 1's grid (1400 min, 1400 % 50 = 0)
      { start: new Date('2025-12-02T04:20:00Z'), end: new Date('2025-12-02T04:30:00Z') },
      // 00:00 EST Dec 2 — first slot of re-anchored Dec 2 grid (0 % 50 = 0)
      { start: new Date('2025-12-02T05:00:00Z'), end: new Date('2025-12-02T05:10:00Z') },
      // 00:50 EST Dec 2 (50 % 50 = 0)
      { start: new Date('2025-12-02T05:50:00Z'), end: new Date('2025-12-02T06:00:00Z') },
      // 01:40 EST Dec 2 (100 % 50 = 0)
      { start: new Date('2025-12-02T06:40:00Z'), end: new Date('2025-12-02T06:50:00Z') },
    ]);
  });

  test('timezone option anchors the grid to local midnight, not UTC midnight', () => {
    // Asia/Kolkata is UTC+5:30. Its 330-minute offset is not divisible by 50,
    // so UTC and local midnight anchoring diverge here.
    // 2025-11-30T18:30:00Z = midnight in Kolkata; 2025-11-30T21:30:00Z = 3am Kolkata.
    const slots = findAlignedSlotTimes(
      { start: new Date('2025-11-30T18:30:00Z'), end: new Date('2025-11-30T21:30:00Z') },
      { alignment: { kind: 'midnight', interval: 50, offset: 0, timezone: 'Asia/Kolkata' }, durationMinutes: 10 }
    );
    // Grid anchored to local midnight (18:30 UTC): 18:30, 19:20, 20:10, 21:00 UTC
    // = 00:00, 00:50, 01:40, 02:30 Kolkata
    expect(slots).toEqual([
      { start: new Date('2025-11-30T18:30:00Z'), end: new Date('2025-11-30T18:40:00Z') },
      { start: new Date('2025-11-30T19:20:00Z'), end: new Date('2025-11-30T19:30:00Z') },
      { start: new Date('2025-11-30T20:10:00Z'), end: new Date('2025-11-30T20:20:00Z') },
      { start: new Date('2025-11-30T21:00:00Z'), end: new Date('2025-11-30T21:10:00Z') },
    ]);
  });

  test('uneven slots crossing alignment grid thresholds', () => {
    // When slots are not evenly divisible by 1day, they introduce an inconsistency in the grid.
    // In this example, we have `alignment=50`, which does not evenly slice a 1440 minute day.
    //
    // There are several options:
    // 1. Don't allow booking the slot that crosses over the end of the grid.
    //    This leaves some time at the end of each day permanently unbookable.
    //
    // 2. Allow booking that slot, which can result in blocking normally available
    //    slots in the next day's grid.
    //
    // 3. Change the anchoring strategy so that the grid is weekly. This reduces
    //    the frequency of unbookable times, but means that you lose daily
    //    consistency in scheduling.
    //
    // Each of these choices is defensible. We choose option 2 as what we feel
    // is the best compromise.
    //
    // As a side effect, this means we tend to handle DST transition days well
    // - these days may be 23 or 25 hours long (and so are not evenly divisible
    // by as many common factors as your average day). Under this strategy we
    // fill up the day and allow slots to extend over the boundary into the
    // following day, potentially overlapping the grid.
    const slots = findAlignedSlotTimes(
      { start: new Date('2025-12-01T23:00:00Z'), end: new Date('2025-12-02T01:00:00Z') },
      { alignment: { kind: 'midnight', interval: 50, offset: 0, timezone: 'Etc/UTC' }, durationMinutes: 50 }
    );
    expect(slots).toEqual([
      // This slot at the end of Dec 1 is found, even though it extends outside the Dec 1
      // grid and booking it would collide with the following slot.
      { start: new Date('2025-12-01T23:20:00Z'), end: new Date('2025-12-02T00:10:00Z') },

      // This slot is aligned to the start of the Dec 2 grid, even though booking it
      // would collide with the previous slot.
      { start: new Date('2025-12-02T00:00:00Z'), end: new Date('2025-12-02T00:50:00Z') },
    ]);
  });

  test('DST: slot times stay consistent in local time across a DST boundary', () => {
    // America/Chicago is CST (UTC-6) in winter and CDT (UTC-5) in summer.
    // alignment=50 with UTC anchoring gives different local start times in each
    // season; timezone anchoring keeps them the same.
    const opts = {
      alignment: { kind: 'midnight' as const, interval: 50, offset: 0, timezone: 'America/Chicago' },
      durationMinutes: 10,
    };

    // Winter (CST, UTC-6): 08:00–10:00 UTC = 02:00–04:00 CST
    const winterSlots = findAlignedSlotTimes(
      { start: new Date('2025-12-01T08:00:00Z'), end: new Date('2025-12-01T10:00:00Z') },
      opts
    );
    // Summer (CDT, UTC-5): 07:00–09:00 UTC = 02:00–04:00 CDT (same local window)
    const summerSlots = findAlignedSlotTimes(
      { start: new Date('2025-06-01T07:00:00Z'), end: new Date('2025-06-01T09:00:00Z') },
      opts
    );

    // Both should find slots at 02:30 and 03:20 local time — just different UTC representations.
    expect(winterSlots).toEqual([
      { start: new Date('2025-12-01T08:30:00Z'), end: new Date('2025-12-01T08:40:00Z') },
      { start: new Date('2025-12-01T09:20:00Z'), end: new Date('2025-12-01T09:30:00Z') },
    ]);
    expect(summerSlots).toEqual([
      { start: new Date('2025-06-01T07:30:00Z'), end: new Date('2025-06-01T07:40:00Z') },
      { start: new Date('2025-06-01T08:20:00Z'), end: new Date('2025-06-01T08:30:00Z') },
    ]);
  });

  test('DST: finds wall-clock grid times on days the clocks change', () => {
    const find = (interval: number, start: string, end: string): string[] => {
      const alignment: MidnightAlignment = { kind: 'midnight', interval, offset: 0, timezone: 'America/New_York' };
      const slots = findAlignedSlotTimes(
        { start: new Date(start), end: new Date(end) },
        { alignment, durationMinutes: 30 }
      );
      expect(slots.every((slot) => isAlignedToGrid(slot.start, alignment))).toBe(true);
      return slots.map((slot) => slot.start.toISOString());
    };

    // Springing forward skips 2am, so the 120-minute grid resumes at 4am rather than 3am
    expect(find(120, '2026-03-08T05:00:00Z', '2026-03-08T12:00:00Z')).toEqual([
      '2026-03-08T05:00:00.000Z', // 12am EST
      '2026-03-08T08:00:00.000Z', // 4am EDT
      '2026-03-08T10:00:00.000Z', // 6am EDT
    ]);

    // Falling back repeats 1am–2am, so 1:30 happens twice and 3am still follows
    expect(find(90, '2026-11-01T04:00:00Z', '2026-11-01T11:00:00Z')).toEqual([
      '2026-11-01T04:00:00.000Z', // 12am EDT
      '2026-11-01T05:30:00.000Z', // 1:30am EDT
      '2026-11-01T06:30:00.000Z', // 1:30am EST
      '2026-11-01T08:00:00.000Z', // 3am EST
      '2026-11-01T09:30:00.000Z', // 4:30am EST
    ]);
  });

  test('errors when alignment is zero', () => {
    expect(() => {
      findAlignedSlotTimes(
        { start: new Date('2025-12-01'), end: new Date('2025-12-08') },
        { alignment: { kind: 'midnight', interval: 0, offset: 0, timezone: 'Etc/UTC' }, durationMinutes: 10 }
      );
    }).toThrow('Invalid alignment');
  });

  test('maxCount option is respected', () => {
    const slots = findAlignedSlotTimes(
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T02:00:00Z') },
      {
        alignment: { kind: 'midnight', interval: 15, offset: 0, timezone: 'Etc/UTC' },
        durationMinutes: 10,
        maxCount: 5,
      }
    );
    expect(slots).toEqual([
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T00:10:00Z') },
      { start: new Date('2025-12-01T00:15:00Z'), end: new Date('2025-12-01T00:25:00Z') },
      { start: new Date('2025-12-01T00:30:00Z'), end: new Date('2025-12-01T00:40:00Z') },
      { start: new Date('2025-12-01T00:45:00Z'), end: new Date('2025-12-01T00:55:00Z') },
      { start: new Date('2025-12-01T01:00:00Z'), end: new Date('2025-12-01T01:10:00Z') },
    ]);
  });
});

describe('findAlignedSlotTimes filtering', () => {
  const alignment: MidnightAlignment = { kind: 'midnight', interval: 60, offset: 0, timezone: 'Etc/UTC' };
  const dayInterval = { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T06:00:00Z') };

  test('omits slots the filter rejects', () => {
    const slots = findAlignedSlotTimes(dayInterval, {
      alignment,
      durationMinutes: 60,
      filter: (interval) => interval.start.getUTCHours() % 2 === 0,
    });
    expect(slots.map((slot) => slot.start.toISOString())).toEqual([
      '2025-12-01T00:00:00.000Z',
      '2025-12-01T02:00:00.000Z',
      '2025-12-01T04:00:00.000Z',
    ]);
  });

  test('rejected slots do not count towards maxCount', () => {
    const slots = findAlignedSlotTimes(dayInterval, {
      alignment,
      durationMinutes: 60,
      maxCount: 2,
      filter: (interval) => interval.start.getUTCHours() % 2 === 0,
    });
    // Without the filter, a maxCount of 2 would stop at 1am and return an unusable value
    expect(slots.map((slot) => slot.start.toISOString())).toEqual([
      '2025-12-01T00:00:00.000Z',
      '2025-12-01T02:00:00.000Z',
    ]);
  });

  test('returns empty when the filter rejects everything', () => {
    const slots = findAlignedSlotTimes(dayInterval, {
      alignment,
      durationMinutes: 60,
      maxCount: 2,
      filter: () => false,
    });
    expect(slots).toEqual([]);
  });
});
