// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { XMLParser } from 'fast-xml-parser';
import { CDA_ELEMENTS } from './cda-elements';
import { XSI_URL } from './systems';
import type { Ccda } from './types';

/** Prefixes for the namespaces of C-CDA documents; the CDA namespace has none. */
const CANONICAL_PREFIXES: Record<string, string> = {
  'urn:hl7-org:v3': '',
  'urn:hl7-org:sdtc': 'sdtc',
  [XSI_URL]: 'xsi',
};

/** Namespace URIs by prefix ("" for the default namespace). */
type NamespaceScope = Record<string, string>;

/**
 * Parses C-CDA XML, applying CDA cardinality from the CDA logical model. Element and attribute names use
 * canonical namespace prefixes ("sdtc:", "xsi:", and none for CDA), whatever prefixes the document declares.
 * @param xml - The C-CDA XML.
 * @param keepRepeatedSingleElements - Keep all occurrences of single elements that repeat (an error) as an
 *   array, so that validation can report them. Otherwise only the first occurrence is kept.
 * @returns The parsed ClinicalDocument, or undefined if the root element is not ClinicalDocument.
 */
export function parseCcdaXml(xml: string, keepRepeatedSingleElements: boolean): Ccda | undefined {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    parseAttributeValue: false,
    parseTagValue: false,
    isArray: (_tagName, _jPath, _isLeafNode, isAttribute) => !isAttribute,
  });
  const parsedData = parser.parse(xml) as Record<string, unknown>;
  for (const [name, values] of Object.entries(parsedData)) {
    const root = Array.isArray(values) ? values[0] : undefined;
    if (qualifyName(name, getScope(root, {})) === 'ClinicalDocument') {
      return normalizeElement(root, 'ClinicalDocument', keepRepeatedSingleElements, {}) as Ccda;
    }
  }
  return undefined;
}

/**
 * Applies CDA cardinality to a parsed element whose child elements are all arrays: repeating
 * elements stay arrays, and single elements are unwrapped. Content the CDA model does not
 * describe, such as section narrative, is unwrapped wherever it occurs once.
 * @param node - The parsed element.
 * @param typeName - The CDA type of the element, if known.
 * @param keepRepeated - Keep all occurrences of single elements that repeat, as an array.
 * @param parentScope - The namespaces declared by the ancestors of the element.
 * @returns The normalized element.
 */
function normalizeElement(
  node: unknown,
  typeName: string | undefined,
  keepRepeated: boolean,
  parentScope: NamespaceScope
): unknown {
  if (!node || typeof node !== 'object') {
    return node;
  }
  const element = node as Record<string, unknown>;
  const scope = getScope(element, parentScope);
  const xsiType = Object.entries(element).find(([key]) => qualifyAttribute(key, scope) === '@_xsi:type')?.[1];
  const elements =
    (typeof xsiType === 'string' ? CDA_ELEMENTS[xsiType.replace(/^.*:/, '')] : undefined) ??
    (typeName ? CDA_ELEMENTS[typeName] : undefined);

  // Build a new object to keep key order, which is the only record of order in mixed content (narrative)
  const result: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(element)) {
    if (!Array.isArray(value)) {
      result[qualifyAttribute(name, scope)] = value;
      continue;
    }
    for (const [childName, children] of groupByQualifiedName(name, value, scope)) {
      const child = elements?.[childName];
      const values = children.map((c) =>
        normalizeElement(c, child?.replace('[]', '') || undefined, keepRepeated, scope)
      );
      if (child === undefined) {
        result[childName] = values.length === 1 ? values[0] : values;
      } else {
        result[childName] = child.endsWith('[]') || (keepRepeated && values.length > 1) ? values : values[0];
      }
    }
  }
  return result;
}

/**
 * Groups parsed elements by their name with a canonical prefix. An element can declare its own namespace,
 * e.g. `<raceCode xmlns="urn:hl7-org:sdtc"/>`, so elements with the same name can be in different namespaces.
 * @param name - The element name, as written in the document.
 * @param values - The parsed elements with that name.
 * @param parentScope - The namespaces declared by the ancestors of the elements.
 * @returns The elements grouped by their qualified name.
 */
function groupByQualifiedName(name: string, values: unknown[], parentScope: NamespaceScope): Map<string, unknown[]> {
  const groups = new Map<string, unknown[]>();
  for (const value of values) {
    const qualified = qualifyName(name, getScope(value, parentScope));
    const group = groups.get(qualified);
    if (group) {
      group.push(value);
    } else {
      groups.set(qualified, [value]);
    }
  }
  return groups;
}

/**
 * Adds the namespace declarations of an element to the scope of its parent.
 * @param node - The parsed element.
 * @param parentScope - The namespaces declared by the ancestors of the element.
 * @returns The namespaces in scope for the element.
 */
function getScope(node: unknown, parentScope: NamespaceScope): NamespaceScope {
  if (!node || typeof node !== 'object') {
    return parentScope;
  }
  let scope = parentScope;
  for (const [key, value] of Object.entries(node)) {
    if (typeof value === 'string' && (key === '@_xmlns' || key.startsWith('@_xmlns:'))) {
      scope = scope === parentScope ? { ...parentScope } : scope;
      scope[key.slice('@_xmlns:'.length)] = value;
    }
  }
  return scope;
}

/**
 * Replaces the prefix of an element name with the canonical prefix of its namespace.
 * @param name - The name, as written in the document, e.g. "cda:section".
 * @param scope - The namespaces in scope.
 * @returns The name with the canonical prefix, or as written if its namespace is not a C-CDA namespace.
 */
function qualifyName(name: string, scope: NamespaceScope): string {
  const colon = name.indexOf(':');
  const namespace = scope[colon < 0 ? '' : name.slice(0, colon)];
  const prefix = namespace === undefined ? undefined : CANONICAL_PREFIXES[namespace];
  if (prefix === undefined) {
    return name;
  }
  const localName = name.slice(colon + 1);
  return prefix ? `${prefix}:${localName}` : localName;
}

/**
 * Replaces the prefix of a prefixed attribute. Attributes without a prefix are in no namespace.
 * @param key - The parsed property, e.g. "@_x:type", "@_value", or "#text".
 * @param scope - The namespaces in scope.
 * @returns The key with the canonical prefix.
 */
function qualifyAttribute(key: string, scope: NamespaceScope): string {
  if (!key.startsWith('@_') || key.startsWith('@_xmlns') || !key.includes(':')) {
    return key;
  }
  return '@_' + qualifyName(key.slice(2), scope);
}
