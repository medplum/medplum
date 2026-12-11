// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Composition, Patient } from '@medplum/fhirtypes';
import { convertCcdaToFhir } from './ccda-to-fhir';
import { convertXmlToCcda } from './xml';

function convert(patientXml: string, bodyXml = ''): ReturnType<typeof convertCcdaToFhir> {
  return convertCcdaToFhir(
    convertXmlToCcda(`<ClinicalDocument xmlns="urn:hl7-org:v3" xmlns:sdtc="urn:hl7-org:sdtc">
  <recordTarget><patientRole><patient>${patientXml}</patient></patientRole></recordTarget>
  <component><structuredBody>${bodyXml}</structuredBody></component>
</ClinicalDocument>`)
  );
}

test('additional OMB race categories in sdtc:raceCode map to ombCategory', () => {
  const bundle = convert(`
    <raceCode code="2106-3" codeSystem="2.16.840.1.113883.6.238" displayName="White"/>
    <sdtc:raceCode code="2054-5" codeSystem="2.16.840.1.113883.6.238" displayName="Black or African American"/>
    <sdtc:raceCode code="2108-9" codeSystem="2.16.840.1.113883.6.238" displayName="European"/>`);
  const patient = bundle.entry?.find((e) => e.resource?.resourceType === 'Patient')?.resource as Patient;
  const race = patient.extension?.[0]?.extension?.map((e) => [e.url, e.valueCoding?.code]);
  expect(race).toEqual([
    ['ombCategory', '2106-3'],
    ['ombCategory', '2054-5'],
    ['detailed', '2108-9'],
  ]);
});

test('a component without a section is skipped', () => {
  const bundle = convert(
    '',
    `<component nullFlavor="NI"/>
    <component><section><title>Notes</title></section></component>`
  );
  const composition = bundle.entry?.find((e) => e.resource?.resourceType === 'Composition')?.resource as Composition;
  expect(composition.section?.map((s) => s.title)).toEqual(['Notes']);
});
