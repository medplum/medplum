// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { CrawlerVisitor, InternalTypeSchema, TypedValue, TypedValueWithPath } from '@medplum/core';
import {
  append,
  badRequest,
  crawlTypedValue,
  crawlTypedValueAsync,
  createReference,
  createStructureIssue,
  deepEquals,
  isEmpty,
  isObject,
  isResourceType,
  normalizeErrorString,
  OperationOutcomeError,
  parseSearchRequest,
  PropertyType,
  toTypedValue,
} from '@medplum/core';
import type { OperationOutcomeIssue, Reference, Resource, ResourceType } from '@medplum/fhirtypes';
import { randomUUID } from 'node:crypto';
import type { Repository } from './repo';

const SYSTEM_REFERENCE_PATHS = [
  'Project.owner', // can be a server-scoped User
  'Project.link.project', // readonly for non-super admins
  'ProjectMembership.user', // readonly for non-super admins
  'ProjectMembership.invitedBy', // can be a server-scoped User
];

async function validateReferences(
  repo: Repository,
  references: TypedValueWithPath[],
  issues: OperationOutcomeIssue[]
): Promise<void> {
  const validated = await repo.readReferences(references.map((r) => r.value));
  for (let i = 0; i < validated.length; i++) {
    const reference = validated[i];
    if (reference instanceof Error) {
      const path = references[i].path;
      issues.push(createStructureIssue(path, `Invalid reference (${normalizeErrorString(reference)})`));
    }
  }
}

const skippedReference = /^(?:%|#|https?:)/i;
function isCheckableReference(propertyValue: TypedValue): boolean {
  const { type: valueType, value } = propertyValue;
  if (valueType !== PropertyType.Reference) {
    return false;
  }
  const ref = value as Reference;
  if (!ref.reference || ref.reference.match(skippedReference)) {
    return false;
  }

  return true;
}

class ReferenceCollector implements CrawlerVisitor {
  private referencesByPath: Record<string, TypedValueWithPath[]> = Object.create(null);

  visitProperty(
    parent: TypedValueWithPath,
    _key: string,
    path: string,
    propertyValues: (TypedValueWithPath | TypedValueWithPath[])[],
    _schema: InternalTypeSchema
  ): void {
    const values = propertyValues.flat();
    for (const propertyValue of values) {
      if (isCheckableReference(propertyValue) && parent.type !== PropertyType.Meta) {
        this.referencesByPath[path] = append(this.referencesByPath[path], propertyValue);
      }
    }
  }

  getReferences(): Record<string, TypedValueWithPath[]> {
    return this.referencesByPath;
  }
}

/**
 * Collects the Reference values present in the given resource, indexed by FHIR path.
 * @param resource - The resource to scan for references.
 * @returns A mapping of FHIR path to reference values (with JSON path)
 */
export function collectReferences(resource: Resource): Record<string, TypedValueWithPath[]> {
  const collector = new ReferenceCollector();
  crawlTypedValue(toTypedValue(resource), collector, { skipMissingProperties: true });
  return collector.getReferences();
}

/**
 * Decides whether references lie in top-level elements, or entries of top-level arrays, that the existing version
 * holds unchanged. Each element is compared at most once, however many references it contains.
 *
 * An array entry is compared first with the previous entry at the same index, which covers appends and in-place
 * edits. Otherwise it is compared only with the previous entries that share its fingerprint, so a long array costs
 * linear rather than quadratic time even when entries move.
 */
class UnchangedReferenceChecker {
  private readonly resource: Resource;
  private readonly existing: Resource;
  private readonly results = new Map<string, boolean>();
  private readonly previousByFingerprint = new Map<string, Map<string, unknown[]>>();

  constructor(resource: Resource, existing: Resource) {
    this.resource = resource;
    this.existing = existing;
  }

  /**
   * Returns true if the element containing the reference is unchanged.
   * @param path - The JSON path of the reference, as emitted by the crawler.
   * @returns True if the element containing the reference is unchanged.
   */
  isUnchanged(path: string): boolean {
    const match = /^\w+\.(\w+)(?:\[(\d+)\])?/.exec(path);
    if (!match) {
      return false;
    }
    const [element, key, index] = match;
    let result = this.results.get(element);
    if (result === undefined) {
      result = this.compare(key, index);
      this.results.set(element, result);
    }
    return result;
  }

  private compare(key: string, index: string | undefined): boolean {
    const value = (this.resource as unknown as Record<string, unknown>)[key];
    const previous = (this.existing as unknown as Record<string, unknown>)[key];
    if (index === undefined) {
      return deepEquals(value, previous);
    }
    if (!Array.isArray(value) || !Array.isArray(previous)) {
      return false;
    }
    const entry = value[Number(index)];
    if (deepEquals(entry, previous[Number(index)])) {
      return true;
    }
    const candidates = this.getPreviousByFingerprint(key, previous).get(fingerprint(entry));
    return candidates?.some((p) => deepEquals(entry, p)) ?? false;
  }

  private getPreviousByFingerprint(key: string, previous: unknown[]): Map<string, unknown[]> {
    let buckets = this.previousByFingerprint.get(key);
    if (!buckets) {
      buckets = new Map();
      for (const p of previous) {
        const fp = fingerprint(p);
        buckets.set(fp, append(buckets.get(fp), p));
      }
      this.previousByFingerprint.set(key, buckets);
    }
    return buckets;
  }
}

/**
 * Returns a string that is equal for any two values that `deepEquals` considers equal.
 *
 * Empty values are dropped and object keys sorted, matching how `deepEquals` treats a missing value as equal to an
 * empty one. `meta` is left out entirely because `deepEquals` ignores some of its elements. Values with equal
 * fingerprints can still differ, so a match must be confirmed with `deepEquals`.
 * @param value - The value to fingerprint.
 * @returns The fingerprint.
 */
function fingerprint(value: unknown): string {
  return JSON.stringify(normalizeForFingerprint(value)) ?? '';
}

function normalizeForFingerprint(value: unknown): unknown {
  if (isEmpty(value)) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map(normalizeForFingerprint);
  }
  if (isObject(value)) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (key === 'meta') {
        continue;
      }
      const normalized = normalizeForFingerprint(value[key]);
      if (normalized !== null) {
        result[key] = normalized;
      }
    }
    return result;
  }
  return value;
}

/**
 * Checks that the references in a resource can be read by the repository's user.
 * @param repo - The repository writing the resource.
 * @param resource - The resource being written.
 * @param existing - If set, only references in top-level elements or array entries that differ from this version are
 * checked.
 */
export async function validateResourceReferences<T extends Resource>(
  repo: Repository,
  resource: T,
  existing?: T
): Promise<void> {
  const references = collectReferences(resource);
  const userReferences: TypedValueWithPath[] = [];
  const systemReferences: TypedValueWithPath[] = [];
  const validateSystemReferences = repo.isSuperAdmin();

  const unchanged = existing ? new UnchangedReferenceChecker(resource, existing) : undefined;

  for (const path of Object.keys(references)) {
    const values = unchanged ? references[path].filter((r) => !unchanged.isUnchanged(r.path)) : references[path];
    if (SYSTEM_REFERENCE_PATHS.includes(path)) {
      if (validateSystemReferences) {
        systemReferences.push(...values);
      }
    } else {
      userReferences.push(...values);
    }
  }

  const issues: OperationOutcomeIssue[] = [];
  await validateReferences(repo, userReferences, issues);
  await validateReferences(repo.getSystemRepo(), systemReferences, issues);

  if (issues.length > 0) {
    throw new OperationOutcomeError({
      resourceType: 'OperationOutcome',
      id: randomUUID(),
      issue: issues,
    });
  }
}

function isConditionalReference(reference: Reference | undefined): reference is Reference & { reference: string } {
  return Boolean(reference?.reference?.includes?.('?'));
}

async function resolveReplacementReference(
  repo: Repository,
  reference: Reference | undefined,
  path: string
): Promise<Reference | undefined> {
  if (!isConditionalReference(reference)) {
    return undefined;
  }

  if (!repo.currentProject()) {
    throw new OperationOutcomeError(badRequest(`Conditional reference '${reference.reference}' is not allowed`, path));
  }

  const searchCriteria = parseSearchRequest(reference.reference);
  searchCriteria.sortRules = undefined;
  searchCriteria.count = 2;
  const matches = await repo.searchResources(searchCriteria);
  if (matches.length !== 1) {
    throw new OperationOutcomeError(
      badRequest(
        `Conditional reference '${reference.reference}' ${matches.length ? 'matched multiple' : 'did not match any'} resources`,
        path
      )
    );
  }

  return createReference(matches[0]);
}

export async function replaceConditionalReferences<T extends Resource>(repo: Repository, resource: T): Promise<T> {
  await crawlTypedValueAsync(
    toTypedValue(resource),
    {
      async visitPropertyAsync(parent, key, path, propertyValue, _schema) {
        if (Array.isArray(propertyValue)) {
          for (let i = 0; i < propertyValue.length; i++) {
            if (!isCheckableReference(propertyValue[i])) {
              continue;
            }
            const reference = propertyValue[i].value as Reference;
            const replacement = await resolveReplacementReference(repo, reference, path + '[' + i + ']');

            if (replacement) {
              parent.value[key][i] = replacement;
            }
          }
        } else if (isCheckableReference(propertyValue)) {
          const reference = propertyValue.value as Reference;
          const replacement = await resolveReplacementReference(repo, reference, path);

          if (replacement) {
            parent.value[key] = replacement;
          }
        }
      },
    },
    { skipMissingProperties: true }
  );

  return resource;
}

/**
 * Throws if the given resource contains a conditional reference (e.g., `Patient?identifier=123`).
 * @param resource - The resource to check.
 */
export function rejectConditionalReferences(resource: Resource): void {
  crawlTypedValue(
    toTypedValue(resource),
    {
      visitProperty(_parent, _key, _path, propertyValues, _schema) {
        for (const propertyValue of propertyValues.flat()) {
          if (isCheckableReference(propertyValue) && isConditionalReference(propertyValue.value)) {
            throw new OperationOutcomeError(
              badRequest(`Conditional reference '${propertyValue.value.reference}' is not allowed`, propertyValue.path)
            );
          }
        }
      },
    },
    { skipMissingProperties: true }
  );
}

/**
 * Returns the distinct resource types named by a set of references.
 * @param references - The references to inspect.
 * @returns The resource types, with unparseable references skipped.
 */
export function getResourceTypesFromReferences(references: Iterable<Reference>): ResourceType[] {
  const resourceTypes = new Set<ResourceType>();
  for (const reference of references) {
    const resourceType = reference.reference?.split('/')[0];
    if (resourceType && isResourceType(resourceType)) {
      resourceTypes.add(resourceType);
    }
  }
  return Array.from(resourceTypes);
}
