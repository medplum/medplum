// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient } from '@medplum/core';
import { RecurrenceTemplateExtensionURI } from '@medplum/core';
import type {
  Appointment,
  Bundle,
  HealthcareService,
  HealthcareServiceAvailableTime,
  Schedule,
} from '@medplum/fhirtypes';
import { getServiceDurationMinutes } from '../AppointmentFinder/AppointmentServiceSelect.utils';
import { getEffectiveAvailability } from '../availability';
import {
  DAY_DISPLAY_ORDER,
  toWeeklyAvailability,
} from '../ScheduleAvailabilityEditor/ScheduleAvailabilityEditor.utils';
import { buildFindBundle, buildProposedAppointment } from './scheduling';

/** Hours on a calendar whose visit type sets none, which scheduling reads as open around the clock. */
const ALWAYS_AVAILABLE: HealthcareServiceAvailableTime[] = [
  { daysOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], allDay: true },
];

/** Fallback visit length for a service that configures none. */
const DEFAULT_DURATION_MINUTES = 30;

export interface FindStubOptions {
  /** Offer nothing at all, for the empty state. Defaults to false. */
  readonly empty?: boolean;
  /** Offer exactly these, whatever is asked. */
  readonly appointments?: readonly Appointment[];
}

/**
 * Answers `Appointment/$find` against the resources a MockClient already holds.
 *
 * `MockClient` has no scheduling operations. This checks no bookings: it lays times a visit's length
 * apart through the hours every schedule asked for follows, as `getEffectiveAvailability` reads them
 * on the viewer's clock. Like the server, it reads a visit type that sets no hours as open around the
 * clock. Unlike it, it spaces times by the visit's length rather than the alignment interval.
 *
 * @param medplum - The client to patch. Other requests are passed through.
 * @param options - Whether to offer anything.
 * @returns A function restoring the client's own `get`.
 */
export function installFindStub(medplum: MedplumClient, options: FindStubOptions = {}): () => void {
  const original = medplum.get.bind(medplum);

  medplum.get = async function stubbedGet<T>(url: string | URL, requestOptions?: RequestInit): Promise<T> {
    const asString = url.toString();
    if (!asString.includes('Appointment/%24find') && !asString.includes('Appointment/$find')) {
      return original(url, requestOptions);
    }
    return findTimes(medplum, new URL(asString), options) as Promise<T>;
  } as MedplumClient['get'];

  return () => {
    medplum.get = original;
  };
}

async function findTimes(medplum: MedplumClient, url: URL, options: FindStubOptions): Promise<Bundle<Appointment>> {
  if (options.appointments) {
    return buildFindBundle(options.appointments);
  }
  const start = new Date(url.searchParams.get('start') ?? '');
  const end = new Date(url.searchParams.get('end') ?? '');
  const scheduleReferences = url.searchParams.getAll('schedule');
  const serviceReference = url.searchParams.get('service-type-reference') ?? '';
  const count = Number(url.searchParams.get('_count') ?? '20');
  const occurrenceCount = Number(url.searchParams.get('occurrence-count') ?? '1');

  if (options.empty || scheduleReferences.length === 0 || Number.isNaN(start.getTime())) {
    return buildFindBundle([]);
  }

  const schedules = await Promise.all(
    scheduleReferences.map(async (reference) => medplum.readReference<Schedule>({ reference }))
  );
  const service = await medplum.readReference<HealthcareService>({ reference: serviceReference });
  const durationMinutes = getServiceDurationMinutes(service) ?? DEFAULT_DURATION_MINUTES;
  const hours = schedules.map((schedule) => getEffectiveAvailability(service, schedule) ?? ALWAYS_AVAILABLE);

  // `$find` answers an intersected set of schedules with one appointment carrying
  // every actor, so the stub does the same.
  const actorReferences = schedules.map((schedule) => schedule.actor[0]);

  const appointments: Appointment[] = [];
  for (const slotStart of enumerateSlots(start, end, durationMinutes, hours)) {
    if (appointments.length >= count) {
      break;
    }
    const proposal = buildProposedAppointment({
      start: slotStart.toISOString(),
      durationMinutes,
      scheduleReferences,
      actorReferences,
      serviceId: serviceReference.split('/')[1],
    });
    if (occurrenceCount > 1) {
      // Only the count, of the template `$find` describes a series with.
      proposal.extension = [
        ...(proposal.extension ?? []),
        {
          url: RecurrenceTemplateExtensionURI,
          extension: [{ url: 'occurrenceCount', valuePositiveInt: occurrenceCount }],
        },
      ];
    }
    appointments.push(proposal);
  }

  return buildFindBundle(appointments);
}

/**
 * Walks the hours every schedule follows through a range, a visit's length at a time from the start of each
 * window the first schedule opens.
 * @param start - First instant the search covers.
 * @param end - Last instant the search covers.
 * @param durationMinutes - How long one visit runs.
 * @param hours - The hours each schedule follows.
 * @yields Each time a visit could start at.
 */
function* enumerateSlots(
  start: Date,
  end: Date,
  durationMinutes: number,
  hours: HealthcareServiceAvailableTime[][]
): Generator<Date> {
  const weeklyBySchedule = hours.map(toWeeklyAvailability);
  const first = new Date(start);
  first.setHours(0, 0, 0, 0);

  for (let offset = 0; ; offset++) {
    const day = new Date(first);
    day.setDate(day.getDate() + offset);
    if (day > end) {
      return;
    }
    const windowsBySchedule = weeklyBySchedule.map((weekly) => {
      const hoursThatDay = weekly[DAY_DISPLAY_ORDER[day.getDay()]];
      return hoursThatDay.available ? hoursThatDay.ranges : [];
    });
    for (const { start: opens, end: closes } of windowsBySchedule[0] ?? []) {
      for (let minute = opens; minute + durationMinutes <= closes; minute += durationMinutes) {
        const fitsEverySchedule = windowsBySchedule.every((windows) =>
          windows.some((window) => window.start <= minute && minute + durationMinutes <= window.end)
        );
        const slot = new Date(day);
        slot.setHours(0, minute, 0, 0);
        if (fitsEverySchedule && slot >= start && slot <= end) {
          yield slot;
        }
      }
    }
  }
}
