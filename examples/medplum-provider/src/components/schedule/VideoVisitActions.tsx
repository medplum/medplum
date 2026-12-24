// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Button, CopyButton } from '@mantine/core';
import type { Appointment } from '@medplum/fhirtypes';
import { IconCheck, IconCopy, IconVideo } from '@tabler/icons-react';
import type { JSX } from 'react';
import { getVideoVisit } from '../../utils/video-visit';

interface VideoVisitActionsProps {
  appointment: Appointment;
  size?: 'sm';
  radius?: 'xl';
}

/**
 * Buttons to open the provider's video room and to copy the patient's join link.
 * Renders nothing unless a video integration has added a meeting to the appointment.
 * @param props - The component props.
 * @returns The buttons, or null.
 */
export function VideoVisitActions(props: VideoVisitActionsProps): JSX.Element | null {
  const { appointment, size, radius } = props;
  const videoVisit = getVideoVisit(appointment);
  if (!videoVisit) {
    return null;
  }

  return (
    <>
      {videoVisit.startUrl && (
        <Button
          component="a"
          href={videoVisit.startUrl}
          target="_blank"
          rel="noopener noreferrer"
          size={size}
          radius={radius}
          leftSection={<IconVideo size={16} />}
        >
          Start Video Visit
        </Button>
      )}
      {videoVisit.joinUrl && (
        <CopyButton value={videoVisit.joinUrl}>
          {({ copied, copy }) => (
            <Button
              variant="light"
              size={size}
              radius={radius}
              leftSection={copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
              onClick={copy}
            >
              {copied ? 'Link Copied' : 'Copy Patient Link'}
            </Button>
          )}
        </CopyButton>
      )}
    </>
  );
}
