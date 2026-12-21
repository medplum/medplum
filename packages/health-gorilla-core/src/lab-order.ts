// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  createReference,
  deepClone,
  formatCoding,
  generateId,
  getExtensionValue,
  isReference,
  isResource,
  SNOMED,
  TimezoneExtensionURI,
} from '@medplum/core';
import type {
  Bundle,
  Coverage,
  Extension,
  Location,
  Organization,
  Patient,
  Practitioner,
  QuestionnaireResponse,
  Reference,
  Resource,
  ResourceType,
  ServiceRequest,
  Specimen,
} from '@medplum/fhirtypes';
import { getMissingRequiredQuestionnaireItems } from './aoe';
import {
  HEALTH_GORILLA_AUTHORIZED_BY_EXT,
  MEDPLUM_HEALTH_GORILLA_LAB_ORDER_EXTENSION_URL_BILL_TO,
  MEDPLUM_HEALTH_GORILLA_LAB_ORDER_EXTENSION_URL_PERFORMING_LAB_AN,
  MEDPLUM_HEALTH_GORILLA_LAB_ORDER_EXTENSION_URL_PERFORMING_LAB_PHYSICIAN_AN,
  MEDPLUM_HEALTH_GORILLA_LAB_ORDER_PROFILE,
} from './constants';
import type {
  BillingInformation,
  DiagnosisCodeableConcept,
  LabOrderServiceRequest,
  LabOrderTestMetadata,
  LabOrganization,
  TestCoding,
} from './types';
import { BillToOptions, isBillTo, isPriority, PRIORITY_VALUES } from './types';

export type LabOrderInputs = {
  /** `Patient` the tests are ordered for. This must be a reference to an existing `Patient` resource. */
  patient: Patient | (Reference<Patient> & { reference: string });
  /** The physician who requests diagnostic procedures for the patient and responsible for the order.  */
  requester: Practitioner | (Reference<Practitioner> & { reference: string });
  /** For multi-location practices, optionally specify the location from which the order is being placed */
  requestingLocation?: Location | Organization | (Reference<Location | Organization> & { reference: string });
  /** The desired performer for doing the diagnostic testing - laboratory, radiology imaging center, etc. */
  performingLab: LabOrganization;
  /**
   * (optional) Account Number for the performing lab. If not provided, the `HEALTH_GORILLA_SUBTENANT_ACCOUNT_NUMBER`
   * `Project.secret` is used.
   */
  performingLabAccountNumber?: string;
  /**
   * (optional) Physician-level account number for the performing lab, overriding whichever account
   * number is otherwise resolved from the requesting `Practitioner`'s stored identifiers.
   */
  performingLabPhysicianAccountNumber?: string;
  /** The list of tests ordered within the given order. */
  selectedTests: TestCoding[];
  /** An object mapping the `Coding.code` of each selected test to an `LabOrderTestMetadata` object.  */
  testMetadata: Record<string, LabOrderTestMetadata | undefined>;
  /** An explanation or justification for why this diagnostic investigation is being requested in coded or textual form. */
  diagnoses: DiagnosisCodeableConcept[];
  /** (optional) The collection date of the lab order. */
  specimenCollectedDateTime?: Date;
  /**
   * (optional) IANA time zone (e.g. `America/New_York`) used to write `specimenCollectedDateTime` as local time
   * with a UTC offset. Defaults to the `requester`'s timezone extension when `requester` is a `Practitioner`
   * resource. Without a valid time zone, the collection time is written in UTC.
   */
  specimenCollectedTimeZone?: string;
  /** The billing preferences for the order. */
  billingInformation: BillingInformation;
  /** (optional) An order note - any comments that should be included in the requisition. */
  orderNotes?: string;
};

function tempId(): string {
  return 'urn:uuid:' + generateId();
}

/**
 * A modified type of `LabOrderInputs` that makes every field and sub-field optional and loosens
 * cardinality checks to facilitate typical type signatures of hooks and other state used in
 * React components that call `createLabOrderBundle`. This type is used in conjunction
 * with `validateLabOrderInputs`
 */
export type PartialLabOrderInputs = Partial<
  Omit<LabOrderInputs, 'billingInformation' | 'testMetadata'> & {
    testMetadata: Record<string, LabOrderTestMetadata | undefined>;
    billingInformation: Partial<
      Omit<BillingInformation, 'patientCoverage'> & {
        patientCoverage?: Coverage[];
      }
    >;
  }
>;

export type InputError = { message: string };

export type LabOrderInputErrors = {
  patient?: InputError;
  requester?: InputError;
  performingLab?: InputError;
  selectedTests?: InputError;
  testMetadata?: {
    [testCode: string]: {
      priority?: InputError;
      notes?: InputError;
      aoeResponses?: InputError;
    };
  };
  billingInformation?: {
    billTo?: InputError;
    patientCoverage?: InputError;
  };
};

export function assertLabOrderInputs(args: PartialLabOrderInputs): asserts args is LabOrderInputs {
  const errors = validateLabOrderInputs(args);
  if (errors) {
    throw new LabOrderValidationError(errors);
  }
}

export function isValidLabOrderInputs(args: PartialLabOrderInputs): args is LabOrderInputs {
  return !validateLabOrderInputs(args);
}

export function validateLabOrderInputs(args: PartialLabOrderInputs): LabOrderInputErrors | undefined {
  const errors: LabOrderInputErrors = {};

  if (!args.patient) {
    errors.patient = { message: 'Patient is required' };
  }

  if (!args.requester) {
    errors.requester = { message: 'Requesting Practitioner is required' };
  }

  if (!args.performingLab) {
    errors.performingLab = { message: 'Performing Lab is required' };
  }

  if (!args.selectedTests || args.selectedTests.length === 0) {
    errors.selectedTests = { message: 'At least one test must be selected' };
  } else {
    for (const test of args.selectedTests) {
      const meta = args.testMetadata?.[test.code];

      // priority
      if (meta?.priority && !isPriority(meta.priority)) {
        errors.testMetadata ??= {};
        errors.testMetadata[test.code] ??= {};
        errors.testMetadata[test.code].priority = {
          message: `Priority for ${formatCoding(test, true)} must be one of ${PRIORITY_VALUES.join(', ')}`,
        };
      }

      // AOE responses
      const q = meta?.aoeQuestionnaire;
      if (q) {
        const missing = getMissingRequiredQuestionnaireItems(
          q,
          meta.aoeResponses,
          Boolean(args.specimenCollectedDateTime)
        );
        if (missing.length > 0) {
          errors.testMetadata ??= {};
          errors.testMetadata[test.code] ??= {};
          errors.testMetadata[test.code].aoeResponses = {
            message: `Missing required AOE responses for ${formatCoding(test, true)}: ${missing.join(', ')}`,
          };
        }
      }
    }
  }

  if (!isBillTo(args.billingInformation?.billTo)) {
    errors.billingInformation ??= {};
    if (!args.billingInformation?.billTo) {
      errors.billingInformation.billTo = { message: 'Bill to is required' };
    } else {
      errors.billingInformation.billTo = { message: `Bill to must be one of: ${BillToOptions.join(', ')}` };
    }
  } else if (args.billingInformation.billTo === 'insurance') {
    const coverageCount = args.billingInformation.patientCoverage?.length ?? 0;
    if (coverageCount < 1 || coverageCount > 3) {
      errors.billingInformation ??= {};
      errors.billingInformation.patientCoverage = {
        message: 'BillingInformation.patientCoverage must contain 1-3 Coverage resources when billing to insurance',
      };
    }
  }

  if (Object.keys(errors).length > 0) {
    return errors;
  }
  return undefined;
}

export class LabOrderValidationError extends Error {
  readonly errors: LabOrderInputErrors;

  constructor(errors: LabOrderInputErrors) {
    super(`Invalid lab order inputs: ${JSON.stringify(errors)}`);
    this.errors = errors;
  }
}

type PopulatedBundleEntry = NonNullable<Bundle['entry']> &
  {
    fullUrl: string;
    resource: Resource;
    request: { method: 'POST'; url: ResourceType };
  }[];

/**
 * Prepares a Bundle containing the resources necessary to create a `ServiceRequest` representing
 * a Health Gorilla lab order.
 * @param inputs - An object containing the required fields for creating a lab order bundle
 * @returns A transaction `Bundle` containing the resources necessary to create
 * a `ServiceRequest` representing the Health Gorilla lab order.
 */
export function createLabOrderBundle(inputs: PartialLabOrderInputs): Bundle {
  assertLabOrderInputs(inputs);

  inputs satisfies LabOrderInputs;

  const {
    patient,
    requester,
    requestingLocation,
    performingLab,
    performingLabAccountNumber,
    performingLabPhysicianAccountNumber,
    selectedTests,
    testMetadata,
    diagnoses,
    specimenCollectedDateTime,
    specimenCollectedTimeZone,
    billingInformation,
    orderNotes,
  } = inputs;

  const bundle: Bundle = {
    resourceType: 'Bundle',
    type: 'transaction',
  };

  const labOrderTempId = tempId();
  const labOrderExtension: Extension[] = [];
  const bundleEntry: PopulatedBundleEntry = [];

  const subjectReference = isReference(patient) ? patient : createReference(patient);
  const requesterReference = isReference(requester) ? requester : createReference(requester);
  const performerReference = createReference(performingLab);

  const testEntries: PopulatedBundleEntry = [];
  for (const test of selectedTests) {
    const metadata = testMetadata[test.code];

    let qr: QuestionnaireResponse | undefined;
    if (metadata?.aoeResponses) {
      qr = deepClone(metadata.aoeResponses);
      qr.id = tempId();
      bundleEntry.push({
        fullUrl: qr.id,
        resource: qr,
        request: { method: 'POST', url: 'QuestionnaireResponse' },
      });
    }

    const testSR: ServiceRequest = {
      resourceType: 'ServiceRequest',
      id: tempId(),
      status: 'draft',
      intent: 'order',
      basedOn: [{ reference: labOrderTempId }],
      subject: subjectReference,
      requester: requesterReference,
      performer: [performerReference],
      category: [{ coding: [{ system: SNOMED, code: '103693007', display: 'Diagnostic procedure' }] }],
      code: { coding: [test] },
      priority: metadata?.priority ?? 'routine',
      note: metadata?.notes
        ? [{ authorReference: requesterReference, time: new Date().toISOString(), text: metadata.notes }]
        : undefined,
      supportingInfo: qr ? [{ reference: qr.id }] : undefined,
    };

    testEntries.push({
      fullUrl: testSR.id,
      resource: testSR,
      request: { method: 'POST', url: 'ServiceRequest' },
    });
  }

  let specimen: Specimen | undefined;
  if (specimenCollectedDateTime) {
    specimen = {
      resourceType: 'Specimen',
      id: tempId(),
      subject: subjectReference,
      collection: {
        collectedDateTime: formatDateTimeInTimeZone(
          specimenCollectedDateTime,
          specimenCollectedTimeZone ?? getPractitionerTimeZone(requester)
        ),
      },
    };
    bundleEntry.push({
      fullUrl: specimen.id,
      resource: specimen,
      request: { method: 'POST', url: 'Specimen' },
    });
  }

  labOrderExtension.push({
    url: MEDPLUM_HEALTH_GORILLA_LAB_ORDER_EXTENSION_URL_BILL_TO,
    valueString: billingInformation.billTo,
  });

  if (performingLabAccountNumber) {
    labOrderExtension.push({
      url: MEDPLUM_HEALTH_GORILLA_LAB_ORDER_EXTENSION_URL_PERFORMING_LAB_AN,
      valueString: performingLabAccountNumber,
    });
  }

  if (performingLabPhysicianAccountNumber) {
    labOrderExtension.push({
      url: MEDPLUM_HEALTH_GORILLA_LAB_ORDER_EXTENSION_URL_PERFORMING_LAB_PHYSICIAN_AN,
      valueString: performingLabPhysicianAccountNumber,
    });
  }

  if (requestingLocation) {
    const requestingLocationRef = isReference(requestingLocation)
      ? requestingLocation
      : createReference(requestingLocation);

    labOrderExtension.push({
      url: HEALTH_GORILLA_AUTHORIZED_BY_EXT,
      valueReference: requestingLocationRef,
    });
  }

  let insurance: Reference<Coverage>[] | undefined;
  if (billingInformation.billTo === 'insurance') {
    insurance = (billingInformation.patientCoverage ?? []).map((coverage) => {
      return createReference(coverage);
    });
  }

  const labOrder: LabOrderServiceRequest = {
    resourceType: 'ServiceRequest',
    id: labOrderTempId,
    meta: { profile: [MEDPLUM_HEALTH_GORILLA_LAB_ORDER_PROFILE] },
    extension: labOrderExtension,
    status: 'draft',
    intent: 'order',
    subject: subjectReference,
    requester: requesterReference,
    performer: [performerReference],
    reasonCode: diagnoses,
    category: [{ coding: [{ system: SNOMED, code: '108252007', display: 'Laboratory procedure' }] }],
    // individual test codes are included in the ServcieRequest referenced in supporting Info.
    // TBD what should go in the `code` field of the lab order. Leaving the tests there for now
    // since code is required.
    code: { coding: selectedTests },
    insurance,
    specimen: specimen ? [{ reference: specimen.id }] : undefined,
    note: orderNotes
      ? [{ authorReference: requesterReference, time: new Date().toISOString(), text: orderNotes }]
      : undefined,
  };

  bundleEntry.push({
    fullUrl: labOrder.id,
    resource: labOrder,
    request: { method: 'POST', url: 'ServiceRequest' },
  });

  bundleEntry.push(...testEntries);

  // Remove resource.id to avoid breaking the transaction processing of the urn:uuid:<uuid> temp IDs.
  for (const entry of bundleEntry) {
    if (entry.resource) {
      delete entry.resource.id;
    }
  }

  bundle.entry = bundleEntry;

  return bundle;
}

/**
 * Returns the IANA time zone from a `Practitioner`'s `http://hl7.org/fhir/StructureDefinition/timezone` extension.
 * @param practitioner - The `Practitioner` resource, or a reference to one.
 * @returns The time zone, or undefined if `practitioner` is not a resource or has no timezone extension.
 */
export function getPractitionerTimeZone(
  practitioner: Practitioner | Reference<Practitioner> | undefined
): string | undefined {
  if (!isResource(practitioner)) {
    return undefined;
  }
  const value = getExtensionValue(practitioner, TimezoneExtensionURI);
  return typeof value === 'string' && value ? value : undefined;
}

/**
 * Formats a date as local wall-clock time in the given time zone with that zone's UTC offset,
 * e.g. `2026-01-15T10:30:00-05:00`. Health Gorilla passes the dateTime's local time through to the lab,
 * so a UTC (`Z`) value is sent to the lab as UTC.
 * @param date - The instant to format.
 * @param timeZone - IANA time zone name.
 * @returns The formatted dateTime, or `date.toISOString()` if `timeZone` is missing or invalid.
 */
function formatDateTimeInTimeZone(date: Date, timeZone: string | undefined): string {
  if (!timeZone) {
    return date.toISOString();
  }

  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(date);
  } catch (_err) {
    // Invalid time zone
    return date.toISOString();
  }

  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number.parseInt(parts.find((p) => p.type === type)?.value ?? '', 10);
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const hour = get('hour');
  const minute = get('minute');
  const second = get('second');

  const instant = Math.floor(date.getTime() / 1000) * 1000;
  const offsetMinutes = Math.round((Date.UTC(year, month - 1, day, hour, minute, second) - instant) / 60000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const absOffset = Math.abs(offsetMinutes);

  const pad = (n: number, len = 2): string => String(n).padStart(len, '0');
  return (
    `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}` +
    `${sign}${pad(Math.floor(absOffset / 60))}:${pad(absOffset % 60)}`
  );
}
