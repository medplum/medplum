// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  createStructureIssue,
  normalizeErrorString,
  OperationOutcomeError,
  tryGetDataType,
  validateTypedValue,
} from '@medplum/core';
import type { OperationOutcomeIssue } from '@medplum/fhirtypes';
import { XMLValidator } from 'fast-xml-parser';
import { parseCcdaXml } from './parse';

const MAX_ISSUES = 100;
const CLINICAL_DOCUMENT = 'http://hl7.org/cda/stds/core/StructureDefinition/ClinicalDocument';

/**
 * Validates C-CDA XML against the HL7 CDA R2 logical model: well-formed XML, then CDA structure, cardinality,
 * `xsi:type`, and data type formats. C-CDA template conformance statements are not checked.
 *
 * Requires the CDA logical model, which is distributed in `@medplum/definitions`:
 *
 * ```ts
 * indexStructureDefinitionBundle(readJson('fhir/cda/hl7.cda.uv.core-2.0.0-sd.json'));
 * ```
 *
 * Issue locations are FHIRPath expressions on the CDA logical model, e.g. "ClinicalDocument.effectiveTime.value".
 * @param xml - The C-CDA XML.
 * @returns The validation issues. Unlike `validateResource`, errors are returned, not thrown.
 */
export function validateCcda(xml: string): OperationOutcomeIssue[] {
  if (!tryGetDataType(CLINICAL_DOCUMENT)) {
    throw new Error(
      'CDA definitions not loaded; index fhir/cda/hl7.cda.uv.core-2.0.0-sd.json from @medplum/definitions'
    );
  }

  const syntax = XMLValidator.validate(xml);
  if (syntax !== true) {
    const { msg, line, col } = syntax.err;
    return [createStructureIssue('ClinicalDocument', `${msg} (line ${line}, column ${col})`)];
  }

  let document;
  try {
    // Keep repeated single elements, so that validation reports them
    document = parseCcdaXml(xml, true);
  } catch (err) {
    // Parser limits, e.g. "Maximum nested tags exceeded"
    return [createStructureIssue('ClinicalDocument', normalizeErrorString(err))];
  }
  if (!document) {
    return [createStructureIssue('ClinicalDocument', 'Root element must be ClinicalDocument')];
  }

  let issues: OperationOutcomeIssue[];
  try {
    issues = validateTypedValue({ type: CLINICAL_DOCUMENT, value: document });
  } catch (err) {
    if (!(err instanceof OperationOutcomeError)) {
      throw err;
    }
    issues = err.outcome.issue;
  }

  // A small invalid document can produce many issues; the first ones are enough to act on
  if (issues.length > MAX_ISSUES) {
    issues = issues.slice(0, MAX_ISSUES);
    issues.push({
      severity: 'information',
      code: 'too-costly',
      details: { text: `Stopped after ${MAX_ISSUES} issues` },
    });
  }
  return issues;
}
