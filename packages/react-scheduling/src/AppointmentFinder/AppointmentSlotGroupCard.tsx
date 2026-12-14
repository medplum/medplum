// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Button, Group, Paper, Stack, Text } from '@mantine/core';
import { getReferenceString } from '@medplum/core';
import type { Appointment } from '@medplum/fhirtypes';
import { ResourceName } from '@medplum/react';
import { useStabilizedCallback } from '@medplum/react-hooks';
import type { JSX, ReactNode } from 'react';
import { useEffect, useRef } from 'react';
import type { SchedulingActorValue } from '../actors';
import { getActorType, getActorTypeLabel } from '../actors';
import { formatZonedTime, isViewerTimezone } from '../timezones';
import classes from './AppointmentFinder.module.css';
import type { AppointmentSlotGroup } from './AppointmentFinder.times';
import { getAppointmentKey } from './AppointmentFinder.times';

export interface AppointmentSlotGroupCardProps {
  readonly group: AppointmentSlotGroup;
  readonly onSelectAppointment: (appointment: Appointment) => void;
  /** Timezone the times are shown in. */
  readonly timezone?: string;
  /** The viewer's own timezone. */
  readonly viewerTimezone?: string;
  readonly selected?: Appointment;
  readonly disabled?: boolean;
  /** Called with the appointment the pointer or keyboard focus last moved onto, and with `undefined` on any leave or blur. */
  readonly onHoverAppointment?: (appointment: Appointment | undefined) => void;
  /** An appointment to mark, such as the one under the pointer on a calendar showing the same times. */
  readonly highlighted?: Appointment;
}

function ActorLabel(props: { readonly actor: SchedulingActorValue }): JSX.Element {
  const label = getActorTypeLabel(getActorType(props.actor));
  return (
    <Stack gap={2}>
      <Text size="xs" c="dimmed" tt="uppercase">
        {label}
      </Text>
      <Text size="sm" fw={500}>
        <ResourceName value={props.actor} link={false} inherit />
      </Text>
    </Stack>
  );
}

interface TimeButtonProps {
  readonly appointment: Appointment;
  readonly selected: boolean;
  readonly highlighted: boolean;
  readonly disabled: boolean | undefined;
  readonly onSelect: (appointment: Appointment) => void;
  readonly onHover: ((appointment: Appointment | undefined) => void) | undefined;
  readonly children: ReactNode;
}

function TimeButton(props: TimeButtonProps): JSX.Element {
  const { appointment, selected, highlighted, disabled, onSelect, children } = props;
  const onHover = useStabilizedCallback(props.onHover);
  const hovered = useRef(false);
  // A button removed from under the pointer, as a new search replaces the times, gets no leave.
  useEffect(
    () => () => {
      if (hovered.current) {
        onHover(undefined);
      }
    },
    [onHover]
  );
  const hover = (on: boolean): void => {
    hovered.current = on;
    onHover(on ? appointment : undefined);
  };
  // A time picked from elsewhere, such as a calendar beside the list, may be out of sight here.
  // One just clicked is already in view, so this leaves it be.
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (selected) {
      ref.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [selected]);

  let variant = 'outline';
  if (selected) {
    variant = 'filled';
  } else if (highlighted) {
    variant = 'light';
  }
  return (
    <Button
      ref={ref}
      variant={variant}
      size="sm"
      px="sm"
      disabled={disabled}
      aria-pressed={selected}
      onClick={() => onSelect(appointment)}
      onMouseEnter={() => hover(true)}
      onMouseLeave={() => hover(false)}
      onFocus={() => hover(true)}
      onBlur={() => hover(false)}
    >
      {children}
    </Button>
  );
}

/**
 * One card of available times, headed by the actors offering them.
 * @param props - The React props.
 * @returns The card.
 */
export function AppointmentSlotGroupCard(props: AppointmentSlotGroupCardProps): JSX.Element {
  const { group, onSelectAppointment, timezone, viewerTimezone, selected, disabled, onHoverAppointment, highlighted } =
    props;

  // Times are written with their zone only when that is not the zone the viewer is reading them in.
  const withTimezone = !isViewerTimezone(timezone, viewerTimezone);
  // Matched by value, since a refetch offers the same time as a new object.
  const selectedKey = selected && getAppointmentKey(selected);
  const highlightedKey = highlighted && getAppointmentKey(highlighted);

  return (
    <Paper withBorder p="md" data-testid={`slot-group-${group.key}`}>
      <Group justify="space-between" align="flex-start" wrap="nowrap" mb="sm">
        <Group gap="lg" align="flex-start" wrap="wrap">
          {group.actors.map((actor) => (
            <ActorLabel actor={actor} key={getReferenceString(actor)} />
          ))}
        </Group>
        {group.durationMinutes > 0 && (
          <Text size="xs" c="dimmed" style={{ whiteSpace: 'nowrap' }}>
            {group.durationMinutes} min visit
          </Text>
        )}
      </Group>
      <Group gap="xs" className={classes.timeGrid}>
        {group.appointments.map((appointment) => {
          const key = getAppointmentKey(appointment);
          return (
            <TimeButton
              key={key}
              appointment={appointment}
              selected={key === selectedKey}
              highlighted={key === highlightedKey}
              disabled={disabled}
              onSelect={onSelectAppointment}
              onHover={onHoverAppointment}
            >
              {appointment.start ? formatZonedTime(new Date(appointment.start), timezone, { withTimezone }) : ''}
            </TimeButton>
          );
        })}
      </Group>
    </Paper>
  );
}
