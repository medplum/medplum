// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { MedplumClient } from '@medplum/core';
import type { ClientApplication } from '@medplum/fhirtypes';
import { randomUUID } from 'node:crypto';

const medplum = new MedplumClient();

const clientApplication: ClientApplication & { id: string } = {
  resourceType: 'ClientApplication',
  id: randomUUID(),
  secret: randomUUID(),
};

// start-block rotate
// First, rotate the current secret
const rotatedClient: ClientApplication = await medplum.post(
  medplum.fhirUrl('ClientApplication', clientApplication.id, '$rotate-secret'),
  { resourceType: 'Parameters', parameter: [] }
);
// The new secret is only returned here, so store it now
console.log('Client secret rotated; new secret is:', rotatedClient.secret);
console.log('Previous secret works until:', rotatedClient.retiringSecretExpires);
// At this point, existing application instances should be updated to use the new secret

// Once all use of the old (retiring) secret is resolved, remove it before it expires
await medplum.post(medplum.fhirUrl('ClientApplication', clientApplication.id, '$rotate-secret'), {
  resourceType: 'Parameters',
  parameter: [{ name: 'retiringSecret', valueString: clientApplication.secret }],
});
// Now only the newly generated secret value will be valid
// end-block rotate
