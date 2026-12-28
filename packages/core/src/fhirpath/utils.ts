// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Coding, Extension, Money, Period, Quantity } from '@medplum/fhirtypes';
import { getPrimitiveExtensionKey } from '../element-keys';
import type { TypedValue } from '../types';
import { PropertyType, getElementDefinition, isResource } from '../types';
import type { InternalSchemaElement } from '../typeschema/types';
import { validationRegexes } from '../typeschema/validation';
import { getXmlPropertyValue } from '../typeschema/xml';
import { capitalize, isCodeableConcept, isCoding, isEmpty } from '../utils';
import type { UcumUnit } from './ucum';
import { isCalendarMonthUnit, isSameDimension, parseUcumUnit } from './ucum';

/**
 * Returns a single element array with a typed boolean value.
 * @param value - The primitive boolean value.
 * @returns Single element array with a typed boolean value.
 */
export function booleanToTypedValue(value: boolean): [TypedValue] {
  return [{ type: PropertyType.boolean, value }];
}

/**
 * Returns a "best guess" TypedValue for a given value.
 * @param value - The unknown value to check.
 * @returns A "best guess" TypedValue for the given value.
 */
export function toTypedValue(value: unknown): TypedValue {
  if (value === null || value === undefined) {
    return { type: 'undefined', value: undefined };
  } else if (Number.isSafeInteger(value)) {
    return { type: PropertyType.integer, value };
  } else if (typeof value === 'number') {
    return { type: PropertyType.decimal, value };
  } else if (typeof value === 'boolean') {
    return { type: PropertyType.boolean, value };
  } else if (typeof value === 'string') {
    return { type: PropertyType.string, value };
  } else if (isQuantity(value)) {
    return { type: PropertyType.Quantity, value };
  } else if (isResource(value)) {
    return { type: value.resourceType, value };
  } else if (isCodeableConcept(value)) {
    return { type: PropertyType.CodeableConcept, value };
  } else if (isCoding(value)) {
    return { type: PropertyType.Coding, value };
  } else {
    return { type: PropertyType.BackboneElement, value };
  }
}

/**
 * Converts unknown object into a JavaScript boolean.
 * Note that this is different than the FHIRPath "toBoolean",
 * which has particular semantics around arrays, empty arrays, and type conversions.
 * @param obj - Any value or array of values.
 * @returns The converted boolean value according to FHIRPath rules.
 */
export function toJsBoolean(obj: TypedValue[]): boolean {
  return obj.length === 0 ? false : itemToBoolean(obj[0]);
}

/**
 * Evaluates a collection where a Boolean is expected, per FHIRPath "Singleton Evaluation of Collections":
 * a single Boolean is its value, any other single item is true, and an empty collection is empty.
 * See: https://hl7.org/fhirpath/#singleton-evaluation-of-collections
 * @param collection - The collection to evaluate.
 * @returns The boolean value, or undefined if the collection is empty.
 */
export function toSingletonBoolean(collection: TypedValue[]): boolean | undefined {
  const item = singleton(collection);
  return item ? itemToBoolean(item) : undefined;
}

function itemToBoolean(item: TypedValue): boolean {
  const value = item.value?.valueOf();
  return typeof value === 'boolean' ? value : value !== undefined && value !== null;
}

export function singleton(collection: TypedValue[], type?: string): TypedValue | undefined {
  if (collection.length === 0) {
    return undefined;
  } else if (collection.length > 1) {
    const ofTypePhrase = type ? `(${type})` : '';
    throw new Error(`Expected singleton${ofTypePhrase}, but found ${collection.length} values`);
  } else if (type && collection[0].type !== type) {
    throw new Error(`Expected singleton(${type}), but found ${collection[0].type} value`);
  } else {
    return collection[0];
  }
}

export interface GetTypedPropertyValueOptions {
  /** (optional) URL of a resource profile for type resolution */
  profileUrl?: string;
}

/**
 * Returns the value of the property and the property type.
 * Some property definitions support multiple types.
 * For example, "Observation.value[x]" can be "valueString", "valueInteger", "valueQuantity", etc.
 * According to the spec, there can only be one property for a given element definition.
 * This function returns the value and the type.
 * @param input - The base context (FHIR resource or backbone element).
 * @param path - The property path.
 * @param options - (optional) Additional options
 * @returns The value of the property and the property type.
 */
export function getTypedPropertyValue(
  input: TypedValue,
  path: string,
  options?: GetTypedPropertyValueOptions
): TypedValue[] | TypedValue | undefined {
  if (!input.value) {
    return undefined;
  }

  const elementDefinition = getElementDefinition(input.type, path, options?.profileUrl);
  if (elementDefinition) {
    return getTypedPropertyValueWithSchema(input, path, elementDefinition);
  }

  return getTypedPropertyValueWithoutSchema(input, path);
}

/**
 * Returns the value of the property and the property type using a type schema.
 * @param typedValue - The base context (FHIR resource or backbone element).
 * @param path - The property path.
 * @param element - The property element definition.
 * @returns The value of the property and the property type.
 */
export function getTypedPropertyValueWithSchema(
  typedValue: TypedValue,
  path: string,
  element: InternalSchemaElement
): TypedValue[] | TypedValue | undefined {
  // Consider the following cases of the inputs:

  // "path" input types:
  // 1. Simple path, e.g., "name"
  // 2. Choice-of-type without type, e.g., "value[x]"
  // 3. Choice-of-type with type, e.g., "valueBoolean"

  // "element" can be either:
  // 1. Full ElementDefinition from a well-formed StructureDefinition
  // 2. Partial ElementDefinition from base-schema.json

  // "types" input types:
  // 1. Simple single type, e.g., "string"
  // 2. Choice-of-type with full array of types, e.g., ["string", "integer", "Quantity"]
  // 3. Choice-of-type with single array of types, e.g., ["Quantity"]

  // Note that FHIR Profiles can define a single type for a choice-of-type element.
  // e.g. https://build.fhir.org/ig/HL7/US-Core/StructureDefinition-us-core-birthsex.html
  // Therefore, cannot only check for endsWith('[x]') since FHIRPath uses this code path
  // with a path of 'value' and expects Choice of Types treatment

  const value = typedValue.value;
  const types = element.type;
  if (!types || types.length === 0) {
    return undefined;
  }

  if (element.xmlName !== undefined) {
    return getXmlPropertyValue(value, element);
  }

  // The path parameter can be in both "value[x]" form and "valueBoolean" form.
  // So we need to use the element path to find the property key and type.
  const propertyKey = findPropertyKey(value, getElementPropertyKeys(element));
  if (!propertyKey) {
    return undefined;
  }

  let resultValue: any = value[propertyKey.name];
  const primitiveExtension: Extension[] | undefined = value[propertyKey.extName];
  const resultType = propertyKey.type;

  // When checking for primitive extensions, we must use the "resolved" path.
  // In the case of [x] choice-of-type, the type must be resolved to a single type.
  if (primitiveExtension) {
    if (Array.isArray(resultValue)) {
      // Slice to avoid mutating the array in the input value
      resultValue = resultValue.slice();
      for (let i = 0; i < Math.max(resultValue.length, primitiveExtension.length); i++) {
        resultValue[i] = assignPrimitiveExtension(resultValue[i], primitiveExtension[i]);
      }
    } else if (!resultValue && Array.isArray(primitiveExtension)) {
      resultValue = primitiveExtension.slice();
      for (let i = 0; i < primitiveExtension.length; i++) {
        resultValue[i] = assignPrimitiveExtension(undefined, primitiveExtension[i]);
      }
    } else {
      resultValue = assignPrimitiveExtension(resultValue, primitiveExtension);
    }
  }

  if (isEmpty(resultValue)) {
    return undefined;
  }

  if (Array.isArray(resultValue)) {
    return resultValue.map((element) => toTypedValueWithType(element, resultType));
  } else {
    return toTypedValueWithType(resultValue, resultType);
  }
}

function toTypedValueWithType(value: any, type: string): TypedValue {
  if (type === 'Resource' && isResource(value)) {
    type = value.resourceType;
  }
  return { type, value };
}

interface ElementPropertyKey {
  /** Resolved type code, with Element and BackboneElement resolved to the element's first type */
  readonly type: string;
  /** JSON property name, e.g. "given" or "valueString" */
  readonly name: string;
  /** Primitive extension property name, e.g. "_given" or "_valueString" */
  readonly extName: string;
}

interface ElementPropertyKeys {
  /** Set for elements that are not choice-of-type */
  readonly single?: ElementPropertyKey;
  /** Set for choice-of-type elements with few types, in declared type order */
  readonly candidates?: readonly ElementPropertyKey[];
  /** Set for choice-of-type elements with many types; both "valueString" and "_valueString" map to the same key */
  readonly byName?: Map<string, ElementPropertyKey>;
}

/**
 * Choice-of-type elements with at most this many types probe each candidate name in declared order.
 * Larger ones scan the object's keys instead. In R4, choice elements allow at most 12 types, except for
 * ~50-type elements such as Extension.value[x], whose holding objects are small.
 */
const MAX_PROBED_CANDIDATES = 16;

// Building property name strings on every lookup is expensive, so compute them once per element.
// Schema elements are not mutated after parsing, so entries never go stale.
const elementPropertyKeysCache = new WeakMap<InternalSchemaElement, ElementPropertyKeys>();

function getElementPropertyKeys(element: InternalSchemaElement): ElementPropertyKeys {
  let keys = elementPropertyKeysCache.get(element);
  if (!keys) {
    keys = buildElementPropertyKeys(element);
    elementPropertyKeysCache.set(element, keys);
  }
  return keys;
}

function buildElementPropertyKeys(element: InternalSchemaElement): ElementPropertyKeys {
  const firstType = element.type[0].code;
  const lastPathSegment = element.path.substring(element.path.lastIndexOf('.') + 1);
  if (!lastPathSegment.endsWith('[x]')) {
    return {
      single: { type: firstType, name: lastPathSegment, extName: getPrimitiveExtensionKey(lastPathSegment) },
    };
  }
  const baseName = lastPathSegment.slice(0, -3);
  const candidates: ElementPropertyKey[] = [];
  const byName = new Map<string, ElementPropertyKey>();
  for (const { code } of element.type) {
    const name = baseName + capitalize(code);
    if (!byName.has(name)) {
      const type = code === 'Element' || code === 'BackboneElement' ? firstType : code;
      const key = { type, name, extName: getPrimitiveExtensionKey(name) };
      candidates.push(key);
      byName.set(name, key);
      byName.set(key.extName, key);
    }
  }
  return candidates.length > MAX_PROBED_CANDIDATES ? { byName } : { candidates };
}

/**
 * Finds the property key present in the value.
 * Valid FHIR has at most one choice-of-type property per element. If several are present, the first declared type wins,
 * except for elements with more than MAX_PROBED_CANDIDATES types, where the first matching object key wins.
 * @param value - The object holding the property.
 * @param keys - The candidate property keys of the element.
 * @returns The matching property key, if any.
 */
function findPropertyKey(value: Record<string, unknown>, keys: ElementPropertyKeys): ElementPropertyKey | undefined {
  const single = keys.single;
  if (single) {
    return value[single.name] !== undefined || value[single.extName] !== undefined ? single : undefined;
  }
  const candidates = keys.candidates;
  if (candidates) {
    for (const key of candidates) {
      if (value[key.name] !== undefined || value[key.extName] !== undefined) {
        return key;
      }
    }
    return undefined;
  }
  const byName = keys.byName as Map<string, ElementPropertyKey>;
  for (const key in value) {
    if (byName.has(key) && value[key] !== undefined) {
      return byName.get(key);
    }
  }
  return undefined;
}

/**
 * Returns the value of the property and the property type using a type schema.
 * Note that because the type schema is not available, this function may be inaccurate.
 * In some cases, that is the desired behavior.
 * @param typedValue - The base context (FHIR resource or backbone element).
 * @param path - The property path.
 * @returns The value of the property and the property type.
 */
export function getTypedPropertyValueWithoutSchema(
  typedValue: TypedValue,
  path: string
): TypedValue[] | TypedValue | undefined {
  const input = typedValue.value;
  if (!input || typeof input !== 'object') {
    return undefined;
  }

  let result: TypedValue[] | TypedValue | undefined = undefined;

  if (path in input) {
    const propertyValue = (input as { [key: string]: unknown })[path];
    if (Array.isArray(propertyValue)) {
      result = propertyValue.map(toTypedValue);
    } else {
      result = toTypedValue(propertyValue);
    }
  } else {
    // Only support property names that would be valid types
    // Examples:
    // value + valueString = ok, because "string" is valid
    // value + valueDecimal = ok, because "decimal" is valid
    // id + identifier = not ok, because "entifier" is not a valid type
    // resource + resourceType = not ok, because "type" is not a valid type
    const trimmedPath = path.endsWith('[x]') ? path.substring(0, path.length - 3) : path;
    const propertyTypesBySuffix = getPropertyTypesBySuffix();
    for (const key in input) {
      if (key.startsWith(trimmedPath)) {
        const propertyType = propertyTypesBySuffix.get(key.slice(trimmedPath.length));
        if (propertyType) {
          const propertyValue: unknown = input[key];
          if (Array.isArray(propertyValue)) {
            result = propertyValue.map((v) => ({ type: propertyType, value: v }));
          } else {
            result = { type: propertyType, value: propertyValue };
          }
          break;
        }
      }
    }
  }

  if (Array.isArray(result)) {
    if (result.length === 0 || isEmpty(result[0])) {
      return undefined;
    }
  } else if (isEmpty(result)) {
    return undefined;
  }

  return result;
}

let propertyTypesBySuffixCache: Map<string, string> | undefined;

/**
 * Returns a map from capitalized property type to property type, e.g. "Quantity" in "valueQuantity" to "Quantity".
 * Built lazily because PropertyType is not yet initialized when this module is first evaluated.
 * @returns Map from choice-of-type property name suffix to property type.
 */
function getPropertyTypesBySuffix(): Map<string, string> {
  if (!propertyTypesBySuffixCache) {
    propertyTypesBySuffixCache = new Map();
    for (const propertyType of Object.values(PropertyType)) {
      const suffix = capitalize(propertyType);
      if (!propertyTypesBySuffixCache.has(suffix)) {
        propertyTypesBySuffixCache.set(suffix, propertyType);
      }
    }
  }
  return propertyTypesBySuffixCache;
}

/**
 * Returns the set key for a number. Numbers are equal within 1e-8 (see fhirPathEquals), so the key is the value
 * rounded to that tolerance. Values within 1e-8 of each other usually, but not always, share a key.
 * @param value - The number.
 * @returns The set key.
 */
function toNumberKey(value: number): number {
  const rounded = Math.round(value * 1e8) / 1e8;
  return Number.isFinite(rounded) ? rounded : value;
}

function sortKeys(_key: string, value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return value;
  }
  const sorted: Record<string, unknown> = {};
  // Object keys are unique, so a code-unit comparison gives a total order without locale rules
  for (const key of Object.keys(value).sort((a, b) => (a < b ? -1 : 1))) {
    sorted[key] = (value as Record<string, unknown>)[key];
  }
  return sorted;
}

/**
 * A set of FHIRPath values using FHIRPath equality. Primitives are keyed by value and complex values by JSON
 * with sorted keys, so lookups stay linear. Quantities allow a tolerance and unit aliases, so they are compared pairwise.
 */
export class TypedValueSet {
  private readonly primitives = new Set<unknown>();
  private readonly objects = new Set<string>();
  private readonly quantities: TypedValue[] = [];

  constructor(items: TypedValue[] = []) {
    for (const item of items) {
      this.add(item);
    }
  }

  has(item: TypedValue): boolean {
    const value = item.value?.valueOf();
    if (isQuantity(value)) {
      return this.quantities.some((other) => toJsBoolean(fhirPathEquals(item, other)));
    }
    if (typeof value === 'object' && value !== null) {
      return this.objects.has(JSON.stringify(value, sortKeys));
    }
    if (typeof value === 'number') {
      return !Number.isNaN(value) && this.primitives.has(toNumberKey(value));
    }
    return this.primitives.has(value);
  }

  /**
   * Adds a value to the set.
   * @param item - The value to add.
   * @returns True if the value was added, false if an equal value was already in the set.
   */
  add(item: TypedValue): boolean {
    if (this.has(item)) {
      return false;
    }
    const value = item.value?.valueOf();
    if (isQuantity(value)) {
      this.quantities.push(item);
    } else if (typeof value === 'object' && value !== null) {
      this.objects.add(JSON.stringify(value, sortKeys));
    } else {
      this.primitives.add(typeof value === 'number' ? toNumberKey(value) : value);
    }
    return true;
  }
}

/**
 * Removes duplicates in array using FHIRPath equality rules.
 * @param arr - The input array.
 * @returns The result array with duplicates removed.
 */
export function removeDuplicates(arr: TypedValue[]): TypedValue[] {
  const seen = new TypedValueSet();
  return arr.filter((item) => seen.add(item));
}

/**
 * Returns a negated FHIRPath boolean expression.
 * @param input - The input array.
 * @returns The negated type value array.
 */
export function fhirPathNot(input: TypedValue[]): TypedValue[] {
  return booleanToTypedValue(!toJsBoolean(input));
}

/**
 * Determines if two arrays are equal according to FHIRPath equality rules.
 * @param x - The first array.
 * @param y - The second array.
 * @returns FHIRPath true if the arrays are equal.
 */
export function fhirPathArrayEquals(x: TypedValue[], y: TypedValue[]): TypedValue[] {
  if (x.length === 0 || y.length === 0) {
    return [];
  }
  if (x.length !== y.length) {
    return booleanToTypedValue(false);
  }
  if (x.length === 1) {
    // Single values can be incomparable (quantities with different dimensions), which is empty
    return fhirPathEquals(x[0], y[0]);
  }
  return booleanToTypedValue(x.every((val, index) => toJsBoolean(fhirPathEquals(val, y[index]))));
}

/**
 * Determines if two arrays are not equal according to FHIRPath equality rules.
 * @param x - The first array.
 * @param y - The second array.
 * @returns FHIRPath true if the arrays are not equal.
 */
export function fhirPathArrayNotEquals(x: TypedValue[], y: TypedValue[]): TypedValue[] {
  if (x.length === 0 || y.length === 0) {
    return [];
  }
  if (x.length !== y.length) {
    return booleanToTypedValue(true);
  }
  if (x.length === 1) {
    const equal = fhirPathEquals(x[0], y[0]);
    return equal.length === 0 ? [] : booleanToTypedValue(!equal[0].value);
  }
  return booleanToTypedValue(x.some((val, index) => !toJsBoolean(fhirPathEquals(val, y[index]))));
}

/**
 * Determines if two values are equal according to FHIRPath equality rules.
 * @param x - The first value.
 * @param y - The second value.
 * @returns True if equal.
 */
export function fhirPathEquals(x: TypedValue, y: TypedValue): TypedValue[] {
  const xValue = x.value?.valueOf();
  const yValue = y.value?.valueOf();
  if (typeof xValue === 'number' && typeof yValue === 'number') {
    return booleanToTypedValue(Math.abs(xValue - yValue) < 1e-8);
  }
  if (isQuantity(xValue) && isQuantity(yValue)) {
    const equal = quantityEquals(xValue, yValue);
    return equal === undefined ? [] : booleanToTypedValue(equal);
  }
  if (typeof xValue === 'object' && typeof yValue === 'object') {
    return booleanToTypedValue(deepEquals(xValue, yValue));
  }
  return booleanToTypedValue(xValue === yValue);
}

/**
 * Determines if two arrays are equivalent according to FHIRPath equality rules.
 * @param x - The first array.
 * @param y - The second array.
 * @returns FHIRPath true if the arrays are equivalent.
 */
export function fhirPathArrayEquivalent(x: TypedValue[], y: TypedValue[]): TypedValue[] {
  if (x.length === 0 && y.length === 0) {
    return booleanToTypedValue(true);
  }
  if (x.length !== y.length) {
    return booleanToTypedValue(false);
  }
  const xSorted = x.toSorted(fhirPathEquivalentCompare);
  const ySorted = y.toSorted(fhirPathEquivalentCompare);
  for (let i = 0; i < xSorted.length; i++) {
    if (!toJsBoolean(fhirPathEquivalent(xSorted[i], ySorted[i]))) {
      return booleanToTypedValue(false);
    }
  }
  return booleanToTypedValue(true);
}

/**
 * Determines if two values are equivalent according to FHIRPath equality rules.
 * @param x - The first value.
 * @param y - The second value.
 * @returns True if equivalent.
 */
export function fhirPathEquivalent(x: TypedValue, y: TypedValue): TypedValue[] {
  const { type: xType, value: xValueRaw } = x;
  const { type: yType, value: yValueRaw } = y;
  const xValue = xValueRaw?.valueOf();
  const yValue = yValueRaw?.valueOf();

  if (typeof xValue === 'number' && typeof yValue === 'number') {
    // Use more generous threshold than equality
    // Decimal: values must be equal, comparison is done on values rounded to the precision of the least precise operand.
    // Trailing zeroes after the decimal are ignored in determining precision.
    return booleanToTypedValue(Math.abs(xValue - yValue) < 0.01);
  }
  if (isQuantity(xValue) && isQuantity(yValue)) {
    return booleanToTypedValue(quantityEquivalent(xValue, yValue));
  }

  if (xType === 'Coding' && yType === 'Coding') {
    if (typeof xValue !== 'object' || typeof yValue !== 'object') {
      return booleanToTypedValue(false);
    }
    // "In addition, for Coding values, equivalence is defined based on the code and system elements only.
    // The version, display, and userSelected elements are ignored for the purposes of determining Coding equivalence."
    // Source: https://hl7.org/fhir/fhirpath.html#changes

    // We need to check if both `code` and `system` are equivalent.
    // If both have undefined `system` fields, If so, then the two's `system` values must be compared.
    // Essentially they must both be `undefined` or both the same.
    return booleanToTypedValue(
      (xValue as Coding).code === (yValue as Coding).code && (xValue as Coding).system === (yValue as Coding).system
    );
  }

  if (typeof xValue === 'object' && typeof yValue === 'object') {
    return booleanToTypedValue(deepEquivalent({ ...xValue, id: undefined }, { ...yValue, id: undefined }));
  }
  if (typeof xValue === 'string' && typeof yValue === 'string') {
    // String: the strings must be the same, ignoring case and locale, and normalizing whitespace
    // (see String Equivalence for more details).
    return booleanToTypedValue(xValue.toLowerCase() === yValue.toLowerCase());
  }
  return booleanToTypedValue(xValue === yValue);
}

/**
 * Returns the sort order of two values for FHIRPath array equivalence.
 * @param x - The first value.
 * @param y - The second value.
 * @returns The sort order of the values.
 */
function fhirPathEquivalentCompare(x: TypedValue, y: TypedValue): number {
  const xValue = x.value?.valueOf();
  const yValue = y.value?.valueOf();
  if (typeof xValue === 'number' && typeof yValue === 'number') {
    return xValue - yValue;
  }
  if (typeof xValue === 'string' && typeof yValue === 'string') {
    return xValue.localeCompare(yValue);
  }
  return 0;
}

/**
 * Determines if the typed value is the desired type.
 * @param typedValue - The typed value to check.
 * @param desiredType - The desired type name.
 * @returns True if the typed value is of the desired type.
 */
export function fhirPathIs(typedValue: TypedValue, desiredType: string): boolean {
  const { value } = typedValue;
  if (value === undefined || value === null) {
    return false;
  }

  let cleanType = desiredType;

  if (cleanType.startsWith('System.')) {
    cleanType = cleanType.substring('System.'.length);
  }

  if (cleanType.startsWith('FHIR.')) {
    cleanType = cleanType.substring('FHIR.'.length);
  }

  switch (cleanType) {
    case 'Boolean':
      return typeof value === 'boolean';
    case 'Decimal':
    case 'Integer':
      return typeof value === 'number';
    case 'Date':
      return isDateString(value);
    case 'DateTime':
      return isDateTimeString(value);
    case 'Time':
      return typeof value === 'string' && !!/^T\d/.exec(value);
    case 'Period':
      return isPeriod(value);
    case 'Quantity':
      return isQuantity(value);
    default:
      return typedValue.type === cleanType || (typeof value === 'object' && value?.resourceType === cleanType);
  }
}

/**
 * Returns true if the input value is a YYYY-MM-DD date string.
 * @param input - Unknown input value.
 * @returns True if the input is a date string.
 */
export function isDateString(input: unknown): input is string {
  return typeof input === 'string' && !!validationRegexes.date.exec(input);
}

/**
 * Returns true if the input value is a YYYY-MM-DDThh:mm:ss.sssZ date/time string.
 * @param input - Unknown input value.
 * @returns True if the input is a date/time string.
 */
export function isDateTimeString(input: unknown): input is string {
  return typeof input === 'string' && !!validationRegexes.dateTime.exec(input);
}

/**
 * Determines if the input is a Period object.
 * This is heuristic based, as we do not have strong typing at runtime.
 * @param input - The input value.
 * @returns True if the input is a period.
 */
export function isPeriod(input: unknown): input is Period {
  return !!(
    input &&
    typeof input === 'object' &&
    (('start' in input && isDateTimeString(input.start)) || ('end' in input && isDateTimeString(input.end)))
  );
}

/**
 * Tries to convert an unknown input value to a Period object.
 * @param input - Unknown input value.
 * @returns A Period object or undefined.
 */
export function toPeriod(input: unknown): Period | undefined {
  if (isDateString(input) || isDateTimeString(input)) {
    return {
      start: dateStringToInstantString(input, '0000-01-01T00:00:00.000'),
      end: dateStringToInstantString(input, 'xxxx-12-31T23:59:59.999'),
    };
  }
  if (isPeriod(input)) {
    return {
      start: input.start ? dateStringToInstantString(input.start, '0000-01-01T00:00:00.000') : undefined,
      end: input.end ? dateStringToInstantString(input.end, 'xxxx-12-31T23:59:59.999') : undefined,
    };
  }
  return undefined;
}

function dateStringToInstantString(input: string, fill: string): string {
  // For any input with a time zone offset, we need to normalize it to "Z" time zone.
  // The time zone offset is valid, but for this function to work as expected, we need to normalize.
  // Note that the "+" or "-" comes after the seconds, so we must check after the "T" character.
  let timezone = 'Z';
  const tzDelimiter = Math.max(input.indexOf('+', 10), input.indexOf('-', 10));
  if (tzDelimiter > -1) {
    timezone = input.substring(tzDelimiter);
    input = input.substring(0, tzDelimiter);
  } else if (input.endsWith('Z')) {
    input = input.substring(0, input.length - 1);
  }

  // Input can be any subset of YYYY-MM-DDThh:mm:ss.sssZ
  const instant = input + fill.substring(input.length) + timezone;
  return new Date(instant).toISOString();
}

/**
 * Determines if the input is a Quantity object.
 * This is heuristic based, as we do not have strong typing at runtime.
 * @param input - The input value.
 * @returns True if the input is a quantity.
 */
export function isQuantity(input: unknown): input is Quantity {
  return !!(input && typeof input === 'object' && 'value' in input && typeof (input as Quantity).value === 'number');
}

const CALENDAR_KEYWORD = /^(year|month|week|day|hour|minute|second|millisecond)s?$/;

/**
 * Returns true if the unit is a FHIRPath calendar duration keyword, such as "day" or "days".
 * @param unit - The unit.
 * @returns True if the unit is a calendar keyword.
 */
export function isCalendarKeyword(unit: string): boolean {
  return CALENDAR_KEYWORD.test(unit);
}

// Calendar durations of a week or less equal their UCUM units; years and months are only equivalent (~)
const CALENDAR_UCUM_UNITS: Record<string, string> = {
  week: 'wk',
  day: 'd',
  hour: 'h',
  minute: 'min',
  second: 's',
  millisecond: 'ms',
};
const CALENDAR_UCUM_UNITS_EQUIVALENT: Record<string, string> = { ...CALENDAR_UCUM_UNITS, year: 'a', month: 'mo' };

/**
 * Returns the unit of a quantity for checking whether two quantities have the same unit:
 * the UCUM code if present, otherwise the unit. Calendar keywords such as `{days}` map to their UCUM unit
 * (`d`), except years and months, which map to `a` and `mo` only for equivalence.
 * A quantity without a unit has the unit "1".
 * @param quantity - The quantity.
 * @param equivalent - True to use the equivalence (~) rules for years and months.
 * @returns The unit key.
 */
export function getQuantityUnitKey(quantity: Quantity, equivalent = false): string {
  // Money has the same shape as Quantity, with a currency instead of a unit
  const unit = quantity.code ?? quantity.unit ?? (quantity as Money).currency ?? '1';
  const keyword = /^\{(\w+?)s?\}$/.exec(unit)?.[1];
  if (!keyword || !isCalendarKeyword(keyword)) {
    return unit;
  }
  return (equivalent ? CALENDAR_UCUM_UNITS_EQUIVALENT : CALENDAR_UCUM_UNITS)[keyword] ?? `{${keyword}}`;
}

/**
 * Returns true if two quantities have the same unit: the same unit key (see getQuantityUnitKey),
 * or a unit on one that matches the unit or code of the other.
 * @param x - The first quantity.
 * @param y - The second quantity.
 * @param equivalent - True to use the equivalence (~) rules for calendar durations.
 * @returns True if the quantities have the same unit.
 */
export function isSameQuantityUnit(x: Quantity, y: Quantity, equivalent = false): boolean {
  return (
    getQuantityUnitKey(x, equivalent) === getQuantityUnitKey(y, equivalent) ||
    (!!x.unit && (x.unit === y.unit || x.unit === y.code)) ||
    (!!x.code && x.code === y.unit)
  );
}

export function isQuantityEquivalent(x: Quantity, y: Quantity, equivalent = false): boolean {
  return Math.abs((x.value as number) - (y.value as number)) < 0.01 && isSameQuantityUnit(x, y, equivalent);
}

function getQuantityUcumUnit(quantity: Quantity): UcumUnit | undefined {
  return parseUcumUnit(getQuantityUnitKey(quantity));
}

/**
 * Converts two quantities with different units to values in the same base unit.
 * Calendar years and months only compare with the same unit, so they are not converted.
 * @param x - The first quantity.
 * @param y - The second quantity.
 * @returns The two values in base units, or undefined if the units do not convert.
 */
function toBaseValues(x: Quantity, y: Quantity): [number, number] | undefined {
  const xUnit = getQuantityUcumUnit(x);
  const yUnit = getQuantityUcumUnit(y);
  if (!xUnit || !yUnit || !isSameDimension(xUnit, yUnit) || isCalendarMonthUnit(xUnit)) {
    return undefined;
  }
  return [(x.value as number) * xUnit.factor, (y.value as number) * yUnit.factor];
}

/**
 * Compares two quantities, converting units where possible.
 * @param x - The first quantity.
 * @param y - The second quantity.
 * @returns A negative number, zero or a positive number if x is less than, equal to or greater than y;
 * or undefined if the quantities are not comparable.
 */
export function compareQuantities(x: Quantity, y: Quantity): number | undefined {
  if (isSameQuantityUnit(x, y)) {
    return (x.value as number) - (y.value as number);
  }
  const values = toBaseValues(x, y);
  if (!values) {
    return undefined;
  }
  const [a, b] = values;
  // Ignore floating point noise from the conversion, such as 3.0300000000000002 'm' vs 3.03 'm'
  return Math.abs(a - b) <= 1e-12 * Math.max(Math.abs(a), Math.abs(b)) ? 0 : a - b;
}

/**
 * Returns true if two quantities are equal (=), converting units where possible.
 * @param x - The first quantity.
 * @param y - The second quantity.
 * @returns True or false, or undefined if both units are supported but the quantities are not comparable.
 */
function quantityEquals(x: Quantity, y: Quantity): boolean | undefined {
  if (isSameQuantityUnit(x, y)) {
    return isQuantityEquivalent(x, y);
  }
  const comparison = compareQuantities(x, y);
  if (comparison !== undefined) {
    return comparison === 0;
  }
  // An unsupported unit is only equal to itself
  return getQuantityUcumUnit(x) && getQuantityUcumUnit(y) ? undefined : false;
}

/**
 * Returns true if two quantities are equivalent (~): values are converted to the unit of x, then compared
 * at the precision of the least precise value. Quantities that are not comparable are not equivalent.
 * @param x - The first quantity.
 * @param y - The second quantity.
 * @returns True if the quantities are equivalent.
 */
function quantityEquivalent(x: Quantity, y: Quantity): boolean {
  if (isSameQuantityUnit(x, y, true)) {
    return isQuantityEquivalent(x, y, true);
  }
  const values = toBaseValues(x, y);
  if (!values) {
    return false;
  }
  const xFactor = (getQuantityUcumUnit(x) as UcumUnit).factor;
  const yFactor = (getQuantityUcumUnit(y) as UcumUnit).factor;
  // Precision of y in x's unit: 4040 'mg' (whole mg) is 3 decimals in g; 4 'g' is -3 decimals in mg.
  // Round up for factors that are not powers of ten, so 1 '[lb_av]' is whole 100 g, not whole kg.
  // The epsilon keeps log10(1000) = 2.9999999999999996 at 3.
  const yDecimals = countDecimals(y.value as number) + Math.ceil(Math.log10(xFactor / yFactor) - 1e-9);
  const decimals = Math.min(countDecimals(x.value as number), yDecimals);
  return roundTo(values[0] / xFactor, decimals) === roundTo(values[1] / xFactor, decimals);
}

function countDecimals(value: number): number {
  const [mantissa, exponent] = String(value).split('e');
  const decimals = mantissa.split('.')[1]?.length ?? 0;
  return Math.max(0, decimals - Number(exponent ?? 0));
}

function roundTo(value: number, decimals: number): number {
  if (decimals < 0) {
    const scale = 10 ** -decimals;
    return Math.round(value / scale) * scale;
  }
  return Number(value.toFixed(Math.min(decimals, 100)));
}

/**
 * Resource equality.
 * See: https://dmitripavlutin.com/how-to-compare-objects-in-javascript/#4-deep-equality
 * @param object1 - The first object.
 * @param object2 - The second object.
 * @returns True if the objects are equal.
 */
function deepEquals<T1 extends object, T2 extends object>(object1: T1, object2: T2): boolean {
  const keys1 = Object.keys(object1) as (keyof T1)[];
  const keys2 = Object.keys(object2) as (keyof T2)[];
  if (keys1.length !== keys2.length) {
    return false;
  }
  for (const key of keys1) {
    const val1 = object1[key] as unknown;
    const val2 = object2[key as unknown as keyof T2] as unknown;
    if (isObject(val1) && isObject(val2)) {
      if (!deepEquals(val1, val2)) {
        return false;
      }
    } else if (val1 !== val2) {
      return false;
    }
  }
  return true;
}

/**
 * Deep equivalence: like deepEquals, but strings are compared ignoring case and numbers within 0.01.
 * @param a - The first value.
 * @param b - The second value.
 * @returns True if the values are equivalent.
 */
function deepEquivalent(a: unknown, b: unknown): boolean {
  if (typeof a === 'string' && typeof b === 'string') {
    return a.toLowerCase() === b.toLowerCase();
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) < 0.01;
  }
  if (!isObject(a) || !isObject(b)) {
    return a === b;
  }
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) {
    return false;
  }
  return keys.every((key) => deepEquivalent((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

function isObject(obj: unknown): obj is object {
  return obj !== null && typeof obj === 'object';
}

function assignPrimitiveExtension(target: any, primitiveExtension: any): any {
  if (primitiveExtension) {
    if (typeof primitiveExtension !== 'object') {
      throw new Error('Primitive extension must be an object');
    }
    return safeAssign(target ?? {}, primitiveExtension);
  }
  return target;
}

/**
 * For primitive string, number, boolean, the return value will be the corresponding
 * `String`, `Number`, or `Boolean` version of the type.
 * @param target - The value to have `source` properties assigned to.
 * @param source - An object to be assigned to `target`.
 * @returns The `target` value with the properties of `source` assigned to it.
 */
function safeAssign(target: unknown, source: Record<string, unknown>): object {
  // Copy object targets and box primitives so neither the caller's value nor `source` is modified
  const result = isObject(target) ? { ...target } : Object(target);
  if (!Object.hasOwn(source, '__proto__') && !Object.hasOwn(source, 'constructor')) {
    return Object.assign(result, source);
  }
  for (const key of Object.keys(source)) {
    if (key !== '__proto__' && key !== 'constructor') {
      result[key] = source[key];
    }
  }
  return result;
}
