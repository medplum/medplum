// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ContentType, DEFAULT_MAX_SEARCH_COUNT } from '@medplum/core';
import type { Request, Response } from 'express';
import type { JSONSchema4 } from 'json-schema';
import type {
  ComponentsObject,
  ContentObject,
  HeaderObject,
  OpenAPIObject,
  OperationObject,
  ParameterObject,
  PathsObject,
  ReferenceObject,
  ResponseObject,
  SchemaObject,
  TagObject,
} from 'openapi3-ts/oas31';
import { getConfig } from './config/loader';
import { getJsonSchemaDefinitions } from './fhir/jsonschema';
import { SMART_SCOPES_SUPPORTED } from './fhir/smart';

type OpenAPIObjectWithPaths = OpenAPIObject & { paths: PathsObject };
type SchemaMap = { [schema: string]: SchemaObject | ReferenceObject };

let cachedSpec: OpenAPIObjectWithPaths;

export function openApiHandler(_req: Request, res: Response): void {
  res.status(200).json(getSpec());
}

function getSpec(): OpenAPIObjectWithPaths {
  if (!cachedSpec) {
    cachedSpec = buildSpec();
  }
  return cachedSpec;
}

function buildSpec(): OpenAPIObjectWithPaths {
  const result = buildBaseSpec();
  const definitions = getJsonSchemaDefinitions();
  const resourceTypes: string[] = [];
  for (const [name, definition] of Object.entries(definitions)) {
    buildFhirType(result, name, definition);
    if (isResourceType(definition)) {
      resourceTypes.push(name);
    }
  }
  buildPaths(result, resourceTypes);
  return result;
}

/**
 * Builds the base structure of the OpenAPI specification.
 * See: https://swagger.io/specification/
 * @returns The OpenAPI specification.
 */
function buildBaseSpec(): OpenAPIObjectWithPaths {
  const config = getConfig();
  return {
    openapi: '3.1.0',
    info: {
      title: 'Medplum - OpenAPI 3.0',
      description:
        'Medplum OpenAPI 3.0 specification.  Learn more about Medplum at [https://www.medplum.com](https://www.medplum.com).',
      termsOfService: 'https://www.medplum.com/terms',
      contact: {
        email: 'hello@medplum.com',
      },
      license: {
        name: 'Apache 2.0',
        url: 'https://www.apache.org/licenses/LICENSE-2.0.html',
      },
      version: '1.0.5',
    },
    externalDocs: {
      description: 'Learn more about Medplum',
      url: 'https://www.medplum.com/',
    },
    servers: [
      {
        url: config.baseUrl,
      },
    ],
    // Each entry is an alternative; listing all schemes in one entry would require all of them at once.
    security: [{ BasicAuth: [] }, { BearerAuth: [] }, { OpenID: [] }, { OAuth2: [] }],
    tags: [],
    paths: {},
    components: {
      schemas: {},
      securitySchemes: {
        BasicAuth: {
          type: 'http',
          scheme: 'basic',
        },
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
        OpenID: {
          type: 'openIdConnect',
          openIdConnectUrl: config.baseUrl + '.well-known/openid-configuration',
        },
        OAuth2: {
          type: 'oauth2',
          description: 'SMART App Launch: https://www.medplum.com/docs/integration/smart-app-launch',
          flows: {
            authorizationCode: {
              authorizationUrl: config.authorizeUrl,
              tokenUrl: config.tokenUrl,
              refreshUrl: config.tokenUrl,
              scopes: buildOAuthScopes(),
            },
            clientCredentials: {
              tokenUrl: config.tokenUrl,
              refreshUrl: config.tokenUrl,
              scopes: buildOAuthScopes(),
            },
          },
        },
      },
    },
  };
}

function buildOAuthScopes(): Record<string, string> {
  return Object.fromEntries(SMART_SCOPES_SUPPORTED.map((scope) => [scope, scope]));
}

/**
 * Builds the OpenAPI specification details for a FHIR type.
 * @param result - The OpenAPI specification output.
 * @param typeName - The FHIR type name.
 * @param typeDefinition - The FHIR type definition.
 */
function buildFhirType(result: OpenAPIObject, typeName: string, typeDefinition: JSONSchema4): void {
  buildSchema(result, typeName, typeDefinition);
  if (isResourceType(typeDefinition)) {
    buildTags(result, typeName, typeDefinition);
  }
}

/**
 * Builds the schema for a FHIR type.
 * See: https://swagger.io/specification/#schema-object
 * @param result - The OpenAPI specification output.
 * @param typeName - The FHIR type name.
 * @param typeDefinition - The FHIR type definition.
 */
function buildSchema(result: OpenAPIObject, typeName: string, typeDefinition: JSONSchema4): void {
  ((result.components as ComponentsObject).schemas as SchemaMap)[typeName] = buildObjectSchema(typeDefinition);
}

/**
 * Converts a JSONSchema type definition to an OpenAPI type definition.
 * @param definition - The JSONSchema type definition.
 * @returns The OpenAPI type definition.
 */
function buildObjectSchema(definition: JSONSchema4): SchemaObject {
  const result = JSON.parse(JSON.stringify(definition, refReplacer)) as SchemaObject;
  const resourceTypeProperty = result.properties?.resourceType as any;
  if (resourceTypeProperty?.const) {
    delete resourceTypeProperty.const;
    resourceTypeProperty.type = 'string';
  }
  return result;
}

/**
 * Replaces JSONSchema references with OpenAPI references.
 * Can be used as 2nd parameter in JSON.stringify.
 * @param key - The JSON property key.
 * @param value - The JSON property value.
 * @returns The updated JSON property value.
 */
function refReplacer(key: string, value: any): any {
  if (key === '$ref') {
    return (value as string).replace('#/definitions/', '#/components/schemas/');
  }
  if (key.startsWith('_')) {
    return undefined;
  }
  return value;
}

/**
 * Builds the tags for a FHIR type.
 * See: https://swagger.io/specification/#tag-object
 * @param result - The OpenAPI specification output.
 * @param typeName - The FHIR type name.
 * @param typeDefinition - The FHIR type definition.
 */
function buildTags(result: OpenAPIObject, typeName: string, typeDefinition: JSONSchema4): void {
  (result.tags as TagObject[]).push({
    name: typeName,
    description: typeDefinition.description,
    externalDocs: {
      url: 'https://www.medplum.com/docs/api/fhir/resources/' + typeName.toLowerCase(),
    },
  });
}

/**
 * Builds the paths for the FHIR REST interactions.
 * Paths are generic over resource type, so resource bodies reference the ResourceList schema.
 * See: https://hl7.org/fhir/R4/http.html
 * @param result - The OpenAPI specification output.
 * @param resourceTypes - The FHIR resource type names.
 */
function buildPaths(result: OpenAPIObjectWithPaths, resourceTypes: string[]): void {
  const components = result.components as ComponentsObject;
  components.parameters = buildParameters(resourceTypes);
  components.headers = { RateLimit: RATE_LIMIT_HEADER };
  components.responses = {
    TooManyRequests: {
      description:
        'Rate limit exceeded. Retry after the number of seconds in the RateLimit header t parameter, also in the OperationOutcome ' +
        'extension https://medplum.com/fhir/StructureDefinition/rate-limit-reset.',
      headers: { RateLimit: { $ref: '#/components/headers/RateLimit' } },
      content: fhirContent('OperationOutcome'),
    },
  };

  result.paths[`/fhir/R4`] = {
    post: buildBatchPath(),
  };

  result.paths[`/fhir/R4/{resourceType}`] = {
    get: buildSearchPath(),
    post: buildCreatePath(),
    put: buildConditionalUpdatePath(),
  };

  result.paths[`/fhir/R4/{resourceType}/$validate`] = {
    post: buildValidatePath(),
  };

  result.paths[`/fhir/R4/{resourceType}/{id}`] = {
    get: buildReadPath(),
    put: buildUpdatePath(),
    delete: buildDeletePath(),
    patch: buildPatchPath(),
  };

  result.paths[`/fhir/R4/{resourceType}/{id}/_history`] = {
    get: buildReadHistoryPath(),
  };

  result.paths[`/fhir/R4/{resourceType}/{id}/_history/{versionId}`] = {
    get: buildReadVersionPath(),
  };

  for (const pathItem of Object.values(result.paths)) {
    for (const operation of Object.values(pathItem) as OperationObject[]) {
      if (!operation?.responses) {
        continue;
      }
      (operation.responses as Record<string, ResponseObject | ReferenceObject>)['429'] = {
        $ref: '#/components/responses/TooManyRequests',
      };
    }
  }
}

const RATE_LIMIT_HEADER: HeaderObject = {
  description:
    'Current rate limit state, per draft-ietf-httpapi-ratelimit-headers: "<policy>";r=<remaining>;t=<seconds until reset>. ' +
    'Sent once per policy, such as "requests" (per IP) and "fhirInteractions" (per user and per project).',
  schema: { type: 'string' },
  example: '"requests";r=59999;t=60',
};

const PATIENT_EXAMPLE = {
  resourceType: 'Patient',
  identifier: [{ system: 'https://example.com/mrn', value: '12345' }],
  name: [{ given: ['Alice'], family: 'Smith' }],
  birthDate: '1970-01-01',
};

const SAVED_PATIENT_EXAMPLE = {
  ...PATIENT_EXAMPLE,
  id: '0f4a8c9e-1b2d-4e5f-8a7b-6c5d4e3f2a1b',
  meta: { versionId: '3e1d2c4b-5a6f-4e7d-9c8b-7a6f5e4d3c2b', lastUpdated: '2026-01-01T00:00:00.000Z' },
};

const OPERATION_OUTCOME_EXAMPLE = {
  resourceType: 'OperationOutcome',
  issue: [{ severity: 'information', code: 'informational', details: { text: 'All OK' } }],
};

const SEARCH_BUNDLE_EXAMPLE = {
  resourceType: 'Bundle',
  type: 'searchset',
  link: [
    { relation: 'self', url: 'https://api.medplum.com/fhir/R4/Patient?_count=1' },
    { relation: 'next', url: 'https://api.medplum.com/fhir/R4/Patient?_count=1&_offset=1' },
  ],
  entry: [{ fullUrl: 'Patient/' + SAVED_PATIENT_EXAMPLE.id, resource: SAVED_PATIENT_EXAMPLE }],
};

function buildParameters(resourceTypes: string[]): Record<string, ParameterObject> {
  return {
    resourceType: {
      name: 'resourceType',
      in: 'path',
      description: 'Resource Type',
      required: true,
      schema: { type: 'string', enum: resourceTypes },
    },
    id: {
      name: 'id',
      in: 'path',
      description: 'Resource ID',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    },
    versionId: {
      name: 'versionId',
      in: 'path',
      description: 'Version ID',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    },
    criteria: {
      name: 'criteria',
      in: 'query',
      description: 'FHIR search parameters, such as identifier=http://example.com|123',
      required: false,
      style: 'form',
      explode: true,
      schema: { type: 'object', additionalProperties: { type: 'string' } },
    },
    count: {
      name: '_count',
      in: 'query',
      description: 'Page size, up to ' + DEFAULT_MAX_SEARCH_COUNT,
      required: false,
      schema: { type: 'integer', minimum: 0 },
    },
    offset: {
      name: '_offset',
      in: 'query',
      description: 'Number of results to skip',
      required: false,
      schema: { type: 'integer', minimum: 0 },
    },
    cursor: {
      name: '_cursor',
      in: 'query',
      description: 'Opaque pagination cursor, taken from the next link of the previous page',
      required: false,
      schema: { type: 'string' },
    },
    ifMatch: {
      name: 'If-Match',
      in: 'header',
      description: 'Only write if the current version matches, such as W/"<versionId>"',
      required: false,
      schema: { type: 'string' },
    },
  };
}

function parameterRef(name: string): ReferenceObject {
  return { $ref: `#/components/parameters/${name}` };
}

function fhirContent(schemaName: string, example?: unknown): ContentObject {
  return {
    [ContentType.FHIR_JSON]: {
      schema: { $ref: `#/components/schemas/${schemaName}` },
      ...(example !== undefined && { example }),
    },
  };
}

function fhirResponse(description: string, schemaName: string, example?: unknown): ResponseObject {
  return {
    description,
    headers: { RateLimit: { $ref: '#/components/headers/RateLimit' } },
    content: fhirContent(schemaName, example),
  };
}

function buildBatchPath(): OperationObject {
  return {
    summary: 'Batch or Transaction',
    description: 'Executes a batch or transaction Bundle',
    operationId: 'batch',
    requestBody: {
      description: 'Bundle of type batch or transaction',
      content: fhirContent('Bundle', {
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [{ request: { method: 'POST', url: 'Patient' }, resource: PATIENT_EXAMPLE }],
      }),
      required: true,
    },
    responses: {
      '200': fhirResponse('Bundle of type batch-response or transaction-response', 'Bundle', {
        resourceType: 'Bundle',
        type: 'transaction-response',
        entry: [
          {
            response: { status: '201', location: 'Patient/' + SAVED_PATIENT_EXAMPLE.id },
            resource: SAVED_PATIENT_EXAMPLE,
          },
        ],
      }),
      '400': fhirResponse('Invalid Bundle', 'OperationOutcome'),
    },
  };
}

function buildSearchPath(): OperationObject {
  return {
    summary: 'Search',
    description:
      'Search. Results are paginated: request the URL of the Bundle link with relation "next" to get the next page, until there is no next link.',
    operationId: 'search',
    parameters: [
      parameterRef('resourceType'),
      parameterRef('criteria'),
      parameterRef('count'),
      parameterRef('offset'),
      parameterRef('cursor'),
    ],
    responses: {
      '200': fhirResponse('Success', 'Bundle', SEARCH_BUNDLE_EXAMPLE),
    },
  };
}

function buildCreatePath(): OperationObject {
  return {
    summary: 'Create Resource',
    description:
      'Create Resource. With If-None-Exist, this is a conditional create: the resource is only created if no existing resource matches the criteria.',
    operationId: 'createResource',
    parameters: [
      parameterRef('resourceType'),
      {
        name: 'If-None-Exist',
        in: 'header',
        description:
          'FHIR search query, such as identifier=http://example.com|123. Makes create idempotent: a retry with the same query returns the existing resource instead of creating a duplicate.',
        required: false,
        schema: { type: 'string' },
      },
    ],
    requestBody: {
      description: 'Create Resource',
      content: fhirContent('ResourceList', PATIENT_EXAMPLE),
      required: true,
    },
    responses: {
      '200': fhirResponse('If-None-Exist matched one resource; it is returned and nothing is created', 'ResourceList'),
      '201': fhirResponse('Created', 'ResourceList', SAVED_PATIENT_EXAMPLE),
      '400': fhirResponse('Invalid resource', 'OperationOutcome'),
      '412': fhirResponse('If-None-Exist matched multiple resources; nothing is created', 'OperationOutcome'),
    },
  };
}

function buildConditionalUpdatePath(): OperationObject {
  return {
    summary: 'Conditional Update (Upsert)',
    description:
      'Update the resource that matches the search criteria, or create it if there is no match. Also known as upsert. ' +
      'The criteria are the key to match on, typically an identifier the caller already holds.',
    operationId: 'conditionalUpdate',
    parameters: [parameterRef('resourceType'), parameterRef('criteria'), parameterRef('ifMatch')],
    requestBody: {
      description: 'Resource to update or create',
      content: fhirContent('ResourceList', PATIENT_EXAMPLE),
      required: true,
    },
    responses: {
      '200': fhirResponse('Matched one resource, which was updated', 'ResourceList'),
      '201': fhirResponse('Matched no resources, so the resource was created', 'ResourceList'),
      '400': fhirResponse('Invalid resource, or resource ID does not match the matched resource', 'OperationOutcome'),
      '412': fhirResponse('Matched multiple resources, or If-Match failed; nothing is written', 'OperationOutcome'),
    },
  };
}

function buildValidatePath(): OperationObject {
  return {
    summary: 'Validate Resource',
    description: 'Validate a resource without saving it',
    operationId: 'validateResource',
    parameters: [parameterRef('resourceType')],
    requestBody: {
      description: 'Resource to validate',
      content: fhirContent('ResourceList', PATIENT_EXAMPLE),
      required: true,
    },
    responses: {
      '200': fhirResponse('Valid', 'OperationOutcome', OPERATION_OUTCOME_EXAMPLE),
      '400': fhirResponse('Invalid', 'OperationOutcome'),
    },
  };
}

function buildReadPath(): OperationObject {
  return {
    summary: 'Read Resource',
    description: 'Read Resource',
    operationId: 'readResource',
    parameters: [parameterRef('resourceType'), parameterRef('id')],
    responses: {
      '200': fhirResponse('Success', 'ResourceList', SAVED_PATIENT_EXAMPLE),
    },
  };
}

function buildReadHistoryPath(): OperationObject {
  return {
    summary: 'Read Resource History',
    description: 'Read Resource History, newest first, including deletes. Retained until the resource is expunged.',
    operationId: 'readResourceHistory',
    parameters: [parameterRef('resourceType'), parameterRef('id'), parameterRef('count'), parameterRef('offset')],
    responses: {
      '200': fhirResponse('Success', 'Bundle', {
        resourceType: 'Bundle',
        type: 'history',
        entry: [
          {
            fullUrl: 'Patient/' + SAVED_PATIENT_EXAMPLE.id,
            request: { method: 'DELETE', url: 'Patient/' + SAVED_PATIENT_EXAMPLE.id },
            response: { status: '410' },
          },
          {
            fullUrl: 'Patient/' + SAVED_PATIENT_EXAMPLE.id,
            request: {
              method: 'GET',
              url: `Patient/${SAVED_PATIENT_EXAMPLE.id}/_history/${SAVED_PATIENT_EXAMPLE.meta.versionId}`,
            },
            response: { status: '200' },
            resource: SAVED_PATIENT_EXAMPLE,
          },
        ],
      }),
    },
  };
}

function buildReadVersionPath(): OperationObject {
  return {
    summary: 'Read Version',
    description: 'Read a prior version of a resource. To restore or roll back to it, send it to updateResource.',
    operationId: 'readVersion',
    parameters: [parameterRef('resourceType'), parameterRef('id'), parameterRef('versionId')],
    responses: {
      '200': fhirResponse('Success', 'ResourceList', SAVED_PATIENT_EXAMPLE),
    },
  };
}

function buildUpdatePath(): OperationObject {
  return {
    summary: 'Update Resource',
    description:
      'Update Resource. Also restores a deleted resource or rolls back a change: send a prior version from readVersion as the body.',
    operationId: 'updateResource',
    parameters: [parameterRef('resourceType'), parameterRef('id'), parameterRef('ifMatch')],
    requestBody: {
      description: 'Update Resource',
      content: fhirContent('ResourceList', SAVED_PATIENT_EXAMPLE),
      required: true,
    },
    responses: {
      '200': fhirResponse('Success', 'ResourceList'),
      '400': fhirResponse('Invalid resource', 'OperationOutcome'),
      '412': fhirResponse('If-Match failed; nothing is written', 'OperationOutcome'),
    },
  };
}

function buildDeletePath(): OperationObject {
  return {
    summary: 'Delete Resource',
    description:
      'Soft delete. Version history is kept until the resource is expunged, so a delete can be undone: restore it by sending a prior version from readVersion to updateResource.',
    operationId: 'deleteResource',
    parameters: [parameterRef('resourceType'), parameterRef('id'), parameterRef('ifMatch')],
    responses: {
      '200': fhirResponse('Success', 'OperationOutcome', OPERATION_OUTCOME_EXAMPLE),
      '412': fhirResponse('If-Match failed; nothing is deleted', 'OperationOutcome'),
    },
  };
}

function buildPatchPath(): OperationObject {
  return {
    summary: 'Patch Resource',
    description: 'Patch Resource',
    operationId: 'patchResource',
    parameters: [parameterRef('resourceType'), parameterRef('id'), parameterRef('ifMatch')],
    requestBody: {
      description: 'JSON Patch operations',
      content: {
        [ContentType.JSON_PATCH]: {
          schema: {
            type: 'array',
            items: {
              type: 'object',
              required: ['op', 'path'],
              properties: {
                op: { type: 'string', enum: ['add', 'remove', 'replace', 'move', 'copy', 'test'] },
                path: { type: 'string' },
                from: { type: 'string' },
                value: {},
              },
            },
          },
          example: [{ op: 'replace', path: '/birthDate', value: '1970-01-02' }],
        },
      },
      required: true,
    },
    responses: {
      '200': fhirResponse('Success', 'ResourceList'),
      '400': fhirResponse('Invalid patch', 'OperationOutcome'),
      '412': fhirResponse('If-Match failed; nothing is written', 'OperationOutcome'),
    },
  };
}

function isResourceType(definition: JSONSchema4): boolean {
  return typeof definition.properties?.resourceType?.const === 'string';
}
