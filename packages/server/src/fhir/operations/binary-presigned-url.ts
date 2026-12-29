// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { allOk } from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type { Binary } from '@medplum/fhirtypes';
import { getAuthenticatedContext } from '../../context';
import { getPresignedUrl } from '../../storage/loader';
import { makeOperationDefinition } from './definitions';
import { buildOutputParameters, parseInputParameters } from './utils/parameters';

const operation = makeOperationDefinition(
  { scope: 'instance', resource: 'Binary' },
  {
    name: 'BinaryPresignedURL',
    code: 'presigned-url',
    parameter: [
      { use: 'in', name: 'upload', type: 'boolean', min: 0, max: '1' },
      { use: 'out', name: 'url', type: 'uri', min: 1, max: '1' },
    ],
  }
);

type PresignedUrlParams = {
  upload?: boolean;
};

export async function binaryPresignedUrlHandler(req: FhirRequest): Promise<FhirResponse> {
  const { repo } = getAuthenticatedContext();
  const id = req.params.id;
  const params = parseInputParameters<PresignedUrlParams>(operation, req);

  // Extended mode returns meta.project, so presigning does not read the Binary again
  const extendedRepo = repo.withOverrideConfig({ extendedMode: true });
  let resource = await extendedRepo.readResource<Binary>('Binary', id);
  if (params.upload) {
    // Like a raw PUT, an upload writes a new version, so the full write checks run and earlier content is kept.
    // The previous content is copied forward so the new version stays readable until the upload replaces it.
    // ifMatch keeps this write-back of the read copy from reverting a concurrent update.
    resource = await extendedRepo.updateResource(resource, {
      ifMatch: resource.meta?.versionId,
      forceNewVersion: true,
    });
  }

  const url = await getPresignedUrl(repo, resource, params);
  return [allOk, buildOutputParameters(operation, { url })];
}
