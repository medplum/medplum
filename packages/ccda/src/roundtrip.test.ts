// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { stringify, UCUM } from '@medplum/core';
import type { AllergyIntolerance, Bundle, Observation, Procedure, Resource } from '@medplum/fhirtypes';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { convertCcdaToFhir } from './ccda-to-fhir';
import { convertFhirToCcda } from './fhir-to-ccda/convert';
import {
  OID_LOINC_CODE_SYSTEM,
  OID_RESULT_OBSERVATION,
  OID_RESULTS_SECTION_ENTRIES_REQUIRED,
  OID_VITAL_SIGNS_OBSERVATION,
} from './oids';
import type { Ccda } from './types';
import { convertCcdaToXml, convertXmlToCcda } from './xml';

const testDataFolder = resolve(__dirname, '../testdata');
const testData = [
  'MinimalPassingValidator',
  'Patient',
  'Participants',
  'AllergyToEgg',
  'MedicationAtBedtime',
  'ProblemPneumonia',
  'ImmunizationInfluenza',
  'VitalSignsGrowthCharts',
  'VitalSignsMetricUnits',
  'SmokingStatus',
  'PlanOfTreatmentCarePlan',
  'PlanOfTreatmentCarePlanGoals',
  // 'HealthConcerns',
  'ProcedureSectionActEntry',
  'ProcedureSectionObservationEntry',
  'ProcedureSectionProcedureEntry',
  // 'EncounterHospitalDischarge',
  'MedicationRouteCodeSingleTranslation',
];

describe('convertCcdaToFhir', () => {
  test.skip('generateCleanCcda', () => {
    const name = 'MinimalPassingValidator';
    const ccda = convertXmlToCcda(readFileSync(join(testDataFolder, `${name}.xml`), 'utf8'));
    writeFileSync(join(testDataFolder, `${name}.clean.xml`), convertCcdaToXml(ccda));
  });

  test.each(testData)('should convert %s CCDA to FHIR', (name) => {
    const ccda = convertXmlToCcda(readFileSync(join(testDataFolder, `${name}.xml`), 'utf8'));
    const bundle = normalizeFhir(convertCcdaToFhir(ccda));

    if (!existsSync(join(testDataFolder, `${name}.json`))) {
      writeFileSync(join(testDataFolder, `${name}.json`), stringify(bundle, true));
    }

    const expected = JSON.parse(readFileSync(join(testDataFolder, `${name}.json`), 'utf8'));
    expect(bundle).toEqual(expected);
  });

  test.each([
    [OID_RESULT_OBSERVATION, 'completed', 'final'],
    [OID_RESULT_OBSERVATION, 'active', 'registered'],
    [OID_RESULT_OBSERVATION, 'aborted', 'cancelled'],
    [OID_RESULT_OBSERVATION, 'cancelled', 'cancelled'],
    [OID_RESULT_OBSERVATION, 'held', 'registered'],
    [OID_RESULT_OBSERVATION, 'suspended', 'registered'],
    [OID_RESULT_OBSERVATION, 'unexpected', 'final'],
    [OID_RESULT_OBSERVATION, undefined, 'final'],
    [OID_VITAL_SIGNS_OBSERVATION, 'active', 'final'],
  ])('should import observation template %s with status %s as %s', (templateId, status, expected) => {
    const observation = importObservation(templateId, status ? `<statusCode code="${status}"/>` : '');
    expect(observation).toMatchObject({ status: expected });
  });

  const flag = (code: string): string => `<interpretationCode code="${code}" codeSystem="2.16.840.1.113883.5.83"/>`;
  const system = 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation';

  test.each(['N', 'H', 'L', 'HH', 'LL'])('imports result interpretation %s', (code) => {
    const observation = importObservation(OID_RESULT_OBSERVATION, flag(code));
    expect(observation.interpretation).toEqual([{ coding: [{ system, code }] }]);
  });

  describe.each([OID_RESULT_OBSERVATION, OID_VITAL_SIGNS_OBSERVATION])('template %s', (templateId) => {
    test('preserves interpretations in document order', () => {
      const observation = importObservation(templateId, flag('H') + flag('HH'));
      expect(observation.interpretation).toEqual([
        { coding: [{ system, code: 'H' }] },
        { coding: [{ system, code: 'HH' }] },
      ]);
    });

    test('omits interpretation when no flag is present', () => {
      expect(importObservation(templateId, '').interpretation).toBeUndefined();
    });

    test('ignores interpretation codes on reference ranges', () => {
      const range = `<referenceRange><observationRange>${flag('N')}</observationRange></referenceRange>`;
      expect(importObservation(templateId, range).interpretation).toBeUndefined();
    });
  });

  function importObservation(templateId: string, elements: string): Observation {
    const xml = `<ClinicalDocument xmlns="urn:hl7-org:v3">
      <recordTarget><patientRole><patient><name><given>Test</given></name></patient></patientRole></recordTarget>
      <component><structuredBody><component><section>
        <templateId root="${OID_RESULTS_SECTION_ENTRIES_REQUIRED}"/>
        <entry>
          <observation classCode="OBS" moodCode="EVN">
            <templateId root="1.2.3"/>
            <templateId root="${templateId}" extension="2015-08-01"/>
            <code code="5803-2" codeSystem="${OID_LOINC_CODE_SYSTEM}"/>
            ${elements}
          </observation>
        </entry>
      </section></component></structuredBody></component>
    </ClinicalDocument>`;

    const bundle = convertCcdaToFhir(convertXmlToCcda(xml));
    for (const { resource } of bundle.entry ?? []) {
      if (resource?.resourceType === 'Observation') {
        return resource;
      }
    }
    throw new Error('Missing observation');
  }

  test.each([
    ['<value xsi:type="REAL" value="1.1"/>', { value: 1.1 }],
    ['<value xsi:type="REAL" value="7.4" unit="[pH]"/>', { value: 7.4, unit: '[pH]', system: UCUM, code: '[pH]' }],
    ['<value xsi:type="REAL" nullFlavor="UNK"/>', undefined],
  ])('should import observation value %s', (valueXml, expected) => {
    const xml = `<ClinicalDocument xmlns="urn:hl7-org:v3" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
      <recordTarget><patientRole><patient><name><given>Test</given></name></patient></patientRole></recordTarget>
      <component><structuredBody><component><section>
        <templateId root="${OID_RESULTS_SECTION_ENTRIES_REQUIRED}"/>
        <entry>
          <observation classCode="OBS" moodCode="EVN">
            <templateId root="${OID_RESULT_OBSERVATION}" extension="2015-08-01"/>
            <code code="6301-6" codeSystem="${OID_LOINC_CODE_SYSTEM}"/>
            ${valueXml}
          </observation>
        </entry>
      </section></component></structuredBody></component>
    </ClinicalDocument>`;

    const bundle = convertCcdaToFhir(convertXmlToCcda(xml));
    const observation = bundle.entry?.find((e) => e.resource?.resourceType === 'Observation')?.resource as Observation;
    expect(observation.valueQuantity).toEqual(expected);
  });

  test('unrecognized act element', () => {
    // Start with a valid CCDA XML file
    const ccda = convertXmlToCcda(readFileSync(join(testDataFolder, 'ProcedureSectionActEntry.xml'), 'utf8'));

    // Change the section template ID to an unrecognized value
    (ccda as any).component.structuredBody.component[0].section[0].templateId[0]['@_root'] = '9.9.9999';

    // By default, this should throw an error
    expect(() => convertCcdaToFhir(ccda)).toThrow('Unhandled act templateId: 9.9.9999');

    // Or we can ignore it
    const bundle = convertCcdaToFhir(ccda, { ignoreUnsupportedSections: true });
    expect(bundle).toBeDefined();
  });

  test('unrecognized substanceAdministration element', () => {
    // Start with a valid CCDA XML file
    const ccda = convertXmlToCcda(readFileSync(join(testDataFolder, 'MedicationAtBedtime.xml'), 'utf8'));

    // Change the section template ID to an unrecognized value
    (ccda as any).component.structuredBody.component[0].section[0].templateId[0]['@_root'] = '9.9.9999';

    // By default, this should throw an error
    expect(() => convertCcdaToFhir(ccda)).toThrow('Unhandled substance administration templateId: 9.9.9999');

    // Or we can ignore it
    const bundle = convertCcdaToFhir(ccda, { ignoreUnsupportedSections: true });
    expect(bundle).toBeDefined();
  });

  test.each([
    ['completed', 'true', 'not-done'],
    ['completed', 'false', 'completed'],
    ['completed', undefined, 'completed'],
    ['nullified', 'true', 'entered-in-error'],
  ])('maps a %s immunization with negationInd=%s to %s', (statusCode, negationInd, status) => {
    const xml = readFileSync(join(testDataFolder, 'ImmunizationInfluenza.xml'), 'utf8')
      .replace('negationInd="false"', negationInd ? `negationInd="${negationInd}"` : '')
      .replace('<statusCode code="completed"', `<statusCode code="${statusCode}"`);
    const bundle = convertCcdaToFhir(convertXmlToCcda(xml));
    const immunization = bundle.entry?.find((e) => e.resource?.resourceType === 'Immunization')?.resource;
    expect(immunization).toMatchObject({
      status,
      vaccineCode: { coding: [{ system: 'http://hl7.org/fhir/sid/cvx', code: '88' }] },
      occurrenceDateTime: '2010-08-15',
    });
  });

  test.each([
    ['ProcedureSectionActEntry', 'cancelled', 'not-done'],
    ['ProcedureSectionActEntry', 'active', 'in-progress'],
    ['ProcedureSectionProcedureEntry', 'cancelled', 'not-done'],
    ['ProcedureSectionProcedureEntry', 'active', 'in-progress'],
  ])('maps %s statusCode %s to Procedure status %s', (name, ccdaStatus, fhirStatus) => {
    const xml = readFileSync(join(testDataFolder, `${name}.xml`), 'utf8').replace(
      '<statusCode code="completed" />',
      `<statusCode code="${ccdaStatus}" />`
    );
    const bundle = convertCcdaToFhir(convertXmlToCcda(xml));
    const procedure = bundle.entry?.find((e) => e.resource?.resourceType === 'Procedure')?.resource as Procedure;
    expect(procedure.status).toBe(fhirStatus);
  });
});

describe('convertFhirToCcda', () => {
  test('preserves multiple allergy reactions and their severities in order', () => {
    const bundle = JSON.parse(readFileSync(join(testDataFolder, 'AllergyToEgg.json'), 'utf8')) as Bundle;
    const allergy = bundle.entry?.find((e) => e.resource?.resourceType === 'AllergyIntolerance')
      ?.resource as AllergyIntolerance;
    allergy.reaction?.push({
      manifestation: [{ coding: [{ system: 'http://snomed.info/sct', code: '39579001', display: 'Anaphylaxis' }] }],
      severity: 'severe',
    });

    const xml = convertCcdaToXml(convertFhirToCcda(bundle));
    expect(xml.match(/typeCode="MFST"/g)).toHaveLength(2);

    const result = convertCcdaToFhir(convertXmlToCcda(xml));
    const imported = result.entry?.find((e) => e.resource?.resourceType === 'AllergyIntolerance')?.resource;
    expect(imported).toMatchObject({
      reaction: [
        { manifestation: [{ coding: [{ code: '247472004' }] }], severity: 'moderate' },
        { manifestation: [{ coding: [{ code: '39579001' }] }], severity: 'severe' },
      ],
    });
  });

  test.each(testData)('should convert %s FHIR to CCDA', (name) => {
    const bundle = JSON.parse(readFileSync(join(testDataFolder, `${name}.json`), 'utf8')) as Bundle;
    const result = normalizeCcda(convertFhirToCcda(bundle));
    const expected = convertXmlToCcda(readFileSync(join(testDataFolder, `${name}.xml`), 'utf8'));
    expect(result).toEqual(expected);
  });
});

function normalizeFhir<T extends Resource>(resource: T): T {
  // We need to remove all "empty" elements, such as empty strings and empty objects
  // This is because FHIR is very strict about what is allowed in the JSON
  return JSON.parse(stringify(resource)) as T;
}

function normalizeCcda(ccda: Ccda): Ccda {
  try {
    return convertXmlToCcda(convertCcdaToXml(ccda));
  } catch (err) {
    console.log(JSON.stringify(ccda, null, 2));
    throw err;
  }
}
