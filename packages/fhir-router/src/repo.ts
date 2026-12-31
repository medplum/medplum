// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter, Operation, SearchRequest, SortRule, WithId } from '@medplum/core';
import {
  EMPTY,
  OperationOutcomeError,
  Operator,
  allOk,
  applyPatch,
  badRequest,
  created,
  deepClone,
  evalFhirPath,
  fhirpathPatchTypedValue,
  generateId,
  getSearchResourceTypes,
  globalSchema,
  matchesSearchRequest,
  multipleMatches,
  normalizeOperationOutcome,
  notFound,
  parseFhirPathPatchParameters,
  parseSearchRequest,
  preconditionFailed,
  stringify,
  toTypedValue,
} from '@medplum/core';
import type {
  Bundle,
  BundleEntry,
  OperationOutcome,
  Parameters,
  Reference,
  Resource,
  ResourceType,
} from '@medplum/fhirtypes';
import { getExtraEntries } from './search-include';

export type CreateResourceOptions = {
  assignedId?: boolean;
};

export type UpdateResourceOptions = {
  ifMatch?: string;
};

export type DeleteResourceOptions = {
  ifMatch?: string;
};

export type ReadHistoryOptions = {
  offset?: number;
  limit?: number;
};

export interface SearchOptions {
  /**
   * When true, only `Bundle.entry` is guaranteed to be populated.
   * Bundle-level metadata such as `link` and `total` may be omitted.
   */
  resourceOnly?: boolean;
}

/** One or more resource types, as a single type, an array, or a set. */
export type ResourceTypeInput = ResourceType | readonly ResourceType[] | ReadonlySet<ResourceType>;

export interface TransactionOptions {
  readonly resourceTypes: ResourceTypeInput;
  readonly serializable?: boolean;
}

export const RepositoryMode = {
  READER: 'reader',
  WRITER: 'writer',
} as const;
export type RepositoryMode = (typeof RepositoryMode)[keyof typeof RepositoryMode];

/**
 * The FhirRepository abstract class defines the methods that are required to implement a FHIR repository.
 * A FHIR repository is responsible for storing and retrieving FHIR resources.
 * It is used by the FHIR router to implement the FHIR REST API.
 * The primary implementations at this time are:
 *  1. MemoryRepository - A repository that stores resources in memory.
 *  2. Server Repository - A repository that stores resources in a relational database.
 * Additionally, several convenience method implementations are provided to offer advanced functionality on top of the
 * abstract basic operations.
 */
export abstract class FhirRepository {
  /**
   * Sets the repository mode.
   * Repositories start in "writer" mode. Callers may opt in to "reader" for read-only work;
   * any writer operation promotes the repository back to "writer" for the rest of its life.
   * @param mode - The repository mode.
   */
  abstract setMode(mode: RepositoryMode): void;

  /**
   * Creates a FHIR resource.
   *
   * See: https://www.hl7.org/fhir/http.html#create
   * @param resource - The FHIR resource to create.
   * @returns The created resource.
   */
  abstract createResource<T extends Resource>(resource: T, options?: CreateResourceOptions): Promise<WithId<T>>;

  /**
   * Generates a new unique ID for a resource.
   *
   * See: https://www.hl7.org/fhir/R4/resource.html#id
   * @param resourceType - The resource type the ID is for; implementations may vary the ID format by type.
   * @returns The ID string.
   */
  abstract generateId(resourceType: ResourceType): string;

  /**
   * Reads a FHIR resource by ID.
   *
   * See: https://www.hl7.org/fhir/http.html#read
   * @param resourceType - The FHIR resource type.
   * @param id - The FHIR resource ID.
   * @returns The FHIR resource.
   */
  abstract readResource<T extends Resource>(resourceType: string, id: string): Promise<WithId<T>>;

  /**
   * Reads a FHIR resource by reference.
   *
   * See: https://www.hl7.org/fhir/http.html#read
   * @param reference - The FHIR reference.
   * @returns The FHIR resource.
   */
  abstract readReference<T extends Resource>(reference: Reference<T>): Promise<WithId<T>>;

  /**
   * Reads a collection of FHIR resources by reference.
   *
   * See: https://www.hl7.org/fhir/http.html#read
   * @param references - The FHIR references.
   * @returns The FHIR resources.
   */
  abstract readReferences<T extends Resource>(references: readonly Reference<T>[]): Promise<(T | Error)[]>;

  /**
   * Returns resource history.
   *
   * Results are sorted with oldest versions last
   *
   * See: https://www.hl7.org/fhir/http.html#history
   * @param resourceType - The FHIR resource type.
   * @param id - The FHIR resource ID.
   * @returns Operation outcome and a history bundle.
   */
  abstract readHistory<T extends Resource>(
    resourceType: string,
    id: string,
    options?: ReadHistoryOptions
  ): Promise<Bundle<WithId<T>>>;

  /**
   * Reads a FHIR resource version.
   *
   * See: https://www.hl7.org/fhir/http.html#vread
   * @param resourceType - The FHIR resource type.
   * @param id - The FHIR resource ID.
   * @param vid - The FHIR resource version ID.
   */
  abstract readVersion<T extends Resource>(resourceType: string, id: string, vid: string): Promise<WithId<T>>;

  /**
   * Updates a FHIR resource.
   *
   * See: https://www.hl7.org/fhir/http.html#update
   * @param resource - The FHIR resource to update.
   * @returns The updated resource.
   */
  abstract updateResource<T extends Resource>(resource: T, options?: UpdateResourceOptions): Promise<WithId<T>>;

  /**
   * Deletes a FHIR resource.
   *
   * See: https://www.hl7.org/fhir/http.html#delete
   * @param resourceType - The FHIR resource type.
   * @param id - The FHIR resource ID.
   * @param options - Optional delete options.
   */
  abstract deleteResource(resourceType: string, id: string, options?: DeleteResourceOptions): Promise<void>;

  /**
   * Patches a FHIR resource.
   *
   * See: https://www.hl7.org/fhir/http.html#patch
   * @param resourceType - The FHIR resource type.
   * @param id - The FHIR resource ID.
   * @param patch - The JSONPatch operations.
   * @returns The patched resource.
   */
  abstract patchResource<T extends Resource>(
    resourceType: T['resourceType'],
    id: string,
    patch: Operation[] | Parameters,
    options?: UpdateResourceOptions
  ): Promise<WithId<T>>;

  /**
   * Searches for FHIR resources.
   *
   * See: https://www.hl7.org/fhir/http.html#search
   * @param searchRequest - The FHIR search request.
   * @param options - Optional search options.
   * @returns The search results.
   */
  abstract search<T extends Resource>(
    searchRequest: SearchRequest<T>,
    options?: SearchOptions
  ): Promise<Bundle<WithId<T>>>;

  /**
   * Searches for FHIR resources by reference.
   *
   * This is an advanced operation that is primarily used to optimize GraphQL resolvers that need to search for resources by reference.
   *
   * @param searchRequest - The FHIR search request.
   * @param referenceField - The name of the reference field to search by (e.g. "patient" or "subject").
   * @param references - The reference values to search for (e.g. ["Patient/123", "Patient/456"]).
   * @returns A record mapping reference values to the resources that reference them (e.g. \{ "Patient/123": [Observation1, Observation2], "Patient/456": [Observation3] \}).
   */
  abstract searchByReference<T extends Resource>(
    searchRequest: SearchRequest<T>,
    referenceField: string,
    references: string[]
  ): Promise<Record<string, WithId<T>[]>>;

  /**
   * Runs a callback function within a transaction.
   *
   * @param callback - The callback function to be run within a transaction.
   * @param options - The transaction options.
   * @returns The result of the callback function.
   */
  abstract withTransaction<TResult>(
    callback: (txRepo: this) => Promise<TResult>,
    options: TransactionOptions
  ): Promise<TResult>;

  /**
   * Searches for a single FHIR resource.
   *
   * This is a convenience method for `search()` that returns the first resource rather than a `Bundle`.
   *
   * The return value is the resource, if available; otherwise, undefined.
   *
   * See FHIR search for full details: https://www.hl7.org/fhir/search.html
   * @param searchRequest - The FHIR search request.
   * @returns Promise to the first search result or undefined.
   */
  async searchOne<T extends Resource>(searchRequest: SearchRequest<T>): Promise<WithId<T> | undefined> {
    const bundle = await this.search({ ...searchRequest, count: 1 }, { resourceOnly: true });
    return bundle.entry?.[0]?.resource;
  }

  /**
   * Sends a FHIR search request for an array of resources.
   *
   * This is a convenience method for `search()` that returns the resources as an array rather than a `Bundle`.
   *
   * The return value is an array of resources.
   *
   * See FHIR search for full details: https://www.hl7.org/fhir/search.html
   * @param searchRequest - The FHIR search request.
   * @returns Promise to the array of search results.
   */
  async searchResources<T extends Resource>(searchRequest: SearchRequest<T>): Promise<WithId<T>[]> {
    const bundle = await this.search(searchRequest, { resourceOnly: true });
    return bundle.entry?.map((e) => e.resource as WithId<T>) ?? [];
  }

  /**
   * Conditionally creates a FHIR resource.
   *
   * The action it takes depends on how many matches are found:
   *
   *   1. No matches: The server processes the create as above
   *   2. One Match: The server ignores the post and returns 200 OK
   *   3. Multiple matches: The server returns a 412 Precondition Failed error indicating the client's criteria were not selective enough
   *
   * See: https://hl7.org/fhir/R4/http.html#ccreate
   *
   * @param resource - The FHIR resource to create.
   * @param search - The "If-None-Exist" search criteria to determine if the resource already exists.
   * @param options - Additional options for resource creation.
   * @returns A promise resolving to the created resource and the operation outcome.
   */
  async conditionalCreate<T extends Resource>(
    resource: T,
    search: SearchRequest<T>,
    options?: CreateResourceOptions
  ): Promise<{ resource: WithId<T>; outcome: OperationOutcome }> {
    if (search.resourceType !== resource.resourceType) {
      throw new OperationOutcomeError(badRequest('Search type must match resource type for conditional update'));
    }

    // Limit search to optimize DB query
    search.count = 2;
    search.sortRules = undefined;

    return this.withTransaction(
      async (txRepo) => {
        const matches = await txRepo.searchResources(search);
        if (matches.length === 1) {
          const existing = matches[0];
          if (!options?.assignedId && resource.id && resource.id !== existing.id) {
            throw new OperationOutcomeError(
              badRequest('Resource ID did not match resolved ID', resource.resourceType + '.id')
            );
          }
          return { resource: matches[0], outcome: allOk };
        } else if (matches.length > 1) {
          throw new OperationOutcomeError(multipleMatches);
        }

        const createdResource = await txRepo.createResource(resource, options);
        return { resource: createdResource, outcome: created };
      },
      {
        resourceTypes: getSearchResourceTypes(search),
        serializable: true, // serializable to ensure unique resource creation
      }
    );
  }

  /**
   * Conditionally updates a FHIR resource.
   *
   * The action it takes depends on how many matches are found:
   *
   *   1. No matches, no id provided: The server creates the resource.
   *   2. No matches, id provided: The server treats the interaction as an Update as Create interaction (or rejects it, if it does not support Update as Create)
   *   3. One Match, no resource id provided OR (resource id provided and it matches the found resource): The server performs the update against the matching resource
   *   4. One Match, resource id provided but does not match resource found: The server returns a 400 Bad Request error indicating the client id specification was a problem preferably with an OperationOutcome
   *   5. Multiple matches: The server returns a 412 Precondition Failed error indicating the client's criteria were not selective enough preferably with an OperationOutcome
   *
   * See: https://hl7.org/fhir/R4/http.html#cond-update
   *
   * @param resource - The FHIR resource to update.
   * @param search - The "If-Exist" search criteria to determine if the resource already exists.
   * @param options - Additional options for resource update.
   * @returns A promise resolving to the updated resource and the operation outcome.
   */
  async conditionalUpdate<T extends Resource>(
    resource: T,
    search: SearchRequest,
    options?: CreateResourceOptions & UpdateResourceOptions
  ): Promise<{ resource: WithId<T>; outcome: OperationOutcome }> {
    if (search.resourceType !== resource.resourceType) {
      throw new OperationOutcomeError(badRequest('Search type must match resource type for conditional update'));
    }

    // Limit search to optimize DB query
    search.count = 2;
    search.sortRules = undefined;

    return this.withTransaction(
      async (txRepo) => {
        const matches = await txRepo.searchResources(search);
        if (matches.length === 0) {
          if (resource.id && !options?.assignedId) {
            throw new OperationOutcomeError(
              badRequest('Cannot perform create as update with client-assigned ID', resource.resourceType + '.id')
            );
          }
          const createdResource = await txRepo.createResource(resource, options);
          return { resource: createdResource, outcome: created };
        } else if (matches.length > 1) {
          throw new OperationOutcomeError(multipleMatches);
        }

        const existing = matches[0];
        if (resource.id && resource.id !== existing.id) {
          throw new OperationOutcomeError(
            badRequest('Resource ID did not match resolved ID', resource.resourceType + '.id')
          );
        }

        const updated = await txRepo.updateResource({ ...resource, id: existing.id }, options);
        return { resource: updated, outcome: allOk };
      },
      { serializable: true, resourceTypes: getSearchResourceTypes(search) }
    );
  }

  /**
   * Conditionally deletes a FHIR resource.
   *
   * The action it takes depends on how many matches are found:
   *
   *   1. No matches or One Match: The server performs an ordinary delete on the matching resource
   *   2. Multiple matches: A server may choose to delete all the matching resources, or it may choose to return a 412 Precondition Failed error indicating the client's criteria were not selective enough.
   *
   * See: https://hl7.org/fhir/R4/http.html#3.1.0.7.1
   *
   * @param search - The "If-Exist" search criteria to determine which resource(s) to delete.
   * @returns A promise that resolves when the operation is complete.
   */
  async conditionalDelete(search: SearchRequest): Promise<void> {
    // Limit search to optimize DB query
    search.count = 2;
    search.sortRules = undefined;

    await this.withTransaction(
      async (txRepo) => {
        const matches = await txRepo.searchResources(search);
        if (matches.length > 1) {
          throw new OperationOutcomeError(multipleMatches);
        } else if (!matches.length) {
          return;
        }

        const resource = matches[0];
        await txRepo.deleteResource(resource.resourceType, resource.id);
      },
      { serializable: true, resourceTypes: getSearchResourceTypes(search) }
    );
  }

  async conditionalPatch(
    search: SearchRequest,
    patch: Operation[],
    options?: UpdateResourceOptions
  ): Promise<WithId<Resource>> {
    // Limit search to optimize DB query
    search.count = 2;
    search.sortRules = undefined;

    return this.withTransaction(
      async (txRepo) => {
        const matches = await txRepo.searchResources(search);
        if (matches.length > 1) {
          throw new OperationOutcomeError(multipleMatches);
        } else if (!matches.length) {
          throw new OperationOutcomeError(notFound);
        }

        const resource = matches[0];
        return txRepo.patchResource(resource.resourceType, resource.id, patch, options);
      },
      { serializable: true, resourceTypes: getSearchResourceTypes(search) }
    );
  }
}

export class MemoryRepository extends FhirRepository {
  private readonly resources: Map<string, Map<string, Resource>>;
  private readonly history: Map<string, Map<string, Resource[]>>;
  private seeding: boolean;

  constructor() {
    super();
    this.resources = new Map();
    this.history = new Map();
    this.seeding = false;
  }

  // Puts this repository into "seeding" mode, during which time
  // you can specify meta information that normally would not be
  // permissible.
  async withSeeding<T>(fn: () => T | Promise<T>): Promise<T> {
    if (this.seeding) {
      // We're nested inside another seeding block, just run the callback
      // without changing state
      return fn();
    }

    this.seeding = true;
    const result = await fn();
    this.seeding = false;
    return result;
  }

  clear(): void {
    this.resources.clear();
    this.history.clear();
  }

  setMode(_mode: RepositoryMode): void {
    // MockRepository ignores reader/writer mode
  }

  private createResourceSync<T extends Resource>(
    resource: T,
    options?: CreateResourceOptions,
    update: boolean = false
  ): WithId<T> {
    //simulate round-tripping through a JSON serialized format
    const parsed = JSON.parse(stringify(resource)) as T;
    const result = {
      ...parsed,
      id: parsed.id ?? this.generateId(),
      meta: parsed.meta ?? {},
    };

    if (!this.seeding) {
      if (result.meta.versionId) {
        delete result.meta.versionId;
      }
      if (result.meta.lastUpdated) {
        delete result.meta.lastUpdated;
      }
    }

    result.meta.versionId ??= generateId();
    result.meta.lastUpdated ??= new Date().toISOString();

    const { resourceType, id } = result;

    let resources = this.resources.get(resourceType);
    if (!resources) {
      resources = new Map();
      this.resources.set(resourceType, resources);
    }

    if (!update && resources.has(id)) {
      throw new OperationOutcomeError(badRequest('Assigned ID is already in use'));
    }

    resources.set(id, result);

    let resourceTypeHistory = this.history.get(resourceType);
    if (!resourceTypeHistory) {
      resourceTypeHistory = new Map();
      this.history.set(resourceType, resourceTypeHistory);
    }
    let resourceHistory = resourceTypeHistory.get(id);
    if (!resourceHistory) {
      resourceHistory = [];
      resourceTypeHistory.set(id, resourceHistory);
    }
    resourceHistory.push(result);

    return deepClone(result);
  }

  async createResource<T extends Resource>(
    resource: T,
    options?: CreateResourceOptions,
    update: boolean = false
  ): Promise<WithId<T>> {
    return this.createResourceSync(resource, options, update);
  }

  generateId(): string {
    return generateId();
  }

  updateResource<T extends Resource>(resource: T, options?: UpdateResourceOptions): Promise<WithId<T>> {
    if (!resource.id) {
      throw new OperationOutcomeError(badRequest('Missing id'));
    }

    if (options?.ifMatch) {
      const versionId = options.ifMatch;
      const existing = this.resources.get(resource.resourceType)?.get(resource.id) as T | undefined;
      if (!existing) {
        throw new OperationOutcomeError(notFound);
      }

      if (existing.meta?.versionId !== versionId) {
        throw new OperationOutcomeError(preconditionFailed);
      }
    }

    return this.createResource(resource, undefined, true);
  }

  async patchResource<T extends Resource>(
    resourceType: T['resourceType'],
    id: string,
    patch: Operation[] | Parameters,
    options?: UpdateResourceOptions
  ): Promise<WithId<T>> {
    const resource = await this.readResource<T>(resourceType, id);

    try {
      if (Array.isArray(patch)) {
        const patchResult = applyPatch(resource, patch).filter(Boolean);
        if (patchResult.length > 0) {
          throw new OperationOutcomeError(badRequest(patchResult.map((e) => (e as Error).message).join('\n')));
        }
      } else if (patch.parameter) {
        fhirpathPatchTypedValue(toTypedValue(resource), parseFhirPathPatchParameters(patch));
      }
    } catch (err) {
      throw new OperationOutcomeError(normalizeOperationOutcome(err));
    }

    if (resource.resourceType !== resourceType) {
      throw new OperationOutcomeError(badRequest('Patch cannot change resource type'));
    }
    if (resource.id !== id) {
      throw new OperationOutcomeError(badRequest('Patch cannot change resource ID'));
    }

    // ensure that even when in "seeding" mode calls to patchResource
    // generate new version numbers and timestamps instead of recycling
    // the previous version's
    if (resource.meta) {
      delete resource.meta.versionId;
      delete resource.meta.lastUpdated;
    }

    return this.updateResource(resource, options);
  }

  async readResource<T extends Resource>(resourceType: string, id: string): Promise<T> {
    const resource = this.resources.get(resourceType)?.get(id) as T | undefined;
    if (!resource) {
      throw new OperationOutcomeError(notFound);
    }
    return deepClone(resource);
  }

  async readReference<T extends Resource>(reference: Reference<T>): Promise<WithId<T>> {
    const parts = reference.reference?.split('/');
    if (parts?.length !== 2) {
      throw new OperationOutcomeError(badRequest('Invalid reference'));
    }
    return this.readResource(parts[0], parts[1]);
  }

  async readReferences<T extends Resource>(
    references: readonly Reference<T>[]
  ): Promise<(T | OperationOutcomeError)[]> {
    // Unresolvable references are returned as errors rather than rejecting the whole batch,
    // matching the `(T | Error)[]` contract on FhirRepository.
    return Promise.all(
      references.map(async (r) =>
        this.readReference<T>(r).catch((err) =>
          err instanceof OperationOutcomeError ? err : new OperationOutcomeError(normalizeOperationOutcome(err))
        )
      )
    );
  }

  async readHistory<T extends Resource>(resourceType: string, id: string): Promise<Bundle<T>> {
    await this.readResource(resourceType, id);
    const entry = ((this.history.get(resourceType)?.get(id) ?? []) as T[])
      .reverse()
      .map((version) => ({ resource: deepClone(version) }));
    return {
      resourceType: 'Bundle',
      type: 'history',
      ...(entry.length ? { entry } : undefined),
    };
  }

  async readVersion<T extends Resource>(resourceType: string, id: string, versionId: string): Promise<T> {
    await this.readResource(resourceType, id);
    const version = this.history
      .get(resourceType)
      ?.get(id)
      ?.find((v) => v.meta?.versionId === versionId) as T | undefined;
    if (!version) {
      throw new OperationOutcomeError(notFound);
    }
    return deepClone(version);
  }

  private searchSync<T extends Resource>(searchRequest: SearchRequest<T>): Bundle<WithId<T>> {
    const { resourceType } = searchRequest;
    const resources = this.resources.get(resourceType) ?? new Map();

    // Chained filters (e.g. `actor:Practitioner.name`) have no entry in the flat search
    // parameter table, so `matchesSearchRequest` can't evaluate them directly. Split them
    // out and resolve each one against the referenced resource instead.
    const plainFilters: Filter[] = [];
    const chainedFilters: ChainedFilter[] = [];
    for (const filter of searchRequest.filters ?? EMPTY) {
      const chain = parseChainedFilter(resourceType, filter);
      if (chain) {
        chainedFilters.push(chain);
      } else {
        plainFilters.push(filter);
      }
    }
    const baseRequest: SearchRequest<T> = chainedFilters.length
      ? { ...searchRequest, filters: plainFilters }
      : searchRequest;

    const result = [];
    for (const resource of resources.values()) {
      if (
        matchesSearchRequest(resource, baseRequest) &&
        chainedFilters.every((chain) => matchesChainedFilter(this.resources, resource, chain))
      ) {
        result.push(resource);
      }
    }
    let entry = result.map((resource): BundleEntry<WithId<T>> => ({
      search: { mode: 'match' },
      resource: deepClone(resource),
    }));
    for (const sortRule of searchRequest.sortRules ?? EMPTY) {
      entry = entry.sort((a, b) => sortComparator(a.resource as T, b.resource as T, sortRule));
    }
    if (searchRequest.offset !== undefined) {
      entry = entry.slice(searchRequest.offset);
    }
    if (searchRequest.count !== undefined) {
      entry = entry.slice(0, searchRequest.count);
    }
    return {
      resourceType: 'Bundle',
      type: 'searchset',
      entry: entry.length ? entry : undefined,
      total: result.length,
    };
  }

  async search<T extends Resource>(searchRequest: SearchRequest<T>): Promise<Bundle<WithId<T>>> {
    const bundle = this.searchSync(searchRequest);
    if ((searchRequest.include || searchRequest.revInclude) && bundle.entry?.length) {
      // `total` intentionally continues to reflect only the matched resources.
      const entries = bundle.entry as BundleEntry[];
      const resources = entries.map((e) => e.resource as WithId<T>);
      await getExtraEntries(this, searchRequest, resources, entries);
      bundle.entry = entries as BundleEntry<WithId<T>>[];
    }
    return bundle;
  }

  async conditionalCreate<T extends Resource>(
    resource: T,
    search: SearchRequest<T>,
    options?: CreateResourceOptions
  ): Promise<{ resource: WithId<T>; outcome: OperationOutcome }> {
    if (search.resourceType !== resource.resourceType) {
      throw new OperationOutcomeError(badRequest('Search type must match resource type for conditional update'));
    }

    search.count = 2;
    search.sortRules = undefined;

    // Not wrapped in transaction as we can use synchronous access to simulate
    // transaction-like behavior
    const bundle = this.searchSync(search);
    const matches = bundle.entry?.map((e) => e.resource as WithId<T>) ?? [];
    if (matches.length === 1) {
      const existing = matches[0];
      if (!options?.assignedId && resource.id && resource.id !== existing.id) {
        throw new OperationOutcomeError(
          badRequest('Resource ID did not match resolved ID', resource.resourceType + '.id')
        );
      }
      return { resource: matches[0], outcome: allOk };
    } else if (matches.length > 1) {
      throw new OperationOutcomeError(multipleMatches);
    }

    const createdResource = this.createResourceSync(resource, options);
    return { resource: createdResource, outcome: created };
  }

  async searchByReference<T extends Resource>(
    searchRequest: SearchRequest<T>,
    referenceField: string,
    references: string[]
  ): Promise<Record<string, WithId<T>[]>> {
    searchRequest.filters ??= [];
    const results: Record<string, WithId<T>[]> = {};
    for (const reference of references) {
      searchRequest.filters.push({ code: referenceField, operator: Operator.EQUALS, value: reference });
      const bundle = await this.search(searchRequest);
      results[reference] = [];
      for (const entry of bundle.entry ?? EMPTY) {
        if (entry.resource) {
          results[reference].push(entry.resource);
        }
      }
      searchRequest.filters.pop();
    }
    return results;
  }

  async deleteResource(resourceType: string, id: string, options?: DeleteResourceOptions): Promise<void> {
    const existing = this.resources.get(resourceType)?.get(id);
    if (!existing) {
      throw new OperationOutcomeError(notFound);
    }
    if (options?.ifMatch && existing.meta?.versionId !== options.ifMatch) {
      throw new OperationOutcomeError(preconditionFailed);
    }
    this.resources.get(resourceType)?.delete(id);
  }

  async expungeResource(resourceType: string, id: string): Promise<void> {
    await this.expungeResources(resourceType, [id]);
  }

  async expungeResources(resourceType: string, ids: string[]): Promise<void> {
    // Intentionally skips the history tombstone the server Repository writes.
    const resources = this.resources.get(resourceType);
    const resourceHistory = this.history.get(resourceType);
    for (const id of ids) {
      resources?.delete(id);
      resourceHistory?.delete(id);
    }
  }

  withTransaction<TResult>(callback: (repo: this) => Promise<TResult>): Promise<TResult> {
    // MockRepository currently does not support transactions
    return callback(this);
  }
}

interface ChainedFilter {
  /** The FHIRPath expression that reads the reference field being chained through. */
  expression: string;
  /** The resource type the chain resolves to, either given explicitly or the parameter's sole target. */
  targetType: string;
  /** The chained parameter, parsed as a search request against `targetType`. */
  chained: SearchRequest;
}

/**
 * Recognizes a forward-chained filter, e.g. `actor:Practitioner.name`, and resolves everything
 * needed to evaluate it: how to read the reference off the source resource, which resource type
 * it points to, and the chained parameter parsed as its own search request. Reverse chaining
 * (`_has`) is not supported.
 * @param resourceType - The resource type being searched.
 * @param filter - The filter to inspect.
 * @returns The resolved chain, or undefined if the filter isn't a supported forward chain.
 */
function parseChainedFilter(resourceType: string, filter: Filter): ChainedFilter | undefined {
  const dotIndex = filter.code.indexOf('.');
  if (dotIndex < 0 || filter.code.startsWith('_has:')) {
    return undefined;
  }

  if (filter.operator !== Operator.EQUALS) {
    throw new Error('MemoryRepository does not support this chained filter yet.');
  }

  const left = filter.code.slice(0, dotIndex);
  const chainedKey = filter.code.slice(dotIndex + 1);
  const colonIndex = left.indexOf(':');
  const refCode = colonIndex < 0 ? left : left.slice(0, colonIndex);

  const searchParam = globalSchema.types[resourceType]?.searchParams?.[refCode];

  // With no explicit `:Type`, only an unambiguous (single-target) reference param can chain.
  if (colonIndex === -1 && searchParam?.target?.length !== 1) {
    throw new OperationOutcomeError(
      badRequest(`Unable to identify next resource type for search parameter: ${resourceType}?${refCode}`)
    );
  }
  const targetType = colonIndex < 0 ? searchParam?.target?.[0] : left.slice(colonIndex + 1);

  if (!searchParam?.expression || !targetType) {
    return undefined;
  }

  return {
    expression: searchParam.expression,
    targetType,
    chained: parseSearchRequest(targetType, { [chainedKey]: filter.value }),
  };
}

/**
 * Evaluates a resolved chain against one resource: does any reference it holds through
 * `chain.expression` point to a `chain.targetType` resource satisfying `chain.chained`?
 * @param resources - All repository resources, keyed by resource type then id.
 * @param resource - The resource being tested.
 * @param chain - The resolved chain to evaluate.
 * @returns Whether the resource satisfies the chained filter.
 */
function matchesChainedFilter(
  resources: Map<string, Map<string, Resource>>,
  resource: Resource,
  chain: ChainedFilter
): boolean {
  const references = evalFhirPath(chain.expression, resource) as (Reference | undefined)[];
  for (const reference of references) {
    const [refType, refId] = reference?.reference?.split('/') ?? [];
    if (refType !== chain.targetType || !refId) {
      continue;
    }
    const target = resources.get(refType)?.get(refId);
    if (target && matchesSearchRequest(target, chain.chained)) {
      return true;
    }
  }
  return false;
}

const sortComparator = <T extends Resource>(a: T, b: T, sortRule: SortRule): number => {
  const searchParam = globalSchema.types[a.resourceType]?.searchParams?.[sortRule.code];
  const expression = searchParam?.expression;
  if (!expression) {
    return 0;
  }
  const aStr = JSON.stringify(evalFhirPath(expression, a));
  const bStr = JSON.stringify(evalFhirPath(expression, b));
  return aStr.localeCompare(bStr) * (sortRule.descending ? -1 : 1);
};
