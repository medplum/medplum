// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  OperationOutcomeError,
  badRequest,
  capitalize,
  flatMapFilter,
  isEmpty,
  isResource,
  isResourceType,
  isTypedValue,
  tryGetDataType,
  validateResource,
} from '@medplum/core';
import type { FhirRequest } from '@medplum/fhir-router';
import type {
  OperationDefinition,
  OperationDefinitionParameter,
  Parameters,
  ParametersParameter,
  ResourceType,
} from '@medplum/fhirtypes';
import type { Request } from 'express';
import { getLogger } from '../../../logger';
import { GLOBAL_SHARD_ID, isConfiguredShardId, isShardingEnabled } from '../../sharding';

export function parseParameters<T>(input: T | Parameters): T {
  if (input && typeof input === 'object' && 'resourceType' in input && input.resourceType === 'Parameters') {
    // Convert the parameters to input
    const parameters = input.parameter ?? [];
    return Object.fromEntries(parameters.map((p) => [p.name, p.valueString])) as T;
  } else {
    return input as T;
  }
}

/**
 * Parse an incoming Operation request and extract the defined input parameters into a dictionary object.
 *
 * @param operation - The Operation for which the request is intended.
 * @param req - The incoming request.
 * @returns A dictionary of parameter names to values.
 */
export function parseInputParameters<T>(operation: OperationDefinition, req: Request | FhirRequest): T {
  if (!operation.parameter) {
    return {} as T;
  }
  const inputParameters = operation.parameter.filter((p) => p.use === 'in');

  // If the request is a GET request, use the query parameters
  // Otherwise, use the body, which a batch entry without a resource leaves undefined
  const input = req.method === 'GET' ? parseQueryString(req.query, inputParameters) : (req.body ?? {});

  if (isResourceInputParam(inputParameters, input)) {
    const param = inputParameters[0];
    return { [param.name]: validateInputParam(param, input) } as T;
  }

  if (input.resourceType === 'Parameters') {
    if (!input.parameter) {
      return {} as T;
    }
    validateResource(input as Parameters, { logger: getLogger() });
    return parseParametersFromDefinitions(inputParameters, input.parameter) as T;
  } else {
    return Object.fromEntries(
      inputParameters.map((param) => [param.name, validateInputParam(param, input[param.name])])
    ) as T;
  }
}

function isResourceInputParam(inputParameters: OperationDefinitionParameter[], input: unknown): boolean {
  if (!isResource(input) || input.resourceType === 'Parameters' || inputParameters.length !== 1) {
    return false;
  }

  const paramType = inputParameters[0].type;
  return paramType === 'Resource' || (!!paramType && isResource(input, paramType as ResourceType));
}

function parseQueryString(
  query: Record<string, unknown> | undefined,
  inputParams: OperationDefinitionParameter[]
): Record<string, unknown> {
  const parsed = Object.create(null);
  if (!query) {
    return parsed;
  }

  for (const param of inputParams) {
    const value = query[param.name];
    if (!value) {
      continue;
    }
    if (param.part || param.type?.match(/^[A-Z]/)) {
      // Query parameters cannot contain complex types
      throw new OperationOutcomeError(
        badRequest(`Complex parameter ${param.name} (${param.type}) cannot be passed via query string`)
      );
    }

    parsed[param.name] = Array.isArray(value)
      ? value.map((v) => parseStringifiedParameter(v, param))
      : parseStringifiedParameter(value, param);
  }
  return parsed;
}

function parseStringifiedParameter(
  value: unknown,
  param: OperationDefinitionParameter
): number | boolean | string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  switch (param.type) {
    case 'integer':
    case 'positiveInt':
    case 'unsignedInt':
      {
        const n = Number.parseInt(value, 10);
        if (!Number.isNaN(n)) {
          return n;
        }
      }
      break;
    case 'decimal':
      {
        const n = Number.parseFloat(value);
        if (!Number.isNaN(n)) {
          return n;
        }
      }
      break;
    case 'boolean':
      if (value === 'true') {
        return true;
      } else if (value === 'false') {
        return false;
      }
      break;
    default:
      return value;
  }

  throw new OperationOutcomeError(
    badRequest(`Invalid value '${value}' provided for ${param.type} parameter '${param.name}'`)
  );
}

function validateInputParam(param: OperationDefinitionParameter, value: unknown): unknown {
  // Check parameter cardinality (min and max)
  const min = param.min ?? 0;
  const maxStr = param.max ?? '1';
  const max = maxStr === '*' ? Number.POSITIVE_INFINITY : Number.parseInt(maxStr, 10);
  if (Array.isArray(value)) {
    if (value.length < min || value.length > max) {
      throw new OperationOutcomeError(
        badRequest(
          `Expected ${min === max ? maxStr : min + '..' + maxStr} value(s) for input parameter ${param.name}, but ${
            value.length
          } provided`
        )
      );
    }
  } else if (min > 0 && isEmpty(value)) {
    throw new OperationOutcomeError(
      badRequest(`Expected at least ${min} value(s) for required input parameter '${param.name}'`)
    );
  }

  return Array.isArray(value) && max === 1 ? value[0] : value;
}

export function parseParametersFromDefinitions(
  params: OperationDefinitionParameter[],
  inputParameters: ParametersParameter[]
): Record<string, unknown> {
  const parsed: Record<string, unknown> = Object.create(null);
  for (const param of params) {
    // FHIR spec-compliant case: Parameters resource e.g.
    // { resourceType: 'Parameters', parameter: [{ name: 'message', valueString: 'Hello!' }] }
    // except for Resource parameters, where the value is a whole resource.
    const inParams = inputParameters.filter((p) => p.name === param.name);
    let value: unknown;
    if (param.part?.length) {
      value = inParams.map((input) => parseParametersFromDefinitions(param.part as [], input.part ?? []));
    } else {
      value = inParams?.map((v) => {
        const paramType = param.type ?? 'string';
        if (paramType === 'Resource' || isResourceType(paramType)) {
          return v.resource;
        } else if (paramType === 'Any') {
          // Parse as TypedValue
          for (const key of Object.keys(v)) {
            if (key.startsWith('value')) {
              const str = key.substring(5);
              const dataType = tryGetDataType(str) ?? tryGetDataType(key[5].toLowerCase() + key.substring(6));
              return { type: dataType?.name ?? str, value: v[key as keyof ParametersParameter] };
            }
          }
          return undefined;
        } else {
          return v[('value' + capitalize(paramType)) as keyof ParametersParameter];
        }
      });
    }
    parsed[param.name] = validateInputParam(param, value);
  }

  return parsed;
}

export function buildOutputParameters(operation: OperationDefinition, output: object | undefined): Parameters {
  const outputParameters = operation.parameter?.filter((p) => p.use === 'out');
  const param1 = outputParameters?.[0];
  if (outputParameters?.length === 1 && param1?.name === 'return') {
    if (!isResource(output, param1.type as ResourceType | undefined)) {
      throw new Error(`Expected ${param1.type ?? 'Resource'} output, but got unexpected ${typeof output}`);
    }
    // Send Resource as output directly, instead of using Parameters format
    return output as any;
  }
  const response: Parameters = {
    resourceType: 'Parameters',
  };
  if (!outputParameters?.length) {
    // Send empty Parameters as response
    return response;
  }

  response.parameter = [];
  for (const param of outputParameters) {
    const key = param.name ?? '';
    const value = (output as Record<string, unknown> | undefined)?.[key];
    checkMinMax(param, value);
    if (isEmpty(value)) {
      continue;
    }

    if (Array.isArray(value)) {
      for (const val of value.map((v) => makeParameter(param, v))) {
        if (val) {
          response.parameter.push(val);
        }
      }
    } else {
      const val = makeParameter(param, value);
      if (val) {
        response.parameter.push(val);
      }
    }
  }

  validateResource(response, { logger: getLogger() });
  return response;
}

function checkMinMax(param: OperationDefinitionParameter, value: unknown): void {
  const count = Array.isArray(value) ? value.length : +(value !== undefined);
  if (param.min && param.min > 0 && count < param.min) {
    throw new Error(`Expected ${param.min} or more values for output parameter '${param.name}', got ${count}`);
  } else if (param.max && param.max !== '*' && count > Number.parseInt(param.max, 10)) {
    throw new Error(`Expected at most ${param.max} values for output parameter '${param.name}', got ${count}`);
  }
}

function makeParameter(param: OperationDefinitionParameter, value: unknown): ParametersParameter | undefined {
  if (param.part && value && typeof value === 'object') {
    // Handle nested parameters by flattening dictionary object value
    const parts: ParametersParameter[] = [];
    for (const part of param.part) {
      const nestedValue = (value as Record<string, unknown>)[part.name ?? ''];
      checkMinMax(part, nestedValue);
      if (isEmpty(nestedValue)) {
        continue;
      }
      if (Array.isArray(nestedValue)) {
        for (const val of nestedValue.map((v) => makeParameter(part, v))) {
          if (val) {
            parts.push(val);
          }
        }
      } else {
        const nestedParam = makeParameter(part, nestedValue);
        if (nestedParam) {
          parts.push(nestedParam);
        }
      }
    }

    return { name: param.name, part: parts };
  }

  const type = getParameterType(param);
  if (type?.length === 1) {
    return { name: param.name, ['value' + capitalize(type[0])]: value };
  } else if (isTypedValue(value) && value.value !== undefined) {
    if (type?.length && !type.includes(value.type)) {
      throw new Error(
        `Expected value of type ${type.join(' | ')} for output parameter ${param.name}, got ${value.type}`
      );
    }
    return { name: param.name, ['value' + capitalize(value.type)]: value.value };
  }
  return undefined;
}

function getParameterType(param: OperationDefinitionParameter): string[] | undefined {
  if (param.type && param.type !== 'Element') {
    return [param.type];
  }
  return flatMapFilter(param.extension, (e) =>
    e.url === 'http://hl7.org/fhir/StructureDefinition/operationdefinition-allowed-type'
      ? (e.valueUri as string)
      : undefined
  );
}

/**
 * Clamps a value between minimum and maximum values.
 * @param min - The minimum value.
 * @param n - The value to be clamped.
 * @param max - The maximum value.
 * @returns - The value, constrained to be at least min and at most max.
 */
export function clamp(min: number, n: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

export function makeOperationDefinitionParameter(
  use: 'in' | 'out',
  name: string,
  type: string | undefined,
  min: number,
  max: string,
  part?: OperationDefinitionParameter[]
): OperationDefinitionParameter {
  return {
    use,
    name,
    type,
    min,
    max,
    part,
  };
}

export function getShardIdParam(params: { shardId?: string }): string {
  if (!params.shardId) {
    if (isShardingEnabled()) {
      throw new OperationOutcomeError(badRequest('shardId is required'));
    }
    return GLOBAL_SHARD_ID;
  }
  if (!isConfiguredShardId(params.shardId)) {
    throw new OperationOutcomeError(badRequest(`Unknown shardId: ${params.shardId}`));
  }
  return params.shardId;
}
