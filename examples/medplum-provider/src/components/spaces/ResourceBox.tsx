// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Box, Group, Loader, Paper, Text, ThemeIcon } from '@mantine/core';
import { getDisplayString, normalizeErrorString } from '@medplum/core';
import type { Reference } from '@medplum/fhirtypes';
import { useResource } from '@medplum/react';
import { IconFileText } from '@tabler/icons-react';
import type { JSX } from 'react';
import { useMemo } from 'react';
import classes from './ResourceBox.module.css';

interface ResourceBoxProps {
  resourceReference: string;
  onClick: (resourceReference: string) => void;
}

export function ResourceBox({ resourceReference, onClick }: ResourceBoxProps): JSX.Element {
  const [resourceType, resourceId] = resourceReference.split('/');
  const valid = Boolean(resourceType && resourceId);
  const reference = useMemo<Reference | undefined>(
    () => (valid ? { reference: resourceReference } : undefined),
    [valid, resourceReference]
  );
  const [resource, { loading, outcome }] = useResource(reference);

  if (loading) {
    return (
      <Paper withBorder p="sm" className={classes.resourceBox}>
        <Group gap="sm" wrap="nowrap">
          <Loader size="sm" />
          <Text size="sm" c="dimmed">
            Loading...
          </Text>
        </Group>
      </Paper>
    );
  }

  if (!resource) {
    return (
      <Paper withBorder p="sm" className={classes.resourceBox}>
        <Text size="sm" c="red">
          {valid ? normalizeErrorString(outcome) : 'Invalid resource reference'}
        </Text>
      </Paper>
    );
  }

  const displayName = getDisplayString(resource) ?? '';
  return (
    <Paper
      withBorder
      p="sm"
      className={classes.resourceBox}
      onClick={() => onClick(resourceReference)}
      data-testid="resource-box"
    >
      <Group gap="sm" wrap="nowrap">
        <ThemeIcon size="lg" variant="light" color="violet">
          <IconFileText size={20} />
        </ThemeIcon>
        <Box className={classes.content}>
          <Text size="sm" fw={600} c="violet.7">
            {resource.resourceType}
          </Text>
          <Text size="xs" c="dimmed" truncate>
            {displayName}
          </Text>
        </Box>
      </Group>
    </Paper>
  );
}
