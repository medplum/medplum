// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Alert, Button, Group, Modal, Stack, Text, Title } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { showNotification } from '@mantine/notifications';
import { formatDateTime, normalizeErrorString } from '@medplum/core';
import type { ClientApplication } from '@medplum/fhirtypes';
import { Document, Loading, useMedplum, useResource } from '@medplum/react';
import type { JSX } from 'react';
import { useState } from 'react';
import { useParams } from 'react-router';
import { CopyableValue } from '../components/CopyableValue';

export function ClientSecretPage(): JSX.Element {
  const medplum = useMedplum();
  const { id } = useParams() as { id: string };
  const client = useResource<ClientApplication>({ reference: 'ClientApplication/' + id });
  const [rotated, setRotated] = useState<ClientApplication>();
  const [opened, { open, close }] = useDisclosure(false);
  const [loading, setLoading] = useState(false);

  if (!client) {
    return <Loading />;
  }

  const current = rotated ?? client;
  const retiringExpires = current.retiringSecretExpires;
  const hasRetiringSecret = !!(current.retiringSecretHash || current.retiringSecret);

  function rotate(): void {
    setLoading(true);
    medplum
      .post<ClientApplication>(medplum.fhirUrl('ClientApplication', id, '$rotate-secret'), {
        resourceType: 'Parameters',
        parameter: [],
      })
      .then((result) => {
        medplum.invalidateSearches('ClientApplication');
        setRotated(result);
        close();
      })
      .catch((err) => showNotification({ color: 'red', message: normalizeErrorString(err), autoClose: false }))
      .finally(() => setLoading(false));
  }

  return (
    <Document>
      <Stack>
        <Title>Client secret</Title>
        <Text>
          Medplum stores only a hash of the client secret, so it cannot be shown again. If the secret is lost, rotate it
          to get a new one.
        </Text>
        {hasRetiringSecret && retiringExpires && (
          <Text>The previous secret keeps working until {formatDateTime(retiringExpires)}.</Text>
        )}
        {rotated?.secret ? (
          <>
            <Alert color="yellow" title="Copy the new secret now">
              The new secret is shown only once. Update your applications to use it.
            </Alert>
            <CopyableValue label="Client ID" value={id} />
            <CopyableValue label="New client secret" value={rotated.secret} />
          </>
        ) : (
          <Group>
            <Button onClick={open}>Rotate secret</Button>
          </Group>
        )}
      </Stack>
      <Modal opened={opened} onClose={close} title="Rotate client secret?">
        <Stack>
          <Text>
            A new secret is generated and shown once. The current secret keeps working for 7 days, so that your
            applications can be updated.
          </Text>
          {hasRetiringSecret && (
            <Text fw={500}>The previous secret, which still works today, stops working immediately.</Text>
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={close}>
              Cancel
            </Button>
            <Button loading={loading} onClick={rotate}>
              Rotate secret
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Document>
  );
}
