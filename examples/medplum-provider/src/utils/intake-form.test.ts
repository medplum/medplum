// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Questionnaire, QuestionnaireResponse, QuestionnaireResponseItemAnswer } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type * as IntakeUtils from './intake-utils';

const mockAnswers = {
  'first-name': { valueString: 'Jamie' },
  'last-name': { valueString: 'Doe' },
  dob: { valueDate: '1990-01-01' },
  phone: { valueString: '555-5555' },
  ssn: { valueString: '123-45-6789' },
  street: { valueString: '1 Main St' },
  city: { valueString: 'Springfield' },
  state: { valueCoding: { code: 'CA' } },
  zip: { valueString: '90210' },
  'languages-spoken': { valueCoding: { code: 'en' } },
  'preferred-language': { valueCoding: { code: 'en' } },
  race: { valueCoding: { code: 'race-code', display: 'Race' } },
  ethnicity: { valueCoding: { code: 'eth-code', display: 'Ethnicity' } },
  'veteran-status': { valueBoolean: true },
  'consent-for-treatment-signature': { valueBoolean: true },
  'consent-for-treatment-date': { valueDate: '2024-01-01' },
  'agreement-to-pay-for-treatment-help': { valueBoolean: true },
  'agreement-to-pay-for-treatment-date': { valueDate: '2024-01-02' },
  'notice-of-privacy-practices-signature': { valueBoolean: true },
  'notice-of-privacy-practices-date': { valueDate: '2024-01-03' },
  'acknowledgement-for-advance-directives-signature': { valueBoolean: true },
  'acknowledgement-for-advance-directives-date': { valueDate: '2024-01-04' },
  'preferred-pharmacy-reference': { valueReference: { reference: 'Organization/pharmacy-1' } },
} satisfies Record<string, QuestionnaireResponseItemAnswer>;

const questionnaire: Questionnaire = {
  resourceType: 'Questionnaire',
  status: 'active',
  item: [
    {
      linkId: 'coverage-information',
      type: 'group',
      repeats: true,
      item: [
        { linkId: 'insurance-provider', type: 'reference' },
        { linkId: 'subscriber-id', type: 'string' },
        { linkId: 'relationship-to-subscriber', type: 'choice' },
      ],
    },
    { linkId: 'allergies', type: 'group', item: [{ linkId: 'allergy-substance', type: 'choice' }] },
  ],
};

const coverage = {
  'insurance-provider': { valueReference: { reference: 'Organization/org-1' } },
  'relationship-to-subscriber': { valueCoding: { code: 'self' } },
};

const mockIntakeUtils = vi.hoisted(() => ({
  addAllergy: vi.fn(),
  addCondition: vi.fn(),
  addConsent: vi.fn(),
  addCoverage: vi.fn(),
  addExtension: vi.fn(),
  addFamilyMemberHistory: vi.fn(),
  addImmunization: vi.fn(),
  addLanguage: vi.fn(),
  addMedication: vi.fn(),
  addPharmacy: vi.fn(),
  consentCategoryMapping: {
    med: { coding: [] },
    pay: { coding: [] },
    nopp: { coding: [] },
    acd: { coding: [] },
  },
  consentPolicyRuleMapping: {
    cric: { coding: [] },
    hipaaSelfPay: { coding: [] },
    hipaaNpp: { coding: [] },
    adr: { coding: [] },
  },
  consentScopeMapping: {
    treatment: { coding: [] },
    patientPrivacy: { coding: [] },
    adr: { coding: [] },
  },
  convertDateToDateTime: vi.fn((date?: string) => (date ? `${date}T00:00:00Z` : undefined)),
  extensionURLMapping: {
    race: 'race-url',
    ethnicity: 'ethnicity-url',
    veteran: 'veteran-url',
  },
  getHumanName: vi.fn(() => ({ given: ['Jamie'], family: 'Doe' })),
  getPatientAddress: vi.fn(() => ({ line: ['1 Main St'] })),
  observationCategoryMapping: {
    socialHistory: { coding: [] },
    sdoh: { coding: [] },
  },
  observationCodeMapping: {
    sexualOrientation: { coding: [] },
    housingStatus: { coding: [] },
    educationLevel: { coding: [] },
    smokingStatus: { coding: [] },
    pregnancyStatus: { coding: [] },
    estimatedDeliveryDate: { coding: [] },
  },
  PROFILE_URLS: {
    Patient: 'patient-profile',
    ObservationSexualOrientation: 'obs-profile',
  },
  upsertObservation: vi.fn(),
}));

vi.mock('./intake-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof IntakeUtils>()),
  ...mockIntakeUtils,
}));

import { onboardPatient } from './intake-form';

describe('onboardPatient', () => {
  let medplum: MockClient;

  beforeEach(() => {
    medplum = new MockClient();
    vi.clearAllMocks();
  });

  test('creates patient and invokes onboarding helpers', async () => {
    const createSpy = vi.spyOn(medplum, 'createResource').mockImplementation(async (resource: any) => {
      if (resource.resourceType === 'Patient') {
        return { ...resource, id: 'patient-1' };
      }
      return resource;
    });

    const response = buildResponseFromAnswers(mockAnswers);
    response.item?.push(
      {
        linkId: 'coverage-information',
        item: buildResponseFromAnswers({ ...coverage, 'subscriber-id': { valueString: 'sub-1' } }).item,
      },
      { linkId: 'allergies', item: [{ linkId: 'allergy-substance', answer: [{ valueCoding: { code: 'peanut' } }] }] }
    );

    const patient = await onboardPatient(medplum, questionnaire, response);

    expect(patient.id).toBe('patient-1');
    expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ resourceType: 'Patient' }));
    expect(mockIntakeUtils.addExtension).toHaveBeenCalledWith(
      expect.objectContaining({}),
      'race-url',
      'valueCoding',
      mockAnswers['race'],
      'ombCategory'
    );
    expect(mockIntakeUtils.addLanguage).toHaveBeenCalledTimes(2);
    expect(mockIntakeUtils.addCoverage).toHaveBeenCalledWith(medplum, patient, {
      payor: { reference: 'Organization/org-1' },
      subscriberId: 'sub-1',
      relationshipToSubscriber: { code: 'self' },
    });
    expect(mockIntakeUtils.addAllergy).toHaveBeenCalled();
    expect(mockIntakeUtils.addConsent).toHaveBeenCalled();
    expect(mockIntakeUtils.addPharmacy).toHaveBeenCalled();
  });

  test('does not create resources when generated Patient contains an invalid birth date', async () => {
    const createSpy = vi.spyOn(medplum, 'createResource');
    const response = buildResponseFromAnswers({ ...mockAnswers, dob: { valueDate: 'invalid-date' } });

    await expect(onboardPatient(medplum, questionnaire, response)).rejects.toThrow('Patient.birthDate');
    expect(createSpy).not.toHaveBeenCalled();
  });

  test('checks every coverage group before writing any resources', async () => {
    const createSpy = vi.spyOn(medplum, 'createResource');
    const upsertSpy = vi.spyOn(medplum, 'upsertResource');
    const response = buildResponseFromAnswers(mockAnswers);
    response.item?.push(
      {
        linkId: 'coverage-information',
        item: buildResponseFromAnswers({ ...coverage, 'subscriber-id': { valueString: 'sub-1' } }).item,
      },
      { linkId: 'coverage-information', item: buildResponseFromAnswers(coverage).item }
    );
    await expect(onboardPatient(medplum, questionnaire, response)).rejects.toThrow('Coverage requires');
    expect(createSpy).not.toHaveBeenCalled();
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  test.each([
    'estimated-delivery-date',
    'consent-for-treatment-date',
    'agreement-to-pay-for-treatment-date',
    'notice-of-privacy-practices-date',
    'acknowledgement-for-advance-directives-date',
  ])('does not write resources if conversion of %s fails', async (linkId) => {
    const createSpy = vi.spyOn(medplum, 'createResource');
    const upsertSpy = vi.spyOn(medplum, 'upsertResource');
    const response = buildResponseFromAnswers({ ...mockAnswers, [linkId]: { valueDate: '2024-06-01' } });
    await mockIntakeUtils.convertDateToDateTime.withImplementation(
      (date) => {
        if (date === '2024-06-01') {
          throw new Error('Invalid date value');
        }
        return date;
      },
      async () => {
        await expect(onboardPatient(medplum, questionnaire, response)).rejects.toThrow('Invalid date value');
      }
    );
    expect(createSpy).not.toHaveBeenCalled();
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  test('does not create patient when QuestionnaireResponse contains an empty non-primitive answer', async () => {
    const createSpy = vi.spyOn(medplum, 'createResource');

    const baseResponse = buildResponseFromAnswers(mockAnswers);
    const invalidResponse: QuestionnaireResponse = {
      ...baseResponse,
      item: [
        ...(baseResponse.item ?? []),
        {
          linkId: 'coverage-information',
          item: [
            {
              linkId: 'relationship-to-subscriber',
              answer: [{}],
            },
          ],
        },
      ],
    };

    await expect(onboardPatient(medplum, questionnaire, invalidResponse)).rejects.toThrow(
      'Invalid empty non-primitive value'
    );
    expect(createSpy).not.toHaveBeenCalled();
  });
});

function buildResponseFromAnswers(answers: Record<string, QuestionnaireResponseItemAnswer>): QuestionnaireResponse {
  return {
    resourceType: 'QuestionnaireResponse',
    status: 'completed',
    item: Object.entries(answers).map(([linkId, answer]) => ({
      linkId,
      answer: [answer],
    })),
  };
}
