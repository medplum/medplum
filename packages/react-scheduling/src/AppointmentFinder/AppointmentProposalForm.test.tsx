// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { SchedulingRequirement, WithId } from '@medplum/core';
import {
  CPT,
  createReference,
  extractServiceTypeReferences,
  getAppointmentSite,
  getExtensionValue,
  getReferenceString,
  MRN_IDENTIFIER_TYPE,
  OperationOutcomeError,
  REQUIRES_DIAGNOSIS_CODE,
  REQUIRES_MEDICAL_NECESSITY_CODE,
  REQUIRES_PROCEDURE_CODE,
  SCHEDULING_ELIGIBILITY_SYSTEM,
  SCHEDULING_UNAVAILABLE_REASON_SYSTEM,
  SchedulingMedicalNecessityURI,
  TIME_UNAVAILABLE_CODE,
  toAppointmentSiteReference,
} from '@medplum/core';
import type { Appointment, Device, Patient, Schedule } from '@medplum/fhirtypes';
import type { MockClient } from '@medplum/mock';
import type { JSX } from 'react';
import { installFindStub } from '../stories/mockFind';
import { installValueSetStub } from '../stories/mockValueSet';
import {
  AuthorizationValueSets,
  buildProposedAppointment,
  DIAGNOSIS_VALUE_SET,
  DiagnosisCodes,
  DrRiveraPractitioner,
  DrRiveraSchedule,
  ElderJordanPatient,
  ExamRoomASchedule,
  InfusionService,
  MainClinic,
  MRN_SYSTEM,
  PROCEDURE_VALUE_SET,
  ProcedureCodes,
  SatelliteClinic,
  SurgeryService,
  TelehealthService,
  Ultrasound1Device,
  UltrasoundImagingService,
  UntypedMrnPatient,
  YoungerJordanPatient,
} from '../stories/scheduling';
import {
  clickAutocompleteOption,
  installAutocompleteTimers,
  removePill,
  settleAutocomplete,
  typeInAutocomplete,
} from '../test-utils/asyncAutocomplete';
import {
  addRow,
  bookButton,
  changeSite,
  chooseActor,
  chooseAuthorizedService,
  chooseDay,
  chooseFirstOfferedTime,
  chooseImagingService,
  choosePatient,
  chooseRepeat,
  chooseSecondOfferedTime,
  chooseSite,
  chosenTimeField,
  clickBook,
  codePill,
  confirmMedicalNecessity,
  createCode,
  dayCell,
  dragDays,
  enterAuthorizationDetails,
  enterCode,
  field,
  fillAuthorizedBooking,
  fillBooking,
  findRequests,
  hasPill,
  isBefore,
  lastFindEnd,
  lastFindParams,
  lastFindStart,
  medicalNecessityBox,
  MONDAY_MORNING,
  openRoleField,
  patientDetail,
  searchField,
  setupBookingClient,
  shiftChooseDay,
  showMoreDays,
  showNextMonth,
} from '../test-utils/bookingForm';
import type { ProposalFormTestProps } from '../test-utils/formsWithDraft';
import { ProposalFormWithDraft } from '../test-utils/formsWithDraft';
import { act, fireEvent, renderWithMedplum, screen, waitFor, within } from '../test-utils/render';
import type { TourTargetId } from '../TourTarget';
import { createActorRequirement } from './AppointmentFinder.schedules';
import { AppointmentProposalForm } from './AppointmentProposalForm';
import { useBookingDraft } from './useBookingDraft';

/** The timezone the fixtures' visit type is held in, which is not the runner's. */
const SITE_TIMEZONE = 'America/New_York';

installAutocompleteTimers();

/** Stands in for whoever writes the booking. */
const onSubmit = vi.fn();

function setup(medplum: MockClient, props?: Partial<ProposalFormTestProps>): void {
  const element: JSX.Element = (
    <ProposalFormWithDraft onSubmit={onSubmit} defaultServiceFacility={MainClinic} {...props} />
  );
  renderWithMedplum(element, medplum);
}

/**
 * The proposal the form handed over, as it assembled it.
 * @returns The appointment `onSubmit` was called with.
 */
function proposedAppointment(): Appointment {
  const [proposal] = onSubmit.mock.calls[0] as [Appointment];
  return proposal;
}

/**
 * Strips the name a Schedule copied onto its actor.
 *
 * `Schedule.actor.display` is optional, and plenty of real projects never write
 * it — which is the case where the name has to come from the actor itself.
 *
 * @param schedule - The schedule to strip.
 * @returns The same schedule, with no name on any of its actors.
 */
function withoutActorDisplay(schedule: WithId<Schedule>): WithId<Schedule> {
  return { ...schedule, actor: schedule.actor.map(({ display: _display, ...actor }) => actor) };
}

describe('AppointmentProposalForm', () => {
  let medplum: MockClient;
  let restoreFind: () => void;
  let restoreValueSets: () => void;

  beforeEach(async () => {
    vi.setSystemTime(MONDAY_MORNING);
    onSubmit.mockClear();
    onSubmit.mockResolvedValue(undefined);
    medplum = await setupBookingClient();
    restoreFind = installFindStub(medplum);
    restoreValueSets = installValueSetStub(medplum, AuthorizationValueSets);
  });

  afterEach(() => {
    restoreValueSets();
    restoreFind();
  });

  describe('Choosing the resources a visit is held on', () => {
    test('Offers a field for all three roles', async () => {
      setup(medplum);
      await chooseImagingService();

      expect(field(/provider/i)).toBeInTheDocument();
      expect(field(/room/i)).toBeInTheDocument();
      expect(field(/device/i)).toBeInTheDocument();
    });

    test('Offers nothing to type into until a visit type is chosen', async () => {
      setup(medplum);
      await settleAutocomplete();

      for (const role of [/^Provider$/, /^Room$/, /^Device$/]) {
        expect(screen.queryByRole('searchbox', { name: role })).not.toBeInTheDocument();
        expect(screen.getByText(role)).toBeInTheDocument();
      }

      await chooseImagingService();

      expect(field(/provider/i)).toBeInTheDocument();
    });

    test('Offers no search until a provider, room, or device is named, and says so', async () => {
      const get = vi.spyOn(medplum, 'get');
      setup(medplum);
      await chooseImagingService();

      expect(screen.getByText('Choose at least one provider, room, or device first.')).toBeInTheDocument();
      expect(findRequests(get)).toHaveLength(0);

      // A room holds a schedule of its own, so it is enough to book against.
      await chooseActor(/room/i, 'exam', 'Exam Room A');

      expect(await screen.findAllByTestId(/^slot-group-/)).not.toHaveLength(0);
      expect(screen.queryByText('Choose at least one provider, room, or device first.')).not.toBeInTheDocument();
    });

    test('Searches against the provider alone when the room and device are left empty', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

      const [group] = await screen.findAllByTestId(/^slot-group-/);
      expect(within(group).getByText('Dr. Maya Rivera')).toBeInTheDocument();
      expect(within(group).queryByText('Exam Room A')).not.toBeInTheDocument();
    });

    test('Still offers a role the visit type has nothing configured for', async () => {
      setup(medplum);
      await chooseImagingService();

      const input = await openRoleField(/device/i);
      await typeInAutocomplete(input, 'nosuchdevice');

      expect(input).toBeEnabled();
      expect(await screen.findByText('No devices found')).toBeInTheDocument();
    });

    test('Two providers in one row are alternatives, each searched on its own', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseActor(/provider/i, 'oka', 'Dr. Tunde Okafor');

      // Either of them will do, so each is a `$find` of its own and the times they
      // offer are listed apart rather than intersected. Now that each day gets its
      // own card, distinct groups are counted by testid, not length.
      const groups = await screen.findAllByTestId(/^slot-group-/);
      const distinct = new Map(groups.map((group) => [group.dataset.testid as string, group]));
      expect(distinct.size).toBe(2);

      // Each set holds one of them, and neither holds both.
      for (const group of distinct.values()) {
        const holdsRivera = within(group).queryByText('Dr. Maya Rivera') !== null;
        const holdsOkafor = within(group).queryByText('Dr. Tunde Okafor') !== null;
        expect(holdsRivera).not.toBe(holdsOkafor);
      }
    });

    test('A second provider row names a provider who also attends', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await addRow('provider');
      await chooseActor(/^and additional$/i, 'oka', 'Dr. Tunde Okafor');

      // One set of actors, not two: a row each is a second provider the visit needs,
      // so `$find` intersects their schedules in a single request.
      const groups = await screen.findAllByTestId(/^slot-group-/);
      expect(new Set(groups.map((group) => group.dataset.testid)).size).toBe(1);
      expect(within(groups[0]).getByText('Dr. Maya Rivera')).toBeInTheDocument();
      expect(within(groups[0]).getByText('Dr. Tunde Okafor')).toBeInTheDocument();
    });

    test('Rows that cannot all be filled are said so under the rows themselves', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await addRow('provider');
      await chooseActor(/^and additional$/i, 'riv', 'Dr. Maya Rivera');

      // Nobody attends their own appointment twice. The time search says it is blocked,
      // and the provider rows say which rows blocked it, so the two halves of the answer
      // sit where each is of use.
      expect(screen.getByText('Nobody can fill every row at once.')).toBeInTheDocument();
      const providers = screen.getByRole('group', { name: 'Provider' });
      expect(within(providers).getByRole('alert')).toHaveTextContent('Name someone else in one of them.');

      // The rooms and devices were answerable, so nothing is said against them.
      expect(screen.getAllByRole('alert')).toHaveLength(1);
      expect(screen.queryAllByTestId(/^slot-group-/)).toHaveLength(0);
    });

    test('Searches a round of the alternatives at a time, and offers the rest', async () => {
      setup(medplum);
      await chooseImagingService();
      // Two providers, two rooms and two devices is eight ways of holding the visit,
      // which is more than one round.
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseActor(/provider/i, 'oka', 'Dr. Tunde Okafor');
      await chooseActor(/room/i, 'exam room a', 'Exam Room A');
      await chooseActor(/room/i, 'exam room b', 'Exam Room B');
      await chooseActor(/device/i, 'ultrasound 1', 'Ultrasound 1 (Main Campus)');
      await chooseActor(/device/i, 'ultrasound 2', 'Ultrasound 2 (Main Campus)');

      expect(await screen.findByText('Showing times for 6 of 8 ways of holding this visit.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Search more options' })).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Search more options' }));
      });
      await settleAutocomplete();

      expect(screen.queryByRole('button', { name: 'Search more options' })).not.toBeInTheDocument();
    });

    test('Reports nothing found as "not yet" while rounds are still unsearched', async () => {
      // Nothing on offer for anybody, so the empty state is what is on screen for
      // the whole of both rounds.
      restoreFind();
      restoreFind = installFindStub(medplum, { empty: true });

      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseActor(/provider/i, 'oka', 'Dr. Tunde Okafor');
      await chooseActor(/room/i, 'exam room a', 'Exam Room A');
      await chooseActor(/room/i, 'exam room b', 'Exam Room B');
      await chooseActor(/device/i, 'ultrasound 1', 'Ultrasound 1 (Main Campus)');
      await chooseActor(/device/i, 'ultrasound 2', 'Ultrasound 2 (Main Campus)');

      // "None available" would report an answer to a question two of the eight ways
      // of holding this visit have not been asked yet.
      expect(await screen.findByText('No times yet for the options searched so far.')).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Search more options' }));
      });
      await settleAutocomplete();

      expect(await screen.findByText('No times are available for this selection.')).toBeInTheDocument();
    });
  });

  describe('Naming the actors a time is offered by', () => {
    test('Names them from their own resources when the Schedules never did', async () => {
      // `$find` copies `Schedule.actor` into the times it offers, so a project that
      // never wrote a `display` gets proposals naming bare references. The resources
      // behind them were already read to offer the actors in the first place.
      await medplum.updateResource(withoutActorDisplay(DrRiveraSchedule));
      await medplum.updateResource(withoutActorDisplay(ExamRoomASchedule));

      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseActor(/room/i, 'exam', 'Exam Room A');

      const [group] = await screen.findAllByTestId(/^slot-group-/);
      expect(within(group).getByText('Dr. Maya Rivera')).toBeInTheDocument();
      expect(within(group).getByText('Exam Room A')).toBeInTheDocument();
      expect(within(group).queryByText(/^Practitioner\//)).not.toBeInTheDocument();
      expect(within(group).queryByText(/^Location\//)).not.toBeInTheDocument();
    });

    test('Names them the same way above the Book button', async () => {
      await medplum.updateResource(withoutActorDisplay(DrRiveraSchedule));

      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseFirstOfferedTime();

      expect(bookButton()).toHaveAccessibleDescription('Provider: Dr. Maya Rivera');
    });
  });

  describe('Narrowing resources to the chosen site', () => {
    test('Offers a room that belongs to a place inside the chosen site', async () => {
      setup(medplum, { defaultServiceFacility: MainClinic, defaultService: UltrasoundImagingService });
      await settleAutocomplete();

      await openRoleField(/room/i);

      // Exam Room B is `partOf` the second floor, which is `partOf` the clinic.
      expect(await screen.findByText('Exam Room B')).toBeInTheDocument();
      expect(screen.getByText('Exam Room A')).toBeInTheDocument();
      expect(screen.queryByText('Satellite Exam Room')).not.toBeInTheDocument();
    });

    test('Offers a device kept inside the chosen site', async () => {
      const sitedDevice: Device = { ...Ultrasound1Device, location: { reference: 'Location/second-floor' } };
      await medplum.updateResource(sitedDevice);
      setup(medplum, { defaultServiceFacility: MainClinic, defaultService: UltrasoundImagingService });
      await settleAutocomplete();

      await openRoleField(/device/i);

      expect(await screen.findByText('Ultrasound 1 (Main Campus)')).toBeInTheDocument();
    });

    test('Offers a provider whose role names the chosen site', async () => {
      // Dr. Martinez's role names the main clinic itself, the only way a provider is sited.
      setup(medplum, { defaultServiceFacility: MainClinic, defaultService: SurgeryService });
      await settleAutocomplete();

      const input = await openRoleField(/provider/i);
      await typeInAutocomplete(input, 'mart');

      expect(await screen.findByText('Dr. Maria Martinez')).toBeInTheDocument();
    });

    test('Leaves out a provider whose roles name another site', async () => {
      setup(medplum, { defaultServiceFacility: SatelliteClinic, defaultService: SurgeryService });
      await settleAutocomplete();

      const input = await openRoleField(/provider/i);
      await typeInAutocomplete(input, 'mart');

      expect(await screen.findByText('No providers found')).toBeInTheDocument();
      expect(screen.queryByText('Dr. Maria Martinez')).not.toBeInTheDocument();
    });

    test('Leaves out a provider sited inside the chosen site rather than at it, while offering a room there', async () => {
      // A room is sited by walking `partOf`; a provider only by a role naming the
      // site exactly.
      setup(medplum, { defaultServiceFacility: MainClinic, defaultService: UltrasoundImagingService });
      await settleAutocomplete();

      await openRoleField(/provider/i);
      expect(await screen.findByText('Dr. Maya Rivera')).toBeInTheDocument();
      expect(screen.queryByText('Dr. Ama Osei')).not.toBeInTheDocument();

      await openRoleField(/room/i);
      expect(await screen.findByText('Exam Room B')).toBeInTheDocument();
    });

    test('Keeps a resource that records nothing about where it is', async () => {
      setup(medplum, { defaultServiceFacility: SatelliteClinic, defaultService: UltrasoundImagingService });
      await settleAutocomplete();

      await openRoleField(/device/i);

      // The devices record no location at all.
      expect(await screen.findByText('Ultrasound 1 (Main Campus)')).toBeInTheDocument();
    });
  });

  describe('Choosing where the visit is held', () => {
    test('Asks for the site before anything else', async () => {
      setup(medplum, { defaultServiceFacility: undefined });
      await settleAutocomplete();

      expect(screen.queryByRole('searchbox', { name: /visit type/i })).not.toBeInTheDocument();
      expect(screen.getByText('Choose a service facility first.')).toBeInTheDocument();

      await chooseSite('Main', 'Uro Associates - Main Clinic');

      expect(field(/visit type/i)).toBeInTheDocument();
      expect(screen.getByText('Choose a visit type first.')).toBeInTheDocument();
    });

    test('Leaves a room and a bed out of the site field', async () => {
      setup(medplum, { defaultServiceFacility: undefined });

      // Unscoped: a search that came back with nothing leaves no dropdown to scope to.
      await typeInAutocomplete(field(/service facility/i), 'Exam Room A');

      expect(await screen.findByText('Nothing found')).toBeInTheDocument();
      expect(screen.queryByText('Exam Room A')).not.toBeInTheDocument();
      expect(screen.queryByText('Exam Room A Bed 1')).not.toBeInTheDocument();
    });

    test('Offers a Location that records no physical type', async () => {
      setup(medplum, { defaultServiceFacility: undefined });

      const listbox = await searchField(/service facility/i, 'Uro Associates');

      // Neither clinic declares one, and nothing requires it: the field excludes what
      // says it is a room rather than admitting only what says site.
      expect(within(listbox).getByText('Uro Associates - Main Clinic')).toBeInTheDocument();
      expect(within(listbox).getByText('Uro Associates - Satellite')).toBeInTheDocument();
    });

    test('Leaves out a site that is inactive because it is not live yet', async () => {
      await medplum.createResource({ resourceType: 'Location', name: 'Uro Associates - North', status: 'inactive' });
      setup(medplum, { defaultServiceFacility: undefined });

      const listbox = await searchField(/service facility/i, 'Uro Associates');

      // Neither clinic records a status, and both are still offered.
      expect(within(listbox).getByText('Uro Associates - Main Clinic')).toBeInTheDocument();
      expect(within(listbox).getByText('Uro Associates - Satellite')).toBeInTheDocument();
      expect(within(listbox).queryByText('Uro Associates - North')).not.toBeInTheDocument();
    });

    test('Narrows the visit types to the chosen site', async () => {
      setup(medplum, { defaultServiceFacility: undefined });
      await chooseSite('Satellite', 'Uro Associates - Satellite');

      await typeInAutocomplete(field(/visit type/i), 'Ultrasound');

      // Imaging names the main clinic, and only a visit type naming this site exactly
      // is offered at it.
      expect(await screen.findByText('Nothing found')).toBeInTheDocument();
      expect(screen.queryByText('Ultrasound Imaging')).not.toBeInTheDocument();
    });
  });

  describe('Offering only times every named resource is free', () => {
    test('Offers the times the named resources share', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseActor(/room/i, 'exam', 'Exam Room A');

      const groups = await screen.findAllByTestId(/^slot-group-/);
      expect(new Set(groups.map((group) => group.dataset.testid)).size).toBe(1);
      expect(within(groups[0]).getByText('Dr. Maya Rivera')).toBeInTheDocument();
      expect(within(groups[0]).getByText('Exam Room A')).toBeInTheDocument();
    });

    test('Says so when the search offers nothing', async () => {
      restoreFind();
      restoreFind = installFindStub(medplum, { empty: true });
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

      expect(await screen.findByText('No times are available for this selection.')).toBeInTheDocument();
    });

    test('Replaces the times when another day is chosen', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      expect(await screen.findByText(/Monday, August 17/)).toBeInTheDocument();

      await chooseDay('18');

      await waitFor(() => expect(screen.getByText(/Tuesday, August 18/)).toBeInTheDocument());
      expect(screen.queryByText(/Monday, August 17/)).not.toBeInTheDocument();
    });

    test('Searches today from now rather than from midnight', async () => {
      const get = vi.spyOn(medplum, 'get');
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

      // The calendar hands back local midnight, so picking today must not walk the
      // floor back: `$find` honours whatever `start` it is given, and would answer
      // with times that have already passed.
      await chooseDay('17');

      const start = lastFindStart(get);
      expect(start).toBeDefined();
      // Local midnight would be 07:00Z on this clock; the floor must not go back there.
      expect(new Date(start as string).getTime()).toBeGreaterThanOrEqual(MONDAY_MORNING.getTime());
    });
  });

  describe('Showing several days at a time', () => {
    test('Offers the day picked, and none of the days around it', async () => {
      const get = vi.spyOn(medplum, 'get');
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

      expect(await screen.findByText(/Monday, August 17/)).toBeInTheDocument();
      // "Show more days" is what asks for the days after; a click asks only for its own.
      expect(screen.queryByText(/Tuesday, August 18/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Wednesday, August 19/)).not.toBeInTheDocument();

      await chooseDay('20');

      expect(await screen.findByText(/Thursday, August 20/)).toBeInTheDocument();
      expect(screen.queryByText(/Friday, August 21/)).not.toBeInTheDocument();
      // The window closes on the 21st because that is the site's next midnight; no time on
      // the 21st itself fits inside it.
      expect(new Date(lastFindParams(get)?.get('end') as string).getDate()).toBe(21);
    });

    test('Asks about the one day picked, with a page wide enough for it', async () => {
      const get = vi.spyOn(medplum, 'get');
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

      const params = lastFindParams(get) as URLSearchParams;
      // `$find` only offers a time that fits inside the window, so one day is asked about
      // up to the following midnight rather than to the last instant of the day itself.
      expect(new Date(params.get('end') as string).getDate()).toBe(18);
      expect(Number(params.get('_count'))).toBe(288);
    });

    test('Adds the next two days under the ones already on screen', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await screen.findByText(/Monday, August 17/);

      await showMoreDays();

      expect(await screen.findByText(/Tuesday, August 18/)).toBeInTheDocument();
      expect(screen.getByText(/Wednesday, August 19/)).toBeInTheDocument();
      // Appended, not replaced: the days already answered stay on screen.
      expect(screen.getByText(/Monday, August 17/)).toBeInTheDocument();
    });

    test('Asks only about the days it is adding', async () => {
      const get = vi.spyOn(medplum, 'get');
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await screen.findByText(/Monday, August 17/);

      await showMoreDays();

      // Not the days already answered: re-asking would waste a request per click. It opens
      // on the midnight the first window closed on, which is the site's rather than the
      // viewer's: midnight in Eastern time is 04:00 UTC, the clock the runner keeps.
      expect(lastFindStart(get)).toBe('2026-08-18T04:00:00.000Z');
      expect(Number(lastFindParams(get)?.get('_count'))).toBe(576);
    });

    test('Names a day that offers nothing, so nothing is missing but the days nobody asked about', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

      // 21st is a Friday; the clinic keeps no hours on the weekend "Show more days" reaches into.
      await chooseDay('21');
      await screen.findByText(/Friday, August 21/);

      await showMoreDays();

      expect(await screen.findByText(/Saturday, August 22/)).toBeInTheDocument();
      expect(screen.getByText(/Sunday, August 23/)).toBeInTheDocument();
      expect(screen.getAllByText('No times are offered on this day.')).toHaveLength(2);
    });

    test('Marks the days on show against the calendar, widening the range as it grows', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await screen.findByText(/Monday, August 17/);

      // Which days the times below belong to is otherwise only in their headings.
      expect(dayCell('17').className).toContain('selected');
      expect(dayCell('18').closest('td')?.className).not.toContain('inRange');

      await showMoreDays();

      await waitFor(() => expect(dayCell('18').closest('td')?.className).toContain('inRange'));
      expect(dayCell('19').closest('td')?.className).toContain('inRange');
      expect(dayCell('20').closest('td')?.className).not.toContain('inRange');
      // "Show more days" widens the range on show, so its new far end is marked
      // too, the same as the day first picked.
      expect(dayCell('17').className).toContain('selected');
      expect(dayCell('19').className).toContain('selected');
    });

    test('Nests the day headings under the column heading', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

      expect(screen.getByRole('heading', { level: 5, name: 'Select a time' })).toBeInTheDocument();
      expect(await screen.findByRole('heading', { level: 6, name: /Monday, August 17/ })).toBeInTheDocument();
    });

    test('Puts the added days away when the named resources change', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await screen.findByText(/Monday, August 17/);
      await showMoreDays();
      expect(await screen.findByText(/Wednesday, August 19/)).toBeInTheDocument();

      await chooseActor(/provider/i, 'oka', 'Dr. Tunde Okafor');

      // The times on screen were one provider's alone, not times the pair share.
      await waitFor(() => expect(screen.queryByText(/Wednesday, August 19/)).not.toBeInTheDocument());
      expect(await screen.findByText(/Monday, August 17/)).toBeInTheDocument();
    });
  });

  describe('Choosing several days at once', () => {
    /** Gets as far as a time search open on the day the form starts on. */
    async function openFinder(): Promise<void> {
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await screen.findByText(/Monday, August 17/);
    }

    test('Searches every day a drag covered', async () => {
      setup(medplum);
      await openFinder();

      await dragDays('17', '21');

      expect(await screen.findByText(/Friday, August 21/)).toBeInTheDocument();
      expect(screen.getByText(/Monday, August 17/)).toBeInTheDocument();
      expect(screen.getByText(/Thursday, August 20/)).toBeInTheDocument();
      // Stopped at the Friday, so the weekend after it was never asked about.
      expect(screen.queryByText(/Saturday, August 22/)).not.toBeInTheDocument();
    });

    test('Asks about the whole stretch in one window, not one request per day', async () => {
      const get = vi.spyOn(medplum, 'get');
      setup(medplum);
      await openFinder();
      get.mockClear();

      await dragDays('17', '21');

      // `$find` pages a window at once: one request for all five days, wide enough to hold them.
      expect(findRequests(get)).toHaveLength(1);
      const params = lastFindParams(get) as URLSearchParams;
      expect(new Date(params.get('end') as string).getDate()).toBe(22);
      expect(Number(params.get('_count'))).toBe(1000);
    });

    test('Marks both ends of a stretch that was picked on purpose', async () => {
      setup(medplum);
      await openFinder();

      await dragDays('17', '21');

      // Unlike a picked day, where only that day is marked: every day of a picked
      // stretch was asked for, so every day is marked.
      await waitFor(() => expect(dayCell('21').className).toContain('selected'));
      expect(dayCell('17').className).toContain('selected');
      expect(dayCell('19').closest('td')?.className).toContain('inRange');
      expect(dayCell('22').closest('td')?.className).not.toContain('inRange');
    });

    test('Shift-clicking widens the days searched, holding the end it is not moving', async () => {
      const get = vi.spyOn(medplum, 'get');
      setup(medplum);
      await openFinder();
      await chooseDay('18');
      await screen.findByText(/Tuesday, August 18/);

      await shiftChooseDay('21');

      expect(await screen.findByText(/Friday, August 21/)).toBeInTheDocument();
      // Grew from the day picked, rather than starting over at the day shift-clicked.
      expect(screen.getByText(/Tuesday, August 18/)).toBeInTheDocument();
      expect(new Date(lastFindParams(get)?.get('end') as string).getDate()).toBe(22);
    });

    test('Searches a stretch reaching back over today from now rather than from midnight', async () => {
      const get = vi.spyOn(medplum, 'get');
      setup(medplum);
      await openFinder();
      await chooseDay('20');
      await screen.findByText(/Thursday, August 20/);

      // 17th is today: the stretch now reaches back over a day already under way.
      await shiftChooseDay('17');

      expect(await screen.findByText(/Monday, August 17/)).toBeInTheDocument();
      const start = new Date(lastFindStart(get) as string);
      expect(start.getTime()).toBeGreaterThanOrEqual(MONDAY_MORNING.getTime());
    });

    test('Refuses a stretch longer than one `$find` window', async () => {
      const get = vi.spyOn(medplum, 'get');
      setup(medplum);
      await openFinder();
      get.mockClear();

      await showNextMonth();
      await shiftChooseDay('20');

      // Caught before the request, not by a refusal coming back.
      expect(await screen.findByText('Choose at most 31 days at a time.')).toBeInTheDocument();
      expect(findRequests(get)).toHaveLength(0);
    });

    test('Adds days under a stretch that was picked', async () => {
      setup(medplum);
      await openFinder();
      await dragDays('17', '21');
      await screen.findByText(/Friday, August 21/);

      await showMoreDays();

      expect(await screen.findByText(/Saturday, August 22/)).toBeInTheDocument();
      expect(screen.getByText(/Sunday, August 23/)).toBeInTheDocument();
      expect(screen.getByText(/Monday, August 17/)).toBeInTheDocument();
    });

    test('Puts the added days away back to the stretch that was picked', async () => {
      setup(medplum);
      await openFinder();
      await dragDays('17', '21');
      await screen.findByText(/Friday, August 21/);
      await showMoreDays();
      expect(await screen.findByText(/Sunday, August 23/)).toBeInTheDocument();

      await chooseActor(/provider/i, 'oka', 'Dr. Tunde Okafor');

      // Only what "Show more days" added goes away; the picked stretch stays as the search.
      await waitFor(() => expect(screen.queryByText(/Sunday, August 23/)).not.toBeInTheDocument());
      expect(screen.getByText(/Friday, August 21/)).toBeInTheDocument();
      expect(screen.getByText(/Monday, August 17/)).toBeInTheDocument();
    });

    test('Keeps the chosen time when a stretch is picked', async () => {
      setup(medplum);
      await openFinder();
      await chooseFirstOfferedTime();
      const chosen = chosenTimeField()?.value;
      expect(chosen).toBeDefined();

      await dragDays('17', '21');

      // Which days are on show says nothing about the time already chosen.
      expect(chosenTimeField()).toHaveValue(chosen);
    });
  });

  describe('Reading times in the site’s timezone', () => {
    test('Shows an offered time as the time at the site', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

      const [group] = await screen.findAllByTestId(/^slot-group-/);
      const [firstTime] = within(group).getAllByRole('button');
      // The stub lays times on the clinic's open hours in the runner's timezone, so the
      // label is that instant read at the site rather than 9:00 repeated.
      const start = new Date(2026, 7, 17, 9, 0, 0);

      expect(firstTime).toHaveTextContent(
        new Intl.DateTimeFormat(undefined, {
          timeZone: SITE_TIMEZONE,
          hour: 'numeric',
          minute: '2-digit',
          // The viewer under the test runner does not share the site's timezone, so the zone is
          // named beside the time.
          timeZoneName: 'shortGeneric',
        }).format(start)
      );
    });

    test('Names the zone on the time that is about to be booked', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseFirstOfferedTime();

      // The last time read before booking says which clock it is on, like the times offered.
      expect(chosenTimeField()?.value).toMatch(/\bET$/);
    });

    test('Asks for the day as the site keeps it, not as the booker does', async () => {
      const get = vi.spyOn(medplum, 'get');
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

      await chooseDay('18');

      // Bounded on the runner's clock this would run 00:00Z to 23:59Z, which is 8pm on the
      // 17th to 8pm on the 18th at the site: the clinic's morning missed, and its evening
      // fetched under the following day's heading.
      expect(lastFindStart(get)).toBe('2026-08-18T04:00:00.000Z');
      // `$find` only offers a time that fits inside the window, so it runs to the site's
      // next midnight: stopping short would drop the last hours the clinic is open.
      expect(lastFindEnd(get)).toBe('2026-08-19T04:00:00.000Z');
    });

    test('Records the instant the site-local time stands for', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      const label = await chooseFirstOfferedTime();

      expect(chosenTimeField()?.value).toContain(label);
    });
  });

  describe('Booking only a time that was offered', () => {
    test('Shows nothing standing in for a time before one is chosen', async () => {
      setup(medplum);
      await chooseImagingService();

      expect(chosenTimeField()).not.toBeInTheDocument();
      expect(screen.queryByRole('textbox', { name: /date|time/i })).not.toBeInTheDocument();
    });

    test('Shows the time that was picked in a field', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseActor(/room/i, 'exam', 'Exam Room A');

      expect(chosenTimeField()).not.toBeInTheDocument();
      const label = await chooseFirstOfferedTime();

      const chosen = chosenTimeField() as HTMLInputElement;
      expect(chosen.value).toContain(label);
      // Off the proposal, so what the form commits to is what `$book` would be handed.
      expect(chosen).toHaveAccessibleDescription('30 min visit');
      // A line each, under the action.
      expect(bookButton()).toHaveAccessibleDescription('Provider: Dr. Maya Rivera Room: Exam Room A');
      expect(isBefore(bookButton(), screen.getByText(/^Provider:/))).toBe(true);
      expect(isBefore(screen.getByText(/^Provider:/), screen.getByText(/^Room:/))).toBe(true);
    });

    test('Offers no way to type or amend the chosen time', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseFirstOfferedTime();

      const shown = (chosenTimeField() as HTMLInputElement).value;
      await act(async () => {
        fireEvent.change(chosenTimeField() as HTMLInputElement, { target: { value: 'Monday, August 17 at 11:59 PM' } });
      });

      expect(chosenTimeField()).toHaveAttribute('readonly');
      expect(chosenTimeField()?.value).toBe(shown);
      expect(screen.getAllByRole('textbox', { name: /date|time/i })).toHaveLength(1);
    });

    test('Keeps the times open on a pick, and flashes the time where it lands', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      const picked = await chooseFirstOfferedTime();

      const [firstGroup] = screen.getAllByTestId(/^slot-group-/);
      expect(within(firstGroup).getByRole('button', { name: picked })).toHaveAttribute('data-variant', 'filled');
      // Once: the browser would replay it each time the field is shown again.
      const pickedField = chosenTimeField();
      expect(pickedField?.className).toMatch(/justPicked/);
      fireEvent.animationEnd(pickedField as HTMLElement, { animationName: 'justPicked' });
      expect(pickedField?.className).not.toMatch(/justPicked/);

      // Picking again flashes it again, though the field never left the screen.
      await chooseFirstOfferedTime();
      expect(chosenTimeField()).not.toBe(pickedField);
      expect(chosenTimeField()?.className).toMatch(/justPicked/);
    });

    test('Keeps the chosen time when the day changes', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseFirstOfferedTime();
      const chosen = chosenTimeField()?.value;

      await chooseDay('18');

      expect(chosenTimeField()).toHaveValue(chosen);
    });
  });

  describe('Clearing answers that no longer hold', () => {
    test('Replacing the provider clears the time, so no booking can hold the old one', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseFirstOfferedTime();
      expect(bookButton()).toHaveAccessibleDescription(/Dr. Maya Rivera/);

      await removePill('Dr. Maya Rivera');
      await chooseActor(/provider/i, 'oka', 'Dr. Tunde Okafor');

      // A chosen time is a proposal carrying its own participants and Slots. Kept
      // through this it would book Dr. Rivera while the form showed Dr. Okafor, and
      // `$book` would accept it: that time genuinely was Dr. Rivera's.
      expect(chosenTimeField()).not.toBeInTheDocument();

      const label = await chooseFirstOfferedTime();

      const chosen = chosenTimeField() as HTMLInputElement;
      expect(chosen.value).toContain(label);
      expect(bookButton()).toHaveAccessibleDescription(/Dr. Tunde Okafor/);
      expect(bookButton()).not.toHaveAccessibleDescription(/Dr. Maya Rivera/);
    });

    test.each([
      ['added', async (): Promise<void> => chooseActor(/room/i, 'exam', 'Exam Room A')],
      ['removed', async (): Promise<void> => removePill('Exam Room A')],
    ])('A room %s after a time was chosen clears it', async (_change, changeRoom) => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      if (_change === 'removed') {
        await chooseActor(/room/i, 'exam', 'Exam Room A');
      }
      await chooseFirstOfferedTime();
      expect(chosenTimeField()).toBeInTheDocument();

      await changeRoom();

      // A time found without a room's availability is not a time that room is free for,
      // and one found with it does not hold once the room is dropped.
      expect(chosenTimeField()).not.toBeInTheDocument();
    });

    test('A resource change re-runs the search', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseFirstOfferedTime();

      await chooseActor(/room/i, 'exam', 'Exam Room A');

      const [group] = await screen.findAllByTestId(/^slot-group-/);
      expect(within(group).getByText('Dr. Maya Rivera')).toBeInTheDocument();
      expect(within(group).getByText('Exam Room A')).toBeInTheDocument();
    });

    test('Dropping the last provider takes the times away, and says what is needed', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await screen.findAllByTestId(/^slot-group-/);

      await removePill('Dr. Maya Rivera');

      expect(screen.queryAllByTestId(/^slot-group-/)).toHaveLength(0);
      expect(screen.getByText('Choose at least one provider, room, or device first.')).toBeInTheDocument();
    });

    test('Clears the chosen resources and time when the visit type changes', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseFirstOfferedTime();
      expect(chosenTimeField()).toBeInTheDocument();

      await removePill('Ultrasound Imaging');
      await typeInAutocomplete(field(/visit type/i), 'Bariatric');
      await clickAutocompleteOption('Bariatric Surgery');
      await settleAutocomplete();

      expect(chosenTimeField()).not.toBeInTheDocument();
      // A surviving pill would be handed back on the next pick, and searched against a
      // schedule the new visit type cannot book.
      expect(hasPill('Dr. Maya Rivera')).toBe(false);
    });

    test('Clears the chosen resources when the site changes', async () => {
      setup(medplum, { defaultService: UltrasoundImagingService });
      await settleAutocomplete();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      expect(hasPill('Dr. Maya Rivera')).toBe(true);

      // Taking the pill off is the first half of any change of site.
      await removePill('Uro Associates - Main Clinic');

      expect(hasPill('Dr. Maya Rivera')).toBe(false);
      // The imaging service is held there, so that answer stands.
      expect(hasPill('Ultrasound Imaging')).toBe(true);
    });

    test('Clears the visit type when the new site does not hold it', async () => {
      setup(medplum, { defaultService: SurgeryService });
      await settleAutocomplete();
      expect(hasPill('Bariatric Surgery')).toBe(true);

      // Surgery is held at the main clinic only.
      await changeSite('Uro Associates - Main Clinic', 'Satellite', 'Uro Associates - Satellite');

      expect(hasPill('Bariatric Surgery')).toBe(false);
    });

    test('Keeps a visit type the new site does hold', async () => {
      setup(medplum, { defaultServiceFacility: SatelliteClinic, defaultService: UltrasoundImagingService });
      await settleAutocomplete();

      await changeSite('Uro Associates - Satellite', 'Main Clinic', 'Uro Associates - Main Clinic');

      // The imaging service names the main clinic, so the answer still stands.
      expect(hasPill('Ultrasound Imaging')).toBe(true);
    });

    test('Keeps a visit type that names no location when the site changes, and offers it there', async () => {
      setup(medplum, { defaultServiceFacility: SatelliteClinic, defaultService: TelehealthService });
      await settleAutocomplete();
      expect(hasPill('Telehealth Consult')).toBe(true);

      await changeSite('Uro Associates - Satellite', 'Main Clinic', 'Uro Associates - Main Clinic');

      // Never tied to a site, so no site invalidates it.
      expect(hasPill('Telehealth Consult')).toBe(true);

      // The predicate here and the pair of searches behind the field are one rule spelled
      // twice, and only a test through both catches them drifting apart. The field hides
      // its search box while it holds an answer, so asking costs the pill just asserted.
      await removePill('Telehealth Consult');
      const listbox = await searchField(/visit type/i, 'Telehealth');
      expect(within(listbox).getByText('Telehealth Consult')).toBeInTheDocument();
    });

    test('Takes the times away when the visit type is cleared, and says so', async () => {
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await screen.findAllByTestId(/^slot-group-/);

      await removePill('Ultrasound Imaging');

      expect(screen.queryAllByTestId(/^slot-group-/)).toHaveLength(0);
      expect(screen.getByText('Choose a visit type first.')).toBeInTheDocument();
    });

    test('Reports the visit type as it changes', async () => {
      const onChangeService = vi.fn();
      setup(medplum, { onChangeService });

      await chooseImagingService();

      expect(onChangeService).toHaveBeenCalledWith(expect.objectContaining({ id: 'ultrasound-imaging' }));
    });
  });

  describe('Mounting the form', () => {
    test('Starts with the answers the host pre-filled', async () => {
      setup(medplum, {
        defaultServiceFacility: MainClinic,
        defaultService: UltrasoundImagingService,
        defaultPatient: ElderJordanPatient,
      });
      await settleAutocomplete();

      expect(screen.getByText(MainClinic.name as string)).toBeInTheDocument();
      expect(screen.getByText('Ultrasound Imaging')).toBeInTheDocument();
      expect(screen.getByText('Jordan Reyes')).toBeInTheDocument();
    });

    test('Reports the proposal as it is chosen, and its drop when the form goes away', async () => {
      const onChangeProposal = vi.fn();
      const { unmount } = renderWithMedplum(
        <ProposalFormWithDraft
          onSubmit={onSubmit}
          defaultServiceFacility={MainClinic}
          onChangeProposal={onChangeProposal}
        />,
        medplum
      );
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseFirstOfferedTime();
      await choosePatient('Jordan', patientDetail(ElderJordanPatient, '100041'));
      await clickBook();

      // Reported to the instant that got booked: a host drawing it is drawing the visit itself.
      const proposal = proposedAppointment();
      expect(onChangeProposal).toHaveBeenLastCalledWith(
        expect.objectContaining({ start: proposal.start, end: proposal.end })
      );

      unmount();
      expect(onChangeProposal).toHaveBeenLastCalledWith(undefined);
    });

    test('Reports the proposal being dropped when the actors change', async () => {
      const onChangeProposal = vi.fn();
      setup(medplum, { onChangeProposal });
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseFirstOfferedTime();
      expect(onChangeProposal).toHaveBeenLastCalledWith(expect.objectContaining({ start: expect.any(String) }));

      await chooseActor(/provider/i, 'oka', 'Dr. Tunde Okafor');

      expect(onChangeProposal).toHaveBeenLastCalledWith(undefined);
    });

    test('Reports the proposal, and keeps it when the host moves the day', async () => {
      const onChangeProposal = vi.fn();
      const { rerender } = renderWithMedplum(
        <ProposalFormWithDraft
          onSubmit={onSubmit}
          defaultServiceFacility={MainClinic}
          onChangeProposal={onChangeProposal}
        />,
        medplum
      );
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseFirstOfferedTime();
      expect(onChangeProposal).toHaveBeenLastCalledWith(
        expect.objectContaining({ resourceType: 'Appointment', status: 'proposed', start: expect.any(String) })
      );

      const proposal = onChangeProposal.mock.lastCall?.[0];

      // Searching another day leaves the time chosen, so a host drawing it keeps drawing
      // what Book would book.
      rerender(
        <ProposalFormWithDraft
          onSubmit={onSubmit}
          defaultServiceFacility={MainClinic}
          onChangeProposal={onChangeProposal}
          defaultStart={new Date(2026, 8, 2)}
        />
      );
      expect(onChangeProposal).toHaveBeenLastCalledWith(proposal);
    });

    test('Opens the time search on the day the host named', async () => {
      // In the following month, so the month the calendar would otherwise open on
      // cannot pass this by accident.
      setup(medplum, { defaultService: UltrasoundImagingService, defaultStart: new Date(2026, 8, 2, 0, 0, 0) });
      await settleAutocomplete();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

      expect(await screen.findByText(/Wednesday, September 2/)).toBeInTheDocument();
    });

    test('Opens on today when the day the host named has gone', async () => {
      setup(medplum, { defaultService: UltrasoundImagingService, defaultStart: new Date(2026, 7, 10, 0, 0, 0) });
      await settleAutocomplete();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

      // Floored to now rather than searching from the stale day named.
      expect(await screen.findByText(/Monday, August 17/)).toBeInTheDocument();
      expect(screen.queryByText(/August 10/)).not.toBeInTheDocument();
    });
  });

  describe('Jumping to a month', () => {
    test('Moves the calendar to the month picked from its label', async () => {
      setup(medplum, { defaultService: UltrasoundImagingService });
      await settleAutocomplete();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

      fireEvent.click(screen.getByRole('button', { name: 'August 2026' }));
      fireEvent.click(screen.getByRole('button', { name: 'Nov' }));

      expect(screen.getByRole('button', { name: 'November 2026' })).toBeInTheDocument();
    });

    test('Offers no month before today', async () => {
      setup(medplum, { defaultService: UltrasoundImagingService });
      await settleAutocomplete();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

      fireEvent.click(screen.getByRole('button', { name: 'August 2026' }));

      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Jul' }).disabled).toBe(true);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Aug' }).disabled).toBe(false);
    });
  });

  describe('Showing the offered times to a host', () => {
    function offerTimes(): Appointment[] {
      const times = ['2026-08-17T14:00:00.000Z', '2026-08-17T14:30:00.000Z'].map((start) =>
        buildProposedAppointment({
          start,
          durationMinutes: 60,
          scheduleReferences: [getReferenceString(DrRiveraSchedule)],
          actorReferences: [getReferenceString(DrRiveraPractitioner)],
          serviceId: UltrasoundImagingService.id,
        })
      );
      restoreFind();
      restoreFind = installFindStub(medplum, { appointments: times });
      return times;
    }

    async function searchForRivera(props?: Partial<ProposalFormTestProps>): Promise<HTMLElement[]> {
      setup(medplum, { defaultService: UltrasoundImagingService, ...props });
      await settleAutocomplete();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      const [group] = await screen.findAllByTestId(/^slot-group-/);
      return within(group).getAllByRole('button');
    }

    test('Reports the time under the pointer or focus, and undefined once it leaves or the times go', async () => {
      const [early, late] = offerTimes();
      const onHoverAppointment = vi.fn();
      const [first, second] = await searchForRivera({ onHoverAppointment });

      fireEvent.mouseEnter(first);
      expect(onHoverAppointment).toHaveBeenLastCalledWith(early);
      fireEvent.mouseLeave(first);
      expect(onHoverAppointment).toHaveBeenLastCalledWith(undefined);
      fireEvent.focus(second);
      expect(onHoverAppointment).toHaveBeenLastCalledWith(late);
      fireEvent.blur(second);
      expect(onHoverAppointment).toHaveBeenLastCalledWith(undefined);

      // Removed while under the pointer, so it gets no leave.
      fireEvent.mouseEnter(first);
      onHoverAppointment.mockClear();
      await removePill('Dr. Maya Rivera');
      expect(onHoverAppointment.mock.calls).toEqual([[undefined]]);
    });

    test('Marks the highlighted time, matched by value', async () => {
      const [, late] = offerTimes();
      const [first, second] = await searchForRivera({ highlightedAppointment: { ...late } });

      expect(second).toHaveAttribute('data-variant', 'light');
      expect(first).toHaveAttribute('data-variant', 'outline');
    });

    test('Marks the picked time as pressed', async () => {
      offerTimes();
      await searchForRivera();

      await chooseSecondOfferedTime();

      const [group] = screen.getAllByTestId(/^slot-group-/);
      const [first, second] = within(group).getAllByRole('button');
      expect(second).toHaveAttribute('aria-pressed', 'true');
      expect(first).toHaveAttribute('aria-pressed', 'false');
    });
  });

  describe('Identifying the patient', () => {
    test('Asks for the patient between the visit type and the provider', async () => {
      setup(medplum);
      await settleAutocomplete();

      expect(isBefore(field(/visit type/i), field(/patient/i))).toBe(true);
      expect(isBefore(field(/patient/i), screen.getByText(/^Provider$/))).toBe(true);
    });

    test('Offers patients matching the name typed', async () => {
      setup(medplum);
      await typeInAutocomplete(field(/patient/i), 'Whitfield');

      expect(await screen.findByText('Sam Whitfield')).toBeInTheDocument();
      expect(screen.queryByText('Jordan Reyes')).not.toBeInTheDocument();
    });

    test('Tells apart two patients who share a name', async () => {
      setup(medplum);
      await typeInAutocomplete(field(/patient/i), 'Jordan');

      // The name is on both rows, so the birth date and the medical record
      // number under it are the only things separating them.
      expect(await screen.findByText(patientDetail(ElderJordanPatient, '100041'))).toBeInTheDocument();
      expect(screen.getByText(patientDetail(YoungerJordanPatient))).toBeInTheDocument();
      expect(screen.getAllByText('Jordan Reyes')).toHaveLength(2);
    });

    test('Lists a patient with no medical record number by name and birth date', async () => {
      setup(medplum);
      await typeInAutocomplete(field(/patient/i), 'Jordan');

      // Hiding somebody because a number is missing would lose the patient, not
      // the ambiguity.
      expect(await screen.findByText(patientDetail(YoungerJordanPatient))).toBeInTheDocument();
    });

    test('Reads the medical record number from the system the host named', async () => {
      // Sam's identifier carries no type, so nothing but its system says what it
      // is. Without `mrnSystem` the same patient lists by birth date alone.
      setup(medplum, { mrnSystem: MRN_SYSTEM });
      await typeInAutocomplete(field(/patient/i), 'Whitfield');

      expect(await screen.findByText(patientDetail(UntypedMrnPatient, '100099'))).toBeInTheDocument();

      // Named that way, the number finds Sam too.
      await typeInAutocomplete(field(/patient/i), '100099');
      expect(await screen.findByText(patientDetail(UntypedMrnPatient, '100099'))).toBeInTheDocument();
    });

    test('Finds a patient by medical record number, and only by that number', async () => {
      setup(medplum);
      await typeInAutocomplete(field(/patient/i), '100041');

      expect(await screen.findByText(patientDetail(ElderJordanPatient, '100041'))).toBeInTheDocument();
      expect(screen.queryByText(patientDetail(YoungerJordanPatient))).not.toBeInTheDocument();

      // Sam's identifier is the same shape, but without `mrnSystem` nothing says it
      // is a medical record number, so matching it would offer a stranger's number.
      await typeInAutocomplete(field(/patient/i), '100099');
      expect(await screen.findByText('Nothing found')).toBeInTheDocument();
      expect(screen.queryByText('Sam Whitfield')).not.toBeInTheDocument();
    });

    test('Finds a patient by any of their medical record numbers, ahead of those named alike', async () => {
      // Numbered under the project's own system, and typed as a medical record
      // number by the outside record they arrived with.
      await medplum.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Pat'], family: 'Quinn' }],
        birthDate: '1970-08-09',
        identifier: [
          { type: { coding: [MRN_IDENTIFIER_TYPE] }, value: 'JOR' },
          { system: MRN_SYSTEM, value: '100100' },
        ],
      });
      setup(medplum, { mrnSystem: MRN_SYSTEM });

      // The row shows the typed number, but the project's own finds them too.
      await typeInAutocomplete(field(/patient/i), '100100');
      expect(await screen.findByText('Pat Quinn')).toBeInTheDocument();

      // All of Pat's other number, and the start of Jordan Reyes's name: the exact
      // number is the surer match, so it leads.
      await typeInAutocomplete(field(/patient/i), 'JOR');
      await screen.findAllByText('Jordan Reyes');
      const options = screen.getAllByRole('option');
      expect(options).toHaveLength(3);
      expect(options[0]).toHaveTextContent('Pat Quinn');
    });

    const DeceasedPatient: Patient = {
      resourceType: 'Patient',
      name: [{ given: ['Lee'], family: 'Whitfield' }],
      birthDate: '1940-02-03',
      deceasedDateTime: '2026-07-30T15:45:00.000Z',
      identifier: [{ type: { coding: [MRN_IDENTIFIER_TYPE] }, value: '100200' }],
    };
    const DECEASED_ERROR = "This patient is deceased and can't be booked.";

    test('Offers no patient who has died by name', async () => {
      await medplum.createResource(DeceasedPatient);
      setup(medplum);

      await typeInAutocomplete(field(/patient/i), 'Whitfield');
      expect(await screen.findByText('Sam Whitfield')).toBeInTheDocument();
      expect(screen.queryByText('Lee Whitfield')).not.toBeInTheDocument();
    });

    test('Finds a patient who has died by medical record number, but will not book them', async () => {
      await medplum.createResource(DeceasedPatient);
      setup(medplum);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseFirstOfferedTime();

      await choosePatient('100200', `Deceased · ${patientDetail(DeceasedPatient, '100200')}`);
      expect(screen.getByText(DECEASED_ERROR)).toBeInTheDocument();
      expect(bookButton()).toBeDisabled();

      await removePill('Lee Whitfield');
      expect(screen.queryByText(DECEASED_ERROR)).not.toBeInTheDocument();
      await choosePatient('Jordan', patientDetail(ElderJordanPatient, '100041'));
      expect(bookButton()).toBeEnabled();
    });

    test('Leaves the patient out of the search for times', async () => {
      const get = vi.spyOn(medplum, 'get');
      setup(medplum);
      await fillBooking();

      // `$find` proposes times on calendars and knows nothing about who the
      // visit is for; the patient is attached on the way to `$book`.
      const searched = get.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('find'));
      expect(searched.length).toBeGreaterThan(0);
      expect(searched.some((url) => url.includes('Patient'))).toBe(false);
    });

    test('Asks only the notes below the patient', async () => {
      setup(medplum);

      // Anything else the visit needs is one of the fields a practice configures.
      const inputs = [...screen.getAllByRole('searchbox'), ...screen.queryAllByRole('textbox')];
      expect(inputs.filter((input) => isBefore(field(/patient/i), input))).toEqual([
        screen.getByRole('textbox', { name: 'Notes' }),
      ]);
    });

    test('Names the patient as a required participant, once', async () => {
      setup(medplum);
      await fillBooking();
      await clickBook();

      const participants = proposedAppointment().participant.filter(
        (participant) => participant.actor?.reference === `Patient/${ElderJordanPatient.id}`
      );
      expect(participants).toHaveLength(1);
      expect(participants[0].required).toBe('required');
    });
  });

  describe('Booking the appointment', () => {
    test.each([
      ['the Location', MainClinic],
      ['a reference to it', createReference(MainClinic)],
    ])('Records the site the booking was made at, given %s', async (_, defaultServiceFacility) => {
      setup(medplum, { defaultServiceFacility });
      await fillBooking();
      await clickBook();

      expect(getAppointmentSite(proposedAppointment())).toEqual(toAppointmentSiteReference(MainClinic));
    });

    test('Records the site chosen in the field, not just one handed in', async () => {
      setup(medplum, { defaultServiceFacility: undefined });
      await chooseSite('Main', 'Uro Associates - Main Clinic');
      await fillBooking();
      await clickBook();

      expect(getAppointmentSite(proposedAppointment())).toEqual(toAppointmentSiteReference(MainClinic));
    });

    test('Keeps the site off the participants, where a room lives', async () => {
      // A site named as a participant would be indistinguishable from a booked room.
      setup(medplum, { defaultServiceFacility: MainClinic });
      await fillBooking();
      await clickBook();

      const actors = proposedAppointment().participant.map((participant) => participant.actor?.reference);
      expect(actors).not.toContain(`Location/${MainClinic.id}`);
    });

    test('Hands the proposal it built over, writing and announcing nothing', async () => {
      const post = vi.spyOn(medplum, 'post');
      const notify = vi.spyOn(medplum, 'notifyResourceModified');
      setup(medplum);
      await fillBooking();
      await clickBook();

      expect(onSubmit).toHaveBeenCalledTimes(1);
      const proposal = proposedAppointment();
      expect(proposal.start).toBeDefined();
      expect(proposal.participant.some((p) => p.actor?.reference === `Patient/${ElderJordanPatient.id}`)).toBe(true);
      // Whoever owns the write owns invalidating its own caches too.
      expect(post).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    });

    test('Hands the proposal over once, however many times the button is clicked', async () => {
      setup(medplum);
      await fillBooking();
      await clickBook();

      // Every answer stays on screen, because a refusal needs them; the button is
      // what keeps that from booking the same time a second time.
      expect(bookButton()).toBeDisabled();
      await clickBook();
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    test('Offers to book again once the patient changes', async () => {
      setup(medplum);
      await fillBooking();
      await clickBook();
      expect(bookButton()).toBeDisabled();

      await removePill('Jordan Reyes');
      await choosePatient('Jordan', patientDetail(YoungerJordanPatient));

      // The other Jordan is a different visit, not the one already written.
      expect(bookButton()).toBeEnabled();
    });

    test('Records the notes, trimmed, and offers to book again once they change', async () => {
      setup(medplum);
      await fillBooking();
      const notes = screen.getByRole('textbox', { name: 'Notes' });
      fireEvent.change(notes, { target: { value: ' ' } });
      await clickBook();
      expect(proposedAppointment().comment).toBeUndefined();
      expect(bookButton()).toBeDisabled();

      fireEvent.change(notes, { target: { value: '  Bring prior films  ' } });
      expect(bookButton()).toBeEnabled();
      await clickBook();
      const [proposal] = onSubmit.mock.lastCall as [Appointment];
      expect(proposal.comment).toBe('Bring prior films');
    });

    test('Caps the notes at commentMaxLength, counting them as typed', async () => {
      setup(medplum, { commentMaxLength: 50 });
      await fillBooking();
      const notes = screen.getByRole('textbox', { name: 'Notes' });
      expect(notes).toHaveAttribute('maxlength', '50');
      expect(screen.getByText('0/50')).toBeInTheDocument();

      fireEvent.change(notes, { target: { value: 'Bring prior films' } });
      expect(screen.getByText('17/50')).toBeInTheDocument();
    });

    test('Offers to book again once the time changes', async () => {
      setup(medplum);
      await fillBooking();
      await clickBook();
      expect(bookButton()).toBeDisabled();

      await chooseSecondOfferedTime();

      expect(bookButton()).toBeEnabled();
    });

    test('Shows a refused booking and keeps every answer', async () => {
      // A rejection is the refusal, wherever the write was attempted.
      onSubmit.mockRejectedValue(new Error('Slot is no longer available'));
      setup(medplum);
      await fillBooking();
      const time = (chosenTimeField() as HTMLInputElement).value;
      await clickBook();

      expect(await screen.findByText('Slot is no longer available')).toBeInTheDocument();
      // A refusal is usually somebody else taking the time, and the next attempt
      // is one field away.
      expect(chosenTimeField()?.value).toBe(time);
      expect(screen.getByText('Jordan Reyes')).toBeInTheDocument();
      expect(bookButton()).toBeEnabled();
    });

    function timeRefusal(): OperationOutcomeError {
      return new OperationOutcomeError({
        resourceType: 'OperationOutcome',
        issue: [
          {
            severity: 'error',
            code: 'invalid',
            details: {
              coding: [{ system: SCHEDULING_UNAVAILABLE_REASON_SYSTEM, code: TIME_UNAVAILABLE_CODE }],
              text: 'Server says no',
            },
            diagnostics: '{"blockingSlots":[]}',
          },
        ],
      });
    }

    test('Asks for another time when the time was refused', async () => {
      onSubmit.mockRejectedValue(timeRefusal());
      setup(medplum);
      await fillBooking();
      await clickBook();

      expect(await screen.findByText('Server says no')).toBeInTheDocument();
      expect(screen.getByText('Refresh to see the latest availability, then pick another time.')).toBeInTheDocument();
      expect(bookButton()).toBeDisabled();
    });

    test('Refreshing times drops the refused time and searches again, keeping every other answer', async () => {
      onSubmit.mockRejectedValue(timeRefusal());
      const get = vi.spyOn(medplum, 'get');
      setup(medplum);
      await fillBooking();
      await clickBook();
      const searched = findRequests(get).length;

      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: 'Refresh times' }));
      });

      expect(screen.queryByText('Server says no')).not.toBeInTheDocument();
      expect(chosenTimeField()).toBeNull();
      expect(screen.getByText('Jordan Reyes')).toBeInTheDocument();
      expect(findRequests(get).length).toBeGreaterThan(searched);
      expect(get).toHaveBeenCalledWith(findRequests(get).at(-1), expect.objectContaining({ cache: 'reload' }));
      expect(bookButton()).toBeDisabled();

      await chooseSecondOfferedTime();
      expect(bookButton()).toBeEnabled();
    });
  });

  /**
   * A form wired the way a project that imported its code value sets wires one.
   * @param props - Anything to set beyond the two bindings.
   */
  function setupWithCodeValueSets(props?: Partial<ProposalFormTestProps>): void {
    setup(medplum, { procedureBinding: PROCEDURE_VALUE_SET, diagnosisBinding: DIAGNOSIS_VALUE_SET, ...props });
  }

  /**
   * Opens a booking of the designated visit type narrowed to the requirements named, with
   * everything but the required fields answered.
   *
   * The same visit type throughout, so the schedules and the times it is offered at do not
   * change with what it asks for.
   * @param requirements - The eligibility codes the visit type is to carry.
   */
  async function fillBookingRequiring(...requirements: SchedulingRequirement[]): Promise<void> {
    const eligibility = requirements.map((code) => ({
      code: { coding: [{ system: SCHEDULING_ELIGIBILITY_SYSTEM, code }] },
    }));
    setupWithCodeValueSets({ defaultService: { ...InfusionService, eligibility } });
    await chooseActor(/provider/i, 'chen', 'Dr. Wei Chen');
    await chooseFirstOfferedTime();
    await choosePatient('Jordan', patientDetail(ElderJordanPatient, '100041'));
  }

  describe('Values a designated visit type cannot be booked without', () => {
    test('Asks for nothing extra for a visit type the practice did not designate', async () => {
      setupWithCodeValueSets();
      await chooseImagingService();

      expect(screen.queryByRole('searchbox', { name: /procedure code/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('searchbox', { name: /diagnosis code/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: /medical necessity/i })).not.toBeInTheDocument();
    });

    test('Asks for the codes once a designated visit type is chosen', async () => {
      setupWithCodeValueSets();
      await chooseAuthorizedService();

      expect(field(/procedure code/i)).toBeInTheDocument();
      expect(field(/diagnosis code/i)).toBeInTheDocument();

      // Required like the two code fields, since nothing here is optional once a practice
      // designated the visit type.
      expect(medicalNecessityBox()).toBeRequired();
    });

    test('Asks only for what the visit type names, so a requirement can be dropped on its own', async () => {
      await fillBookingRequiring(REQUIRES_PROCEDURE_CODE);

      expect(field(/procedure code/i)).toBeInTheDocument();
      expect(screen.queryByRole('searchbox', { name: /diagnosis code/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: /medical necessity/i })).not.toBeInTheDocument();
    });

    test('Books on the one field it asked for, without waiting on the ones it did not', async () => {
      await fillBookingRequiring(REQUIRES_PROCEDURE_CODE);
      expect(bookButton()).toBeDisabled();

      await enterCode(/procedure code/i, ProcedureCodes[0]);
      expect(bookButton()).toBeEnabled();

      await clickBook();
      const proposal = proposedAppointment();
      expect(proposal.serviceType?.slice(1)).toEqual([{ coding: [ProcedureCodes[0]] }]);
      // Nothing was asked, so nothing is recorded: an unasked field is not an answered one.
      expect(proposal.reasonCode).toBeUndefined();
      expect(getExtensionValue(proposal, SchedulingMedicalNecessityURI)).toBeUndefined();
    });

    test('Asks for medical necessity alone where that is all the visit type names', async () => {
      await fillBookingRequiring(REQUIRES_MEDICAL_NECESSITY_CODE);
      expect(screen.queryByRole('searchbox', { name: /procedure code/i })).not.toBeInTheDocument();
      expect(bookButton()).toBeDisabled();

      await confirmMedicalNecessity();
      await clickBook();

      const proposal = proposedAppointment();
      expect(getExtensionValue(proposal, SchedulingMedicalNecessityURI)).toBe(true);
      expect(proposal.serviceType).toHaveLength(1);
    });

    test('Asks for the two codes without the attestation where that is what the visit type names', async () => {
      await fillBookingRequiring(REQUIRES_PROCEDURE_CODE, REQUIRES_DIAGNOSIS_CODE);
      expect(screen.queryByRole('checkbox', { name: /medical necessity/i })).not.toBeInTheDocument();

      await enterCode(/procedure code/i, ProcedureCodes[0]);
      expect(bookButton()).toBeDisabled();

      await enterCode(/diagnosis code/i, DiagnosisCodes[0]);
      expect(bookButton()).toBeEnabled();
    });

    test('Books a visit type that names one requirement, chosen from the visit type field', async () => {
      // Walks the fixture the PartialAuthRequired story uses, so the story shows a bookable
      // visit type rather than one whose schedules never answer.
      setupWithCodeValueSets();
      await typeInAutocomplete(field(/visit type/i), 'Iron');
      await clickAutocompleteOption('Iron Infusion');
      await settleAutocomplete();

      expect(field(/diagnosis code/i)).toBeInTheDocument();
      expect(screen.queryByRole('searchbox', { name: /procedure code/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: /medical necessity/i })).not.toBeInTheDocument();

      await chooseActor(/provider/i, 'chen', 'Dr. Wei Chen');
      await chooseFirstOfferedTime();
      await choosePatient('Jordan', patientDetail(ElderJordanPatient, '100041'));
      expect(bookButton()).toBeDisabled();

      await enterCode(/diagnosis code/i, DiagnosisCodes[0]);
      await clickBook();

      const proposal = proposedAppointment();
      expect(proposal.reasonCode).toEqual([{ coding: [DiagnosisCodes[0]] }]);
      // Just the concept `$find` put there naming the visit type.
      expect(proposal.serviceType).toHaveLength(1);
      expect(getExtensionValue(proposal, SchedulingMedicalNecessityURI)).toBeUndefined();
    });

    test('Asks for them after the patient, as the last of the visit details', async () => {
      setupWithCodeValueSets();
      await chooseAuthorizedService();

      expect(isBefore(field(/patient/i), field(/procedure code/i))).toBe(true);
      expect(isBefore(field(/procedure code/i), field(/diagnosis code/i))).toBe(true);
    });

    test('Will not book until both codes are given and medical necessity is confirmed', async () => {
      setupWithCodeValueSets();
      await fillAuthorizedBooking();

      // Everything else a booking needs has been answered, so these fields are what is left.
      expect(bookButton()).toBeDisabled();

      await enterCode(/procedure code/i, ProcedureCodes[0]);
      expect(bookButton()).toBeDisabled();

      await enterCode(/diagnosis code/i, DiagnosisCodes[0]);
      expect(bookButton()).toBeDisabled();

      await confirmMedicalNecessity();
      expect(bookButton()).toBeEnabled();
    });

    test('Does not book when the action is clicked while a required field is unanswered', async () => {
      setupWithCodeValueSets();
      await fillAuthorizedBooking();
      await clickBook();

      expect(onSubmit).not.toHaveBeenCalled();
    });

    test('Writes the diagnosis as a reason and the procedure as a service type', async () => {
      setupWithCodeValueSets();
      await fillAuthorizedBooking();
      await enterAuthorizationDetails();
      await clickBook();

      const proposal = proposedAppointment();
      expect(proposal.reasonCode).toEqual([{ coding: [DiagnosisCodes[0]] }]);

      // Appended after the concept `$find` put there naming the visit type, which booking leaves alone.
      expect(proposal.serviceType?.slice(1)).toEqual([{ coding: [ProcedureCodes[0]] }]);

      // A procedure concept carries no service reference, so the appointment still names exactly one
      // visit type. That is what `serviceTypeIncludesService` reads to match a schedule to a service,
      // and a procedure code answering to it would be read as a visit type of its own.
      expect(extractServiceTypeReferences(proposal.serviceType)).toEqual([
        { reference: `HealthcareService/${InfusionService.id}` },
      ]);
    });

    test("Records each code under the value set's own system rather than a guessed one", async () => {
      setupWithCodeValueSets();
      await fillAuthorizedBooking();
      await enterAuthorizationDetails();
      await clickBook();

      // The fixture's diagnoses are ICD-10-CM, which is what a US practice bills under, and not the
      // plain ICD-10 that a field guessing at its own system would have written. What the value set
      // said is the only thing that knows.
      const proposal = proposedAppointment();
      expect(proposal.reasonCode?.[0]?.coding?.[0]?.system).toBe('http://hl7.org/fhir/sid/icd-10-cm');
      expect(proposal.serviceType?.at(-1)?.coding?.[0]?.system).toBe(CPT);
    });

    test('Records that medical necessity was confirmed', async () => {
      setupWithCodeValueSets();
      await fillAuthorizedBooking();
      await enterAuthorizationDetails();
      await clickBook();

      expect(getExtensionValue(proposedAppointment(), SchedulingMedicalNecessityURI)).toBe(true);
    });

    test('Blocks booking again when medical necessity is unticked', async () => {
      setupWithCodeValueSets();
      await fillAuthorizedBooking();
      await enterAuthorizationDetails();
      expect(bookButton()).toBeEnabled();

      await confirmMedicalNecessity();

      expect(bookButton()).toBeDisabled();
    });

    test('Writes no codes for a visit type that was never asked for any', async () => {
      setupWithCodeValueSets();
      await fillBooking();
      await clickBook();

      const proposal = proposedAppointment();
      expect(proposal.reasonCode).toBeUndefined();
      // Just the concept `$find` put there naming the visit type: nothing was appended to it.
      expect(proposal.serviceType).toHaveLength(1);
      expect(getExtensionValue(proposal, SchedulingMedicalNecessityURI)).toBeUndefined();
    });

    test('Shows each code alongside its description, not the description alone', async () => {
      setupWithCodeValueSets();
      await chooseAuthorizedService();

      const listbox = await searchField(/procedure code/i, '96365');

      // The code is the part a scheduler and a biller work in, and the CPT descriptions for
      // infusion procedures agree for sixty characters, so the description alone would not tell
      // one row from the next.
      expect(within(listbox).getByText('96365')).toBeInTheDocument();
      expect(within(listbox).getByText(ProcedureCodes[0].display as string)).toBeInTheDocument();

      // The system is the same for every row, so it is a url repeated down the list and nothing
      // more. Matched literally: a url read as a regex has unescaped dots and matches too much.
      expect(within(listbox).queryByText((content) => content.includes(CPT))).not.toBeInTheDocument();
    });

    test('Takes a code typed over the top, for one its value set never carried', async () => {
      setupWithCodeValueSets();
      await fillAuthorizedBooking();

      await createCode(/procedure code/i, '43644');
      await enterCode(/diagnosis code/i, DiagnosisCodes[0]);
      await confirmMedicalNecessity();

      // A typed code is its own description, so the pill prints it once rather than twice.
      expect(hasPill('43644')).toBe(true);

      await clickBook();

      // No system: nothing published this code, and naming one would claim a provenance it has not got.
      expect(proposedAppointment().serviceType?.slice(1)).toEqual([{ coding: [{ code: '43644', display: '43644' }] }]);
    });

    test('Still books a designated visit type when its value sets were never imported', async () => {
      // A project that imported neither is left typing both codes: the fields say their suggestions
      // are gone and stay usable, rather than taking themselves out of use and stopping the booking.
      restoreValueSets();
      restoreValueSets = installValueSetStub(medplum, {});
      setupWithCodeValueSets();
      await fillAuthorizedBooking();

      expect(screen.getAllByText('Suggestions unavailable')).toHaveLength(2);

      await createCode(/procedure code/i, '96365');
      await createCode(/diagnosis code/i, 'E11.9');
      await confirmMedicalNecessity();

      expect(bookButton()).toBeEnabled();
    });

    test('Drops the answers when the visit type changes, and asks again', async () => {
      setupWithCodeValueSets();
      await chooseAuthorizedService();
      await enterAuthorizationDetails();

      // Asserted before the change too, so this cannot pass by looking for a code nothing offers.
      expect(hasPill(codePill(ProcedureCodes[0]))).toBe(true);
      expect(hasPill(codePill(DiagnosisCodes[0]))).toBe(true);
      expect(medicalNecessityBox()).toBeChecked();

      await removePill('Infusion Therapy');
      await chooseAuthorizedService();

      // The code fields keep their own value once mounted, so this is what proves they were
      // remounted rather than merely cleared behind the scenes.
      expect(hasPill(codePill(ProcedureCodes[0]))).toBe(false);
      expect(hasPill(codePill(DiagnosisCodes[0]))).toBe(false);
      expect(medicalNecessityBox()).not.toBeChecked();
    });

    test('Takes the codes away when the visit type no longer needs them', async () => {
      setupWithCodeValueSets();
      await chooseAuthorizedService();
      await removePill('Infusion Therapy');
      await chooseImagingService();

      expect(screen.queryByRole('searchbox', { name: /procedure code/i })).not.toBeInTheDocument();
    });

    test('Offers to book again after a code changes, since that changes what is written', async () => {
      setupWithCodeValueSets();
      await fillAuthorizedBooking();
      await enterAuthorizationDetails();
      await clickBook();
      expect(bookButton()).toBeDisabled();

      await removePill(codePill(ProcedureCodes[0]));
      await enterCode(/procedure code/i, ProcedureCodes[1]);

      expect(bookButton()).toBeEnabled();
    });

    test('Blocks booking again when the last code in a field is taken back out', async () => {
      setupWithCodeValueSets();
      await fillAuthorizedBooking();
      await enterAuthorizationDetails();
      expect(bookButton()).toBeEnabled();

      await removePill(codePill(ProcedureCodes[0]));

      expect(bookButton()).toBeDisabled();
    });

    test('Takes more than one of each code', async () => {
      setupWithCodeValueSets();
      await fillAuthorizedBooking();
      await enterAuthorizationDetails();

      await addRow('procedure');
      await enterCode(/procedure 2/i, ProcedureCodes[1]);
      await addRow('diagnosis');
      await enterCode(/diagnosis 2/i, DiagnosisCodes[1]);
      await clickBook();

      // One entry of `reasonCode` per diagnosis: an element there is one reason, and codings inside
      // one element would be that same reason said again in another system.
      const proposal = proposedAppointment();
      expect(proposal.reasonCode).toEqual([{ coding: [DiagnosisCodes[0]] }, { coding: [DiagnosisCodes[1]] }]);

      // One `serviceType` concept per procedure, for the same reason: two codings inside one concept
      // would be one procedure encoded twice rather than two procedures.
      expect(proposal.serviceType?.slice(1)).toEqual([
        { coding: [ProcedureCodes[0]] },
        { coding: [ProcedureCodes[1]] },
      ]);
    });

    test('Takes one code per row, so another procedure goes in a row of its own', async () => {
      setupWithCodeValueSets();
      await fillAuthorizedBooking();
      await enterAuthorizationDetails();

      expect(screen.queryByRole('searchbox', { name: /procedure codes/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('searchbox', { name: /diagnosis codes/i })).not.toBeInTheDocument();

      await addRow('procedure');
      expect(field(/procedure 2/i)).toBeInTheDocument();
    });

    test('Still books on one of each, so the second code is never owed', async () => {
      setupWithCodeValueSets();
      await fillAuthorizedBooking();
      await enterAuthorizationDetails();

      expect(bookButton()).toBeEnabled();
      await clickBook();

      expect(proposedAppointment().reasonCode).toHaveLength(1);
    });
  });

  describe('Marking stops for a host’s product tour', () => {
    function tourTarget(id: TourTargetId): HTMLElement | null {
      return document.querySelector(`[data-tour-id="${id}"]`);
    }

    test('Marks each group of fields under the id a host targets, once it is shown', async () => {
      setup(medplum, { allowRecurring: true, defaultService: InfusionService });
      await settleAutocomplete();

      // Host application's guides target these ids from outside the package: a
      // rename would break them silently.
      expect(tourTarget('booking-facility-and-visit-type')).toHaveTextContent('Uro Associates - Main Clinic');
      expect(tourTarget('booking-facility-and-visit-type')).toHaveTextContent('Infusion Therapy');
      expect(tourTarget('booking-patient')).toContainElement(field(/patient/i));
      expect(tourTarget('booking-provider')).toContainElement(field(/provider/i));
      expect(tourTarget('booking-room-and-device')).toContainElement(field(/room/i));
      expect(tourTarget('booking-room-and-device')).toContainElement(field(/device/i));
      expect(tourTarget('booking-repeat')).toContainElement(screen.getByRole('textbox', { name: 'Repeat' }));
      expect(tourTarget('booking-notes')).toContainElement(screen.getByRole('textbox', { name: /notes/i }));
      expect(tourTarget('booking-requirement-fields')).toContainElement(field(/procedure code/i));
      expect(tourTarget('booking-requirement-fields')).toContainElement(medicalNecessityBox());

      // A field not yet shown leaves no empty target for a guide to point at.
      expect(tourTarget('booking-date-time')).toBeNull();
      await chooseActor(/provider/i, 'chen', 'Dr. Wei Chen');
      await chooseFirstOfferedTime();
      expect(tourTarget('booking-date-time')).toContainElement(chosenTimeField());
    });
  });

  describe('Booking a weekly series', () => {
    test('Offers to repeat only a booking that can search for a series', async () => {
      setup(medplum, { allowRecurring: true, mode: 'reschedule' });
      await settleAutocomplete();
      // `$find` refuses a series search that ignores an appointment, as a move's does.
      expect(screen.queryByRole('textbox', { name: 'Repeat' })).not.toBeInTheDocument();
    });

    test('Offers nothing to repeat for a booking ignoring an appointment', async () => {
      setup(medplum, {
        allowRecurring: true,
        ignoreAppointment: { resourceType: 'Appointment', id: 'held', status: 'booked', participant: [] },
      });
      await settleAutocomplete();
      expect(screen.queryByRole('textbox', { name: 'Repeat' })).not.toBeInTheDocument();
    });

    test('Stops searching for a series once the field is taken away', async () => {
      const get = vi.spyOn(medplum, 'get');
      const { rerender } = renderWithMedplum(
        <ProposalFormWithDraft onSubmit={onSubmit} defaultServiceFacility={MainClinic} allowRecurring />,
        medplum
      );
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseRepeat('Once a week for 3 weeks');
      expect(lastFindParams(get)?.get('occurrence-count')).toBe('3');

      rerender(<ProposalFormWithDraft onSubmit={onSubmit} defaultServiceFacility={MainClinic} />);
      await settleAutocomplete();

      // A count nobody can see, or change, is not one to keep searching by.
      expect(lastFindParams(get)?.has('occurrence-count')).toBe(false);
    });

    test('Names the later dates a series books beside the time chosen', async () => {
      setup(medplum, { allowRecurring: true });
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseRepeat('Once a week for 3 weeks');
      await chooseFirstOfferedTime();

      // The search opens on Monday 17 August, so the series runs on into the next two Mondays.
      expect(screen.getByText(/Also books Aug 24 and Aug 31 at the same time\./)).toBeInTheDocument();
    });

    test('Says how many appointments Book writes for a series', async () => {
      setup(medplum, { allowRecurring: true });
      expect(bookButton()).toHaveTextContent('Book appointment');

      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseRepeat('Once a week for 3 weeks');

      expect(bookButton()).toHaveTextContent('Book 3 appointments');
    });

    test('Names no later dates for a visit that does not repeat', async () => {
      setup(medplum, { allowRecurring: true });
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseFirstOfferedTime();

      expect(screen.queryByText(/Also books/)).not.toBeInTheDocument();
    });

    test('Drops a series chosen before the field was taken away', async () => {
      const { rerender } = renderWithMedplum(
        <ProposalFormWithDraft onSubmit={onSubmit} defaultServiceFacility={MainClinic} allowRecurring />,
        medplum
      );
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseRepeat('Once a week for 2 weeks');
      await chooseFirstOfferedTime();
      expect(chosenTimeField()).toBeInTheDocument();

      rerender(<ProposalFormWithDraft onSubmit={onSubmit} defaultServiceFacility={MainClinic} />);
      await settleAutocomplete();

      // Booked as it stood, it would write a series with no repeat on screen.
      expect(chosenTimeField()).not.toBeInTheDocument();
      expect(bookButton()).toBeDisabled();
    });

    test('Drops a single time chosen before the field came back', async () => {
      const { rerender } = renderWithMedplum(
        <ProposalFormWithDraft onSubmit={onSubmit} defaultServiceFacility={MainClinic} allowRecurring />,
        medplum
      );
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseRepeat('Once a week for 3 weeks');
      rerender(<ProposalFormWithDraft onSubmit={onSubmit} defaultServiceFacility={MainClinic} />);
      await chooseFirstOfferedTime();

      rerender(<ProposalFormWithDraft onSubmit={onSubmit} defaultServiceFacility={MainClinic} allowRecurring />);
      await settleAutocomplete();

      // The field says three times again, and a single visit is not what it says.
      expect(screen.getByRole('textbox', { name: 'Repeat' })).toHaveValue('Once a week for 3 weeks');
      expect(chosenTimeField()).not.toBeInTheDocument();
    });
  });

  describe('Gathering a move rather than a booking', () => {
    /** Confirms the move, which is what the button says in this mode. */
    async function clickReschedule(): Promise<void> {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /reschedule appointment/i }));
      });
      await settleAutocomplete();
    }

    test('Opens on the actors it was handed', async () => {
      // How a form offering to move a visit opens on the actors holding it: the rows are
      // ANDed, so one row each is every one of them, and each is still free to change.
      setup(medplum, {
        mode: 'reschedule',
        defaultService: UltrasoundImagingService,
        defaultSelections: {
          Practitioner: [createActorRequirement([{ schedule: DrRiveraSchedule, actorResource: undefined }])],
          Location: [createActorRequirement([{ schedule: ExamRoomASchedule, actorResource: undefined }])],
        },
      });
      await settleAutocomplete();

      expect(hasPill(/Rivera/)).toBe(true);
      expect(hasPill(/Exam Room A/)).toBe(true);
      // Held on somebody already, so the search runs straight away.
      expect(await screen.findAllByTestId(/^slot-group-/)).not.toHaveLength(0);
    });

    test('Shows a visit type it was given rather than offering to change it', async () => {
      setup(medplum, { mode: 'reschedule', defaultService: UltrasoundImagingService });
      await settleAutocomplete();

      expect(screen.getByRole('textbox', { name: /visit type/i })).toHaveValue('Ultrasound Imaging');
      expect(screen.queryByRole('searchbox', { name: /visit type/i })).not.toBeInTheDocument();
    });

    test('Asks for the visit type when the move was given none', async () => {
      // An appointment on file for no visit type has nothing to contradict, and the search
      // cannot run without one.
      setup(medplum, { mode: 'reschedule' });
      await settleAutocomplete();

      expect(field(/visit type/i)).toBeInTheDocument();
    });

    test('Keeps a fixed visit type when the site changes under it', async () => {
      // The appointment is on file for it whatever site is being searched. Dropping it —
      // which a booking does for a site that cannot hold it — would put the field back.
      setup(medplum, { mode: 'reschedule', defaultService: UltrasoundImagingService });
      await settleAutocomplete();
      await changeSite('Uro Associates - Main Clinic', 'Satellite', 'Uro Associates - Satellite');

      expect(screen.getByRole('textbox', { name: /visit type/i })).toHaveValue('Ultrasound Imaging');
    });

    test('Asks for a site when the appointment records none', async () => {
      setup(medplum, {
        mode: 'reschedule',
        defaultServiceFacility: undefined,
        defaultService: UltrasoundImagingService,
      });
      await settleAutocomplete();

      expect(screen.getByText('Choose a service facility first.')).toBeInTheDocument();

      await chooseSite('Main', 'Uro Associates - Main Clinic');

      expect(screen.queryByText('Choose a service facility first.')).not.toBeInTheDocument();
    });

    test('Asks for no patient, and writes the time as it was offered', async () => {
      // `$reschedule` takes a time and the schedules to hold it on. A patient asked for
      // here would be asked for over one already on the appointment, and dropped.
      setup(medplum, { mode: 'reschedule' });
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseFirstOfferedTime();

      expect(screen.queryByRole('searchbox', { name: /patient/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('textbox', { name: 'Notes' })).not.toBeInTheDocument();
      await clickReschedule();

      const proposal = proposedAppointment();
      expect(proposal.participant.some((participant) => participant.actor?.reference?.startsWith('Patient/'))).toBe(
        false
      );
      // Handed over as `$find` laid it out, contained Slots and all.
      expect(proposal.contained).toBeDefined();
    });

    test('Asks for none of the codes a designated visit type is booked with', async () => {
      // They are on the appointment already, and the operation would not write them.
      setup(medplum, {
        mode: 'reschedule',
        defaultService: InfusionService,
        procedureBinding: PROCEDURE_VALUE_SET,
        diagnosisBinding: DIAGNOSIS_VALUE_SET,
      });
      await settleAutocomplete();

      expect(screen.queryByRole('searchbox', { name: /procedure code/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('searchbox', { name: /diagnosis code/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: /medical necessity/i })).not.toBeInTheDocument();
    });
  });

  describe('Showing a draft its host holds', () => {
    function Host(): JSX.Element {
      const draft = useBookingDraft({
        defaultServiceFacility: MainClinic,
        defaultService: UltrasoundImagingService,
        defaultSelections: {
          Practitioner: [createActorRequirement([{ schedule: DrRiveraSchedule, actorResource: undefined }])],
        },
      });
      return (
        <>
          <button type="button" onClick={() => draft.pickAt(new Date('2026-08-17T14:45:00.000Z'))}>
            Pick from the calendar
          </button>
          <button type="button" onClick={() => draft.setService(TelehealthService)}>
            Offer telehealth
          </button>
          <button type="button" onClick={() => draft.setServiceFacility(SatelliteClinic)}>
            Move to the satellite clinic
          </button>
          <button type="button" onClick={() => draft.reset()}>
            Start over
          </button>
          <AppointmentProposalForm draft={draft} onSubmit={onSubmit} />
        </>
      );
    }

    async function clickHost(name: string): Promise<void> {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name }));
      });
      await settleAutocomplete();
    }

    test('Shows the site and visit type the host sets', async () => {
      renderWithMedplum(<Host />, medplum);
      await settleAutocomplete();

      await clickHost('Offer telehealth');
      expect(hasPill('Telehealth Consult')).toBe(true);
      expect(hasPill('Ultrasound Imaging')).toBe(false);

      await clickHost('Move to the satellite clinic');
      expect(hasPill('Uro Associates - Satellite')).toBe(true);
    });

    test('Drops its own answers when the host starts over', async () => {
      renderWithMedplum(<Host />, medplum);
      await choosePatient('Jordan', patientDetail(ElderJordanPatient, '100041'));
      expect(screen.getByText('Jordan Reyes')).toBeInTheDocument();

      await clickHost('Start over');

      expect(screen.queryByText('Jordan Reyes')).not.toBeInTheDocument();
    });

    test('Shows a time the host picks as picked, scrolling it into view', async () => {
      restoreFind();
      restoreFind = installFindStub(medplum, {
        appointments: ['2026-08-17T14:00:00.000Z', '2026-08-17T14:30:00.000Z'].map((start) =>
          buildProposedAppointment({
            start,
            durationMinutes: 60,
            scheduleReferences: [getReferenceString(DrRiveraSchedule)],
            actorReferences: [getReferenceString(DrRiveraPractitioner)],
            serviceId: UltrasoundImagingService.id,
          })
        ),
      });
      renderWithMedplum(<Host />, medplum);
      const [group] = await screen.findAllByTestId(/^slot-group-/);
      const [, second] = within(group).getAllByRole('button');
      const scrollIntoView = vi.mocked(Element.prototype.scrollIntoView);
      scrollIntoView.mockClear();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Pick from the calendar' }));
      });
      expect(second).toHaveAttribute('aria-pressed', 'true');
      expect(scrollIntoView.mock.contexts).toEqual([second]);
    });
  });

  describe('Searching the days a host decides', () => {
    function setupOnDays(searchRange: { start: Date; end: Date }, onClick = vi.fn()): void {
      setup(medplum, {
        defaultService: UltrasoundImagingService,
        defaultSelections: {
          Practitioner: [createActorRequirement([{ schedule: DrRiveraSchedule, actorResource: undefined }])],
        },
        searchRange,
        nextRange: { label: 'Next week', onClick },
      });
    }

    test('Offers the host’s page button in place of the month picker and "Show more days"', async () => {
      const onNextRange = vi.fn();
      setupOnDays({ start: new Date(2026, 7, 17), end: new Date(2026, 7, 24) }, onNextRange);

      fireEvent.click(await screen.findByRole('button', { name: 'Next week' }));

      expect(onNextRange).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('button', { name: 'Show more days' })).not.toBeInTheDocument();
      expect(screen.queryByText('Times are searched through', { exact: false })).not.toBeInTheDocument();
    });

    test('Says where the search stops in a range longer than one search answers', async () => {
      setupOnDays({ start: new Date(2026, 7, 17), end: new Date(2026, 9, 1) });

      expect(await screen.findByText('Times are searched through Wed, Sep 16.')).toBeInTheDocument();
    });

    test('Says the days have passed, offering the page button', async () => {
      setupOnDays({ start: new Date(2026, 7, 9), end: new Date(2026, 7, 16) });

      expect(
        screen.getByText('These days have passed. Move to later days to see available times.')
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Next week' })).toBeInTheDocument();
    });
  });
});
