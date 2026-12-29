// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { badRequest, getReferenceString, OperationOutcomeError, ReadablePromise } from '@medplum/core';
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
  ExamRoomASchedule,
  InitialConsultationService,
  MainClinic,
  SatelliteClinic,
  TelehealthService,
  UltrasoundImagingService,
} from '../stories/scheduling';
import { installAutocompleteTimers, settleAutocomplete } from '../test-utils/asyncAutocomplete';
import { findRequests, lastFindParams, MONDAY_MORNING, setupBookingClient } from '../test-utils/bookingForm';
import { act } from '../test-utils/render';
import type { ActorSelections } from './AppointmentFinder.schedules';
import { createActorRequirement } from './AppointmentFinder.schedules';
import { formatZonedDateTimeInput } from './AppointmentFinder.times';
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

  describe('offeredAppointmentAt', () => {
    test('Finds the time containing an instant, the latest-starting where several do', async () => {
      offer(offered('2026-08-17T14:00:00.000Z', 60), offered('2026-08-17T14:30:00.000Z', 60));
      const { result } = await renderDraft();
      const offeredAppointmentAt = (instant: string): string | undefined =>
        result.current.offeredAppointmentAt(new Date(instant))?.start;

      expect(offeredAppointmentAt('2026-08-17T14:00:00.000Z')).toBe('2026-08-17T14:00:00.000Z');
      expect(offeredAppointmentAt('2026-08-17T14:45:00.000Z')).toBe('2026-08-17T14:30:00.000Z');
      // Each time ends where it ends, not where the next one starts.
      expect(offeredAppointmentAt('2026-08-17T15:15:00.000Z')).toBe('2026-08-17T14:30:00.000Z');
      expect(offeredAppointmentAt('2026-08-17T15:30:00.000Z')).toBeUndefined();
      expect(offeredAppointmentAt('2026-08-17T13:59:00.000Z')).toBeUndefined();
    });

    test('Breaks a tie with the time listed first, which is not the order `$find` gave', async () => {
      offer(
        offered('2026-08-17T14:00:00.000Z', 30, 'Practitioner/dr-rivera'),
        offered('2026-08-17T14:00:00.000Z', 30, 'Practitioner/dr-okafor')
      );
      const { result } = await renderDraft();
      const found = result.current.offeredAppointmentAt(new Date('2026-08-17T14:10:00.000Z'));

      expect(found?.participant?.[0]?.actor?.reference).toBe('Practitioner/dr-okafor');
      expect(found).toBe(result.current.search.timeResultsByDay[0].groups[0].appointments[0]);
    });
  });

  describe('pickAt', () => {
    test('Picks the time containing an instant as a click would, and says when there is none', async () => {
      offer(offered('2026-08-17T14:00:00.000Z', 60), offered('2026-08-17T14:30:00.000Z', 60));
      const { result } = await renderDraft();

      let picked: boolean | undefined;
      act(() => {
        picked = result.current.pickAt(new Date('2026-08-17T14:45:00.000Z'));
      });
      expect(picked).toBe(true);
      expect(result.current.picked?.start).toBe('2026-08-17T14:30:00.000Z');
      expect(result.current.pickCount).toBe(1);

      act(() => {
        picked = result.current.pickAt(new Date('2026-08-17T16:00:00.000Z'));
      });
      expect(picked).toBe(false);
      expect(result.current.picked?.start).toBe('2026-08-17T14:30:00.000Z');
    });
  });

  describe('manualTimeOverride', () => {
    const BYPASSING: BookingDraftOptions = { ...OPENS_ON_RIVERA, canBypassSchedulingRules: true };

    async function enterManualTime(result: { current: BookingDraft }, iso: string, minutes: number): Promise<void> {
      act(() => {
        result.current.enterManualTime(formatZonedDateTimeInput(new Date(iso), 'America/New_York'), minutes);
      });
      await settleAutocomplete();
    }

    function failFind(error: Error): void {
      const get = medplum.get.bind(medplum);
      vi.spyOn(medplum, 'get').mockImplementation((url, options) =>
        /Appointment\/(\$|%24)find/.test(url.toString())
          ? new ReadablePromise(Promise.reject(error))
          : get(url, options)
      );
    }

    test('Flags an offered start at another length without asking `$find`', async () => {
      offer(offered('2026-08-17T14:00:00.000Z', 30));
      const get = vi.spyOn(medplum, 'get');
      const { result } = await renderDraft(BYPASSING);

      await enterManualTime(result, '2026-08-17T14:00:00.000Z', 45);
      expect(result.current.manualTimeOverride).toEqual({ kind: 'duration', visitTypeMinutes: 30 });
      const askedAboutIt = get.mock.calls.some(([url]) =>
        /Appointment\/(\$|%24)find.*2026-08-17T14%3A45/.test(url.toString())
      );
      expect(askedAboutIt).toBe(false);
    });

    test('Flags a typed time `$find` does not offer, asking about it alone on any day', async () => {
      offer(offered('2026-08-19T14:00:00.000Z', 60));
      const get = vi.spyOn(medplum, 'get');
      const { result } = await renderDraft({ ...BYPASSING, defaultService: InitialConsultationService });
      expect(result.current.search.isDayOnShow(new Date('2026-08-19T14:00:00.000Z'))).toBe(false);

      await enterManualTime(result, '2026-08-19T14:00:00.000Z', 60);
      expect(result.current.manualTimeOverride).toBeUndefined();
      // The visit's own window, though this visit type keeps buffers on both sides.
      expect(lastFindParams(get)?.get('start')).toBe('2026-08-19T14:00:00.000Z');
      expect(lastFindParams(get)?.get('end')).toBe('2026-08-19T15:00:00.000Z');
      expect(lastFindParams(get)?.get('_count')).toBe('1');

      await enterManualTime(result, '2026-08-19T14:07:00.000Z', 60);
      expect(result.current.manualTimeOverride).toEqual({ kind: 'not-offered' });
    });

    test('Asks about a move without counting the visit being moved as taken', async () => {
      const moving: Appointment & { id: string } = {
        resourceType: 'Appointment',
        id: 'moving',
        status: 'booked',
        start: '2026-08-18T14:00:00.000Z',
        end: '2026-08-18T14:30:00.000Z',
        participant: [],
      };
      offer(offered('2026-08-18T14:15:00.000Z', 30));
      const get = vi.spyOn(medplum, 'get');
      const { result } = await renderDraft({ ...BYPASSING, mode: 'reschedule', ignoreAppointment: moving });

      await enterManualTime(result, '2026-08-18T14:15:00.000Z', 30);
      // The day search asks with it too, so pick out the request about the typed time.
      const askedAboutIt = get.mock.calls
        .map(([url]) => new URL(url.toString()))
        .find((url) => url.pathname.endsWith('find') && url.searchParams.get('start') === '2026-08-18T14:15:00.000Z');
      expect(askedAboutIt?.searchParams.get('ignore-appointment')).toBe('Appointment/moving');
      expect(result.current.manualTimeOverride).toBeUndefined();
    });

    test('Flags a time a schedule refuses outright', async () => {
      failFind(
        new OperationOutcomeError(
          badRequest('Search range starts after schedule planning horizon ends', 'Parameters.schedule[0]')
        )
      );
      const { result } = await renderDraft(BYPASSING);

      await enterManualTime(result, '2026-08-17T14:00:00.000Z', 30);
      expect(result.current.manualTimeOverride).toEqual({ kind: 'not-offered' });
    });

    test.each([
      ['fails to reach the server', new Error('Failed to fetch')],
      ['refuses without naming a schedule', new OperationOutcomeError(badRequest('Too many slots found in range'))],
    ])('Says nothing when `$find` %s', async (_, error) => {
      failFind(error);
      const { result } = await renderDraft(BYPASSING);

      await enterManualTime(result, '2026-08-17T14:07:00.000Z', 30);
      expect(result.current.manualTimeOverride).toBeUndefined();
    });

    test('Never shows the answer about a time no longer typed', async () => {
      offer(offered('2026-08-17T14:00:00.000Z', 30));
      const { result } = await renderDraft(BYPASSING);
      await enterManualTime(result, '2026-08-17T14:07:00.000Z', 30);
      expect(result.current.manualTimeOverride).toEqual({ kind: 'not-offered' });

      const get = medplum.get.bind(medplum);
      const held = Promise.withResolvers<undefined>();
      vi.spyOn(medplum, 'get').mockImplementation(
        (url, options) => new ReadablePromise(held.promise.then(() => get(url, options)))
      );

      await enterManualTime(result, '2026-08-17T14:37:00.000Z', 30);
      expect(result.current.manualTimeOverride).toBeUndefined();

      await act(async () => held.resolve(undefined));
      await settleAutocomplete();
      expect(result.current.manualTimeOverride).toEqual({ kind: 'not-offered' });
    });

    test('Counts only times offered on the schedules it is held on', async () => {
      offer(offered('2026-08-17T14:00:00.000Z', 30, 'Practitioner/dr-okafor'));
      const { result } = await renderDraft(BYPASSING);

      await enterManualTime(result, '2026-08-17T14:00:00.000Z', 30);
      expect(result.current.manualTimeOverride).toEqual({ kind: 'not-offered' });
    });
  });

  describe('reset', () => {
    test('Goes back to the options it was given', async () => {
      offer(offered('2026-08-17T14:00:00.000Z', 60));
      const { result } = await renderDraft();
      act(() => {
        result.current.pickAt(new Date('2026-08-17T14:15:00.000Z'));
      });
      act(() => {
        result.current.setServiceFacility(SatelliteClinic);
      });
      expect(result.current.dirty).toBe(true);

      act(() => {
        result.current.reset();
      });
      await settleAutocomplete();

      expect(result.current.serviceFacility).toBe(MainClinic);
      expect(result.current.service).toBe(UltrasoundImagingService);
      expect(result.current.selections).toBe(RIVERA);
      expect(result.current.chosen).toBeUndefined();
      expect(result.current.dirty).toBe(false);
      expect(result.current.resetCount).toBe(1);
      expect(result.current.search.hasTimes).toBe(true);
    });

    test('Opens on the defaults it is given, measuring dirty against them and searching their day', async () => {
      const { result } = await renderDraft();
      const wednesday = new Date(2026, 7, 19, 8, 0, 0);

      act(() => {
        result.current.reset({ defaultServiceFacility: SatelliteClinic, defaultStart: wednesday });
      });

      expect(result.current.serviceFacility).toBe(SatelliteClinic);
      expect(result.current.service).toBeUndefined();
      expect(result.current.selections).toEqual({});
      expect(result.current.dirty).toBe(false);
      expect(result.current.month).toBe(wednesday);
      expect(result.current.search.selectedDayRange.start).toEqual(wednesday);
    });

    test('Proposes the typed time it is given, however the last one was proposed', async () => {
      const first = new Date('2026-08-17T15:00:00.000Z');
      const second = new Date('2026-08-18T16:00:00.000Z');
      const { result } = await renderDraft({
        ...OPENS_ON_RIVERA,
        canBypassSchedulingRules: true,
        defaultDateTime: first,
      });
      expect(result.current.chosen?.start).toBe(first.toISOString());

      act(() => {
        result.current.reset({ ...OPENS_ON_RIVERA, defaultDateTime: second });
      });

      expect(result.current.manual).toBe(true);
      expect(result.current.chosen?.start).toBe(second.toISOString());
      expect(result.current.dirty).toBe(false);
    });

    test('Measures a move against the actors it reopens on', async () => {
      const moving: Appointment & { id: string } = {
        resourceType: 'Appointment',
        id: 'moving',
        status: 'booked',
        start: '2026-08-18T14:00:00.000Z',
        end: '2026-08-18T14:30:00.000Z',
        participant: [],
      };
      const riveraInRoomA: ActorSelections = {
        ...RIVERA,
        Location: [createActorRequirement([{ schedule: ExamRoomASchedule, actorResource: undefined }])],
      };
      const { result } = await renderDraft({
        ...OPENS_ON_RIVERA,
        mode: 'reschedule',
        canBypassSchedulingRules: true,
        ignoreAppointment: moving,
      });
      // Where the visit already is: nothing to move.
      expect(result.current.chosen).toBeUndefined();

      act(() => {
        result.current.setSelections(riveraInRoomA);
      });
      expect(result.current.chosen?.start).toBe(moving.start);

      act(() => {
        result.current.reset({ ...OPENS_ON_RIVERA, defaultSelections: riveraInRoomA });
      });
      expect(result.current.chosen).toBeUndefined();
    });
  });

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
      result.current.pickAt(new Date('2026-08-17T14:15:00.000Z'));
    });
    expect(result.current.dirty).toBe(true);
  });

  test('Drops the times at once when the visit type or the actors change', async () => {
    offer(offered('2026-08-17T14:00:00.000Z', 60));
    const instant = new Date('2026-08-17T14:15:00.000Z');
    const { result } = await renderDraft();
    expect(result.current.offeredAppointmentAt(instant)).toBeDefined();

    act(() => {
      result.current.setSelections({
        Practitioner: [createActorRequirement([{ schedule: DrOkaforSchedule, actorResource: undefined }])],
      });
    });
    expect(result.current.search.hasTimes).toBe(false);
    expect(result.current.offeredAppointmentAt(instant)).toBeUndefined();

    await settleAutocomplete();
    expect(result.current.offeredAppointmentAt(instant)).toBeDefined();
    act(() => {
      result.current.setService(TelehealthService);
    });
    expect(result.current.search.hasTimes).toBe(false);
    expect(result.current.offeredAppointmentAt(instant)).toBeUndefined();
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
    expect(result.current.offeredAppointmentAt(new Date('2026-08-17T14:15:00.000Z'))).toBeDefined();
  });

  test('Sends no request while nothing is answered', async () => {
    const get = vi.spyOn(medplum, 'get');
    const { result } = await renderDraft({});

    expect(result.current.blockedBy?.message).toBe('Choose a service facility first.');
    expect(findRequests(get)).toHaveLength(0);
  });

  test('Keeps its identity across a host passing new options and callbacks each render', async () => {
    offer(offered('2026-08-17T14:00:00.000Z', 60));
    const first = vi.fn();
    const latest = vi.fn();
    const { result, rerender } = await renderDraft({ ...OPENS_ON_RIVERA, onChangeService: first });
    const before = result.current;

    rerender({ ...OPENS_ON_RIVERA, onChangeService: latest });
    expect(result.current).toBe(before);

    act(() => {
      before.setService(undefined);
    });
    expect(result.current).not.toBe(before);
    expect(latest).toHaveBeenCalledWith(undefined);
    expect(first).not.toHaveBeenCalled();
  });
});
