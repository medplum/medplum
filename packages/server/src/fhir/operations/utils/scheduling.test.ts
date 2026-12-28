// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { createReference, DEFAULT_MAX_SEARCH_COUNT, generateId, SchedulingSlotCapacityURI } from '@medplum/core';
import type { HealthcareService, Practitioner, Project, Schedule, Slot } from '@medplum/fhirtypes';
import type { Interval } from '../../../util/date';
import { LayeredDict } from '../../../util/layereddict';
import { withPath } from '../../../util/withpath';
import { Repository } from '../../repo';
import type { AnchoredAlignment } from './alignment';
import { findAlignedSlotTimes, isAlignedToGrid } from './alignment';
import {
  applyExistingSlots,
  assertScheduleReference,
  availabilityStartAlignment,
  getSlotWriterRepo,
  intersectIntervals,
  intervalsExceedingCapacity,
  normalizeIntervals,
  pairWithOverlaps,
  removeAvailability,
  resolveAvailability,
  slotsOverlappingInterval,
} from './scheduling';
import type { SchedulingParameters } from './scheduling-parameters';

const project: Project = {
  resourceType: 'Project',
  id: generateId(),
};

const practitioner: Practitioner = {
  resourceType: 'Practitioner',
  id: generateId(),
  meta: { project: project.id },
};

const schedule: Schedule = {
  resourceType: 'Schedule',
  id: generateId(),
  meta: { project: project.id },
  actor: [createReference(practitioner)],
};

const service: WithId<HealthcareService> = {
  resourceType: 'HealthcareService',
  id: generateId(),
  meta: { project: project.id },
};

describe('resolveAvailability', () => {
  const layered = (sp: SchedulingParameters): LayeredDict<SchedulingParameters> =>
    LayeredDict.from(withPath(sp, 'test'));

  test('having multiple days and times', async () => {
    const schedulingParameters = layered({
      availability: [
        {
          dayOfWeek: ['mon', 'wed', 'thu'],
          availableStartTime: '09:30:00',
          availableEndTime: '12:30:00',
        },
        {
          dayOfWeek: ['mon', 'wed', 'thu'],
          availableStartTime: '13:15:00',
          availableEndTime: '16:15:00',
        },
      ],
      duration: 20,
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'America/New_York',
      alignmentAnchor: 'midnight',
      service: createReference(service),
      slotCapacity: 1,
    });

    const range = {
      start: new Date('2025-11-30T00:00:00.000-05:00'), // Start of Oct 30
      end: new Date('2025-12-03T23:59:59.999-05:00'), // End of Dec 3
    };
    expect(resolveAvailability(schedulingParameters, range, 'America/New_York')).toEqual([
      // Mon Dec 1: 9:30am ET - 12:30pm ET
      { start: new Date('2025-12-01T14:30:00.000Z'), end: new Date('2025-12-01T17:30:00.000Z') },
      // Mon Dec 1: 1:15pm ET - 4:15pm ET
      { start: new Date('2025-12-01T18:15:00.000Z'), end: new Date('2025-12-01T21:15:00.000Z') },
      // Wed Dec 3: 9:30am ET - 12:30pm ET
      { start: new Date('2025-12-03T14:30:00.000Z'), end: new Date('2025-12-03T17:30:00.000Z') },
      // Wed Dec 3: 1:15pm ET - 4:15pm ET
      { start: new Date('2025-12-03T18:15:00.000Z'), end: new Date('2025-12-03T21:15:00.000Z') },
    ]);
  });

  test('for an availability entry crossing midnight', () => {
    const schedulingParameters = layered({
      availability: [
        {
          dayOfWeek: ['mon'],
          availableStartTime: '15:20:00',
          availableEndTime: '01:20:00',
        },
      ],
      duration: 20,
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'America/New_York',
      alignmentAnchor: 'midnight',
      service: createReference(service),
      slotCapacity: 1,
    });

    const range = {
      start: new Date('2025-11-30T00:00:00.000-05:00'), // Start of Oct 30
      end: new Date('2025-12-03T23:59:59.999-05:00'), // End of Dec 3
    };

    expect(resolveAvailability(schedulingParameters, range, 'America/New_York')).toEqual([
      // Mon Dec 1, 3:20pm ET - Tue Dec 2, 1:20am ET
      { start: new Date('2025-12-01T20:20:00.000Z'), end: new Date('2025-12-02T06:20:00.000Z') },
    ]);

    // A range starting after midnight still includes the hours carried over from Monday
    const tuesday = {
      start: new Date('2025-12-02T00:00:00.000-05:00'),
      end: new Date('2025-12-03T00:00:00.000-05:00'),
    };
    expect(resolveAvailability(schedulingParameters, tuesday, 'America/New_York')).toEqual([
      // Tue Dec 2, 12am ET - 1:20am ET
      { start: new Date('2025-12-02T05:00:00.000Z'), end: new Date('2025-12-02T06:20:00.000Z') },
    ]);
  });

  test('all day availability', () => {
    const schedulingParameters = layered({
      availability: [
        {
          dayOfWeek: ['mon', 'tue'],
          availableStartTime: '00:00:00',
          availableEndTime: '00:00:00',
        },
      ],
      duration: 20,
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'America/New_York',
      alignmentAnchor: 'midnight',
      service: createReference(service),
      slotCapacity: 1,
    });

    const range = {
      start: new Date('2025-11-30T00:00:00.000-05:00'), // Start of Oct 30
      end: new Date('2025-12-03T23:59:59.999-05:00'), // End of Dec 3
    };

    expect(resolveAvailability(schedulingParameters, range, 'America/New_York')).toEqual([
      // Mon Dec 1, 00:00 ET - Wed Dec 2, 00:00 ET
      { start: new Date('2025-12-01T05:00:00.000Z'), end: new Date('2025-12-02T05:00:00.000Z') },
      // Mon Dec 2, 00:00 ET - Wed Dec 3, 00:00 ET
      { start: new Date('2025-12-02T05:00:00.000Z'), end: new Date('2025-12-03T05:00:00.000Z') },
    ]);
  });

  test('availabilities crossing the start of the query range are clamped', () => {
    const schedulingParameters = layered({
      availability: [
        {
          dayOfWeek: ['tue'],
          availableStartTime: '10:00:00',
          availableEndTime: '16:00:00',
        },
      ],
      duration: 20,
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'America/New_York',
      alignmentAnchor: 'midnight',
      service: createReference(service),
      slotCapacity: 1,
    });

    const range = {
      start: new Date('2025-12-02T12:00:00.000-05:00'), // Tue Oct 2, noon ET
      end: new Date('2025-12-02T22:00:00.000-05:00'), // Tue Oct 2, 10pm ET
    };

    expect(resolveAvailability(schedulingParameters, range, 'America/New_York')).toEqual([
      // Tue Dec 2, 12:00pm ET - Tue Dec 2, 4:00pm ET
      { start: new Date('2025-12-02T17:00:00.000Z'), end: new Date('2025-12-02T21:00:00.000Z') },
    ]);
  });

  test('availabilities crossing the end of the query range are clamped', () => {
    const schedulingParameters = layered({
      availability: [
        {
          dayOfWeek: ['tue'],
          availableStartTime: '10:00:00',
          availableEndTime: '16:00:00',
        },
      ],
      duration: 20,
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'America/New_York',
      alignmentAnchor: 'midnight',
      service: createReference(service),
      slotCapacity: 1,
    });

    const range = {
      start: new Date('2025-12-02T04:00:00.000-05:00'), // Tue Oct 2, 4am ET
      end: new Date('2025-12-02T14:30:00.000-05:00'), // Tue Oct 2, 2:30pm ET
    };

    expect(resolveAvailability(schedulingParameters, range, 'America/New_York')).toEqual([
      // Tue Dec 2, 10:00am ET - Tue Dec 2, 2:30pm ET
      { start: new Date('2025-12-02T15:00:00.000Z'), end: new Date('2025-12-02T19:30:00.000Z') },
    ]);
  });

  // regression test for https://github.com/medplum/medplum/issues/8417
  test('when the request starts early in a UTC day', () => {
    const schedulingParameters = layered({
      availability: [
        {
          dayOfWeek: ['tue', 'wed', 'thu'],
          availableStartTime: '20:00:00',
          availableEndTime: '02:00:00',
        },
      ],
      duration: 60,
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'America/New_York',
      alignmentAnchor: 'midnight',
      service: createReference(service),
      slotCapacity: 1,
    });

    const range = {
      start: new Date('2026-01-14T19:00:00.000-05:00'), // Wed Jan 14, 7pm ET (which is Jan 15, 12am UTC)
      end: new Date('2026-01-15T05:00:00.000-05:00'), // Thu, Jan 15 5am ET
    };

    expect(resolveAvailability(schedulingParameters, range, 'America/New_York')).toEqual([
      // Wed Jan 14 20:00 ET - Thu Jan 15, 2:00am ET
      { start: new Date('2026-01-15T01:00:00.000Z'), end: new Date('2026-01-15T07:00:00.000Z') },
    ]);
  });

  test('on days with DST transitions', () => {
    const schedulingParameters = layered({
      availability: [
        {
          dayOfWeek: ['sun'],
          availableStartTime: '10:00:00',
          availableEndTime: '16:00:00',
        },
      ],
      duration: 20,
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'America/New_York',
      alignmentAnchor: 'midnight',
      service: createReference(service),
      slotCapacity: 1,
    });

    // NY has a DST "spring forward" on March 8 2026
    const springRange = {
      start: new Date('2026-03-08T09:00:00.000-04:00'), // Sun Mar 8, 9am EDT
      end: new Date('2026-03-08T22:00:00.000-04:00'), // Sun Mar 8, 10pm EDT
    };

    expect(resolveAvailability(schedulingParameters, springRange, 'America/New_York')).toEqual([
      { start: new Date('2026-03-08T14:00:00.000Z'), end: new Date('2026-03-08T20:00:00.000Z') },
    ]);

    // NY has a DST "fall back" on Nov 2 2025
    const fallRange = {
      start: new Date('2025-11-02T09:00:00.000-05:00'), // Sun Nov 2, 9am EST
      end: new Date('2025-11-02T22:00:00.000-05:00'), // Sun Nov 2, 10pm EST
    };

    expect(resolveAvailability(schedulingParameters, fallRange, 'America/New_York')).toEqual([
      { start: new Date('2025-11-02T15:00:00.000Z'), end: new Date('2025-11-02T21:00:00.000Z') },
    ]);
  });

  test('availability spanning a DST change', () => {
    const schedulingParameters = layered({
      availability: [
        {
          dayOfWeek: ['sun'],
          availableStartTime: '00:30:00',
          availableEndTime: '06:30:00',
        },
      ],
      duration: 20,
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'America/New_York',
      alignmentAnchor: 'midnight',
      service: createReference(service),
      slotCapacity: 1,
    });

    // NY has a DST "spring forward" on March 8 2026
    const range = {
      start: new Date('2026-03-08T00:00:00.000-05:00'), // Sun Mar 8, 12am EST
      end: new Date('2026-03-08T08:00:00.000-04:00'), // Sun Mar 8, 8am EDT
    };

    // Local-time window 00:30–06:30: on a spring-forward day the window is 5 real hours
    // (one hour skipped), ending at 06:30 EDT = 10:30Z
    expect(resolveAvailability(schedulingParameters, range, 'America/New_York')).toEqual([
      { start: new Date('2026-03-08T05:30:00.000Z'), end: new Date('2026-03-08T10:30:00.000Z') },
    ]);

    // NY has a DST "fall back" on Nov 2 2025
    const range2 = {
      start: new Date('2025-11-02T00:00:00.000-04:00'), // Sun Nov 2, 12am EDT
      end: new Date('2025-11-02T08:00:00.000-05:00'), // Sun Nov 2, 8am EST
    };

    // Local-time window 00:30–06:30: on a fall-back day the window is 7 real hours
    // (one hour repeated), ending at 06:30 EST = 11:30Z
    expect(resolveAvailability(schedulingParameters, range2, 'America/New_York')).toEqual([
      { start: new Date('2025-11-02T04:30:00.000Z'), end: new Date('2025-11-02T11:30:00.000Z') },
    ]);
  });

  test('availability on an ambiguous DST fall back time chooses the earlier option', () => {
    const schedulingParameters = layered({
      availability: [
        {
          dayOfWeek: ['sun'],
          availableStartTime: '01:30:00',
          availableEndTime: '06:30:00',
        },
      ],
      duration: 20,
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'America/New_York',
      alignmentAnchor: 'midnight',
      service: createReference(service),
      slotCapacity: 1,
    });

    // NY has a DST "fall back" on Nov 2 2025: 1:30am: happens twice
    const range = {
      start: new Date('2025-11-02T00:00:00.000-04:00'), // Sun Nov 2, 12am EDT
      end: new Date('2025-11-02T10:00:00.000-05:00'), // Sun Nov 2, 10am EST
    };

    // 1:30am is ambiguous; Temporal picks the earlier (EDT) occurrence = 05:30Z.
    // Window ends at 06:30 EST = 11:30Z.
    expect(resolveAvailability(schedulingParameters, range, 'America/New_York')).toEqual([
      { start: new Date('2025-11-02T05:30:00.000Z'), end: new Date('2025-11-02T11:30:00.000Z') },
    ]);
  });

  test('availability on an ambiguous DST spring forward time starts late', () => {
    const schedulingParameters = layered({
      availability: [
        {
          dayOfWeek: ['sun'],
          availableStartTime: '02:30:00',
          availableEndTime: '09:30:00',
        },
      ],
      duration: 20,
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'America/New_York',
      alignmentAnchor: 'midnight',
      service: createReference(service),
      slotCapacity: 1,
    });

    // NY has a DST "spring forward" on March 8 2026; 2:30am never happens
    const range = {
      start: new Date('2026-03-08T00:00:00.000-05:00'), // Sun Mar 8, 12am EST
      end: new Date('2026-03-08T10:00:00.000-04:00'), // Sun Mar 8, 10am EDT
    };

    // 2:30am is skipped; Temporal advances to 03:30 EDT = 07:30Z. Window ends at 09:30 EDT = 13:30Z.
    expect(resolveAvailability(schedulingParameters, range, 'America/New_York')).toEqual([
      { start: new Date('2026-03-08T07:30:00.000Z'), end: new Date('2026-03-08T13:30:00.000Z') },
    ]);
  });

  // https://github.com/medplum/medplum/issues/11657
  test('availability a spring forward pushes to open at or after its close has none that day', () => {
    // NY skips 02:00-03:00 on Sunday March 8 2026.
    const range = {
      start: new Date('2026-03-08T00:00:00.000-05:00'), // Sun Mar 8, 12am EST
      end: new Date('2026-03-10T00:00:00.000-04:00'), // Tue Mar 10, 12am EDT
    };

    // As RFC 5545 reads a time the clocks skip, 2am is 3am EDT, but 3am does happen and stays put,
    // so these hours open and close at the same instant, and have no availability.
    const opensAtClose = layered({
      availability: [
        {
          dayOfWeek: ['sun'],
          availableStartTime: '02:00:00',
          availableEndTime: '03:00:00',
        },
      ],
      duration: 20,
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'America/New_York',
      alignmentAnchor: 'midnight',
      service: createReference(service),
      slotCapacity: 1,
    });

    expect(resolveAvailability(opensAtClose, range, 'America/New_York')).toEqual([]);

    // Likewise, 2:30am is 3:30am EDT, but 3:15am stays put, so these hours close before they open.
    const opensAfterClose = layered({
      availability: [
        {
          dayOfWeek: ['sun'],
          availableStartTime: '02:30:00',
          availableEndTime: '03:15:00',
        },
      ],
      duration: 20,
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'America/New_York',
      alignmentAnchor: 'midnight',
      service: createReference(service),
      slotCapacity: 1,
    });

    expect(resolveAvailability(opensAfterClose, range, 'America/New_York')).toEqual([]);
  });

  // This test pins down a reading of RFC 5545. On the day the clocks spring forward, times from
  // 02:00 up to 03:00 don't exist in US Eastern Time, so each one is moved forward by the skipped
  // hour.
  //
  // This is counter-intuitive compared with the test above: there the closing time, 03:00, does
  // exist, so it isn't moved, and that window ends up empty.
  test('availability wholly inside an hour a spring forward skips moves an hour later', () => {
    const schedulingParameters = layered({
      availability: [
        {
          dayOfWeek: ['sun'],
          availableStartTime: '02:00:00',
          availableEndTime: '02:30:00',
        },
      ],
      duration: 20,
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'America/New_York',
      alignmentAnchor: 'midnight',
      service: createReference(service),
      slotCapacity: 1,
    });

    // NY skips 02:00-03:00 on Sunday March 8 2026. Both of these hours' times are skipped, so under
    // RFC 5545 both move an hour later, to 03:00-03:30 EDT.
    const range = {
      start: new Date('2026-03-08T00:00:00.000-05:00'), // Sun Mar 8, 12am EST
      end: new Date('2026-03-08T12:00:00.000-04:00'), // Sun Mar 8, 12pm EDT
    };

    expect(resolveAvailability(schedulingParameters, range, 'America/New_York')).toEqual([
      { start: new Date('2026-03-08T07:00:00.000Z'), end: new Date('2026-03-08T07:30:00.000Z') },
    ]);
  });

  test('availability closing in an hour a spring forward skips closes an hour later', () => {
    const schedulingParameters = layered({
      availability: [
        { dayOfWeek: ['sat'], availableStartTime: '22:00:00', availableEndTime: '02:30:00' },
        { dayOfWeek: ['sun'], availableStartTime: '01:30:00', availableEndTime: '02:30:00' },
      ],
      duration: 20,
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'America/New_York',
      alignmentAnchor: 'midnight',
      service: createReference(service),
      slotCapacity: 1,
    });

    // NY skips 02:00-03:00 on Sunday March 8 2026. As RFC 5545 reads a skipped time, 2:30am is
    // 3:30am EDT, so both close then: as long after they open as on any other day.
    const range = {
      start: new Date('2026-03-07T12:00:00.000-05:00'), // Sat Mar 7, 12pm EST
      end: new Date('2026-03-08T12:00:00.000-04:00'), // Sun Mar 8, 12pm EDT
    };

    expect(resolveAvailability(schedulingParameters, range, 'America/New_York')).toEqual([
      { start: new Date('2026-03-08T03:00:00.000Z'), end: new Date('2026-03-08T07:30:00.000Z') },
      { start: new Date('2026-03-08T06:30:00.000Z'), end: new Date('2026-03-08T07:30:00.000Z') },
    ]);
  });

  test('all day availability on a day a spring forward skips midnight', () => {
    const schedulingParameters = layered({
      availability: [
        {
          dayOfWeek: ['sun'],
          availableStartTime: '00:00:00',
          availableEndTime: '00:00:00',
        },
      ],
      duration: 20,
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'America/Santiago',
      alignmentAnchor: 'midnight',
      service: createReference(service),
      slotCapacity: 1,
    });

    // Santiago skips midnight on Sunday September 6 2026, so the day starts at 01:00. All day
    // hours still cover the day, from its first instant to midnight on Monday: 23 hours. The range
    // starts on Saturday, so the 01:00 start comes from the hours, not from the range.
    const range = {
      start: new Date('2026-09-05T00:00:00.000-04:00'), // Sat Sep 5, 12am
      end: new Date('2026-09-08T00:00:00.000-03:00'), // Tue Sep 8, 12am
    };

    expect(resolveAvailability(schedulingParameters, range, 'America/Santiago')).toEqual([
      { start: new Date('2026-09-06T04:00:00.000Z'), end: new Date('2026-09-07T03:00:00.000Z') },
    ]);
  });
});

describe('intersectIntervals', () => {
  test('returns the intersection of two overlapping intervals', () => {
    const left = { start: new Date('2025-12-01'), end: new Date('2025-12-10') };
    const right = { start: new Date('2025-12-05'), end: new Date('2025-12-15') };
    expect(intersectIntervals(left, right)).toEqual({ start: new Date('2025-12-05'), end: new Date('2025-12-10') });
  });

  test('returns the inner interval when one contains the other', () => {
    const outer = { start: new Date('2025-12-01'), end: new Date('2025-12-31') };
    const inner = { start: new Date('2025-12-10'), end: new Date('2025-12-20') };
    expect(intersectIntervals(outer, inner)).toEqual(inner);
    expect(intersectIntervals(inner, outer)).toEqual(inner);
  });

  test('returns the interval itself when two identical intervals are intersected', () => {
    const interval = { start: new Date('2025-12-01'), end: new Date('2025-12-10') };
    expect(intersectIntervals(interval, { ...interval })).toEqual(interval);
  });

  test('returns undefined for non-overlapping intervals', () => {
    const left = { start: new Date('2025-12-01'), end: new Date('2025-12-10') };
    const right = { start: new Date('2025-12-15'), end: new Date('2025-12-20') };
    expect(intersectIntervals(left, right)).toBeUndefined();
  });

  test('returns undefined for adjacent intervals (touching at a single point)', () => {
    const left = { start: new Date('2025-12-01'), end: new Date('2025-12-10') };
    const right = { start: new Date('2025-12-10'), end: new Date('2025-12-20') };
    expect(intersectIntervals(left, right)).toBeUndefined();
  });
});

describe('normalizeIntervals', () => {
  test('returns an empty array unchanged', () => {
    expect(normalizeIntervals([])).toEqual([]);
  });

  test('returns a single interval unchanged', () => {
    const interval = { start: new Date('2025-12-01'), end: new Date('2025-12-02') };
    expect(normalizeIntervals([interval])).toEqual([interval]);
  });

  test('does not merge non-overlapping, non-adjacent intervals', () => {
    const intervals = [
      { start: new Date('2025-12-01'), end: new Date('2025-12-02') },
      { start: new Date('2025-12-05'), end: new Date('2025-12-06') },
    ];
    expect(normalizeIntervals(intervals)).toEqual(intervals);
  });

  test('it sorts the input intervals', () => {
    const intervals = [
      { start: new Date('2025-12-03'), end: new Date('2025-12-04') },
      { start: new Date('2025-12-01'), end: new Date('2025-12-02') },
      { start: new Date('2025-12-05'), end: new Date('2025-12-06') },
    ];

    expect(normalizeIntervals(intervals)).toEqual([
      { start: new Date('2025-12-01'), end: new Date('2025-12-02') },
      { start: new Date('2025-12-03'), end: new Date('2025-12-04') },
      { start: new Date('2025-12-05'), end: new Date('2025-12-06') },
    ]);
  });

  test('it merges overlapping intervals', () => {
    const intervals = [
      { start: new Date('2025-12-01'), end: new Date('2025-12-08') },
      { start: new Date('2025-12-03'), end: new Date('2025-12-04') },
      { start: new Date('2025-12-07'), end: new Date('2025-12-09') },
    ];

    expect(normalizeIntervals(intervals)).toEqual([{ start: new Date('2025-12-01'), end: new Date('2025-12-09') }]);
  });

  test('it merges intervals that share an endpoint', () => {
    const intervals = [
      { start: new Date('2025-12-01'), end: new Date('2025-12-03') },
      { start: new Date('2025-12-03'), end: new Date('2025-12-04') },
    ];

    expect(normalizeIntervals(intervals)).toEqual([{ start: new Date('2025-12-01'), end: new Date('2025-12-04') }]);
  });
});

describe('removeAvailability', () => {
  test('no blocks returns all the availability', () => {
    const availability = [
      { start: new Date('2025-12-01'), end: new Date('2025-12-02') },
      { start: new Date('2025-12-03'), end: new Date('2025-12-04') },
      { start: new Date('2025-12-05'), end: new Date('2025-12-06') },
    ];

    expect(removeAvailability(availability, [])).toEqual(availability);
  });

  test('empty availability returns an empty result', () => {
    const blocks = [{ start: new Date('2025-12-02T10:00:00Z'), end: new Date('2025-12-02T14:00:00Z') }];
    expect(removeAvailability([], blocks)).toEqual([]);
  });

  test('no blocks overlapping returns all the availability', () => {
    const availability = [
      { start: new Date('2025-12-01'), end: new Date('2025-12-02') },
      { start: new Date('2025-12-03'), end: new Date('2025-12-04') },
      { start: new Date('2025-12-05'), end: new Date('2025-12-06') },
    ];

    const blocks = [{ start: new Date('2025-12-02T10:00:00Z'), end: new Date('2025-12-02T14:00:00Z') }];
    expect(removeAvailability(availability, blocks)).toEqual(availability);
  });

  test('Blocks in the middle of an availability window split it', () => {
    const availability = [{ start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-02T00:00:00Z') }];

    const blocks = [
      { start: new Date('2025-12-01T02:00:00Z'), end: new Date('2025-12-01T03:00:00Z') },
      { start: new Date('2025-12-01T06:00:00Z'), end: new Date('2025-12-01T09:00:00Z') },
      { start: new Date('2025-12-01T12:00:00Z'), end: new Date('2025-12-01T15:00:00Z') },
    ];
    expect(removeAvailability(availability, blocks)).toEqual([
      { start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-01T02:00:00Z') },
      { start: new Date('2025-12-01T03:00:00Z'), end: new Date('2025-12-01T06:00:00Z') },
      { start: new Date('2025-12-01T09:00:00Z'), end: new Date('2025-12-01T12:00:00Z') },
      { start: new Date('2025-12-01T15:00:00Z'), end: new Date('2025-12-02T00:00:00Z') },
    ]);
  });

  test('Blocks partially covering an availability window truncate it', () => {
    const availability = [{ start: new Date('2025-12-01T00:00:00Z'), end: new Date('2025-12-02T00:00:00Z') }];

    const blocks = [
      { start: new Date('2025-11-30T23:00:00Z'), end: new Date('2025-12-01T03:00:00Z') },
      { start: new Date('2025-12-01T23:00:00Z'), end: new Date('2025-12-02T03:00:00Z') },
    ];
    expect(removeAvailability(availability, blocks)).toEqual([
      { start: new Date('2025-12-01T03:00:00Z'), end: new Date('2025-12-01T23:00:00Z') },
    ]);
  });

  test('Exact overlaps remove matching availability intervals', () => {
    const availability = [
      { start: new Date('2025-12-01'), end: new Date('2025-12-02') },
      { start: new Date('2025-12-03'), end: new Date('2025-12-04') },
      { start: new Date('2025-12-05'), end: new Date('2025-12-06') },
    ];

    const blocks = [{ start: new Date('2025-12-03'), end: new Date('2025-12-04') }];
    expect(removeAvailability(availability, blocks)).toEqual([
      { start: new Date('2025-12-01'), end: new Date('2025-12-02') },
      { start: new Date('2025-12-05'), end: new Date('2025-12-06') },
    ]);
  });

  test('block spanning multiple availability windows apply to all of them', () => {
    const availability = [
      { start: new Date('2025-12-01'), end: new Date('2025-12-03') },
      { start: new Date('2025-12-04'), end: new Date('2025-12-05') },
      { start: new Date('2025-12-06'), end: new Date('2025-12-08') },
    ];
    const blocks = [{ start: new Date('2025-12-02'), end: new Date('2025-12-07') }];
    expect(removeAvailability(availability, blocks)).toEqual([
      { start: new Date('2025-12-01'), end: new Date('2025-12-02') }, // first interval gets end cut off
      // second interval blocked entirely
      { start: new Date('2025-12-07'), end: new Date('2025-12-08') }, // third interval gets front cut
    ]);
  });

  test('many small availability windows within one large block', () => {
    const availability = [
      { start: new Date('2025-12-01T10:00:00Z'), end: new Date('2025-12-01T10:15:00Z') },
      { start: new Date('2025-12-01T10:30:00Z'), end: new Date('2025-12-01T10:45:00Z') },
      { start: new Date('2025-12-01T11:00:00Z'), end: new Date('2025-12-01T11:15:00Z') },
      { start: new Date('2025-12-01T11:30:00Z'), end: new Date('2025-12-01T11:45:00Z') },
    ];
    const blocks = [{ start: new Date('2025-12-01T09:00:00Z'), end: new Date('2025-12-01T12:00:00Z') }];
    expect(removeAvailability(availability, blocks)).toEqual([]);
  });
});

describe('slotsOverlappingInterval', () => {
  test('throws when a full page of DEFAULT_MAX_SEARCH_COUNT slots is returned', async () => {
    const mockSlot: Slot = {
      resourceType: 'Slot',
      status: 'busy',
      start: '2025-12-01T10:00:00Z',
      end: '2025-12-01T11:00:00Z',
      schedule: { reference: `Schedule/${schedule.id}` },
    };
    const fullPage = Array.from({ length: DEFAULT_MAX_SEARCH_COUNT }, () => mockSlot);
    const mockRepo = {
      searchResources: async () => fullPage,
    } as unknown as Repository;

    await expect(
      slotsOverlappingInterval(mockRepo, [schedule as WithId<Schedule>], {
        start: new Date('2025-12-01'),
        end: new Date('2025-12-31'),
      })
    ).rejects.toThrow('Too many slots found in range');
  });
});

describe('pairWithOverlaps', () => {
  test('returns an empty result when listA is empty', () => {
    const listB = [{ start: new Date('2025-12-01'), end: new Date('2025-12-02') }];
    expect(pairWithOverlaps([], listB)).toEqual([]);
  });

  test('pairs each listA interval with an empty overlaps list when listB is empty', () => {
    const a1 = { start: new Date('2025-12-01'), end: new Date('2025-12-10') };
    expect(pairWithOverlaps([a1], [])).toEqual([[a1, []]]);
  });

  test('pairs an interval with its overlapping interval from listB', () => {
    const a1 = { start: new Date('2025-12-01'), end: new Date('2025-12-10') };
    const b1 = { start: new Date('2025-12-03'), end: new Date('2025-12-05') };
    expect(pairWithOverlaps([a1], [b1])).toEqual([[a1, [b1]]]);
  });

  test('returns an empty overlaps list when no listB interval overlaps', () => {
    const a1 = { start: new Date('2025-12-01'), end: new Date('2025-12-05') };
    const b1 = { start: new Date('2025-12-10'), end: new Date('2025-12-15') };
    expect(pairWithOverlaps([a1], [b1])).toEqual([[a1, []]]);
  });

  test('a listB interval spanning multiple listA intervals appears in each relevant pair', () => {
    const a1 = { start: new Date('2025-12-01'), end: new Date('2025-12-05') };
    const a2 = { start: new Date('2025-12-10'), end: new Date('2025-12-15') };
    const b1 = { start: new Date('2025-12-03'), end: new Date('2025-12-12') };
    expect(pairWithOverlaps([a1, a2], [b1])).toEqual([
      [a1, [b1]],
      [a2, [b1]],
    ]);
  });

  test('correctly pairs multiple listA intervals with distinct listB intervals', () => {
    const a1 = { start: new Date('2025-12-01'), end: new Date('2025-12-10') };
    const a2 = { start: new Date('2025-12-20'), end: new Date('2025-12-31') };
    const b1 = { start: new Date('2025-12-03'), end: new Date('2025-12-07') };
    const b2 = { start: new Date('2025-12-22'), end: new Date('2025-12-28') };
    expect(pairWithOverlaps([a1, a2], [b1, b2])).toEqual([
      [a1, [b1]],
      [a2, [b2]],
    ]);
  });
});

function makeSlots(
  schedule: Schedule,
  intervals: Interval[],
  status: Slot['status'] = 'busy',
  serviceType?: Slot['serviceType'],
  slotCapacity?: number
): Slot[] {
  return intervals.map((interval) => ({
    resourceType: 'Slot',
    schedule: { reference: `Schedule/${schedule.id}` },
    status,
    start: interval.start.toISOString(),
    end: interval.end.toISOString(),
    serviceType,
    // `slotCapacity` extension is omitted when it is the default (`1`, representing no overbooking allowed)
    ...(slotCapacity !== undefined && slotCapacity > 1
      ? { extension: [{ url: SchedulingSlotCapacityURI, valuePositiveInt: slotCapacity }] }
      : {}),
  }));
}

describe('intervalsExceedingCapacity', () => {
  const f = (hour: number): string => `2025-12-01T${String(hour).padStart(2, '0')}:00:00Z`;
  const iv = (startHour: number, endHour: number): Interval => ({
    start: new Date(f(startHour)),
    end: new Date(f(endHour)),
  });
  const bk = (startHour: number, endHour: number, capacity: number): Slot => ({
    resourceType: 'Slot',
    status: 'busy',
    schedule: { reference: `Schedule/${schedule.id}` },
    start: f(startHour),
    end: f(endHour),
    ...(capacity > 1 ? { extension: [{ url: SchedulingSlotCapacityURI, valuePositiveInt: capacity }] } : {}),
  });

  test('throws when candidateCapacity is below 1', () => {
    expect(() => intervalsExceedingCapacity([], 0)).toThrow('Invalid capacity');
  });

  test('no bookings blocks nothing', () => {
    expect(intervalsExceedingCapacity([], 2)).toEqual([]);
  });

  test('candidate capacity 1 blocks the union regardless of slot capacities', () => {
    expect(intervalsExceedingCapacity([bk(0, 10, 5), bk(5, 15, 5)], 1)).toEqual([iv(0, 15)]);
  });

  test('a capacity-1 booking blocks a capacity-2 candidate (cross-service exclusivity)', () => {
    expect(intervalsExceedingCapacity([bk(0, 10, 1)], 2)).toEqual([iv(0, 10)]);
  });

  test('a lone capacity-2 booking does not block a capacity-2 candidate', () => {
    expect(intervalsExceedingCapacity([bk(0, 10, 2)], 2)).toEqual([]);
  });

  test('two capacity-2 bookings block only their overlap for a capacity-2 candidate', () => {
    expect(intervalsExceedingCapacity([bk(0, 10, 2), bk(5, 15, 2)], 2)).toEqual([iv(5, 10)]);
  });

  test('the strictest overlapping capacity wins', () => {
    // A capacity-1 booking punched into a capacity-3 region blocks a capacity-3 candidate there.
    expect(intervalsExceedingCapacity([bk(0, 10, 3), bk(4, 6, 1)], 3)).toEqual([iv(4, 6)]);
  });

  test('order independence: the capacity-1 booking blocks regardless of insertion order', () => {
    expect(intervalsExceedingCapacity([bk(2, 8, 2), bk(0, 10, 1)], 2)).toEqual([iv(0, 10)]);
  });

  test('adjacent bookings do not create phantom overlap at the shared boundary', () => {
    // Half-open: the first ends exactly where the second starts, so the instant
    // they share is never covered by both.
    expect(intervalsExceedingCapacity([bk(0, 10, 2), bk(10, 20, 2)], 2)).toEqual([]);
  });

  test('staircase overlaps: capacity 2 spans the middle, capacity 3 the innermost', () => {
    const bookings = [bk(0, 6, 3), bk(2, 8, 3), bk(4, 10, 3)];
    expect(intervalsExceedingCapacity(bookings, 2)).toEqual([iv(2, 8)]);
    expect(intervalsExceedingCapacity(bookings, 3)).toEqual([iv(4, 6)]);
  });

  test('a gap splits the blocked region into two intervals', () => {
    // Two double-booked cores (2–4 and 6–8) separated by a single-booked gap.
    const bookings = [bk(0, 4, 2), bk(2, 4, 2), bk(6, 10, 2), bk(6, 8, 2)];
    expect(intervalsExceedingCapacity(bookings, 2)).toEqual([iv(2, 4), iv(6, 8)]);
  });

  // The intention of this test is to prevent hard failures like an infinite loop
  // stemming from NaN values coming from these datetimes; this handling may change
  // in the future to more gracefully handle this case.
  test('it emits an error when a slot is using a leap second as a boundary', () => {
    const slot: Slot = {
      resourceType: 'Slot',
      start: '2016-12-31T23:00:00.000Z',
      end: '2016-12-31T23:59:60.000Z', // A leap second
      status: 'busy',
      schedule: { reference: 'Schedule/fake' },
    };

    expect(() => intervalsExceedingCapacity([slot], 2)).toThrow();

    // slotCapacity=1 has a special case implementation, test it too.
    expect(() => intervalsExceedingCapacity([slot], 1)).toThrow();
  });

  test(`it emits an error when Slot.end < Slot.start`, () => {
    const slot: Slot = {
      resourceType: 'Slot',
      start: '2026-10-03T14:00:00.000Z',
      end: '2026-10-03T12:00:00.000Z',
      status: 'busy',
      schedule: { reference: 'Schedule/fake' },
    };
    expect(() => intervalsExceedingCapacity([slot], 2)).toThrow();

    // slotCapacity=1 has a special case implementation, test it too.
    expect(() => intervalsExceedingCapacity([slot], 1)).toThrow();
  });
});

describe('applyExistingSlots', () => {
  test('with no availability or free slots', () => {
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    expect(applyExistingSlots({ availability: [], slots: [], range })).toEqual([]);
  });

  test('returns the input availability when no slot overrides exist', () => {
    const availability = [
      { start: new Date('2025-12-01'), end: new Date('2025-12-02') },
      { start: new Date('2025-12-03'), end: new Date('2025-12-04') },
      { start: new Date('2025-12-05'), end: new Date('2025-12-06') },
    ];
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    expect(applyExistingSlots({ availability, slots: [], range })).toEqual(availability);
  });

  test('returns free slots as available time', () => {
    const freeIntervals = [{ start: new Date('2025-12-01T10:00:00.000Z'), end: new Date('2025-12-01T14:00:00.000Z') }];
    const slots = makeSlots(schedule, freeIntervals, 'free');
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    expect(applyExistingSlots({ availability: [], slots, range })).toEqual(freeIntervals);
  });

  test('free slots wider than the queried range are truncated', () => {
    const freeIntervals = [{ start: new Date('2025-12-01'), end: new Date('2025-12-07') }];
    const slots = makeSlots(schedule, freeIntervals, 'free');
    const range = { start: new Date('2025-12-02'), end: new Date('2025-12-04') };
    expect(applyExistingSlots({ availability: [], slots, range })).toEqual([range]);
  });

  test('it removes busy slots from the availability', () => {
    const availability = [
      { start: new Date('2025-12-01T12:00:00-05:00'), end: new Date('2025-12-01T16:00:00-05:00') },
      { start: new Date('2025-12-03T12:00:00-05:00'), end: new Date('2025-12-03T16:00:00-05:00') },
    ];
    const busyIntervals = [
      { start: new Date('2025-12-01T10:00:00-05:00'), end: new Date('2025-12-01T14:00:00-05:00') },
    ];
    const slots = makeSlots(schedule, busyIntervals, 'busy');
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    expect(applyExistingSlots({ availability, slots, range })).toEqual([
      { start: new Date('2025-12-01T14:00:00-05:00'), end: new Date('2025-12-01T16:00:00-05:00') },
      { start: new Date('2025-12-03T12:00:00-05:00'), end: new Date('2025-12-03T16:00:00-05:00') },
    ]);
  });

  test('it removes busy-unavailable slots from the availability', () => {
    const availability = [
      { start: new Date('2025-12-01T12:00:00-05:00'), end: new Date('2025-12-01T16:00:00-05:00') },
      { start: new Date('2025-12-03T12:00:00-05:00'), end: new Date('2025-12-03T16:00:00-05:00') },
    ];
    const busyUnavailableIntervals = [
      { start: new Date('2025-12-01T10:00:00-05:00'), end: new Date('2025-12-01T14:00:00-05:00') },
    ];
    const slots = makeSlots(schedule, busyUnavailableIntervals, 'busy-unavailable');
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    expect(applyExistingSlots({ availability, slots, range })).toEqual([
      { start: new Date('2025-12-01T14:00:00-05:00'), end: new Date('2025-12-01T16:00:00-05:00') },
      { start: new Date('2025-12-03T12:00:00-05:00'), end: new Date('2025-12-03T16:00:00-05:00') },
    ]);
  });

  test('it removes busy-tentative slots from the availability', () => {
    const availability = [{ start: new Date('2025-12-01T12:00:00-05:00'), end: new Date('2025-12-01T16:00:00-05:00') }];
    const busyTentativeIntervals = [
      { start: new Date('2025-12-01T10:00:00-05:00'), end: new Date('2025-12-01T14:00:00-05:00') },
    ];
    const slots = makeSlots(schedule, busyTentativeIntervals, 'busy-tentative');
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    expect(applyExistingSlots({ availability, slots, range })).toEqual([
      { start: new Date('2025-12-01T14:00:00-05:00'), end: new Date('2025-12-01T16:00:00-05:00') },
    ]);
  });

  test('it ignores entered-in-error slots', () => {
    const availability = [{ start: new Date('2025-12-01T12:00:00-05:00'), end: new Date('2025-12-01T16:00:00-05:00') }];
    const enteredInErrorIntervals = [
      { start: new Date('2025-12-01T10:00:00-05:00'), end: new Date('2025-12-01T14:00:00-05:00') },
    ];
    const slots = makeSlots(schedule, enteredInErrorIntervals, 'entered-in-error');
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    expect(applyExistingSlots({ availability, slots, range })).toEqual([
      { start: new Date('2025-12-01T12:00:00-05:00'), end: new Date('2025-12-01T16:00:00-05:00') },
    ]);
  });

  test('busy slots override free slots', () => {
    const availability = [
      { start: new Date('2025-12-01T12:00:00-05:00'), end: new Date('2025-12-01T16:00:00-05:00') },
      { start: new Date('2025-12-03T12:00:00-05:00'), end: new Date('2025-12-03T16:00:00-05:00') },
    ];
    const busyIntervals = [
      { start: new Date('2025-12-01T10:00:00-05:00'), end: new Date('2025-12-01T14:00:00-05:00') },
    ];
    const freeIntervals = [
      { start: new Date('2025-12-01T10:00:00-05:00'), end: new Date('2025-12-01T14:00:00-05:00') },
    ];
    const busySlots = makeSlots(schedule, busyIntervals, 'busy');
    const freeSlots = makeSlots(schedule, freeIntervals, 'free');
    const slots = [...busySlots, ...freeSlots];
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    expect(applyExistingSlots({ availability, slots, range })).toEqual([
      { start: new Date('2025-12-01T14:00:00-05:00'), end: new Date('2025-12-01T16:00:00-05:00') },
      { start: new Date('2025-12-03T12:00:00-05:00'), end: new Date('2025-12-03T16:00:00-05:00') },
    ]);
  });

  test('free slots without service type match any requested service type', () => {
    const freeIntervals = [{ start: new Date('2025-12-01T10:00:00.000Z'), end: new Date('2025-12-01T14:00:00.000Z') }];
    const slots = makeSlots(schedule, freeIntervals, 'free'); // No serviceType
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    const serviceType = [{ coding: [{ system: 'http://example.com', code: 'office-visit' }] }];

    expect(applyExistingSlots({ availability: [], slots, range, serviceType })).toEqual(freeIntervals);
  });

  test('free slots with matching service type are included', () => {
    const serviceType = [{ coding: [{ system: 'http://example.com', code: 'office-visit' }] }];
    const freeIntervals = [{ start: new Date('2025-12-01T10:00:00.000Z'), end: new Date('2025-12-01T14:00:00.000Z') }];
    const slots = makeSlots(schedule, freeIntervals, 'free', serviceType);
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };

    expect(applyExistingSlots({ availability: [], slots, range, serviceType })).toEqual(freeIntervals);
  });

  test('free slots with non-matching service type are excluded', () => {
    const serviceType = [{ coding: [{ system: 'http://example.com', code: 'office-visit' }] }];
    const freeIntervals = [{ start: new Date('2025-12-01T10:00:00.000Z'), end: new Date('2025-12-01T14:00:00.000Z') }];
    const slotServiceType = [{ coding: [{ system: 'http://example.com', code: 'new-patient' }] }];
    const slots = makeSlots(schedule, freeIntervals, 'free', slotServiceType);
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };

    expect(applyExistingSlots({ availability: [], slots, range, serviceType })).toEqual([]);
  });

  test('free slots do not match when system matches but code differs', () => {
    const system = 'http://example.com';
    const serviceType = [{ coding: [{ system, code: 'checkup' }] }];
    const freeIntervals = [{ start: new Date('2025-12-01T10:00:00.000Z'), end: new Date('2025-12-01T14:00:00.000Z') }];
    const slotServiceType = [{ coding: [{ system, code: 'office-visit' }] }];
    const slots = makeSlots(schedule, freeIntervals, 'free', slotServiceType);
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    expect(applyExistingSlots({ availability: [], slots, range, serviceType })).toEqual([]);
  });

  test('free slots do not match when code matches but system differs', () => {
    const code = 'office-visit';
    const serviceType = [{ coding: [{ system: 'http://other.com', code }] }];
    const freeIntervals = [{ start: new Date('2025-12-01T10:00:00.000Z'), end: new Date('2025-12-01T14:00:00.000Z') }];
    const slotServiceType = [{ coding: [{ system: 'http://example.com', code }] }];
    const slots = makeSlots(schedule, freeIntervals, 'free', slotServiceType);
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };

    // Should not match because system differs
    expect(applyExistingSlots({ availability: [], slots, range, serviceType })).toEqual([]);
  });

  test('free slots with multiple service types match if any overlaps', () => {
    const freeIntervals = [{ start: new Date('2025-12-01T10:00:00.000Z'), end: new Date('2025-12-01T14:00:00.000Z') }];
    const slotServiceType = [
      { coding: [{ system: 'http://example.com', code: 'new-patient' }] },
      { coding: [{ system: 'http://example.com', code: 'office-visit' }] },
    ];
    const slots = makeSlots(schedule, freeIntervals, 'free', slotServiceType);
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    const serviceType = [{ coding: [{ system: 'http://example.com', code: 'office-visit' }] }];

    expect(applyExistingSlots({ availability: [], slots, range, serviceType })).toEqual(freeIntervals);
  });

  test('busy slots without service type block any requested service type', () => {
    const availability = [{ start: new Date('2025-12-01T10:00:00.000Z'), end: new Date('2025-12-01T14:00:00.000Z') }];
    const busyIntervals = [{ start: new Date('2025-12-01T10:00:00.000Z'), end: new Date('2025-12-01T14:00:00.000Z') }];
    const slots = makeSlots(schedule, busyIntervals, 'busy'); // No serviceType
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    const serviceType = [{ coding: [{ system: 'http://example.com', code: 'office-visit' }] }];

    expect(applyExistingSlots({ availability, slots, range, serviceType })).toEqual([]);
  });

  test('busy slots with matching service type are removed from availability', () => {
    const serviceType = [{ coding: [{ system: 'http://example.com', code: 'office-visit' }] }];
    const availability = [{ start: new Date('2025-12-01T10:00:00.000Z'), end: new Date('2025-12-01T14:00:00.000Z') }];
    const busyIntervals = [{ start: new Date('2025-12-01T10:00:00.000Z'), end: new Date('2025-12-01T12:00:00.000Z') }];
    const slots = makeSlots(schedule, busyIntervals, 'busy', serviceType);
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };

    expect(applyExistingSlots({ availability, slots, range, serviceType })).toEqual([
      { start: new Date('2025-12-01T12:00:00.000Z'), end: new Date('2025-12-01T14:00:00.000Z') },
    ]);
  });

  test('busy slots with non-matching service type do not block availability', () => {
    const serviceType = [{ coding: [{ system: 'http://example.com', code: 'office-visit' }] }];
    const slotServiceType = [{ coding: [{ system: 'http://example.com', code: 'new-patient' }] }];
    const availability = [{ start: new Date('2025-12-01T10:00:00.000Z'), end: new Date('2025-12-01T14:00:00.000Z') }];
    const busyIntervals = [{ start: new Date('2025-12-01T10:00:00.000Z'), end: new Date('2025-12-01T12:00:00.000Z') }];
    const slots = makeSlots(schedule, busyIntervals, 'busy', slotServiceType);
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };

    expect(applyExistingSlots({ availability, slots, range, serviceType })).toEqual(availability);
  });

  test('busy-unavailable slots with non-matching service type do not block availability', () => {
    const serviceType = [{ coding: [{ system: 'http://example.com', code: 'office-visit' }] }];
    const slotServiceType = [{ coding: [{ system: 'http://example.com', code: 'new-patient' }] }];
    const availability = [{ start: new Date('2025-12-01T10:00:00.000Z'), end: new Date('2025-12-01T14:00:00.000Z') }];
    const blockIntervals = [{ start: new Date('2025-12-01T10:00:00.000Z'), end: new Date('2025-12-01T14:00:00.000Z') }];
    const slots = makeSlots(schedule, blockIntervals, 'busy-unavailable', slotServiceType);
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };

    expect(applyExistingSlots({ availability, slots, range, serviceType })).toEqual(availability);
  });

  test('defaults to capacity 1: a single busy slot blocks the time', () => {
    const availability = [{ start: new Date('2025-12-01T09:00:00Z'), end: new Date('2025-12-01T12:00:00Z') }];
    const busy = [{ start: new Date('2025-12-01T09:00:00Z'), end: new Date('2025-12-01T10:00:00Z') }];
    const slots = makeSlots(schedule, busy, 'busy');
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    expect(applyExistingSlots({ availability, slots, range })).toEqual([
      { start: new Date('2025-12-01T10:00:00Z'), end: new Date('2025-12-01T12:00:00Z') },
    ]);
  });

  test('with capacity 2, a single capacity-2 booking leaves the time available', () => {
    const availability = [{ start: new Date('2025-12-01T09:00:00Z'), end: new Date('2025-12-01T12:00:00Z') }];
    const busy = [{ start: new Date('2025-12-01T09:00:00Z'), end: new Date('2025-12-01T10:00:00Z') }];
    const slots = makeSlots(schedule, busy, 'busy', undefined, 2);
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    expect(applyExistingSlots({ availability, slots, range, capacity: 2 })).toEqual(availability);
  });

  test('an unstamped (capacity-1) busy slot blocks a capacity-2 candidate', () => {
    // A booking made under slotCapacity 1 tolerates no overlap, so even a capacity-2
    // service cannot overbook it (the cross-service exclusivity fix).
    const availability = [{ start: new Date('2025-12-01T09:00:00Z'), end: new Date('2025-12-01T12:00:00Z') }];
    const busy = [{ start: new Date('2025-12-01T09:00:00Z'), end: new Date('2025-12-01T10:00:00Z') }];
    const slots = makeSlots(schedule, busy, 'busy'); // no capacity stamp => capacity 1
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    expect(applyExistingSlots({ availability, slots, range, capacity: 2 })).toEqual([
      { start: new Date('2025-12-01T10:00:00Z'), end: new Date('2025-12-01T12:00:00Z') },
    ]);
  });

  test('with capacity 2, two capacity-2 bookings block only their overlap', () => {
    const availability = [{ start: new Date('2025-12-01T09:00:00Z'), end: new Date('2025-12-01T12:00:00Z') }];
    const busy = [
      { start: new Date('2025-12-01T09:00:00Z'), end: new Date('2025-12-01T11:00:00Z') },
      { start: new Date('2025-12-01T10:00:00Z'), end: new Date('2025-12-01T11:00:00Z') },
    ];
    const slots = makeSlots(schedule, busy, 'busy', undefined, 2);
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-30') };
    // Depth reaches 2 only from 10:00–11:00; 09:00–10:00 (depth 1) stays open.
    expect(applyExistingSlots({ availability, slots, range, capacity: 2 })).toEqual([
      { start: new Date('2025-12-01T09:00:00Z'), end: new Date('2025-12-01T10:00:00Z') },
      { start: new Date('2025-12-01T11:00:00Z'), end: new Date('2025-12-01T12:00:00Z') },
    ]);
  });

  test('capacity counts across busy, busy-tentative, busy-unavailable status slots', () => {
    const availability = [{ start: new Date('2025-12-01T09:00:00Z'), end: new Date('2025-12-01T12:00:00Z') }];
    const interval = [{ start: new Date('2025-12-01T09:00:00Z'), end: new Date('2025-12-01T10:00:00Z') }];
    const slots = [
      ...makeSlots(schedule, interval, 'busy', undefined, 3),
      ...makeSlots(schedule, interval, 'busy-tentative', undefined, 3),
      ...makeSlots(schedule, interval, 'busy-unavailable', undefined, 3),
    ];
    const range = { start: new Date('2025-12-01'), end: new Date('2025-12-02') };
    expect(applyExistingSlots({ availability, slots, range, capacity: 3 })).toEqual([
      { start: new Date('2025-12-01T10:00:00Z'), end: new Date('2025-12-01T12:00:00Z') },
    ]);
  });
});

describe('assertScheduleReference', () => {
  test('accepts only Schedule/<id>', () => {
    const id = generateId();
    expect(() => assertScheduleReference({ reference: `Schedule/${id}` }, 'path')).not.toThrow();

    for (const reference of [
      undefined,
      `Schedule/${id}/_history/1`,
      `Schedule/${id}/_history`,
      `Schedule/${id}/`,
      'Schedule/',
      'Schedule?identifier=abc',
      `Slot/${id}`,
    ]) {
      expect(() => assertScheduleReference({ reference }, 'path')).toThrow(
        'Invalid schedule reference; expected Schedule/<id>'
      );
    }
  });
});

describe('availabilityStartAlignment', () => {
  // Monday, December 1 2025, in UTC
  const at = (time: string, date = '2025-12-01'): Date => new Date(`${date}T${time}:00.000Z`);
  type Time = `${number}:${number}`;
  const hours = (start: Time, end: Time): SchedulingParameters['availability'][number] => ({
    dayOfWeek: ['mon', 'tue'],
    availableStartTime: `${start}:00`,
    availableEndTime: `${end}:00`,
  });
  const free = (start: Date, end: Date): Slot => makeSlots(schedule, [{ start, end }], 'free')[0];

  type GridOptions = {
    availability?: SchedulingParameters['availability'];
    slots?: Slot[];
    interval: number;
    bufferBefore?: number;
    range?: Interval;
    timezone?: string;
  };
  const allMonday = { start: at('00:00'), end: at('00:00', '2025-12-02') };

  const alignmentFor = (options: GridOptions): AnchoredAlignment =>
    availabilityStartAlignment({
      parameters: LayeredDict.from(
        withPath(
          {
            availability: options.availability ?? [hours('00:00', '00:00')],
            duration: 60,
            bufferBefore: options.bufferBefore ?? 0,
            bufferAfter: 0,
            alignmentInterval: options.interval,
            alignmentOffset: 0,
            alignmentTimezone: 'Etc/UTC',
            alignmentAnchor: 'availability-start',
            service: createReference(service),
            slotCapacity: 1,
            timezone: options.timezone ?? 'Etc/UTC',
          } satisfies SchedulingParameters & { timezone: string },
          'test'
        )
      ),
      slots: options.slots ?? [],
      range: options.range ?? allMonday,
    });

  const gridStarts = (options: GridOptions): string =>
    findAlignedSlotTimes(options.range ?? allMonday, { alignment: alignmentFor(options), durationMinutes: 0 })
      .map(({ start }) =>
        start.toLocaleTimeString('en-GB', { timeZone: options.timezone ?? 'UTC', hour: '2-digit', minute: '2-digit' })
      )
      .join(' ');

  test('starts a grid at each entry of recurring hours', () => {
    const morningAndAfternoon = [hours('08:30', '12:00'), hours('13:00', '15:00')];
    expect(gridStarts({ availability: morningAndAfternoon, interval: 60 })).toBe('08:30 09:30 10:30 11:30 13:00 14:00');
    // Times outside every entry are off the grid
    expect(isAlignedToGrid(at('12:30'), alignmentFor({ availability: morningAndAfternoon, interval: 60 }))).toBe(false);
    expect(gridStarts({ availability: morningAndAfternoon, interval: 60, bufferBefore: 10 })).toBe(
      '08:40 09:40 10:40 11:40 13:10 14:10'
    );

    // Overlapping hours keep the earlier entry's grid until it ends, and touching hours each start their own
    expect(gridStarts({ availability: [hours('09:00', '13:00'), hours('12:30', '16:00')], interval: 60 })).toBe(
      '09:00 10:00 11:00 12:00 13:30 14:30 15:30'
    );
    expect(gridStarts({ availability: [hours('09:00', '12:00'), hours('12:00', '15:00')], interval: 120 })).toBe(
      '09:00 11:00 12:00 14:00'
    );
  });

  test('continues the grid of the hours a free Slot touches', () => {
    const morning = [hours('09:00', '12:00')];
    expect(gridStarts({ availability: morning, slots: [free(at('08:00'), at('09:00'))], interval: 45 })).toBe(
      '08:15 09:00 09:45 10:30 11:15'
    );
    expect(gridStarts({ availability: morning, slots: [free(at('12:00'), at('13:00'))], interval: 45 })).toBe(
      '09:00 09:45 10:30 11:15 12:00 12:45'
    );

    // Free time inside the hours never moves their grid
    expect(gridStarts({ availability: morning, slots: [free(at('08:30'), at('10:00'))], interval: 60 })).toBe(
      '09:00 10:00 11:00'
    );

    // A free Slot bridging two entries continues the earlier one's grid, until the later one starts
    const morningAndAfternoon = [hours('08:30', '12:00'), hours('13:00', '15:00')];
    expect(
      gridStarts({ availability: morningAndAfternoon, slots: [free(at('12:00'), at('13:00'))], interval: 60 })
    ).toBe('08:30 09:30 10:30 11:30 12:30 13:00 14:00');
  });

  test('starts a grid at a free Slot touching no hours', () => {
    const morning = [hours('09:00', '12:00')];
    expect(gridStarts({ availability: morning, slots: [free(at('15:10'), at('16:00'))], interval: 30 })).toBe(
      '09:00 09:30 10:00 10:30 11:00 11:30 15:10 15:40'
    );

    // Each free Slot is judged alone, so one touching the hours only through another starts its own grid
    const chain = [free(at('08:00'), at('08:30')), free(at('08:30'), at('09:00'))];
    expect(gridStarts({ availability: morning, slots: chain, interval: 45 })).toBe('08:00 09:00 09:45 10:30 11:15');

    // Grid times are whole minutes, so a free Slot starting mid-minute starts its grid at the next one
    const midMinute = [free(new Date('2025-12-01T15:10:13.482Z'), at('16:00'))];
    const alignment = alignmentFor({ availability: morning, slots: midMinute, interval: 30 });
    const times = findAlignedSlotTimes({ start: at('15:00'), end: at('16:00') }, { alignment, durationMinutes: 0 });
    expect(times.map(({ start }) => start.toISOString())).toEqual([
      '2025-12-01T15:11:00.000Z',
      '2025-12-01T15:41:00.000Z',
    ]);
    expect(times.every(({ start }) => isAlignedToGrid(start, alignment))).toBe(true);
  });

  test('gives the same grid whatever the range or the order of the Slots', () => {
    // A free Slot from Monday noon to Tuesday noon continues Monday's 9:00 grid
    const availability = [{ ...hours('09:00', '17:00'), dayOfWeek: ['mon' as const] }];
    const slots = [free(at('12:00'), at('12:00', '2025-12-02'))];
    const tuesday = { start: at('00:00', '2025-12-02'), end: at('12:00', '2025-12-02') };
    const narrow = gridStarts({ availability, slots, interval: 35, range: tuesday });
    expect(narrow).toMatch(/^00:10 /);

    const wide = gridStarts({ availability, slots, interval: 35, range: { start: at('00:00'), end: tuesday.end } });
    expect(wide.slice(-narrow.length)).toBe(narrow);

    // A free Slot ending at midnight continues, counting backward, the grid of hours starting then
    const earlyTuesday = [{ ...hours('00:00', '06:00'), dayOfWeek: ['tue' as const] }];
    const evening = { start: at('19:00'), end: at('23:00') };
    const toMidnight = [free(at('19:00'), at('00:00', '2025-12-02'))];
    expect(gridStarts({ availability: earlyTuesday, slots: toMidnight, interval: 45, range: evening })).toMatch(
      /^19:30 /
    );

    // Free Slots starting together claim their shared time in a fixed order, longest first
    const evenings = [hours('20:00', '22:00')];
    const short = free(at('17:00'), at('18:00'));
    const long = free(at('17:00'), at('20:00'));
    const expected = '17:20 18:00 18:40 19:20 20:00 20:40 21:20';
    expect(gridStarts({ availability: evenings, slots: [short, long], interval: 40 })).toBe(expected);
    expect(gridStarts({ availability: evenings, slots: [long, short], interval: 40 })).toBe(expected);
  });

  test('finds the hours a free Slot continues, however long ago it started', () => {
    // Started inside the hours of Monday, January 3 2000, so it continues their 9:00 grid
    const century = [free(new Date('2000-01-03T10:20:00Z'), new Date('2099-12-28T00:00:00Z'))];
    const afternoon = { start: at('13:00'), end: at('16:00') };
    const options = { availability: [hours('09:00', '12:00')], slots: century, interval: 60, range: afternoon };
    const started = performance.now();
    expect(gridStarts(options)).toBe('13:00 14:00 15:00');
    // Looking up hours across the whole century would take seconds
    expect(performance.now() - started).toBeLessThan(1000);

    // The grid covers only the range, not the rest of the Slot's century
    const { regions } = alignmentFor(options);
    expect(regions.every((region) => region.start >= afternoon.start && region.end <= afternoon.end)).toBe(true);
  });

  test("keeps an overnight entry's grid until it ends", () => {
    // Monday's overnight hours keep their grid until Tuesday's hours take over at 6:00
    const overnight = [{ ...hours('22:00', '06:00'), dayOfWeek: ['mon' as const] }, hours('05:00', '09:00')];
    const tuesday = { start: at('00:00', '2025-12-02'), end: at('09:00', '2025-12-02') };
    expect(gridStarts({ availability: overnight, interval: 45, range: tuesday })).toBe(
      '00:15 01:00 01:45 02:30 03:15 04:00 04:45 05:30 06:30 07:15 08:00 08:45'
    );

    // Round-the-clock hours restart the grid at each midnight
    const earlyTuesday = { start: tuesday.start, end: at('02:00', '2025-12-02') };
    expect(gridStarts({ interval: 35, range: earlyTuesday })).toBe('00:00 00:35 01:10 01:45');
  });

  test('counts elapsed time through a DST change', () => {
    const night = [{ ...hours('22:30', '04:30'), dayOfWeek: ['sat' as const] }];
    const range = { start: new Date('2026-03-07T22:00:00-05:00'), end: new Date('2026-03-08T05:00:00-04:00') };
    // 2am doesn't happen, so the visit after 1:30 starts 45 minutes later at 3:15
    expect(gridStarts({ availability: night, interval: 45, timezone: 'America/New_York', range })).toBe(
      '22:30 23:15 00:00 00:45 01:30 03:15 04:00'
    );
  });
});

describe('getSlotWriterRepo', () => {
  test('hides only Patient identities when a client acts on behalf of a user', () => {
    const client = { reference: 'ClientApplication/client' };
    const patient = { reference: 'Patient/patient' };
    const onBehalfOfPatient = getSlotWriterRepo(
      new Repository({
        routing: { kind: 'global-only' },
        author: client,
        onBehalfOf: patient,
        accessPolicy: { resourceType: 'AccessPolicy', compartment: patient },
      })
    ).getConfig();
    expect(onBehalfOfPatient.author).toStrictEqual(client);
    expect(onBehalfOfPatient.onBehalfOf).toBeUndefined();
    expect(onBehalfOfPatient.accessPolicy?.compartment).toBeUndefined();

    const practitioner = { reference: 'Practitioner/practitioner' };
    const onBehalfOfPractitioner = getSlotWriterRepo(
      new Repository({ routing: { kind: 'global-only' }, author: client, onBehalfOf: practitioner })
    ).getConfig();
    expect(onBehalfOfPractitioner.onBehalfOf).toStrictEqual(practitioner);
  });

  test('hides a RelatedPerson booking for a patient', () => {
    const relatedPerson = { reference: 'RelatedPerson/caregiver' };
    const config = getSlotWriterRepo(
      new Repository({
        routing: { kind: 'global-only' },
        author: relatedPerson,
        accessPolicy: { resourceType: 'AccessPolicy', compartment: relatedPerson },
      })
    ).getConfig();
    expect(config.author).toStrictEqual({ reference: 'system' });
    expect(config.accessPolicy?.compartment).toBeUndefined();
  });
});
