// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { CodeableConcept, Extension, Observation, Patient, Reference, Resource, Task } from '@medplum/fhirtypes';

/*
 * Deterministic corpus of realistic resources for FHIRPath benchmarks.
 *
 * Shapes follow what the Medplum server stores: server-populated `meta` (project, compartment, author),
 * US Core profiles and extensions, primitive extensions, choice-of-type values, and the spread of
 * small/large resources seen in production (vital signs, BP panels, labs, social history, workflow tasks).
 */

const LOINC = 'http://loinc.org';
const SNOMED = 'http://snomed.info/sct';
const UCUM = 'http://unitsofmeasure.org';
const OBS_CATEGORY = 'http://terminology.hl7.org/CodeSystem/observation-category';
const INTERPRETATION = 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation';
const US_CORE = 'http://hl7.org/fhir/us/core/StructureDefinition';
const PROJECT_ID = '0b6ac3b5-b8ad-4bfa-a1f4-5b6bc8c6d81e';

type Rng = () => number;

/**
 * Mulberry32 PRNG: small, fast, and good enough for picking fixture shapes deterministically.
 * @param seed - The 32-bit seed.
 * @returns A function returning floats in [0, 1).
 */
function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Gen {
  private readonly rng: Rng;

  constructor(seed: number) {
    this.rng = mulberry32(seed);
  }

  chance(p: number): boolean {
    return this.rng() < p;
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.rng() * (max - min + 1));
  }

  decimal(min: number, max: number, digits: number): number {
    return Number((min + this.rng() * (max - min)).toFixed(digits));
  }

  pick<T>(arr: readonly T[]): T {
    return arr[Math.floor(this.rng() * arr.length)];
  }

  uuid(): string {
    const hex = (n: number): string =>
      Array.from({ length: n }, () => Math.floor(this.rng() * 16).toString(16)).join('');
    return `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
  }

  date(fromYear: number, toYear: number): string {
    const y = this.int(fromYear, toYear);
    const m = String(this.int(1, 12)).padStart(2, '0');
    const d = String(this.int(1, 28)).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  dateTime(fromYear = 2022, toYear = 2026): string {
    const h = String(this.int(0, 23)).padStart(2, '0');
    const min = String(this.int(0, 59)).padStart(2, '0');
    const s = String(this.int(0, 59)).padStart(2, '0');
    return `${this.date(fromYear, toYear)}T${h}:${min}:${s}.${String(this.int(0, 999)).padStart(3, '0')}Z`;
  }
}

function concept(system: string, code: string, display: string, text?: string): CodeableConcept {
  return { coding: [{ system, code, display }], ...(text ? { text } : undefined) };
}

function ref(resourceType: string, id: string, display?: string): Reference<never> {
  return { reference: `${resourceType}/${id}`, ...(display ? { display } : undefined) };
}

function serverMeta(g: Gen, patientId: string | undefined, profile?: string): Resource['meta'] {
  return {
    versionId: g.uuid(),
    lastUpdated: g.dateTime(2025, 2026),
    project: PROJECT_ID,
    author: ref('Practitioner', g.uuid()),
    compartment: [{ reference: `Project/${PROJECT_ID}` }, ...(patientId ? [{ reference: `Patient/${patientId}` }] : [])],
    ...(profile ? { profile: [profile] } : undefined),
    ...(g.chance(0.2) ? { tag: [{ system: 'https://example.com/tags', code: g.pick(['imported', 'reviewed']) }] } : {}),
  };
}

// --- Patient ----------------------------------------------------------------------------------

const GIVEN = ['Homer', 'Marge', 'Lisa', 'Bart', 'Maggie', 'Ned', 'Edna', 'Waylon', 'Seymour', 'Apu'];
const FAMILY = ['Simpson', 'Flanders', 'Krabappel', 'Smithers', 'Skinner', 'Nahasapeemapetilon', 'Van Houten'];
const CITIES: [string, string, string][] = [
  ['Springfield', 'IL', '62701'],
  ['Shelbyville', 'IL', '62565'],
  ['Capital City', 'NY', '12207'],
  ['Ogdenville', 'OR', '97035'],
];
const RACES = [
  ['2106-3', 'White'],
  ['2054-5', 'Black or African American'],
  ['2028-9', 'Asian'],
  ['1002-5', 'American Indian or Alaska Native'],
];

function usCoreRace(g: Gen): Extension {
  const [code, display] = g.pick(RACES);
  return {
    url: `${US_CORE}/us-core-race`,
    extension: [
      { url: 'ombCategory', valueCoding: { system: 'urn:oid:2.16.840.1.113883.6.238', code, display } },
      { url: 'text', valueString: display },
    ],
  };
}

function usCoreEthnicity(g: Gen): Extension {
  const hispanic = g.chance(0.2);
  const display = hispanic ? 'Hispanic or Latino' : 'Not Hispanic or Latino';
  return {
    url: `${US_CORE}/us-core-ethnicity`,
    extension: [
      {
        url: 'ombCategory',
        valueCoding: { system: 'urn:oid:2.16.840.1.113883.6.238', code: hispanic ? '2135-2' : '2186-5', display },
      },
      { url: 'text', valueString: display },
    ],
  };
}

export function generatePatient(g: Gen): Patient {
  const id = g.uuid();
  const family = g.pick(FAMILY);
  const given = g.pick(GIVEN);
  const gender = g.pick(['male', 'female', 'other', 'unknown'] as const);
  const rich = g.chance(0.6); // Imported (e.g. via C-CDA/Synthea) patients carry most of US Core

  const patient: Patient = {
    resourceType: 'Patient',
    id,
    meta: serverMeta(g, id, rich ? `${US_CORE}/us-core-patient` : undefined),
    identifier: [{ system: 'http://hospital.example.org/mrn', value: `MRN${g.int(100000, 999999)}` }],
    active: true,
    name: [{ use: 'official', family, given: g.chance(0.5) ? [given, g.pick(GIVEN)] : [given] }],
    telecom: [{ system: 'phone', value: `555-${g.int(100, 999)}-${g.int(1000, 9999)}`, use: 'home' }],
    gender,
    birthDate: g.date(1930, 2020),
    address: [
      (() => {
        const [city, state, postalCode] = g.pick(CITIES);
        return {
          use: 'home' as const,
          line: [`${g.int(1, 999)} Evergreen Terrace`],
          city,
          state,
          postalCode,
          country: 'US',
        };
      })(),
    ],
  };

  if (rich) {
    patient.extension = [
      usCoreRace(g),
      usCoreEthnicity(g),
      { url: `${US_CORE}/us-core-birthsex`, valueCode: gender === 'male' ? 'M' : 'F' },
    ];
    patient.identifier?.push({
      type: concept('http://terminology.hl7.org/CodeSystem/v2-0203', 'SS', 'Social Security number'),
      system: 'http://hl7.org/fhir/sid/us-ssn',
      value: `999-${g.int(10, 99)}-${g.int(1000, 9999)}`,
    });
    patient.telecom?.push(
      { system: 'phone', value: `555-${g.int(100, 999)}-${g.int(1000, 9999)}`, use: 'mobile', rank: 1 },
      { system: 'email', value: `${given.toLowerCase()}@example.com` }
    );
    patient.maritalStatus = concept('http://terminology.hl7.org/CodeSystem/v3-MaritalStatus', 'M', 'Married');
    patient.communication = [
      { language: concept('urn:ietf:bcp:47', 'en-US', 'English (United States)'), preferred: true },
    ];
    patient.generalPractitioner = [ref('Practitioner', g.uuid(), 'Dr. Julius Hibbert')];
    patient.managingOrganization = ref('Organization', g.uuid(), 'Springfield General');
  }
  if (g.chance(0.3)) {
    patient.name?.push({ use: 'nickname', given: [given.slice(0, 3)] });
  }
  if (g.chance(0.2)) {
    // Primitive extension: typed property access must merge `_birthDate` into the `birthDate` value
    Object.assign(patient, {
      _birthDate: {
        extension: [
          { url: 'http://hl7.org/fhir/StructureDefinition/patient-birthTime', valueDateTime: g.dateTime(1930, 2020) },
        ],
      },
    });
  }
  if (g.chance(0.25)) {
    const [city, state, postalCode] = g.pick(CITIES);
    patient.address?.push({
      use: 'old',
      line: [`${g.int(1, 999)} Main St`, `Apt ${g.int(1, 30)}`],
      city,
      state,
      postalCode,
      period: { start: g.date(2000, 2010), end: g.date(2011, 2020) },
    });
  }
  if (g.chance(0.15)) {
    patient.contact = [
      {
        relationship: [concept('http://terminology.hl7.org/CodeSystem/v2-0131', 'N', 'Next-of-Kin')],
        name: { family, given: [g.pick(GIVEN)] },
        telecom: [{ system: 'phone', value: `555-${g.int(100, 999)}-${g.int(1000, 9999)}` }],
      },
    ];
  }
  if (g.chance(0.05)) {
    patient.deceasedDateTime = g.dateTime();
  }
  if (g.chance(0.1)) {
    patient.multipleBirthInteger = g.int(1, 3);
  }
  return patient;
}

// --- Observation ------------------------------------------------------------------------------

const VITALS: [string, string, string, string, number, number][] = [
  ['8867-4', 'Heart rate', '/min', '/min', 50, 120],
  ['8310-5', 'Body temperature', 'Cel', 'C', 36, 39.5],
  ['29463-7', 'Body weight', 'kg', 'kg', 3, 140],
  ['8302-2', 'Body height', 'cm', 'cm', 50, 200],
  ['39156-5', 'Body mass index', 'kg/m2', 'kg/m2', 15, 40],
  ['2708-6', 'Oxygen saturation', '%', '%', 88, 100],
  ['9279-1', 'Respiratory rate', '/min', '/min', 10, 30],
];
const LABS: [string, string, string, number, number][] = [
  ['2339-0', 'Glucose [Mass/volume] in Blood', 'mg/dL', 70, 110],
  ['4548-4', 'Hemoglobin A1c/Hemoglobin.total in Blood', '%', 4, 6],
  ['2093-3', 'Cholesterol [Mass/volume] in Serum or Plasma', 'mg/dL', 125, 200],
  ['718-7', 'Hemoglobin [Mass/volume] in Blood', 'g/dL', 12, 17],
  ['2160-0', 'Creatinine [Mass/volume] in Serum or Plasma', 'mg/dL', 0.6, 1.3],
];

function category(code: string, display: string): CodeableConcept[] {
  return [concept(OBS_CATEGORY, code, display)];
}

function baseObservation(g: Gen, profile?: string): Observation & { subject: Reference } {
  const patientId = g.uuid();
  return {
    resourceType: 'Observation',
    id: g.uuid(),
    meta: serverMeta(g, patientId, profile),
    status: g.pick(['final', 'final', 'final', 'amended', 'preliminary'] as const),
    code: { text: '' },
    subject: ref('Patient', patientId, `${g.pick(GIVEN)} ${g.pick(FAMILY)}`),
    encounter: g.chance(0.7) ? ref('Encounter', g.uuid()) : undefined,
    effectiveDateTime: g.dateTime(),
    issued: g.dateTime(),
    performer: g.chance(0.6) ? [ref('Practitioner', g.uuid())] : undefined,
  };
}

function vitalSign(g: Gen): Observation {
  const [code, display, unit, unitDisplay, lo, hi] = g.pick(VITALS);
  const obs = baseObservation(g, `${US_CORE}/us-core-vital-signs`);
  obs.category = category('vital-signs', 'Vital Signs');
  obs.code = concept(LOINC, code, display, display);
  obs.valueQuantity = { value: g.decimal(lo, hi, 1), unit: unitDisplay, system: UCUM, code: unit };
  return obs;
}

function bloodPressure(g: Gen): Observation {
  const obs = baseObservation(g, `${US_CORE}/us-core-blood-pressure`);
  obs.category = category('vital-signs', 'Vital Signs');
  obs.code = concept(LOINC, '85354-9', 'Blood pressure panel with all children optional', 'Blood pressure');
  obs.component = [
    {
      code: concept(LOINC, '8480-6', 'Systolic blood pressure'),
      valueQuantity: { value: g.int(95, 170), unit: 'mmHg', system: UCUM, code: 'mm[Hg]' },
    },
    {
      code: concept(LOINC, '8462-4', 'Diastolic blood pressure'),
      valueQuantity: { value: g.int(55, 110), unit: 'mmHg', system: UCUM, code: 'mm[Hg]' },
    },
  ];
  if (g.chance(0.3)) {
    obs.bodySite = concept(SNOMED, '368209003', 'Right arm');
    obs.method = concept(SNOMED, '37931006', 'Auscultation');
  }
  return obs;
}

function lab(g: Gen): Observation {
  const [code, display, unit, lo, hi] = g.pick(LABS);
  const obs = baseObservation(g, `${US_CORE}/us-core-observation-lab`);
  obs.category = category('laboratory', 'Laboratory');
  obs.code = { ...concept(LOINC, code, display), text: display };
  const value = g.decimal(lo * 0.7, hi * 1.3, 1);
  obs.valueQuantity = { value, unit, system: UCUM, code: unit };
  obs.referenceRange = [
    { low: { value: lo, unit, system: UCUM, code: unit }, high: { value: hi, unit, system: UCUM, code: unit } },
  ];
  let flag = ['N', 'Normal'];
  if (value < lo) {
    flag = ['L', 'Low'];
  } else if (value > hi) {
    flag = ['H', 'High'];
  }
  obs.interpretation = [concept(INTERPRETATION, flag[0], flag[1])];
  obs.specimen = ref('Specimen', g.uuid());
  obs.basedOn = [ref('ServiceRequest', g.uuid())];
  obs.identifier = [{ system: 'https://lab.example.com/accession', value: `ACC-${g.int(100000, 999999)}` }];
  if (g.chance(0.3)) {
    obs.note = [{ text: 'Specimen slightly hemolyzed; interpret with caution.' }];
  }
  return obs;
}

function codedLab(g: Gen): Observation {
  const obs = baseObservation(g, `${US_CORE}/us-core-observation-lab`);
  obs.category = category('laboratory', 'Laboratory');
  obs.code = concept(LOINC, '94500-6', 'SARS-CoV-2 RNA Resp Ql NAA+probe');
  obs.valueCodeableConcept = g.chance(0.9)
    ? concept(SNOMED, '260385009', 'Negative')
    : concept(SNOMED, '10828004', 'Positive');
  obs.device = ref('Device', g.uuid());
  return obs;
}

function socialHistory(g: Gen): Observation {
  const obs = baseObservation(g, `${US_CORE}/us-core-smokingstatus`);
  obs.category = category('social-history', 'Social History');
  obs.code = concept(LOINC, '72166-2', 'Tobacco smoking status');
  obs.valueCodeableConcept = g.pick([
    concept(SNOMED, '266919005', 'Never smoked tobacco'),
    concept(SNOMED, '8517006', 'Ex-smoker'),
    concept(SNOMED, '77176002', 'Smoker'),
  ]);
  if (g.chance(0.5)) {
    delete obs.effectiveDateTime;
    obs.effectivePeriod = { start: g.dateTime(2010, 2020), end: g.dateTime(2021, 2026) };
  }
  return obs;
}

function survey(g: Gen): Observation {
  const obs = baseObservation(g);
  obs.category = category('survey', 'Survey');
  obs.code = concept(LOINC, '44261-6', 'Patient Health Questionnaire 9 item (PHQ-9) total score');
  obs.valueInteger = g.int(0, 27);
  obs.derivedFrom = [ref('QuestionnaireResponse', g.uuid())];
  obs.hasMember = Array.from({ length: g.int(2, 9) }, () => ref('Observation', g.uuid()));
  return obs;
}

const OBSERVATION_KINDS: [number, (g: Gen) => Observation][] = [
  [0.35, vitalSign],
  [0.15, bloodPressure],
  [0.25, lab],
  [0.07, codedLab],
  [0.1, socialHistory],
  [0.08, survey],
];

export function generateObservation(g: Gen): Observation {
  let r = g.decimal(0, 1, 6);
  for (const [weight, fn] of OBSERVATION_KINDS) {
    if (r < weight) {
      return fn(g);
    }
    r -= weight;
  }
  return vitalSign(g);
}

// --- Task -------------------------------------------------------------------------------------

const TASK_TYPES = [
  ['respond-to-message', 'Respond to Patient Message'],
  ['schedule-appointment', 'Schedule Appointment'],
  ['review-lab', 'Review Lab Result'],
  ['complete-questionnaire', 'Complete Questionnaire'],
  ['prior-auth', 'Submit Prior Authorization'],
];

export function generateTask(g: Gen): Task {
  const patientId = g.uuid();
  const [code, display] = g.pick(TASK_TYPES);
  const status = g.pick(['requested', 'ready', 'in-progress', 'completed', 'cancelled', 'on-hold'] as const);
  const task: Task = {
    resourceType: 'Task',
    id: g.uuid(),
    meta: serverMeta(g, patientId),
    status,
    intent: 'order',
    priority: g.pick(['routine', 'urgent', 'asap', 'stat'] as const),
    code: concept('https://medplum.com/medplum-task-demo/task-type', code, display),
    description: `${display} for patient`,
    focus: ref(g.pick(['Communication', 'DiagnosticReport', 'QuestionnaireResponse', 'Appointment']), g.uuid()),
    for: ref('Patient', patientId, `${g.pick(GIVEN)} ${g.pick(FAMILY)}`),
    authoredOn: g.dateTime(2022, 2024),
    lastModified: g.dateTime(2025, 2026),
    requester: ref('Practitioner', g.uuid()),
    performerType: [concept(SNOMED, g.pick(['224535009', '768820003']), 'Care team member')],
    businessStatus: concept('https://medplum.com/medplum-task-example-app/task-status', status, status),
  };
  if (g.chance(0.7)) {
    task.owner = ref(g.pick(['Practitioner', 'CareTeam', 'Organization']), g.uuid());
  }
  if (g.chance(0.5)) {
    task.restriction = { period: { end: g.dateTime() } };
  }
  if (g.chance(0.4)) {
    task.encounter = ref('Encounter', g.uuid());
    task.basedOn = [ref('ServiceRequest', g.uuid())];
  }
  if (status === 'in-progress' || status === 'completed') {
    task.executionPeriod = { start: g.dateTime(), ...(status === 'completed' ? { end: g.dateTime() } : undefined) };
  }
  if (g.chance(0.4)) {
    task.identifier = [{ system: 'https://example.com/task-id', value: `T-${g.int(10000, 99999)}` }];
    task.groupIdentifier = { system: 'https://example.com/task-group', value: `G-${g.int(100, 999)}` };
  }
  if (g.chance(0.5)) {
    task.input = [
      { type: { text: 'comment' }, valueString: 'Patient prefers morning appointments.' },
      { type: concept(LOINC, '74465-6', 'Questionnaire'), valueReference: ref('Questionnaire', g.uuid()) },
    ];
    if (g.chance(0.4)) {
      task.input.push({ type: { text: 'due-days' }, valueInteger: g.int(1, 30) });
    }
  }
  if (status === 'completed' && g.chance(0.7)) {
    task.output = [{ type: { text: 'result' }, valueReference: ref('QuestionnaireResponse', g.uuid()) }];
  }
  if (g.chance(0.3)) {
    task.note = [{ text: 'Called patient, left voicemail.', time: g.dateTime() }];
  }
  if (g.chance(0.2)) {
    task.partOf = [ref('Task', g.uuid())];
  }
  return task;
}

export interface Corpus {
  readonly Observation: Observation[];
  readonly Patient: Patient[];
  readonly Task: Task[];
}

/**
 * Builds the benchmark corpus. Same `seed` and `size` always yield identical resources.
 * @param size - Number of resources per type.
 * @param seed - PRNG seed.
 * @returns The corpus, keyed by resource type.
 */
export function buildCorpus(size = 50, seed = 0x5eed): Corpus {
  const g = new Gen(seed);
  return {
    Observation: Array.from({ length: size }, () => generateObservation(g)),
    Patient: Array.from({ length: size }, () => generatePatient(g)),
    Task: Array.from({ length: size }, () => generateTask(g)),
  };
}
