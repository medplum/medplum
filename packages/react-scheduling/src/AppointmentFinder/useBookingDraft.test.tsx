// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { getReferenceString, ReadablePromise } from '@medplum/core';
import type { Appointment } from '@medplum/fhirtypes';
import type { MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react-hooks';
import type { RenderHookResult } from '@testing-library/react';
import { renderHook } from '@testing-library/react';
import type { JSX, ReactNode } from 'react';
import { installFindStub } from '../stories/mockFind';
import {
  buildProposedAppointment,
  DrOkaforSchedule,
  DrRiveraSchedule,
  MainClinic,
  TelehealthService,
  UltrasoundImagingService,
} from '../stories/scheduling';
import { installAutocompleteTimers, settleAutocomplete } from '../test-utils/asyncAutocomplete';
import { findRequests, MONDAY_MORNING, setupBookingClient } from '../test-utils/bookingForm';
import { act } from '../test-utils/render';
import type { ActorSelections } from './AppointmentFinder.schedules';
import { createActorRequirement } from './AppointmentFinder.schedules';
import type { BookingDraft, BookingDraftOptions } from './useBookingDraft';
import { useBookingDraft } from './useBookingDraft';

installAutocompleteTimers();

const RIVERA: ActorSelections = {
  Practitioner: [createActorRequirement([{ schedule: DrRiveraSchedule, actorResource: undefined }])],
};

const OPENS_ON_RIVERA: BookingDraftOptions = {
  defaultServiceFacility: MainClinic,
  defaultService: UltrasoundImagingService,
  defaultSelections: RIVERA,
};

/**
 * A time `$find` might offer with Dr. Rivera, or with someone else.
 * @param start - When it starts.
 * @param durationMinutes - How long it runs.
 * @param actor - Who it is with.
 * @returns The time.
 */
function offered(start: string, durationMinutes: number, actor = 'Practitioner/dr-rivera'): Appointment {
  return buildProposedAppointment({
    start,
    durationMinutes,
    scheduleReferences: [getReferenceString(DrRiveraSchedule)],
    actorReferences: [actor],
    serviceId: UltrasoundImagingService.id,
  });
}

describe('useBookingDraft', () => {
  let medplum: MockClient;
  let restoreFind: () => void;

  beforeEach(async () => {
    vi.setSystemTime(MONDAY_MORNING);
    medplum = await setupBookingClient();
    restoreFind = installFindStub(medplum);
  });

  afterEach(() => {
    restoreFind();
  });

  function offer(...times: Appointment[]): void {
    restoreFind();
    restoreFind = installFindStub(medplum, { appointments: times });
  }

  async function renderDraft(
    options: BookingDraftOptions = OPENS_ON_RIVERA
  ): Promise<RenderHookResult<BookingDraft, BookingDraftOptions>> {
    const wrapper = ({ children }: { children: ReactNode }): JSX.Element => (
      <MedplumProvider medplum={medplum}>{children}</MedplumProvider>
    );
    const rendered = renderHook((props: BookingDraftOptions) => useBookingDraft(props), {
      initialProps: options,
      wrapper,
    });
    await settleAutocomplete();
    return rendered;
  }

  test('Is dirty while an answer is off what it opened with', async () => {
    offer(offered('2026-08-17T14:00:00.000Z', 60));
    const { result } = await renderDraft();
    expect(result.current.dirty).toBe(false);

    act(() => {
      result.current.setSelections({});
    });
    expect(result.current.dirty).toBe(true);

    // Measured by value, so naming the same actors again is back where it started.
    act(() => {
      result.current.setSelections({ Practitioner: RIVERA.Practitioner });
    });
    expect(result.current.dirty).toBe(false);

    await settleAutocomplete();
    act(() => {
      result.current.pick(result.current.search.timeResultsByDay[0].groups[0].appointments[0]);
    });
    expect(result.current.dirty).toBe(true);
  });

  test('Drops the times at once when the visit type or the actors change', async () => {
    offer(offered('2026-08-17T14:00:00.000Z', 60));
    const { result } = await renderDraft();
    expect(result.current.search.hasTimes).toBe(true);

    act(() => {
      result.current.setSelections({
        Practitioner: [createActorRequirement([{ schedule: DrOkaforSchedule, actorResource: undefined }])],
      });
    });
    expect(result.current.search.hasTimes).toBe(false);

    await settleAutocomplete();
    expect(result.current.search.hasTimes).toBe(true);
    act(() => {
      result.current.setService(TelehealthService);
    });
    expect(result.current.search.hasTimes).toBe(false);
  });

  test('Keeps the times one combination found when another fails', async () => {
    offer(offered('2026-08-17T14:00:00.000Z', 60));
    const find = medplum.get.bind(medplum);
    vi.spyOn(medplum, 'get').mockImplementation((url, options) =>
      new URL(url.toString()).searchParams.getAll('schedule').includes(getReferenceString(DrOkaforSchedule))
        ? new ReadablePromise(Promise.reject(new Error('Unavailable')))
        : find(url, options)
    );

    const { result } = await renderDraft({
      ...OPENS_ON_RIVERA,
      defaultSelections: {
        Practitioner: [
          createActorRequirement([
            { schedule: DrRiveraSchedule, actorResource: undefined },
            { schedule: DrOkaforSchedule, actorResource: undefined },
          ]),
        ],
      },
    });

    expect(result.current.search.findRequestError).toBeUndefined();
    expect(result.current.search.hasTimes).toBe(true);
  });

  test('Sends no request while nothing is answered', async () => {
    const get = vi.spyOn(medplum, 'get');
    const { result } = await renderDraft({});

    expect(result.current.blockedBy?.message).toBe('Choose a service facility first.');
    expect(findRequests(get)).toHaveLength(0);
  });
});
