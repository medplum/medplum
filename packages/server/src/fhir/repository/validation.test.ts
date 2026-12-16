// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

import { createReference } from '@medplum/core';
import { readJson } from '@medplum/definitions';
import type {
  Binary,
  Bundle,
  Device,
  DicomInstance,
  ElementDefinition,
  Observation,
  Patient,
  Practitioner,
  ProjectMembership,
  Provenance,
  Reference,
  StructureDefinition,
  ValueSet,
} from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import assert from 'node:assert';
import { resolve } from 'path';
import { initAppServices, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { addTestUser, createTestProject, withTestContext } from '../../test.setup';
import type { Repository } from '../repo';
import { getProjectSystemRepo } from '../repo';

describe('Repository validation', () => {
  const rawUsCorePatientProfile = readFileSync(resolve(__dirname, '../__test__/us-core-patient.json'), 'utf8');
  const usCorePatientProfile = JSON.parse(rawUsCorePatientProfile) as StructureDefinition;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initAppServices(config);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Profile validation', async () =>
    withTestContext(async () => {
      const { project, repo } = await createTestProject({
        project: { exportedResourceType: ['Organization'] },
        withRepo: true,
      });
      const { repo: linkingRepo } = await createTestProject({
        project: { link: [{ project: createReference(project) }] },
        withRepo: true,
      });

      const profile = { ...usCorePatientProfile, url: 'urn:uuid:' + randomUUID() };
      const patient: Patient = {
        resourceType: 'Patient',
        meta: {
          profile: [profile.url],
        },
        identifier: [
          {
            system: 'http://example.com/patient-id',
            value: 'foo',
          },
        ],
        name: [
          {
            given: ['Alex'],
            family: 'Baker',
          },
        ],
        // Missing gender property is required by profile
      };

      await expect(repo.createResource(patient)).resolves.toBeTruthy();
      await repo.createResource(profile);
      await expect(repo.createResource(patient)).rejects.toThrow('Missing required property (Patient.gender)');
      await expect(linkingRepo.createResource(patient)).resolves.toBeTruthy();
    }));

  test('Profile update', async () =>
    withTestContext(async () => {
      const { repo } = await createTestProject({ withRepo: true });

      const profile = await repo.createResource({
        ...usCorePatientProfile,
        url: 'urn:uuid:' + randomUUID(),
      });

      const patient: Patient = {
        resourceType: 'Patient',
        meta: { profile: [profile.url] },
        identifier: [{ system: 'http://example.com/patient-id', value: 'foo' }],
        name: [{ given: ['Alex'], family: 'Baker' }],
        gender: 'male',
      };

      // Create the patient
      // This should succeed
      await expect(repo.createResource(patient)).resolves.toBeTruthy();

      // Now update the profile to make "address" a required field
      await repo.updateResource<StructureDefinition>({
        ...profile,
        snapshot: {
          ...profile.snapshot,
          element: profile.snapshot?.element?.map((e) => {
            if (e.path === 'Patient.address') {
              return {
                ...e,
                min: 1,
              };
            }
            return e;
          }) as ElementDefinition[],
        },
      });

      // Now try to create another patient without an address
      // This should fail
      await expect(repo.createResource(patient)).rejects.toThrow('Missing required property (Patient.address)');
    }));

  describe('Update resource with terminology validation', () => {
    const patient: Patient = {
      resourceType: 'Patient',
      identifier: [{ use: 'usual', system: 'urn:oid:1.2.36.146.595.217.0.1', value: '12345' }],
      active: true,
      name: [
        { use: 'official', family: 'Chalmers', given: ['Peter', 'James'] },
        { use: 'usual', given: ['Jim'] },
        { use: 'maiden', family: 'Windsor', given: ['Peter', 'James'] },
      ],
      telecom: [
        { use: 'home', system: 'url', value: 'http://example.com' },
        { system: 'phone', value: '(03) 5555 6473', use: 'work', rank: 1 },
        { system: 'phone', value: '(03) 3410 5613', use: 'mobile', rank: 2 },
        { system: 'phone', value: '(03) 5555 8834', use: 'old' },
      ],
      gender: 'male',
      birthDate: '1974-12-25',
      address: [{ use: 'home', type: 'both', text: '534 Erewhon St PeasantVille, Rainbow, Vic  3999' }],
      contact: [
        {
          name: { use: 'usual', family: 'du Marché', given: ['Bénédicte'] },
          telecom: [{ system: 'phone', value: '+33 (237) 998327', use: 'home' }],
          address: { use: 'home', type: 'both', line: ['534 Erewhon St'], city: 'PleasantVille', postalCode: '3999' },
          gender: 'female',
        },
      ],
      communication: [{ language: { coding: [{ system: 'urn:ietf:bcp:47', code: 'en' }] } }],
    };

    let repo: Repository;
    let profile: StructureDefinition;
    beforeAll(async () => {
      const result = await createTestProject({ withRepo: true, project: { features: ['validate-terminology'] } });
      repo = result.repo;

      // Create modified US Core Patient profile to have 'required' binding for communication.language
      const modifiedPatientProfile = JSON.parse(rawUsCorePatientProfile) as StructureDefinition;

      const commLang = modifiedPatientProfile.snapshot?.element.find((e) => e.id === 'Patient.communication.language');
      assert(commLang?.binding?.valueSet === 'http://hl7.org/fhir/us/core/ValueSet/simple-language');
      assert(commLang.binding.strength === 'extensible');
      commLang.binding.strength = 'required';

      profile = await repo.createResource({
        ...modifiedPatientProfile,
        url: 'urn:uuid:' + randomUUID(),
      });

      // Create a ValueSet for the US Core Patient profile that includes only 'en' as a valid language
      await repo.createResource<ValueSet>({
        resourceType: 'ValueSet',
        url: 'http://hl7.org/fhir/us/core/ValueSet/simple-language',
        expansion: {
          timestamp: new Date().toISOString(),
          contains: [
            {
              system: 'urn:ietf:bcp:47',
              code: 'en',
            },
          ],
        },
        status: 'active',
      });
    });
    test('Valid patient without any profiles', async () =>
      withTestContext(async () => {
        await expect(repo.createResource(patient)).resolves.toBeDefined();
      }));

    test('Invalid gender', async () =>
      withTestContext(async () => {
        await expect(
          repo.createResource({ ...patient, gender: 'enby' as unknown as Patient['gender'] })
        ).rejects.toThrow(
          `Value "enby" did not satisfy terminology binding http://hl7.org/fhir/ValueSet/administrative-gender|4.0.1 (Patient.gender)`
        );
      }));

    test('Valid patient with US Core Patient profile', async () =>
      withTestContext(async () => {
        await expect(repo.createResource({ ...patient, meta: { profile: [profile.url] } })).resolves.toBeDefined();
      }));

    test('Invalid patient with US Core Patient profile (communication.language not in ValueSet)', async () =>
      withTestContext(async () => {
        await expect(
          repo.createResource({
            ...patient,
            meta: { profile: [profile.url] },
            communication: [{ language: { coding: [{ system: 'urn:ietf:bcp:47', code: 'fr' }] } }],
          })
        ).rejects.toThrow(
          `Value {"coding":[{"system":"urn:ietf:bcp:47","code":"fr"}]} did not satisfy terminology binding http://hl7.org/fhir/us/core/ValueSet/simple-language (Patient.communication[0].language)`
        );
      }));
  });

  test('ProjectMembership user must be readable by the author', async () =>
    withTestContext(async () => {
      const { project, repo } = await createTestProject({ withRepo: true, membership: { admin: true } });
      const own = await addTestUser(project, {
        resourceType: 'Patient',
        accessPolicy: { resourceType: 'AccessPolicy' },
      });
      expect(own.user.project?.reference).toBe(`Project/${project.id}`);

      const { project: otherProject } = await createTestProject();
      const otherPatient = await addTestUser(otherProject, {
        resourceType: 'Patient',
        accessPolicy: { resourceType: 'AccessPolicy' },
      });
      expect(otherPatient.user.project?.reference).toBe(`Project/${otherProject.id}`);
      const otherPractitioner = await addTestUser(otherProject);
      expect(otherPractitioner.user.project).toBeUndefined();

      const membership = {
        resourceType: 'ProjectMembership',
        project: createReference(project),
        profile: createReference(own.profile),
      } satisfies Partial<ProjectMembership>;

      // A project admin cannot name a User of another project, or a server-scoped User, by id
      for (const user of [otherPatient.user, otherPractitioner.user]) {
        await expect(
          repo.createResource<ProjectMembership>({ ...membership, user: createReference(user) })
        ).rejects.toThrow(`Cannot resolve 'User/${user.id}'`);
      }

      // A User of the admin's own project is allowed
      const created = await repo.createResource<ProjectMembership>({ ...membership, user: createReference(own.user) });
      expect(created.user?.reference).toBe(`User/${own.user.id}`);

      // The system repository, used by invite, is not restricted
      const systemRepo = await getProjectSystemRepo(project);
      const invited = await systemRepo.createResource<ProjectMembership>({
        ...membership,
        user: createReference(otherPractitioner.user),
      });

      // The admin cannot read that server-scoped User, but can still update the membership, since its user is unchanged
      await expect(repo.readResource('User', otherPractitioner.user.id)).rejects.toThrow();
      const updated = await repo.updateResource<ProjectMembership>({ ...invited, active: false });
      expect(updated.active).toBe(false);
      expect(updated.user.reference).toBe(`User/${otherPractitioner.user.id}`);
    }));

  test('DicomInstance raw must be readable by the author', async () =>
    withTestContext(async () => {
      const { project, repo } = await createTestProject({
        withRepo: true,
        accessPolicy: { resource: [{ resourceType: 'DicomInstance' }, { resourceType: 'Binary' }] },
      });
      const systemRepo = await getProjectSystemRepo(project);
      const patient = await systemRepo.createResource<Patient>({ resourceType: 'Patient' });
      const restricted = await systemRepo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: 'application/dicom',
        securityContext: createReference(patient),
      });
      const readable = await repo.createResource<Binary>({ resourceType: 'Binary', contentType: 'application/dicom' });
      const { repo: otherRepo } = await createTestProject({ withRepo: true });
      const other = await otherRepo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: 'application/dicom',
      });

      const instance = {
        resourceType: 'DicomInstance',
        study: { display: 'study' },
        series: { display: 'series' },
        sopClassUid: '1.2.3',
        sopInstanceUid: randomUUID(),
        metadata: '{}',
      } satisfies Partial<DicomInstance>;

      // Neither a file of another project nor one whose security context the author cannot read
      for (const binary of [other, restricted]) {
        await expect(repo.createResource<DicomInstance>({ ...instance, raw: createReference(binary) })).rejects.toThrow(
          `Cannot resolve 'Binary/${binary.id}'`
        );
      }

      const created = await repo.createResource<DicomInstance>({ ...instance, raw: createReference(readable) });
      await expect(
        repo.updateResource<DicomInstance>({ ...created, raw: createReference(restricted) })
      ).rejects.toThrow(`Cannot resolve 'Binary/${restricted.id}'`);

      // A file bound to the instance being created is accepted, as STOW-RS stores it, but only in the same project
      const id = repo.generateId('DicomInstance');
      const bound = await repo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: 'application/dicom',
        securityContext: { reference: `DicomInstance/${id}` },
      });
      await expect(
        repo.createResource<DicomInstance>({ ...instance, id, raw: createReference(bound) }, { assignedId: true })
      ).resolves.toMatchObject({ id });
      const otherId = repo.generateId('DicomInstance');
      const otherBound = await otherRepo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: 'application/dicom',
        securityContext: { reference: `DicomInstance/${otherId}` },
      });
      await expect(
        repo.createResource<DicomInstance>(
          { ...instance, id: otherId, sopInstanceUid: randomUUID(), raw: createReference(otherBound) },
          { assignedId: true }
        )
      ).rejects.toThrow(`Cannot resolve 'Binary/${otherBound.id}'`);

      // The system repository is not restricted, and an unchanged raw is not checked again
      const moved = await systemRepo.updateResource<DicomInstance>({ ...created, raw: createReference(restricted) });
      const updated = await repo.updateResource<DicomInstance>({ ...moved, numberOfFrames: 1 });
      expect(updated.raw.reference).toBe(`Binary/${restricted.id}`);
    }));

  describe('Slices with profile discriminator', () => {
    const baseProfiles = readJson('fhir/r4/profiles-resources.json') as Bundle<StructureDefinition>;
    const getBaseProfile = (type: string): StructureDefinition =>
      baseProfiles.entry?.find((e) => e.resource?.id === type)?.resource as StructureDefinition;

    // Requires an agent whose who reference resolves to a resource conforming to targetProfile
    function makeProvenanceProfile(targetProfile: string): StructureDefinition {
      const base = getBaseProfile('Provenance');
      const elements = base.snapshot?.element ?? [];
      const entityIndex = elements.findIndex((e) => e.path === 'Provenance.entity');
      return {
        ...base,
        id: undefined,
        url: 'urn:uuid:' + randomUUID(),
        name: 'DeviceProvenance',
        derivation: 'constraint',
        baseDefinition: base.url,
        snapshot: {
          element: [
            ...elements
              .slice(0, entityIndex)
              .map((e): ElementDefinition =>
                e.path === 'Provenance.agent'
                  ? { ...e, slicing: { discriminator: [{ type: 'profile', path: 'who.resolve()' }], rules: 'open' } }
                  : e
              ),
            {
              id: 'Provenance.agent:device',
              path: 'Provenance.agent',
              sliceName: 'device',
              definition: 'Device agent',
              base: { path: 'Provenance.agent', min: 1, max: '*' },
              min: 1,
              max: '*',
              type: [{ code: 'BackboneElement' }],
            },
            {
              id: 'Provenance.agent:device.who',
              path: 'Provenance.agent.who',
              definition: 'The Device',
              base: { path: 'Provenance.agent.who', min: 1, max: '1' },
              min: 1,
              max: '1',
              type: [{ code: 'Reference', targetProfile: [targetProfile] }],
            },
            ...elements.slice(entityIndex),
          ],
        },
      };
    }

    function makeProvenance(
      profile: StructureDefinition,
      who: Reference<Device>,
      practitioner: Practitioner
    ): Provenance {
      return {
        resourceType: 'Provenance',
        meta: { profile: [profile.url] },
        target: [createReference(practitioner)],
        recorded: new Date().toISOString(),
        agent: [{ who: createReference(practitioner) }, { who }],
      };
    }

    test('Matched by validating the referenced resource', async () =>
      withTestContext(async () => {
        const { repo } = await createTestProject({ withRepo: true });
        const baseDevice = getBaseProfile('Device');
        const deviceProfile = await repo.createResource<StructureDefinition>({
          ...baseDevice,
          id: undefined,
          url: 'urn:uuid:' + randomUUID(),
          name: 'TypedDevice',
          derivation: 'constraint',
          baseDefinition: baseDevice.url,
          snapshot: {
            element: (baseDevice.snapshot?.element ?? []).map((e) => (e.path === 'Device.type' ? { ...e, min: 1 } : e)),
          },
        });
        const profile = await repo.createResource(makeProvenanceProfile(deviceProfile.url));
        const practitioner = await repo.createResource<Practitioner>({ resourceType: 'Practitioner' });
        const typed = await repo.createResource<Device>({ resourceType: 'Device', type: { text: 'AI' } });
        const untyped = await repo.createResource<Device>({ resourceType: 'Device' });

        await expect(
          repo.createResource(makeProvenance(profile, createReference(typed), practitioner))
        ).resolves.toBeTruthy();
        await expect(
          repo.createResource(makeProvenance(profile, createReference(untyped), practitioner))
        ).rejects.toThrow("Incorrect number of values provided for slice 'device'");
        await expect(
          repo.createResource(makeProvenance(profile, { reference: 'Device/' + randomUUID() }, practitioner))
        ).rejects.toThrow("Incorrect number of values provided for slice 'device'");

        // A contained Device is resolved
        await expect(
          repo.createResource({
            ...makeProvenance(profile, { reference: '#ai' }, practitioner),
            contained: [{ resourceType: 'Device', id: 'ai', type: { text: 'AI' } }],
          })
        ).resolves.toBeTruthy();

        // A Device created in the same transaction is resolved
        await expect(
          repo.withTransaction(
            async (txRepo) => {
              const device = await txRepo.createResource<Device>({ resourceType: 'Device', type: { text: 'AI' } });
              return txRepo.createResource(makeProvenance(profile, createReference(device), practitioner));
            },
            { resourceTypes: ['Device', 'Provenance'], source: 'test.validation.profileSlice' }
          )
        ).resolves.toBeTruthy();

        // References that cannot be read match no slice and do not fail the write
        await Array.fromAsync(
          [`Device/${typed.id}/nonsense`, `Device/${typed.id}/_history/not@a-version`],
          async (reference) => {
            await expect(repo.createResource(makeProvenance(profile, { reference }, practitioner))).rejects.toThrow(
              "Incorrect number of values provided for slice 'device'"
            );
          }
        );
        const withUnreadable = makeProvenance(profile, createReference(typed), practitioner);
        withUnreadable.agent.push({ who: { reference: 'ExternalType/123' } });
        await expect(repo.createResource(withUnreadable)).resolves.toBeTruthy();
      }));

    test('Checks the pinned resource and profile versions independently', async () =>
      withTestContext(async () => {
        const { repo } = await createTestProject({ withRepo: true });
        const base = getBaseProfile('Device');
        const url = 'urn:uuid:' + randomUUID();
        await Array.fromAsync(['1.0', '2.0'], async (version) => {
          await repo.createResource<StructureDefinition>({
            ...base,
            id: undefined,
            url,
            version,
            name: 'VersionedDevice',
            derivation: 'constraint',
            baseDefinition: base.url,
            snapshot: {
              element: (base.snapshot?.element ?? []).map((e) =>
                e.path === 'Device.type' && version === '1.0' ? { ...e, min: 1 } : e
              ),
            },
          });
        });
        const profile = await repo.createResource(makeProvenanceProfile(url + '|1.0'));
        const practitioner = await repo.createResource<Practitioner>({ resourceType: 'Practitioner' });
        const old = await repo.createResource<Device>({ resourceType: 'Device' });
        const typed = await repo.updateResource<Device>({ ...old, type: { text: 'AI' } });
        const write = (version: string, target = profile): Promise<Provenance> =>
          repo.createResource(
            makeProvenance(target, { reference: 'Device/' + old.id + '/_history/' + version }, practitioner)
          );
        const missing = "Incorrect number of values provided for slice 'device'";
        await expect(write(old.meta?.versionId as string)).rejects.toThrow(missing);
        await expect(write(randomUUID())).rejects.toThrow(missing);
        await expect(write(typed.meta?.versionId as string)).resolves.toBeTruthy();
        await repo.updateResource<Device>({ ...typed, type: undefined });
        await expect(write(typed.meta?.versionId as string)).resolves.toBeTruthy();
        const newer = await repo.createResource(makeProvenanceProfile(url + '|2.0'));
        await expect(write(old.meta?.versionId as string, newer)).resolves.toBeTruthy();
        const unknown = await repo.createResource(makeProvenanceProfile(url + '|3.0'));
        await expect(write(typed.meta?.versionId as string, unknown)).rejects.toThrow(missing);
      }));

    test('Checks the FHIR version on a base target profile', async () =>
      withTestContext(async () => {
        const { repo } = await createTestProject({ withRepo: true });
        const profile = await repo.createResource(
          makeProvenanceProfile('http://hl7.org/fhir/StructureDefinition/Device|4.0.1')
        );
        const practitioner = await repo.createResource<Practitioner>({ resourceType: 'Practitioner' });
        const local = await repo.createResource<Device>({ resourceType: 'Device' });
        await expect(
          repo.createResource(makeProvenance(profile, createReference(local), practitioner))
        ).resolves.toBeTruthy();
        const wrongVersion = await repo.createResource(
          makeProvenanceProfile('http://hl7.org/fhir/StructureDefinition/Device|5.0.0')
        );
        await expect(
          repo.createResource(makeProvenance(wrongVersion, createReference(local), practitioner))
        ).rejects.toThrow("Incorrect number of values provided for slice 'device'");
      }));

    test('Does not claim conformance when the target itself requires another profile lookup', async () =>
      withTestContext(async () => {
        const { repo } = await createTestProject({ withRepo: true });
        const base = getBaseProfile('Practitioner');
        const target = await repo.createResource<StructureDefinition>({
          ...base,
          id: undefined,
          url: 'urn:uuid:' + randomUUID(),
          name: 'QualifiedPractitioner',
          derivation: 'constraint',
          baseDefinition: base.url,
          snapshot: {
            element: [
              ...(base.snapshot?.element ?? []).map((e): ElementDefinition =>
                e.path === 'Practitioner.qualification'
                  ? { ...e, slicing: { discriminator: [{ type: 'profile', path: 'issuer.resolve()' }], rules: 'open' } }
                  : e
              ),
              {
                id: 'Practitioner.qualification:issued',
                path: 'Practitioner.qualification',
                sliceName: 'issued',
                definition: 'Issued qualification',
                base: { path: 'Practitioner.qualification', min: 0, max: '*' },
                min: 1,
                max: '*',
                type: [{ code: 'BackboneElement' }],
              },
              {
                id: 'Practitioner.qualification:issued.issuer',
                path: 'Practitioner.qualification.issuer',
                definition: 'Issuing organization',
                base: { path: 'Practitioner.qualification.issuer', min: 0, max: '1' },
                min: 1,
                max: '1',
                type: [{ code: 'Reference', targetProfile: ['http://hl7.org/fhir/StructureDefinition/Organization'] }],
              },
            ],
          },
        });
        const profile = await repo.createResource(makeProvenanceProfile(target.url));
        const practitioner = await repo.createResource<Practitioner>({ resourceType: 'Practitioner' });
        const device = await repo.createResource<Device>({ resourceType: 'Device' });
        await expect(
          repo.createResource(makeProvenance(profile, createReference(device), practitioner))
        ).rejects.toThrow("Incorrect number of values provided for slice 'device'");
      }));

    test.each(['current', 'historical'])('Checks caller access to the %s Device', async (version) =>
      withTestContext(async () => {
        const { repo } = await createTestProject({ withRepo: true });
        const { repo: other } = await createTestProject({ withRepo: true });
        const profile = await repo.createResource(
          makeProvenanceProfile('http://hl7.org/fhir/StructureDefinition/Device')
        );
        const practitioner = await repo.createResource<Practitioner>({ resourceType: 'Practitioner' });
        const local = await repo.createResource<Device>({ resourceType: 'Device' });
        const remote = await other.createResource<Device>({ resourceType: 'Device' });
        const reference = (device: Device): string =>
          version === 'current' ? `Device/${device.id}` : `Device/${device.id}/_history/${device.meta?.versionId}`;
        const write = (device: Device): Promise<Provenance> =>
          repo.createResource(makeProvenance(profile, { reference: reference(device) }, practitioner));

        await expect(write(local)).resolves.toMatchObject({
          agent: [expect.anything(), { who: { reference: reference(local) } }],
        });
        await expect(write(remote)).rejects.toThrow("Incorrect number of values provided for slice 'device'");
      })
    );

    test('Target profile not loaded matches nothing', async () =>
      withTestContext(async () => {
        const { repo } = await createTestProject({ withRepo: true });
        const deviceProfileUrl = 'urn:uuid:' + randomUUID();
        const profile = await repo.createResource(makeProvenanceProfile(deviceProfileUrl));
        const practitioner = await repo.createResource<Practitioner>({ resourceType: 'Practitioner' });
        const unclaimedDevice = await repo.createResource<Device>({ resourceType: 'Device', type: { text: 'AI' } });
        const claimed = await repo.createResource<Device>({
          resourceType: 'Device',
          meta: { profile: [deviceProfileUrl] },
        });

        // A target profile without a snapshot cannot be checked either, and does not abort validation
        const differentialOnly = await repo.createResource<StructureDefinition>({
          resourceType: 'StructureDefinition',
          url: 'urn:uuid:' + randomUUID(),
          name: 'DifferentialDevice',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Device',
          derivation: 'constraint',
          baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Device',
          differential: { element: [{ id: 'Device.type', path: 'Device.type', min: 1 }] },
        });
        const differentialProfile = await repo.createResource(makeProvenanceProfile(differentialOnly.url));
        await expect(
          repo.createResource(makeProvenance(differentialProfile, createReference(unclaimedDevice), practitioner))
        ).rejects.toThrow("Incorrect number of values provided for slice 'device'");

        // The claim in meta.profile cannot be checked without the StructureDefinition
        await expect(
          repo.createResource(makeProvenance(profile, createReference(claimed), practitioner))
        ).rejects.toThrow("Incorrect number of values provided for slice 'device'");
      }));
  });

  test('Project default profiles', async () =>
    withTestContext(async () => {
      const { repo } = await createTestProject({
        withRepo: true,
        project: {
          defaultProfile: [
            { resourceType: 'Observation', profile: ['http://hl7.org/fhir/StructureDefinition/vitalsigns'] },
          ],
        },
      });

      const observation: Observation = {
        resourceType: 'Observation',
        status: 'final',
        category: [
          { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs' }] },
        ],
        code: { text: 'Strep test' },
        effectiveDateTime: '2024-02-13T14:34:56Z',
        valueBoolean: true,
      };

      await expect(repo.getSystemRepo().createResource(observation)).resolves.toBeDefined();
      await expect(repo.createResource(observation)).rejects.toThrow('Missing required property (Observation.subject)');

      observation.subject = { identifier: { value: randomUUID() } };
      await expect(repo.createResource(observation)).resolves.toMatchObject({
        meta: expect.objectContaining({
          profile: ['http://hl7.org/fhir/StructureDefinition/vitalsigns'],
        }),
      });
    }));
});
