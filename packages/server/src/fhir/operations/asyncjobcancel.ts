// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { AccessPolicyInteraction, allOk, assert, badRequest, forbidden } from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import { MICROVM_ASYNC_JOB_TYPE, terminateMicrovm } from '../../cloud/aws/microvm';
import { getAuthenticatedContext } from '../../context';
import { getLogger } from '../../logger';
import { makeOperationDefinition } from './definitions';
import { readAsyncJob } from './utils/asyncjobexecutor';

export const operation = makeOperationDefinition(
  { scope: 'instance', resource: 'AsyncJob' },
  {
    id: 'AsyncJob-cancel',
    name: 'asyncjob-cancel',
    code: 'cancel',
    parameter: [{ use: 'out', name: 'return', type: 'OperationOutcome', min: 1, max: '1' }],
  }
);

/**
 * Handles HTTP requests for the AsyncJob $cancel operation.
 * Sets the status of the `AsyncJob` to `cancelled`.
 *
 * @param req - A request to cancel a particular async job.
 * @returns A FhirResponse.
 */
export async function asyncJobCancelHandler(req: FhirRequest): Promise<FhirResponse> {
  assert(req.params.id, 'This operation can only be executed on an instance');
  // Update status of async job
  const ctx = getAuthenticatedContext();
  const job = await readAsyncJob(req.params.id);
  // The system repo patch below checks nothing, so authorize with the caller's repo
  if (!(await ctx.repo.canPerformInteractionById(AccessPolicyInteraction.UPDATE, 'AsyncJob', job.id))) {
    return [forbidden];
  }
  switch (job.status) {
    case 'accepted':
    case 'active':
      if (job.type === MICROVM_ASYNC_JOB_TYPE) {
        // Cancelling a MicroVM job has to actually stop the MicroVM; nothing else will
        await terminateMicrovm(job);
      }
      // We patch with system repo so that AsyncJob is not added to a project
      // This occurs because the behavior when a super admin updates a resource is different depending on whether
      // The `X-Medplum` header is set or not
      // With the header set (ie. `X-Medplum: extended`), the resource will be added to the Super Admin project
      // With the header NOT set, the resource will not be added to any project and remain without a project
      // Using system repo always maintains that the resource is not added to a project
      // Due to it lacking any projects listed in `context.projects`
      await ctx.systemRepo.patchResource('AsyncJob', req.params.id, [
        { op: 'test', path: '/status', value: job.status },
        { op: 'add', path: '/status', value: 'cancelled' },
      ]);
      getLogger().info('AsyncJob cancelled', {
        asyncJobId: job.id,
        requester: job.requester?.reference,
        canceller: ctx.profile.reference,
      });
      break;
    case 'cancelled':
      break;
    default:
      return [
        badRequest(
          `AsyncJob cannot be cancelled if status is not 'accepted' or 'active', job had status '${job.status}'`
        ),
      ];
  }
  return [allOk];
}
