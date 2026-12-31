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

export type DefaultAccessPolicyProfileType = ProjectDefaultAccessPolicies['profileType'];

/** Content of a default access policy, before it is saved to a project. */
export type DefaultAccessPolicy = Pick<AccessPolicy, 'name' | 'compartment' | 'resource'>;

// `identityProvider` holds the credentials for an external login provider, so the whole element is hidden
const CLIENT_SECRET_FIELDS = ['secret', 'retiringSecret', 'identityProvider'];
const ENDPOINT_SECRET_FIELDS = ['header'];
const SHARED_LINK_SECRET_FIELDS = ['passcodeHash'];
const SUBSCRIPTION_SECRET_FIELDS = ['channel.header'];
/**
 * Delivery settings on a subscription the user does not administer. `extension` configures delivery, including
 * values the server sends to the destination, and entries are matched by URL rather than by field path.
 */
const MANAGED_SUBSCRIPTION_SECRET_FIELDS = [...SUBSCRIPTION_SECRET_FIELDS, 'extension'];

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

const VERSION_INTERACTIONS: AccessPolicyInteraction[] = [
  AccessPolicyInteraction.HISTORY,
  AccessPolicyInteraction.VREAD,
];

/** Resource types without hidden fields whose previous versions are also kept from front-line users. */
const PRACTITIONER_CURRENT_VERSION_ONLY_RESOURCE_TYPES: ResourceType[] = ['Binary', 'Bot'];

function withoutVersionInteractions(entry: AccessPolicyResource): AccessPolicyResource {
  const { readonly, ...rest } = entry;
  const granted = rest.interaction ?? (readonly ? readInteractions : Object.values(AccessPolicyInteraction));
  const interaction: AccessPolicyInteraction[] = [];
  for (const candidate of granted) {
    if (!VERSION_INTERACTIONS.includes(candidate)) {
      interaction.push(candidate);
    }
  }
  return { ...rest, interaction };
}

function grantsVersionInteractions(entry: AccessPolicyResource): boolean {
  return !entry.interaction || entry.interaction.includes(AccessPolicyInteraction.HISTORY);
}

/**
 * Limits some resource types to their current version: every type with hidden fields, and `resourceTypes`.
 *
 * Permissions are additive, so a wildcard entry would grant the previous versions back, without the hidden fields
 * of the entry it bypasses. Wildcards are limited too, and each other type they covered gets its own read entry.
 * @param entries - The access policy entries.
 * @param resourceTypes - More resource types to limit to the current version.
 * @returns The entries, where the limited types have no interactions that read previous versions.
 */
function currentVersionOnly(entries: AccessPolicyResource[], resourceTypes: ResourceType[]): AccessPolicyResource[] {
  const limited = new Set<string>(resourceTypes);
  for (const entry of entries) {
    if (entry.hiddenFields) {
      limited.add(entry.resourceType);
    }
  }

  const result: AccessPolicyResource[] = [];
  const keepsVersions = new Set<string>();
  let wildcard = false;
  for (const entry of entries) {
    if (entry.resourceType === '*') {
      wildcard = true;
      result.push(withoutVersionInteractions(entry));
    } else if (limited.has(entry.resourceType)) {
      result.push(withoutVersionInteractions(entry));
    } else {
      if (grantsVersionInteractions(entry)) {
        keepsVersions.add(entry.resourceType);
      }
      result.push(entry);
    }
  }

  if (wildcard) {
    // '*' never matches project admin types
    for (const resourceType of getResourceTypes()) {
      if (
        !limited.has(resourceType) &&
        !keepsVersions.has(resourceType) &&
        !projectAdminResourceTypes.includes(resourceType)
      ) {
        result.push({ resourceType, interaction: readInteractions });
      }
    }
  }
  return result;
}

function fhirPath(expression: string): Expression {
  return { language: 'text/fhirpath', expression };
}

// Every Patient referenced in `paths` must be the patient
function onlyPatientReferenced(paths: string): Expression {
  return fhirPath(`(${paths}).where(reference.startsWith('Patient/') or type = 'Patient').all(reference = '%patient')`);
}

// Every Patient referenced in `paths` must be the patient, or already referenced in `paths` before the write. A create
// has no previous version, so there every Patient must be the patient.
function noNewPatientReferenced(paths: string[]): Expression {
  const before = paths.map((path) => `%before.${path}`).join(' | ');
  return fhirPath(
    `(${paths.join(' | ')}).where(reference.startsWith('Patient/') or type = 'Patient')` +
      `.all(reference = '%patient' or reference in (${before}).reference)`
  );
}

// Messages the user sends, which may not name any other Patient
function sentCommunication(criteria: string): AccessPolicyResource {
  return {
    resourceType: 'Communication',
    criteria,
    writeConstraint: [onlyPatientReferenced('sender | recipient | subject')],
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
    // Agent, Endpoint and Subscription configure delivery out of the project rather than hold clinical data, and
    // Agent `$upgrade` and `$reload-config` act on the on-site agent. Front-line users read them, admins set them.
    resource: currentVersionOnly(
      [
        // `useSubscription` creates and deletes these as the user, and the caller sets its own extensions, such as the
        // supported interactions.
        {
          resourceType: 'Subscription',
          criteria: 'Subscription?type=websocket&author=%profile',
          hiddenFields: SUBSCRIPTION_SECRET_FIELDS,
        },
        ...writableExcept({
          readonly: [
            ...PRACTITIONER_READONLY_RESOURCE_TYPES,
            'Agent',
            'Bot',
            'ClientApplication',
            'Endpoint',
            'Subscription',
          ],
          createOnly: CREATE_ONLY_RESOURCE_TYPES,
          hiddenFields: {
            ClientApplication: CLIENT_SECRET_FIELDS,
            // Outbound credentials on a delivery channel, e.g. an `Authorization: Bearer` header
            Endpoint: ENDPOINT_SECRET_FIELDS,
            SmartHealthLink: SHARED_LINK_SECRET_FIELDS,
            Subscription: MANAGED_SUBSCRIPTION_SECRET_FIELDS,
          },
        }),
      ],
      PRACTITIONER_CURRENT_VERSION_ONLY_RESOURCE_TYPES
    ),
  }),
  Bot: () => ({
    name: 'Default Bot Access Policy',
    resource: writableExcept({
      readonly: ['AccessPolicy', 'Bot', 'ClientApplication'],
      createOnly: CREATE_ONLY_RESOURCE_TYPES,
      hiddenFields: {
        ClientApplication: CLIENT_SECRET_FIELDS,
        SmartHealthLink: SHARED_LINK_SECRET_FIELDS,
      },
    }),
  }),
  ClientApplication: () => ({
    name: 'Default ClientApplication Access Policy',
    resource: writableExcept({
      readonly: ['AccessPolicy', 'Bot', 'ClientApplication'],
      createOnly: CREATE_ONLY_RESOURCE_TYPES,
      hiddenFields: {
        ClientApplication: CLIENT_SECRET_FIELDS,
        SmartHealthLink: SHARED_LINK_SECRET_FIELDS,
      },
    }),
  }),
};

/**
 * Returns the project's default access policy for a profile type.
 * @param project - The project.
 * @param profileType - The member profile type.
 * @returns The default access policy reference, if the project defines one.
 */
export function getDefaultAccessPolicy(
  project: Project,
  profileType: DefaultAccessPolicyProfileType
): Reference<AccessPolicy> | undefined {
  return project.defaultAccessPolicies?.find((p) => p.profileType === profileType)?.accessPolicy;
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
 * Returns true if the project may keep memberships without an access policy, which then have unrestricted access.
 * Read from the `legacyAllowNoAccessPolicy` entry in `Project.systemSetting`, which only super admins can set.
 * Post-deploy migration v60 sets it on every project that had a membership without an access policy.
 * PENDING{v7}: delete along with the setting.
 * @param project - The project.
 * @returns True if memberships without an access policy are allowed.
 */
export function isLegacyAllowNoAccessPolicy(project: Project): boolean {
  return project.systemSetting?.find((s) => s.name === 'legacyAllowNoAccessPolicy')?.valueBoolean === true;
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
  // Appointments, coverages and care teams can name other Patients, such as others at a group appointment or a policy
  // holder. A write may keep the Patients already on the record, but any other Patient must be the patient.
  const appointmentPatients = noNewPatientReferenced(['participant.actor']);
  const carePatients = noNewPatientReferenced(['subject', 'participant.member']);
  const coveragePatients = noNewPatientReferenced(['policyHolder', 'subscriber', 'beneficiary', 'payor']);
  return [
    // Links to other Patient records, such as those added when duplicates are merged, are managed by staff. A patient
    // can still update the rest of their record while it has links.
    { resourceType: 'Patient', criteria: 'Patient?_id=%patient.id', readonlyFields: ['link'] },
    {
      resourceType: 'AllergyIntolerance',
      criteria: 'AllergyIntolerance?_compartment=%patient',
      writeConstraint: [onlyPatientReferenced('patient | recorder | asserter')],
    },
    {
      resourceType: 'Appointment',
      criteria: 'Appointment?_compartment=%patient',
      writeConstraint: [appointmentPatients],
    },
    {
      resourceType: 'CarePlan',
      criteria: 'CarePlan?_compartment=%patient',
      writeConstraint: [onlyPatientReferenced('subject | activity.detail.performer')],
    },
    { resourceType: 'CareTeam', criteria: 'CareTeam?_compartment=%patient', writeConstraint: [carePatients] },
    ...communication,
    {
      resourceType: 'Condition',
      criteria: 'Condition?_compartment=%patient',
      writeConstraint: [onlyPatientReferenced('subject | asserter')],
    },
    { resourceType: 'Coverage', criteria: 'Coverage?_compartment=%patient', writeConstraint: [coveragePatients] },
    { resourceType: 'DiagnosticReport', criteria: 'DiagnosticReport?_compartment=%patient' },
    {
      resourceType: 'DocumentReference',
      criteria: 'DocumentReference?_compartment=%patient',
      writeConstraint: [onlyPatientReferenced('subject | author')],
    },
    { resourceType: 'Encounter', criteria: 'Encounter?_compartment=%patient' },
    { resourceType: 'Goal', criteria: 'Goal?_compartment=%patient' },
    { resourceType: 'Immunization', criteria: 'Immunization?_compartment=%patient' },
    { resourceType: 'MedicationRequest', criteria: 'MedicationRequest?_compartment=%patient' },
    { resourceType: 'MedicationStatement', criteria: 'MedicationStatement?_compartment=%patient' },
    {
      resourceType: 'Observation',
      criteria: 'Observation?_compartment=%patient',
      writeConstraint: [onlyPatientReferenced('subject | performer')],
    },
    {
      resourceType: 'Procedure',
      criteria: 'Procedure?_compartment=%patient',
      writeConstraint: [onlyPatientReferenced('subject | performer.actor')],
    },
    {
      resourceType: 'QuestionnaireResponse',
      criteria: 'QuestionnaireResponse?_compartment=%patient',
      writeConstraint: [onlyPatientReferenced('subject | author')],
    },
    { resourceType: 'RelatedPerson', criteria: 'RelatedPerson?_compartment=%patient', readonly: true },
    {
      resourceType: 'ServiceRequest',
      criteria: 'ServiceRequest?_compartment=%patient',
      writeConstraint: [onlyPatientReferenced('subject | performer')],
    },
    {
      // Links are created by $generate-smart-health-link, which sets the server-managed fields itself. These fields
      // are removed from a direct create, and without update a revoked link can't be reactivated. Delete revokes.
      resourceType: 'SmartHealthLink',
      criteria: 'SmartHealthLink?subject=%patient',
      interaction: ['create', 'read', 'vread', 'search', 'history', 'delete'],
      hiddenFields: ['passcodeHash'],
      readonlyFields: ['status', 'mode', 'url', 'flag', 'expiresAt', 'passcodeFailures', 'file'],
    },
    {
      resourceType: 'Task',
      criteria: 'Task?_compartment=%patient',
      writeConstraint: [onlyPatientReferenced('for | focus')],
    },
  ];
}
