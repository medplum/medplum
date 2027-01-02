// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  AccessPolicyInteraction,
  accessPolicySupportsInteraction,
  getResourceTypes,
  indexStructureDefinitionBundle,
  projectAdminResourceTypes,
  protectedResourceTypes,
  satisfiedAccessPolicy,
} from '@medplum/core';
import { readJson } from '@medplum/definitions';
import type { AccessPolicy, Bundle, Resource, ResourceType } from '@medplum/fhirtypes';
import type { DefaultAccessPolicyKey, DefaultAccessPolicyProfileType } from './default-access-policies';
import { DEFAULT_ACCESS_POLICIES } from './default-access-policies';

type Access = 'write' | 'create' | 'read' | 'none';

function buildPolicy(key: DefaultAccessPolicyKey): AccessPolicy {
  return { resourceType: 'AccessPolicy', ...DEFAULT_ACCESS_POLICIES[key]() };
}

function getAccess(policy: AccessPolicy, resourceType: ResourceType): Access {
  if (accessPolicySupportsInteraction(policy, AccessPolicyInteraction.UPDATE, resourceType)) {
    return 'write';
  }
  if (accessPolicySupportsInteraction(policy, AccessPolicyInteraction.CREATE, resourceType)) {
    return 'create';
  }
  return accessPolicySupportsInteraction(policy, AccessPolicyInteraction.READ, resourceType) ? 'read' : 'none';
}

function getHiddenFields(
  policy: AccessPolicy,
  resourceType: ResourceType,
  interaction: AccessPolicyInteraction
): string[] | undefined {
  // Criteria such as `subject=%patient` can't match a bare resource, so match on type and interaction alone
  const withoutCriteria: AccessPolicy = {
    ...policy,
    resource: policy.resource?.map((entry) => ({ ...entry, criteria: undefined })),
  };
  return satisfiedAccessPolicy({ resourceType } as Resource, interaction, withoutCriteria)?.hiddenFields;
}

// Project admin and protected resource types are governed by server rules, not these policies
function getNonAdminResourceTypes(): ResourceType[] {
  return getResourceTypes().filter(
    (resourceType) =>
      !projectAdminResourceTypes.includes(resourceType) && !protectedResourceTypes.includes(resourceType)
  );
}

describe('Default access policies', () => {
  beforeAll(() => {
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-resources.json') as Bundle);
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-medplum.json') as Bundle);
  });

  // Patient-compartment types: writable in the patient compartment, subject to each entry's criteria
  const patientCompartmentAccess: Partial<Record<ResourceType, Access>> = Object.fromEntries(
    (
      [
        'AllergyIntolerance',
        'Appointment',
        'CarePlan',
        'CareTeam',
        'Communication',
        'Condition',
        'Coverage',
        'DiagnosticReport',
        'DocumentReference',
        'Encounter',
        'Goal',
        'Immunization',
        'MedicationRequest',
        'MedicationStatement',
        'Observation',
        'Patient',
        'Procedure',
        'QuestionnaireResponse',
        'RelatedPerson',
        'ServiceRequest',
        'Task',
      ] satisfies ResourceType[]
    ).map((resourceType) => [resourceType, 'write'])
  );

  const expectedAccess: Record<
    DefaultAccessPolicyProfileType,
    { others: Access; except: Partial<Record<ResourceType, Access>> }
  > = {
    Patient: {
      others: 'none',
      except: { ...patientCompartmentAccess, RelatedPerson: 'read', SmartHealthLink: 'create' },
    },
    RelatedPerson: { others: 'none', except: { ...patientCompartmentAccess, SmartHealthLink: 'create' } },
    Admin: { others: 'write', except: {} },
    Practitioner: {
      others: 'write',
      except: {
        ActivityDefinition: 'read',
        Binary: 'create',
        Bot: 'read',
        ClientApplication: 'read',
        CodeSystem: 'read',
        MedicationKnowledge: 'read',
        ObservationDefinition: 'read',
        PlanDefinition: 'read',
        StructureDefinition: 'read',
        ValueSet: 'read',
      },
    },
    Bot: { others: 'write', except: { Binary: 'create', Bot: 'read', ClientApplication: 'read' } },
    ClientApplication: { others: 'write', except: { Binary: 'create', Bot: 'read', ClientApplication: 'read' } },
  };

  test.each(Object.entries(expectedAccess))('%s default resource type access', (profileType, { others, except }) => {
    const policy = buildPolicy(profileType as DefaultAccessPolicyProfileType);
    for (const resourceType of getNonAdminResourceTypes()) {
      expect([resourceType, getAccess(policy, resourceType)]).toStrictEqual([
        resourceType,
        except[resourceType] ?? others,
      ]);
    }
  });

  // Intentionally exhaustive instead of partial: changing a hidden fields must be reflected here
  const expectedHiddenFields: Record<DefaultAccessPolicyProfileType, Partial<Record<ResourceType, string[]>>> = {
    Patient: { SmartHealthLink: ['passcodeHash'] },
    RelatedPerson: { SmartHealthLink: ['passcodeHash'] },
    Admin: {},
    Practitioner: { ClientApplication: ['secret', 'retiringSecret'] },
    Bot: { ClientApplication: ['secret', 'retiringSecret'] },
    ClientApplication: { ClientApplication: ['secret', 'retiringSecret'] },
  };

  test.each(Object.entries(expectedHiddenFields))('%s default hidden fields', (profileType, expected) => {
    const policy = buildPolicy(profileType as DefaultAccessPolicyProfileType);
    const declared = Object.fromEntries(
      (policy.resource ?? [])
        .filter((entry) => entry.hiddenFields)
        .map((entry) => [entry.resourceType, entry.hiddenFields])
    );
    expect(declared).toStrictEqual(expected);

    // Hidden fields come from the first entry matching the interaction, so updates must also match an entry with them,
    // or new values would be saved over them
    for (const [resourceType, fields] of Object.entries(declared)) {
      for (const interaction of [AccessPolicyInteraction.READ, AccessPolicyInteraction.UPDATE]) {
        if (accessPolicySupportsInteraction(policy, interaction, resourceType as ResourceType)) {
          expect([
            resourceType,
            interaction,
            getHiddenFields(policy, resourceType as ResourceType, interaction),
          ]).toStrictEqual([resourceType, interaction, fields]);
        }
      }
    }
  });

  test.each<DefaultAccessPolicyProfileType>(['Patient', 'RelatedPerson'])(
    '%s default is limited to the patient compartment',
    (profileType) => {
      const policy = buildPolicy(profileType);
      // Reads come from resource criteria. %patient is filled at login, from the profile for a
      // Patient and from ProjectMembership.access.parameter for a RelatedPerson.
      expect(policy.compartment).toBeUndefined();
      expect(policy.resource?.every((entry) => entry.criteria?.includes('%patient'))).toBe(true);
      // Access to a patient's resources depends on the compartment criteria, so an unrelated resource doesn't match
      expect(
        satisfiedAccessPolicy({ resourceType: 'Observation' } as Resource, AccessPolicyInteraction.READ, policy)
      ).toBeUndefined();
    }
  );

  test('Limited Data Set default access policy', () => {
    const policy = buildPolicy('LimitedDataSet');
    expect(policy.name).toBe('Limited Data Set - Patient PHI Masked [Medplum Default AccessPolicy]');

    // Practitioner-facing administrative resources stay writable
    for (const resourceType of [
      'Practitioner',
      'PractitionerRole',
      'Organization',
      'Location',
      'HealthcareService',
      'Schedule',
      'Slot',
      'Device',
    ] as ResourceType[]) {
      expect([resourceType, getAccess(policy, resourceType)]).toStrictEqual([resourceType, 'write']);
    }

    expect(getAccess(policy, 'Patient')).toBe('read');
    expect(getAccess(policy, 'Observation')).toBe('read');
    expect(getAccess(policy, 'StructureDefinition')).toBe('read');
    expect(getAccess(policy, 'Binary')).toBe('none');

    const patientHidden = getHiddenFields(policy, 'Patient', AccessPolicyInteraction.READ);
    expect(patientHidden).toContain('name');
    expect(patientHidden).toContain('birthDate');
    expect(patientHidden).toContain('generalPractitioner.identifier');

    // Conformance resources have no `text` element to hide
    const structureDefHidden = getHiddenFields(policy, 'StructureDefinition', AccessPolicyInteraction.READ);
    expect(structureDefHidden).not.toContain('text');
    expect(structureDefHidden).toContain('meta.author.display');
  });
});
