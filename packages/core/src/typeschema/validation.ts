// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { OperationOutcomeIssue, Resource, StructureDefinition } from '@medplum/fhirtypes';
import { arrayify } from '../array';
import { LRUCache } from '../cache';
import { isValidDateParts } from '../calendar';
import { HTTP_HL7_ORG, UCUM } from '../constants';
import { getElementName, getPairedElementKey, getPrimitiveExtensionKey } from '../element-keys';
import type { FhirPathAtom } from '../fhirpath/atoms';
import { evalFhirPathTyped } from '../fhirpath/parse';
import { getTypedPropertyValue, toTypedValue } from '../fhirpath/utils';
import {
  OperationOutcomeError,
  createConstraintIssue,
  createOperationOutcomeIssue,
  createProcessingIssue,
  createStructureIssue,
  validationError,
} from '../outcomes';
import type { TypedValue } from '../types';
import { PropertyType, isReference, isResource } from '../types';
import { EMPTY, append, deepEquals, deepIncludes, isEmpty } from '../utils';
import type { CrawlerVisitor, TypedValueWithPath } from './crawler';
import { crawlTypedValue, getNestedProperty } from './crawler';
import type {
  Constraint,
  InternalSchemaElement,
  InternalTypeSchema,
  SliceDefinition,
  SliceDiscriminator,
  SlicingRules,
} from './types';
import { getDataType, isResourceType, parseStructureDefinition } from './types';
import {
  describeXmlProperty,
  getXmlAttributeError,
  getXsiTypeError,
  isXmlChildElement,
  isXmlInfrastructureAttribute,
} from './xml';

/*
 * This file provides schema validation utilities for FHIR JSON objects.
 *
 * See: [JSON Representation of Resources](https://hl7.org/fhir/json.html)
 * See: [FHIR Data Types](https://www.hl7.org/fhir/datatypes.html)
 */
export const fhirTypeToJsType = {
  base64Binary: 'string',
  boolean: 'boolean',
  canonical: 'string',
  code: 'string',
  date: 'string',
  dateTime: 'string',
  decimal: 'number',
  id: 'string',
  instant: 'string',
  integer: 'number',
  integer64: 'string',
  markdown: 'string',
  oid: 'string',
  positiveInt: 'number',
  string: 'string',
  time: 'string',
  unsignedInt: 'number',
  uri: 'string',
  url: 'string',
  uuid: 'string',
  xhtml: 'string',
  'http://hl7.org/fhirpath/System.String': 'string', // Not actually a FHIR type, but included in some StructureDefinition resources
} as const satisfies Record<string, 'string' | 'boolean' | 'number'>;

const fhirPathCache = new LRUCache<FhirPathAtom>(1_000);

// FHIR integer is −2,147,483,648..2,147,483,647; positiveInt is 1..2,147,483,647; unsignedInt is 0..2,147,483,647.
// @see https://hl7.org/fhir/R4/datatypes.html#integer
const FHIR_INTEGER_MIN = -2_147_483_648;
const FHIR_INTEGER_MAX = 2_147_483_647;
const FHIR_POSITIVE_INT_MIN = 1;
const FHIR_UNSIGNED_INT_MIN = 0;

/**
 * Returns true if the type code is a primitive type.
 * @param code - The type code to check.
 * @returns True if the type code is a primitive type.
 */
export function isPrimitiveType(code: string): boolean {
  return code === 'undefined' || code in fhirTypeToJsType;
}

/*
 * This file provides schema validation utilities for FHIR JSON objects.
 *
 * See: [JSON Representation of Resources](https://hl7.org/fhir/json.html)
 * See: [FHIR Data Types](https://www.hl7.org/fhir/datatypes.html)
 */
export const validationRegexes: Record<string, RegExp> = {
  canonical: /^\S*$/,
  code: /^[^\s]+( [^\s]+)*$/,
  date: /^(\d(\d(\d[1-9]|[1-9]0)|[1-9]00)|[1-9]000)(-(0[1-9]|1[0-2])(-(0[1-9]|[1-2]\d|3[0-1]))?)?$/,
  dateTime:
    /^(\d(\d(\d[1-9]|[1-9]0)|[1-9]00)|[1-9]000)(-(0[1-9]|1[0-2])(-(0[1-9]|[1-2]\d|3[0-1])(T([01]\d|2[0-3])(:[0-5]\d:([0-5]\d|60)(\.\d{1,9})?)?)?)?(Z|[+-]((0\d|1[0-3]):[0-5]\d|14:00)?)?)?$/,
  id: /^[A-Za-z0-9\-.]{1,64}$/,
  instant:
    /^(\d(\d(\d[1-9]|[1-9]0)|[1-9]00)|[1-9]000)-(0[1-9]|1[0-2])-(0[1-9]|[1-2]\d|3[0-1])T([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d{1,9})?(Z|[+-]((0\d|1[0-3]):[0-5]\d|14:00))$/,
  markdown: /^[\r\n\t\u0020-\uFFFF]+$/,
  oid: /^urn:oid:[0-2](\.(0|[1-9]\d*))+$/,
  string: /^[\r\n\t\u0020-\uFFFF]+$/,
  time: /^([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d{1,9})?$/,
  uri: /^\S*$/,
  url: /^\S*$/,
  uuid: /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  xhtml: /.*/,
} as const;

/**
 * List of constraint keys that aren't to be checked in an expression.
 */
const skippedConstraintKeys: Record<string, boolean> = {
  'ele-1': true,
  'dom-3': true, // If the resource is contained in another resource, it SHALL be referred to from elsewhere in the resource (requires "descendants()")
  'org-1': true, // The organization SHALL at least have a name or an identifier, and possibly more than one (back compat)
  'sdf-19': true, // FHIR Specification models only use FHIR defined types
  'csd-1': true, // CodeSystem codes are unique (descendants() over every concept costs ~100ms per 100k concepts)
  'ed-base64': true, // CDA base64 content is commonly line-wrapped, which the pattern rejects
};

export interface ValidatorOptions {
  profile?: StructureDefinition;
  collect?: {
    tokens?: Record<string, TypedValueWithPath[]>;
  };
  base64BinaryMaxBytes?: number;
}

export function validateResource(resource: Resource, options?: ValidatorOptions): OperationOutcomeIssue[] {
  if (!isResourceType(resource.resourceType)) {
    throw new OperationOutcomeError(validationError('Invalid resource type'));
  }
  return validateTypedValue(toTypedValue(resource), options);
}

export function validateTypedValue(typedValue: TypedValue, options?: ValidatorOptions): OperationOutcomeIssue[] {
  return new ResourceValidator(typedValue, options).validate();
}

class ResourceValidator implements CrawlerVisitor {
  private readonly issues: OperationOutcomeIssue[];
  private readonly root: TypedValue;
  private readonly resourceStack: TypedValue[];
  // Shared by every constraint evaluation of this validation; FHIRPath only reads these, and only the entries
  // that change ("%context", "%resource") are updated in place.
  private readonly variables: Record<string, TypedValue>;
  private readonly schema: InternalTypeSchema;
  private readonly base64BinaryMaxBytes: number;
  private readonly collect: ValidatorOptions['collect'];

  constructor(typedValue: TypedValue, options?: ValidatorOptions) {
    this.issues = [];
    this.root = typedValue;
    this.resourceStack = [];
    this.variables = { '%context': typedValue, '%ucum': toTypedValue(UCUM) };
    if (isResource(typedValue.value)) {
      this.variables['%rootResource'] = typedValue;
      this.pushResource(typedValue.value);
    }
    if (!options?.profile) {
      this.schema = getDataType(typedValue.type);
    } else {
      this.schema = parseStructureDefinition(options.profile);
    }
    this.base64BinaryMaxBytes = options?.base64BinaryMaxBytes ?? 1 * 1024 * 1024;
    this.collect = options?.collect;
  }

  private pushResource(resource: Resource): void {
    const typedResource = toTypedValue(resource);
    this.resourceStack.push(typedResource);
    this.variables['%resource'] = typedResource;
  }

  validate(): OperationOutcomeIssue[] {
    checkObjectForNull(this.root.value, this.schema.path, this.issues);

    // Check root constraints
    this.constraintsCheck({ ...this.root, path: this.schema.path }, this.schema);
    crawlTypedValue(this.root, this, {
      schema: this.schema,
      initialPath: this.schema.path,
      skipAbsentOptionalProperties: true,
    });

    for (const issue of this.issues) {
      if (issue.severity === 'error') {
        throw new OperationOutcomeError({
          resourceType: 'OperationOutcome',
          issue: this.issues,
        });
      }
    }
    return this.issues;
  }

  onExitObject(_path: string, obj: TypedValueWithPath, schema: InternalTypeSchema): void {
    //@TODO(mattwiller 2023-06-05): Detect extraneous properties in a single pass by keeping track of all keys that
    // were correctly matched to resource properties as elements are validated above
    if (schema.xmlPropertyNames) {
      this.checkXmlAdditionalProperties(obj, schema, obj.path);
      // Logical models do not copy type invariants onto elements, so check them on each object of the type
      if (!schema.parentType && obj.path !== this.schema.path) {
        this.constraintsCheck(obj, schema);
      }
    } else {
      this.checkAdditionalProperties(obj, schema.elements, obj.path);
    }
  }

  onEnterResource(_path: string, obj: TypedValueWithPath): void {
    this.pushResource(obj.value);
  }

  onExitResource(): void {
    this.resourceStack.pop();
    const enclosing = this.resourceStack.at(-1);
    if (enclosing) {
      this.variables['%resource'] = enclosing;
    } else {
      delete this.variables['%resource'];
    }
  }

  visitProperty(
    _parent: TypedValueWithPath,
    key: string,
    path: string,
    propertyValues: (TypedValueWithPath | TypedValueWithPath[])[],
    schema: InternalTypeSchema
  ): void {
    const element = schema.elements[key];
    if (!element) {
      throw new Error(`Missing element validation schema for ${key}`);
    }

    for (const value of propertyValues) {
      if (!this.checkPresence(value, element, path)) {
        return;
      }
      // Check cardinality
      let values: TypedValueWithPath[];
      if (element.isArray) {
        if (!Array.isArray(value)) {
          this.issues.push(createStructureIssue(path, 'Expected array of values for property'));
          return;
        }
        values = value;
      } else {
        if (Array.isArray(value)) {
          this.issues.push(createStructureIssue(path, 'Expected single value for property'));
          return;
        }
        values = [value];
      }

      if (values.length < element.min || values.length > element.max) {
        this.issues.push(
          createStructureIssue(
            element.path,
            `Invalid number of values: expected ${element.min}..${
              Number.isFinite(element.max) ? element.max : '*'
            }, but found ${values.length}`
          )
        );
      }

      if (!matchesSpecifiedValue(value, element)) {
        this.issues.push(createStructureIssue(path, 'Value did not match expected pattern'));
      }

      const sliceCounts: Record<string, number> | undefined = element.slicing
        ? Object.fromEntries(element.slicing.slices.map((s) => [s.name, 0]))
        : undefined;
      for (const value of values) {
        this.constraintsCheck(value, element);
        this.referenceTypeCheck(value, element);
        this.checkPropertyValue(value, element);
        this.collectValue(value, element);

        const sliceName = checkSliceElement(value, element.slicing);
        if (sliceName && sliceCounts) {
          sliceCounts[sliceName] += 1;
        }
      }

      this.validateSlices(element.slicing?.slices, sliceCounts, path);
    }
  }

  private checkPresence(
    value: TypedValueWithPath | TypedValueWithPath[],
    field: InternalSchemaElement,
    path: string
  ): boolean {
    if (!Array.isArray(value) && value.value === undefined) {
      if (field.min > 0) {
        this.issues.push(createStructureIssue(value.path, 'Missing required property'));
      }
      return false;
    }

    if (isEmpty(value)) {
      this.issues.push(createStructureIssue(path, 'Invalid empty value'));
      return false;
    }

    return true;
  }

  private checkPropertyValue(value: TypedValueWithPath, element: InternalSchemaElement): void {
    if (element.xmlName !== undefined) {
      this.checkXmlPropertyValue(value, element);
    } else if (isPrimitiveType(value.type)) {
      this.validatePrimitiveType(value);
    } else if (isEmpty(value.value)) {
      this.issues.push(createStructureIssue(value.path, `Invalid empty non-primitive value`));
    }
  }

  private validateSlices(
    slices: SliceDefinition[] | undefined,
    counts: Record<string, number> | undefined,
    path: string
  ): void {
    if (!slices || !counts) {
      return;
    }
    for (const slice of slices) {
      const sliceCardinality = counts[slice.name];
      if (sliceCardinality < slice.min || sliceCardinality > slice.max) {
        this.issues.push(
          createStructureIssue(
            path,
            `Incorrect number of values provided for slice '${slice.name}': expected ${slice.min}..${
              Number.isFinite(slice.max) ? slice.max : '*'
            }, but found ${sliceCardinality}`
          )
        );
      }
    }
  }

  /**
   * Checks a property value of an XML logical model, as parsed from XML.
   * @param value - The property value.
   * @param element - The element definition.
   */
  private checkXmlPropertyValue(value: TypedValueWithPath, element: InternalSchemaElement): void {
    let error: string | undefined;
    if (element.xmlAttribute) {
      error = getXmlAttributeError(value.value, value.type);
    } else if (isXmlChildElement(element)) {
      error = getXsiTypeError(value.value, element);
    } else if (!element.xmlMarkup) {
      // Text content; markup such as CDA narrative is not validated
      this.validatePrimitiveType(value, true);
    }
    if (error) {
      this.issues.push(createStructureIssue(value.path, error));
    }
  }

  /**
   * Checks for attributes, elements, and text content that are not in the XML logical model.
   * @param parent - The parsed XML element.
   * @param schema - The type schema of the element.
   * @param path - The path of the element.
   */
  private checkXmlAdditionalProperties(parent: TypedValueWithPath, schema: InternalTypeSchema, path: string): void {
    for (const key of Object.keys(parent.value ?? EMPTY)) {
      if (!(key in schema.elements) && !isXmlInfrastructureAttribute(key)) {
        const { kind, name } = describeXmlProperty(key);
        const message = kind === 'text' ? 'Invalid text content' : `Invalid additional ${kind} "${name}"`;
        this.issues.push(createStructureIssue(`${path}.${name}`, message));
      }
    }
  }

  private checkAdditionalProperties(
    parent: TypedValueWithPath,
    properties: Record<string, InternalSchemaElement>,
    path: string
  ): void {
    const object = parent.value as Record<string, unknown> | undefined;
    if (!object) {
      return;
    }
    const choiceOfTypeElements: Record<string, string> = {};
    for (const key of Object.keys(object)) {
      if (key === 'resourceType') {
        continue; // Skip special resource type discriminator property in JSON
      }
      const choiceOfTypeElementName = isChoiceOfType(parent, key, properties);
      if (choiceOfTypeElementName) {
        // check that the type of the primitive extension matches the type of the property
        const relatedElementName = getPairedElementKey(choiceOfTypeElementName);
        const requiredRelatedElementName = getPairedElementKey(key);

        if (
          relatedElementName in choiceOfTypeElements &&
          choiceOfTypeElements[relatedElementName] !== requiredRelatedElementName
        ) {
          this.issues.push(
            createOperationOutcomeIssue(
              'warning',
              'structure',
              `Type of primitive extension does not match the type of property "${getElementName(choiceOfTypeElementName)}"`,
              choiceOfTypeElementName
            )
          );
        }

        if (choiceOfTypeElements[choiceOfTypeElementName]) {
          // Found a duplicate choice of type property
          // TODO: This should be an error, but it's currently a warning to avoid breaking existing code
          // Warnings are logged, but do not cause validation to fail
          this.issues.push(
            createOperationOutcomeIssue(
              'warning',
              'structure',
              `Conflicting choice of type properties: "${key}", "${choiceOfTypeElements[choiceOfTypeElementName]}"`,
              key
            )
          );
        }
        choiceOfTypeElements[choiceOfTypeElementName] = key;
        continue;
      }
      if (!(getElementName(key) in properties) && object[key] !== undefined) {
        this.issues.push(createStructureIssue(`${path}.${key}`, `Invalid additional property "${key}"`));
      }
    }
  }

  private constraintsCheck(value: TypedValueWithPath, field: InternalTypeSchema | InternalSchemaElement): void {
    const constraints = field.constraints;
    for (const constraint of constraints ?? EMPTY) {
      if (constraint.severity === 'error' && !(constraint.key in skippedConstraintKeys)) {
        const expression = this.isExpressionTrue(constraint, value);
        if (!expression) {
          this.issues.push(createConstraintIssue(value.path, constraint));
          return;
        }
      }
    }
  }

  private referenceTypeCheck(value: TypedValueWithPath, field: InternalSchemaElement): void {
    if (value.type !== 'Reference') {
      return;
    }

    const reference = value.value;
    if (!isReference(reference)) {
      // Silently ignore unrecognized reference types
      return;
    }

    if (reference.reference.startsWith('#')) {
      // Silently ignore contained references
      return;
    }

    // Pick out the resource type from the reference, either as a conditional reference or a literal reference
    const referenceResourceType = reference.reference.includes('?')
      ? reference.reference.split('?')[0]
      : reference.reference.split('/')[0];

    if (!referenceResourceType) {
      // Silently ignore empty references - that will get picked up by constraint validation
      return;
    }

    if (reference.reference === 'system' && field.path === 'AuditEvent.agent.who') {
      return;
    }

    const targetProfiles = field.type.find((t) => t.code === 'Reference')?.targetProfile;
    if (!targetProfiles) {
      // No required target profiles
      return;
    }

    const hl7BaseUrl = HTTP_HL7_ORG + '/fhir/StructureDefinition/';
    const hl7AllResourcesUrl = hl7BaseUrl + 'Resource';
    const hl7ResourceTypeUrl = hl7BaseUrl + referenceResourceType;

    const medplumBaseUrl = 'https://medplum.com/fhir/StructureDefinition/';
    const medplumResourceTypeUrl = medplumBaseUrl + referenceResourceType;

    for (const targetProfile of targetProfiles) {
      if (
        targetProfile === hl7AllResourcesUrl ||
        targetProfile === hl7ResourceTypeUrl ||
        targetProfile === medplumResourceTypeUrl
      ) {
        // Found a matching profile
        return;
      }

      if (!targetProfile.startsWith(hl7BaseUrl) && !targetProfile.startsWith(medplumBaseUrl)) {
        // This is an unrecognized target profile string
        // For example, it could be US-Core or a custom profile definition
        // Example: http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient
        // And therefore we cannot validate
        return;
      }
    }

    // All of the target profiles were recognized formats
    // and we did not find a match
    // TODO: This should be an error, but it's currently a warning to avoid breaking existing code
    // Warnings are logged, but do not cause validation to fail
    this.issues.push(
      createOperationOutcomeIssue(
        'warning',
        'structure',
        `Invalid reference: got "${referenceResourceType}", expected "${targetProfiles.join('", "')}"`,
        value.path
      )
    );
  }

  private collectValue(value: TypedValueWithPath, element: InternalSchemaElement): void {
    if (element.binding?.valueSet && element.binding.strength === 'required' && isTerminologyType(value.type)) {
      this.appendToken(element.binding.valueSet, value);
    }
  }

  private appendToken(url: string, value: TypedValueWithPath): void {
    if (!this.collect?.tokens) {
      return;
    }

    let tokens = this.collect.tokens[url];
    if (!tokens) {
      const existingKeys = Object.keys(this.collect.tokens);
      for (const key of existingKeys) {
        if (key.startsWith(url + '|')) {
          tokens = this.collect.tokens[key];
        }
      }
    }
    for (const token of tokens ?? EMPTY) {
      if (token.path === value.path) {
        return; // Token already exists
      }
    }
    this.collect.tokens[url] = append(tokens, value);
  }

  private isExpressionTrue(constraint: Constraint, value: TypedValueWithPath): boolean {
    this.variables['%context'] = value;
    try {
      const evalValues = evalFhirPathTyped(constraint.expression, [value], this.variables, fhirPathCache);
      return evalValues.length === 1 && evalValues[0].value === true;
    } catch (e: any) {
      this.issues.push(
        createProcessingIssue(value.path, 'Error evaluating invariant expression', e, {
          fhirpath: constraint.expression,
        })
      );
      return false;
    }
  }

  private validatePrimitiveType(typedValue: TypedValueWithPath, xmlText = false): void {
    const [primitiveValue, extensionElement] = unpackPrimitiveElement(typedValue);
    const path = typedValue.path;

    if (primitiveValue) {
      const { type, value } = primitiveValue;
      // First, make sure the value is the correct JS type
      if (!(type in fhirTypeToJsType)) {
        this.issues.push(createStructureIssue(path, `Invalid JSON type: ${type} is not a valid FHIR type`));
        return;
      }
      const expectedType = fhirTypeToJsType[type as keyof typeof fhirTypeToJsType];
      // biome-ignore lint/suspicious/useValidTypeof: expected value ensured to be one of: 'string' | 'boolean' | 'number'
      if (typeof value !== expectedType) {
        if (value !== null) {
          this.issues.push(
            createStructureIssue(path, `Invalid JSON type: expected ${expectedType}, but got ${typeof value}`)
          );
        }
        return;
      }

      // Then, perform additional checks for specialty types
      if (type === 'base64Binary') {
        this.validateBase64Binary(value as string, path);
      } else if (expectedType === 'string') {
        this.validateString(value as string, type, path, xmlText);
      } else if (expectedType === 'number') {
        this.validateNumber(value as number, type, path);
      }
    }
    if (extensionElement) {
      crawlTypedValue(extensionElement, this, {
        schema: getDataType('Element'),
        initialPath: path,
        skipAbsentOptionalProperties: true,
      });
    }
  }

  /**
   * Validate FHIR base64Binary primitive.
   * - ASCII whitespace is ignored; no generic string checks (trimming or 1MB limit) apply.
   * - Validate base64 alphabet and padding.
   * - Apply an approximate decoded-size limit to guard against pathological payloads.
   * @param str - The base64-encoded string.
   * @param path - The FHIR element path for issue reporting.
   */
  private validateBase64Binary(str: string, path: string): void {
    str = str.replace(/[ \t\n\r\f]/g, '');
    if (!isValidBase64Binary(str)) {
      this.issues.push(createStructureIssue(path, 'Invalid base64Binary format'));
      return;
    }

    // Approximate decoded size: 3/4 of length minus padding
    let padding = 0;
    if (str.endsWith('==')) {
      padding = 2;
    } else if (str.endsWith('=')) {
      padding = 1;
    }
    const approxBytes = Math.max(0, Math.floor((str.length * 3) / 4) - padding);
    if (approxBytes > this.base64BinaryMaxBytes) {
      this.issues.push(createStructureIssue(path, `base64Binary exceeds ${this.base64BinaryMaxBytes} bytes`));
    }
  }

  private validateString(str: string, type: string, path: string, xmlText = false): void {
    if (!str.trim()) {
      this.issues.push(createStructureIssue(path, 'String must contain non-whitespace content'));
      return;
    }

    // FHIR strings have a maximum length of 1 MB; XML text, e.g. an embedded base64 document, does not
    // @see https://hl7.org/fhir/R4/datatypes.html#string
    if (!xmlText && str.length > 1024 * 1024) {
      this.issues.push(createStructureIssue(path, 'String cannot be larger than 1 MB'));
      return;
    }

    const regex = validationRegexes[type];
    if (regex && !regex.exec(str)) {
      this.issues.push(createStructureIssue(path, 'Invalid ' + type + ' format'));
    } else if ((type === 'date' || type === 'dateTime' || type === 'instant') && !isValidCalendarDate(str)) {
      this.issues.push(createStructureIssue(path, 'Invalid ' + type + ' value'));
    }
  }

  private validateNumber(n: number, type: string, path: string): void {
    if (Number.isNaN(n) || !Number.isFinite(n)) {
      this.issues.push(createStructureIssue(path, 'Invalid numeric value'));
    } else if (isIntegerType(type) && !Number.isInteger(n)) {
      this.issues.push(createStructureIssue(path, 'Expected number to be an integer'));
    } else if (type === PropertyType.integer && (n < FHIR_INTEGER_MIN || n > FHIR_INTEGER_MAX)) {
      this.issues.push(
        createStructureIssue(path, `Expected number to be in the range ${FHIR_INTEGER_MIN}..${FHIR_INTEGER_MAX}`)
      );
    } else if (type === PropertyType.positiveInt && (n < FHIR_POSITIVE_INT_MIN || n > FHIR_INTEGER_MAX)) {
      this.issues.push(
        createStructureIssue(path, `Expected number to be in the range ${FHIR_POSITIVE_INT_MIN}..${FHIR_INTEGER_MAX}`)
      );
    } else if (type === PropertyType.unsignedInt && (n < FHIR_UNSIGNED_INT_MIN || n > FHIR_INTEGER_MAX)) {
      this.issues.push(
        createStructureIssue(path, `Expected number to be in the range ${FHIR_UNSIGNED_INT_MIN}..${FHIR_INTEGER_MAX}`)
      );
    }
  }
}

/**
 * Checks that the day exists in its month, e.g. rejects 2023-02-29.
 * Assumes the input already matched the date, dateTime, or instant regex.
 * @param str - The date, dateTime, or instant string.
 * @returns True if the day is valid or not present.
 */
export function isValidCalendarDate(str: string): boolean {
  if (str.length < 10) {
    return true;
  }
  return isValidDateParts(Number(str.substring(0, 4)), Number(str.substring(5, 7)), Number(str.substring(8, 10)));
}

function isIntegerType(propertyType: string): boolean {
  return (
    propertyType === PropertyType.integer ||
    propertyType === PropertyType.positiveInt ||
    propertyType === PropertyType.unsignedInt
  );
}

/**
 * Returns the choice-of-type element name if the key is a choice of type property.
 * Returns undefined if the key is not a choice of type property.
 * @param typedValue - The value to check.
 * @param key - The object key to check. This is different than the element name, which could contain "[x]".
 * @param propertyDefinitions - The property definitions for the object.
 * @returns The element name if a choice of type property is present, otherwise undefined.
 */
function isChoiceOfType(
  typedValue: TypedValue,
  key: string,
  propertyDefinitions: Record<string, InternalSchemaElement>
): string | undefined {
  const start = key.startsWith('_') ? 1 : 0;
  // A choice element "value[x]" matches keys "value", "valueString", "valueCodeableConcept", etc.:
  // try each prefix of the key that ends before a capital letter or at the end, shortest first.
  for (let end = start + 1; end <= key.length; end++) {
    if (end < key.length && !isUpperCaseLetter(key.charCodeAt(end))) {
      continue;
    }
    const baseName = key.slice(start, end);
    const elementName = baseName + '[x]';
    if (propertyDefinitions[elementName]) {
      if (!getTypedPropertyValue(typedValue, baseName)) {
        return undefined;
      }
      return start ? getPrimitiveExtensionKey(elementName) : elementName;
    }
  }
  return undefined;
}

function isUpperCaseLetter(charCode: number): boolean {
  return charCode >= 65 && charCode <= 90; // 'A'..'Z'
}

function checkObjectForNull(obj: Record<string, unknown>, path: string, issues: OperationOutcomeIssue[]): void {
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    if (value === null) {
      issues.push(createStructureIssue(`${path}.${key}`, 'Invalid null value'));
    } else if (Array.isArray(value)) {
      checkArrayForNull(obj, key, value, `${path}.${key}`, issues);
    } else if (typeof value === 'object') {
      checkObjectForNull(value as Record<string, unknown>, `${path}.${key}`, issues);
    }
  }
}

function checkArrayForNull(
  obj: Record<string, unknown>,
  key: string,
  array: unknown[],
  path: string,
  issues: OperationOutcomeIssue[]
): void {
  for (let i = 0; i < array.length; i++) {
    const item = array[i];
    if (item === undefined) {
      issues.push(createStructureIssue(`${path}[${i}]`, 'Invalid undefined value'));
    } else if (item === null) {
      // Handle the one case where `null` is allowed in FHIR JSON: when an array of scalar values
      // has a primitive extension for some but not all values
      if (!(obj[getPairedElementKey(key)] as Record<number, unknown> | null | undefined)?.[i]) {
        issues.push(createStructureIssue(`${path}[${i}]`, 'Invalid null value'));
      }
    } else if (typeof item === 'object') {
      checkObjectForNull(item as Record<string, unknown>, `${path}[${i}]`, issues);
    }
  }
}

function matchesSpecifiedValue(value: TypedValue | TypedValue[], element: InternalSchemaElement): boolean {
  // It is possible that `value` has additional keys beyond `type` and `value` (e.g. `expression` if a
  // `TypedValueWithExpression` is being used), so ensure that only `type` and `value` are considered for comparison.
  const typeAndValue = Array.isArray(value)
    ? value.map((v) => ({ type: v.type, value: v.value }))
    : { type: value.type, value: value.value };

  if (element.pattern && !deepIncludes(typeAndValue, element.pattern)) {
    return false;
  }
  if (element.fixed && !deepEquals(typeAndValue, element.fixed)) {
    return false;
  }
  return true;
}

export function matchDiscriminant(
  value: TypedValue | TypedValue[] | undefined,
  discriminator: SliceDiscriminator,
  slice: SliceDefinition,
  elements?: Record<string, InternalSchemaElement>
): boolean {
  if (Array.isArray(value)) {
    // Only single values can match
    return false;
  }

  const sliceType = slice.type;
  switch (discriminator.type) {
    case 'value':
    case 'pattern':
      if (!value) {
        return false;
      }
      return findDiscriminatorElements(discriminator.path, slice, elements ?? slice.elements).some((sliceElement) => {
        if (sliceElement.pattern) {
          return deepIncludes(value, sliceElement.pattern);
        }
        if (sliceElement.fixed) {
          return deepEquals(value, sliceElement.fixed);
        }
        // Required value sets cannot be checked without asynchronous validation.
        return sliceElement.binding?.strength === 'required' && !!sliceElement.binding.valueSet;
      });
    case 'type':
      if (!value || !sliceType?.length) {
        return false;
      }
      return sliceType.some((t) => t.code === value.type);
    // Other discriminator types are not yet supported, see http://hl7.org/fhir/R4/profiling.html#discriminator
  }
  // Default to no match
  return false;
}

function findDiscriminatorElements(
  path: string,
  slice: SliceDefinition,
  elements: Record<string, InternalSchemaElement>
): InternalSchemaElement[] {
  if (path === '$this') {
    return [slice];
  }
  const result = elements[path] ? [elements[path]] : [];
  for (const [prefix, element] of Object.entries(elements)) {
    if (path.startsWith(prefix + '.') && element.slicing) {
      const nestedPath = path.substring(prefix.length + 1);
      for (const nestedSlice of element.slicing.slices) {
        result.push(...findDiscriminatorElements(nestedPath, nestedSlice, nestedSlice.elements));
      }
    }
  }
  return result;
}

function checkSliceElement(value: TypedValue, slicingRules: SlicingRules | undefined): string | undefined {
  for (const slice of slicingRules?.slices ?? EMPTY) {
    if (
      slicingRules?.discriminator?.every((discriminator) =>
        arrayify(getNestedProperty(value, discriminator.path))?.some((v) => matchDiscriminant(v, discriminator, slice))
      )
    ) {
      return slice.name;
    }
  }
  return undefined;
}

function unpackPrimitiveElement(v: TypedValue): [TypedValue | undefined, TypedValue | undefined] {
  if (typeof v.value !== 'object' || !v.value) {
    return [v, undefined];
  }
  const primitiveValue = v.value.valueOf();
  if (primitiveValue === v.value) {
    return [undefined, { type: 'Element', value: v.value }];
  }
  const primitiveKeys = new Set(Object.keys(primitiveValue));
  const extensionEntries = Object.entries(v.value).filter(([k, _]) => !primitiveKeys.has(k));
  const extensionElement = extensionEntries.length > 0 ? Object.fromEntries(extensionEntries) : undefined;
  return [
    { type: v.type, value: primitiveValue },
    { type: 'Element', value: extensionElement },
  ];
}

/**
 * Check if a given type can have a terminology binding, i.e. be restricted to a specific set of values.
 * @param type - The data type.
 * @returns Whether the type can have a terminology binding.
 * @see {@link https://hl7.org/fhir/R4/elementdefinition.html#ElementDefinition-inv|eld-11}
 */
function isTerminologyType(type: string): boolean {
  switch (type) {
    case 'CodeableConcept':
    case 'Coding':
    case 'code':
    case 'Quantity':
    case 'string':
    case 'uri':
      return true;
    default:
      return false;
  }
}

function isValidBase64Binary(str: string): boolean {
  // validates FHIR base64Binary format without regex backtracking to avoid catastrophic backtracking
  if (str.length === 0) {
    return false;
  }
  let padding = 0;
  if (str.endsWith('==')) {
    padding = 2;
  } else if (str.endsWith('=')) {
    padding = 1;
  }

  const dataLen = str.length - padding;
  if (dataLen < 0) {
    return false;
  }
  // add padding to dataLen instead of using str.length to check for invalid padding like ===
  if ((padding + dataLen) % 4 !== 0) {
    return false;
  }
  const dataPart = padding > 0 ? str.slice(0, -padding) : str;
  return /^[A-Za-z\d+/]+$/.test(dataPart);
}
