// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Alert, Button, Group, Modal, Stack, Text, Title } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { showNotification } from '@mantine/notifications';
import { normalizeErrorString } from '@medplum/core';
import type { ClientApplication } from '@medplum/fhirtypes';
import { Document, Loading, useMedplum, useResource } from '@medplum/react';
import type { JSX } from 'react';
import { useState } from 'react';
import { useParams } from 'react-router';
import { CopyableValue } from '../components/CopyableValue';

export function ClientSecretPage(): JSX.Element {
  const medplum = useMedplum();
  const { id } = useParams() as { id: string };
  const [client] = useResource<ClientApplication>({ reference: 'ClientApplication/' + id });
  const [newSecret, setNewSecret] = useState<string>();
  const [opened, { open, close }] = useDisclosure(false);
  const [loading, setLoading] = useState(false);

  if (!client) {
    return <Loading />;
  }

  const hasSecret = !!(client.secretHash || client.secret);
  const action = hasSecret ? 'Reset secret' : 'Generate secret';

  function reset(): void {
    setLoading(true);
    medplum
      .post<ClientApplication>(medplum.fhirUrl('ClientApplication', id, '$rotate-secret'), {
        resourceType: 'Parameters',
        parameter: [{ name: 'reset', valueBoolean: true }],
      })
      .then(async (result) => {
        setNewSecret(result.secret);
        close();
        // Refresh the cached client and its history for the other tabs. The re-read carries no plaintext secret.
        medplum.invalidateSearches('ClientApplication');
        medplum.invalidateUrl(medplum.fhirUrl('ClientApplication', id, '_history'));
        await medplum.readResource('ClientApplication', id, { cache: 'reload' });
      })
      .catch((err) => showNotification({ color: 'red', message: normalizeErrorString(err), autoClose: false }))
      .finally(() => setLoading(false));
  }

  return (
    <Document>
      <Stack>
        <Title>Client secret</Title>
        {hasSecret ? (
          <Text>
            Medplum stores only a hash of the client secret, so it cannot be shown again. If the secret is lost, reset
            it to get a new one.
          </Text>
        ) : (
          <Text>
            This client has no secret. Clients that authenticate only with a signed JWT or mTLS, or that are used only
            by Bots, do not need one.
          </Text>
        )}
        {newSecret ? (
          <>
            <Alert color="yellow" title="Copy the new secret now">
              The new secret is shown only once. Update your applications to use it.
            </Alert>
            <CopyableValue label="Client ID" value={id} />
            <CopyableValue label="New client secret" value={newSecret} />
          </>
        ) : (
          <Group>
            <Button color={hasSecret ? 'red' : undefined} onClick={open}>
              {action}
            </Button>
          </Group>
        )}
      </Stack>
      <Modal opened={opened} onClose={close} title={`${action}?`}>
        <Stack>
          <Text>
            A new secret is generated and shown once.
            {hasSecret &&
              ' The current secret stops working immediately, so any application still using it fails to authenticate.'}
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={close}>
              Cancel
            </Button>
            <Button color={hasSecret ? 'red' : undefined} loading={loading} onClick={reset}>
              {action}
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Document>
  );
}
