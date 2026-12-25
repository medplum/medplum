// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Bundle, Condition } from '@medplum/fhirtypes';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { convertCcdaToFhir } from './ccda-to-fhir';
import { convertFhirToCcda } from './fhir-to-ccda/convert';
import { convertCcdaToXml, convertXmlToCcda } from './xml';

const ICD10CM_SYSTEM = 'http://hl7.org/fhir/sid/icd-10-cm';
const ICD10CM_OID = '2.16.840.1.113883.6.90';
const ICD10CM_URN = `urn:oid:${ICD10CM_OID}`;
const SNOMED_SYSTEM = 'http://snomed.info/sct';
const UNMAPPED_OID = '1.2.840.10008.5.1.4.1.1.2';
const PROBLEM_XML = readFileSync(resolve(__dirname, '../testdata/ProblemPneumonia.xml'), 'utf8');

const ICD10CM_DISPLAY = 'Essential (primary) hypertension';

function problemXmlWithValue(valueXml: string): string {
  const xml = PROBLEM_XML.replace(/\s*<value xsi:type="CD" code="385093006"[\s\S]*?\/>/, `\n${valueXml}`);
  expect(xml).not.toBe(PROBLEM_XML);
  return xml;
}

function primaryValue(system: string): string {
  return `<value xsi:type="CD" code="I10" codeSystem="${system}" displayName="${ICD10CM_DISPLAY}"/>`;
}

function importProblem(xml: string): Bundle {
  return convertCcdaToFhir(convertXmlToCcda(xml));
}

function conditionOf(bundle: Bundle): Condition {
  for (const entry of bundle.entry ?? []) {
    if (entry.resource?.resourceType === 'Condition') {
      return entry.resource;
    }
  }
  throw new Error('Condition not found');
}

function exportProblem(bundle: Bundle): string {
  return convertCcdaToXml(convertFhirToCcda(bundle));
}

function getCodeTag(xml: string, tag: string, code: string): string {
  const match = xml.match(new RegExp(`<${tag}\\b[^>]*\\bcode="${code}"[^>]*>`));
  expect(match, `Expected <${tag}> with code ${code}`).not.toBeNull();
  return match?.[0] ?? '';
}

describe('ICD-10-CM code system', () => {
  test('imports a primary ICD-10-CM code with the canonical FHIR system URL', () => {
    const bundle = importProblem(problemXmlWithValue(primaryValue(ICD10CM_OID)));

    expect(conditionOf(bundle).code?.coding).toEqual([
      { system: ICD10CM_SYSTEM, code: 'I10', display: ICD10CM_DISPLAY },
    ]);
  });

  test('imports a translated ICD-10-CM code without replacing the SNOMED CT coding', () => {
    const translatedValue =
      `<value xsi:type="CD" code="385093006" codeSystem="2.16.840.1.113883.6.96" displayName="Community acquired pneumonia">` +
      `<translation code="I10" codeSystem="${ICD10CM_OID}" displayName="${ICD10CM_DISPLAY}"/>` +
      '</value>';
    const bundle = importProblem(problemXmlWithValue(translatedValue));

    expect(conditionOf(bundle).code?.coding).toEqual([
      { system: SNOMED_SYSTEM, code: '385093006', display: 'Community acquired pneumonia' },
      { system: ICD10CM_SYSTEM, code: 'I10', display: ICD10CM_DISPLAY },
    ]);
  });

  test.each([
    ['canonical FHIR URL', ICD10CM_SYSTEM],
    ['legacy urn:oid URL', ICD10CM_URN],
  ])('exports a primary ICD-10-CM code coded with the %s', (_label, system) => {
    const bundle = importProblem(problemXmlWithValue(primaryValue(ICD10CM_OID)));
    const condition = conditionOf(bundle);
    expect(condition.code?.coding?.[0]?.system).toBe(ICD10CM_SYSTEM);

    condition.code = {
      coding: [{ system, code: 'I10', display: ICD10CM_DISPLAY }],
      text: ICD10CM_DISPLAY,
    };

    const valueTag = getCodeTag(exportProblem(bundle), 'value', 'I10');
    expect(valueTag).toContain(`codeSystem="${ICD10CM_OID}"`);
    expect(valueTag).not.toContain('urn:oid:');
    expect(valueTag).not.toContain(ICD10CM_SYSTEM);
  });

  test.each([
    ['canonical FHIR URL', ICD10CM_SYSTEM],
    ['legacy urn:oid URL', ICD10CM_URN],
  ])('exports a translated ICD-10-CM code coded with the %s', (_label, system) => {
    const bundle = importProblem(PROBLEM_XML);
    const condition = conditionOf(bundle);
    condition.code = {
      coding: [
        { system: SNOMED_SYSTEM, code: '385093006', display: 'Community acquired pneumonia' },
        { system, code: 'I10', display: ICD10CM_DISPLAY },
      ],
      text: 'Community acquired pneumonia',
    };

    const xml = exportProblem(bundle);
    const valueTag = getCodeTag(xml, 'value', '385093006');
    expect(valueTag).toContain('codeSystem="2.16.840.1.113883.6.96"');

    const translationTag = getCodeTag(xml, 'translation', 'I10');
    expect(translationTag).toContain(`codeSystem="${ICD10CM_OID}"`);
    expect(translationTag).not.toContain('urn:oid:');
    expect(translationTag).not.toContain(ICD10CM_SYSTEM);
  });

  test('still round-trips an unmapped OID through a urn:oid coding system', () => {
    const bundle = importProblem(problemXmlWithValue(primaryValue(UNMAPPED_OID)));
    const condition = conditionOf(bundle);
    expect(condition.code?.coding).toEqual([
      { system: `urn:oid:${UNMAPPED_OID}`, code: 'I10', display: ICD10CM_DISPLAY },
    ]);

    const valueTag = getCodeTag(exportProblem(bundle), 'value', 'I10');
    expect(valueTag).toContain(`codeSystem="${UNMAPPED_OID}"`);
    expect(valueTag).not.toContain('urn:oid:');
  });
});
