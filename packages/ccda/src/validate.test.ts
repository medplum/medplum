// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { indexStructureDefinitionBundle } from '@medplum/core';
import { readJson } from '@medplum/definitions';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { validateCcda } from './validate';
import { convertXmlToCcda } from './xml';

function readTestData(name: string): string {
  return readFileSync(resolve(import.meta.dirname, '../testdata', name), 'utf8');
}

function errors(xml: string): string[] {
  return validateCcda(xml)
    .filter((i) => i.severity === 'error')
    .map((i) => `${i.expression?.[0]}: ${i.details?.text}`);
}

const R11 = readTestData('170.315_b1_toc_amb_r11_sample1_v8.xml');
const R21 = readTestData('170.315_b1_toc_amb_ccd_r21_sample1_v13.xml');

describe('validateCcda', () => {
  test('Requires the CDA definitions', () => {
    expect(() => validateCcda(R21)).toThrow('CDA definitions not loaded');
  });

  describe('With CDA definitions', () => {
    beforeAll(() => {
      indexStructureDefinitionBundle(readJson('fhir/cda/hl7.cda.uv.core-2.0.0-sd.json'));
    });

    test('Valid documents', () => {
      expect(errors(R11)).toEqual([]);
      expect(errors(R21)).toEqual([]);
    });

    test('Malformed XML', () => {
      expect(errors(R21.replace('<title>', '<title><b>'))).toEqual([
        expect.stringMatching(/^ClinicalDocument: Expected closing tag 'b' .*\(line \d+, column \d+\)$/),
      ]);
    });

    test('Namespace prefixes', () => {
      // CDA under a prefix, and sdtc and xsi under other prefixes
      const xml = R21.replace(/<(\/?)(?![?!])([A-Za-z]+)/g, '<$1cda:$2')
        .replace('xmlns="urn:hl7-org:v3"', 'xmlns:cda="urn:hl7-org:v3"')
        .replace('xmlns:sdtc=', 'xmlns:ext=')
        .replace('<cda:raceCode code="2108-9"', '<ext:raceCode code="2108-9"')
        .replace(' xmlns="urn:hl7-org:sdtc"', '')
        .replaceAll('xsi:', 'xs:')
        .replace('xmlns:xsi=', 'xmlns:xs=');
      expect(xml).toContain('<cda:ClinicalDocument');
      expect(xml).toContain('<ext:raceCode');
      expect(errors(xml)).toEqual([]);
      expect(convertXmlToCcda(xml).recordTarget?.[0].patientRole?.patient?.['sdtc:raceCode']).toHaveLength(1);
    });

    test('Deeply nested XML', () => {
      const depth = 1000;
      const xml = R21.replace('<title>', '<title>' + '<b>'.repeat(depth)).replace(
        '</title>',
        '</b>'.repeat(depth) + '</title>'
      );
      expect(errors(xml)).toEqual(['ClinicalDocument: Maximum nested tags exceeded']);
    });

    test('Too many issues', () => {
      const unknown = Array.from({ length: 150 }, (_, i) => `<unknown${i}/>`).join('');
      const issues = validateCcda(R21.replace('</recordTarget>', unknown + '</recordTarget>'));
      expect(issues).toHaveLength(101);
      expect(issues[100]).toMatchObject({ severity: 'information', details: { text: 'Stopped after 100 issues' } });
    });

    test('Not a ClinicalDocument', () => {
      expect(errors('<Patient xmlns="urn:hl7-org:v3"/>')).toEqual([
        'ClinicalDocument: Root element must be ClinicalDocument',
      ]);
    });

    test('Structure and data type errors', () => {
      const xml = R11.replace(/<typeId\s+root="[^"]*"/, '<typeId')
        .replace(/<effectiveTime\s+value="20120806"\/>/, '<effectiveTime value="2012-08-06"/>')
        .replace('</recordTarget>', '<unknown/></recordTarget>');
      expect(errors(xml)).toEqual([
        'ClinicalDocument.typeId.root: Missing required property',
        'ClinicalDocument.effectiveTime.value: Invalid dateTime format',
        'ClinicalDocument.recordTarget[0].unknown: Invalid additional element "unknown"',
      ]);
    });

    test('Repeated single element', () => {
      const xml = R11.replace(
        /<effectiveTime\s+value="20120806"\/>/,
        '<effectiveTime value="20120806"/><effectiveTime value="20120807"/>'
      );
      expect(errors(xml)).toEqual(['ClinicalDocument.effectiveTime: Expected single value for property']);
      // The converter keeps the first occurrence
      expect(convertXmlToCcda(xml).effectiveTime).toEqual({ '@_value': '20120806' });
    });
  });
});
