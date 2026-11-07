// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { GetTypedPropertyValueOptions } from '../fhirpath/utils';
import { getTypedPropertyValue, getTypedPropertyValueWithSchema } from '../fhirpath/utils';
import type { TypedValue } from '../types';
import { isResource } from '../types';
import type { InternalSchemaElement, InternalTypeSchema } from './types';
import { getDataType, tryGetDataType } from './types';
import { isPrimitiveType } from './validation';
import { getXmlLogicalName } from './xml';

export interface CrawlerVisitor {
  onEnterObject?: (path: string, value: TypedValueWithPath, schema: InternalTypeSchema) => void;
  onExitObject?: (path: string, value: TypedValueWithPath, schema: InternalTypeSchema) => void;
  onEnterResource?: (path: string, value: TypedValueWithPath, schema: InternalTypeSchema) => void;
  onExitResource?: (path: string, value: TypedValueWithPath, schema: InternalTypeSchema) => void;
  visitProperty: (
    parent: TypedValueWithPath,
    key: string,
    path: string,
    propertyValues: (TypedValueWithPath | TypedValueWithPath[])[],
    schema: InternalTypeSchema
  ) => void;
}

export interface AsyncCrawlerVisitor {
  onEnterObject?: (path: string, value: TypedValueWithPath, schema: InternalTypeSchema) => Promise<void>;
  onExitObject?: (path: string, value: TypedValueWithPath, schema: InternalTypeSchema) => Promise<void>;
  onEnterResource?: (path: string, value: TypedValueWithPath, schema: InternalTypeSchema) => Promise<void>;
  onExitResource?: (path: string, value: TypedValueWithPath, schema: InternalTypeSchema) => Promise<void>;
  visitPropertyAsync: (
    parent: TypedValueWithPath,
    key: string,
    path: string,
    value: TypedValueWithPath | TypedValueWithPath[],
    schema: InternalTypeSchema
  ) => Promise<void>;
}

export interface CrawlerOptions {
  skipMissingProperties?: boolean;
  /**
   * Visit only the schema elements that are present in the object, plus absent ones with positive minimum cardinality.
   */
  skipAbsentOptionalProperties?: boolean;
  schema?: InternalTypeSchema;
  initialPath?: string;
}

/**
 * Crawls the typed value synchronously.
 * @param typedValue - The typed value to crawl.
 * @param visitor - The visitor functions to apply while crawling.
 * @param options - Options for how to crawl the typed value.
 */
export function crawlTypedValue(typedValue: TypedValue, visitor: CrawlerVisitor, options?: CrawlerOptions): void {
  new Crawler(typedValue, visitor, options).crawl();
}

/**
 * Crawls the typed value asynchronously.
 * @param typedValue - The typed value to crawl.
 * @param visitor - The visitor functions to apply while crawling.
 * @param options - Options for how to crawl the typed value.
 * @returns Promise to crawl the typed value.
 */
export function crawlTypedValueAsync(
  typedValue: TypedValue,
  visitor: AsyncCrawlerVisitor,
  options?: CrawlerOptions
): Promise<void> {
  return new AsyncCrawler(typedValue, visitor, options).crawl();
}

type PropertyValues = (TypedValueWithPath | TypedValueWithPath[])[];

const WITH_PATH = { withPath: true } as const;

/**
 * Returns the schema to crawl a property value as, preferring the inner (backbone) types of the parent schema.
 * @param schema - The schema of the object holding the property.
 * @param type - The type of the property value.
 * @returns The schema for the property value.
 */
function getPropertyValueSchema(schema: InternalTypeSchema, type: string): InternalTypeSchema {
  const innerTypes = schema.innerTypes;
  if (innerTypes) {
    for (const innerType of innerTypes) {
      if (innerType.name === type) {
        return innerType;
      }
    }
  }
  return getDataType(type);
}

/**
 * Looks up a property by schema element key.
 * @param parent - The object holding the property.
 * @param key - The schema element key, without dots.
 * @param baseElement - The element, if it is what `getTypedPropertyValue` would look up for `key`; skips that lookup.
 * @returns The property value(s).
 */
function getElementPropertyValue(
  parent: TypedValue,
  key: string,
  baseElement: InternalSchemaElement | undefined
): TypedValue | TypedValue[] | undefined {
  if (!baseElement) {
    return getTypedPropertyValue(parent, key);
  }
  return parent.value ? getTypedPropertyValueWithSchema(parent, key, baseElement) : undefined;
}

/**
 * Looks up a property for crawling by schema element key.
 * @param parent - The object holding the property.
 * @param key - The schema element key.
 * @param baseElement - The element, if it is what `getTypedPropertyValue` would look up for `key`.
 * @returns The property values to visit.
 */
function getElementProperty(
  parent: TypedValueWithPath,
  key: string,
  baseElement: InternalSchemaElement | undefined
): PropertyValues {
  if (key === '$this' || key.includes('.')) {
    return getNestedProperty(parent, key, WITH_PATH);
  }
  return [withPath(getElementPropertyValue(parent, key, baseElement), parent.path, key)];
}

/**
 * Looks up a property for crawling, unless it is both absent and optional.
 * @param parent - The object holding the property.
 * @param key - The schema element key.
 * @param element - The schema element.
 * @param isBaseSchema - Whether the element comes from the base schema of the parent's type.
 * @returns The property values to visit, or undefined if the property can be skipped.
 */
function getPropertyUnlessAbsentOptional(
  parent: TypedValueWithPath,
  key: string,
  element: InternalSchemaElement,
  isBaseSchema: boolean
): PropertyValues | undefined {
  if (key === '$this' || key.includes('.')) {
    return getNestedProperty(parent, key, WITH_PATH);
  }
  // If validating against the base schema, pass the element already in hand; otherwise look it up
  const value = getElementPropertyValue(parent, key, isBaseSchema ? element : undefined);
  if (value === undefined && element.min === 0) {
    return undefined;
  }
  return [withPath(value, parent.path, key)];
}

/**
 * Returns the values of a property of an XML logical model. Paths use the property's logical name
 * (e.g. "use" for `@_use`), so that they are valid FHIRPath on the model.
 * @param parent - The parsed XML element.
 * @param key - The property name in parsed XML.
 * @param element - The element definition.
 * @param name - The logical name of the property.
 * @param skipAbsentOptional - Return undefined for absent optional properties.
 * @returns The property values, or undefined if skipped.
 */
function getXmlProperty(
  parent: TypedValueWithPath,
  key: string,
  element: InternalSchemaElement,
  name: string,
  skipAbsentOptional: boolean | undefined
): PropertyValues | undefined {
  const value = parent.value ? getTypedPropertyValueWithSchema(parent, key, element) : undefined;
  if (value === undefined && element.min === 0 && skipAbsentOptional) {
    return undefined;
  }
  return [withPath(value, parent.path, name)];
}

/**
 * Returns whether the schema is the one `getTypedPropertyValue` uses for the object, so that its elements can be
 * passed straight to `getTypedPropertyValueWithSchema`. Profile schemas are not.
 * @param obj - The object being crawled.
 * @param schema - The schema the object is crawled with.
 * @returns True if the schema is the base schema of the object's type.
 */
function isBaseSchemaOf(obj: TypedValue, schema: InternalTypeSchema): boolean {
  return schema === tryGetDataType(obj.type);
}

class Crawler {
  private readonly root: TypedValue;
  private readonly visitor: CrawlerVisitor;
  private readonly schema: InternalTypeSchema;
  private readonly initialPath: string;
  private readonly excludeMissingProperties?: boolean;
  private readonly skipAbsentOptionalProperties?: boolean;

  constructor(root: TypedValue, visitor: CrawlerVisitor, options?: CrawlerOptions) {
    this.root = root;
    this.visitor = visitor;

    this.schema = options?.schema ?? getDataType(root.type);
    this.initialPath = options?.initialPath ?? this.schema.path;
    this.excludeMissingProperties = options?.skipMissingProperties;
    this.skipAbsentOptionalProperties = options?.skipAbsentOptionalProperties;
  }

  crawl(): void {
    this.crawlObject({ ...this.root, path: this.initialPath }, this.schema, this.initialPath);
  }

  private crawlObject(obj: TypedValueWithPath, schema: InternalTypeSchema, path: string): void {
    const objIsResource = isResource(obj.value);

    if (objIsResource && this.visitor.onEnterResource) {
      this.visitor.onEnterResource(path, obj, schema);
    }

    if (this.visitor.onEnterObject) {
      this.visitor.onEnterObject(path, obj, schema);
    }

    if (schema.xmlPropertyNames) {
      for (const key of Object.keys(schema.elements)) {
        const element = schema.elements[key];
        const name = getXmlLogicalName(element);
        const propertyValues = getXmlProperty(obj, key, element, name, this.skipAbsentOptionalProperties);
        if (propertyValues) {
          this.crawlPropertyValues(obj, key, schema, `${path}.${name}`, propertyValues);
        }
      }
    } else if (this.excludeMissingProperties) {
      for (const key of Object.keys(obj.value)) {
        this.crawlPropertyValues(obj, key, schema, `${path}.${key}`, getNestedProperty(obj, key, WITH_PATH));
      }
    } else if (this.skipAbsentOptionalProperties) {
      const isBaseSchema = isBaseSchemaOf(obj, schema);
      for (const key of schema.elementKeys ?? Object.keys(schema.elements)) {
        const propertyValues = getPropertyUnlessAbsentOptional(obj, key, schema.elements[key], isBaseSchema);
        if (propertyValues) {
          this.crawlPropertyValues(obj, key, schema, `${path}.${key}`, propertyValues);
        }
      }
    } else {
      const elements = isBaseSchemaOf(obj, schema) ? schema.elements : undefined;
      for (const key of schema.elementKeys ?? Object.keys(schema.elements)) {
        this.crawlPropertyValues(obj, key, schema, `${path}.${key}`, getElementProperty(obj, key, elements?.[key]));
      }
    }

    if (this.visitor.onExitObject) {
      this.visitor.onExitObject(path, obj, schema);
    }

    if (objIsResource && this.visitor.onExitResource) {
      this.visitor.onExitResource(path, obj, schema);
    }
  }

  private crawlPropertyValues(
    parent: TypedValueWithPath,
    key: string,
    schema: InternalTypeSchema,
    path: string,
    propertyValues: PropertyValues
  ): void {
    if (this.visitor.visitProperty) {
      this.visitor.visitProperty(parent, key, path, propertyValues, schema);
    }

    for (const propertyValue of propertyValues) {
      if (Array.isArray(propertyValue)) {
        for (const value of propertyValue) {
          this.crawlPropertyValue(value, path, schema);
        }
      } else {
        this.crawlPropertyValue(propertyValue, path, schema);
      }
    }
  }

  private crawlPropertyValue(value: TypedValueWithPath, path: string, schema: InternalTypeSchema): void {
    if (!isPrimitiveType(value.type)) {
      // Recursively crawl as the expected data type
      this.crawlObject(value, getPropertyValueSchema(schema, value.type), path);
    }
  }
}

class AsyncCrawler {
  private readonly root: TypedValue;
  private readonly visitor: AsyncCrawlerVisitor;
  private readonly schema: InternalTypeSchema;
  private readonly initialPath: string;
  private readonly excludeMissingProperties?: boolean;
  private readonly skipAbsentOptionalProperties?: boolean;

  constructor(root: TypedValue, visitor: AsyncCrawlerVisitor, options?: CrawlerOptions) {
    this.root = root;
    this.visitor = visitor;

    this.schema = options?.schema ?? getDataType(root.type);
    this.initialPath = options?.initialPath ?? this.schema.path;
    this.excludeMissingProperties = options?.skipMissingProperties;
    this.skipAbsentOptionalProperties = options?.skipAbsentOptionalProperties;
  }

  async crawl(): Promise<void> {
    return this.crawlObject({ ...this.root, path: this.initialPath }, this.schema, this.initialPath);
  }

  private async crawlObject(obj: TypedValueWithPath, schema: InternalTypeSchema, path: string): Promise<void> {
    const objIsResource = isResource(obj.value);

    if (objIsResource && this.visitor.onEnterResource) {
      await this.visitor.onEnterResource(path, obj, schema);
    }

    if (this.visitor.onEnterObject) {
      await this.visitor.onEnterObject(path, obj, schema);
    }

    if (schema.xmlPropertyNames) {
      for (const key of Object.keys(schema.elements)) {
        const element = schema.elements[key];
        const name = getXmlLogicalName(element);
        const propertyValues = getXmlProperty(obj, key, element, name, this.skipAbsentOptionalProperties);
        if (propertyValues) {
          await this.crawlPropertyValues(obj, key, schema, `${path}.${name}`, propertyValues);
        }
      }
    } else if (this.excludeMissingProperties && obj.value) {
      for (const key of Object.keys(obj.value)) {
        await this.crawlPropertyValues(obj, key, schema, `${path}.${key}`, getNestedProperty(obj, key, WITH_PATH));
      }
    } else if (this.skipAbsentOptionalProperties) {
      const isBaseSchema = isBaseSchemaOf(obj, schema);
      for (const key of schema.elementKeys ?? Object.keys(schema.elements)) {
        const propertyValues = getPropertyUnlessAbsentOptional(obj, key, schema.elements[key], isBaseSchema);
        if (propertyValues) {
          await this.crawlPropertyValues(obj, key, schema, `${path}.${key}`, propertyValues);
        }
      }
    } else {
      const elements = isBaseSchemaOf(obj, schema) ? schema.elements : undefined;
      for (const key of schema.elementKeys ?? Object.keys(schema.elements)) {
        await this.crawlPropertyValues(
          obj,
          key,
          schema,
          `${path}.${key}`,
          getElementProperty(obj, key, elements?.[key])
        );
      }
    }

    if (this.visitor.onExitObject) {
      await this.visitor.onExitObject(path, obj, schema);
    }

    if (objIsResource && this.visitor.onExitResource) {
      await this.visitor.onExitResource(path, obj, schema);
    }
  }

  private async crawlPropertyValues(
    parent: TypedValueWithPath,
    key: string,
    schema: InternalTypeSchema,
    path: string,
    propertyValues: PropertyValues
  ): Promise<void> {
    if (this.visitor.visitPropertyAsync) {
      for (const propertyValue of propertyValues) {
        await this.visitor.visitPropertyAsync(parent, key, path, propertyValue, schema);
      }
    }

    // Only await object values: awaiting a primitive would still cost a promise and a microtask per value
    for (const propertyValue of propertyValues) {
      if (Array.isArray(propertyValue)) {
        for (const value of propertyValue) {
          if (!isPrimitiveType(value.type)) {
            await this.crawlObject(value, getPropertyValueSchema(schema, value.type), path);
          }
        }
      } else if (!isPrimitiveType(propertyValue.type)) {
        await this.crawlObject(propertyValue, getPropertyValueSchema(schema, propertyValue.type), path);
      }
    }
  }
}

export function getNestedProperty(
  value: TypedValueWithPath | undefined,
  key: string,
  options: { profileUrl?: string; withPath: true }
): (TypedValueWithPath | TypedValueWithPath[])[];
export function getNestedProperty(
  value: TypedValue | undefined,
  key: string,
  options?: { profileUrl?: string; withPath?: false }
): (TypedValue | TypedValue[] | undefined)[];
export function getNestedProperty(
  value: TypedValue | undefined,
  key: string,
  options?: { profileUrl?: string; withPath?: boolean }
): (TypedValue | TypedValue[] | undefined)[] {
  if (value === undefined) {
    return [undefined];
  }

  if (key === '$this') {
    return [value];
  }

  const includePath = options?.withPath;
  const propertyGetter = includePath ? getTypedPropertyValueWithPath : getTypedPropertyValue;

  if (!key.includes('.')) {
    return [propertyGetter(value, key, options)];
  }

  const props = key.split('.');
  let propertyValues = [propertyGetter(value, props[0], options)];
  for (let i = 1; i < props.length; i++) {
    const prop = props[i];
    const next = [];
    for (const current of propertyValues) {
      if (Array.isArray(current)) {
        for (const element of current) {
          next.push(propertyGetter(element, prop, options));
        }
      } else if (current !== undefined && (!includePath || current.value !== undefined)) {
        next.push(propertyGetter(current, prop, options));
      }
    }
    propertyValues = next;
  }
  return propertyValues;
}

export function getTypedPropertyValueWithPath(
  input: TypedValue | TypedValueWithPath,
  path: string,
  options?: GetTypedPropertyValueOptions
): TypedValueWithPath[] | TypedValueWithPath {
  const parentPath = (input as TypedValueWithPath).path;
  return withPath(getTypedPropertyValue(input, path, options), parentPath, path);
}

export type TypedValueWithPath = TypedValue & { path: string };

/**
 * Adds paths to a property value, or an `undefined` placeholder carrying the path when the property is missing.
 * @param tv - The property value(s).
 * @param parentPath - The path of the object holding the property.
 * @param key - The property name.
 * @returns The property value(s) with paths.
 */
export function withPath(
  tv: TypedValue | TypedValue[] | undefined,
  parentPath: string | undefined,
  key: string
): TypedValueWithPath | TypedValueWithPath[] {
  const parentPrefix = parentPath ? parentPath + '.' : '';

  if (tv === undefined) {
    return { type: 'undefined', value: undefined, path: `${parentPrefix}${key}` };
  }

  if (Array.isArray(tv)) {
    return tv.map((v, idx) => ({ type: v.type, value: v.value, path: `${parentPrefix}${key}[${idx}]` }));
  }

  return { type: tv.type, value: tv.value, path: `${parentPrefix}${key}` };
}

/**
 * Translates a path emitted by this crawler into an RFC6902 JSON Patch pointer
 *
 * @param path - A path emitted from a Crawler
 * @returns pointer -An RFC6902 pointer describing the path
 */
export function pathToJSONPointer(path: string): string {
  // eslint-disable-next-line @typescript-eslint/prefer-string-starts-ends-with
  if (path[0] === path[0].toUpperCase()) {
    // Path starts with resource type, which should be removed from JSON Pointer
    const delimiter = path.indexOf('.');
    if (delimiter === -1) {
      // Root path
      return '';
    }
    path = path.slice(delimiter + 1);
  }
  return `.${path}` // Prepend a delimiter to match RFC6902
    .replaceAll('.', '/') // convert dot delimiters to slash delimiters
    .replaceAll(/\[(\d+)]/g, (m, g1) => `/${g1}`); // convert array syntax: `arr[0]` => `arr/0`
}
