// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  AccessPolicyInteraction,
  getDataType,
  getResourceTypes,
  isPrimitiveType,
  projectAdminResourceTypes,
  protectedResourceTypes,
  readInteractions,
} from '@medplum/core';
import type {
  AccessPolicy,
  AccessPolicyResource,
  Expression,
  Project,
  ProjectDefaultAccessPolicies,
  ProjectMembership,
  Reference,
  ResourceType,
} from '@medplum/fhirtypes';

/**
 * The profile types every new project gets a default access policy for.
 * `Legacy` is excluded: only projects that had memberships without a policy get one.
 */
export type DefaultAccessPolicyProfileType = Exclude<ProjectDefaultAccessPolicies['profileType'], 'Legacy'>;

/** Content of a default access policy, before it is saved to a project. */
export type DefaultAccessPolicy = Pick<AccessPolicy, 'name' | 'compartment' | 'resource'>;

const CLIENT_SECRET_FIELDS = ['secret', 'retiringSecret'];

/** Knowledge, terminology, and conformance resources managed by admins rather than front-line users. */
// Content such as Bot code lives in Binaries, so replacing one in place would bypass the access rules of the
// resource that references it
const CREATE_ONLY_RESOURCE_TYPES: ResourceType[] = ['Binary'];

const PRACTITIONER_READONLY_RESOURCE_TYPES: ResourceType[] = [
  'MedicationKnowledge',
  'PlanDefinition',
  'ActivityDefinition',
  'ObservationDefinition',
  'ValueSet',
  'StructureDefinition',
  'CodeSystem',
];

function fhirPath(expression: string): Expression {
  return { language: 'text/fhirpath', expression };
}

// Messages the user sends, which may not name any other Patient
function sentCommunication(criteria: string): AccessPolicyResource {
  return {
    resourceType: 'Communication',
    criteria,
    writeConstraint: [
      fhirPath(
        `(sender | recipient | subject).where(reference.startsWith('Patient/') or type = 'Patient').all(reference = '%patient')`
      ),
    ],
  };
}

function communicationReadonlyFields(writableFields: string[]): string[] {
  const fields: string[] = [];
  for (const [field, element] of Object.entries(getDataType('Communication').elements)) {
    if (field === 'id') {
      continue;
    }
    if (!writableFields.includes(field)) {
      fields.push(field);
    }
    // A primitive's extensions are stored under `_field`, which is not restored with `field`
    if (isPrimitiveType(element.type[0].code)) {
      fields.push(`_${field}`);
    }
  }
  return fields;
}

// A recipient may mark a message read or close a thread, but not undo either
function receivedCommunication(criteria: string, writableFields: string[]): AccessPolicyResource {
  return {
    resourceType: 'Communication',
    criteria,
    interaction: [...readInteractions, AccessPolicyInteraction.UPDATE],
    readonlyFields: communicationReadonlyFields(writableFields),
    writeConstraint: [
      // sender is also readonly, but a sender changed on the user's own message makes it fall through to these entries
      fhirPath('(%before.sender.empty() and %after.sender.empty()) or %before.sender = %after.sender'),
      fhirPath(
        `%before.status = %after.status or (%after.status = 'completed' and %before.status in ('in-progress' | 'on-hold' | 'unknown'))`
      ),
      fhirPath('%before.received.empty() or %before.received = %after.received'),
      // Clients set sent from the device clock, so it may move backwards, but not into the future
      fhirPath('(%before.sent.empty() and %after.sent.empty()) or %after.sent = %before.sent or %after.sent <= now()'),
    ],
  };
}

function receivedCommunications(): AccessPolicyResource[] {
  return [
    // Thread headers, whose sent time ThreadChat advances on each new message. Extensions hold per-participant read
    // state (see the messaging docs on read receipts).
    receivedCommunication('Communication?recipient=%patient&part-of:missing=true', [
      'status',
      'received',
      'sent',
      'extension',
    ]),
    receivedCommunication('Communication?recipient=%patient&part-of:missing=false', ['status', 'received']),
  ];
}

/** The default access policy for each profile type, in the order they are listed on `Project.defaultAccessPolicies`. */
export const DEFAULT_ACCESS_POLICIES: Readonly<Record<DefaultAccessPolicyProfileType, () => DefaultAccessPolicy>> = {
  Patient: () => ({
    name: 'Default Patient Access Policy',
    // Criteria below limit reads to the patient compartment, which the server assigns from
    // patient references on the resource. A top-level compartment would only tag meta.accounts on create.
    resource: patientCompartmentResources([
      sentCommunication('Communication?sender=%patient'),
      ...receivedCommunications(),
    ]),
  }),
  RelatedPerson: () => ({
    name: 'Default RelatedPerson Access Policy',
    // %patient is the associated Patient, supplied by ProjectMembership.access.parameter on
    // invite. The profile is the RelatedPerson, so it cannot fill %patient.
    resource: [
      // A caregiver may update their own profile, but not point it at another patient
      {
        resourceType: 'RelatedPerson',
        criteria: 'RelatedPerson?_id=%profile.id&patient=%patient',
        interaction: [AccessPolicyInteraction.UPDATE],
      },
      ...patientCompartmentResources([
        // A caregiver sends as themselves, about their patient
        sentCommunication('Communication?sender=%profile&_compartment=%patient'),
        { resourceType: 'Communication', criteria: 'Communication?sender=%patient', readonly: true },
        ...receivedCommunications(),
      ]),
    ],
  }),
  Admin: () => ({
    name: 'Default Admin Access Policy',
    resource: writableExcept({}),
  }),
  Practitioner: () => ({
    name: 'Default Practitioner Access Policy',
    resource: writableExcept({
      readonly: [...PRACTITIONER_READONLY_RESOURCE_TYPES, 'Bot', 'ClientApplication'],
      createOnly: CREATE_ONLY_RESOURCE_TYPES,
      hiddenFields: { ClientApplication: CLIENT_SECRET_FIELDS },
    }),
  }),
  Bot: () => ({
    name: 'Default Bot Access Policy',
    resource: writableExcept({
      readonly: ['AccessPolicy', 'Bot', 'ClientApplication'],
      createOnly: CREATE_ONLY_RESOURCE_TYPES,
      hiddenFields: { ClientApplication: CLIENT_SECRET_FIELDS },
    }),
  }),
  ClientApplication: () => ({
    name: 'Default ClientApplication Access Policy',
    resource: writableExcept({
      readonly: ['AccessPolicy', 'Bot', 'ClientApplication'],
      createOnly: CREATE_ONLY_RESOURCE_TYPES,
      hiddenFields: { ClientApplication: CLIENT_SECRET_FIELDS },
    }),
  }),
};

/**
 * The `Legacy` default access policy: unrestricted access, the same as a membership with no access policy had before
 * access policies were required. The v60 post-deploy migration gives one to every project that had memberships
 * without a policy, and points those memberships at it. The repository then gives it to memberships saved without a
 * policy in those projects.
 *
 * Medplum 7 stops falling back to the `Legacy` policy and removes the code, but leaves these policies and the
 * memberships that use them. Known gap: the Medplum 7 migration strips `Legacy` entries and then rebuilds the
 * ValueSets; a client that adds a `Legacy` entry back in between leaves a Project that fails every later write when
 * the project has the `validate-terminology` feature.
 * @returns The `Legacy` access policy content.
 */
export function buildLegacyAccessPolicy(): DefaultAccessPolicy {
  return {
    name: 'Legacy Unrestricted Access',
    resource: [{ resourceType: '*' }],
  };
}

/**
 * Returns true if the membership names an access policy, in `accessPolicy` or `access`.
 * @param membership - The project membership.
 * @returns True if the membership has an access policy.
 */
export function hasAccessPolicy(membership: ProjectMembership): boolean {
  return !!membership.accessPolicy || !!membership.access?.length;
}

/**
 * Returns the project's default access policy for a profile type.
 * @param project - The project.
 * @param profileType - The member profile type.
 * @returns The default access policy reference, if the project defines one.
 */
export function getDefaultAccessPolicy(
  project: Project,
  profileType: ProjectDefaultAccessPolicies['profileType']
): Reference<AccessPolicy> | undefined {
  return project.defaultAccessPolicies?.find((p) => p.profileType === profileType)?.accessPolicy;
}

/**
 * Patient access policy used when none is chosen explicitly.
 * Prefers the Patient entry in `defaultAccessPolicies`, then the deprecated `defaultPatientAccessPolicy`.
 * @param project - The project.
 * @returns The access policy reference, if the project defines one.
 */
export function getDefaultPatientAccessPolicy(project: Project): Reference<AccessPolicy> | undefined {
  return getDefaultAccessPolicy(project, 'Patient') ?? project.defaultPatientAccessPolicy;
}

/**
 * Compiles "read/write everything, except these restrictions" into access policy entries.
 *
 * - Permissions are additive, so a write wildcard would override any read-only entry. When a non-admin type must be
 *   read-only, read comes from a readonly wildcard and each writable type is listed, so the policy only covers types
 *   that exist when it is created.
 * - The server takes `hiddenFields` from the first entry matching the resource and interaction (read or update).
 *   Entries with hidden fields go before the wildcard, or the wildcard would match first and expose the fields.
 *   Those types also get no `{ resourceType }` entry, the writable entry with no hidden fields that other types get:
 *   if the hidden-fields entry is read-only, updates skip it, match that entry instead, and could overwrite the
 *   hidden fields.
 * - `'*'` never matches project admin types, so read-only ones get their own entry. Project admin and protected types
 *   are never listed as writable: the server replaces project admin entries at login and allows protected types only
 *   for super admins.
 * @param options - The restrictions.
 * @param options.readonly - Resource types that can be read but not written.
 * @param options.createOnly - Resource types that can be read and created, but not updated or deleted.
 * @param options.hiddenFields - Fields hidden from reads (and preserved on writes), by resource type.
 * @returns The access policy entries.
 */
function writableExcept(options: {
  readonly?: ResourceType[];
  createOnly?: ResourceType[];
  hiddenFields?: Partial<Record<ResourceType, string[]>>;
}): AccessPolicyResource[] {
  const readonly = [...(options.readonly ?? []), ...(options.createOnly ?? [])];
  const hiddenFields = options.hiddenFields ?? {};

  const fieldEntries = Object.entries(hiddenFields).map(([resourceType, fields]) => ({
    resourceType,
    ...(readonly.includes(resourceType as ResourceType) && { readonly: true }),
    hiddenFields: fields,
  }));
  const projectAdminReadonlyEntries = readonly
    .filter((resourceType) => projectAdminResourceTypes.includes(resourceType))
    .map((resourceType) => ({ resourceType, readonly: true }));

  // With no non-admin read-only types, a write wildcard is safe ('*' never matches project admin types), and unlike a
  // list of writable types it also covers resource types added later.
  if (readonly.every((resourceType) => projectAdminResourceTypes.includes(resourceType))) {
    return [...fieldEntries, ...projectAdminReadonlyEntries, { resourceType: '*' }];
  }

  const writableEntries = getResourceTypes()
    .filter(
      (resourceType) =>
        !readonly.includes(resourceType) &&
        !(resourceType in hiddenFields) &&
        !projectAdminResourceTypes.includes(resourceType) &&
        !protectedResourceTypes.includes(resourceType)
    )
    .map((resourceType) => ({ resourceType }));
  const createOnlyEntries = (options.createOnly ?? []).map((resourceType) => ({
    resourceType,
    interaction: [AccessPolicyInteraction.CREATE],
  }));
  return [
    ...fieldEntries,
    { resourceType: '*', readonly: true },
    ...projectAdminReadonlyEntries, // not overshadowed by the '*' entry above since '*' doesn't match `projectAdminResourceTypes`
    ...writableEntries,
    ...createOnlyEntries, // read comes from the '*' entry above
  ];
}

function patientCompartmentResources(communication: AccessPolicyResource[]): AccessPolicyResource[] {
  return [
    { resourceType: 'Patient', criteria: 'Patient?_id=%patient.id' },
    { resourceType: 'AllergyIntolerance', criteria: 'AllergyIntolerance?_compartment=%patient' },
    { resourceType: 'Appointment', criteria: 'Appointment?_compartment=%patient' },
    { resourceType: 'CarePlan', criteria: 'CarePlan?_compartment=%patient' },
    { resourceType: 'CareTeam', criteria: 'CareTeam?_compartment=%patient' },
    ...communication,
    { resourceType: 'Condition', criteria: 'Condition?_compartment=%patient' },
    { resourceType: 'Coverage', criteria: 'Coverage?_compartment=%patient' },
    { resourceType: 'DiagnosticReport', criteria: 'DiagnosticReport?_compartment=%patient' },
    { resourceType: 'DocumentReference', criteria: 'DocumentReference?_compartment=%patient' },
    { resourceType: 'Encounter', criteria: 'Encounter?_compartment=%patient' },
    { resourceType: 'Goal', criteria: 'Goal?_compartment=%patient' },
    { resourceType: 'Immunization', criteria: 'Immunization?_compartment=%patient' },
    { resourceType: 'MedicationRequest', criteria: 'MedicationRequest?_compartment=%patient' },
    { resourceType: 'MedicationStatement', criteria: 'MedicationStatement?_compartment=%patient' },
    { resourceType: 'Observation', criteria: 'Observation?_compartment=%patient' },
    { resourceType: 'Procedure', criteria: 'Procedure?_compartment=%patient' },
    { resourceType: 'QuestionnaireResponse', criteria: 'QuestionnaireResponse?_compartment=%patient' },
    { resourceType: 'RelatedPerson', criteria: 'RelatedPerson?_compartment=%patient', readonly: true },
    { resourceType: 'ServiceRequest', criteria: 'ServiceRequest?_compartment=%patient' },
    { resourceType: 'Task', criteria: 'Task?_compartment=%patient' },
  ];
}
