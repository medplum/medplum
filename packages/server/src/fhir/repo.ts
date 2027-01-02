// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type {
  BackgroundJobInteraction,
  ElementName,
  FhirPathPatch,
  Filter,
  Operation,
  SearchRequest,
  WithId,
} from '@medplum/core';
import {
  AccessPolicyInteraction,
  accessPolicySupportsInteraction,
  allOk,
  append,
  badRequest,
  copyElement,
  deepClone,
  deepEquals,
  DEFAULT_MAX_SEARCH_COUNT,
  deleteElement,
  EMPTY,
  evalFhirPathTyped,
  extractAccountReferences,
  fhirpathPatchTypedValue,
  forbidden,
  formatSearchQuery,
  getStatus,
  gone,
  isGone,
  isNotFound,
  isObject,
  isOk,
  isResource,
  isResourceType,
  isResourceWithId,
  isString,
  isUUID,
  normalizeErrorString,
  normalizeOperationOutcome,
  notFound,
  OperationOutcomeError,
  parseReference,
  parseSearchRequest,
  preconditionFailed,
  projectAdminResourceTypes,
  protectedResourceTypes,
  readInteractions,
  resolveId,
  resolveUUID,
  satisfiedAccessPolicies,
  satisfiedAccessPolicy,
  shallowMatchesResourcePolicy,
  sleep,
  stringify,
  toTypedValue,
  validateResourceType,
} from '@medplum/core';
import type {
  CreateResourceOptions,
  DeleteResourceOptions,
  ReadHistoryOptions,
  UpdateResourceOptions,
} from '@medplum/fhir-router';
import { FhirRepository, RepositoryMode } from '@medplum/fhir-router';
import type {
  AccessPolicy,
  AccessPolicyResource,
  AuditEvent,
  AuditEventEntityDetail,
  Binary,
  Bundle,
  BundleEntry,
  Meta,
  OperationDefinition,
  OperationDefinitionParameter,
  OperationOutcome,
  Parameters,
  Project,
  Reference,
  Resource,
  ResourceType,
} from '@medplum/fhirtypes';
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { QueryResult, QueryResultRow } from 'pg';
import { v7 } from 'uuid';
import { getConfig } from '../config/loader';
import { syntheticR4Project } from '../constants';
import { AuthenticatedRequestContext, tryGetRequestContext } from '../context';
import { DatabaseMode } from '../database';
import { getLogger } from '../logger';
import { incrementCounter, recordHistogramValue } from '../otel/otel';
import {
  cleanupUserSubs,
  getUserActiveWebSocketSubscriptionCount,
  removeActiveSubscriptions,
  removeUserActiveWebSocketSubscriptions,
} from '../pubsub';
import { getBinaryStorageKey } from '../storage/base';
import { deleteBinaryStorageObjects, getBinaryStorage } from '../storage/loader';
import type { AuditEventSubtype } from '../util/auditevent';
import {
  AuditEventOutcome,
  createAuditEvent,
  CreateInteraction,
  DeleteInteraction,
  HistoryInteraction,
  isReadOnlyAction,
  logAuditEvent,
  MAX_AUDIT_EVENT_ENTITIES,
  PatchInteraction,
  ReadInteraction,
  RestfulOperationType,
  SearchInteraction,
  searchResultsDetail,
  UpdateInteraction,
  VreadInteraction,
} from '../util/auditevent';
import { LogThrottle } from '../util/logthrottle';
import { patchObject } from '../util/patch';
import { addBackgroundJobs } from '../workers';
import { addSubscriptionJobs } from '../workers/subscription';
import { checkWebSocketSubscriptionLimit } from '../ws/subscriptions';
import type { FhirRateLimiter } from './fhirquota';
import { FhirQuotaCost } from './fhirquota';
import { logAsyncJobAccess } from './operations/utils/asyncjobexecutor';
import { clamp, makeOperationDefinitionParameter, parseParametersFromDefinitions } from './operations/utils/parameters';
import { getPatients } from './patient';
import { preCommitValidation } from './precommit';
import { getResourceTypesFromReferences, replaceConditionalReferences, validateResourceReferences } from './references';
import type {
  ExecuteSqlOptions,
  RepositoryAccessOptions,
  ResourceTypeInput,
  TransactionSqlOptions,
} from './repository/access-tracker';
import { normalizeResourceTypes, repoAccess } from './repository/access-tracker';
import { removeField } from './repository/field-utils';
import type {
  ConnectionScope,
  RepositoryConnection,
  StatementTimeoutOptions,
} from './repository/repository-connection';
import type { ConnectionEntry } from './repository/repository-connections';
import { RepositoryConnections } from './repository/repository-connections';
import type { RepositoryContext } from './repository/repository-context';
import type { CacheEntry, ResourceCacheWrite } from './repository/resource-cache';
import {
  buildResourceCacheDelete,
  buildResourceCacheSet,
  getResourceCacheEntries,
  getResourceCacheEntry,
} from './repository/resource-cache';
import type { HistoryRow } from './repository/row-builder';
import {
  buildDeletedResourceRow,
  buildDeleteHistoryContent,
  buildExpungedHistoryContent,
  buildResourceRow,
  parseHistoryContent,
} from './repository/row-builder';
import { validateRepositoryResource } from './repository/validation';
import type { ResourceCap } from './resource-cap';
import { getFullUrl } from './response';
import { rewriteAttachments, RewriteMode } from './rewrite';
import type { SearchOptions } from './search';
import { buildSearchExpression, searchByReferenceImpl, searchImpl } from './search';
import { lookupTables } from './searchparameter';
import type { ShardRouting } from './sharding';
import {
  getResourceTypeShardId,
  GLOBAL_SHARD_ID,
  normalizeShardId,
  resolveShardId,
  shardRoutingError,
  TODO_SHARD_ID,
} from './sharding';
import type { Expression, PgQueryable } from './sql';
import { Condition, Constant, DeleteQuery, Disjunction, InsertQuery, SelectQuery } from './sql';

const accountsChangeLogThrottle = new LogThrottle(10 * 60 * 1000); // 10 minute window

function hasAccountReferences(meta: Meta | undefined): boolean {
  return !!(meta?.account || meta?.accounts?.length);
}

function isAccountReference(value: unknown): value is Reference {
  return isObject(value) && (value.reference === undefined || typeof value.reference === 'string');
}

function hasValidAccounts(resource: Resource): boolean {
  const meta = resource.meta as unknown;
  if (!isObject(meta)) {
    return true;
  }
  if (meta.account !== undefined && !isAccountReference(meta.account)) {
    return false;
  }
  const accounts = meta.accounts;
  return accounts === undefined || (Array.isArray(accounts) && accounts.every(isAccountReference));
}

export interface InteractionOptions {
  verbose?: boolean;
}

export interface ReadResourceOptions extends InteractionOptions {
  checkCacheOnly?: boolean;
}

export interface RepositoryUpdateOptions extends UpdateResourceOptions {
  /** Writes a new version even when the resource is unchanged, e.g. when only a Binary's stored content changes. */
  forceNewVersion?: boolean;
  /** Skips copying a Binary's previous content to the new version, because the caller writes new content. */
  skipBinaryCopy?: boolean;
}

export interface ResendSubscriptionsOptions extends InteractionOptions {
  interaction?: BackgroundJobInteraction;
  subscription?: string;
  /**
   * Optional version ID of the resource to resend.
   * When specified, subscriptions are evaluated and delivered for that historical version,
   * rather than the current version, and the version before it is used as the previous version.
   * For the `delete` interaction, the server uses the last version before the delete;
   * if specified, `versionId` must match it.
   */
  versionId?: string;
}

export interface ProcessAllResourcesOptions {
  delayBetweenPagesMs?: number;
}

export type { ExecuteSqlOptions, TransactionSqlOptions } from './repository/access-tracker';

/** The shardId and scope of the transaction a Repository is bound to. */
type TransactionBinding = {
  readonly shardId: string;
  readonly scope: ConnectionScope;
};

const interactionsWithRead = Object.freeze(
  Object.fromEntries(
    Object.values(AccessPolicyInteraction).map((interaction) => [
      interaction,
      Object.freeze(
        interaction === AccessPolicyInteraction.READ ? [interaction] : [AccessPolicyInteraction.READ, interaction]
      ),
    ])
  )
) as Readonly<Record<AccessPolicyInteraction, readonly AccessPolicyInteraction[]>>;

const writeResultInteractions = Object.freeze({
  create: Object.freeze([AccessPolicyInteraction.READ, AccessPolicyInteraction.SEARCH, AccessPolicyInteraction.CREATE]),
  update: Object.freeze([AccessPolicyInteraction.READ, AccessPolicyInteraction.SEARCH, AccessPolicyInteraction.UPDATE]),
}) satisfies Readonly<Record<'create' | 'update', readonly AccessPolicyInteraction[]>>;

const updatePermission = [AccessPolicyInteraction.UPDATE] as readonly AccessPolicyInteraction[];

function addSyntheticR4ProjectIfMissing(context: RepositoryContext): void {
  if (context.projects && !context.projects.some((project) => project.id === syntheticR4Project.id)) {
    // Repositories with a project scope can also see the synthetic R4 project,
    // but repeated construction from the same context must not append duplicates.
    context.projects.push(syntheticR4Project);
  }
}

/**
 * Returns the project IDs a caller may read for the given resource type.
 *
 * Linked projects are readable only for resource types listed in their `exportedResourceType`, and
 * always for `Project`. Project admin resource types never cross a link, except `Project` and
 * `AccessPolicy`, so memberships can reference access policies shared by linked projects.
 * @param projects - Projects the caller may access; the first is the caller's own.
 * @param resourceType - The resource type being read.
 * @returns The permitted project IDs, or undefined if all projects are permitted.
 */
export function getPermittedProjectIds(
  projects: WithId<Project>[] | undefined,
  resourceType: string
): string[] | undefined {
  if (!projects?.length) {
    // The caller is system-level, so all projects are permitted.
    return undefined;
  }

  const projectIds = [projects[0].id]; // Always include the first project

  if (
    resourceType !== 'Project' &&
    resourceType !== 'AccessPolicy' &&
    projectAdminResourceTypes.includes(resourceType)
  ) {
    // If the resource type is a project admin resource, only include the current project (the first project)
    // AccessPolicy is exempt so memberships can reference policies shared by linked projects
    return projectIds;
  }

  for (let i = 1; i < projects.length; i++) {
    const project = projects[i];
    if (resourceType === 'Project' || project.exportedResourceType?.includes(resourceType as ResourceType)) {
      projectIds.push(project.id);
    }
  }
  return projectIds;
}

/**
 * The Repository class manages reading and writing to the FHIR repository.
 * It is a thin layer on top of the database.
 * Repository instances should be created per author and project.
 */
export class Repository extends FhirRepository implements Disposable {
  private readonly context: RepositoryContext;
  private readonly _normalizedShardId: string;
  /**
   * Whether this repository created the connection set and is responsible for disposing it. Several
   * repositories can share one set, e.g. `getSystemRepo`, `withOverrideConfig`, and transaction-scoped
   * repo;  exactly one must dispose it.
   */
  private readonly ownsConnections: boolean;
  /** Connections this Repository routes operations across, keyed by normalized shard ID. Populated lazily. */
  private readonly connections: RepositoryConnections;
  /**
   * The one shard this repository holds a transaction scope for, if any. A transaction cannot span
   * databases, so there is never more than one. On every other shard the repository presents that
   * connection's root scope.
   */
  private readonly transaction: TransactionBinding | undefined;
  private closed = false;

  /**
   * The version to be set on resources when they are inserted/updated into the database.
   * The value should be incremented each time there is a change in the schema (really just columns)
   * of the resource tables or when there are code changes to `buildResourceRow`.
   *
   * Version history:
   *
   *  1. 02/27/25 - Added `__version` column (https://github.com/medplum/medplum/pull/6033)
   *  2. 04/09/25 - Added qualification-code search param for `Practitioner` (https://github.com/medplum/medplum/pull/6280)
   *  3. 04/09/25 - Added __tokens column for `token-column` search strategy (https://github.com/medplum/medplum/pull/6291)
   *  4. 04/25/25 - Consider `resource.id` in lookup table batch reindex (https://github.com/medplum/medplum/pull/6479)
   *  5. 04/29/25 - Added `status` param for `Flag` resources (https://github.com/medplum/medplum/pull/6500)
   *  6. 06/12/25 - Added columns per token search parameter (https://github.com/medplum/medplum/pull/6727)
   *  7. 06/25/25 - Added search params `ProjectMembership-identifier`, `Immunization-encounter`, `AllergyIntolerance-encounter` (https://github.com/medplum/medplum/pull/6868)
   *  8. 08/06/25 - Added Task to Patient compartment (https://github.com/medplum/medplum/pull/7194)
   *  9. 08/19/25 - Added search parameter `ServiceRequest-reason-code` (https://github.com/medplum/medplum/pull/7271)
   * 10. 08/27/25 - Added HumanName sort columns (https://github.com/medplum/medplum/pull/7304)
   * 11. 09/25/25 - Added ConceptMapping lookup table (https://github.com/medplum/medplum/pull/7469)
   * 12. 12/01/25 - Added search param `Bot-cds-hook` (https://github.com/medplum/medplum/pull/7933)
   * 13. 01/05/25 - Added search params: ActivityDefinition-code, Communication-priority, Communication-priority-order, ProjectMembership-active (https://github.com/medplum/medplum/pull/8160)
   * 14. 04/14/26 - Added search params: ProjectMembership-admin, Practitioner-qualification-code (https://github.com/medplum/medplum/pull/8919)
   *                and sort inline array columns (https://github.com/medplum/medplum/pull/8961)
   * 15. 05/19/26 - Added range-column search strategy (https://github.com/medplum/medplum/pull/9159)
   *                Project.features (https://github.com/medplum/medplum/pull/9049)
   *                Login.preAuthorizedCodeHash (https://github.com/medplum/medplum/pull/9231)
   *                Project.link (https://github.com/medplum/medplum/pull/9159)
   * 16. 06/30/26 - Added search param: Provenance-activity (https://github.com/medplum/medplum/pull/9709)
   * 17. 08/27/26 - Added search param: PractitionerRole-davinci-pdex-network
   * 18. 09/23/26 - Added search param: Login-project (https://github.com/medplum/medplum/issues/10634)
   * 19. 10/06/26 - Added search param: CoverageEligibilityRequest-coverage (https://github.com/medplum/medplum/issues/10814)
   * 20. 10/28/26 - Added search param: AsyncJob-requester
   */
  static readonly VERSION: number = 20;

  /**
   * Constructs a new Repository instance.
   * @param context - The context of the repository.
   * @param connections - (optional) An existing connection set to use, making this repository a
   * facade over the same database sessions. When omitted, the repository creates and owns
   * its own set.
   * @param transaction - (optional) The shard and scope of a transaction this repository is
   * bound to. Must be specified with `connections`, since the transaction belongs to one of
   * its connections.
   * @throws If a transaction is specified without connections, or if the transaction's shard does not exist in the connections.
   */
  constructor(context: RepositoryContext, connections?: RepositoryConnections, transaction?: TransactionBinding) {
    super();

    if (context.projects?.length === 0) {
      throw new Error('Repository context.projects must be undefined or have at least one project');
    }
    addSyntheticR4ProjectIfMissing(context);
    this.context = context;
    if (context.routing.kind === 'global-only') {
      this._normalizedShardId = normalizeShardId(GLOBAL_SHARD_ID);
    } else {
      this._normalizedShardId = normalizeShardId(context.routing.shardId);
    }
    this.ownsConnections = connections === undefined;
    this.connections = connections ?? new RepositoryConnections();
    // `transaction` is not validated for liveness here: it legitimately outlives its
    // transaction (post-commit callbacks still carry it, facades like `getSystemRepo` inherit it after
    // commit), and other connections in the set may be in transactions of their own. Usability is
    // asserted at point of use instead — see {@link assertUsable}.
    this.transaction = transaction;
    if (!this.context.author?.reference) {
      throw new Error('Invalid author reference');
    }
  }

  get mode(): RepositoryMode {
    return this.connections.mode;
  }

  /**
   * The scope this repository must present to use a connection: the transaction scope when the
   * transaction is on that connection's shard, otherwise the connection's root scope.
   * @param entry - The connection entry being used.
   * @returns The scope to present.
   */
  private scopeFor(entry: ConnectionEntry): ConnectionScope {
    return this.transaction?.shardId === entry.connection.shardId ? this.transaction.scope : entry.rootScope;
  }

  /**
   * Resolves which shard an operation belongs to and returns that shard's connection base on the
   * resource types the operation touches.
   * @param options - The access metadata
   * @returns The connection entry and the scope to present to it.
   * @throws If the operation cannot be routed to a single shard, specifies no resource types, or lands on
   * a shard other than the one this repository's open transaction is bound to.
   */
  private connectionFor(options: RepositoryAccessOptions): { entry: ConnectionEntry; scope: ConnectionScope } {
    const { source } = options;
    const shardId = resolveShardId(this.context.routing, normalizeResourceTypes(options.resourceTypes), source);
    this.assertShardReachable(shardId, source);
    const entry = this.connections.entryFor(shardId, source);
    return { entry, scope: this.scopeFor(entry) };
  }

  /**
   * Throws if this repository holds a live transaction on a different shard. Only this
   * repository's transaction binding is consulted. Other connections may have active
   * transactions which are legal since separate databases are separate atomicity domains
   * and do not constrain this repository.
   * @param shardId - The shard the operation resolved to.
   * @param source - (optional) The source of the operation, used for logging and debugging.
   */
  private assertShardReachable(shardId: string, source?: string): void {
    if (!this.transaction || this.transaction.shardId === shardId) {
      return;
    }
    // check liveness of the connection itself instead of inferring from the presence of this.transaction
    // since `this.transaction` outlives the active phase of a transaction due to post-commit callbacks.
    if (this.connections.peek(this.transaction.shardId)?.connection.isInTransaction()) {
      throw shardRoutingError(
        'Cannot use shard while a transaction is active on a different shard',
        `Requested ${shardId}, active txn on ${this.transaction.shardId}${source ? ', source: ' + source : ''}`
      );
    }
  }

  /**
   * Convenience method to create a new repository with the same context but a new connection.
   * Since a cloned Repository doesn't share a connection, cloning is safe at any point of the
   * Repository's life-cycle for out-of-band work, even after the Repository has been disposed.
   * @param contextOverrides - Optional overrides for the RepositoryContext.
   * @returns A new repository with the same context but a new connection.
   */
  clone(contextOverrides?: Partial<RepositoryContext>): Repository {
    return new Repository({ ...this.context, ...contextOverrides });
  }

  /**
   * Creates a repository with the same RepositoryContext and connection set as the current
   * repository, bound to the provided transaction scope. The transaction must already be open on
   * the named shard.
   * @param shardId - The shard the transaction is open on.
   * @param scope - The scope of the repository.
   * @returns A repository with the same context as the current repository, but valid for the duration of the current transaction as well
   * as post-commit callbacks.
   */
  private createTransactionScopedRepo(shardId: string, scope: ConnectionScope): this {
    if (!this.connections.peek(shardId)?.connection.isInTransaction()) {
      throw new Error('Not in transaction');
    }
    // use this.constructor to create the same concrete class, e.g. SystemRepository vs Repository, as this instance.
    const RepositoryConstructor = this.constructor as new (
      context: RepositoryContext,
      connections?: RepositoryConnections,
      transaction?: TransactionBinding
    ) => this;
    return new RepositoryConstructor(this.context, this.connections, { shardId, scope });
  }

  /**
   * The normalized shardId this repository routes to for project-scoped resource types.
   * @returns The shard ID.
   */
  get shardId(): string {
    return this._normalizedShardId;
  }

  /**
   * Use this when you need elevated privileges within request handling.
   * This reuses the same DB connection, if one exists, to stay within the same transaction.
   * @returns a SystemRepository for the same shard as this repository.
   */
  getSystemRepo(): SystemRepository {
    this.assertUsable();
    const contextDefaults: SystemRepositoryContextDefaults = {
      skipBackgroundJobs: this.context.skipBackgroundJobs,
    };

    let systemRepo: SystemRepository;
    if (this.connections.hasConnection()) {
      systemRepo = createSystemRepository(this.context.routing, this.connections, this.transaction, contextDefaults);
    } else {
      systemRepo = createSystemRepository(this.context.routing, undefined, undefined, contextDefaults);
    }
    return systemRepo;
  }

  /**
   * Creates a repository with the same context and connection set as the current repository,
   * with the given context fields overridden. Stays within the current transaction, if any.
   * @param config - The context fields to override.
   * @returns A repository with the overridden context.
   */
  withOverrideConfig(
    config: Partial<Pick<RepositoryContext, 'extendedMode' | 'author' | 'onBehalfOf' | 'accessPolicy'>>
  ): Repository {
    this.assertUsable();
    let repo: Repository;
    if (this.connections.hasConnection()) {
      repo = new Repository({ ...this.context, ...config }, this.connections, this.transaction);
    } else {
      repo = new Repository({ ...this.context, ...config });
    }
    return repo;
  }

  setMode(mode: RepositoryMode): void {
    this.assertUsable();
    this.connections.setMode(mode);
  }

  async recordFhirQuota(points: number): Promise<void> {
    this.assertUsable();
    await this.fhirRateLimiter()?.consume(points);
  }

  /**
   * Charges the FHIR quota once up front, then runs the callback with those points as a balance
   * that the FHIR interactions it performs (e.g. the entries of a batch Bundle) draw from
   * before charging the quota again.
   * @param points - The quota points to charge.
   * @param callback - The work covered by the charge.
   * @returns The callback result.
   */
  async withPrepaidFhirQuota<T>(points: number, callback: () => Promise<T>): Promise<T> {
    this.assertUsable();
    const limiter = this.fhirRateLimiter();
    return limiter ? limiter.withPrepaid(points, callback) : callback();
  }

  private fhirRateLimiter(): FhirRateLimiter | undefined {
    const ctx = tryGetRequestContext();
    return this.isSuperAdmin() || (ctx instanceof AuthenticatedRequestContext && ctx.isAsync)
      ? undefined
      : ctx?.fhirRateLimiter;
  }

  /**
   * Executes a read-only SQL query.
   *
   * The `READER` default permits the reader pool but does not select it: the query runs on the
   * writer unless this repository was put in reader mode via `setMode(RepositoryMode.READER)`.
   * See `RepositoryConnection.getDatabaseClient`.
   * @param query - The query to execute.
   * @param query.execute - Runs the query on the selected database client.
   * @param resourceTypes - The resource types involved, used for shard routing and access tracking.
   * @param options - Optional settings.
   * @param options.mode - Lowest permitted database mode; defaults to `READER`.
   * @param options.source - Short label identifying the call site.
   * @returns The result rows.
   */
  async sqlRead<R extends QueryResultRow = any>(
    query: { execute(conn: PgQueryable): Promise<R[]> },
    resourceTypes: ResourceTypeInput,
    options?: { mode?: DatabaseMode; source?: string }
  ): Promise<R[]> {
    return this.executeSql(query, {
      resourceTypes,
      operation: 'read',
      mode: options?.mode ?? DatabaseMode.READER,
      source: options?.source,
    });
  }

  async sqlWrite<R extends QueryResultRow = any>(
    query: { execute(conn: PgQueryable): Promise<R[]> },
    resourceTypes: ResourceTypeInput,
    options?: { source?: string }
  ): Promise<R[]> {
    return this.executeSql(query, {
      resourceTypes,
      operation: 'write',
      mode: DatabaseMode.WRITER,
      source: options?.source,
    });
  }

  async executeSql<R extends QueryResultRow = any>(
    query: { execute(conn: PgQueryable): Promise<R[]> },
    options: ExecuteSqlOptions
  ): Promise<R[]> {
    this.assertUsable();
    return query.execute(this.getDatabaseClient(options));
  }

  async executeRawSql<R extends QueryResultRow = any>(
    query: string,
    params: any[] | undefined,
    options: ExecuteSqlOptions
  ): Promise<R[]> {
    return this.executeSql(
      {
        execute: async (conn): Promise<R[]> => {
          let result: QueryResult<R>;
          if (params) {
            result = await conn.query(query, params);
          } else {
            result = await conn.query(query);
          }
          return result.rows;
        },
      },
      options
    );
  }

  private resourceCap(): ResourceCap | undefined {
    const context = tryGetRequestContext();
    return !this.isSuperAdmin() && context instanceof AuthenticatedRequestContext ? context.resourceCap : undefined;
  }

  currentProject(): WithId<Project> | undefined {
    return this.context.projects?.[0];
  }

  effectiveAccessPolicy(): Readonly<AccessPolicy> | undefined {
    return this.context.accessPolicy;
  }

  /**
   * Returns a project by ID.
   * This handles the common case where the project ID is the same as the current project ID,
   * but also supports the super admin case where the project ID is different.
   * @param projectId - The project ID to look up.
   * @returns The project, or undefined if not found.
   */
  private async getProjectById(projectId: string | undefined): Promise<WithId<Project> | undefined> {
    if (!projectId) {
      return undefined;
    }
    if (projectId === this.currentProject()?.id) {
      return this.currentProject();
    }
    return this.getSystemRepo().readResource<Project>('Project', projectId);
  }

  async createResource<T extends Resource>(resource: T, options?: CreateResourceOptions): Promise<WithId<T>> {
    await this.recordFhirQuota(FhirQuotaCost.WRITE);
    await this.resourceCap()?.created();

    if (options?.assignedId && resource.id && !this.context.superAdmin) {
      // NB: To be removed after proper client assigned ID support is added
      const systemRepo = this.getSystemRepo();
      // ensure writer so the existing read goes to the writer
      systemRepo.setMode(RepositoryMode.WRITER);
      try {
        const existing = await systemRepo.readResourceImpl(
          resource.resourceType,
          resource.id,
          AccessPolicyInteraction.READ
        );
        if (existing) {
          throw new Error('Assigned ID is already in use');
        }
      } catch (err) {
        if (!isNotFound(normalizeOperationOutcome(err))) {
          throw err;
        }
      }
    }

    const resourceWithId = {
      ...resource,
      id: options?.assignedId && resource.id ? resource.id : this.generateId(resource.resourceType),
    };
    const startTime = Date.now();
    try {
      const result = await this.updateResourceImpl(resourceWithId, true);
      const durationMs = Date.now() - startTime;

      await this.postCommit(async () => {
        this.logEvent(CreateInteraction, AuditEventOutcome.Success, undefined, { resources: [result], durationMs });
      });
      return result;
    } catch (err) {
      const durationMs = Date.now() - startTime;
      this.logEvent(CreateInteraction, AuditEventOutcome.MinorFailure, err, {
        durationMs,
        resources: [{ type: resource.resourceType }],
      });
      throw err;
    }
  }

  /**
   * Generates a new resource id or versionId.
   *
   * AuditEvent gets time-ordered v7 UUIDs: its volume is high and random v4 keys make every
   * insert miss cache on the id/versionId btree indexes. Its creation time is already public in
   * `recorded`. Other types keep v4 so ids do not reveal creation time.
   * @param resourceType - The resource type the id is for.
   * @returns The new id.
   */
  generateId(resourceType: ResourceType): string {
    return resourceType === 'AuditEvent' ? v7() : randomUUID();
  }

  async readResource<T extends Resource>(
    resourceType: T['resourceType'],
    id: string,
    options?: ReadResourceOptions
  ): Promise<WithId<T>> {
    await this.recordFhirQuota(FhirQuotaCost.READ);

    const startTime = Date.now();
    try {
      const result = this.removeHiddenFields(
        await this.readResourceImpl<T>(resourceType, id, AccessPolicyInteraction.READ, options)
      );
      const durationMs = Date.now() - startTime;
      this.logEvent(ReadInteraction, AuditEventOutcome.Success, undefined, { resources: [result], durationMs });
      return result;
    } catch (err) {
      const durationMs = Date.now() - startTime;
      this.logEvent(ReadInteraction, AuditEventOutcome.MinorFailure, err, {
        resources: [{ reference: `${resourceType}/${id}` }],
        durationMs,
      });
      throw err;
    }
  }

  /**
   * Reads the complete stored resource through this repository's project and access-policy filters.
   *
   * A resource outside this repository's scope is not found, whether it is live, deleted, or unknown.
   * One deleted inside scope is gone. Throws forbidden when the resource is readable but the interaction
   * is not permitted.
   *
   * Hidden fields are kept. The result is for server-side checks and system writes, and MUST NOT be
   * returned to the user.
   *
   * Charges no FHIR quota and logs no read AuditEvent. It is an authorization lookup, and the write
   * that follows is recorded.
   * @param resourceType - The resource type.
   * @param id - The resource ID.
   * @param interaction - The interaction the caller intends to perform; defaults to read.
   * @returns The complete resource.
   */
  async readCompleteResource<T extends Resource>(
    resourceType: T['resourceType'],
    id: string,
    interaction: AccessPolicyInteraction = AccessPolicyInteraction.READ
  ): Promise<WithId<T>> {
    this.assertUsable();
    const resource = await this.readResourceImpl<T>(resourceType, id, interaction);
    const permitted =
      interaction === AccessPolicyInteraction.UPDATE
        ? this.canUpdateExisting(resource)
        : Boolean(this.canPerformInteraction(interaction, resource));
    if (!permitted) {
      throw new OperationOutcomeError(interaction === AccessPolicyInteraction.READ ? notFound : forbidden);
    }
    return resource;
  }

  private async readResourceImpl<T extends Resource>(
    resourceType: T['resourceType'],
    id: string,
    interaction: AccessPolicyInteraction,
    options?: ReadResourceOptions
  ): Promise<WithId<T>> {
    if (!id || !isUUID(id)) {
      throw new OperationOutcomeError(notFound);
    }
    validateResourceType(resourceType);

    const interactions = interactionsWithRead[interaction];
    if (!interactions.some((i) => this.supportsInteraction(i, resourceType))) {
      throw new OperationOutcomeError(forbidden);
    }

    const cacheRecord = await this.getCacheEntry<T>(resourceType, id);
    if (cacheRecord) {
      // This is an optimization to avoid a database query.
      // However, it depends on all values in the cache having "meta.compartment"
      // Old versions of Medplum did not populate "meta.compartment"
      // So this optimization is blocked until we add a migration.
      // if (!this.canReadCacheEntry(cacheRecord)) {
      //   throw new OperationOutcomeError(notFound);
      // }
      if (interactions.some((i) => this.canPerformInteraction(i, cacheRecord.resource))) {
        return this.authorizeBinarySecurityContext(cacheRecord.resource);
      }
    }

    if (options?.checkCacheOnly) {
      throw new OperationOutcomeError(notFound);
    }

    return this.readResourceFromDatabase(resourceType, id, interactions);
  }

  private async readResourceFromDatabase<T extends Resource>(
    resourceType: string,
    id: string,
    interactions: readonly AccessPolicyInteraction[]
  ): Promise<WithId<T>> {
    if (!isUUID(id)) {
      throw new OperationOutcomeError(notFound);
    }

    validateResourceType(resourceType);

    const builder = new SelectQuery(resourceType).column('content').column('deleted').where('id', '=', id);

    this.addSecurityFilters(builder, resourceType, interactions);

    // A reader may lag behind the writer, so only reads served by the writer are cached. Check this shard's
    // connection rather than this.mode, which reports writer if any shard is writer. Read it before the query,
    // which picks its pool synchronously from the same mode, so a concurrent writer switch cannot change it.
    const { entry } = this.connectionFor({ resourceTypes: resourceType as ResourceType });
    const servedByWriter = entry.connection.mode === RepositoryMode.WRITER;
    const rows = await this.sqlRead<{ content: string; deleted: boolean }>(builder, resourceType as ResourceType);
    if (rows.length === 0) {
      throw new OperationOutcomeError(notFound);
    }

    if (rows[0].deleted) {
      throw new OperationOutcomeError(this.canReadDeleted() ? gone : notFound);
    }

    const resource = JSON.parse(rows[0].content) as WithId<T>;

    // Only set cache entry if not in a transaction
    if (!this.inOwnTransaction() && servedByWriter) {
      await this.setCacheEntry(resource, { force: true });
    }

    return this.authorizeBinarySecurityContext(resource);
  }

  private async authorizeBinarySecurityContext<T extends Resource>(resource: T): Promise<T> {
    if (resource.resourceType === 'Binary' && resource.securityContext && !this.isSuperAdmin()) {
      if (resource.securityContext.reference?.startsWith('Binary/')) {
        throw new OperationOutcomeError(notFound);
      }
      // Extended mode for meta.project
      const securityContext = await this.withOverrideConfig({ extendedMode: true }).readReference(
        resource.securityContext
      );
      if (securityContext.resourceType === 'AsyncJob') {
        logAsyncJobAccess(this, securityContext);
      }
    }
    return resource;
  }

  async readReferences<T extends Resource>(references: readonly Reference<T>[]): Promise<(WithId<T> | Error)[]> {
    await this.recordFhirQuota(references.length * FhirQuotaCost.READ);
    const startTime = Date.now();
    const cacheEntries = await this.getCacheEntries(references);

    const result: (WithId<T> | Error)[] = new Array(references.length);
    const succeeded: Resource[] = [];
    // AuditEvent reads are logged apart from other reads, since AuditEvents about AuditEvents are never saved
    const auditEventsRead: Resource[] = [];
    const failed = new Map<string, Reference[]>();
    let i = 0;
    try {
      for (; i < result.length; i++) {
        let entryResult = await this.processReadReferenceEntry(references[i], cacheEntries[i]);
        if (entryResult instanceof Error) {
          const error = normalizeErrorString(entryResult);
          failed.set(error, append(failed.get(error), references[i]));
        } else {
          entryResult = this.removeHiddenFields(entryResult);
          (entryResult.resourceType === 'AuditEvent' ? auditEventsRead : succeeded).push(entryResult);
        }
        result[i] = entryResult as WithId<T> | Error;
      }
    } catch (err) {
      const error = normalizeErrorString(err);
      failed.set(error, append(failed.get(error), references[i]));
      throw err;
    } finally {
      const durationMs = Date.now() - startTime;

      // Histogram samples are the mean per-read time, one per resource type, so batches don't skew per-read latency
      const types = new Set<string>();
      for (const r of succeeded) {
        types.add(r.resourceType);
      }
      if (auditEventsRead.length) {
        types.add('AuditEvent');
      }
      // On a mid-batch throw, only reads 0..i were attempted
      const readsAttempted = Math.min(i + 1, references.length);
      for (const type of types) {
        this.recordInteractionDuration(ReadInteraction, type, durationMs / readsAttempted);
      }

      const logReads = (
        outcome: AuditEventOutcome,
        error: string | undefined,
        resources: (Resource | Reference)[]
      ): void => {
        for (let j = 0; j < resources.length; j += MAX_AUDIT_EVENT_ENTITIES) {
          const batch = resources.slice(j, j + MAX_AUDIT_EVENT_ENTITIES);
          this.logEvent(ReadInteraction, outcome, error, { resources: batch, durationMs, skipDurationMetric: true });
        }
      };
      logReads(AuditEventOutcome.Success, undefined, succeeded);
      logReads(AuditEventOutcome.Success, undefined, auditEventsRead);
      for (const [error, resources] of failed) {
        logReads(AuditEventOutcome.MinorFailure, error, resources);
      }
    }

    return result;
  }

  private async processReadReferenceEntry(
    reference: Reference,
    cacheEntry: CacheEntry | undefined
  ): Promise<Resource | Error> {
    if (!reference.reference?.match(/^[A-Z][a-zA-Z]+\//)) {
      // Non-local references cannot be resolved
      return new OperationOutcomeError(notFound);
    }

    try {
      const [resourceType, id] = parseReference(reference);
      validateResourceType(resourceType);

      if (!this.supportsInteraction(AccessPolicyInteraction.READ, resourceType)) {
        return new OperationOutcomeError(forbidden);
      }

      if (cacheEntry) {
        if (!this.canPerformInteraction(AccessPolicyInteraction.READ, cacheEntry.resource)) {
          return new OperationOutcomeError(notFound);
        }
        return await this.authorizeBinarySecurityContext(cacheEntry.resource);
      }
      return await this.readResourceFromDatabase(resourceType, id, interactionsWithRead.read);
    } catch (err) {
      if (err instanceof OperationOutcomeError) {
        if (isNotFound(err.outcome) || isGone(err.outcome)) {
          // Only return "not found" or "gone" errors
          return err;
        }
        // Other errors should be treated as database errors
        throw err;
      }
      throw new OperationOutcomeError(normalizeOperationOutcome(err), { cause: err });
    }
  }

  async readReference<T extends Resource>(reference: Reference<T>): Promise<WithId<T>> {
    this.assertUsable();
    let parts: [T['resourceType'], string];
    try {
      parts = parseReference(reference);
    } catch {
      throw new OperationOutcomeError(badRequest('Invalid reference'));
    }
    return this.readResource(parts[0], parts[1]);
  }

  /**
   * Returns resource history.
   *
   * Results are sorted with oldest versions last
   *
   * See: https://www.hl7.org/fhir/http.html#history
   * @param resourceType - The FHIR resource type.
   * @param id - The FHIR resource ID.
   * @param options - The read history options.
   * @returns Operation outcome and a history bundle.
   */
  async readHistory<T extends Resource>(
    resourceType: T['resourceType'],
    id: string,
    options?: ReadHistoryOptions
  ): Promise<Bundle<T>> {
    await this.recordFhirQuota(FhirQuotaCost.HISTORY);
    const startTime = Date.now();
    try {
      let resource: T | undefined = undefined;
      try {
        resource = await this.readResourceImpl<T>(resourceType, id, AccessPolicyInteraction.HISTORY);
        if (!this.canPerformInteraction(AccessPolicyInteraction.HISTORY, resource)) {
          throw new OperationOutcomeError(forbidden);
        }
      } catch (err) {
        if (!(err instanceof OperationOutcomeError) || !isGone(err.outcome)) {
          throw err;
        }
      }

      if (options?.offset !== undefined) {
        const maxOffset = getConfig().maxSearchOffset;
        if (maxOffset !== undefined && options.offset > maxOffset) {
          throw new OperationOutcomeError(
            badRequest(`Search offset exceeds maximum (got ${options.offset}, max ${maxOffset})`)
          );
        }
      }

      const rows = await this.sqlRead<{
        versionId: string;
        id: string;
        content?: string;
        lastUpdated?: string;
      }>(
        new SelectQuery(resourceType + '_History')
          .column('versionId')
          .column('id')
          .column('content')
          .column('lastUpdated')
          .where('id', '=', id)
          .orderBy('lastUpdated', true)
          .limit(clamp(0, options?.limit ?? 100, DEFAULT_MAX_SEARCH_COUNT))
          .offset(Math.max(0, options?.offset ?? 0)),
        resourceType,
        { source: 'repo.readHistory' }
      );

      const countRows = await this.sqlRead<{ count: number }>(
        new SelectQuery(resourceType + '_History').raw('COUNT(*)::int AS "count"').where('id', '=', id),
        resourceType
      );

      const totalCount = countRows[0].count;

      const entries: BundleEntry<T>[] = [];

      for (const row of rows) {
        const parsed = parseHistoryContent(row.content);
        const isDeleted = parsed.meta?.deleted;
        const resource = !isDeleted ? this.removeHiddenFields(parsed as T, interactionsWithRead.history) : undefined;
        const outcome: OperationOutcome = !isDeleted
          ? allOk
          : {
              resourceType: 'OperationOutcome',
              id: 'gone',
              issue: [
                {
                  severity: 'error',
                  code: 'deleted',
                  details: {
                    text: 'Deleted on ' + row.lastUpdated,
                  },
                },
              ],
            };
        entries.push({
          fullUrl: getFullUrl(resourceType, row.id),
          request: {
            method: isDeleted ? 'DELETE' : 'GET',
            url: isDeleted ? `${resourceType}/${row.id}` : `${resourceType}/${row.id}/_history/${row.versionId}`,
          },
          response: {
            status: getStatus(outcome).toString(),
            outcome,
          },
          resource,
        });
      }

      const durationMs = Date.now() - startTime;
      this.logEvent(HistoryInteraction, AuditEventOutcome.Success, undefined, {
        resources: resource ? [resource] : undefined,
        durationMs,
      });
      return {
        resourceType: 'Bundle',
        type: 'history',
        entry: entries,
        total: totalCount,
      };
    } catch (err) {
      const durationMs = Date.now() - startTime;
      this.logEvent(HistoryInteraction, AuditEventOutcome.MinorFailure, err, {
        resources: [{ reference: `${resourceType}/${id}` }],
        durationMs,
      });
      throw err;
    }
  }

  async readVersion<T extends Resource>(resourceType: T['resourceType'], id: string, vid: string): Promise<WithId<T>> {
    await this.recordFhirQuota(FhirQuotaCost.READ);
    const startTime = Date.now();
    const versionReference = { reference: `${resourceType}/${id}/_history/${vid}` };
    try {
      if (!isUUID(id) || !isUUID(vid)) {
        throw new OperationOutcomeError(notFound);
      }

      try {
        const resource = await this.readResourceImpl<T>(resourceType, id, AccessPolicyInteraction.VREAD);
        if (!this.canPerformInteraction(AccessPolicyInteraction.VREAD, resource)) {
          throw new OperationOutcomeError(forbidden);
        }
      } catch (err) {
        if (!isGone(normalizeOperationOutcome(err))) {
          throw err;
        }
      }

      const rows = await this.sqlRead<{ content: string }>(
        new SelectQuery(resourceType + '_History').column('content').where('id', '=', id).where('versionId', '=', vid),
        resourceType,
        { source: 'repo.readVersion' }
      );

      if (rows.length === 0) {
        throw new OperationOutcomeError(notFound);
      }

      const parsed = parseHistoryContent(rows[0].content);
      // FHIR vread of a delete version returns 410 Gone with no resource body.
      if (parsed.meta?.deleted) {
        throw new OperationOutcomeError(gone);
      }

      const result = (await this.authorizeBinarySecurityContext(
        this.removeHiddenFields(parsed as T, interactionsWithRead.vread)
      )) as WithId<T>;
      const durationMs = Date.now() - startTime;
      this.logEvent(VreadInteraction, AuditEventOutcome.Success, undefined, {
        resources: [versionReference],
        durationMs,
      });
      return result;
    } catch (err) {
      const durationMs = Date.now() - startTime;
      this.logEvent(VreadInteraction, AuditEventOutcome.MinorFailure, err, {
        resources: [versionReference],
        durationMs,
      });
      throw err;
    }
  }

  async updateResource<T extends Resource>(resource: T, options?: RepositoryUpdateOptions): Promise<WithId<T>> {
    await this.recordFhirQuota(FhirQuotaCost.WRITE);

    const startTime = Date.now();
    try {
      let result: WithId<T>;
      if (options?.ifMatch) {
        // Conditional update requires transaction
        result = await this.withTransaction((txRepo) => txRepo.updateResourceImpl(resource, false, options), {
          resourceTypes: resource.resourceType,
        });
      } else {
        result = await this.updateResourceImpl(resource, false, options);
      }
      const durationMs = Date.now() - startTime;
      await this.postCommit(async () => {
        this.logEvent(UpdateInteraction, AuditEventOutcome.Success, undefined, { resources: [result], durationMs });
      });
      return result;
    } catch (err) {
      const durationMs = Date.now() - startTime;
      this.logEvent(UpdateInteraction, AuditEventOutcome.MinorFailure, err, { resources: [resource], durationMs });
      throw err;
    }
  }

  private checkResourcePermissions<T extends Resource>(resource: T, interaction: AccessPolicyInteraction): WithId<T> {
    if (!isString(resource.resourceType)) {
      throw new OperationOutcomeError(badRequest('Invalid resource type'));
    }
    if (!isResourceWithId(resource)) {
      throw new OperationOutcomeError(badRequest('Missing id'));
    }
    const { resourceType, id } = resource;
    if (!isUUID(id)) {
      throw new OperationOutcomeError(badRequest('Invalid id'));
    }

    // Add default profiles before validating resource
    if (!resource.meta?.profile) {
      const defaultProfiles = this.currentProject()?.defaultProfile?.find(
        (o) => o.resourceType === resourceType
      )?.profile;
      if (defaultProfiles?.length) {
        resource.meta = { ...resource.meta, profile: defaultProfiles };
      }
    }
    if (!this.supportsInteraction(interaction, resourceType)) {
      throw new OperationOutcomeError(forbidden);
    }
    return resource;
  }

  private validateBinarySecurityContext(resource: Resource): void {
    if (resource.resourceType === 'Binary' && resource.securityContext?.reference?.startsWith('Binary/')) {
      throw new OperationOutcomeError(badRequest('Binary.securityContext cannot reference another Binary'));
    }
  }

  private async updateResourceImpl<T extends Resource>(
    resource: T,
    create: boolean,
    options?: RepositoryUpdateOptions
  ): Promise<WithId<T>> {
    // Promote before pre-commit validation and existing-resource reads.
    this.setMode(RepositoryMode.WRITER);
    const interaction = create ? AccessPolicyInteraction.CREATE : AccessPolicyInteraction.UPDATE;
    let validatedResource = this.checkResourcePermissions(resource, interaction);
    this.validateBinarySecurityContext(validatedResource);
    const { resourceType, id } = validatedResource;

    const preCommitResult = await preCommitValidation(this, validatedResource, 'update');

    if (
      isResourceWithId(preCommitResult, validatedResource.resourceType) &&
      preCommitResult.id === validatedResource.id
    ) {
      validatedResource = this.checkResourcePermissions(preCommitResult, interaction);
      this.validateBinarySecurityContext(validatedResource);
    }

    const { existing, deleted } = create ? {} : await this.checkExistingResource<T>(resourceType, id);
    // A PUT to a deleted resource restores it: an update of the last version before the delete that also needs create.
    // With no previous version at all, a PUT is a create.
    const previous = existing ?? deleted;
    const writeInteraction = previous ? interaction : AccessPolicyInteraction.CREATE;
    if (previous && !this.canUpdateExisting(previous)) {
      // Check before the update
      throw new OperationOutcomeError(forbidden);
    }
    // With no current version, no version can match
    if (options?.ifMatch && existing?.meta?.versionId !== options.ifMatch) {
      throw new OperationOutcomeError(preconditionFailed);
    }

    const restoredFields = this.restoreReadonlyFields(validatedResource, previous);
    // replaceConditionalReferences rewrites nested references in place, so it needs a resource
    // that shares no structure with validatedResource or the cached existing resource.
    let updated = await rewriteAttachments(RewriteMode.REFERENCE, this, deepClone(validatedResource));
    updated = await replaceConditionalReferences(this, updated);

    // Server-assigned meta elements replace any client-provided values, including primitive ids and extensions.
    // Overwriting rather than deleting keeps meta in V8's fast-property mode; undefined is omitted from JSON.
    const resultMeta: Meta = {
      ...updated.meta,
      versionId: this.generateId(resourceType),
      lastUpdated: this.getLastUpdated(previous, validatedResource),
      author: this.getAuthor(),
      onBehalfOf: this.context.onBehalfOf,
      deleted: undefined,
    };
    // Primitive ids and extensions are rare, so only delete the keys that exist.
    // Named accesses keep these checks monomorphic.
    const metaRecord = resultMeta as Record<string, unknown>;
    if (metaRecord._versionId !== undefined) {
      delete metaRecord._versionId;
    }
    if (metaRecord._lastUpdated !== undefined) {
      delete metaRecord._lastUpdated;
    }
    if (metaRecord._author !== undefined) {
      delete metaRecord._author;
    }
    if (metaRecord._onBehalfOf !== undefined) {
      delete metaRecord._onBehalfOf;
    }
    if (metaRecord._deleted !== undefined) {
      delete metaRecord._deleted;
    }

    const result = { ...updated, meta: resultMeta };

    const projectId = this.getProjectId(previous, updated);
    if (projectId) {
      if (!isUUID(projectId)) {
        throw new OperationOutcomeError(badRequest('Invalid meta.project'));
      }
      resultMeta.project = projectId;
      if (metaRecord._project !== undefined) {
        delete metaRecord._project;
      }
    }
    const accounts = await this.getAccounts(previous, updated);
    if (accounts) {
      resultMeta.account = accounts[0];
      resultMeta.accounts = accounts;
    }
    resultMeta.compartment = this.getCompartments(result);

    // Validate resource after all modifications and touchups above are done
    await validateRepositoryResource(this, result, previous);
    // If this is a Subscription resource we are creating, we want to make sure the user is not over their per-user limit
    if (create && result.resourceType === 'Subscription' && result.channel?.type === 'websocket') {
      const projectId = result.meta?.project;
      const author = result.meta?.author?.reference;
      if (!(projectId && author)) {
        throw new OperationOutcomeError(badRequest('No project or author connected to the specified Subscription.'));
      }
      const project = await this.getProjectById(projectId);
      assert(project);
      try {
        await checkWebSocketSubscriptionLimit(project, author);
      } catch {
        await cleanupUserSubs(author);
        await checkWebSocketSubscriptionLimit(project, author);
      }
    }

    // The server reads a ProjectMembership's references with system access to build the member's access, so
    // references a project admin writes to one are always checked. Only changed elements are checked, since the
    // admin may be unable to read references already on the membership.
    if (result.resourceType === 'ProjectMembership' && !this.isSuperAdmin()) {
      await this.preCommit(async () => {
        await validateResourceReferences(this, result, previous);
      });
    } else if (this.context.checkReferencesOnWrite) {
      await this.preCommit(async () => {
        await validateResourceReferences(this, result);
      });
    }

    if (!options?.forceNewVersion && this.isNotModified(existing, result)) {
      return this.redactWriteResult(existing, interaction, restoredFields);
    }

    if (!existing) {
      this.logPostMetadataFieldMatch(updated, result);
    }

    if (
      !this.isResourceWriteable(previous, result, writeInteraction) ||
      (deleted && !this.isResourceWriteable(undefined, result, AccessPolicyInteraction.CREATE))
    ) {
      // Check after the update
      throw new OperationOutcomeError(forbidden);
    }

    this.logAccountsChange(previous, updated, accounts, result);

    // Serialize once: the resource row, history row, and cache entry all share this string
    const content = stringify(result);
    await this.handleStorage(result, content, create);
    const copySource = options?.skipBinaryCopy ? undefined : existing;
    await this.postCommit(async () => this.handleBinaryUpdate(copySource, result));
    if (this.shouldAddBackgroundJobs(result)) {
      await this.postCommit(async () => {
        const project = await this.getProjectById(projectId);
        await addBackgroundJobs(result, existing, { project, interaction });
      });
    }

    const output = deepClone(result);
    return this.redactWriteResult(output, writeInteraction, restoredFields);
  }

  private shouldAddBackgroundJobs(resource: Resource): boolean {
    // Cache-only resources have no history rows for the dispatch worker to read
    return !this.context.skipBackgroundJobs && !this.isCacheOnly(resource);
  }

  /**
   * Handles a Binary resource update.
   * If the resource has embedded base-64 data, writes the data to the binary storage.
   * Otherwise if the resource already exists, copies the existing binary to the new resource.
   * @param existing - Existing binary if it exists.
   * @param resource - The resource to write to the database.
   */
  private async handleBinaryUpdate<T extends Resource>(existing: T | undefined, resource: T): Promise<void> {
    if (resource.resourceType !== 'Binary') {
      return;
    }

    if (resource.data) {
      await this.handleBinaryData(resource);
    } else if (existing) {
      await getBinaryStorage().copyBinary(existing as Binary, resource);
    }
  }

  /**
   * Handles a Binary resource with embedded base-64 data.
   * Writes the data to the binary storage and removes the data field from the resource.
   * @param resource - The resource to write to the database.
   */
  private async handleBinaryData(resource: Binary): Promise<void> {
    // Parse result.data as a base64 string
    const buffer = Buffer.from(resource.data as string, 'base64');

    // base64 data should be limited in size
    const maxBase64Bytes = getConfig().base64BinaryMaxBytes;
    if (maxBase64Bytes && buffer.length > maxBase64Bytes) {
      throw new OperationOutcomeError(badRequest(`base64Binary exceeds ${maxBase64Bytes} bytes`));
    }
    // Convert buffer to a Readable stream
    const stream = new Readable({
      read() {
        this.push(buffer);
        this.push(null); // Signifies the end of the stream (EOF)
      },
    });

    // Write the stream to the binary storage
    await getBinaryStorage().writeBinary(resource, undefined, resource.contentType, stream);

    // Remove the data field from the resource
    deleteElement(resource, 'data');
  }

  /**
   * Handles persisting data to at-rest storage: cache and/or database.
   * This method handles all the special cases for storage, including cache invalidation.
   * @param resource - The resource to store.
   * @param content - The resource serialized with `stringify()`.
   * @param create - Whether the resource is being create, or updated in place.
   */
  private async handleStorage(resource: WithId<Resource>, content: string, create: boolean): Promise<void> {
    if (this.isCacheOnly(resource)) {
      await this.setCacheEntry(resource, { force: true, content });
    } else {
      await this.writeToDatabase(resource, content, create);
    }

    // Handle special cases for resource caching
    if (resource.resourceType === 'Subscription' && resource.channel?.type === 'websocket' && create) {
      getLogger().info('[WS] Subscription created', {
        subscriptionId: resource.id,
        criteria: resource.criteria,
        user: resource.meta?.author?.reference,
      });
    }
  }

  /**
   * Writes the resource to the database.
   * This is a single atomic operation inside of a transaction.
   * @param resource - The resource to write to the database.
   * @param content - The resource serialized with `stringify()`.
   * @param create - If true, then the resource is being created.
   */
  private async writeToDatabase<T extends WithId<Resource>>(
    resource: T,
    content: string,
    create: boolean
  ): Promise<void> {
    await this.ensureInTransaction(
      async (txRepo) => {
        await txRepo.writeResource(resource, content);
        await txRepo.writeResourceVersion(resource, content);
        await txRepo.writeLookupTables(resource, create);

        // Queued on the transaction, so it reaches the cache together with its other writes when COMMIT returns
        // Skip writing AuditEvents to cache, since they are written in high volume but are seldom read by ID
        if (resource.resourceType !== 'AuditEvent') {
          await txRepo.setCacheEntry(resource, { content });
        } else if (!create) {
          // Explicitly remove old AuditEvents from cache on update, to prevent stale reads from cache
          await txRepo.deleteCacheEntries(resource.resourceType, [resource.id]);
        }
      },
      { resourceTypes: resource.resourceType, source: 'repo.writeToDatabase' }
    );
  }

  /**
   * Reads the version an update replaces.
   * Handles the following cases:
   *  - The resource exists: returns it as `existing`
   *  - The resource was deleted: returns the last version before the delete as `deleted`
   *  - Neither, and the user has permission to create by ID: returns neither
   *  - Neither, and the user does not have permission to create by ID: throws
   * @param resourceType - The FHIR resource type.
   * @param id - The resource ID.
   * @returns The existing resource, or the last version of the deleted resource.
   */
  private async checkExistingResource<T extends Resource>(
    resourceType: T['resourceType'],
    id: string
  ): Promise<{ existing?: WithId<T>; deleted?: WithId<T> }> {
    try {
      return { existing: await this.readResourceImpl<T>(resourceType, id, AccessPolicyInteraction.UPDATE) };
    } catch (err) {
      const outcome = normalizeOperationOutcome(err);
      if (!isOk(outcome) && !isNotFound(outcome) && !isGone(outcome)) {
        throw new OperationOutcomeError(outcome, { cause: err });
      }

      if (isGone(outcome)) {
        const deleted = await this.readDeletedVersion<T>(resourceType, id);
        if (deleted) {
          return { deleted: await this.authorizeBinarySecurityContext(deleted) };
        }
      }

      if (!this.canSetId()) {
        throw new OperationOutcomeError(outcome, { cause: err });
      }
      return {};
    }
  }

  /**
   * Reads the last version of a deleted resource from before the delete.
   * @param resourceType - The FHIR resource type.
   * @param id - The resource ID.
   * @returns The last version before the delete, or undefined if the latest version is not a delete.
   */
  private async readDeletedVersion<T extends Resource>(
    resourceType: T['resourceType'],
    id: string
  ): Promise<WithId<T> | undefined> {
    const rows = await this.sqlRead<{ content: string | null }>(
      new SelectQuery(resourceType + '_History')
        .column('content')
        .where('id', '=', id)
        .orderBy('lastUpdated', true)
        .limit(2),
      resourceType,
      { source: 'repo.readDeletedVersion' }
    );
    const [latest, previous] = rows.map((row) => parseHistoryContent(row.content));
    return latest?.meta?.deleted && previous && !previous.meta?.deleted ? (previous as WithId<T>) : undefined;
  }

  /**
   * Returns true if the resource is not modified from the existing resource.
   * @param existing - The existing resource.
   * @param updated - The updated resource.
   * @returns True if the resource is not modified.
   */
  private isNotModified<T extends Resource>(existing: T | undefined, updated: T): existing is T {
    if (!existing) {
      return false;
    }

    // When stricter FHIR validation is enabled, then this can be removed.
    // At present, there are some cases where a server accepts "empty" values that escape the deep equals.
    const cleanExisting = JSON.parse(stringify(existing));
    const cleanUpdated = JSON.parse(stringify(updated));
    return deepEquals(cleanExisting, cleanUpdated);
  }

  /**
   * Reindexes the resource.
   * This is only available to the system and super admin accounts.
   * This should not result in any change to the resource or its history.
   * @param resourceType - The resource type.
   * @param id - The resource ID.
   * @returns Promise to complete.
   */
  async reindexResource<T extends Resource = Resource>(resourceType: T['resourceType'], id: string): Promise<void> {
    this.assertUsable();
    if (!this.isSuperAdmin()) {
      throw new OperationOutcomeError(forbidden);
    }

    await this.withTransaction(
      async (txRepo) => {
        const resource = await txRepo.readResourceImpl<T>(resourceType, id, AccessPolicyInteraction.READ);
        return txRepo.reindexResources([resource]);
      },
      { resourceTypes: resourceType, source: 'repo.reindexResource' }
    );
  }

  /**
   * Internal implementation of reindexing a resource.
   * This accepts a resource as a parameter, rather than a resource type and ID.
   * When doing a bulk reindex, this will be more efficient because it avoids unnecessary reads.
   * @param resources - The resource(s) to reindex.
   */
  async reindexResources<T extends Resource>(resources: WithId<T>[]): Promise<void> {
    this.assertUsable();
    if (!this.isSuperAdmin()) {
      throw new OperationOutcomeError(forbidden);
    }
    if (!resources.length) {
      return;
    }
    const resourceType = resources[0].resourceType;
    for (let i = 1; i < resources.length; i++) {
      if (resources[i].resourceType !== resourceType) {
        throw new OperationOutcomeError(badRequest('All resources must be of the same type'));
      }
    }

    // Since the page size could be relatively large (1k+), preferring a simple for loop with re-used variables
    // eslint-disable-next-line @typescript-eslint/prefer-for-of
    for (let i = 0; i < resources.length; i++) {
      const resource = resources[i];
      const meta = resource.meta as Meta;
      meta.compartment = this.getCompartments(resource);

      if (!meta.project) {
        const projectRef = meta.compartment.find((r) => r.reference?.startsWith('Project/'));
        meta.project = resolveId(projectRef);
      }
    }

    await this.ensureInTransaction(
      async (txRepo) => {
        await txRepo.batchWriteLookupTables(resources, false);
        await txRepo.batchWriteResources(resources);
      },
      { resourceTypes: resourceType, source: 'repo.reindexResources' }
    );
  }

  /**
   * Restores archived versions of one resource type, preserving ids, version ids, and meta.
   * Inserts each version into history, then rebuilds the current row from the latest stored version.
   * Idempotent, and does not trigger subscriptions or bots.
   * This is only available to super admins.
   * @param resourceType - The FHIR resource type.
   * @param projectId - The project being restored. Every version must belong to it.
   * @param versions - The archived versions.
   */
  async restoreResourceVersions(resourceType: ResourceType, projectId: string, versions: Resource[]): Promise<void> {
    this.assertUsable();
    // Protected types are server-wide (e.g. JsonWebKey signing keys), so an archive must never contain them
    if (!this.isSuperAdmin() || protectedResourceTypes.includes(resourceType)) {
      throw new OperationOutcomeError(forbidden);
    }
    // Super admin Project fields come from the target, never the archive, so reruns keep what the operator set
    let existingProject: Project | undefined;
    if (resourceType === 'Project') {
      const [row] = await this.sqlRead<{ content: string }>(
        new SelectQuery('Project').column('content').where('id', '=', projectId),
        'Project',
        { mode: DatabaseMode.WRITER }
      );
      existingProject = row ? (parseHistoryContent(row.content) as Project) : undefined;
    }
    const restored = versions.map((v) => {
      if (v.resourceType !== resourceType || !isRestorableToProject(v, projectId)) {
        throw new OperationOutcomeError(
          badRequest(`${v.resourceType}/${v.id} does not belong to Project/${projectId}`)
        );
      }
      return v.resourceType === 'Project' ? replaceSuperAdminProjectFields(v, existingProject) : v;
    });
    const ids = [...new Set(versions.map((v) => v.id as string))];

    await this.withTransaction(
      async (txRepo) => {
        const conflicts = await txRepo.sqlRead<{ id: string }>(
          new SelectQuery(resourceType).column('id').where('id', 'IN', ids).where('projectId', '!=', projectId),
          resourceType,
          { mode: DatabaseMode.WRITER }
        );
        if (conflicts.length) {
          throw new OperationOutcomeError(badRequest(`${resourceType}/${conflicts[0].id} belongs to another project`));
        }

        await txRepo.sqlWrite(
          new InsertQuery(
            resourceType + '_History',
            restored.map((v) => ({
              id: v.id,
              versionId: v.meta?.versionId,
              lastUpdated: v.meta?.lastUpdated,
              content: stringify(v),
            }))
          ).ignoreOnConflict(),
          resourceType
        );

        // Latest per id from the database, so reruns and versions split across batches resolve correctly
        const latest = await txRepo.sqlRead<Omit<HistoryRow, 'versionId'>>(
          new SelectQuery(resourceType + '_History')
            .distinctOn('id')
            .column('id')
            .column('lastUpdated')
            .column('content')
            .where('id', 'IN', ids)
            .orderBy('id')
            .orderBy('lastUpdated', true)
            .orderBy('versionId', true),
          resourceType,
          { mode: DatabaseMode.WRITER }
        );

        const current: WithId<Resource>[] = [];
        const deleted: { id: string; lastUpdated: Date }[] = [];
        for (const row of latest) {
          const resource = parseHistoryContent(row.content) as WithId<Resource>;
          if (resource.meta?.deleted) {
            deleted.push(row);
          } else {
            current.push(resource);
          }
        }
        if (deleted.length) {
          const deletedRows = deleted.map((row) =>
            buildDeletedResourceRow(
              { resourceType, id: row.id, meta: { project: projectId } } as WithId<Resource>,
              row.lastUpdated
            )
          );
          await txRepo.sqlWrite(new InsertQuery(resourceType, deletedRows).mergeOnConflict(), resourceType);
          for (const row of deleted) {
            await txRepo.deleteFromLookupTables({ resourceType, id: row.id } as WithId<Resource>);
          }
        }
        await txRepo.reindexResources(current);
        await txRepo.deleteCacheEntries(resourceType, ids);
      },
      { resourceTypes: resourceType, source: 'repo.restoreResourceVersions' }
    );
  }

  /**
   * Resends subscriptions for the resource.
   * This is only available to the admin accounts.
   * This should not result in any change to the resource or its history.
   *
   * By default, subscriptions are resent for the current version of the resource.
   * If `options.versionId` is specified, subscriptions are resent for that historical version,
   * which allows replaying the original event after a delivery outage.
   * @param resourceType - The resource type.
   * @param id - The resource ID.
   * @param options - Additional options.
   * @returns Promise to complete.
   */
  async resendSubscriptions<T extends Resource = Resource>(
    resourceType: T['resourceType'],
    id: string,
    options?: ResendSubscriptionsOptions
  ): Promise<void> {
    this.assertUsable();
    if (!this.isSuperAdmin() && !this.isProjectAdmin()) {
      throw new OperationOutcomeError(forbidden);
    }

    const interaction = options?.interaction ?? 'update';
    const versionId = options?.versionId;
    let resource: WithId<T>;
    let previousVersion: T | undefined;

    if (interaction === 'delete') {
      // The newest history entry must be the delete, and the entry before it is the version that was deleted.
      // Reading history with the caller's repo applies the caller's access checks.
      const history = await this.readHistory<T>(resourceType, id, { limit: 2 });
      const deletedVersionId = history.entry?.[1]?.resource?.meta?.versionId;
      if (history.entry?.[0]?.request?.method !== 'DELETE' || !deletedVersionId) {
        throw new OperationOutcomeError(preconditionFailed);
      }
      if (versionId && versionId !== deletedVersionId) {
        throw new OperationOutcomeError(badRequest('versionId must be the last version before the delete'));
      }
      // Load the unredacted version, exactly as the subscription worker does for delivery.
      resource = await this.getSystemRepo().readVersion<T>(resourceType, id, deletedVersionId);
      // Matches deleteResource, which uses the deleted resource as both the current and previous version.
      previousVersion = resource;
    } else if (versionId) {
      // Authorize with the caller's access checks first.
      await this.readVersion<T>(resourceType, id, versionId);
      // Then load the unredacted versions, exactly as the subscription worker does for delivery,
      // so that meta.project is present and criteria are evaluated against the delivered payload.
      const systemRepo = this.getSystemRepo();
      resource = await systemRepo.readVersion<T>(resourceType, id, versionId);
      if (interaction === 'update') {
        const previousVersionId = await findPreviousVersionId(systemRepo, resourceType, id, versionId);
        if (previousVersionId) {
          previousVersion = await systemRepo.readVersion<T>(resourceType, id, previousVersionId);
        }
      }
    } else {
      resource = await this.readResourceImpl<T>(resourceType, id, AccessPolicyInteraction.READ);
      if (interaction === 'update') {
        const history = await this.readHistory(resourceType, id, { limit: 2 });
        if (history.entry?.[0]?.resource?.meta?.versionId !== resource.meta?.versionId) {
          throw new OperationOutcomeError(preconditionFailed);
        }
        previousVersion = history.entry?.[1]?.resource;
      }
    }

    // Linked Projects are read-only, so only resources in the caller's own Project can be resent
    if (!this.isSuperAdmin() && resource.meta?.project !== this.currentProject()?.id) {
      throw new OperationOutcomeError(forbidden);
    }

    return addSubscriptionJobs(
      resource,
      previousVersion,
      {
        project: await this.getProjectById(resource.meta?.project),
        interaction,
      },
      options
    );
  }

  async deleteResource<T extends Resource = Resource>(
    resourceType: T['resourceType'],
    id: string,
    options?: DeleteResourceOptions
  ): Promise<void> {
    await this.recordFhirQuota(FhirQuotaCost.WRITE);

    const startTime = Date.now();
    let resource: WithId<T>;
    try {
      // ensure existing resource read goes to the writer
      this.setMode(RepositoryMode.WRITER);
      resource = await this.readResourceImpl<T>(resourceType, id, AccessPolicyInteraction.DELETE);
    } catch (err) {
      const outcomeErr = err as OperationOutcomeError;
      if (isGone(outcomeErr.outcome)) {
        if (options?.ifMatch) {
          // Trying to delete something that was already deleted tells us that someone mutated this
          // since our requested version; report that error.
          throw new OperationOutcomeError(preconditionFailed);
        }
        return; // Resource is already deleted, return successfully
      }
      throw err;
    }

    try {
      if (!this.canPerformInteraction(AccessPolicyInteraction.DELETE, resource)) {
        throw new OperationOutcomeError(forbidden);
      }
      if (options?.ifMatch && resource.meta?.versionId !== options.ifMatch) {
        throw new OperationOutcomeError(preconditionFailed);
      }

      await preCommitValidation(this, resource, 'delete');

      // Also deleted after COMMIT below; deleting first means a cache failure aborts the delete instead of leaving
      // the resource readable from cache
      await this.deleteCacheEntries(resourceType, [id]);

      // Clean up per-user and project active sets for deleted WebSocket subscriptions
      if (resource.resourceType === 'Subscription' && resource.channel?.type === 'websocket') {
        const author = resource.meta?.author?.reference;
        const projectId = resource.meta?.project;
        const criteriaResourceType = resource.criteria?.split('?')[0];
        const cleanupPromises: Promise<number>[] = [];
        if (author) {
          cleanupPromises.push(removeUserActiveWebSocketSubscriptions(author, [`Subscription/${id}`]));
        }
        if (projectId && criteriaResourceType && isResourceType(criteriaResourceType)) {
          cleanupPromises.push(removeActiveSubscriptions(projectId, criteriaResourceType, [`Subscription/${id}`]));
        }
        await Promise.all(cleanupPromises);
        if (author) {
          const userSubCount = await getUserActiveWebSocketSubscriptionCount(author);
          getLogger().info('[WS] Subscription deleted', {
            subscriptionId: resource.id,
            user: author,
            userSubscriptions: userSubCount,
          });
        }
      }

      if (!this.isCacheOnly(resource)) {
        await this.ensureInTransaction(
          async (txRepo) => {
            if (options?.ifMatch) {
              // Re-check against the snapshot this transaction writes from. A write committed after this
              // read fails the upsert below with a serialization error, and the retry lands back here.
              const current = await txRepo.readResourceFromDatabase<T>(resourceType, id, interactionsWithRead.delete);
              if (current.meta?.versionId !== options.ifMatch) {
                throw new OperationOutcomeError(preconditionFailed);
              }
            }

            // FHIR logical delete: retain history and append a new deleted version. Instance
            // reads and vread of that version return HTTP 410 Gone; prior versions stay readable.
            const versionId = txRepo.generateId(resourceType);
            const lastUpdated = new Date();

            // Main table: empty content with deleted=true so search/read return 410, not 404.
            const columns = buildDeletedResourceRow(resource, lastUpdated);

            // History table: minimal tombstone (resourceType, id, meta.deleted) for auditing and
            // warehouse sync. Public history bundles still omit the body and return 410 per spec.
            const historyContent = buildDeleteHistoryContent(resource, {
              versionId,
              lastUpdated,
              author: txRepo.getAuthor(),
            });

            await txRepo.sqlWrite(new InsertQuery(resourceType, [columns]).mergeOnConflict(), resourceType, {
              source: 'repo.deleteResource',
            });

            await txRepo.sqlWrite(
              new InsertQuery(resourceType + '_History', [
                {
                  id,
                  versionId,
                  lastUpdated: columns.lastUpdated,
                  content: historyContent,
                },
              ]),
              resourceType
            );

            await txRepo.deleteFromLookupTables(resource);
            await txRepo.deleteCacheEntries(resourceType, [id]);

            const durationMs = Date.now() - startTime;

            // Delete auditing via AuditEvent; FHIR does not require a searchable Provenance per delete.
            await txRepo.postCommit(async () => {
              txRepo.logEvent(DeleteInteraction, AuditEventOutcome.Success, undefined, {
                resources: [resource],
                durationMs,
              });
            });
          },
          { resourceTypes: resourceType, source: 'repo.deleteResource' }
        );
      }

      if (this.shouldAddBackgroundJobs(resource)) {
        await this.postCommit(async () => {
          const project = await this.getProjectById(resource.meta?.project);
          await addBackgroundJobs(resource, resource, { project, interaction: 'delete' });
        });
      }
    } catch (err) {
      const durationMs = Date.now() - startTime;
      this.logEvent(DeleteInteraction, AuditEventOutcome.MinorFailure, err, {
        resources: [{ reference: `${resourceType}/${id}` }],
        durationMs,
      });
      throw err;
    }
  }

  async patchResource<T extends Resource>(
    resourceType: T['resourceType'],
    id: string,
    patch: Operation[] | Parameters,
    options?: UpdateResourceOptions
  ): Promise<WithId<T>> {
    await this.recordFhirQuota(FhirQuotaCost.WRITE);

    const startTime = Date.now();
    try {
      return await this.ensureInTransaction(
        async (txRepo) => {
          // PATCH also requires read: the response and failing "test" operations disclose the stored resource
          const resource = await txRepo.readResourceImpl<T>(resourceType, id, AccessPolicyInteraction.READ);

          if (resource.resourceType !== resourceType) {
            throw new OperationOutcomeError(badRequest('Incorrect resource type'));
          }
          if (resource.id !== id) {
            throw new OperationOutcomeError(badRequest('Incorrect ID'));
          }

          // Check before evaluating the patch, which can disclose resource content (e.g. a failed "test" operation)
          if (!txRepo.canUpdateExisting(resource)) {
            throw new OperationOutcomeError(forbidden);
          }
          // Hidden fields are restored from the existing resource on update
          txRepo.removeHiddenFields(resource, updatePermission, true);

          if (Array.isArray(patch)) {
            patchObject(resource, patch);
          } else if (patch.parameter) {
            const params = parseParametersFromDefinitions(
              patchOperationDefinition.parameter as OperationDefinitionParameter[],
              patch.parameter
            );
            fhirpathPatchTypedValue(toTypedValue(resource), params.operation as FhirPathPatch[]);
          } else {
            return txRepo.removeHiddenFields(resource); // No patch present, return unmodified
          }

          // The patch itself may have changed resourceType or id
          if (resource.resourceType !== resourceType) {
            throw new OperationOutcomeError(badRequest('Patch cannot change resource type'));
          }
          if (resource.id !== id) {
            throw new OperationOutcomeError(badRequest('Patch cannot change resource ID'));
          }

          const result = await txRepo.updateResourceImpl(resource, false, options);
          const durationMs = Date.now() - startTime;

          await txRepo.postCommit(async () => {
            txRepo.logEvent(PatchInteraction, AuditEventOutcome.Success, undefined, {
              resources: [result],
              durationMs,
            });
          });
          return result;
        },
        { resourceTypes: resourceType, source: 'repo.patchResource' }
      );
    } catch (err) {
      const durationMs = Date.now() - startTime;
      this.logEvent(PatchInteraction, AuditEventOutcome.MinorFailure, err, {
        resources: [{ reference: `${resourceType}/${id}` }],
        durationMs,
      });
      throw err;
    }
  }

  /**
   * Permanently deletes the specified resource and all of its history.
   * This is only available to the system and super admin accounts.
   * @param resourceType - The FHIR resource type.
   * @param id - The resource ID.
   */
  async expungeResource(resourceType: ResourceType, id: string): Promise<void> {
    this.assertUsable();
    await this.expungeResources(resourceType, [id]);
  }

  /**
   * Permanently deletes the specified resources and all of its history.
   * This is only available to the system and super admin accounts.
   * @param resourceType - The FHIR resource type.
   * @param ids - The resource IDs.
   */
  async expungeResources(resourceType: ResourceType, ids: string[]): Promise<void> {
    this.assertUsable();
    if (!this.isSuperAdmin() && !this.isProjectAdmin()) {
      throw new OperationOutcomeError(forbidden);
    }
    if (ids.length === 0) {
      return;
    }
    if (ids.length > 10000) {
      throw new OperationOutcomeError(badRequest('Expunge request contains too many IDs'));
    }

    const projectId = this.isSuperAdmin() ? undefined : this.currentProject()?.id;
    const deletedIds = await this.withTransaction<string[]>(
      async (txRepo) => {
        const deleteQuery = new DeleteQuery(resourceType).where('id', 'IN', ids).returning('id').returning('projectId');
        if (projectId) {
          deleteQuery.where('projectId', '=', projectId);
        }
        const deleteResult = await txRepo.sqlWrite<{ id: string; projectId: string }>(deleteQuery, resourceType, {
          source: 'repo.expungeResources.resource',
        });
        if (deleteResult.length === 0) {
          return [];
        }

        const deletedIds = new Array<string>(deleteResult.length);
        for (let i = 0; i < deleteResult.length; i++) {
          const res = deleteResult[i];
          deletedIds[i] = res.id;
          await txRepo.deleteFromLookupTables({ resourceType, id: res.id } as WithId<Resource>);
        }

        // Expunging a Binary must also remove its bytes from binary storage. Every version of a
        // Binary has its own stored object (see BaseBinaryStorage.getKey: "binary/<id>/<versionId>"),
        // so collect the versionIds from the history rows being deleted rather than only the current
        // version. RETURNING on the delete avoids a separate read, which would target the reader
        // pool and conflict with the writer client pinned by this transaction.
        const historyDelete = new DeleteQuery(resourceType + '_History').where('id', 'IN', deletedIds);
        const collectStorageKeys = resourceType === 'Binary';
        if (collectStorageKeys) {
          historyDelete.returning('id').returning('versionId');
        }
        const historyResult = await txRepo.sqlWrite<{ id: string; versionId?: string }>(historyDelete, resourceType);

        const lastUpdated = new Date();
        await txRepo.sqlWrite(
          new InsertQuery(
            resourceType + '_History',
            deleteResult.map((res) => {
              const versionId = txRepo.generateId(resourceType);
              return {
                id: res.id,
                versionId,
                lastUpdated,
                content: buildExpungedHistoryContent(
                  resourceType,
                  res.id,
                  versionId,
                  lastUpdated,
                  txRepo.getAuthor(),
                  res.projectId
                ),
              };
            })
          ),
          resourceType,
          { source: 'repo.expungeResources.tombstone' }
        );

        await txRepo.deleteCacheEntries(resourceType, deletedIds);

        if (collectStorageKeys && historyResult.length > 0) {
          // Deliberately after the transaction commits: deleting stored objects is irreversible, and
          // this transaction is serializable and may be retried or rolled back.
          const storageKeys = historyResult.map((row) => getBinaryStorageKey(row.id, row.versionId));
          await txRepo.postCommit(() => deleteBinaryStorageObjects(storageKeys));
        }

        return deletedIds;
      },
      { serializable: true, resourceTypes: resourceType, source: 'repo.expungeResources' }
    );
    incrementCounter(
      `medplum.fhir.interaction.delete.count`,
      { attributes: { resourceType, result: 'success' } },
      deletedIds.length
    );
    await this.resourceCap()?.deleted(deletedIds.length);

    // Log only, like search: one AuditEvent per 1000 expunged resources
    for (let i = 0; i < deletedIds.length; i += 1000) {
      logAuditEvent(
        createAuditEvent(
          RestfulOperationType,
          DeleteInteraction,
          this.context.projects?.[0],
          this.context.author,
          this.context.remoteAddress,
          AuditEventOutcome.Success,
          {
            entityDetail: deletedIds
              .slice(i, i + 1000)
              .map((id) => ({ type: 'expunged', valueString: `${resourceType}/${id}` })),
            client: this.context.client,
          }
        )
      );
    }
  }

  /**
   * Purges resources of the specified type that were last updated before the specified date.
   * This is only available to the system and super admin accounts.
   * @param resourceType - The FHIR resource type.
   * @param before - The date before which resources should be purged.
   */
  async purgeResources(resourceType: ResourceType, before: string): Promise<void> {
    this.assertUsable();
    if (!this.isSuperAdmin()) {
      throw new OperationOutcomeError(forbidden);
    }

    const client = this.getDatabaseClient(repoAccess.sqlWrite(resourceType, { source: 'repo.purgeResources' }));

    // Delete from lookup tables first
    // These operations use the main resource table for lastUpdated, so must come first
    for (const lookupTable of lookupTables) {
      await lookupTable.purgeValuesBefore(client, resourceType, before);
    }

    await this.sqlWrite(new DeleteQuery(resourceType).where('lastUpdated', '<=', before), resourceType);
    await this.sqlWrite(new DeleteQuery(resourceType + '_History').where('lastUpdated', '<=', before), resourceType);
  }

  async search<T extends Resource>(
    searchRequest: SearchRequest<T>,
    options?: SearchOptions
  ): Promise<Bundle<WithId<T>>> {
    await this.recordFhirQuota(FhirQuotaCost.SEARCH);

    const startTime = Date.now();
    try {
      // Resource type validation is performed in the searchImpl function
      const result = await searchImpl(this, searchRequest, options);
      const durationMs = Date.now() - startTime;
      this.logEvent(SearchInteraction, AuditEventOutcome.Success, undefined, {
        searchRequest,
        entityDetail: searchResultsDetail(result.entry?.map((e) => e.resource as WithId<Resource>)),
        durationMs,
      });
      return result;
    } catch (err) {
      const durationMs = Date.now() - startTime;
      this.logEvent(SearchInteraction, AuditEventOutcome.MinorFailure, err, { searchRequest, durationMs });
      throw err;
    }
  }

  async processAllResources<T extends Resource>(
    initialSearchRequest: SearchRequest<T>,
    process: (resource: WithId<T>) => Promise<void>,
    options?: ProcessAllResourcesOptions
  ): Promise<void> {
    this.assertUsable();
    let searchRequest: SearchRequest<T> | undefined = initialSearchRequest;
    while (searchRequest) {
      const bundle: Bundle<T> = await this.search<T>(searchRequest);
      if (!bundle.entry?.length) {
        break;
      }
      for (const entry of bundle.entry) {
        if (entry.resource?.id) {
          await process(entry.resource as WithId<T>);
        }
      }
      const nextLink = bundle.link?.find((b) => b.relation === 'next');
      if (nextLink) {
        searchRequest = parseSearchRequest<T>(nextLink.url);
        if (options?.delayBetweenPagesMs) {
          await sleep(options.delayBetweenPagesMs);
        }
      } else {
        searchRequest = undefined;
      }
    }
  }

  async searchByReference<T extends Resource>(
    searchRequest: SearchRequest<T>,
    referenceField: string,
    references: string[]
  ): Promise<Record<string, WithId<T>[]>> {
    await this.recordFhirQuota(references.length * FhirQuotaCost.SEARCH);
    const startTime = Date.now();
    try {
      const result = await searchByReferenceImpl(this, searchRequest, referenceField, references);
      const durationMs = Date.now() - startTime;
      for (const ref of references) {
        const refFilter: Filter = { code: referenceField, operator: 'eq', value: ref };
        const refSearch: SearchRequest = {
          ...searchRequest,
          filters: searchRequest.filters ? [...searchRequest.filters, refFilter] : [refFilter],
        };
        this.logEvent(SearchInteraction, AuditEventOutcome.Success, undefined, {
          searchRequest: refSearch,
          entityDetail: searchResultsDetail(result[ref]),
          durationMs,
        });
      }
      return result;
    } catch (err) {
      const durationMs = Date.now() - startTime;
      this.logEvent(SearchInteraction, AuditEventOutcome.MinorFailure, err, { searchRequest, durationMs });
      throw err;
    }
  }

  /**
   * Returns true if the repository can read deleted resources.
   *
   * A deleted row keeps only id, project, and lastUpdated, so access policy criteria and compartments cannot
   * be evaluated against it. Project admin resource types are exempt because their admin criteria only match
   * on `_project` or `_id`.
   * @returns True unless the access policy restricts a non-admin resource type by criteria or compartment.
   */
  canReadDeleted(): boolean {
    if (this.isSuperAdmin()) {
      return true;
    }
    for (const policy of this.context.accessPolicy?.resource ?? []) {
      if (!projectAdminResourceTypes.includes(policy.resourceType) && (policy.criteria || policy.compartment)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Adds filters to ignore soft-deleted resources.
   * @param builder - The select query builder.
   */
  addDeletedFilter(builder: SelectQuery): void {
    builder.where('deleted', '=', false);
  }

  /**
   * Adds security filters to the select query.
   * @param builder - The select query builder.
   * @param resourceType - The resource type for compartments.
   * @param interactions - The FHIR interactions being performed. A row matches if any of them is permitted.
   */
  addSecurityFilters(
    builder: SelectQuery,
    resourceType: string,
    interactions: readonly AccessPolicyInteraction[]
  ): void {
    this.addProjectFilters(builder, resourceType);
    this.addAccessPolicyFilters(builder, resourceType, interactions);
  }

  /**
   * Returns the project IDs that searches for the given resource type are restricted to.
   * @param resourceType - The resource type being searched.
   * @returns The project IDs, or undefined if searches are not restricted by project.
   */
  getSearchProjectIds(resourceType: string): string[] | undefined {
    // No compartment restrictions for admins.
    if (this.isSuperAdmin()) {
      return undefined;
    }
    return this.getPermittedProjectIds(resourceType);
  }

  /**
   * Returns the permitted project IDs the Repository is allowed to access for the given resource type.
   * @param resourceType - The resource type.
   * @returns The permitted project IDs or undefined if all projects are permitted
   */
  private getPermittedProjectIds(resourceType: string): string[] | undefined {
    return getPermittedProjectIds(this.context.projects, resourceType);
  }

  /**
   * Adds the "project" filter to the select query.
   * @param builder - The select query builder.
   * @param resourceType - The resource type being searched.
   */
  private addProjectFilters(builder: SelectQuery, resourceType: string): void {
    const projectIds = this.getSearchProjectIds(resourceType);
    if (projectIds) {
      builder.where('projectId', 'IN', projectIds);
    }
  }

  /**
   * Adds access policy filters to the select query.
   * @param builder - The select query builder.
   * @param resourceType - The resource type being read or searched.
   * @param interactions - The FHIR interactions being performed. A row matches if any of them is permitted.
   */
  private addAccessPolicyFilters(
    builder: SelectQuery,
    resourceType: string,
    interactions: readonly AccessPolicyInteraction[]
  ): void {
    const accessPolicy = this.context.accessPolicy;
    if (!accessPolicy?.resource) {
      return;
    }

    // Binary has no search parameters, so it cannot be restricted by an access policy
    if (resourceType === 'Binary') {
      return;
    }

    const expressions: Expression[] = [];
    // Entries for different interactions often share criteria, e.g. from SMART scopes on the same compartment
    const seenCriteria = new Set<string>();

    let matched = false;
    for (const policy of accessPolicy.resource) {
      if (interactions.some((i) => shallowMatchesResourcePolicy(policy, resourceType as ResourceType, i))) {
        matched = true;
        const policyCompartmentId = resolveId(policy.compartment);
        if (policyCompartmentId) {
          // Deprecated - to be removed
          // Add compartment restriction for the access policy.
          expressions.push(
            new Condition('compartments', 'ARRAY_OVERLAPS_AND_IS_NOT_NULL', policyCompartmentId, 'UUID[]')
          );
        } else if (policy.criteria) {
          if (!policy.criteria.startsWith(policy.resourceType + '?')) {
            getLogger().error('Invalid access policy criteria', {
              accessPolicy: accessPolicy.id,
              resourceType: policy.resourceType,
              criteria: policy.criteria,
            });
            // Fail closed: a criteria that cannot be applied must not leave the type unfiltered
            throw new OperationOutcomeError(forbidden);
          }

          // Add subquery for access policy criteria.
          let criteria = policy.criteria;
          if (policy.resourceType === '*') {
            const queryIndex = criteria.indexOf('?');
            criteria = resourceType + '?' + criteria.slice(queryIndex + 1);
          }
          if (seenCriteria.has(criteria)) {
            continue;
          }
          seenCriteria.add(criteria);
          const searchRequest = parseSearchRequest(criteria);
          const accessPolicyExpression = buildSearchExpression(
            this,
            builder,
            searchRequest.resourceType,
            searchRequest
          );
          if (accessPolicyExpression) {
            expressions.push(accessPolicyExpression);
          }
        } else {
          // Allow access to all resources in the compartment.
          return;
        }
      }
    }

    if (!matched) {
      // Fail closed: no entry grants these interactions on this resource type
      builder.predicate.expressions.push(new Constant('false'));
    } else if (expressions.length > 0) {
      builder.predicate.expressions.push(new Disjunction(expressions));
    }
  }

  /**
   * Writes the resource to the resource table.
   * This builds all search parameter columns.
   * This does *not* write the version to the history table.
   * @param resource - The resource.
   * @param content - The resource serialized with `stringify()`.
   */
  protected async writeResource(resource: Resource, content: string): Promise<void> {
    const row = buildResourceRow(resource, Repository.VERSION, content);
    await this.sqlWrite(new InsertQuery(resource.resourceType, [row]).mergeOnConflict(), resource.resourceType, {
      source: 'repo.writeResource',
    });
  }

  protected async batchWriteResources(resources: Resource[]): Promise<void> {
    if (!resources.length) {
      return;
    }

    await this.sqlWrite(
      new InsertQuery(
        resources[0].resourceType,
        resources.map((r) => buildResourceRow(r, Repository.VERSION))
      ).mergeOnConflict(),
      resources[0].resourceType,
      {
        source: 'repo.batchWriteResources',
      }
    );
  }

  /**
   * Writes a version of the resource to the resource history table.
   * @param resource - The resource.
   * @param content - The resource serialized with `stringify()`.
   */
  protected async writeResourceVersion(resource: Resource, content: string): Promise<void> {
    const resourceType = resource.resourceType;
    const meta = resource.meta as Meta;

    await this.sqlWrite(
      new InsertQuery(resourceType + '_History', [
        {
          id: resource.id,
          versionId: meta.versionId,
          lastUpdated: meta.lastUpdated,
          content,
        },
      ]),
      resourceType
    );
  }

  /**
   * Builds a list of compartments for the resource for writing.
   * FHIR compartments are used for two purposes.
   * 1) Search narrowing (i.e., /Patient/123/Observation searches within the patient compartment).
   * 2) Access controls.
   * @param resource - The resource.
   * @returns The list of compartments for the resource.
   */
  private getCompartments(resource: WithId<Resource>): Reference[] {
    const compartments = new Set<string>();

    if (resource.meta?.project && isUUID(resource.meta.project)) {
      // Deprecated - to be removed after migrating all tables to use "projectId" column
      compartments.add('Project/' + resource.meta.project);
    }

    if (resource.resourceType === 'User' && resource.project?.reference && resolveUUID(resource.project)) {
      // Deprecated - to be removed after migrating all tables to use "projectId" column
      compartments.add(resource.project.reference);
    }

    if (resource.meta?.accounts) {
      for (const account of resource.meta.accounts) {
        if (!account.reference?.startsWith('Project/') && resolveUUID(account)) {
          compartments.add(account.reference as string);
        }
      }
    } else if (resource.meta?.account && !resource.meta.account.reference?.startsWith('Project/')) {
      if (resolveUUID(resource.meta.account)) {
        compartments.add(resource.meta.account.reference as string);
      }
    }

    for (const patient of getPatients(resource)) {
      if (resolveUUID(patient)) {
        compartments.add(patient.reference);
      }
    }

    const results: Reference[] = [];
    for (const reference of compartments.values()) {
      results.push({ reference });
    }

    return results;
  }

  supportsRangeSearch(): boolean {
    return Boolean(getConfig().rangeSearch || this.currentProject()?.features?.includes('range-search'));
  }

  /**
   * Writes resources values to the lookup tables.
   * @param resource - The resource to index.
   * @param create - If true, then the resource is being created.
   */
  protected async writeLookupTables(resource: WithId<Resource>, create: boolean): Promise<void> {
    const client = this.getDatabaseClient(
      repoAccess.sqlWrite(resource.resourceType, { source: 'repo.writeLookupTables' })
    );
    for (const lookupTable of lookupTables) {
      await lookupTable.indexResource(client, resource, create);
    }
  }

  protected async batchWriteLookupTables<T extends Resource>(resources: WithId<T>[], create: boolean): Promise<void> {
    if (!resources.length) {
      return;
    }
    const client = this.getDatabaseClient(
      repoAccess.sqlWrite(resources[0].resourceType, { source: 'repo.batchWriteLookupTables' })
    );
    for (const lookupTable of lookupTables) {
      await lookupTable.batchIndexResources(client, resources, create);
    }
  }

  /**
   * Deletes values from lookup tables.
   * @param resource - The resource to delete.
   */
  protected async deleteFromLookupTables(resource: WithId<Resource>): Promise<void> {
    const client = this.getDatabaseClient(
      repoAccess.sqlWrite(resource.resourceType, { source: 'repo.deleteFromLookupTables' })
    );
    for (const lookupTable of lookupTables) {
      await lookupTable.deleteValuesForResource(client, resource);
    }
  }

  /**
   * Returns the last updated timestamp for the resource.
   * During historical data migration, some client applications are allowed
   * to override the timestamp.
   * @param existing - Existing resource if one exists.
   * @param resource - The FHIR resource.
   * @returns The last updated date.
   */
  private getLastUpdated(existing: Resource | undefined, resource: Resource): string {
    if (!existing) {
      // If the resource has a specified "lastUpdated",
      // and there is no existing version,
      // and the current context is a ClientApplication (i.e., OAuth client credentials),
      // then allow the ClientApplication to set the date.
      const lastUpdated = resource.meta?.lastUpdated;
      if (lastUpdated && this.canWriteProtectedMeta()) {
        return lastUpdated;
      }
    }

    // Otherwise, use "now"
    return new Date().toISOString();
  }

  /**
   * Returns the project ID for the resource.
   * If it is a public resource type, then returns the public project ID.
   * If it is a protected resource type, then returns the Medplum project ID.
   * Otherwise, by default, return the current context project ID.
   * @param existing - Existing resource if one exists.
   * @param updated - The FHIR resource.
   * @returns The project ID.
   */
  private getProjectId(existing: Resource | undefined, updated: Resource): string | undefined {
    if (updated.resourceType === 'Project') {
      return updated.id;
    }

    if (updated.resourceType === 'ProjectMembership') {
      return resolveId(updated.project);
    }

    if (updated.resourceType === 'Login') {
      // A Login joins its project once a membership is selected.
      // Logins from before May 2026 (before #9156) can still hold the "Project/new" placeholder after selecting one.
      return updated.membership ? resolveUUID(updated.project) : undefined;
    }

    if (this.isSuperAdmin() && SuperAdminProjectIdEditableResourceTypes.includes(updated.resourceType)) {
      // Super admins can add, remove, and the project compartment of users
      // and subscriptions (to manage server-scoped subscriptions)
      return updated?.meta?.project;
    }

    if (protectedResourceTypes.includes(updated.resourceType)) {
      return undefined;
    }

    const submittedProjectId = updated.meta?.project;
    if (submittedProjectId && this.canWriteProtectedMeta()) {
      // If the resource has an project (whether provided or from existing),
      // and the current context is allowed to write meta,
      // then use the provided value.
      return submittedProjectId;
    }

    return existing?.meta?.project ?? this.context.projects?.[0]?.id;
  }

  /**
   * Returns the author reference from the repository context.
   * meta.author is server-controlled and is never taken from the request body.
   * @returns The author value.
   */
  getAuthor(): Reference {
    return this.context.author;
  }

  /**
   * Returns the author reference string (resourceType/id).
   * If the current context is a ClientApplication, handles "on behalf of".
   * Otherwise uses the current context profile.
   * @param existing - Current (soon to be previous) resource, if one exists.
   * @param updated - The incoming updated resource.
   * @returns The account values.
   */
  private async getAccounts(
    existing: WithId<Resource> | undefined,
    updated: WithId<Resource>
  ): Promise<Reference[] | undefined> {
    if (updated.meta && this.canWriteAccount()) {
      // If the user specifies accounts, and they have permission, then use the provided accounts.
      const updatedAccounts = extractAccountReferences(updated.meta);
      return updatedAccounts;
    }

    const accounts = new Set<string>();
    if (!existing && this.context.accessPolicy?.compartment?.reference) {
      // If the creator's access policy specifies a compartment, then use it as the account.
      // The writer's access policy is only applied at resource creation: simply editing a
      // resource does NOT pull it into the user's account.
      accounts.add(this.context.accessPolicy.compartment.reference);
    }

    if (updated.resourceType === 'Patient') {
      // When examining a Patient resource, we only look at the individual patient
      // We should not call `getPatients` and `readReference`
      const existingAccounts = extractAccountReferences(existing?.meta);
      for (const account of existingAccounts ?? EMPTY) {
        accounts.add(account.reference as string);
      }
    } else {
      const systemRepo = this.getSystemRepo();
      const patients = await systemRepo.readReferences(getPatients(updated));
      for (const patient of patients) {
        if (patient instanceof Error) {
          getLogger().debug('Error setting patient compartment', patient);
          continue;
        }

        // If the patient has an account, then use it as the resource account.
        const patientAccounts = extractAccountReferences(patient.meta);
        for (const account of patientAccounts ?? EMPTY) {
          if (account.reference) {
            accounts.add(account.reference);
          }
        }
      }
    }

    let result: Reference[] | undefined;
    for (const reference of accounts) {
      result = append(result, { reference });
    }
    return result;
  }

  /**
   * Determines if the current user can manually set the ID field.
   * This is very powerful, and reserved for the system account.
   * @returns True if the current user can manually set the ID field.
   */
  private canSetId(): boolean {
    return this.isSuperAdmin();
  }

  /**
   * Determines if the current user can manually set certain protected meta fields
   * such as project, lastUpdated, etc.
   * @returns True if the current user can manually set protected meta fields.
   */
  private canWriteProtectedMeta(): boolean {
    return this.isSuperAdmin();
  }

  private canWriteAccount(): boolean {
    return Boolean(this.context.extendedMode && (this.isSuperAdmin() || this.isProjectAdmin()));
  }

  /**
   * Verifies that the current user would be allowed to perform the given interaction,
   * without the full check on the specific resource being interacted with.
   * @param interaction - The FHIR interaction being performed.
   * @param resourceType - The type of resource the interaction is performed on.
   * @returns True when the interaction is permitted by the access policy for the given resource type.
   */
  supportsInteraction(interaction: AccessPolicyInteraction, resourceType: string): boolean {
    if (!this.isSuperAdmin() && protectedResourceTypes.includes(resourceType)) {
      return false;
    }
    if (!this.context.accessPolicy) {
      return true;
    }
    return accessPolicySupportsInteraction(this.context.accessPolicy, interaction, resourceType as ResourceType);
  }

  /**
   * Determines if the current user can actually perform some interaction on the specified resource.
   * This is a more in-depth check, e.g. after building the candidate result of a write operation.
   * The resource MUST be complete: a stored version or a write candidate. Copies returned by `readResource()`
   * or search may lack hidden fields and `meta.project`, which changes the result; for those, read with
   * `readCompleteResource()` or use `canPerformInteractionById()` instead.
   * @param interaction - The interaction to be performed.
   * @param resource - The complete resource.
   * @returns The access policy permitting the interaction, or undefined if not permitted.
   */
  canPerformInteraction(interaction: AccessPolicyInteraction, resource: Resource): AccessPolicyResource | undefined {
    if (!this.isSuperAdmin()) {
      // Only Super Admins can access server-critical resource types
      if (protectedResourceTypes.includes(resource.resourceType)) {
        return undefined;
      }
      // Non-Superusers can only access resources in their Project, with read-only access to linked Projects
      if (readInteractions.includes(interaction)) {
        const resourceProjectId = resource.meta?.project;
        if (!resourceProjectId) {
          return undefined;
        }

        const permittedProjectIds = this.getPermittedProjectIds(resource.resourceType);
        if (permittedProjectIds && !permittedProjectIds.includes(resourceProjectId)) {
          return undefined;
        }
      } else if (resource.meta?.project !== this.context.projects?.[0]?.id) {
        return undefined;
      }
    }
    return satisfiedAccessPolicy(resource, interaction, this.context.accessPolicy);
  }

  /**
   * Determines if the current user can perform some interaction on the current version of a resource.
   * The stored resource is read in full, so the check sees fields that access policy hides from the user.
   * @param interaction - The interaction to be performed.
   * @param resourceType - The resource type.
   * @param id - The resource ID.
   * @returns True if the interaction is permitted; false if not, or if the resource cannot be read.
   */
  async canPerformInteractionById(
    interaction: AccessPolicyInteraction,
    resourceType: ResourceType,
    id: string
  ): Promise<boolean> {
    try {
      await this.readCompleteResource(resourceType, id, interaction);
      return true;
    } catch (err) {
      const outcome = normalizeOperationOutcome(err);
      if (isNotFound(outcome) || isGone(outcome) || outcome.id === forbidden.id) {
        return false;
      }
      throw err;
    }
  }

  /**
   * Determines if the current user can update the stored version of a resource.
   * Compartments are recomputed first, so the check uses the latest compartment rules.
   * @param existing - The stored resource; its `meta.compartment` is updated in place.
   * @returns True if the update is permitted.
   */
  private canUpdateExisting(existing: WithId<Resource>): boolean {
    existing.meta ??= {};
    existing.meta.compartment = this.getCompartments(existing);
    return Boolean(this.canPerformInteraction(AccessPolicyInteraction.UPDATE, existing));
  }

  /**
   * Check that a resource can be written in its current form.
   * @param previous - The resource before updates were applied.
   * @param current - The resource as it will be written.
   * @param interaction - The FHIR interaction being performed.
   * @returns True if the current user can write the specified resource type.
   */
  private isResourceWriteable(
    previous: Resource | undefined,
    current: Resource,
    interaction: 'create' | 'update'
  ): boolean {
    const matchingPolicy = this.canPerformInteraction(interaction, current);
    if (!matchingPolicy) {
      return false;
    }
    if (!matchingPolicy.writeConstraint) {
      return true;
    }

    return matchingPolicy.writeConstraint.every((constraint) => {
      const invariant = evalFhirPathTyped(
        constraint.expression as string,
        [{ type: current.resourceType, value: current }],
        {
          '%before': { type: previous?.resourceType ?? 'undefined', value: previous },
          '%after': { type: current.resourceType, value: current },
        }
      );
      return invariant.length === 1 && invariant[0].value === true;
    });
  }

  /**
   * Returns true if the resource is "cache only" and not written to the database.
   * This is a highly specialized use case for internal system resources.
   * @param resource - The candidate resource.
   * @returns True if the resource should be cached only and not written to the database.
   */
  private isCacheOnly(resource: Resource): boolean {
    if (resource.resourceType === 'Login' && (resource.authMethod === 'client' || resource.authMethod === 'execute')) {
      return true;
    }
    if (resource.resourceType === 'Subscription' && resource.channel?.type === 'websocket') {
      return true;
    }
    return false;
  }

  /**
   * Removes hidden fields from a resource as defined by the access policy.
   * This should be called for any "read" operation.
   * @param input - The input resource.
   * @param interaction - The interaction(s) whose access policy entries define the hidden fields.
   * @param extendedMode - Whether to keep internal meta fields. Defaults to the context's extended mode.
   * @returns The resource with hidden fields removed.
   */
  removeHiddenFields<T extends Resource>(
    input: T,
    interaction: readonly AccessPolicyInteraction[] = interactionsWithRead.read,
    extendedMode = this.context.extendedMode
  ): T {
    const accessPolicy = this.context.accessPolicy;
    if (!accessPolicy) {
      return this.removePolicyHiddenFields(input, EMPTY, extendedMode);
    }
    const interactions = typeof interaction === 'string' ? [interaction] : interaction;
    const policies = satisfiedAccessPolicies(input, interactions, accessPolicy);
    // The database can select rows whose criteria the in-memory check cannot confirm, such as old versions or
    // unsupported search parameters. Then no entry matches, so hide the fields of every entry for the interaction.
    for (let i = 0; i < interactions.length; i++) {
      if (!policies[i]) {
        for (const entry of accessPolicy.resource ?? EMPTY) {
          if (shallowMatchesResourcePolicy(entry, input.resourceType, interactions[i])) {
            policies.push(entry);
          }
        }
      }
    }
    return this.removePolicyHiddenFields(input, policies, extendedMode);
  }

  /**
   * Returns a resource read or written outside this repository, such as by a system repository, as this
   * repository's caller would see it on a read. If the caller cannot read the resource, for example because
   * the write moved it out of their access policy or project, only its type and id are returned.
   *
   * As on a read, a Binary is returned only if the caller can also read its `securityContext`.
   * @param resource - The resource to return to the caller. It is not modified.
   * @returns A copy without the fields hidden from the caller.
   */
  async toCallerView<T extends Resource>(resource: WithId<T>): Promise<WithId<T>> {
    this.assertUsable();
    const readPolicy = this.canPerformInteraction(AccessPolicyInteraction.READ, resource);
    if (!readPolicy || (resource.resourceType === 'Binary' && !(await this.canReadBinarySecurityContext(resource)))) {
      return { resourceType: resource.resourceType, id: resource.id } as WithId<T>;
    }
    return this.removePolicyHiddenFields(deepClone(resource), [readPolicy], this.context.extendedMode);
  }

  /**
   * Checks a Binary's `securityContext` as a read does.
   * @param resource - The Binary to check.
   * @returns False if a read would be rejected because of the `securityContext`.
   */
  private async canReadBinarySecurityContext(resource: Resource): Promise<boolean> {
    try {
      await this.authorizeBinarySecurityContext(resource);
      return true;
    } catch (err) {
      // The outcomes of a read that the caller is not allowed to make; others, such as quota errors, are rethrown
      if (err instanceof OperationOutcomeError && [400, 403, 404, 410].includes(getStatus(err.outcome))) {
        return false;
      }
      throw err;
    }
  }

  /**
   * Removes the hidden fields of the given access policy entries, and the internal meta fields unless in extended mode.
   * @param input - The input resource.
   * @param policies - The access policy entries whose hidden fields to remove.
   * @param extendedMode - Whether to keep internal meta fields.
   * @returns The resource with hidden fields removed.
   */
  private removePolicyHiddenFields<T extends Resource>(
    input: T,
    policies: readonly (AccessPolicyResource | undefined)[],
    extendedMode: boolean | undefined
  ): T {
    for (const policy of policies) {
      for (const field of policy?.hiddenFields ?? EMPTY) {
        removeField(input, field);
      }
    }
    if (!extendedMode && input.meta) {
      const meta = input.meta;
      // Assigning rather than deleting keeps meta in V8's fast-property mode; undefined is omitted from JSON.
      // Named stores keep these accesses monomorphic.
      meta.author = undefined;
      meta.project = undefined;
      meta.account = undefined;
      meta.accounts = undefined;
      meta.compartment = undefined;
      meta.deleted = undefined;
      // Primitive ids and extensions are rare, so only delete the keys that exist
      const record = meta as Record<string, unknown>;
      if (record._author !== undefined) {
        delete record._author;
      }
      if (record._project !== undefined) {
        delete record._project;
      }
      if (record._account !== undefined) {
        delete record._account;
      }
      if (record._accounts !== undefined) {
        delete record._accounts;
      }
      if (record._compartment !== undefined) {
        delete record._compartment;
      }
      if (record._deleted !== undefined) {
        delete record._deleted;
      }
    }
    return input;
  }

  /**
   * Diagnostic logging for access policy entry selection on create.
   * Logs the fields listed by the entry that matches the resource with server metadata assigned,
   * when those fields are present in the resource.
   * @param updated - The resource before server metadata is assigned.
   * @param result - The resource with server metadata assigned.
   */
  private logPostMetadataFieldMatch(updated: Resource, result: Resource): void {
    const policy = satisfiedAccessPolicy(result, AccessPolicyInteraction.CREATE, this.context.accessPolicy);
    const fields = [...(policy?.readonlyFields ?? []), ...(policy?.hiddenFields ?? [])];
    const present = fields.filter((field) => {
      const copy = deepClone(updated);
      removeField(copy, field);
      return !deepEquals(copy, updated);
    });
    if (present.length > 0) {
      getLogger().warn('Access policy field match after metadata', {
        resourceType: result.resourceType,
        projectId: result.meta?.project,
        criteria: policy?.criteria,
        fields: present,
      });
    }
  }

  private logAccountsChange(
    existing: Resource | undefined,
    updated: Resource,
    assigned: Reference[] | undefined,
    result: Resource
  ): void {
    if (!hasValidAccounts(updated)) {
      return;
    }
    if (
      !assigned?.length &&
      !hasAccountReferences(updated.meta) &&
      !hasAccountReferences(result.meta) &&
      !hasAccountReferences(existing?.meta)
    ) {
      // Fast path for the common case where no accounts are involved
      return;
    }

    const isAdmin = this.isSuperAdmin() || this.isProjectAdmin();
    if (isAdmin && this.context.extendedMode) {
      // Admin is allowed to set accounts directly
      return;
    }

    const toSet = (refs: Reference[] | undefined): Set<string> =>
      new Set(refs?.map((r) => r.reference).filter((r): r is string => !!r));
    const requested = toSet(extractAccountReferences(updated.meta));
    const stored = toSet(extractAccountReferences(result.meta));
    const serverAssigned = toSet([...(assigned ?? EMPTY), ...(extractAccountReferences(existing?.meta) ?? EMPTY)]);

    const meta = result.meta;
    const throttleKey = `${meta?.project}|${result.resourceType}|${meta?.onBehalfOf?.reference ?? meta?.author?.reference}`;
    const log = (message: string, details: Record<string, unknown>): void => {
      accountsChangeLogThrottle.maybeLog(`${message}|${throttleKey}`, (suppressed) =>
        getLogger().warn(message, {
          projectId: meta?.project,
          resourceType: result.resourceType,
          id: result.id,
          author: meta?.author?.reference,
          onBehalfOf: meta?.onBehalfOf?.reference,
          serverAssigned: [...serverAssigned],
          ...details,
          suppressed,
        })
      );
    };

    if (!existing && !isAdmin) {
      const rejected = [...requested].filter((r) => !serverAssigned.has(r));
      if (rejected.length) {
        log('Requested account would be rejected on create', {
          accounts: rejected,
          stored: rejected.filter((r) => stored.has(r)),
        });
      }
      return;
    }

    const ignored = [...stored].filter((r) => !serverAssigned.has(r));
    if (ignored.length) {
      log('Requested account would be ignored', { interaction: existing ? 'update' : 'create', accounts: ignored });
    }
    const retained = [...serverAssigned].filter((r) => !stored.has(r));
    if (retained.length) {
      log('Removed account would be retained on update', { accounts: retained });
    }
  }

  /**
   * Overwrites readonly fields from a resource as defined by the access policy.
   * If no original (i.e., this is the first version), then blank them out.
   * This should be called for any "write" operation.
   * @param input - The input resource.
   * @param original - The previous version, if it exists.
   * @returns The readonly and hidden fields whose values come from the original, for redaction of the write result.
   */
  private restoreReadonlyFields<T extends Resource>(input: T, original: T | undefined): readonly string[] {
    const policy = satisfiedAccessPolicy(
      original ?? input,
      original ? AccessPolicyInteraction.UPDATE : AccessPolicyInteraction.CREATE,
      this.context.accessPolicy
    );
    if (!policy?.readonlyFields && !policy?.hiddenFields) {
      return EMPTY;
    }
    const fieldsToRestore = [];
    if (policy.readonlyFields) {
      fieldsToRestore.push(...policy.readonlyFields);
    }
    if (policy.hiddenFields) {
      fieldsToRestore.push(...policy.hiddenFields);
    }
    for (const field of fieldsToRestore) {
      // only top-level fields can be restored
      if (original && !field.includes('.')) {
        // Access policy field names are not checked against the resource type
        copyElement(input, original, field as ElementName<T>);
      } else {
        removeField(input, field);
      }
    }
    return original ? fieldsToRestore : EMPTY;
  }

  /**
   * Removes fields from a write result that the caller may not see.
   * When the caller can read or search the result, it is redacted as that read or search would be. Otherwise the write
   * entry's hidden fields, the fields copied from the stored version and the internal meta fields are removed, even in
   * extended mode.
   * @param output - The write result, before its meta fields are removed. The caller must already have passed the
   * write's project checks.
   * @param interaction - The write interaction.
   * @param restoredFields - The fields `restoreReadonlyFields` copied from the stored version.
   * @returns The redacted write result.
   */
  private redactWriteResult<T extends Resource>(
    output: T,
    interaction: 'create' | 'update',
    restoredFields: readonly string[]
  ): T {
    const accessPolicy = this.context.accessPolicy;
    if (!accessPolicy) {
      // Without an access policy, the caller can read everything
      return this.removePolicyHiddenFields(output, EMPTY, this.context.extendedMode);
    }
    const [readPolicy, searchPolicy, writePolicy] = satisfiedAccessPolicies(
      output,
      writeResultInteractions[interaction],
      accessPolicy
    );
    // The write passed the project checks, so only the access policy decides whether the caller can see the result.
    // canPerformInteraction would also reject results without meta.project, which repositories with no project write.
    const visiblePolicy = readPolicy ?? searchPolicy;
    if (visiblePolicy) {
      return this.removePolicyHiddenFields(output, [visiblePolicy], this.context.extendedMode);
    }
    for (const field of restoredFields) {
      removeField(output, field);
    }
    // meta.compartment derives from restored fields, meta.account(s) from the stored version,
    // and an unchanged write returns the previous meta.author
    return this.removePolicyHiddenFields(output, [writePolicy], false);
  }

  isSuperAdmin(): this is SuperAdminRepository {
    return !!this.context.superAdmin;
  }

  isProjectAdmin(): boolean {
    return !!this.context.projectAdmin;
  }

  private recordInteractionDuration(
    subtype: AuditEventSubtype,
    resourceType: string | undefined,
    durationMs: number
  ): void {
    recordHistogramValue('medplum.fhir.interaction.' + subtype.code, durationMs / 1000, {
      attributes: {
        system: this.context.author.reference === 'system',
        resourceType,
      },
    });
  }

  /**
   * Logs an AuditEvent for a restful operation.
   * @param subtype - The AuditEvent subtype.
   * @param outcome - The AuditEvent outcome.
   * @param description - The description.  Can be a string, object, or Error.  Will be normalized to a string.
   * @param options -
   * @param options.resources - Optional resource(s) to associate with the AuditEvent.
   * @param options.searchRequest - Optional search parameters to associate with the AuditEvent.
   * @param options.entityDetail - Optional tagged value pairs to record as detail on the AuditEvent's entity.
   * @param options.durationMs - Duration of the operation, used for generating metrics.
   * @param options.skipDurationMetric - Set when the caller records the duration histogram itself.
   */
  private logEvent(
    subtype: AuditEventSubtype,
    outcome: AuditEventOutcome,
    description?: unknown,
    options?: {
      resources?: readonly (Resource | Reference)[];
      searchRequest?: SearchRequest;
      entityDetail?: AuditEventEntityDetail[];
      durationMs?: number;
      skipDurationMetric?: boolean;
    }
  ): void {
    const resources = options?.resources;
    const isSystem = this.context.author.reference === 'system';
    const resourceTypeCounts = new Map<string | undefined, number>();
    for (const r of resources ?? EMPTY) {
      const type = isResource(r) ? r.resourceType : undefined;
      resourceTypeCounts.set(type, (resourceTypeCounts.get(type) ?? 0) + 1);
    }
    if (resourceTypeCounts.size === 0) {
      resourceTypeCounts.set(undefined, 1);
    }
    const resourceType = resourceTypeCounts.size === 1 ? resourceTypeCounts.keys().next().value : undefined;

    if (options?.durationMs !== undefined && outcome === AuditEventOutcome.Success && !options.skipDurationMetric) {
      this.recordInteractionDuration(subtype, resourceType, options.durationMs);
    }
    for (const [type, count] of resourceTypeCounts) {
      incrementCounter(
        `medplum.fhir.interaction.${subtype.code}.count`,
        {
          attributes: {
            system: isSystem,
            resourceType: type,
            result: outcome === AuditEventOutcome.Success ? 'success' : 'failure',
          },
        },
        count
      );
    }

    if (isSystem && (isReadOnlyAction(subtype) || resourceType === 'AuditEvent')) {
      // Don't log system read or audit events
      return;
    }
    let outcomeDesc: string | undefined = undefined;
    if (description) {
      outcomeDesc = normalizeErrorString(description);
    }
    let query: string | undefined = undefined;
    if (options?.searchRequest) {
      query = options.searchRequest.resourceType + formatSearchQuery(options.searchRequest);
    }

    const auditEvent = createAuditEvent(
      RestfulOperationType,
      subtype,
      this.context.projects?.[0],
      this.context.author,
      this.context.remoteAddress,
      outcome,
      {
        description: outcomeDesc,
        resources,
        searchQuery: query,
        entityDetail: options?.entityDetail,
        durationMs: options?.durationMs,
        client: this.context.client,
      }
    );
    logAuditEvent(auditEvent);

    if (getConfig().saveAuditEvents && resources?.some((r) => isResource(r) && r.resourceType !== 'AuditEvent')) {
      auditEvent.id = this.generateId('AuditEvent');
      const profile = this.currentProject()?.defaultProfile?.find((o) => o.resourceType === 'AuditEvent')?.profile;
      if (profile?.length) {
        auditEvent.meta = { ...auditEvent.meta, profile };
      }
      // Clone the repository to obtain a separate RepositoryConnection for two reasons:
      // 1. the un-awaited save must outlive the current repo's connection scope, which is marked 'ended'
      // and closed/unusable as soon as post-commit callbacks returns (before the un-awaited save completes).
      // 2. the un-awaited save begins a transaction (in handleStorage) which would clash with any subsequent
      // mainline transactions started on the current Repository and cause one of them to fail.
      // To reduce AuditEvent overhead, we could consider further decoupling AuditEvent saves from request processing
      // by pushing them onto an in-process queue (or BullMQ) and drain/write them to the DB on an interval.
      const accountsRepo = this.clone();
      const saveRepo = this.clone({ skipBackgroundJobs: true }).getSystemRepo();
      accountsRepo
        .getAccounts(undefined, auditEvent as WithId<AuditEvent>)
        .then((accounts) => {
          if (accounts) {
            auditEvent.meta = { ...auditEvent.meta, account: accounts[0], accounts };
          }
          return saveRepo.updateResourceImpl(auditEvent, true);
        })
        .catch((err) => getLogger().error('Failed to save AuditEvent', err))
        .finally(() => {
          accountsRepo[Symbol.dispose]();
          saveRepo[Symbol.dispose]();
        });
    }
  }

  /**
   * @deprecated Use {@link sqlRead}, {@link sqlWrite},
   * {@link executeSql}, etc. to facilitate resource-type routing.
   *
   * Returns a query-capable database client.
   * Use this method when you don't care if you're in a transaction or not.
   * For example, use this method for "read by ID".
   * At runtime, this can be backed by a pool client or a pool, but the public type
   * intentionally only exposes query operations.
   * @param options - SQL execution metadata.
   * @returns The database client.
   */
  getDatabaseClient(options: ExecuteSqlOptions): PgQueryable {
    this.assertUsable();
    const { entry, scope } = this.connectionFor(options);
    return entry.connection.getDatabaseClient(scope, options);
  }

  async withTransaction<TResult>(
    callback: (repo: this) => Promise<TResult>,
    options: TransactionSqlOptions
  ): Promise<TResult> {
    this.assertUsable();
    // Resolving up front is what binds the transaction to a shard: BEGIN must be sent to one
    // database, and connectionFor rejects any later statement that resolves elsewhere.
    // Concurrent calls targeting different shards are safe: each gets its own connection, and the
    // transaction-scoped repository each one hands to its callback is confined by its own shard/binding.
    const { entry, scope } = this.connectionFor(options);
    const shardId = entry.connection.shardId;
    return entry.connection.withTransaction(
      scope,
      async (txScope) => {
        // create transaction-scoped repository within RepositoryConnection.withTransaction callback
        // since the callback is only invoked after a sticky PoolClient is established to begin the
        // transaction.
        const txnScopedRepo = this.createTransactionScopedRepo(shardId, txScope);
        return callback(txnScopedRepo);
      },
      options
    );
  }

  async withStatementTimeout<TResult>(
    options: StatementTimeoutOptions,
    callback: () => Promise<TResult>
  ): Promise<TResult> {
    this.assertUsable();
    // The timeout is set on one physical connection, so it only covers work on that shard.
    const { entry } = this.connectionFor(options);
    return entry.connection.withStatementTimeout(options, callback);
  }

  /**
   * Registers work to run just before the current transaction commits, or immediately when there is
   * no transaction.
   *
   * Inside a transaction the callback runs before `COMMIT`, so it is still bound to that
   * transaction's shard: reaching another shard from it throws, and because the transaction is still
   * open, the failure rolls it back. Outside a transaction nothing is bound and the callback may
   * reach any shard.
   * @param fn - The work to run.
   * @returns A promise resolving once the callback is registered, or once it has run when there is
   * no transaction to defer until.
   */
  async preCommit(fn: () => void | Promise<void>): Promise<void> {
    this.assertUsable();
    const { entry, scope } = this.callbackTarget();
    return entry.connection.preCommit(scope, async () => fn());
  }

  /**
   * Registers work to run after the current transaction commits, or immediately when there is no
   * transaction.
   *
   * Either way the callback runs with no shard bound — `COMMIT` has already returned — so it may
   * reach any shard, including one the transaction could not have touched. This is the seam for work
   * that has to span shards: do it after the single-shard transaction commits rather than inside it.
   * Errors are swallowed and logged, so a callback that must not fail silently has to report its own
   * outcome.
   * @param fn - The work to run.
   * @returns A promise resolving once the callback is registered, or once it has run when there is
   * no transaction to defer until.
   */
  async postCommit(fn: () => void | Promise<void>): Promise<void> {
    this.assertUsable();
    const { entry, scope } = this.callbackTarget();
    return entry.connection.postCommit(scope, async () => fn());
  }

  /**
   * The connection that pre/post-commit callbacks are registered on: the one holding this
   * repository's active transaction or the default shard's when there is no txn; in which
   * case the connection invokes the callback immediately.
   *
   * Needs no reachability check: the target is by construction either the bound shard or, when
   * unbound, this repository's own, so {@link assertShardReachable} could never reject it.
   * @returns The connection entry and the scope to present to it.
   */
  private callbackTarget(): { entry: ConnectionEntry; scope: ConnectionScope } {
    const entry = this.connections.entryFor(this.transaction?.shardId ?? this.shardId);
    return { entry, scope: this.scopeFor(entry) };
  }

  /**
   * The connection queues the write until this repository's open transaction commits, or applies it immediately when there is none.
   * @param write - The cache write.
   */
  private async queueCacheWrite(write: ResourceCacheWrite): Promise<void> {
    this.assertUsable();
    const { entry, scope } = this.callbackTarget();
    await entry.connection.queueResourceCacheWrite(scope, write);
  }

  /**
   * Tries to read a cache entry from Redis by resource type and ID.
   * @param resourceType - The resource type.
   * @param id - The resource ID.
   * @returns The cache entry if found; otherwise, undefined.
   */
  private async getCacheEntry<T extends Resource>(
    resourceType: ResourceType,
    id: string
  ): Promise<CacheEntry<WithId<T>> | undefined> {
    // No cache access allowed mid-transaction
    if (this.inOwnTransaction()) {
      return undefined;
    }
    this.recordCacheRead(resourceType, 'repo.getCacheEntry');
    const entry = await getResourceCacheEntry<T>(resourceType, id);
    return this.cacheEntryOnShard(entry);
  }

  /**
   * Performs a bulk read of cache entries from Redis.
   * @param references - Array of FHIR references.
   * @returns Array of cache entries or undefined.
   */
  private async getCacheEntries(references: readonly Reference[]): Promise<(CacheEntry | undefined)[]> {
    // No cache access allowed mid-transaction
    if (this.inOwnTransaction()) {
      return new Array(references.length);
    }

    this.recordCacheRead(getResourceTypesFromReferences(references), 'repo.getCacheEntries');
    const entries = await getResourceCacheEntries(references);
    for (let i = 0; i < entries.length; i++) {
      entries[i] = this.cacheEntryOnShard(entries[i]);
    }
    return entries;
  }

  /**
   * An entry cached by a repository on another shard is a copy this repository's database may not hold,
   * so reads treat it as a miss.
   * @param entry - The cache entry.
   * @returns The entry if it was cached from the shard this repository reads its resource type from.
   */
  private cacheEntryOnShard<T extends Resource>(entry: CacheEntry<T> | undefined): CacheEntry<T> | undefined {
    if (entry) {
      return entry.shardId === getResourceTypeShardId(this.shardId, entry.resource.resourceType) ? entry : undefined;
    }
    return undefined;
  }

  /**
   * Writes a cache entry to Redis, after COMMIT when in a transaction.
   * @param resource - The resource to cache.
   * @param options - Optional write options.
   * @param options.force - Create the entry even if it does not already exist.
   * @param options.content - The resource already serialized with `stringify()`, to avoid serializing it again.
   */
  private async setCacheEntry(
    resource: WithId<Resource>,
    options?: { force?: boolean; content?: string }
  ): Promise<void> {
    await this.queueCacheWrite(
      buildResourceCacheSet(resource, getResourceTypeShardId(this.shardId, resource.resourceType), options)
    );
  }

  /**
   * Deletes cache entries from Redis, after COMMIT when in a transaction.
   * @param resourceType - The resource type.
   * @param ids - The resource IDs.
   */
  private async deleteCacheEntries(resourceType: ResourceType, ids: readonly string[]): Promise<void> {
    await this.queueCacheWrite(buildResourceCacheDelete(resourceType, ids));
  }

  /**
   * Records a resource cache read against the shard-boundary inventory. Cache writes are recorded by the
   * connection that applies them.
   *
   * Called after each cache read's transaction guard, so it reflects an actual Redis round trip.
   *
   * Recorded against this repository's own shard rather than routed by the types it touches. A cache
   * access that spans shards is exactly what this inventory exists to surface, so it has to be logged
   * rather than rejected — and `resolveShardId` would throw on it. Revisit once the cache is
   * partitioned alongside the databases and a cache access has a shard of its own to resolve to.
   * @param resourceTypes - The resource types the read touches.
   * @param source - Short label identifying the call site.
   */
  private recordCacheRead(resourceTypes: ResourceTypeInput, source: string): void {
    const types = normalizeResourceTypes(resourceTypes);
    if (types.size === 0) {
      return;
    }
    this.connections.entryFor(this.shardId).connection.recordResourceAccess('cache', 'read', types, source);
  }

  async ensureInTransaction<TResult>(
    callback: (repo: this) => Promise<TResult>,
    options: TransactionSqlOptions
  ): Promise<TResult> {
    this.assertUsable();
    const { entry } = this.connectionFor(options);
    if (entry.connection.isInTransaction()) {
      entry.connection.recordResourceAccess('sql', 'transaction', options.resourceTypes, options.source);
      return callback(this);
    }

    return this.withTransaction(callback, options);
  }

  getConfig(): Readonly<RepositoryContext> {
    return this.context;
  }

  [Symbol.dispose](removeConnection?: boolean): void {
    // idempotent
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.ownsConnections) {
      this.connections[Symbol.dispose](removeConnection);
    }
  }

  isClosed(): boolean {
    if (this.closed) {
      return true;
    }
    // Only a transaction scope can end. An unbound repository presents each connection's root scope,
    // which has no parent and never leaves 'active', so there is nothing else to check.
    const bound = this.boundEntry();
    return bound ? bound.connection.isScopeEnded(this.scopeFor(bound)) : false;
  }

  /**
   * Asserts this repository may currently use the connections it is allowed to reach.
   */
  private assertUsable(): void {
    if (this.isClosed()) {
      throw new Error('Already closed');
    }
    const bound = this.boundEntry();
    // While bound to a live transaction a repository is confined to that one shard, so only that
    // connection's scope governs its usability.
    if (bound) {
      bound.connection.assertScope(this.scopeFor(bound));
      return;
    }
    // An unbound repository may reach any shard, so every connection must be usable. This is what
    // locks out a parent repository for the duration of its own child transaction: it presents the
    // root scope, which is an ancestor of the transaction scope rather than the current one.
    for (const entry of this.connections.entries()) {
      entry.connection.assertScope(entry.rootScope);
    }
  }

  /**
   * The connection carrying this repository's transaction binding, live or not.
   *
   * Deliberately independent of whether that transaction is still open: a repository bound to an
   * ended scope must stay dead, which is what {@link isClosed} and {@link assertUsable} rely on.
   * For "is a transaction actually open right now", use {@link inOwnTransaction}.
   * @returns The bound entry, or undefined when this repository holds no binding.
   */
  private boundEntry(): ConnectionEntry | undefined {
    return this.transaction && this.connections.peek(this.transaction.shardId);
  }

  /**
   * @returns True if this repository is inside its own open transaction.
   */
  private inOwnTransaction(): boolean {
    return this.boundEntry()?.connection.isInTransaction() ?? false;
  }
}

declare const superAdminRepository: unique symbol;
export type SuperAdminRepository = Repository & {
  readonly [superAdminRepository]: true;
};

declare const systemRepository: unique symbol;
export type SystemRepository = SuperAdminRepository & {
  readonly [systemRepository]: true;
};

type SystemRepositoryContextDefaults = Pick<RepositoryContext, 'skipBackgroundJobs' | 'strictMode'>;

/**
 * Creates a SystemRepository for the specified shard.
 * @param routing - Shard routing information.
 * @param connections - Optional connection set to share, for transaction support.
 * @param transaction - Optional transaction binding to inherit from the sharing repository.
 * @param contextDefaults - Optional context defaults to apply before the fixed SystemRepository context. Strict mode
 *   defaults to on.
 * @returns A SystemRepository instance.
 */
function createSystemRepository(
  routing: ShardRouting,
  connections?: RepositoryConnections,
  transaction?: TransactionBinding,
  contextDefaults?: SystemRepositoryContextDefaults
): SystemRepository {
  const repo = new Repository(
    {
      ...contextDefaults,
      routing,
      superAdmin: true,
      strictMode: contextDefaults?.strictMode ?? true,
      extendedMode: true,
      accessPolicy: undefined,
      author: {
        reference: 'system',
      },
      // System repo does not have an associated Project; it can write to any
    },
    connections,
    transaction
  );

  return asSystemRepository(repo);
}

function asSystemRepository(repo: Repository): SystemRepository {
  if (!repo.isSuperAdmin()) {
    throw new Error('System repository is not a super admin');
  }
  const context = repo.getConfig();
  if (context.author.reference !== 'system') {
    throw new Error('Repository author is not the system');
  }
  if (context.accessPolicy) {
    throw new Error('System repository cannot have access policy');
  }
  if (context.projects) {
    throw new Error('System repository cannot have projects');
  }

  return repo as SystemRepository;
}

/*
SystemRepository getters in order of preference:

1. repo.getSystemRepo() - If a non-system repo is already available, elevate it to a SystemRepository
2. AuthenticatedRequestContext.systemRepo() - If in an authenticated request handler, a shortcut for ctx.repo.getSystemRepo()
3. getProjectSystemRepo(projectOrIdOrReference) - If a project, project ID, or Project reference is available. This should
    typically be used in pre-authed code before an AuthenticatedRequestContext has been established.
4. getGlobalSystemRepo() - If none of the above are applicable, the global system last resort. There should
    be a very good reason for using it; often also in pre-auth code. Supply a comment explaining why its being used.

You'll also notice getShardSystemRepo(), but there's very little reason this one should be needed right now. It's
mostly intended for system-level, super-admin triggered operations against a particular DB.

A system repository has no project filter, so it reports a deleted row of any Project as gone. Never read a
caller-supplied id or reference with it until the caller's access is established. Read through the caller's
repository with `readCompleteResource()` first, or with `readResourceInProjects()` when only the authorizing
Project is known.
*/

/**
 * Returns a SystemRepository for the global shard.
 *
 * Use this for operations that don't have project context:
 * - Authentication (before project is known)
 * - Looking up Users, Logins, ClientApplications
 * - Cross-project operations by super admins
 *
 * @returns A SystemRepository for the global shard.
 */
export function getGlobalSystemRepo(): SystemRepository {
  return createSystemRepository({ kind: 'global-only' });
}

/**
 * This is a sharding future-proofing function that returns a SystemRepository for the specified shard.
 * Prefer using `Repository.getSystemRepo` or `getProjectSystemRepo` if working in the context of a project
 * or `getGlobalSystemRepo` if intentionally working in the global shard.
 * @param shardId - The shard ID.
 * @param connection - Optional caller-owned repository connection to use in the new Repository.
 * The repository is then limited to that connection's shard; see `RepositoryConnections`.
 * @param contextDefaults - Optional context defaults to apply before the fixed SystemRepository context. Strict mode
 *   defaults to on.
 * @returns A SystemRepository for the specified shard.
 */
export function getShardSystemRepo(
  shardId: string,
  connection?: RepositoryConnection,
  contextDefaults?: SystemRepositoryContextDefaults
): SystemRepository {
  return createSystemRepository(
    { kind: 'project-shard', shardId },
    connection && new RepositoryConnections(connection),
    undefined,
    contextDefaults
  );
}

/**
 * Returns a SystemRepository for the specified project's shard.
 *
 * Note: resolves to getShardSystemRepo(TODO_SHARD_ID) until realproject-shard
 * routing is implemented.
 *
 * @param _projectId - The project's ID, reference, or resource.
 * @returns A SystemRepository for the project's shard.
 */
export async function getProjectSystemRepo(
  _projectId: string | Reference<Project> | WithId<Project>
): Promise<SystemRepository> {
  // Eventually, this will resolve the project's shard and return
  // a SystemRepository for that shard.
  // But for now, all projects are on the global shard.
  return getShardSystemRepo(TODO_SHARD_ID);
}

const patchOperationDefinition: OperationDefinition = {
  resourceType: 'OperationDefinition',
  name: 'FHIRPatch',
  code: 'UNUSED',
  kind: 'operation',
  status: 'unknown',
  system: false,
  type: false,
  instance: false,
  parameter: [
    makeOperationDefinitionParameter('in', 'operation', undefined, 1, '*', [
      makeOperationDefinitionParameter('in', 'type', 'code', 1, '1'),
      makeOperationDefinitionParameter('in', 'path', 'string', 1, '1'),
      makeOperationDefinitionParameter('in', 'name', 'string', 0, '1'),
      makeOperationDefinitionParameter('in', 'value', 'Any', 0, '1'),
      makeOperationDefinitionParameter('in', 'index', 'integer', 0, '1'),
      makeOperationDefinitionParameter('in', 'source', 'integer', 0, '1'),
      makeOperationDefinitionParameter('in', 'destination', 'integer', 0, '1'),
    ]),
  ],
};

const SuperAdminProjectIdEditableResourceTypes = ['User', 'Subscription'];

/**
 * Returns true if an archived version belongs to the project being restored.
 * Besides meta.project, checks the fields that login and access control use to resolve a project,
 * so a crafted archive cannot grant itself access to another project.
 * @param resource - The archived version.
 * @param projectId - The project being restored.
 * @returns True if the version belongs to the project.
 */
function isRestorableToProject(resource: Resource, projectId: string): boolean {
  if (resource.meta?.deleted) {
    // Older tombstones have no meta.project; the conflict check still protects other projects
    return (resource.meta.project ?? projectId) === projectId;
  }
  if (resource.meta?.project !== projectId) {
    return false;
  }
  switch (resource.resourceType) {
    case 'Project':
      return resource.id === projectId;
    case 'ProjectMembership':
    case 'User':
      return resolveId(resource.project) === projectId;
    default:
      return true;
  }
}

const superAdminProjectFields = [
  'active',
  'superAdmin',
  'features',
  'link',
  'systemSetting',
  'systemSecret',
  'strictMode',
] as const;

/**
 * Replaces the Project fields that only super admins can set with the target's current values.
 * @param project - The archived Project version.
 * @param existing - The target's current Project, if any.
 * @returns The Project with the target's super admin fields.
 */
function replaceSuperAdminProjectFields(project: Project, existing: Project | undefined): Project {
  const result = { ...project };
  for (const field of superAdminProjectFields) {
    copyElement(result, existing, field);
  }
  return result;
}

const RESEND_HISTORY_PAGE_SIZE = 100;

/**
 * Returns the version ID immediately before the specified version in the resource history.
 * Returns undefined if the version is the first version, or if the previous history entry is a delete.
 * The caller is responsible for authorizing access to the resource.
 * @param repo - The repository used to read history.
 * @param resourceType - The resource type.
 * @param id - The resource ID.
 * @param versionId - The version ID.
 * @returns The previous version ID, if available.
 */
async function findPreviousVersionId(
  repo: Repository,
  resourceType: ResourceType,
  id: string,
  versionId: string
): Promise<string | undefined> {
  // History is sorted newest first, so the previous version is the entry after the target version.
  let found = false;
  for (let offset = 0; ; offset += RESEND_HISTORY_PAGE_SIZE) {
    const history = await repo.readHistory(resourceType, id, { limit: RESEND_HISTORY_PAGE_SIZE, offset });
    const entries = history.entry ?? [];
    for (const entry of entries) {
      if (found) {
        return entry.resource?.meta?.versionId;
      }
      found = entry.resource?.meta?.versionId === versionId;
    }
    if (entries.length < RESEND_HISTORY_PAGE_SIZE) {
      return undefined;
    }
  }
}
