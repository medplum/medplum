// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { SchedulingRequirement, WithId } from '@medplum/core';
import {
  allServiceTypesCodeableConcept,
  clearHealthcareServiceSchedulingParameter,
  CPT,
  createReference,
  deepClone,
  getReferenceString,
  HL7_V2_0203,
  RecurrenceIdExtensionURI,
  RecurrenceTemplateExtensionURI,
  RecurringAppointmentSeriesIdentifierSystem,
  REQUIRES_DIAGNOSIS_CODE,
  SCHEDULING_ELIGIBILITY_SYSTEM,
  SCHEDULING_REQUIREMENT_CODES,
  SchedulingExternalUrlURI,
  SchedulingMedicalNecessityURI,
  SchedulingParametersURI,
  ServiceTypeReferenceURI,
  setPrimaryProvider,
  setScheduleSchedulingParameter,
  SNOMED,
  TimezoneExtensionURI,
  toAppointmentSiteReference,
  toServiceTypeCodeableConcepts,
} from '@medplum/core';
import type {
  Appointment,
  AppointmentParticipant,
  Bundle,
  CodeableConcept,
  Coding,
  Device,
  Extension,
  HealthcareService,
  HealthcareServiceAvailableTime,
  Identifier,
  Location,
  Patient,
  Practitioner,
  PractitionerRole,
  Reference,
  Resource,
  Schedule,
  Slot,
} from '@medplum/fhirtypes';
import { setScheduleAvailability } from '../availability';
import { LOCATION_PHYSICAL_TYPE_CODE_SYSTEM, NPI_SYSTEM, SERVICE_FACILITY_ROLE_SYSTEM } from '../constants';
import {
  getHealthcareServiceSchedulingParameterValues,
  setHealthcareServiceSchedulingParameterValues,
} from '../parameterValues';
import { getBrowserTimezone } from '../timezones';

/** Who an appointment can be held on, as FHIR allows. */
export type ParticipantActor = NonNullable<AppointmentParticipant['actor']>;

/**
 * Fixtures for the scheduling components: one imaging service bookable against
 * two providers, two rooms, and two devices, across two sites.
 *
 * Shaped after the canonical seed bundle in the Defining Availability guide: the
 * service carries the `SchedulingParameters`, and each Schedule links back to it
 * through the `service-type-reference` extension on its `serviceType`.
 */

export const APPOINTMENT_TYPE_SYSTEM = 'http://example.org/appointment-types';

/**
 * Declares a fixture a room or a bed.
 *
 * Leave the clinics without one: the element is optional, and a Location omitting it
 * must still be offered as a site.
 *
 * @param code - The `location-physical-type` code the Location declares.
 * @returns The concept to record it as.
 */
function physicalType(code: 'ro' | 'bd'): CodeableConcept {
  return { coding: [{ system: LOCATION_PHYSICAL_TYPE_CODE_SYSTEM, code }] };
}

export const MainClinic: WithId<Location> = {
  resourceType: 'Location',
  id: 'main-clinic',
  name: 'Uro Associates - Main Clinic',
  extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/timezone', valueCode: 'America/New_York' }],
};

/** A room directly inside the clinic. */
export const ExamRoomA: WithId<Location> = {
  resourceType: 'Location',
  id: 'exam-room-a',
  name: 'Exam Room A',
  physicalType: physicalType('ro'),
  partOf: { reference: 'Location/main-clinic' },
};

/** A bed in that room: the other thing a site is never one of. */
export const ExamRoomABed: WithId<Location> = {
  resourceType: 'Location',
  id: 'exam-room-a-bed-1',
  name: 'Exam Room A Bed 1',
  physicalType: physicalType('bd'),
  partOf: { reference: 'Location/exam-room-a' },
};

export const SecondFloor: WithId<Location> = {
  resourceType: 'Location',
  id: 'second-floor',
  name: 'Second Floor',
  partOf: { reference: 'Location/main-clinic' },
};

/** A room at the clinic, but a floor below it rather than directly inside. */
export const ExamRoomB: WithId<Location> = {
  resourceType: 'Location',
  id: 'exam-room-b',
  name: 'Exam Room B',
  physicalType: physicalType('ro'),
  partOf: { reference: 'Location/second-floor' },
};

export const SatelliteClinic: WithId<Location> = {
  resourceType: 'Location',
  id: 'satellite-clinic',
  name: 'Uro Associates - Satellite',
};

/** A room at the other site, which the main clinic must never offer. */
export const SatelliteRoom: WithId<Location> = {
  resourceType: 'Location',
  id: 'satellite-room',
  name: 'Satellite Exam Room',
  physicalType: physicalType('ro'),
  partOf: { reference: 'Location/satellite-clinic' },
};

type AvailableDays = NonNullable<HealthcareServiceAvailableTime['daysOfWeek']>;

function weeklyHours(days: AvailableDays, start: string, end: string): HealthcareServiceAvailableTime {
  return { daysOfWeek: days, availableStartTime: start, availableEndTime: end };
}

const WEEKDAYS: AvailableDays = ['mon', 'tue', 'wed', 'thu', 'fri'];

/**
 * Weekdays 9 to 5, the hours most fixtures are booked in. Scheduling reads a visit type that sets no hours as
 * open around the clock, so a fixture that is booked against sets its hours, as a real one has to.
 */
const WEEKDAY_CLINIC_HOURS: HealthcareServiceAvailableTime[] = [weeklyHours(WEEKDAYS, '09:00:00', '17:00:00')];

export interface SchedulableServiceOptions {
  readonly id: string;
  readonly name: string;
  /** What the visit is, which is the line the pick list shows under the name. */
  readonly category: string;
  readonly durationMinutes: number;
  readonly alignmentMinutes: number;
  /** The sites holding it, omitted entirely by a visit type held nowhere in particular. */
  readonly locationIds?: readonly string[];
  /** What booking it is blocked on, recorded as eligibility codes. */
  readonly requirements?: readonly SchedulingRequirement[];
  readonly bufferBeforeMinutes?: number;
  readonly bufferAfterMinutes?: number;
  readonly alignmentOffsetMinutes?: number;
  readonly slotCapacity?: number;
  readonly active?: boolean;
  /** Its default hours. Omitted, it sets none, which scheduling reads as open around the clock. */
  readonly availableTime?: HealthcareServiceAvailableTime[];
}

/**
 * Builds a service `$find` can produce times for: typed, optionally sited, and
 * carrying the `SchedulingParameters` a booking needs.
 * @param options - What the visit is, how long it runs, and where it is held.
 * @returns The service.
 */
export function buildSchedulableService(options: SchedulableServiceOptions): WithId<HealthcareService> {
  const locationIds = options.locationIds ?? [];
  return {
    resourceType: 'HealthcareService',
    id: options.id,
    name: options.name,
    ...(locationIds.length > 0 && {
      location: locationIds.map((locationId) => ({ reference: `Location/${locationId}` })),
    }),
    type: [{ coding: [{ system: APPOINTMENT_TYPE_SYSTEM, code: options.id }], text: options.category }],
    ...(options.requirements?.length && {
      eligibility: options.requirements.map((code) => ({
        code: { coding: [{ system: SCHEDULING_ELIGIBILITY_SYSTEM, code }] },
      })),
    }),
    ...(options.active !== undefined && { active: options.active }),
    ...(options.availableTime && { availableTime: options.availableTime }),
    extension: [
      {
        url: SchedulingParametersURI,
        extension: [
          { url: 'duration', valueDuration: { value: options.durationMinutes, unit: 'min' } },
          { url: 'alignmentInterval', valueDuration: { value: options.alignmentMinutes, unit: 'min' } },
          // Emitted only when asked for, so a fixture silent about a parameter builds a service that sets none.
          ...(options.bufferBeforeMinutes !== undefined
            ? [{ url: 'bufferBefore', valueDuration: { value: options.bufferBeforeMinutes, unit: 'min' } }]
            : []),
          ...(options.bufferAfterMinutes !== undefined
            ? [{ url: 'bufferAfter', valueDuration: { value: options.bufferAfterMinutes, unit: 'min' } }]
            : []),
          ...(options.alignmentOffsetMinutes !== undefined
            ? [{ url: 'alignmentOffset', valueDuration: { value: options.alignmentOffsetMinutes, unit: 'min' } }]
            : []),
          ...(options.slotCapacity !== undefined
            ? [{ url: 'slotCapacity', valuePositiveInt: options.slotCapacity }]
            : []),
          { url: 'timezone', valueCode: 'America/New_York' },
        ],
      },
    ],
  };
}

/** Every flat scheduling parameter except `timezone`, which belongs to each calendar or its actor. */
export const FullyConfiguredService = clearHealthcareServiceSchedulingParameter(
  buildSchedulableService({
    id: 'fully-configured',
    name: 'Established Patient Visit',
    category: 'Office visit',
    durationMinutes: 30,
    alignmentMinutes: 30,
    bufferBeforeMinutes: 5,
    bufferAfterMinutes: 10,
    alignmentOffsetMinutes: 0,
    slotCapacity: 1,
  }),
  'timezone'
);

export const UnconfiguredService: WithId<HealthcareService> = {
  resourceType: 'HealthcareService',
  id: 'unconfigured',
  name: 'Unconfigured Visit',
};

export const UltrasoundImagingService = buildSchedulableService({
  id: 'ultrasound-imaging',
  name: 'Ultrasound Imaging',
  category: 'Imaging',
  durationMinutes: 30,
  alignmentMinutes: 15,
  locationIds: ['main-clinic'],
  availableTime: WEEKDAY_CLINIC_HOURS,
});

/**
 * A visit type naming no location: offered at every site, kept across every site change.
 * Its name has to sort between the sited ones — that is what makes the merged list's
 * order evidence of a sort rather than one search appended to the other.
 */
export const TelehealthService = buildSchedulableService({
  id: 'telehealth-consult',
  name: 'Telehealth Consult',
  category: 'Telehealth',
  durationMinutes: 20,
  alignmentMinutes: 20,
  availableTime: WEEKDAY_CLINIC_HOURS,
});

/** A service with no SchedulingParameters, which must never be offered. */
export const WalkInService: WithId<HealthcareService> = {
  resourceType: 'HealthcareService',
  id: 'walk-in',
  name: 'Walk-in Clinic',
  location: [{ reference: 'Location/main-clinic' }],
  type: [{ coding: [{ system: APPOINTMENT_TYPE_SYSTEM, code: 'walk-in' }], text: 'Walk-in' }],
};

export const DrRiveraPractitioner: WithId<Practitioner> = {
  resourceType: 'Practitioner',
  id: 'dr-rivera',
  name: [{ given: ['Maya'], family: 'Rivera', prefix: ['Dr.'] }],
  identifier: [{ system: NPI_SYSTEM, value: '1538294608' }],
  // The zone a calendar is drawn in is read off its actor, so the provider carries it too.
  extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/timezone', valueCode: 'America/New_York' }],
};

export const DrOkaforPractitioner: WithId<Practitioner> = {
  resourceType: 'Practitioner',
  id: 'dr-okafor',
  name: [{ given: ['Tunde'], family: 'Okafor', prefix: ['Dr.'] }],
  identifier: [{ system: NPI_SYSTEM, value: '1947168237' }],
  // Central, matching the override on his Schedule: a second zone for the notice to name.
  extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/timezone', valueCode: 'America/Chicago' }],
};

/**
 * The rest of the ultrasound bench, as {@link ImagingBenchFixtures}.
 *
 * Rivera and Okafor each carry something that needs explaining — a zone
 * override, an appointment already on the books — which is why they are written
 * out above. These carry nothing, and exist so a field has a pool deep enough to
 * pick alternatives from: "either of these two, and any of those four" needs
 * more names than a case study does.
 *
 * **Kept out of `SchedulingFixtures` on purpose.** Several tests read the whole
 * list of providers the imaging service offers, and that list is their subject;
 * a story wanting the bench opts in, the way it opts into the surgical team.
 *
 * Deliberately without a PractitionerRole. Nothing then records where they
 * practice, and the site filter keeps a provider it cannot place — so they are
 * offered at every location rather than only at the one a role happens to name.
 */
const IMAGING_BENCH = [
  { id: 'dr-abara', given: 'Grace', family: 'Abara' },
  { id: 'dr-haddad', given: 'Noor', family: 'Haddad' },
  { id: 'dr-moreau', given: 'Lucas', family: 'Moreau' },
  { id: 'dr-raman', given: 'Priya', family: 'Raman' },
] as const;

/**
 * Names one of the bench as a schedule's actor names them.
 * @param member - The entry to name.
 * @returns The display name.
 */
function benchDisplay(member: (typeof IMAGING_BENCH)[number]): string {
  return `Dr. ${member.given} ${member.family}`;
}

export const ImagingBenchPractitioners: WithId<Practitioner>[] = IMAGING_BENCH.map((member) => ({
  resourceType: 'Practitioner',
  id: member.id,
  name: [{ given: [member.given], family: member.family, prefix: ['Dr.'] }],
  // No timezone extension, deliberately. The workspace raises its notice off the
  // zones the selected actors declare, so a bench that declared one would keep the
  // notice up after Rivera and Okafor are deselected — and those two are the whole
  // point of `FromADifferentTimezone`. Silent here, like the rooms and devices.
}));

export const Ultrasound1Device: WithId<Device> = {
  resourceType: 'Device',
  id: 'ultrasound-1',
  deviceName: [{ name: 'Ultrasound 1 (Main Campus)', type: 'user-friendly-name' }],
};

export const Ultrasound2Device: WithId<Device> = {
  resourceType: 'Device',
  id: 'ultrasound-2',
  deviceName: [{ name: 'Ultrasound 2 (Main Campus)', type: 'user-friendly-name' }],
};

interface ScheduledService {
  readonly id: string;
  readonly name: string;
}

const IMAGING: ScheduledService = { id: 'ultrasound-imaging', name: 'Ultrasound Imaging' };
const SURGERY: ScheduledService = { id: 'bariatric-surgery', name: 'Bariatric Surgery' };
const INFUSION: ScheduledService = { id: 'infusion-therapy', name: 'Infusion Therapy' };
const IRON_INFUSION: ScheduledService = { id: 'iron-infusion', name: 'Iron Infusion' };
const TELEHEALTH: ScheduledService = { id: 'telehealth-consult', name: 'Telehealth Consult' };

function buildSchedule(
  id: string,
  actorReference: string,
  actorDisplay: string,
  service: ScheduledService = IMAGING
): WithId<Schedule> {
  return {
    resourceType: 'Schedule',
    id,
    active: true,
    comment: `${actorDisplay} - ${service.name} availability`,
    actor: [{ reference: actorReference, display: actorDisplay }],
    serviceType: [
      {
        coding: [{ system: APPOINTMENT_TYPE_SYSTEM, code: service.id }],
        extension: [{ url: ServiceTypeReferenceURI, valueReference: { reference: `HealthcareService/${service.id}` } }],
      },
    ],
  };
}

/**
 * Keys resources by the reference a proposed appointment names them by, which is
 * the shape `groupAppointmentsByDay` and `getAppointmentActors` read them from.
 *
 * @param resources - The resources a caller has already read.
 * @returns The resources, keyed by reference.
 */
export function indexByReference<T extends WithId<Resource>>(resources: readonly T[]): Map<string, T> {
  return new Map(resources.map((resource) => [getReferenceString(resource), resource]));
}

export const DrRiveraSchedule = buildSchedule('schedule-dr-rivera', 'Practitioner/dr-rivera', 'Dr. Maya Rivera');

/*
 * Dr. Okafor keeps this calendar in Central time, overriding the Eastern zone the service
 * itself names. One calendar somewhere else is what the workspace's timezone notice is for,
 * so without it the fixtures could only ever show the notice to a reader outside Eastern.
 */
export const DrOkaforSchedule = setScheduleSchedulingParameter(
  buildSchedule('schedule-dr-okafor', 'Practitioner/dr-okafor', 'Dr. Tunde Okafor'),
  UltrasoundImagingService,
  { url: 'timezone', valueCode: 'America/Chicago' }
);
export const ImagingBenchSchedules: WithId<Schedule>[] = IMAGING_BENCH.map((member) =>
  buildSchedule(`schedule-${member.id}`, `Practitioner/${member.id}`, benchDisplay(member))
);

export const Ultrasound1Schedule = buildSchedule(
  'schedule-ultrasound-1',
  'Device/ultrasound-1',
  'Ultrasound 1 (Main Campus)'
);
export const Ultrasound2Schedule = buildSchedule(
  'schedule-ultrasound-2',
  'Device/ultrasound-2',
  'Ultrasound 2 (Main Campus)'
);
export const ImagingBenchFixtures = [...ImagingBenchPractitioners, ...ImagingBenchSchedules];

export const ExamRoomASchedule = buildSchedule('schedule-exam-room-a', 'Location/exam-room-a', 'Exam Room A');
export const ExamRoomBSchedule = buildSchedule('schedule-exam-room-b', 'Location/exam-room-b', 'Exam Room B');
export const SatelliteRoomSchedule = buildSchedule(
  'schedule-satellite-room',
  'Location/satellite-room',
  'Satellite Exam Room'
);

/**
 * A second service, for the harder case: one booking that needs a surgeon, an
 * anesthesiologist and a room, all free at once.
 *
 * Its providers hold both a Practitioner and a PractitionerRole, split the way
 * scheduling reads them: the schedule is held on the Practitioner, so one human
 * has one calendar, while the role carries the specialty and the site that decide
 * whether that human is eligible at all.
 */
const PRACTITIONER_ROLE_SYSTEM = 'http://terminology.hl7.org/CodeSystem/practitioner-role';

/** A project's own curated code value sets, which is what the code fields bind to. */
export const PROCEDURE_VALUE_SET = 'http://example.com/ValueSet/billable-procedures';
export const DIAGNOSIS_VALUE_SET = 'http://example.com/ValueSet/billable-diagnoses';

export const ProcedureCodes: Coding[] = [
  {
    system: CPT,
    code: '96365',
    display: 'Intravenous infusion, for therapy, prophylaxis, or diagnosis; initial, up to 1 hour',
  },
  {
    system: CPT,
    code: '96366',
    display: 'Intravenous infusion, for therapy, prophylaxis, or diagnosis; each additional hour',
  },
  { system: CPT, code: '96360', display: 'Intravenous infusion, hydration; initial, 31 minutes to 1 hour' },
  { system: CPT, code: '96361', display: 'Intravenous infusion, hydration; each additional hour' },
  {
    system: CPT,
    code: '96372',
    display: 'Therapeutic, prophylactic, or diagnostic injection; subcutaneous or intramuscular',
  },
  {
    system: CPT,
    code: '96374',
    display: 'Therapeutic, prophylactic, or diagnostic injection; intravenous push, single or initial substance',
  },
  {
    system: CPT,
    code: '96375',
    display: 'Therapeutic, prophylactic, or diagnostic injection; each additional sequential intravenous push',
  },
  {
    system: CPT,
    code: '96401',
    display: 'Chemotherapy administration, subcutaneous or intramuscular; non-hormonal anti-neoplastic',
  },
  {
    system: CPT,
    code: '96413',
    display: 'Chemotherapy administration, intravenous infusion technique; up to 1 hour, single or initial substance',
  },
  {
    system: CPT,
    code: '96415',
    display: 'Chemotherapy administration, intravenous infusion technique; each additional hour',
  },
  {
    system: CPT,
    code: '96417',
    display: 'Chemotherapy administration, intravenous infusion technique; each additional sequential infusion',
  },
  { system: CPT, code: '20605', display: 'Arthrocentesis, aspiration and/or injection, intermediate joint or bursa' },
  { system: CPT, code: '20610', display: 'Arthrocentesis, aspiration and/or injection, major joint or bursa' },
  { system: CPT, code: '11900', display: 'Injection, intralesional; up to and including 7 lesions' },
  { system: CPT, code: '36415', display: 'Collection of venous blood by venipuncture' },
];

// ICD-10-CM rather than ICD-10, which is what a US practice bills under: what the field records is
// whatever the value set said, so the two must be able to differ.
const ICD10CM = 'http://hl7.org/fhir/sid/icd-10-cm';

export const DiagnosisCodes: Coding[] = [
  { system: ICD10CM, code: 'D63.1', display: 'Anemia in chronic kidney disease' },
  { system: ICD10CM, code: 'E86.0', display: 'Dehydration' },
  { system: ICD10CM, code: 'D50.9', display: 'Iron deficiency anemia, unspecified' },
  { system: ICD10CM, code: 'D51.0', display: 'Vitamin B12 deficiency anemia due to intrinsic factor deficiency' },
  { system: ICD10CM, code: 'Z51.11', display: 'Encounter for antineoplastic chemotherapy' },
  { system: ICD10CM, code: 'N18.30', display: 'Chronic kidney disease, stage 3 unspecified' },
  { system: ICD10CM, code: 'E11.9', display: 'Type 2 diabetes mellitus without complications' },
  { system: ICD10CM, code: 'K50.90', display: "Crohn's disease, unspecified, without complications" },
  { system: ICD10CM, code: 'K51.90', display: 'Ulcerative colitis, unspecified, without complications' },
  { system: ICD10CM, code: 'M06.9', display: 'Rheumatoid arthritis, unspecified' },
  { system: ICD10CM, code: 'M17.11', display: 'Unilateral primary osteoarthritis, right knee' },
  { system: ICD10CM, code: 'G35', display: 'Multiple sclerosis' },
  { system: ICD10CM, code: 'L40.0', display: 'Psoriasis vulgaris' },
  { system: ICD10CM, code: 'J45.909', display: 'Unspecified asthma, uncomplicated' },
  { system: ICD10CM, code: 'D69.6', display: 'Thrombocytopenia, unspecified' },
];

/** Both value sets, for a test or story standing up a project that imported them. */
export const AuthorizationValueSets: Record<string, Coding[]> = {
  [PROCEDURE_VALUE_SET]: ProcedureCodes,
  [DIAGNOSIS_VALUE_SET]: DiagnosisCodes,
};

export const SurgeryService = buildSchedulableService({
  id: 'bariatric-surgery',
  name: 'Bariatric Surgery',
  category: 'Surgery',
  durationMinutes: 120,
  alignmentMinutes: 30,
  locationIds: ['main-clinic'],
  availableTime: WEEKDAY_CLINIC_HOURS,
});

export const OperatingRoom3: WithId<Location> = {
  resourceType: 'Location',
  id: 'or-3',
  name: 'Operating Room 3',
  type: [
    { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-RoleCode', code: 'OR' }], text: 'Operating room' },
  ],
  partOf: { reference: 'Location/main-clinic' },
};

function buildSurgicalPractitioner(id: string, given: string, family: string): WithId<Practitioner> {
  return { resourceType: 'Practitioner', id, name: [{ given: [given], family, prefix: ['Dr.'] }] };
}

export const DrMartinezPractitioner = buildSurgicalPractitioner('dr-martinez', 'Maria', 'Martinez');
export const DrChenPractitioner = buildSurgicalPractitioner('dr-chen', 'Wei', 'Chen');
export const DrKimPractitioner = buildSurgicalPractitioner('dr-kim', 'James', 'Kim');

function buildSurgicalRole(
  id: string,
  practitioner: string,
  specialty: { code: string; display: string }
): WithId<PractitionerRole> {
  return {
    resourceType: 'PractitionerRole',
    id,
    practitioner: { reference: `Practitioner/${practitioner}` },
    healthcareService: [{ reference: 'HealthcareService/bariatric-surgery' }],
    location: [{ reference: 'Location/main-clinic' }],
    code: [{ coding: [{ system: PRACTITIONER_ROLE_SYSTEM, code: 'doctor', display: 'Doctor' }] }],
    specialty: [{ coding: [{ system: SNOMED, ...specialty }] }],
  };
}

const SURGEON = { code: '394609007', display: 'Surgery' };
const ANESTHESIA = { code: '394577000', display: 'Anaesthetics' };

export const DrMartinezRole = buildSurgicalRole('role-dr-martinez', 'dr-martinez', SURGEON);
export const DrChenRole = buildSurgicalRole('role-dr-chen', 'dr-chen', SURGEON);
export const DrKimRole = buildSurgicalRole('role-dr-kim', 'dr-kim', ANESTHESIA);

export const DrMartinezSchedule = buildSchedule(
  'schedule-dr-martinez',
  'Practitioner/dr-martinez',
  'Dr. Maria Martinez',
  SURGERY
);
export const DrChenSchedule = buildSchedule('schedule-dr-chen', 'Practitioner/dr-chen', 'Dr. Wei Chen', SURGERY);
export const DrKimSchedule = buildSchedule('schedule-dr-kim', 'Practitioner/dr-kim', 'Dr. James Kim', SURGERY);
export const OperatingRoom3Schedule = buildSchedule('schedule-or-3', 'Location/or-3', 'Operating Room 3', SURGERY);

/**
 * A visit type the practice designated as needing prior authorization, which is what makes the
 * booking form ask for codes. Requires all three, since a practice billing for an injection needs
 * each.
 */
export const InfusionService = buildSchedulableService({
  id: 'infusion-therapy',
  name: 'Infusion Therapy',
  category: 'Treatment',
  durationMinutes: 60,
  alignmentMinutes: 30,
  locationIds: ['main-clinic'],
  requirements: SCHEDULING_REQUIREMENT_CODES,
  bufferAfterMinutes: 15,
  availableTime: WEEKDAY_CLINIC_HOURS,
});

/**
 * A visit type asking for a diagnosis code and nothing else.
 *
 * A separate visit type rather than a variant of {@link InfusionService}, so that the two are told
 * apart in the visit type field: one visit type cannot require different things in different
 * stories. Iron is the one drug this practice infuses, so the procedure is settled by the visit
 * type and only the diagnosis is still open at booking.
 */
export const IronInfusionService = buildSchedulableService({
  id: 'iron-infusion',
  name: 'Iron Infusion',
  category: 'Treatment',
  durationMinutes: 60,
  alignmentMinutes: 30,
  locationIds: ['main-clinic'],
  requirements: [REQUIRES_DIAGNOSIS_CODE],
  availableTime: WEEKDAY_CLINIC_HOURS,
});

export const DrChenInfusionSchedule = buildSchedule(
  'schedule-dr-chen-infusion',
  'Practitioner/dr-chen',
  'Dr. Wei Chen',
  INFUSION
);

export const DrChenIronInfusionSchedule = buildSchedule(
  'schedule-dr-chen-iron-infusion',
  'Practitioner/dr-chen',
  'Dr. Wei Chen',
  IRON_INFUSION
);

/** The designated visit types and somewhere to book them, on top of {@link SurgicalFixtures}. */
export const AuthorizationFixtures = [
  InfusionService,
  DrChenInfusionSchedule,
  IronInfusionService,
  DrChenIronInfusionSchedule,
];

export const SurgicalFixtures = [
  SurgeryService,
  OperatingRoom3,
  DrMartinezPractitioner,
  DrChenPractitioner,
  DrKimPractitioner,
  DrMartinezRole,
  DrChenRole,
  DrKimRole,
  DrMartinezSchedule,
  DrChenSchedule,
  DrKimSchedule,
  OperatingRoom3Schedule,
];

export const SchedulingFixtures = [
  MainClinic,
  ExamRoomA,
  ExamRoomABed,
  SecondFloor,
  ExamRoomB,
  SatelliteClinic,
  SatelliteRoom,
  UltrasoundImagingService,
  TelehealthService,
  WalkInService,
  DrRiveraPractitioner,
  DrOkaforPractitioner,
  Ultrasound1Device,
  Ultrasound2Device,
  DrRiveraSchedule,
  DrOkaforSchedule,
  Ultrasound1Schedule,
  Ultrasound2Schedule,
  ExamRoomASchedule,
  ExamRoomBSchedule,
  SatelliteRoomSchedule,
];

/** A visit type nobody offers any more, turned off rather than deleted. */
export const DiscontinuedService = buildSchedulableService({
  id: 'discontinued-consult',
  name: 'Discontinued Consult',
  category: 'Office visit',
  durationMinutes: 30,
  alignmentMinutes: 30,
  active: false,
});

/** Offered at both clinics, with prep and turnover time, and a lunch break in its hours. */
export const InitialConsultationService: WithId<HealthcareService> = {
  ...buildSchedulableService({
    id: 'initial-consultation',
    name: 'Initial Consultation',
    category: 'Office visit',
    durationMinutes: 60,
    alignmentMinutes: 30,
    bufferBeforeMinutes: 10,
    bufferAfterMinutes: 15,
    slotCapacity: 1,
    locationIds: ['main-clinic', 'satellite-clinic'],
  }),
  availableTime: [weeklyHours(WEEKDAYS, '08:00:00', '12:00:00'), weeklyHours(WEEKDAYS, '13:00:00', '17:00:00')],
};

/** One session a week that several patients book into together. */
export const GroupEducationService: WithId<HealthcareService> = {
  ...buildSchedulableService({
    id: 'group-education',
    name: 'Group Education Class',
    category: 'Education',
    durationMinutes: 90,
    alignmentMinutes: 90,
    slotCapacity: 8,
    locationIds: ['main-clinic'],
  }),
  availableTime: [weeklyHours(['wed'], '14:00:00', '15:30:00')],
};

// The booking fixtures leave these without hours, which the booking tests rely on; configuration shows them with
// the weekly hours and buffers a clinic would set.
const ConfiguredTelehealthService: WithId<HealthcareService> = {
  ...setHealthcareServiceSchedulingParameterValues(TelehealthService, {
    ...getHealthcareServiceSchedulingParameterValues(TelehealthService),
    bufferAfter: 5,
    slotCapacity: 1,
  }),
  availableTime: [weeklyHours(WEEKDAYS, '07:30:00', '18:00:00'), weeklyHours(['sat'], '09:00:00', '12:00:00')],
};

const ConfiguredUltrasoundService: WithId<HealthcareService> = {
  ...setHealthcareServiceSchedulingParameterValues(UltrasoundImagingService, {
    ...getHealthcareServiceSchedulingParameterValues(UltrasoundImagingService),
    bufferBefore: 5,
    bufferAfter: 10,
  }),
  availableTime: [weeklyHours(['mon', 'tue', 'thu'], '09:00:00', '16:00:00')],
};

const CONFIGURED_SERVICES = new Map<string, Resource>([
  [TelehealthService.id, ConfiguredTelehealthService],
  [UltrasoundImagingService.id, ConfiguredUltrasoundService],
]);

export const DrNguyenPractitioner: WithId<Practitioner> = {
  resourceType: 'Practitioner',
  id: 'dr-nguyen',
  name: [{ given: ['Linh'], family: 'Nguyen', prefix: ['Dr.'] }],
  identifier: [{ system: NPI_SYSTEM, value: '1625483718' }],
  extension: [{ url: TimezoneExtensionURI, valueCode: 'America/New_York' }],
};

/**
 * Offers two visit types, and overrides one of them: turnover after telehealth runs longer for this provider,
 * who also sees telehealth only on Tuesday and Thursday mornings.
 */
export const DrNguyenSchedule = setScheduleAvailability(
  setScheduleSchedulingParameter(
    {
      ...buildSchedule('schedule-dr-nguyen', 'Practitioner/dr-nguyen', 'Dr. Linh Nguyen'),
      serviceType: [
        ...toServiceTypeCodeableConcepts(UltrasoundImagingService),
        ...toServiceTypeCodeableConcepts(TelehealthService),
      ],
    },
    TelehealthService,
    { url: 'bufferAfter', valueDuration: { value: 10, unit: 'min' } }
  ),
  TelehealthService,
  [{ daysOfWeek: ['tue', 'thu'], availableStartTime: '08:00:00', availableEndTime: '12:00:00' }]
) as WithId<Schedule>;

/** A provider on leave: still active, with the Schedule switched off until they return. */
export const DrReyesPractitioner: WithId<Practitioner> = {
  resourceType: 'Practitioner',
  id: 'dr-reyes',
  name: [{ given: ['Sofia'], family: 'Reyes', prefix: ['Dr.'] }],
};

export const DrReyesSchedule: WithId<Schedule> = {
  ...buildSchedule('schedule-dr-reyes', 'Practitioner/dr-reyes', 'Dr. Sofia Reyes'),
  active: false,
};

/** Retired, so it is hidden until inactive resources are shown. Its Schedule is switched off too. */
export const Ultrasound3Device: WithId<Device> = {
  resourceType: 'Device',
  id: 'ultrasound-3',
  deviceName: [{ name: 'Ultrasound 3 (Retired)', type: 'user-friendly-name' }],
  status: 'inactive',
};

export const Ultrasound3Schedule: WithId<Schedule> = {
  ...buildSchedule('schedule-ultrasound-3', 'Device/ultrasound-3', 'Ultrasound 3 (Retired)'),
  active: false,
};

/** A room with no Schedule, so it offers nothing. */
export const ExamRoomC: WithId<Location> = {
  resourceType: 'Location',
  id: 'exam-room-c',
  name: 'Exam Room C',
  physicalType: physicalType('ro'),
  partOf: { reference: 'Location/main-clinic' },
};

/** Neither she nor Walk-in Clinic sets a time zone, so the hours she offers it in can't be read. */
export const DrPatelPractitioner: WithId<Practitioner> = {
  resourceType: 'Practitioner',
  id: 'dr-patel',
  name: [{ given: ['Anika'], family: 'Patel', prefix: ['Dr.'] }],
};

export const DrPatelSchedule = buildSchedule('schedule-dr-patel', 'Practitioner/dr-patel', 'Dr. Anika Patel', {
  id: 'walk-in',
  name: 'Walk-in Clinic',
});

/** Works at both clinics: the main clinic as another system linked her, the satellite as the workspace did. */
export const DrBrooksPractitioner: WithId<Practitioner> = {
  resourceType: 'Practitioner',
  id: 'dr-brooks',
  name: [{ given: ['Elena'], family: 'Brooks', prefix: ['Dr.'] }],
  extension: [{ url: TimezoneExtensionURI, valueCode: 'America/New_York' }],
};

/** Written by a sync rather than the workspace, so the workspace won't change it. */
export const DrBrooksLinkedRole: WithId<PractitionerRole> = {
  resourceType: 'PractitionerRole',
  id: 'role-dr-brooks-main-clinic',
  identifier: [{ system: 'http://example.org/provider-location-link', value: 'dr-brooks|main-clinic' }],
  practitioner: { reference: 'Practitioner/dr-brooks' },
  location: [{ reference: 'Location/main-clinic' }],
  active: true,
};

/** The workspace's own role for her, so the satellite can be removed from her page. */
export const DrBrooksRole: WithId<PractitionerRole> = {
  resourceType: 'PractitionerRole',
  id: 'role-dr-brooks-satellite',
  identifier: [{ system: SERVICE_FACILITY_ROLE_SYSTEM, value: 'dr-brooks' }],
  practitioner: { reference: 'Practitioner/dr-brooks' },
  location: [{ reference: 'Location/satellite-clinic' }],
  active: true,
};

export const DrBrooksSchedule = buildSchedule('schedule-dr-brooks', 'Practitioner/dr-brooks', 'Dr. Elena Brooks');

/**
 * Visit types nobody offers, so the config workspace has enough to page through and search when offering from an
 * actor's page.
 */
const CatalogServices: WithId<HealthcareService>[] = (
  [
    ['annual-physical', 'Annual Physical', 'Office visit', 45],
    ['sick-visit', 'Sick Visit', 'Office visit', 20],
    ['follow-up-visit', 'Follow-up Visit', 'Office visit', 20],
    ['medication-review', 'Medication Review', 'Office visit', 30],
    ['pre-op-evaluation', 'Pre-op Evaluation', 'Office visit', 45],
    ['cardiology-consult', 'Cardiology Consult', 'Specialist', 60],
    ['dermatology-consult', 'Dermatology Consult', 'Specialist', 30],
    ['nutrition-counseling', 'Nutrition Counseling', 'Counseling', 45],
    ['behavioral-health-intake', 'Behavioral Health Intake', 'Counseling', 60],
    ['physical-therapy', 'Physical Therapy Session', 'Therapy', 45],
    ['lab-draw', 'Lab Draw', 'Procedure', 15],
    ['vaccination', 'Vaccination', 'Procedure', 15],
    ['echocardiogram', 'Echocardiogram', 'Imaging', 60],
  ] as const
).map(([id, name, category, durationMinutes]) => ({
  ...buildSchedulableService({
    id,
    name,
    category,
    durationMinutes,
    alignmentMinutes: 15,
    locationIds: ['main-clinic'],
  }),
  availableTime: [weeklyHours(WEEKDAYS, '09:00:00', '17:00:00')],
}));

/**
 * The clinic as an administrator configuring it sees it: `SchedulingFixtures`, with its visit types filled out
 * the way a clinic would set them, more visit types covering service facilities, split hours, and group
 * capacity, and what booking hides. Visit types that have no duration or are turned off, a provider on leave
 * whose Schedule is switched off, a retired device, a room with no Schedule, and a provider with no time zone.
 *
 * Kept out of `SchedulingFixtures`, whose tests read the whole list.
 */
export const ConfigFixtures = [
  ...SchedulingFixtures.map((resource) => (resource.id && CONFIGURED_SERVICES.get(resource.id)) || resource),
  InitialConsultationService,
  GroupEducationService,
  UnconfiguredService,
  DiscontinuedService,
  IronInfusionService,
  ...CatalogServices,
  DrNguyenPractitioner,
  DrNguyenSchedule,
  DrReyesPractitioner,
  DrReyesSchedule,
  Ultrasound3Device,
  Ultrasound3Schedule,
  ExamRoomC,
  DrPatelPractitioner,
  DrPatelSchedule,
  DrBrooksPractitioner,
  DrBrooksLinkedRole,
  DrBrooksRole,
  DrBrooksSchedule,
];

const SPECIALTY_CLINICS = [
  'Allergy',
  'Cardiology',
  'Dermatology',
  'Endocrinology',
  'Gastroenterology',
  'Nephrology',
  'Neurology',
  'Oncology',
  'Orthopedics',
  'Pediatrics',
  'Pulmonology',
  'Rheumatology',
] as const;

const SPECIALTY_VISITS = [
  ['new-patient', 'New Patient Visit', 60],
  ['follow-up', 'Follow-up', 20],
  ['telehealth', 'Telehealth Follow-up', 20],
  ['procedure-consult', 'Procedure Consult', 45],
  ['results-review', 'Results Review', 15],
  ['annual-review', 'Annual Review', 30],
  ['pre-op', 'Pre-op Visit', 30],
] as const;

const SpecialtyServices: WithId<HealthcareService>[] = SPECIALTY_CLINICS.flatMap((specialty) =>
  SPECIALTY_VISITS.map(([kind, visit, durationMinutes]) => ({
    ...buildSchedulableService({
      id: `${specialty.toLowerCase()}-${kind}`,
      name: `${specialty} ${visit}`,
      category: specialty,
      durationMinutes,
      alignmentMinutes: 15,
    }),
    availableTime: [weeklyHours(WEEKDAYS, '08:00:00', '17:00:00')],
  }))
);

const CardiologyFollowUp = SpecialtyServices.find(
  (service) => service.id === 'cardiology-follow-up'
) as WithId<HealthcareService>;

export const DrLindqvistPractitioner: WithId<Practitioner> = {
  resourceType: 'Practitioner',
  id: 'dr-lindqvist',
  name: [{ given: ['Elin'], family: 'Lindqvist', prefix: ['Dr.'] }],
  extension: [{ url: TimezoneExtensionURI, valueCode: 'America/New_York' }],
};

/** Offers 70 of the 84 specialty visit types, and sees cardiology follow-ups only on Monday and Wednesday. */
export const DrLindqvistSchedule = setScheduleAvailability(
  {
    ...buildSchedule('schedule-dr-lindqvist', 'Practitioner/dr-lindqvist', 'Dr. Elin Lindqvist'),
    serviceType: SpecialtyServices.filter(
      (service) => !service.id.startsWith('oncology-') && !service.id.startsWith('pediatrics-')
    ).flatMap((service) => toServiceTypeCodeableConcepts(service)),
  },
  CardiologyFollowUp,
  [{ daysOfWeek: ['mon', 'wed'], availableStartTime: '08:00:00', availableEndTime: '12:00:00' }]
) as WithId<Schedule>;

const NeurologyNewPatient = SpecialtyServices.find(
  (service) => service.id === 'neurology-new-patient'
) as WithId<HealthcareService>;

export const DrMensahPractitioner: WithId<Practitioner> = {
  resourceType: 'Practitioner',
  id: 'dr-mensah',
  name: [{ given: ['Kwame'], family: 'Mensah', prefix: ['Dr.'] }],
  extension: [{ url: TimezoneExtensionURI, valueCode: 'America/New_York' }],
};

export const DrMensahSchedule = setScheduleAvailability(
  {
    ...buildSchedule('schedule-dr-mensah', 'Practitioner/dr-mensah', 'Dr. Kwame Mensah'),
    serviceType: [allServiceTypesCodeableConcept()],
  },
  NeurologyNewPatient,
  [{ daysOfWeek: ['fri'], availableStartTime: '13:00:00', availableEndTime: '17:00:00' }]
) as WithId<Schedule>;

/**
 * A specialty group's 84 visit types, a provider offering most of them, and one offering all of them, more than fit
 * on a page. Kept out of `ConfigFixtures`, whose tests count its visit types.
 */
export const ManyVisitTypesFixtures = [
  ...SpecialtyServices,
  DrLindqvistPractitioner,
  DrLindqvistSchedule,
  DrMensahPractitioner,
  DrMensahSchedule,
];

/**
 * Moves a set of fixtures onto the viewer's own clock.
 *
 * The fixtures are kept in Eastern and Central time, so anything rendered from them is
 * read from somewhere else — times labelled with their zone, and the calendar's notice
 * naming the clock it is drawn on. This is for showing the other case, where there is
 * nothing to disambiguate and none of that appears.
 *
 * @param resources - The fixtures to move. Cloned rather than changed.
 * @returns The same fixtures, with every zone they declare replaced by the viewer's.
 */
export function inViewerTimezone(resources: readonly Resource[]): Resource[] {
  const timezone = getBrowserTimezone();
  return resources.map((resource) => {
    const clone = deepClone(resource);
    if ('extension' in clone) {
      setTimezones(clone.extension, timezone);
    }
    return clone;
  });
}

/**
 * Rewrites every extension naming a timezone, at whatever depth it sits: an actor
 * declares its zone at the top level, while a service or a schedule declares one inside
 * its `SchedulingParameters`.
 *
 * @param extensions - The extensions to walk, changed in place.
 * @param timezone - The zone to write.
 */
function setTimezones(extensions: Extension[] | undefined, timezone: string): void {
  for (const extension of extensions ?? []) {
    if (extension.url === TimezoneExtensionURI || extension.url === 'timezone') {
      extension.valueCode = timezone;
    }
    setTimezones(extension.extension, timezone);
  }
}

export interface ProposedAppointmentOptions {
  readonly start: string;
  readonly durationMinutes?: number;
  /** References of the schedules the appointment is held on. */
  readonly scheduleReferences?: readonly string[];
  /**
   * The actors participating, mirroring the schedules' actors. Given as bare
   * reference strings or as references carrying a display, since the server
   * copies a Schedule's actor across whole and a display is how the person is
   * named on screen.
   */
  readonly actorReferences?: readonly (string | ParticipantActor)[];
  /** The service it is proposed for. Defaults to the imaging service. */
  readonly serviceId?: string;
}

/**
 * Builds a proposed Appointment shaped like one from `Appointment/$find`,
 * including the `contained` Slots that `$book` and `$hold` require.
 *
 * @param options - Start time, length, and the schedules and actors involved.
 * @returns A proposed Appointment.
 */
export function buildProposedAppointment(options: ProposedAppointmentOptions): Appointment {
  const {
    start,
    durationMinutes = 30,
    scheduleReferences = ['Schedule/schedule-ultrasound-1'],
    actorReferences = ['Device/ultrasound-1'],
    serviceId = IMAGING.id,
  } = options;

  const end = new Date(new Date(start).getTime() + durationMinutes * 60 * 1000).toISOString();
  const actors = actorReferences.map((actor) => (typeof actor === 'string' ? { reference: actor } : actor));

  return {
    resourceType: 'Appointment',
    status: 'proposed',
    start,
    end,
    serviceType: [
      {
        coding: [{ system: APPOINTMENT_TYPE_SYSTEM, code: serviceId }],
        extension: [{ url: ServiceTypeReferenceURI, valueReference: { reference: `HealthcareService/${serviceId}` } }],
      },
    ],
    participant: setPrimaryProvider(
      actors.map((actor) => ({ actor, required: 'required', status: 'needs-action' })),
      actors.find((actor) => actor.reference?.startsWith('Practitioner/'))
    ),
    contained: scheduleReferences.map((reference) => ({
      resourceType: 'Slot',
      status: 'busy',
      start,
      end,
      schedule: { reference },
    })),
  };
}

/**
 * Wraps proposed appointments in the searchset Bundle that `$find` returns.
 * @param appointments - The proposed appointments.
 * @returns A searchset Bundle.
 */
export function buildFindBundle(appointments: readonly Appointment[]): Bundle<Appointment> {
  return {
    resourceType: 'Bundle',
    type: 'searchset',
    entry: appointments.map((resource) => ({ resource })),
  };
}

/**
 * A provider whose only role names the clinic's second floor rather than the clinic,
 * so a provider field booking at the clinic leaves them out while Exam Room B, on
 * that same floor, is offered.
 *
 * Kept out of `SchedulingFixtures` so it does not change the option counts the actor
 * and schedule tests assert on.
 */
export const DrOseiPractitioner: WithId<Practitioner> = {
  resourceType: 'Practitioner',
  id: 'dr-osei',
  name: [{ given: ['Ama'], family: 'Osei', prefix: ['Dr.'] }],
};

export const DrOseiRole: WithId<PractitionerRole> = {
  resourceType: 'PractitionerRole',
  id: 'role-dr-osei',
  practitioner: { reference: 'Practitioner/dr-osei' },
  healthcareService: [{ reference: 'HealthcareService/ultrasound-imaging' }],
  location: [{ reference: 'Location/second-floor' }],
};

export const DrOseiSchedule = buildSchedule('schedule-dr-osei', 'Practitioner/dr-osei', 'Dr. Ama Osei');

export const SubClinicProviderFixtures = [DrOseiPractitioner, DrOseiRole, DrOseiSchedule];

/** A project's own medical record number system, for identifiers carrying no type. */
export const MRN_SYSTEM = 'http://example.org/mrn';

// Patients for the field that has to tell one from another. Two of them share a
// name, which is the case the option row exists to answer: a name alone cannot
// separate them, so the row carries a birth date and a medical record number.
// One has none on file, and must still be listed rather than hidden.
function buildPatient(id: string, given: string, family: string, birthDate: string, mrn?: Identifier): WithId<Patient> {
  return {
    resourceType: 'Patient',
    id,
    name: [{ given: [given], family }],
    birthDate,
    identifier: mrn ? [mrn] : undefined,
  };
}

/** Typed as a medical record number, which is how it is read without configuration. */
export const ElderJordanPatient = buildPatient('jordan-elder', 'Jordan', 'Reyes', '1961-04-02', {
  type: { coding: [{ system: HL7_V2_0203, code: 'MR' }] },
  value: '100041',
});

/** Same name, different person, and no medical record number on file. */
export const YoungerJordanPatient = buildPatient('jordan-younger', 'Jordan', 'Reyes', '1994-11-30');

/** Identified only by the system that issued it, which is what `mrnSystem` names. */
export const UntypedMrnPatient = buildPatient('sam-whitfield', 'Sam', 'Whitfield', '1978-06-14', {
  system: MRN_SYSTEM,
  value: '100099',
});

export const PatientFixtures = [ElderJordanPatient, YoungerJordanPatient, UntypedMrnPatient];

export const MilesCooperPatient = buildPatient('pt-cooper', 'Miles', 'Cooper', '1985-02-11');

/** Who the calendar's appointments are for. Kept apart from {@link PatientFixtures}, the namesakes the patient search is tested against. */
export const AppointmentPatientFixtures = [
  MilesCooperPatient,
  buildPatient('pt-alvarez', 'Renee', 'Alvarez', '1972-09-03'),
  buildPatient('pt-jones', 'Liam', 'Jones', '2001-01-17'),
  buildPatient('pt-garcia', 'Eliana', 'Garcia', '1990-07-22'),
  buildPatient('pt-miller', 'Elijah', 'Miller', '1958-12-05'),
  buildPatient('pt-patel', 'Anika', 'Patel', '1983-03-19'),
  buildPatient('pt-novak', 'Theo', 'Novak', '1967-10-08'),
  buildPatient('pt-shah', 'Priya', 'Shah', '1992-05-26'),
];

/**
 * Appointments and Slots for the calendar view, dated Monday, May 4 2020 — the date
 * `MockDateWrapper` freezes the clock to — through Thursday, May 7, so they all fall within
 * the weekdays `MultiCalendar` opens on.
 */

/**
 * The times {@link RiveraImagingAppointment} holds, one per schedule it is held on.
 *
 * Slots link an appointment to every Schedule it is booked against and mark the time
 * as unavailable on those schedules. These explicit links name the schedules, not
 * `Appointment.participants`.
 */
export const RiveraImagingHeldSlots: WithId<Slot>[] = (
  [
    ['slot-rivera-imaging-tue', DrRiveraSchedule],
    ['slot-ultrasound-1-imaging-tue', Ultrasound1Schedule],
    ['slot-exam-room-a-imaging-tue', ExamRoomASchedule],
  ] as const
).map(([id, schedule]) => ({
  resourceType: 'Slot',
  id,
  status: 'busy',
  start: '2020-05-05T17:00:00Z',
  end: '2020-05-05T17:30:00Z',
  schedule: createReference(schedule),
}));

/**
 * A same-day imaging visit needing the provider, the device, and the room together.
 *
 * Carries a `Patient` participant even though nothing here books against one: the
 * calendar titles an appointment event with the patient's name, so without one it
 * would just read "No Patient".
 */
export const RiveraImagingAppointment: WithId<Appointment> = {
  resourceType: 'Appointment',
  id: 'appt-rivera-imaging-tue',
  status: 'booked',
  start: '2020-05-05T17:00:00Z',
  end: '2020-05-05T17:30:00Z',
  serviceType: toServiceTypeCodeableConcepts(UltrasoundImagingService),
  // Held in Dr. Rivera's zone, so its card and details tell it on Eastern time.
  extension: [{ url: TimezoneExtensionURI, valueCode: 'America/New_York' }],
  comment: 'Bring prior films',
  slot: RiveraImagingHeldSlots.map(createReference),
  supportingInformation: [toAppointmentSiteReference(MainClinic)],
  participant: setPrimaryProvider(
    [
      { status: 'accepted', actor: createReference(MilesCooperPatient) },
      { status: 'accepted', actor: createReference(DrRiveraPractitioner) },
      { status: 'accepted', actor: createReference(Ultrasound1Device) },
      { status: 'accepted', actor: createReference(ExamRoomA) },
    ],
    createReference(DrRiveraPractitioner)
  ),
};

/**
 * The times {@link OkaforImagingAppointment} holds, one per schedule it is held on.
 *
 * A booked visit holds a Slot on every schedule it is booked against, and it is those
 * Slots — not the appointment's participants — that say which of an actor's schedules
 * the visit is on. Moving the visit reads them back.
 */
export const OkaforImagingHeldSlots: WithId<Slot>[] = (
  [
    ['slot-okafor-imaging-wed', DrOkaforSchedule],
    ['slot-ultrasound-2-imaging-wed', Ultrasound2Schedule],
    ['slot-exam-room-b-imaging-wed', ExamRoomBSchedule],
  ] as const
).map(([id, schedule]) => ({
  resourceType: 'Slot',
  id,
  status: 'busy',
  start: '2020-05-06T18:00:00Z',
  end: '2020-05-06T18:30:00Z',
  schedule: createReference(schedule),
}));

export const OkaforImagingAppointment: WithId<Appointment> = {
  resourceType: 'Appointment',
  id: 'appt-okafor-imaging-wed',
  status: 'booked',
  start: '2020-05-06T18:00:00Z',
  end: '2020-05-06T18:30:00Z',
  serviceType: toServiceTypeCodeableConcepts(UltrasoundImagingService),
  extension: [
    {
      url: SchedulingExternalUrlURI,
      valueUrl: 'https://foomedical.com/appointments?date=05%2F06%2F2020&mrn=456',
    },
    // Held in Dr. Okafor's zone, so its card and details tell it on Central time.
    { url: TimezoneExtensionURI, valueCode: 'America/Chicago' },
  ],
  participant: setPrimaryProvider(
    [
      { status: 'accepted', actor: { reference: 'Patient/pt-alvarez', display: 'Renee Alvarez' } },
      { status: 'accepted', actor: createReference(DrOkaforPractitioner) },
      { status: 'accepted', actor: createReference(Ultrasound2Device) },
      { status: 'accepted', actor: createReference(ExamRoomB) },
    ],
    createReference(DrOkaforPractitioner)
  ),
  slot: OkaforImagingHeldSlots.map(createReference),
  supportingInformation: [toAppointmentSiteReference(MainClinic)],
};

/** Open availability outside the booked visits, on the pinned "today." */
export const RiveraFreeSlot: WithId<Slot> = {
  resourceType: 'Slot',
  id: 'slot-rivera-free-mon',
  status: 'free',
  start: '2020-05-04T14:00:00Z',
  end: '2020-05-04T16:00:00Z',
  schedule: createReference(DrRiveraSchedule),
  comment: 'Open for same-day imaging consults',
};

/** Blocked time, shown distinctly from a booked appointment. */
export const ExamRoomABlockedSlot: WithId<Slot> = {
  resourceType: 'Slot',
  id: 'slot-exam-room-a-blocked-thu',
  status: 'busy-unavailable',
  start: '2020-05-07T15:00:00Z',
  end: '2020-05-07T17:00:00Z',
  schedule: createReference(ExamRoomASchedule),
  comment: 'Equipment maintenance',
};

/** Availability at the satellite site, for when the service facility filter is switched. */
export const SatelliteRoomFreeSlot: WithId<Slot> = {
  resourceType: 'Slot',
  id: 'slot-satellite-room-free-thu',
  status: 'free',
  start: '2020-05-07T13:00:00Z',
  end: '2020-05-07T15:00:00Z',
  schedule: createReference(SatelliteRoomSchedule),
};

/**
 * Create a Practitioner performing a series of Telehealth visits with
 * patients and no other resources
 */

function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.valueOf() + minutes * 60 * 1000);
}

// A Practitioner who performs Telehealth visits
export const DrBrownPractitioner: WithId<Practitioner> = {
  resourceType: 'Practitioner',
  id: 'dr-brown',
  name: [{ given: ['Olivia'], family: 'Brown', prefix: ['Dr.'] }],
};

export const DrBrownSchedule = buildSchedule(
  'schedule-dr-brown',
  'Practitioner/dr-brown',
  'Dr. Olivia Brown',
  TELEHEALTH
);

const patientRefs: Reference<Patient>[] = [
  { reference: 'Patient/pt-jones', display: 'Liam Jones' },
  { reference: 'Patient/pt-garcia', display: 'Eliana Garcia' },
  { reference: 'Patient/pt-miller', display: 'Elijah Miller' },
];

export const DrBrownSlots: WithId<Slot>[] = (
  [
    ['brown-1', '2020-05-05T20:00:00Z'],
    ['brown-2', '2020-05-05T20:20:00Z'],
    ['brown-3', '2020-05-05T20:40:00Z'],
  ] as const
).map(([id, start]) => ({
  resourceType: 'Slot',
  id,
  status: 'busy',
  schedule: createReference(DrBrownSchedule),
  start,
  end: addMinutes(new Date(start), 20).toISOString(),
}));

export const DrBrownAppointments: WithId<Appointment>[] = DrBrownSlots.map((slot, idx) => ({
  resourceType: 'Appointment',
  id: `appointment-${slot.id}`,
  status: idx === 2 ? 'pending' : 'booked',
  start: slot.start,
  end: slot.end,
  serviceType: toServiceTypeCodeableConcepts(TelehealthService),
  slot: [createReference(slot)],
  participant: setPrimaryProvider(
    [
      { status: 'accepted', actor: createReference(DrBrownPractitioner) },
      { status: 'accepted', actor: patientRefs[idx] },
    ],
    createReference(DrBrownPractitioner)
  ),
  supportingInformation: [toAppointmentSiteReference(MainClinic)],
  ...(idx === 1 && garciaSeriesOccurrence(2)),
}));

/**
 * A time on Monday morning, on the viewer's clock as the pinned "now" (12:05 that day) is, so
 * it falls before then in any timezone.
 * @param hour - The hour, 0 to 23.
 * @param minute - The minute.
 * @returns The time, as an instant.
 */
function mondayMorningAt(hour: number, minute = 0): string {
  return new Date(2020, 4, 4, hour, minute).toISOString();
}

/** The times {@link MondayImagingAppointment} held, one per schedule it was held on. */
export const MondayImagingHeldSlots: WithId<Slot>[] = (
  [
    ['slot-rivera-imaging-mon', DrRiveraSchedule],
    ['slot-ultrasound-1-imaging-mon', Ultrasound1Schedule],
    ['slot-exam-room-a-imaging-mon', ExamRoomASchedule],
  ] as const
).map(([id, schedule]) => ({
  resourceType: 'Slot',
  id,
  status: 'busy',
  start: mondayMorningAt(9),
  end: mondayMorningAt(9, 30),
  schedule: createReference(schedule),
}));

/** An imaging visit seen earlier on the pinned "today", so drawn as past. */
export const MondayImagingAppointment: WithId<Appointment> = {
  resourceType: 'Appointment',
  id: 'appt-rivera-imaging-mon',
  status: 'fulfilled',
  start: mondayMorningAt(9),
  end: mondayMorningAt(9, 30),
  serviceType: toServiceTypeCodeableConcepts(UltrasoundImagingService),
  slot: MondayImagingHeldSlots.map(createReference),
  supportingInformation: [toAppointmentSiteReference(MainClinic)],
  participant: setPrimaryProvider(
    [
      { status: 'accepted', actor: { reference: 'Patient/pt-patel', display: 'Anika Patel' } },
      { status: 'accepted', actor: createReference(DrRiveraPractitioner) },
      { status: 'accepted', actor: createReference(Ultrasound1Device) },
      { status: 'accepted', actor: createReference(ExamRoomA) },
    ],
    createReference(DrRiveraPractitioner)
  ),
};

export const MondayTelehealthHeldSlot: WithId<Slot> = {
  resourceType: 'Slot',
  id: 'brown-mon',
  status: 'busy',
  schedule: createReference(DrBrownSchedule),
  start: mondayMorningAt(10),
  end: mondayMorningAt(10, 30),
};

/** A telehealth visit the patient missed earlier on the pinned "today", so drawn as past. */
export const MondayTelehealthAppointment: WithId<Appointment> = {
  resourceType: 'Appointment',
  id: 'appointment-brown-mon',
  status: 'noshow',
  start: MondayTelehealthHeldSlot.start,
  end: MondayTelehealthHeldSlot.end,
  serviceType: toServiceTypeCodeableConcepts(TelehealthService),
  slot: [createReference(MondayTelehealthHeldSlot)],
  participant: setPrimaryProvider(
    [
      { status: 'accepted', actor: createReference(DrBrownPractitioner) },
      { status: 'accepted', actor: { reference: 'Patient/pt-novak', display: 'Theo Novak' } },
    ],
    createReference(DrBrownPractitioner)
  ),
  supportingInformation: [toAppointmentSiteReference(MainClinic)],
};

/**
 * Eliana Garcia sees Dr. Brown weekly, three times: this week's visit is the second, and
 * the first and third are a week either side, each holding its own Slot.
 */
const GarciaSeriesOtherWeeks = (
  [
    [1, -1],
    [3, 1],
  ] as const
).map(([position, weeks]) => {
  const slot: WithId<Slot> = {
    ...DrBrownSlots[1],
    id: `brown-garcia-${position}`,
    start: addMinutes(new Date(DrBrownSlots[1].start), weeks * 7 * 24 * 60).toISOString(),
    end: addMinutes(new Date(DrBrownSlots[1].end), weeks * 7 * 24 * 60).toISOString(),
  };
  const appointment: WithId<Appointment> = {
    ...DrBrownAppointments[1],
    id: `appointment-${slot.id}`,
    start: slot.start,
    end: slot.end,
    slot: [createReference(slot)],
    ...garciaSeriesOccurrence(position),
  };
  return { slot, appointment };
});

export const GarciaSeriesSlots = GarciaSeriesOtherWeeks.map(({ slot }) => slot);
export const GarciaSeriesAppointments = GarciaSeriesOtherWeeks.map(({ appointment }) => appointment);

/**
 * Tags an occurrence of Eliana Garcia's series as `$book` does, keeping the template on the
 * first occurrence alone.
 * @param position - Which occurrence it is, counting from 1.
 * @returns The appointment's identifier and extensions.
 */
function garciaSeriesOccurrence(position: number): Pick<Appointment, 'identifier' | 'extension'> {
  return {
    identifier: [{ system: RecurringAppointmentSeriesIdentifierSystem, value: 'garcia-weekly-telehealth' }],
    extension: [
      ...(position === 1
        ? [{ url: RecurrenceTemplateExtensionURI, extension: [{ url: 'occurrenceCount', valuePositiveInt: 3 }] }]
        : []),
      { url: RecurrenceIdExtensionURI, valuePositiveInt: position },
    ],
  };
}

export const SatelliteTelehealthHeldSlot: WithId<Slot> = {
  resourceType: 'Slot',
  id: 'brown-thu',
  status: 'busy',
  schedule: createReference(DrBrownSchedule),
  start: '2020-05-07T20:00:00Z',
  end: '2020-05-07T20:20:00Z',
};

/** A telehealth visit Dr. Brown sees from the satellite, so the satellite has a visit to filter to. */
export const SatelliteTelehealthAppointment: WithId<Appointment> = {
  resourceType: 'Appointment',
  id: 'appointment-brown-thu',
  status: 'booked',
  start: SatelliteTelehealthHeldSlot.start,
  end: SatelliteTelehealthHeldSlot.end,
  serviceType: toServiceTypeCodeableConcepts(TelehealthService),
  slot: [createReference(SatelliteTelehealthHeldSlot)],
  supportingInformation: [toAppointmentSiteReference(SatelliteClinic)],
  participant: setPrimaryProvider(
    [
      { status: 'accepted', actor: createReference(DrBrownPractitioner) },
      { status: 'accepted', actor: { reference: 'Patient/pt-shah', display: 'Priya Shah' } },
    ],
    createReference(DrBrownPractitioner)
  ),
};

export const ChenInfusionHeldSlot: WithId<Slot> = {
  resourceType: 'Slot',
  id: 'slot-chen-infusion-thu',
  status: 'busy',
  start: '2020-05-07T14:00:00Z',
  end: '2020-05-07T15:00:00Z',
  schedule: createReference(DrChenInfusionSchedule),
};

export const ChenInfusionBufferSlot: WithId<Slot> = {
  resourceType: 'Slot',
  id: 'slot-chen-infusion-thu-after',
  status: 'busy-unavailable',
  start: '2020-05-07T15:00:00Z',
  end: '2020-05-07T15:15:00Z',
  schedule: createReference(DrChenInfusionSchedule),
  comment: 'buffer after appointment',
};

/**
 * An infusion on Dr. Chen's calendar, booked for a visit type asking for procedure and diagnosis
 * codes and a medical necessity attestation, with all three given.
 */
export const ChenInfusionAppointment: WithId<Appointment> = {
  resourceType: 'Appointment',
  id: 'appt-chen-infusion-thu',
  status: 'booked',
  start: ChenInfusionHeldSlot.start,
  end: ChenInfusionHeldSlot.end,
  serviceType: [...toServiceTypeCodeableConcepts(InfusionService), { coding: [ProcedureCodes[0]] }],
  reasonCode: [{ coding: [DiagnosisCodes[0]] }],
  extension: [{ url: SchedulingMedicalNecessityURI, valueBoolean: true }],
  comment: 'Prefers the recliner by the window; allow extra time for IV access',
  slot: [createReference(ChenInfusionHeldSlot), createReference(ChenInfusionBufferSlot)],
  supportingInformation: [toAppointmentSiteReference(MainClinic)],
  participant: setPrimaryProvider(
    [
      { status: 'accepted', actor: createReference(ElderJordanPatient) },
      { status: 'accepted', actor: createReference(DrChenPractitioner) },
    ],
    createReference(DrChenPractitioner)
  ),
};

// This represents an appointment that was made through the FHIR API
// that does not have supporting links to resources HealthcareService
// or Slot.
export const LonelyAppointment: WithId<Appointment> = {
  resourceType: 'Appointment',
  id: 'appt-lonely',
  status: 'booked',
  start: '2020-05-07T18:00:00Z',
  end: '2020-05-07T19:00:00Z',
  supportingInformation: [toAppointmentSiteReference(MainClinic)],
  participant: [
    { status: 'accepted', actor: createReference(ElderJordanPatient) },
    { status: 'accepted', actor: createReference(DrChenPractitioner) },
  ],
};

export const CalendarWeekFixtures = [
  RiveraImagingAppointment,
  ...RiveraImagingHeldSlots,
  OkaforImagingAppointment,
  ...OkaforImagingHeldSlots,
  RiveraFreeSlot,
  ExamRoomABlockedSlot,
  SatelliteRoomFreeSlot,
  DrBrownPractitioner,
  DrBrownSchedule,
  ...DrBrownSlots,
  ...DrBrownAppointments,
  MondayImagingAppointment,
  ...MondayImagingHeldSlots,
  MondayTelehealthHeldSlot,
  MondayTelehealthAppointment,
  ...GarciaSeriesSlots,
  ...GarciaSeriesAppointments,
  SatelliteTelehealthHeldSlot,
  SatelliteTelehealthAppointment,
  DrChenPractitioner,
  InfusionService,
  DrChenInfusionSchedule,
  ChenInfusionHeldSlot,
  ChenInfusionBufferSlot,
  ChenInfusionAppointment,
  LonelyAppointment,
];
