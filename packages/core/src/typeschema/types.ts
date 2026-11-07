// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type {
  Bundle,
  Coding,
  ElementDefinition,
  ElementDefinitionBinding,
  Resource,
  ResourceType,
  StructureDefinition,
} from '@medplum/fhirtypes';
import type { DataTypesMap } from '../base-schema-utils';
import { inflateBaseSchema } from '../base-schema-utils';
import baseSchema from '../base-schema.json';
import { getElementName, isElementKey } from '../element-keys';
import { getTypedPropertyValue } from '../fhirpath/utils';
import { OperationOutcomeError, badRequest } from '../outcomes';
import type { TypedValue } from '../types';
import { getElementDefinitionTypeName, indexDefaultSearchParameters, isResourceTypeSchema } from '../types';
import { getExtension, isEmpty, isString } from '../utils';
import { applyXmlPropertyNames, indexXsiType, isXmlLogicalModel } from './xml';

/**
 * Internal representation of a non-primitive FHIR type, suitable for use in resource validation
 */
export interface InternalTypeSchema {
  name: string;
  type: string;
  path: string;
  title?: string;
  url?: string;
  version?: string;
  kind?: string;
  description?: string;
  elements: Record<string, InternalSchemaElement>;
  /** Keys of `elements`; iterate this instead of `Object.keys(elements)`, which hits V8's slow dictionary-mode path. */
  elementKeys?: string[];
  constraints?: Constraint[];
  parentType?: InternalTypeSchema;
  innerTypes: InternalTypeSchema[];
  summaryProperties?: Set<string>;
  mandatoryProperties?: Set<string>;
  /** For XML logical models, element names follow the XML parser convention (`@_attr`, `#text`); see `loadDataType`. */
  xmlPropertyNames?: boolean;
}

export interface InternalSchemaElement {
  description: string;
  path: string;
  min: number;
  max: number;
  isArray?: boolean;
  constraints?: Constraint[];
  type: ElementType[];
  slicing?: SlicingRules;
  fixed?: TypedValue;
  pattern?: TypedValue;
  binding?: ElementDefinitionBinding;
  /** True for elements represented as XML attributes, which are always strings in parsed XML. */
  xmlAttribute?: boolean;
  /** True for elements holding XML markup (e.g. CDA narrative), which parses to nested objects. */
  xmlMarkup?: boolean;
  /** For XML logical models, the property name in parsed XML, e.g. `@_root` (see `LoadDataTypeOptions`). */
  xmlName?: string;
}

export interface ElementType {
  code: string;
  targetProfile?: string[];
  profile?: string[];
  /** Set when a standards-status extension marks this type deprecated, e.g. one type of a choice element. */
  deprecated?: boolean;
}

export interface Constraint {
  key: string;
  severity: 'error' | 'warning';
  expression: string;
  description: string;
}

export interface SlicingRules {
  discriminator: SliceDiscriminator[];
  ordered: boolean;
  rule?: 'open' | 'closed' | 'openAtEnd';
  slices: SliceDefinition[];
}

export interface SliceDefinition extends Omit<InternalSchemaElement, 'slicing'> {
  name: string;
  definition?: string;
  elements: Record<string, InternalSchemaElement>;
}

export interface SliceDiscriminator {
  path: string;
  type: string;
}

/**
 * Parses a StructureDefinition resource into an internal schema better suited for
 * programmatic validation and usage in internal systems
 * @param sd - The StructureDefinition resource to parse
 * @returns The parsed schema for the given resource type
 * @experimental
 */
export function parseStructureDefinition(sd: StructureDefinition): InternalTypeSchema {
  return new StructureDefinitionParser(sd).parse();
}

const DATA_TYPES: DataTypesMap = inflateBaseSchema(baseSchema);

// profiles are referenced by URL instead of name
const PROFILE_SCHEMAS_BY_URL: { [profileUrl: string]: InternalTypeSchema } = Object.create(null);

// Since profiles alter the schemas of their elements, a mapping of type names to schemas
// is maintained per profile URL
const PROFILE_DATA_TYPES: { [profileUrl: string]: DataTypesMap } = Object.create(null);

const STANDARDS_STATUS_URL = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-standards-status';

// Special case names for StructureDefinitions that are technically "profiles", but are used as base types.
// This is for backwards compatibility with R4 StructureDefinitions that are used as base types.
// MoneyQuantity and SimpleQuantity are technically "profiles" on Quantity, but we allow them to be used as base types.
// ViewDefinition is a special case for SQL-on-FHIR.
// We can add more types here in the future as necessary, when we want them to be used as base types.
// For example, exporting new types in "@medplum/fhirtypes".
const TYPE_SPECIAL_CASES: { [url: string]: string } = {
  'http://hl7.org/fhir/StructureDefinition/MoneyQuantity': 'MoneyQuantity',
  'http://hl7.org/fhir/StructureDefinition/SimpleQuantity': 'SimpleQuantity',
  'http://hl7.org/fhir/uv/sql-on-fhir/StructureDefinition/ViewDefinition': 'ViewDefinition',
};

function getDataTypesMap(profileUrl: string): DataTypesMap {
  let dataTypes: DataTypesMap;
  dataTypes = PROFILE_DATA_TYPES[profileUrl];
  if (!dataTypes) {
    dataTypes = PROFILE_DATA_TYPES[profileUrl] = Object.create(null);
  }
  return dataTypes;
}

/**
 * Parses and indexes structure definitions
 * @param bundle - Bundle or array of structure definitions to be parsed and indexed
 */
export function indexStructureDefinitionBundle(bundle: StructureDefinition[] | Bundle): void {
  const maybeSds = Array.isArray(bundle) ? bundle : (bundle.entry?.map((e) => e.resource) ?? []);
  const sds: StructureDefinition[] = maybeSds.filter((r) => r?.resourceType === 'StructureDefinition');
  indexDefaultSearchParameters(sds);
  for (const sd of sds) {
    loadDataType(sd);
  }
}

/**
 * Parses and indexes a structure definition.
 *
 * Logical models of XML formats, such as the HL7 CDA StructureDefinitions, are recognized by their XML
 * representation markers. Their elements are named the way an XML parser names them (`@_attribute`, `#text`,
 * `prefix:name`), so that parsed XML can be typed and validated without converting it first.
 * @param sd - The structure definition.
 */
export function loadDataType(sd: StructureDefinition): void {
  if (!sd?.name) {
    throw new Error(`Failed loading StructureDefinition from bundle`);
  }
  if (sd.resourceType !== 'StructureDefinition') {
    return;
  }
  const schema = parseStructureDefinition(sd);
  if (isXmlLogicalModel(sd)) {
    applyXmlPropertyNames(schema, sd);
  }
  const specialCase = TYPE_SPECIAL_CASES[sd.url];
  // Logical models name their types by URL. Profiles of them (e.g. C-CDA templates on CDA) are indexed by
  // their own URL below, so they do not replace the base type or its inner types.
  const isUrlType =
    sd.derivation !== 'constraint' && (sd.type?.startsWith('http://') || sd.type?.startsWith('https://'));
  let dataTypes: DataTypesMap;
  let typeName: string;

  if (specialCase) {
    // Special cases by "name"
    // These are StructureDefinitions that are technically "profiles", but are used as base types
    dataTypes = DATA_TYPES;
    typeName = specialCase;
  } else if (
    // By default, only index by "type" for "official" FHIR types
    sd.url === `http://hl7.org/fhir/StructureDefinition/${sd.type}` ||
    sd.url === `https://medplum.com/fhir/StructureDefinition/${sd.type}` ||
    isUrlType
  ) {
    dataTypes = DATA_TYPES;
    typeName = sd.type;
  } else {
    dataTypes = getDataTypesMap(sd.url);
    typeName = sd.type;
  }

  dataTypes[typeName] = schema;
  // Types named by URL are also indexed by their StructureDefinition URL. Special cases are named by "name",
  // even when their type is a URL, so this checks the name actually used.
  if (dataTypes === DATA_TYPES && typeName.startsWith('http') && sd.url !== typeName) {
    dataTypes[sd.url] = schema;
  }

  for (const inner of schema.innerTypes) {
    inner.parentType = schema;
    dataTypes[inner.name] = inner;
  }

  PROFILE_SCHEMAS_BY_URL[sd.url] = schema;
  if (schema.xmlPropertyNames) {
    indexXsiType(sd);
  }
}

export function getAllDataTypes(): DataTypesMap {
  return DATA_TYPES;
}

export function isDataTypeLoaded(type: string): boolean {
  return !!DATA_TYPES[type];
}

export function tryGetDataType(type: string, profileUrl?: string): InternalTypeSchema | undefined {
  if (profileUrl) {
    const profileType = getDataTypesMap(profileUrl)[type];
    if (profileType) {
      return profileType;
    }
  }
  // Fallback to base schema if no result found in profileUrl namespace
  return DATA_TYPES[type];
}

export function getDataType(type: string, profileUrl?: string): InternalTypeSchema {
  const schema = tryGetDataType(type, profileUrl);
  if (!schema) {
    throw new OperationOutcomeError(badRequest('Unknown data type: ' + type));
  }
  return schema;
}

/**
 * Returns true if the given string is a valid FHIR resource type.
 *
 * @example
 * ```ts
 * isResourceType('Patient'); // true
 * isResourceType('XYZ'); // false
 * ```
 *
 * @param resourceType - The candidate resource type string.
 * @returns True if the resource type is a valid FHIR resource type.
 */
export function isResourceType(resourceType: string): resourceType is ResourceType {
  if (!isString(resourceType)) {
    return false;
  }
  const typeSchema = DATA_TYPES[resourceType];
  return typeSchema && isResourceTypeSchema(typeSchema);
}

export function isProfileLoaded(profileUrl: string): boolean {
  return !!PROFILE_SCHEMAS_BY_URL[profileUrl];
}

export function tryGetProfile(profileUrl: string): InternalTypeSchema | undefined {
  return PROFILE_SCHEMAS_BY_URL[profileUrl];
}

interface BackboneContext {
  type: InternalTypeSchema;
  path: string;
  parent?: BackboneContext;
}

interface SlicingContext {
  field: SlicingRules;
  current?: SliceDefinition;
  path: string;
  id: string;
  parent?: SlicingContext;
}

/**
 * @experimental
 */
class StructureDefinitionParser {
  private readonly root: ElementDefinition;
  private readonly elements: ElementDefinition[];
  private readonly elementIndex: Record<string, ElementDefinition>;
  private index: number;
  private readonly resourceSchema: InternalTypeSchema;
  private slicingContext: SlicingContext | undefined;
  private readonly innerTypes: InternalTypeSchema[];
  private backboneContext: BackboneContext | undefined;
  /** For logical models, paths of elements that have child elements and so define an inner type. */
  private readonly logicalParents: Set<string>;

  /**
   * @param sd - The StructureDefinition to parse
   * @throws Throws when the StructureDefinition does not have a populated `snapshot` field
   */
  constructor(sd: StructureDefinition) {
    if (!sd.snapshot?.element || sd.snapshot.element.length === 0) {
      throw new Error(`No snapshot defined for StructureDefinition '${sd.name}'`);
    }

    this.root = sd.snapshot.element[0];
    this.elements = sd.snapshot.element.slice(1);
    this.elementIndex = Object.create(null);
    this.index = 0;
    this.logicalParents = new Set();
    if (sd.kind === 'logical') {
      for (const e of this.elements) {
        const parent = e.path?.split('.').slice(0, -1).join('.');
        if (parent && parent !== this.root.path) {
          this.logicalParents.add(parent);
        }
      }
    }
    this.resourceSchema = {
      name: sd.name,
      path: this.root.path,
      title: sd.title,
      type: sd.type,
      url: sd.url,
      version: sd.version,
      kind: sd.kind,
      description: getDescription(sd),
      elements: {},
      elementKeys: [],
      constraints: this.parseElementDefinition(this.root).constraints,
      innerTypes: [],
      summaryProperties: new Set(),
      mandatoryProperties: new Set(),
    };
    this.innerTypes = [];
  }

  parse(): InternalTypeSchema {
    let element = this.next();
    while (element) {
      while (
        this.slicingContext?.parent &&
        !element.id?.startsWith(this.slicingContext.id + ':') &&
        !element.id?.startsWith(this.slicingContext.id + '.')
      ) {
        this.slicingContext = this.slicingContext.parent;
      }
      if (element.sliceName) {
        // Start of slice: this ElementDefinition defines the top-level element of a slice value
        this.parseSliceStart(element);
      } else if (element.id?.includes(':')) {
        // Slice element, part of some slice definition
        let context = this.slicingContext;
        while (context && !context.current) {
          context = context.parent;
        }
        if (context?.current) {
          const path = elementPath(element, context.path);
          const field = this.parseElementDefinition(element);
          context.current.elements[path] = field;
          if (element.slicing) {
            this.enterSlice(element, field);
          }
        }
      } else {
        // Normal field definition
        const field = this.parseElementDefinition(element);
        this.checkFieldEnter(element, field);

        // Record field in schema
        let parentContext: BackboneContext | undefined = this.backboneContext;
        while (parentContext) {
          if (element.path?.startsWith(parentContext.path + '.')) {
            parentContext.type.elements[elementPath(element, parentContext.path)] = field;
            break;
          }
          parentContext = parentContext.parent;
        }

        if (!parentContext) {
          // Within R4 StructureDefinitions, there are 2 cases where StructureDefinition.name !== ElementDefinition.path.
          // For SimpleQuantity and MoneyQuantity, the names are the names, but the root ElementDefinition.path is Quantity.
          // We need to use StructureDefinition.name for the type name, and ElementDefinition.path for the path.
          const path = elementPath(element, this.root.path);
          if (element.isSummary) {
            this.resourceSchema.summaryProperties?.add(path.replace('[x]', ''));
          }
          if (field.min > 0) {
            this.resourceSchema.mandatoryProperties?.add(path.replace('[x]', ''));
          }
          this.resourceSchema.elements[path] = field;
        }

        // Clean up contextual book-keeping
        this.checkFieldExit(element);
      }

      element = this.next();
    }

    // Wrap up if the StructureDefinition ends on a slice or backbone element
    this.checkFieldExit();
    this.resourceSchema.elementKeys = Object.keys(this.resourceSchema.elements);
    for (const innerType of this.innerTypes) {
      innerType.elementKeys = Object.keys(innerType.elements);
    }
    if (this.innerTypes.length > 0) {
      this.resourceSchema.innerTypes = this.innerTypes;
    }

    return this.resourceSchema;
  }

  private checkFieldEnter(element: ElementDefinition, field: InternalSchemaElement): void {
    if (this.isInnerType(element)) {
      this.enterInnerType(element);
    }
    if (this.slicingContext && !pathsCompatible(this.slicingContext.path, element?.path)) {
      // Path must be compatible with the sliced field path (i.e. have it as a prefix) to be a part of the
      // same slice group; otherwise, that group is finished and this is the start of a new field
      this.slicingContext = undefined;
    }
    if (element.slicing && !this.slicingContext) {
      this.enterSlice(element, field);
    }
  }

  private enterInnerType(element: ElementDefinition): void {
    while (this.backboneContext && !pathsCompatible(this.backboneContext?.path, element.path)) {
      // Starting new inner type, unwind type stack to this property's parent
      this.innerTypes.push(this.backboneContext.type);
      this.backboneContext = this.backboneContext.parent;
    }
    const typeName = this.innerTypeName(element);
    this.backboneContext = {
      type: {
        name: typeName,
        type: typeName,
        path: element.path,
        title: element.label,
        description: element.definition,
        elements: {},
        elementKeys: [],
        constraints: this.parseElementDefinition(element).constraints,
        innerTypes: [],
      },
      path: element.path,
      parent: pathsCompatible(this.backboneContext?.path, element.path)
        ? this.backboneContext
        : this.backboneContext?.parent,
    };
  }

  private enterSlice(element: ElementDefinition, field: InternalSchemaElement): void {
    if (hasDefaultExtensionSlice(element) && !this.peek()?.sliceName) {
      // Extensions are always sliced by URL; don't start slicing context if no slices follow
      return;
    }
    field.slicing = {
      discriminator: (element.slicing?.discriminator ?? []).map((d) => {
        if (d.type !== 'value' && d.type !== 'pattern' && d.type !== 'type') {
          throw new Error(`Unsupported slicing discriminator type: ${d.type}`);
        }
        return {
          path: d.path,
          type: d.type,
        };
      }),
      slices: [],
      ordered: element.slicing?.ordered ?? false,
      rule: element.slicing?.rules,
    };
    this.slicingContext = {
      field: field.slicing,
      path: element.path ?? '',
      id: element.id ?? element.path ?? '',
      parent: this.slicingContext,
    };
  }

  private checkFieldExit(element: ElementDefinition | undefined = undefined): void {
    if (this.backboneContext && !pathsCompatible(this.backboneContext.path, element?.path)) {
      // Leaving BackboneElement child fields
      if (this.backboneContext.parent) {
        do {
          this.innerTypes.push(this.backboneContext.type);
          this.backboneContext = this.backboneContext.parent;
        } while (this.backboneContext && !pathsCompatible(this.backboneContext.path, element?.path));
      } else {
        this.innerTypes.push(this.backboneContext.type);
        this.backboneContext = undefined;
      }
    }
  }

  private next(): ElementDefinition | undefined {
    const element = this.peek();
    if (element) {
      this.index++;
      return element;
    }
    return undefined;
  }

  private peek(): ElementDefinition | undefined {
    const element = this.elements[this.index];
    if (element) {
      this.elementIndex[element.path ?? ''] = element;
      if (element.contentReference) {
        const contentRefPath = element.contentReference.slice(element.contentReference.indexOf('#') + 1);
        const ref = this.elementIndex[contentRefPath];
        if (!ref) {
          return undefined;
        }
        return {
          ...ref,
          id: element.id,
          path: element.path,
          min: element.min ?? ref.min,
          max: element.max ?? ref.max,
          base: {
            path: ref.base?.path ?? contentRefPath,
            min: element.base?.min ?? ref.base?.min ?? (ref.min as number),
            max: element.base?.max ?? ref.base?.max ?? (ref.max as string),
          },
          contentReference: element.contentReference,
          definition: element.definition,
        };
      }
      return element;
    }
    return undefined;
  }

  private isInnerType(current: ElementDefinition): boolean {
    const next = this.peek();
    return !!(
      pathsCompatible(current?.path, next?.path) &&
      (current.type?.some((t) => ['BackboneElement', 'Element'].includes(t.code)) ||
        this.logicalParents.has(current.path))
    );
  }

  private parseSliceStart(element: ElementDefinition): void {
    if (!this.slicingContext) {
      throw new Error(`Invalid slice start before discriminator: ${element.sliceName} (${element.id})`);
    }

    this.slicingContext.current = {
      ...this.parseElementDefinition(element),
      name: element.sliceName ?? '',
      definition: element.definition,
      elements: {},
    };
    this.slicingContext.field.slices.push(this.slicingContext.current);
  }

  /**
   * Inner types of logical models are named "<type url>#<path>" so they cannot collide with FHIR
   * type names (e.g. CDA Observation.referenceRange vs FHIR ObservationReferenceRange).
   * @param ed - The element that defines the inner type.
   * @returns The inner type name.
   */
  private innerTypeName(ed: ElementDefinition): string {
    return this.getLogicalInnerTypeName(ed.path) ?? getElementDefinitionTypeName(ed);
  }

  /**
   * Returns the name of the logical model inner type defined at a path, if any.
   * @param path - The element path, e.g. "Observation.referenceRange".
   * @returns The inner type name, or undefined if the path does not define a logical model inner type.
   */
  private getLogicalInnerTypeName(path: string | undefined): string | undefined {
    if (!path || !this.logicalParents.has(path)) {
      return undefined;
    }
    return `${this.resourceSchema.type}#${path.split('.').slice(1).join('.')}`;
  }

  private parseElementDefinitionType(ed: ElementDefinition): ElementType[] {
    // A content reference uses the type defined at the referenced path
    const typePath = ed.contentReference ? ed.contentReference.slice(ed.contentReference.indexOf('#') + 1) : ed.path;
    const logicalInnerType = this.getLogicalInnerTypeName(typePath);
    return (ed.type ?? []).map((type) => {
      let code: string | undefined = logicalInnerType;

      if (!code && (type.code === 'BackboneElement' || type.code === 'Element')) {
        code = getElementDefinitionTypeName(ed);
      }

      if (!code) {
        // This is a low-level extension that we optimize handling for
        code = getExtension(type, 'http://hl7.org/fhir/StructureDefinition/structuredefinition-fhir-type')?.valueUrl;
      }

      if (!code) {
        code = type.code ?? '';
      }

      const result: ElementType = { code, targetProfile: type.targetProfile, profile: type.profile };
      if (getExtension(type, STANDARDS_STATUS_URL)?.valueCode === 'deprecated') {
        result.deprecated = true;
      }
      return result;
    });
  }

  private parseElementDefinition(ed: ElementDefinition): InternalSchemaElement {
    const max = parseCardinality(ed.max as string);
    const baseMax = ed.base?.max ? parseCardinality(ed.base.max) : max;
    const typedElementDef = { type: 'ElementDefinition', value: ed };
    return {
      description: ed.definition || '',
      path: ed.path || ed.base?.path || '',
      min: ed.min ?? 0,
      max: max,
      isArray: baseMax > 1,
      constraints: (ed.constraint ?? []).map((c) => ({
        key: c.key ?? '',
        severity: c.severity ?? 'error',
        expression: c.expression ?? '',
        description: c.human ?? '',
      })),
      type: this.parseElementDefinitionType(ed),
      fixed: firstValue(getTypedPropertyValue(typedElementDef, 'fixed[x]')),
      pattern: firstValue(getTypedPropertyValue(typedElementDef, 'pattern[x]')),
      binding: ed.binding,
    };
  }
}

/**
 * Construct the subset of a resource containing a minimum set of fields.  The returned resource is not guaranteed
 * to contain only the provided properties, and may contain others (e.g. `resourceType` and `id`)
 *
 * @param resource - The resource to subset
 * @param properties - The minimum properties to include in the subset
 * @returns The modified resource, containing the listed properties and possibly other mandatory ones
 */
export function subsetResource<T extends Resource>(resource: T | undefined, properties: string[]): T | undefined {
  if (!resource) {
    return undefined;
  }
  const elements = DATA_TYPES[resource.resourceType].elements;
  const exactNames = new Set<string>(mandatorySubsetProperties);
  const choiceNames: string[] = [];
  for (const property of properties) {
    const name = getElementName(property);
    const choiceName = name + '[x]';
    if (elements[choiceName]) {
      choiceNames.push(choiceName);
    } else {
      exactNames.add(name);
    }
  }
  for (const property of Object.getOwnPropertyNames(resource)) {
    const name = getElementName(property);
    if (!exactNames.has(name) && !choiceNames.some((choiceName) => isElementKey(name, choiceName))) {
      Object.defineProperty(resource, property, {
        enumerable: false,
        writable: false,
        value: undefined,
      });
    }
  }
  resource.meta = { ...resource.meta, tag: resource.meta?.tag ? resource.meta.tag.concat(subsetTag) : [subsetTag] };
  return resource;
}
const subsetTag: Coding = {
  system: 'http://hl7.org/fhir/v3/ObservationValue',
  code: 'SUBSETTED',
};
const mandatorySubsetProperties = ['resourceType', 'id', 'meta'];

function parseCardinality(c: string): number {
  return c === '*' ? Number.POSITIVE_INFINITY : Number.parseInt(c, 10);
}

function elementPath(element: ElementDefinition, prefix = ''): string {
  return trimPrefix(element.path, prefix);
}

function trimPrefix(str: string | undefined, prefix: string): string {
  if (!str) {
    return '';
  }
  if (prefix && str.startsWith(prefix)) {
    return str.substring(prefix.length + 1);
  }
  return str;
}

/**
 * Tests whether two element paths are compatible, i.e. whether the child path is nested under the parent.
 * @param parent - The expected parent path, which should be a prefix of the child path.
 * @param child - The child path to test for compatibility with the parent path.
 * @returns True if the given path is a child of the parent.
 */
function pathsCompatible(parent: string | undefined, child: string | undefined): boolean {
  if (!parent || !child) {
    return false;
  }
  return child.startsWith(parent + '.') || child === parent;
}

function firstValue(obj: TypedValue | TypedValue[] | undefined): TypedValue | undefined {
  if (Array.isArray(obj) && obj.length > 0) {
    return obj[0];
  } else if (!isEmpty(obj)) {
    return obj as TypedValue;
  } else {
    return undefined;
  }
}

function hasDefaultExtensionSlice(element: ElementDefinition): boolean {
  const discriminators = element.slicing?.discriminator;
  return Boolean(
    element.type?.some((t) => t.code === 'Extension') &&
    discriminators?.length === 1 &&
    discriminators[0].type === 'value' &&
    discriminators[0].path === 'url'
  );
}

function getDescription(sd: StructureDefinition): string | undefined {
  let result = sd.description;

  // Many description strings start with an unwanted prefix "Base StructureDefinition for X Type: "
  // For example:
  // Base StructureDefinition for Age Type: A duration of time during which an organism (or a process) has existed.
  // If the description starts with the name of the resource type, remove it.
  if (result?.startsWith(`Base StructureDefinition for ${sd.name} Type: `)) {
    result = result.substring(`Base StructureDefinition for ${sd.name} Type: `.length);
  }

  return result;
}
