// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Alert, Button, Group, Modal, Stack, Text, Title } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { showNotification } from '@mantine/notifications';
import { formatDateTime, normalizeErrorString } from '@medplum/core';
import type { ClientApplication, ParametersParameter } from '@medplum/fhirtypes';
import { Document, Loading, useMedplum, useResource } from '@medplum/react';
import { IconAlertTriangle } from '@tabler/icons-react';
import type { JSX } from 'react';
import { useState } from 'react';
import { useParams } from 'react-router';
import { CopyableValue } from '../components/CopyableValue';

export function ClientSecretPage(): JSX.Element {
  const medplum = useMedplum();
  const { id } = useParams() as { id: string };
  const [client] = useResource<ClientApplication>({ reference: 'ClientApplication/' + id });
  const [rotated, setRotated] = useState<ClientApplication>();
  const [opened, { open, close }] = useDisclosure(false);
  const [revokeOpened, { open: openRevoke, close: closeRevoke }] = useDisclosure(false);
  const [loading, setLoading] = useState(false);
  const [now] = useState(() => Date.now());

  if (!client) {
    return <Loading />;
  }

  const current = rotated ?? client;
  const hasSecret = !!(current.secretHash || current.secret);
  const retiringExpires = current.retiringSecretExpires;
  const retiringActive =
    !!(current.retiringSecretHash || current.retiringSecret) &&
    (!retiringExpires || new Date(retiringExpires).getTime() > now);
  const action = hasSecret ? 'Rotate secret' : 'Generate secret';

  function rotate(): void {
    callRotate(retiringActive ? [{ name: 'force', valueBoolean: true }] : [], close);
  }

  function revoke(): void {
    callRotate([{ name: 'revokeRetiring', valueBoolean: true }], closeRevoke);
  }

  function callRotate(parameter: ParametersParameter[], onDone: () => void): void {
    setLoading(true);
    medplum
      .post<ClientApplication>(medplum.fhirUrl('ClientApplication', id, '$rotate-secret'), {
        resourceType: 'Parameters',
        parameter,
      })
      .then(async (result) => {
        // Revoking returns no secret, so keep showing a secret that was just rotated
        setRotated({ ...result, secret: result.secret ?? rotated?.secret });
        onDone();
        // Refresh the cached client and its history for the other tabs. The re-read carries no plaintext secret.
        medplum.invalidateSearches('ClientApplication');
        medplum.invalidateUrl(medplum.fhirUrl('ClientApplication', id, '_history'));
        await medplum.readResource('ClientApplication', id, { cache: 'reload' });
      })
      .catch((err) => showNotification({ color: 'red', message: normalizeErrorString(err), autoClose: false }))
      .finally(() => setLoading(false));
  }

  const retiringWarning = (
    <Alert color="red" icon={<IconAlertTriangle />} title="Rotating again revokes the previous secret">
      The previous secret still works
      {retiringExpires ? ` until ${formatDateTime(retiringExpires)}` : ' until it is removed'}. Rotating again revokes
      it immediately, so any application still using it fails to authenticate.
    </Alert>
  );

  const revokeButton = (
    <Button color="red" variant="outline" onClick={openRevoke}>
      Revoke previous secret
    </Button>
  );

  return (
    <Document>
      <Stack>
        <Title>Client secret</Title>
        {hasSecret ? (
          <Text>
            Medplum stores only a hash of the client secret, so it cannot be shown again. If the secret is lost, rotate
            it to get a new one.
          </Text>
        ) : (
          <Text>
            This client has no secret. Clients that authenticate only with a signed JWT or mTLS, or that are used only
            by Bots, do not need one.
          </Text>
        )}
        {rotated?.secret ? (
          <>
            <Alert color="yellow" title="Copy the new secret now">
              The new secret is shown only once. Update your applications to use it.
            </Alert>
            <CopyableValue label="Client ID" value={id} />
            <CopyableValue label="New client secret" value={rotated.secret} />
            {retiringActive && retiringExpires && (
              <Text>The previous secret keeps working until {formatDateTime(retiringExpires)}.</Text>
            )}
            {retiringActive && <Group>{revokeButton}</Group>}
          </>
        ) : (
          <>
            {retiringActive && retiringWarning}
            <Group>
              <Button color={retiringActive ? 'red' : undefined} onClick={open}>
                {action}
              </Button>
              {retiringActive && revokeButton}
            </Group>
          </>
        )}
      </Stack>
      <Modal opened={opened} onClose={close} title={`${action}?`}>
        <Stack>
          {retiringActive ? (
            retiringWarning
          ) : (
            <Text>
              A new secret is generated and shown once.
              {hasSecret &&
                ' The current secret keeps working for 7 days, so that your applications can be updated. If it was leaked, revoke it after rotating.'}
            </Text>
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={close}>
              Cancel
            </Button>
            <Button color={retiringActive ? 'red' : undefined} loading={loading} onClick={rotate}>
              {action}
            </Button>
          </Group>
        </Stack>
      </Modal>
      <Modal opened={revokeOpened} onClose={closeRevoke} title="Revoke previous secret?">
        <Stack>
          <Text>
            The previous secret stops working immediately, so any application still using it fails to authenticate. The
            current secret is not changed.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={closeRevoke}>
              Cancel
            </Button>
            <Button color="red" loading={loading} onClick={revoke}>
              Revoke previous secret
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Document>
  );
}
