// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { getReferenceString } from '@medplum/core';
import type { AsyncJob, Binary, Bundle, Parameters, ParametersParameter, Project, Resource } from '@medplum/fhirtypes';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { getConfig } from '../../../config/loader';
import { getBinaryStorage } from '../../../storage/loader';
import type { Repository } from '../../repo';
import { getAsyncJobRequester } from './asyncjobexecutor';

const NDJSON_CONTENT_TYPE = 'application/fhir+ndjson';

class BulkFileWriter {
  readonly binary: WithId<Binary>;
  private readonly stream: PassThrough;
  private readonly writerPromise: Promise<void>;

  constructor(binary: WithId<Binary>) {
    this.binary = binary;

    const filename = `export.ndjson`;
    this.stream = new PassThrough();
    this.writerPromise = getBinaryStorage().writeBinary(binary, filename, NDJSON_CONTENT_TYPE, this.stream);
  }

  async write(resource: Resource): Promise<void> {
    const data = JSON.stringify(resource) + '\n';
    // Handle backpressure - if write buffer is full, wait for drain
    if (!this.stream.write(data)) {
      await once(this.stream, 'drain');
    }
  }

  close(): Promise<void> {
    this.stream.end();
    return this.writerPromise;
  }
}

export class BulkExporter {
  readonly repo: Repository;
  private resource: WithId<AsyncJob> | undefined;
  readonly writers: Record<string, BulkFileWriter> = {};
  readonly resourceSets = new Map<string, Set<string>>();
  /** One `deleted` file spans all resource types, so it stays open until close(). */
  private deletedWriter: BulkFileWriter | undefined;

  /**
   * Export searches return only resources with `lastUpdated <= transactionTime`, so a follow-up
   * `_since=transactionTime` export picks up everything after it. Construct the exporter immediately before the first read.
   */
  readonly transactionTime: string;

  constructor(repo: Repository, resource?: WithId<AsyncJob>) {
    this.repo = repo;
    this.resource = resource;
    this.transactionTime = new Date(Date.now() - getConfig().bulkExportTransactionTimeMarginMs).toISOString();
  }

  async start(url: string): Promise<WithId<AsyncJob>> {
    // $export is a read operation, but it creates an AsyncJob to track itself. That write must
    // not require the caller to have write access -- a read-only scope (e.g. system/*.read) is
    // sufficient -- so create it with the system repo. Replicate the scoping the caller's own
    // repo would have applied: their project (so they can read it back), their access-policy
    // compartment as the account (so a policy that filters AsyncJob by _compartment still
    // matches it -- the poll in job.ts / bulkdata.ts reads through the caller's repo), and
    // themselves as the requester.
    const accountCompartment = this.repo.effectiveAccessPolicy()?.compartment;
    this.resource = await this.repo.getSystemRepo().createResource<AsyncJob>({
      resourceType: 'AsyncJob',
      status: 'active',
      request: url,
      requester: getAsyncJobRequester(),
      requestTime: new Date().toISOString(),
      meta: {
        project: this.repo.currentProject()?.id,
        accounts: accountCompartment ? [accountCompartment] : undefined,
      },
    });
    return this.resource;
  }

  async getWriter(resourceType: string): Promise<BulkFileWriter> {
    let writer = this.writers[resourceType];
    if (!writer) {
      writer = await this.createWriter();
      this.writers[resourceType] = writer;
    }
    return writer;
  }

  /**
   * Writes one line of the `deleted` output: a transaction Bundle of DELETE entries.
   * @param bundle - The transaction Bundle.
   */
  async writeDeletedBundle(bundle: Bundle): Promise<void> {
    this.deletedWriter ??= await this.createWriter();
    await this.deletedWriter.write(bundle);
  }

  private async createWriter(): Promise<BulkFileWriter> {
    if (!this.resource) {
      throw new Error('Export must be started before writing output');
    }
    // Like the AsyncJob, the output Binary is bookkeeping for a read operation, so create it
    // with the system repo (scoped to the caller's project + account compartment so they can
    // presign/download it). The exported data was already access-checked when read.
    const accountCompartment = this.repo.effectiveAccessPolicy()?.compartment;
    const binary = await this.repo.getSystemRepo().createResource<Binary>({
      resourceType: 'Binary',
      contentType: NDJSON_CONTENT_TYPE,
      // Bind export output Binary authorization to the export job context.
      // Binary read/presign paths must be able to read this reference.
      securityContext: {
        reference: getReferenceString(this.resource),
      },
      meta: {
        project: this.repo.currentProject()?.id,
        accounts: accountCompartment ? [accountCompartment] : undefined,
      },
    });
    return new BulkFileWriter(binary);
  }

  async closeWriter(resourceType: string): Promise<void> {
    const writer = this.writers[resourceType];
    if (writer) {
      await writer.close();
      // Keep reference for formatOutput(), but free the stream resources
    }

    // Clear tracking for this resource type to free memory
    this.resourceSets.delete(resourceType);
  }

  async writeResource(resource: WithId<Resource>, options?: { skipDedupe?: boolean }): Promise<void> {
    const resourceType = resource.resourceType;
    if (options?.skipDedupe) {
      const writer = await this.getWriter(resourceType);
      await writer.write(resource);
      return;
    }

    let exportedIds = this.resourceSets.get(resourceType);
    if (!exportedIds) {
      exportedIds = new Set<string>();
      this.resourceSets.set(resourceType, exportedIds);
    }

    if (!exportedIds.has(resource.id)) {
      const writer = await this.getWriter(resourceType);
      await writer.write(resource);
      exportedIds.add(resource.id);
    }
  }

  async close(project: Project, parameters: ParametersParameter[] = []): Promise<AsyncJob> {
    if (!this.resource) {
      throw new Error('Export must be started before calling close()');
    }

    for (const writer of Object.values(this.writers)) {
      await writer.close();
    }
    await this.deletedWriter?.close();

    // Clear remaining tracked resources to free memory immediately
    this.resourceSets.clear();

    // Update the AsyncJob
    const systemRepo = this.repo.getSystemRepo();
    const asyncJob = await systemRepo.readResource<AsyncJob>('AsyncJob', this.resource.id);
    if (asyncJob.status !== 'cancelled') {
      return systemRepo.updateResource<AsyncJob>({
        ...this.resource,
        meta: {
          project: project.id,
          // Preserve the account compartment assigned at start() so a caller whose access
          // policy filters AsyncJob by _compartment can still read the completed job.
          accounts: this.resource.meta?.accounts,
        },
        status: 'completed',
        transactionTime: this.transactionTime,
        output: this.formatOutput(parameters),
      });
    }

    // Deleted while running: the files will never be listed in a manifest
    const ids: string[] = [];
    for (const writer of Object.values(this.writers)) {
      ids.push(writer.binary.id);
    }
    if (this.deletedWriter) {
      ids.push(this.deletedWriter.binary.id);
    }
    await systemRepo.expungeResources('Binary', ids);
    return this.resource;
  }

  formatOutput(parameters: ParametersParameter[]): Parameters {
    const parameter: ParametersParameter[] = [
      ...parameters,
      ...Object.entries(this.writers).map(([resourceType, writer]) => ({
        name: 'output',
        part: [
          { name: 'type', valueCode: resourceType },
          { name: 'url', valueUri: getReferenceString(writer.binary) },
        ],
      })),
    ];
    if (this.deletedWriter) {
      parameter.push({
        name: 'deleted',
        part: [
          { name: 'type', valueCode: 'Bundle' },
          { name: 'url', valueUri: getReferenceString(this.deletedWriter.binary) },
        ],
      });
    }
    return { resourceType: 'Parameters', parameter };
  }
}
