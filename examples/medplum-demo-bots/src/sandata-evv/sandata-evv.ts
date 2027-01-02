// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { getCodeBySystem, getIdentifier } from '@medplum/core';
import type {
  CodeableConcept,
  Encounter,
  Location,
  Organization,
  Patient,
  Practitioner,
  Provenance,
  Resource,
  Task,
} from '@medplum/fhirtypes';

/*
 * Mapping from the Medplum home care visit model to Sandata's alternate EVV ("Open EVV") interface.
 *
 * Field names, formats, and rules follow Sandata's generic alternate EVV specification (OpenEVV-altEVV v7.7) and the
 * Rhode Island (v4.1), Indiana (v4.2), and Wisconsin (v2.6) specifications built on it, plus Missouri's published
 * samples. Where states differ, the difference is a setting in SandataConfig (see sandata-config.ts). Your state's
 * specification is the source of truth.
 */

/** The visit's data can't be sent as it is: someone needs to fix it. Other errors are bugs or temporary failures. */
export class SandataValidationError extends Error {}

/** Configuration for one Sandata implementation (state + payer program). Values differ by state. */
export interface SandataConfig {
  /** ProviderQualifier (for example "MedicaidID", or "Other" in Rhode Island), and the Organization.identifier system. */
  readonly provider: { readonly qualifier: string; readonly identifierSystem: string };
  /**
   * ClientQualifier on the client record (for example "ClientMedicaidID"), ClientIDQualifier on the visit record
   * (Rhode Island uses "ClientOtherID" there), and the Patient.identifier system. idLength pads the ID with leading
   * zeros (Missouri's 8-digit DCN).
   */
  readonly client: {
    readonly qualifier: string;
    readonly visitQualifier: string;
    readonly identifierSystem: string;
    readonly idLength?: number;
  };
  /**
   * EmployeeQualifier (for example "EmployeeSSN" or "EmployeeCustomID") and the Practitioner.identifier system.
   * maskSsn sends only the last 5 digits of an SSN with 4 leading zeros (Rhode Island). idLength pads the ID with
   * leading zeros (Missouri's 8-digit FCSR number).
   */
  readonly employee: {
    readonly qualifier: string;
    readonly identifierSystem: string;
    readonly maskSsn?: boolean;
    readonly idLength?: number;
  };
  /** Sandata timezone name for clients and visits, for example "US/Eastern". */
  readonly timeZone: string;
  /** Billing codes for each visit type, keyed by the code of an Encounter.type coding in serviceCodeSystem. */
  readonly serviceCodeSystem: string;
  readonly services: Readonly<Record<string, SandataService>>;
  /** Send procedure codes and modifiers in upper case (Missouri rejects lower case). */
  readonly uppercaseCodes?: boolean;
  /** Client fields only some states use. birthDate is then required: Missouri matches clients on ID and birth date. */
  readonly clientExtras?: { readonly birthDate?: boolean; readonly phone?: boolean; readonly county?: boolean };
  /** Fixed client field values some states require, for example Missouri's MissingMedicaidID. */
  readonly fixedClientFields?: Readonly<Record<string, string | number | boolean | null>>;
  /** Sandata TaskID for each care task, keyed by the code of a Task.code coding in taskCodeSystem. */
  readonly taskCodeSystem: string;
  readonly taskIds: Readonly<Record<string, string>>;
  /** The CodeSystem of the state's visit change reason codes, used in Provenance.reason. */
  readonly reasonCodeSystem: string;
  /** The CodeSystem of the Location.type coding that marks a clock-in or clock-out. */
  readonly visitEventSystem: string;
}

export interface SandataService {
  readonly payerId: string;
  readonly payerProgram: string;
  readonly procedureCode: string;
  /** In the order the state lists them: Sandata treats a different order as a different service. */
  readonly modifiers?: readonly string[];
}

/** Everything about one visit that the records are built from. */
export interface VisitContext {
  readonly encounter: Encounter;
  readonly agency: Organization;
  readonly patient: Patient;
  readonly caregiver: Practitioner;
  /** The Locations referenced from Encounter.location, in the same order. */
  readonly locations: readonly Location[];
  readonly tasks: readonly Task[];
  /** Provenance resources recording corrections to the Encounter, oldest first. */
  readonly corrections: readonly Provenance[];
}

interface ProviderIdentification {
  ProviderQualifier: string;
  ProviderID: string;
}

export interface SandataEmployee {
  ProviderIdentification: ProviderIdentification;
  EmployeeQualifier: string;
  EmployeeIdentifier: string;
  EmployeeOtherID: string;
  EmployeeSSN?: string;
  SequenceID: number;
  EmployeeLastName: string;
  EmployeeFirstName: string;
  EmployeeEmail: string | null;
}

export interface SandataClient {
  ProviderIdentification: ProviderIdentification;
  ClientQualifier: string;
  ClientIdentifier: string;
  ClientMedicaidID: string;
  ClientOtherID: string;
  SequenceID: number;
  ClientFirstName: string;
  ClientMiddleInitial: string | null;
  ClientLastName: string;
  ClientTimeZone: string;
  ClientBirthDate?: string;
  ClientAddress: {
    ClientAddressType: 'Home';
    ClientAddressIsPrimary: boolean;
    ClientAddressLine1: string;
    ClientAddressLine2: string | null;
    ClientCity: string;
    ClientCounty?: string;
    ClientState: string;
    ClientZip: string;
  }[];
  ClientPhone?: { ClientPhoneType: string; ClientPhone: string }[];
  [field: string]: unknown;
}

export interface SandataVisit {
  ProviderIdentification: ProviderIdentification;
  VisitOtherID: string;
  SequenceID: number;
  EmployeeQualifier: string;
  EmployeeOtherID: string;
  EmployeeIdentifier: string;
  ClientIDQualifier: string;
  ClientID: string;
  ClientOtherID: string;
  VisitCancelledIndicator: boolean;
  PayerID: string;
  PayerProgram: string;
  ProcedureCode: string;
  Modifier1: string | null;
  Modifier2: string | null;
  Modifier3: string | null;
  Modifier4: string | null;
  VisitTimeZone: string;
  AdjInDateTime: string | null;
  AdjOutDateTime: string | null;
  BillVisit: boolean;
  Calls: {
    CallExternalID: string;
    CallDateTime: string;
    CallAssignment: 'Time In' | 'Time Out';
    CallType: 'Mobile' | 'Manual';
    ProcedureCode: string;
    MobileLogin: string | null;
    CallLatitude: number | null;
    CallLongitude: number | null;
  }[];
  VisitChanges?: {
    SequenceID: number;
    ChangeMadeBy: string;
    ChangeDateTime: string;
    ReasonCode: string;
    ChangeReasonMemo: string | null;
  }[];
  Tasks?: { TaskID: string; TaskRefused: boolean }[];
}

export interface SandataRecords {
  employees: SandataEmployee;
  clients: SandataClient;
  visits: SandataVisit;
}

export interface BuildOptions {
  /** The SequenceIDs for this transmission, by record type. */
  readonly sequenceIds: { readonly employees: number; readonly clients: number; readonly visits: number };
  /**
   * When the version of the visit Sandata last accepted was sent, if Sandata has accepted one. Any change since then
   * is an update, which must be explained by a Provenance recorded after this time.
   */
  readonly acceptedAt?: string;
}

/** Sandata's maximum length for name, address line, and city fields. */
const MAX_TEXT = 30;

/**
 * Builds a SequenceID from a time, as YYYYMMDDHHMMSS in UTC.
 *
 * Sandata keeps, for each client, employee, and visit, the record with the highest SequenceID it has received.
 * A record with a lower SequenceID is stored as history; one with an equal SequenceID is rejected as a duplicate.
 * @param date - The time of the transmission.
 * @param previous - The SequenceID last sent for this record, if any. The result is always greater.
 * @returns The SequenceID.
 */
export function toSequenceId(date: Date, previous?: number): number {
  const stamp = Number(date.toISOString().slice(0, 19).replace(/\D/g, ''));
  return previous !== undefined && stamp <= previous ? previous + 1 : stamp;
}

/**
 * Builds the employee, client, and visit records for one visit.
 * @param config - The Sandata configuration.
 * @param context - The visit.
 * @param options - SequenceIDs, and when Sandata last accepted the visit.
 * @returns The records, keyed by Sandata record type.
 * @throws SandataValidationError listing every problem with the data, so they can all be fixed at once.
 */
export function buildRecords(config: SandataConfig, context: VisitContext, options: BuildOptions): SandataRecords {
  const { encounter, agency, patient, caregiver } = context;
  const problems: string[] = [];
  const identifier = (resource: Resource, system: string, length?: number): string => {
    const value = getIdentifier(resource, system)?.trim();
    if (!value) {
      problems.push(`${resource.resourceType}/${resource.id} has no identifier with system ${system}`);
      return '';
    }
    return length ? value.padStart(length, '0') : value;
  };

  const provider: ProviderIdentification = {
    ProviderQualifier: config.provider.qualifier,
    ProviderID: identifier(agency, config.provider.identifierSystem),
  };
  const clientId = identifier(patient, config.client.identifierSystem, config.client.idLength);
  const caregiverId = identifier(caregiver, config.employee.identifierSystem, config.employee.idLength);
  const employeeId = config.employee.maskSsn ? `0000${caregiverId.replace(/\D/g, '').slice(-5)}` : caregiverId;

  const name = { patient: patient.name?.[0], caregiver: caregiver.name?.[0] };
  if (!name.patient?.family || !name.patient.given?.[0]) {
    problems.push(`Patient/${patient.id} needs a first and last name`);
  }
  if (!name.caregiver?.family || !name.caregiver.given?.[0]) {
    problems.push(`Practitioner/${caregiver.id} needs a first and last name`);
  }
  const address = patient.address?.find((a) => a.use === 'home') ?? patient.address?.[0];
  if (!address?.line?.[0] || !address.city || !address.state || !address.postalCode) {
    problems.push(`Patient/${patient.id} needs a complete address (line, city, state, and ZIP)`);
  }
  if (config.clientExtras?.birthDate && !patient.birthDate) {
    problems.push(`Patient/${patient.id} needs a birth date: this state matches clients on ID and birth date`);
  }

  const serviceCode = findCode(encounter.type, config.serviceCodeSystem);
  const configured = serviceCode ? config.services[serviceCode] : undefined;
  if (!configured) {
    problems.push(`Encounter/${encounter.id} has no Encounter.type mapped to a Sandata service`);
  }
  if (problems.length > 0 || !configured || !address) {
    throw new SandataValidationError(problems.join('\n'));
  }

  // Missouri rejects lower case codes; modifiers keep the order the configuration lists them in
  const code = (value: string): string => (config.uppercaseCodes ? value.toUpperCase() : value);
  const service: SandataService = {
    ...configured,
    procedureCode: code(configured.procedureCode),
    modifiers: configured.modifiers?.map(code),
  };

  const calls = buildCalls(config, context, service);

  // Calls keep the originally captured times. If Encounter.period was corrected afterwards, the corrected times are
  // sent as adjusted times, which supersede the calls.
  const adjIn = adjustedTime(encounter.period?.start, calls, 'Time In');
  const adjOut = adjustedTime(encounter.period?.end, calls, 'Time Out');
  const callOut = adjOut ?? calls.find((c) => c.CallAssignment === 'Time Out')?.CallDateTime;
  const callIn = adjIn ?? calls.find((c) => c.CallAssignment === 'Time In')?.CallDateTime;
  if (callIn && callOut && callOut <= callIn) {
    throw new SandataValidationError(`Encounter/${encounter.id} ends at or before it starts`);
  }

  // A visit voided in Medplum is sent as not billable. One with no calls and no adjusted times is cancelled instead.
  const voided = encounter.status === 'cancelled' || encounter.status === 'entered-in-error';
  const cancelled = voided && calls.length === 0 && !adjIn && !adjOut;

  // Manual calls, adjusted times, and every update to an accepted visit must say who changed it and why
  const isUpdate = options.acceptedAt !== undefined;
  const needsChanges = isUpdate || !!adjIn || !!adjOut || calls.some((c) => c.CallType === 'Manual');

  const tasks = context.tasks
    .flatMap((t) => {
      const taskCode = t.status === 'completed' ? findCode([t.code], config.taskCodeSystem) : undefined;
      const taskId = taskCode && config.taskIds[taskCode];
      return taskId ? [{ TaskID: taskId, TaskRefused: false }] : [];
    })
    .sort((a, b) => a.TaskID.localeCompare(b.TaskID));

  const phones = (patient.telecom ?? [])
    .filter((t) => t.system === 'phone' && t.value)
    .map((t) => ({
      ClientPhoneType: PHONE_TYPES[t.use ?? ''] ?? 'Home',
      // 10 digits, without a country code
      ClientPhone: (t.value as string).replace(/\D/g, '').slice(-10),
    }));

  const client: SandataClient = {
    ProviderIdentification: provider,
    ClientQualifier: config.client.qualifier,
    ClientIdentifier: clientId,
    ClientMedicaidID: clientId,
    // The vendor's own key. Medplum ids are longer than Sandata allows, so the state ID is used.
    ClientOtherID: clientId,
    SequenceID: options.sequenceIds.clients,
    ClientFirstName: text(name.patient?.given?.[0]),
    ClientMiddleInitial: name.patient?.given?.[1]?.charAt(0) ?? null,
    ClientLastName: text(name.patient?.family),
    ClientTimeZone: config.timeZone,
    ClientAddress: [
      {
        ClientAddressType: 'Home',
        ClientAddressIsPrimary: true,
        ClientAddressLine1: text(address.line?.[0]),
        ClientAddressLine2: address.line?.[1] ? text(address.line[1]) : null,
        ClientCity: text(address.city),
        ...(config.clientExtras?.county && address.district ? { ClientCounty: text(address.district) } : {}),
        ClientState: address.state as string,
        // A 9-digit ZIP, padded with zeros when the +4 is unknown
        ClientZip: (address.postalCode as string).replace(/\D/g, '').padEnd(9, '0').slice(0, 9),
      },
    ],
    ...(config.clientExtras?.birthDate ? { ClientBirthDate: patient.birthDate } : {}),
    ...(config.clientExtras?.phone && phones.length > 0 ? { ClientPhone: phones } : {}),
    ...config.fixedClientFields,
  };

  return {
    employees: {
      ProviderIdentification: provider,
      EmployeeQualifier: config.employee.qualifier,
      EmployeeIdentifier: employeeId,
      // The vendor's own key for the caregiver
      EmployeeOtherID: toSandataId(caregiver.id as string, 64),
      ...(config.employee.qualifier === 'EmployeeSSN' ? { EmployeeSSN: employeeId } : {}),
      SequenceID: options.sequenceIds.employees,
      EmployeeLastName: text(name.caregiver?.family),
      EmployeeFirstName: text(name.caregiver?.given?.[0]),
      EmployeeEmail: caregiver.telecom?.find((t) => t.system === 'email')?.value ?? null,
    },
    clients: client,
    visits: {
      ProviderIdentification: provider,
      VisitOtherID: toSandataId(encounter.id as string, 50),
      SequenceID: options.sequenceIds.visits,
      EmployeeQualifier: config.employee.qualifier,
      EmployeeOtherID: toSandataId(caregiver.id as string, 64),
      EmployeeIdentifier: employeeId,
      ClientIDQualifier: config.client.visitQualifier,
      ClientID: clientId,
      ClientOtherID: clientId,
      VisitCancelledIndicator: cancelled,
      PayerID: service.payerId,
      PayerProgram: service.payerProgram,
      ProcedureCode: service.procedureCode,
      Modifier1: service.modifiers?.[0] ?? null,
      Modifier2: service.modifiers?.[1] ?? null,
      Modifier3: service.modifiers?.[2] ?? null,
      Modifier4: service.modifiers?.[3] ?? null,
      VisitTimeZone: config.timeZone,
      AdjInDateTime: adjIn,
      AdjOutDateTime: adjOut,
      BillVisit: !voided,
      Calls: calls,
      VisitChanges: needsChanges ? buildVisitChanges(config, context, options) : undefined,
      Tasks: tasks.length > 0 ? tasks : undefined,
    },
  };
}

const PHONE_TYPES: Record<string, string> = { mobile: 'Mobile', work: 'Business', home: 'Home' };

/**
 * Builds a call for each clock-in and clock-out entry in Encounter.location. A call with GPS coordinates is "Mobile";
 * one without (GPS unavailable, or entered by hand) is "Manual".
 * @param config - The Sandata configuration.
 * @param context - The visit.
 * @param service - The visit's billing codes.
 * @returns The calls.
 */
function buildCalls(config: SandataConfig, context: VisitContext, service: SandataService): SandataVisit['Calls'] {
  return (context.encounter.location ?? []).flatMap((entry, i) => {
    const location = context.locations[i];
    const event = findCode(location?.type, config.visitEventSystem);
    const time = entry.period?.start;
    if (!location?.id || (event !== 'clock-in' && event !== 'clock-out') || !time) {
      return [];
    }
    const position = location.position;
    return [
      {
        CallExternalID: toSandataId(location.id, 16),
        CallDateTime: toSandataDateTime(time),
        CallAssignment: event === 'clock-in' ? 'Time In' : 'Time Out',
        CallType: position ? 'Mobile' : 'Manual',
        ProcedureCode: service.procedureCode,
        MobileLogin: position ? toSandataId(context.caregiver.id as string, 64) : null,
        CallLatitude: position?.latitude ?? null,
        CallLongitude: position?.longitude ?? null,
      },
    ];
  });
}

/**
 * Builds VisitChanges from the Provenance resources that explain the visit's manual calls or corrections. For an
 * update to a visit Sandata already accepted, only corrections recorded since then count.
 * @param config - The Sandata configuration.
 * @param context - The visit.
 * @param options - SequenceIDs, and when Sandata last accepted the visit.
 * @returns One change per Provenance with a reason code.
 */
function buildVisitChanges(
  config: SandataConfig,
  context: VisitContext,
  options: BuildOptions
): NonNullable<SandataVisit['VisitChanges']> {
  const since = options.acceptedAt;
  const changes = context.corrections
    .filter((provenance) => !since || Date.parse(provenance.recorded) > Date.parse(since))
    .flatMap((provenance) => {
      const reason = provenance.reason?.find((r) => getCodeBySystem(r, config.reasonCodeSystem));
      // Who made the change: the person's name, or failing that their reference
      const who = provenance.agent[0]?.who;
      const changeMadeBy = (who?.display ?? who?.reference ?? '').trim().slice(0, 64);
      if (!reason || !changeMadeBy) {
        return [];
      }
      return [
        {
          SequenceID: options.sequenceIds.visits,
          ChangeMadeBy: changeMadeBy,
          ChangeDateTime: toSandataDateTime(provenance.recorded),
          ReasonCode: getCodeBySystem(reason, config.reasonCodeSystem) as string,
          ChangeReasonMemo: reason.text?.slice(0, 256) ?? null,
        },
      ];
    });
  if (changes.length === 0) {
    throw new SandataValidationError(
      since
        ? `Encounter/${context.encounter.id} changed after Sandata accepted it, but no Provenance recorded since then ` +
            'explains the change (with a reason code and the person who made it)'
        : `Encounter/${context.encounter.id} has manual or corrected times, but no Provenance with a reason code and ` +
            'the person who made the change explains them'
    );
  }
  return changes;
}

/**
 * Returns the corrected time if it differs from the captured call time, or null if it doesn't.
 * @param actual - The time from Encounter.period.
 * @param calls - The captured calls.
 * @param assignment - Which call to compare with.
 * @returns The adjusted time, or null.
 */
function adjustedTime(
  actual: string | undefined,
  calls: SandataVisit['Calls'],
  assignment: 'Time In' | 'Time Out'
): string | null {
  const adjusted = actual ? toSandataDateTime(actual) : null;
  return adjusted !== calls.find((c) => c.CallAssignment === assignment)?.CallDateTime ? adjusted : null;
}

function findCode(concepts: (CodeableConcept | undefined)[] | undefined, system: string): string | undefined {
  return concepts?.map((c) => c && getCodeBySystem(c, system)).find(Boolean);
}

/**
 * Trims text to Sandata's 30-character limit for names, address lines, and cities.
 * @param value - The text.
 * @returns The trimmed text.
 */
function text(value: string | undefined): string {
  return (value ?? '').trim().slice(0, MAX_TEXT);
}

/**
 * Formats a FHIR instant as Sandata's UTC date-time, YYYY-MM-DDTHH:MM:SSZ, without milliseconds.
 * @param instant - The FHIR dateTime or instant.
 * @returns The Sandata date-time.
 */
function toSandataDateTime(instant: string): string {
  return new Date(instant).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Turns a Medplum id into an ID Sandata accepts: letters and digits only, truncated to the field's maximum length.
 * Medplum ids are UUIDs, which contain dashes and are too long for fields like CallExternalID (16 characters).
 * @param id - The resource id.
 * @param maxLength - The field's maximum length.
 * @returns The ID.
 */
function toSandataId(id: string, maxLength: number): string {
  return id.replace(/[^A-Za-z0-9]/g, '').slice(0, maxLength);
}
