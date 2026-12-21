// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { createReference, getDisplayString, getReferenceString } from '@medplum/core';
import type { MedplumClient, WithId } from '@medplum/core';
import type {
  Bundle,
  Encounter,
  Location,
  Organization,
  Patient,
  Practitioner,
  Provenance,
  Reference,
  Task,
} from '@medplum/fhirtypes';

/*
 * The FHIR conventions the Sandata example Bots read, and helpers to record visits and run the Bots.
 * The identifier systems match the Bots' "missouri" configuration (examples/medplum-demo-bots/src/sandata-evv).
 */

export const SYSTEMS = {
  providerId: 'https://example.com/fhir/mo-medicaid-provider-id',
  dcn: 'https://example.com/fhir/mo-dcn',
  fcsr: 'https://example.com/fhir/mo-fcsr',
  services: 'https://example.com/fhir/CodeSystem/home-care-services',
  visitEvents: 'https://example.com/fhir/CodeSystem/visit-verification-event',
  reasons: 'https://example.com/fhir/CodeSystem/evv-reason-codes',
  demo: 'https://example.com/fhir/sandata-evv-demo',
};

export const SUBMISSION_TASK_CODE = 'https://example.com/fhir/CodeSystem/integration-task|sandata-evv-submission';

/** Placeholder reason code for supervisor corrections. Use your state's reason codes. */
export const CORRECTION_REASON = {
  system: SYSTEMS.reasons,
  code: '99',
  display: 'Documentation on file supports change',
};

/**
 * Demo people. Some are set up to show Sandata's common rejections in the playground.
 */
const DEMO_PATIENTS = [
  { key: 'pat-ruth', given: 'Ruth', family: 'Alvarez', dcn: '1234567', birthDate: '1948-03-14', note: 'Accepted' },
  {
    key: 'pat-walter',
    given: 'Walter',
    family: 'Okafor',
    dcn: '99912345',
    birthDate: '1952-11-02',
    note: 'Not in the state member file yet: -1021, retried later',
  },
  { key: 'pat-june', given: 'June', family: 'Park', dcn: '23456789', note: 'No date of birth: stopped before sending' },
];

const DEMO_CAREGIVERS = [
  { key: 'cg-alice', given: 'Alice', family: 'Moreno', fcsr: '4567', note: 'Accepted' },
  { key: 'cg-ben', given: 'Ben', family: 'Lee', fcsr: '99900001', note: 'Unknown to Sandata: -1031 on the visit' },
];

export interface DemoPerson {
  readonly reference: Reference;
  readonly name: string;
  readonly note: string;
}

/**
 * Creates the demo agency, patients, and caregivers if they don't exist yet. Safe to run more than once: each is
 * created with a conditional create keyed on its demo identifier.
 * @param medplum - The Medplum client.
 */
export async function loadDemoData(medplum: MedplumClient): Promise<void> {
  const entry = (
    resource: Organization | Patient | Practitioner,
    key: string
  ): NonNullable<Bundle['entry']>[number] => ({
    resource,
    request: { method: 'POST', url: resource.resourceType, ifNoneExist: `identifier=${SYSTEMS.demo}|${key}` },
  });
  const bundle: Bundle = {
    resourceType: 'Bundle',
    type: 'batch',
    entry: [
      entry(
        {
          resourceType: 'Organization',
          name: 'Show-Me Home Care (demo)',
          identifier: [
            { system: SYSTEMS.demo, value: 'agency' },
            { system: SYSTEMS.providerId, value: '123123123' },
          ],
        },
        'agency'
      ),
      ...DEMO_PATIENTS.map((p) =>
        entry(
          {
            resourceType: 'Patient',
            name: [{ given: [p.given], family: p.family }],
            birthDate: p.birthDate,
            identifier: [
              { system: SYSTEMS.demo, value: p.key },
              { system: SYSTEMS.dcn, value: p.dcn },
            ],
            telecom: [{ system: 'phone', use: 'home', value: '573-555-0100' }],
            address: [
              {
                use: 'home',
                line: ['100 Capitol Ave'],
                city: 'Jefferson City',
                district: 'Cole',
                state: 'MO',
                postalCode: '65101',
              },
            ],
          },
          p.key
        )
      ),
      ...DEMO_CAREGIVERS.map((c) =>
        entry(
          {
            resourceType: 'Practitioner',
            name: [{ given: [c.given], family: c.family }],
            identifier: [
              { system: SYSTEMS.demo, value: c.key },
              { system: SYSTEMS.fcsr, value: c.fcsr },
            ],
            telecom: [{ system: 'email', value: `${c.given.toLowerCase()}@example.com` }],
          },
          c.key
        )
      ),
    ],
  };
  const result = await medplum.executeBatch(bundle);
  // The batch goes to the FHIR base URL, so cached searches for these resources aren't cleared on their own
  medplum.invalidateAll();
  const failed = result.entry?.filter((e) => !e.response?.status?.startsWith('2'));
  if (failed?.length) {
    throw new Error(`Couldn't load demo data: ${failed.map((e) => e.response?.status).join(', ')}`);
  }
}

/**
 * Lists the demo agency, patients, and caregivers.
 * @param medplum - The Medplum client.
 * @returns The agency (if loaded), patients, and caregivers.
 */
export async function getDemoPeople(medplum: MedplumClient): Promise<{
  agency?: WithId<Organization>;
  patients: DemoPerson[];
  caregivers: DemoPerson[];
}> {
  const [agency, patients, caregivers] = await Promise.all([
    medplum.searchOne('Organization', { identifier: `${SYSTEMS.demo}|agency` }, { cache: 'no-cache' }),
    medplum.searchResources('Patient', { identifier: `${SYSTEMS.dcn}|`, _count: 100 }, { cache: 'no-cache' }),
    medplum.searchResources('Practitioner', { identifier: `${SYSTEMS.fcsr}|`, _count: 100 }, { cache: 'no-cache' }),
  ]);
  const note = (resource: Patient | Practitioner, list: { key: string; note: string }[]): string => {
    const key = resource.identifier?.find((i) => i.system === SYSTEMS.demo)?.value;
    return list.find((p) => p.key === key)?.note ?? '';
  };
  return {
    agency,
    patients: patients.map((p) => ({
      reference: createReference(p),
      name: displayName(p),
      note: note(p, DEMO_PATIENTS),
    })),
    caregivers: caregivers.map((c) => ({
      reference: createReference(c),
      name: displayName(c),
      note: note(c, DEMO_CAREGIVERS),
    })),
  };
}

function displayName(resource: Patient | Practitioner): string {
  const name = resource.name?.[0];
  return [name?.given?.join(' '), name?.family].filter(Boolean).join(' ');
}

/**
 * Gets the device's position, if the browser allows it.
 * @returns The position, or undefined if location is unavailable or denied.
 */
export function getPosition(): Promise<Location['position'] | undefined> {
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      lastLocationError = 'this browser has no location support';
      resolve(undefined);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (p) => {
        lastLocationError = undefined;
        resolve({ latitude: p.coords.latitude, longitude: p.coords.longitude });
      },
      (err) => {
        lastLocationError = LOCATION_ERRORS[err.code] ?? err.message;
        console.warn('Location unavailable', err);
        resolve(undefined);
      },
      // Laptops are slow to get a fix: wait longer, and accept a position from the last few minutes
      { timeout: 20000, maximumAge: 5 * 60_000 }
    );
  });
}

const LOCATION_ERRORS: Record<number, string> = {
  1: 'location permission was denied',
  2: "the device couldn't determine its location (on a Mac, check System Settings → Privacy & Security → Location Services for your browser)",
  3: 'getting the location timed out',
};

let lastLocationError: string | undefined;

/**
 * Says why the last attempt to get the device's position failed.
 * @returns The reason, or undefined if it succeeded.
 */
export function getLocationError(): string | undefined {
  return lastLocationError;
}

async function createClockEvent(
  medplum: MedplumClient,
  code: 'clock-in' | 'clock-out',
  position: Location['position'] | undefined
): Promise<WithId<Location>> {
  return medplum.createResource<Location>({
    resourceType: 'Location',
    mode: 'instance',
    name: code === 'clock-in' ? 'Clock in' : 'Clock out',
    type: [{ coding: [{ system: SYSTEMS.visitEvents, code }] }],
    position,
  });
}

/**
 * Clocks a caregiver in: an in-progress home health Encounter with a clock-in Location.
 * @param medplum - The Medplum client.
 * @param args - The visit.
 * @param args.agency - The agency.
 * @param args.patient - The patient.
 * @param args.caregiver - The caregiver.
 * @param args.position - The device's position, or undefined for a manual clock-in.
 * @returns The Encounter.
 */
export async function clockIn(
  medplum: MedplumClient,
  args: {
    agency: Reference<Organization>;
    patient: Reference<Patient>;
    caregiver: Reference<Practitioner>;
    position: Location['position'] | undefined;
  }
): Promise<WithId<Encounter>> {
  const now = new Date().toISOString();
  const location = await createClockEvent(medplum, 'clock-in', args.position);
  return medplum.createResource<Encounter>({
    resourceType: 'Encounter',
    status: 'in-progress',
    class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'HH', display: 'home health' },
    type: [{ coding: [{ system: SYSTEMS.services, code: 'personal-care', display: 'Personal care' }] }],
    subject: args.patient,
    participant: [{ individual: args.caregiver }],
    serviceProvider: args.agency,
    period: { start: now },
    location: [{ location: createReference(location), period: { start: now, end: now } }],
  });
}

/**
 * Clocks a caregiver out: adds a clock-out Location and finishes the Encounter.
 * @param medplum - The Medplum client.
 * @param encounter - The in-progress Encounter.
 * @param position - The device's position, or undefined for a manual clock-out.
 * @returns The finished Encounter.
 */
export async function clockOut(
  medplum: MedplumClient,
  encounter: WithId<Encounter>,
  position: Location['position'] | undefined
): Promise<WithId<Encounter>> {
  const now = new Date().toISOString();
  const location = await createClockEvent(medplum, 'clock-out', position);
  return medplum.updateResource<Encounter>({
    ...encounter,
    status: 'finished',
    period: { ...encounter.period, end: now },
    location: [
      ...(encounter.location ?? []),
      { location: createReference(location), period: { start: now, end: now } },
    ],
  });
}

/**
 * Records a supervisor correction: new visit times, and a Provenance saying who changed them and why. Sandata needs
 * both for an adjusted visit.
 * @param medplum - The Medplum client.
 * @param encounter - The visit.
 * @param period - The corrected start and end.
 * @param period.start - The corrected start time.
 * @param period.end - The corrected end time.
 * @param reason - Why the times changed.
 * @returns The updated Encounter.
 */
export async function correctVisit(
  medplum: MedplumClient,
  encounter: WithId<Encounter>,
  period: { start: string; end: string },
  reason: string
): Promise<WithId<Encounter>> {
  // Record why first: in production a Subscription runs the Send Bot as soon as the Encounter changes, and it needs
  // the Provenance to explain the change
  const profile = medplum.getProfile();
  const provenance = await medplum.createResource<Provenance>({
    resourceType: 'Provenance',
    target: [{ reference: getReferenceString(encounter) }],
    recorded: new Date().toISOString(),
    // The Bot sends the agent's display name as ChangeMadeBy
    agent: [
      {
        who: profile ? { ...createReference(profile), display: getDisplayString(profile) } : { display: 'Supervisor' },
      },
    ],
    reason: [{ coding: [CORRECTION_REASON], text: reason }],
  });
  try {
    // If-Match: don't overwrite a change someone else saved since this page loaded the visit
    return await medplum.updateResource<Encounter>(
      { ...encounter, period },
      { headers: { 'If-Match': `W/"${encounter.meta?.versionId}"` } }
    );
  } catch (err) {
    // Don't leave a reason behind for a change that didn't happen: it would be sent with every later update
    await medplum.deleteResource('Provenance', provenance.id).catch(() => undefined);
    throw err;
  }
}

const botIds = new Map<string, string>();

/**
 * Runs one of the Sandata Bots on a visit.
 * @param medplum - The Medplum client.
 * @param which - "send" or "check".
 * @param encounter - The visit.
 * @returns What the Bot returned.
 */
export async function runBot(medplum: MedplumClient, which: 'send' | 'check', encounter: Encounter): Promise<unknown> {
  const name =
    which === 'send'
      ? import.meta.env.MEDPLUM_SANDATA_SEND_BOT_NAME || 'submit-visit-to-sandata'
      : import.meta.env.MEDPLUM_SANDATA_CHECK_BOT_NAME || 'check-sandata-submissions';
  let id = botIds.get(name);
  if (!id) {
    const bot = await medplum.searchOne('Bot', { 'name:exact': name });
    if (!bot) {
      throw new Error(`No Bot named "${name}" in this project. See the README to deploy it.`);
    }
    id = bot.id;
    botIds.set(name, id);
  }
  return medplum.executeBot(id, encounter, 'application/fhir+json');
}

/**
 * Finds a visit's Sandata tracking Task.
 * @param medplum - The Medplum client.
 * @param encounter - The visit.
 * @returns The Task, if the visit was submitted.
 */
export async function getSubmission(medplum: MedplumClient, encounter: Encounter): Promise<WithId<Task> | undefined> {
  return medplum.searchOne(
    'Task',
    { code: SUBMISSION_TASK_CODE, focus: getReferenceString(encounter as WithId<Encounter>) },
    { cache: 'no-cache' }
  );
}

/**
 * Reads a value from the tracking Task's outputs.
 * @param task - The tracking Task.
 * @param name - The output name, for example "visits-status".
 * @returns The value.
 */
export function getOutput(task: Task | undefined, name: string): string | undefined {
  return task?.output?.find((o) => o.type.text === name)?.valueString;
}

/**
 * Downloads a JSON attachment from the tracking Task, for example the last request sent.
 * @param medplum - The Medplum client.
 * @param task - The tracking Task.
 * @param name - The output name, for example "visits-request".
 * @returns The JSON, pretty-printed, or undefined if there's none.
 */
export async function getAttachmentText(
  medplum: MedplumClient,
  task: Task | undefined,
  name: string
): Promise<string | undefined> {
  const url = task?.output?.find((o) => o.type.text === name)?.valueAttachment?.url;
  if (!url) {
    return undefined;
  }
  // The attachment URL is a presigned storage link, which only the Medplum app's origin may fetch from a browser.
  // Read the content through the FHIR API instead, which allows other origins such as localhost.
  const id = /binary\/([0-9a-f-]{36})/i.exec(url)?.[1];
  const blob = await medplum.download(id ? medplum.fhirUrl('Binary', id).toString() : url, {
    headers: { Accept: '*/*' },
  });
  return blob.text();
}
