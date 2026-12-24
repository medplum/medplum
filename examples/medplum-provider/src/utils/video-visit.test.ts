// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Appointment } from '@medplum/fhirtypes';
import { describe, expect, test } from 'vitest';
import { getVideoVisit } from './video-visit';

function appointment(startUrl: string, status: Appointment['status'] = 'booked'): Appointment {
  return {
    resourceType: 'Appointment',
    status,
    participant: [],
    extension: [
      {
        url: 'https://medplum.com/zoom',
        extension: [
          { url: 'meeting-start-url', valueString: startUrl },
          { url: 'meeting-join-url', valueString: 'https://zoom.us/j/1' },
        ],
      },
    ],
  };
}

describe('getVideoVisit', () => {
  test('returns the meeting links', () => {
    expect(getVideoVisit(appointment('https://zoom.us/s/1'))).toEqual({
      startUrl: 'https://zoom.us/s/1',
      joinUrl: 'https://zoom.us/j/1',
    });
  });

  test('returns undefined without a video meeting', () => {
    expect(getVideoVisit({ resourceType: 'Appointment', status: 'booked', participant: [] })).toBeUndefined();
  });

  test('returns undefined for cancelled and no-show appointments', () => {
    expect(getVideoVisit(appointment('https://zoom.us/s/1', 'cancelled'))).toBeUndefined();
    expect(getVideoVisit(appointment('https://zoom.us/s/1', 'noshow'))).toBeUndefined();
  });

  test('ignores links that are not https', () => {
    expect(getVideoVisit(appointment('javascript:alert(1)'))?.startUrl).toBeUndefined();
  });
});
