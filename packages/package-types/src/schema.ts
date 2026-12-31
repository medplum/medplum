// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ErrorObject, ValidateFunction } from 'ajv';
import { Ajv } from 'ajv';
import schema from './manifest.schema.json';
import type { ValidationIssue } from './validate';

let validator: ValidateFunction | undefined;

/**
 * Checks a parsed manifest against `manifest.schema.json`: its fields, their types,
 * and their allowed values. What the values mean is for `validateManifestObject`.
 * @param manifest - The parsed manifest.
 * @returns One error per problem; empty when the manifest has the right shape.
 */
export function checkManifestSchema(manifest: unknown): ValidationIssue[] {
  validator ??= new Ajv({ allErrors: true }).compile(schema);
  if (validator(manifest)) {
    return [];
  }
  const issues: ValidationIssue[] = [];
  for (const error of validator.errors ?? []) {
    // `if` only says that a branch failed, and the branch reports its own errors.
    if (error.keyword !== 'if') {
      issues.push(toIssue(error));
    }
  }
  return issues;
}

function toIssue(error: ErrorObject): ValidationIssue {
  const path = toManifestPath(error.instancePath);
  const at = path || 'the manifest';
  switch (error.keyword) {
    case 'additionalProperties':
      return issue('field-unknown', `${at} has an unknown field "${error.params.additionalProperty}".`, path);
    case 'required':
      return issue('field-missing', `${at} is missing the required field "${error.params.missingProperty}".`, path);
    case 'enum':
      return issue('field-invalid', `${at} must be one of: ${error.params.allowedValues.join(', ')}.`, path);
    case 'const':
      return issue('field-invalid', `${at} must be ${JSON.stringify(error.params.allowedValue)}.`, path);
    case 'type':
      return issue('field-invalid', `${at} must be of type ${error.params.type}.`, path);
    case 'minLength':
      return issue('field-invalid', `${at} must not be empty.`, path);
    default:
      return issue('field-invalid', `${at} ${error.message}.`, path);
  }
}

function issue(code: string, message: string, path: string): ValidationIssue {
  return { severity: 'error', code, message, path: path || undefined };
}

// `/artifacts/impl/bots/0/file` as `artifacts.impl.bots[0].file`, the form every other issue uses.
function toManifestPath(pointer: string): string {
  let path = '';
  for (const part of pointer.split('/').slice(1)) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    path += /^\d+$/.test(key) ? `[${key}]` : `${path ? '.' : ''}${key}`;
  }
  return path;
}
