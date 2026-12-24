// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { getExtensionValue } from '@medplum/core';
import type { Appointment } from '@medplum/fhirtypes';

export interface VideoVisit {
  /** Link the provider uses to open the video room. */
  startUrl?: string;
  /** Link to share with the patient. */
  joinUrl?: string;
}

// Extensions written by video integrations. Each one holds `meeting-start-url` and `meeting-join-url`.
const VIDEO_EXTENSION_URLS = ['https://medplum.com/zoom'];

/**
 * Returns the video meeting links written on an appointment by a video integration.
 * @param appointment - The appointment to read.
 * @returns The meeting links, or undefined if there is no meeting to launch.
 */
export function getVideoVisit(appointment: Appointment): VideoVisit | undefined {
  if (appointment.status === 'cancelled' || appointment.status === 'noshow') {
    return undefined;
  }

  for (const url of VIDEO_EXTENSION_URLS) {
    const startUrl = toHttpsUrl(getExtensionValue(appointment, url, 'meeting-start-url'));
    const joinUrl = toHttpsUrl(getExtensionValue(appointment, url, 'meeting-join-url'));
    if (startUrl || joinUrl) {
      return { startUrl, joinUrl };
    }
  }
  return undefined;
}

function toHttpsUrl(value: unknown): string | undefined {
  return typeof value === 'string' && value.startsWith('https://') ? value : undefined;
}
