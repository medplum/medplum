// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Appointment, Bundle, Schedule } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { setScheduleAvailability } from '../availability';
import { installFindStub } from './mockFind';
import { buildSchedulableService, DrRiveraSchedule, UltrasoundImagingService } from './scheduling';

describe('installFindStub', () => {
  test('offers times within the hours each schedule follows, and around the clock where none are set', async () => {
    const medplum = new MockClient();
    // Sets no hours, and runs six hours, so a day holds four
    const anytime = buildSchedulableService({
      id: 'anytime',
      name: 'Anytime Visit',
      category: 'Office visit',
      durationMinutes: 360,
      alignmentMinutes: 360,
    });
    const saturdayEvenings: Schedule = {
      ...setScheduleAvailability(DrRiveraSchedule, UltrasoundImagingService, [
        { daysOfWeek: ['sat'], availableStartTime: '18:00:00', availableEndTime: '19:00:00' },
      ]),
      id: 'schedule-saturday-evenings',
    };
    for (const resource of [UltrasoundImagingService, anytime, DrRiveraSchedule, saturdayEvenings]) {
      await medplum.updateResource(resource);
    }
    installFindStub(medplum);

    // Monday May 4 through Saturday May 9 2020, on the viewer's clock, as day and time of each time offered
    async function offeredTimes(scheduleId: string, serviceId: string): Promise<string[]> {
      const query = new URLSearchParams({
        start: new Date(2020, 4, 4).toISOString(),
        end: new Date(2020, 4, 9, 23, 59).toISOString(),
        schedule: `Schedule/${scheduleId}`,
        'service-type-reference': `HealthcareService/${serviceId}`,
        _count: '200',
      });
      const bundle = await medplum.get<Bundle<Appointment>>(`${medplum.fhirUrl('Appointment', '$find')}?${query}`);
      return (bundle.entry ?? []).map(({ resource }) => {
        const start = new Date(resource?.start as string);
        return `${start.getDay()}@${start.getHours()}:${start.getMinutes().toString().padStart(2, '0')}`;
      });
    }

    // Ultrasound Imaging's own hours, weekdays 9 to 5, half an hour at a time
    const imaging = await offeredTimes(DrRiveraSchedule.id, UltrasoundImagingService.id);
    expect(imaging).toHaveLength(5 * 16);
    expect(imaging.slice(0, 2)).toStrictEqual(['1@9:00', '1@9:30']);
    expect(imaging.at(-1)).toBe('5@16:30');
    // A calendar setting its own hours for it replaces them
    expect(await offeredTimes('schedule-saturday-evenings', UltrasoundImagingService.id)).toStrictEqual([
      '6@18:00',
      '6@18:30',
    ]);
    // A visit type setting no hours is open around the clock, every day, as the server reads it
    expect(await offeredTimes(DrRiveraSchedule.id, anytime.id)).toStrictEqual(
      [1, 2, 3, 4, 5, 6].flatMap((day) => ['0:00', '6:00', '12:00', '18:00'].map((time) => `${day}@${time}`))
    );
  });
});
