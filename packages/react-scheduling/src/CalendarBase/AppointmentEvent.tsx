// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { EventDisplayInfo } from '@fullcalendar/react';
import { Badge, Divider, Group, Popover, Stack, Text } from '@mantine/core';
import { getExtension, getPrimaryProvider, RecurrenceIdExtensionURI } from '@medplum/core';
import type { Appointment } from '@medplum/fhirtypes';
import { ResourceName } from '@medplum/react';
import { IconRepeat } from '@tabler/icons-react';
import cx from 'clsx';
import type { JSX } from 'react';
import { useContext, useState } from 'react';
import { getNonPatientActors } from '../actors';
import { AppointmentStatusBadge } from '../AppointmentStatusBadge';
import { ServiceTypeDisplay } from '../ServiceTypeDisplay';
import { partitionServiceTypes } from '../serviceTypes';
import { formatZonedTimeRange, getOwnTimezone } from '../timezones';
// Its own sheet: importing CalendarBase's here would load it ahead of FullCalendar's theme,
// which its rules are written to override.
import classes from './AppointmentEvent.module.css';
import { AppointmentPatientName } from './AppointmentPatientName';
import { EventClickEffectContext } from './EventClickEffect';

export interface AppointmentEventProps {
  readonly appointment: Appointment;
  /** Shown in place of the patient's name. */
  readonly label?: string;
  /** What FullCalendar hands its event content, to draw the event as it would. */
  readonly info: EventDisplayInfo;
}

/**
 * An appointment event, titled by its service type over its patient (beside it, when the event is
 * too short for two lines), with a card naming everyone it is held on while it is hovered. The card stays
 * away where a click would pick the time behind the event, so it doesn't cover the time being picked.
 *
 * The event is drawn on one calendar only, so the card is where the rest of them are named.
 *
 * @param props - The React props.
 * @returns The event's content.
 */
export function AppointmentEvent(props: AppointmentEventProps): JSX.Element {
  const { appointment, label, info } = props;
  const hasServiceType = !!partitionServiceTypes(appointment).visitType;
  // A time grid says when the visit is by where it is drawn, so there the line under the service
  // type names the patient; a month's row has room for the service type and its time alone.
  const inTimeGrid = info.view.type.startsWith('timeGrid');
  const oneLine = inTimeGrid && info.isShort;
  const recurring = getExtension(appointment, RecurrenceIdExtensionURI) !== undefined;
  // Each card is mounted only while its event is hovered: a card per event costs about twice
  // what drawing the event does, on every render, and most events are never hovered.
  const [hovered, setHovered] = useState(false);
  const clickEffect = useContext(EventClickEffectContext);

  return (
    <div
      className={classes.eventContent}
      data-time-grid={inTimeGrid || undefined}
      data-one-line={oneLine || undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {inTimeGrid ? (
        <div className={cx(info.timeClass, classes.patient)}>
          {label ?? <AppointmentPatientName appointment={appointment} />}
        </div>
      ) : (
        info.timeText && <div className={cx(info.timeClass, classes.time)}>{info.timeText}</div>
      )}
      <div className={cx(info.titleClass, classes.title)}>
        {recurring && <IconRepeat size="1em" className={classes.recurring} role="img" aria-label="Recurring" />}
        {/* With no service type, a placeholder holds the title's place, so the patient stays under it. */}
        {hasServiceType ? <ServiceTypeDisplay appointment={appointment} inherit /> : 'Appointment (no service type)'}
      </div>
      {hovered && clickEffect !== 'pick' && (
        <Popover opened shadow="md" position="right-start">
          <Popover.Target>
            {/* Spans the event, so the card is placed beside it. */}
            <span className={classes.anchor} />
          </Popover.Target>
          {/* A floor on the width so most cards come out the same size. */}
          <Popover.Dropdown miw={260}>
            <AppointmentCard appointment={appointment} label={label} info={info} />
            {clickEffect === 'none' && info.isInteractive && (
              <Text size="xs" c="dimmed" mt="xs">
                Double-click to open
              </Text>
            )}
          </Popover.Dropdown>
        </Popover>
      )}
    </div>
  );
}

/**
 * The card an appointment event opens: its patient and status, what it is for and when, and
 * everyone it is held on, marking the primary provider when the appointment marks one.
 * @param props - The React props.
 * @returns The card's content.
 */
function AppointmentCard(props: AppointmentEventProps): JSX.Element {
  const { appointment, label, info } = props;
  const primary = getPrimaryProvider(appointment);
  const { start, end } = info.event;
  const hasServiceType = !!partitionServiceTypes(appointment).visitType;
  // Told on the clock of the zone the appointment names, while the grid draws it on the viewer's.
  const times = start && end && formatZonedTimeRange(start, end, getOwnTimezone(appointment));

  return (
    <Stack gap={4}>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Text fw={500}>{label ?? <AppointmentPatientName appointment={appointment} />}</Text>
        <AppointmentStatusBadge status={appointment.status} size="sm" />
      </Group>
      <Divider />
      {(hasServiceType || times) && (
        <Text size="sm" c="dimmed">
          {hasServiceType && <ServiceTypeDisplay appointment={appointment} inherit />}
          {hasServiceType && times && ' · '}
          {times}
        </Text>
      )}
      {getNonPatientActors(appointment).map((actor, index) => (
        <Group key={actor.reference ?? `actor-${index}`} gap="xs" wrap="nowrap">
          <ResourceName value={actor} link={false} size="sm" />
          {primary?.reference && actor.reference === primary.reference && (
            <Badge size="xs" variant="light">
              Primary
            </Badge>
          )}
        </Group>
      ))}
    </Stack>
  );
}
