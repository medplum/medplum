// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MantineColor } from '@mantine/core';
import { DEFAULT_THEME, Text, useMantineTheme } from '@mantine/core';
import {
  createReference,
  RecurrenceIdExtensionURI,
  ServiceTypeReferenceURI,
  toAppointmentSiteReference,
} from '@medplum/core';
import type {
  Appointment,
  Device,
  HealthcareService,
  HealthcareServiceAvailableTime,
  Location,
  Schedule,
  Slot,
} from '@medplum/fhirtypes';
import { DrAliceSmith, DrAliceSmithSchedule, HomerSimpson, MargeSimpson } from '@medplum/mock';
import type { Meta } from '@storybook/react';
import type { JSX } from 'react';
import { useState } from 'react';
import { withFixtures, withMockedDate } from '../stories/decorators';
import { MainClinic } from '../stories/scheduling';
import type { DateTimeRange } from '../types';
import type { MultiCalendarSource } from './MultiCalendar';
import { MultiCalendar } from './MultiCalendar';

export default {
  title: 'Medplum/MultiCalendar',
  component: MultiCalendar,
  decorators: [withMockedDate],
} as Meta;

const roomOne = {
  resourceType: 'Location',
  id: 'location-room-1',
} satisfies Location;

const roomOneSchedule = {
  resourceType: 'Schedule',
  id: 'schedule-room-1',
  actor: [createReference(roomOne)],
  extension: [
    // A Schedule can set a display color in an extension
    {
      url: 'https://medplum.com/fhir/StructureDefinition/SchedulingColor',
      valueString: 'grape',
    },
  ],
} satisfies Schedule;

const ultrasoundMachine = {
  resourceType: 'Device',
  id: 'ultrasound-machine-1',
} satisfies Device;

const ultrasoundMachineSchedule = {
  resourceType: 'Schedule',
  id: 'schedule-ultrasound-machine-1',
  actor: [createReference(ultrasoundMachine)],
  extension: [
    {
      url: 'https://medplum.com/fhir/StructureDefinition/SchedulingColor',
      valueString: 'maroon', // Display colors not present in the theme are ignored
    },
  ],
} satisfies Schedule;

export const Basic = (): JSX.Element => {
  const sources: MultiCalendarSource[] = [
    {
      schedule: DrAliceSmithSchedule,
      slots: [
        // This slot should not be rendered, as it is shown via the matching Appointment resource
        {
          resourceType: 'Slot',
          id: 'slot-1',
          start: '2020-05-05T17:00:00Z',
          end: '2020-05-05T18:00:00Z',
          status: 'busy',
          schedule: createReference(DrAliceSmithSchedule),
        },

        // "Free" slots are used to create availability outside of common operating hours
        {
          resourceType: 'Slot',
          id: 'slot-3',
          start: '2020-05-06T14:00:00Z',
          end: '2020-05-06T16:00:00Z',
          status: 'free',
          schedule: createReference(DrAliceSmithSchedule),
          comment: 'Coming in early on wednesday morning',
        },
      ],
      appointments: [
        {
          resourceType: 'Appointment',
          id: 'appt-1',
          status: 'booked',
          start: '2020-05-05T17:00:00Z',
          end: '2020-05-05T18:00:00Z',
          slot: [{ reference: 'Slot/slot-1' }, { reference: 'Slot/slot-2' }],
          supportingInformation: [toAppointmentSiteReference(MainClinic)],
          participant: [
            {
              status: 'accepted',
              actor: createReference(DrAliceSmith),
            },
            {
              status: 'accepted',
              actor: createReference(roomOne),
            },
            {
              status: 'accepted',
              actor: createReference(HomerSimpson),
            },
          ],
        },
        {
          resourceType: 'Appointment',
          id: 'appt-3',
          status: 'proposed',
          start: '2020-05-07T16:00:00Z',
          end: '2020-05-05T17:00:00Z',
          slot: [],
          participant: [
            {
              status: 'accepted',
              actor: createReference(DrAliceSmith),
            },
          ],
        },
      ],
    },
    {
      schedule: roomOneSchedule,
      slots: [
        // This slot should not be rendered, as it is shown via the matching Appointment resource
        {
          resourceType: 'Slot',
          id: 'slot-r1-1',
          start: '2020-05-05T17:00:00Z',
          end: '2020-05-05T18:00:00Z',
          status: 'busy',
          schedule: createReference(roomOneSchedule),
        },

        // This slot should be rendered as blocked time on the calendar
        {
          resourceType: 'Slot',
          id: 'slot-r1-2',
          start: '2020-05-05T18:00:00Z',
          end: '2020-05-05T18:15:00Z',
          status: 'busy-unavailable',
          schedule: createReference(roomOneSchedule),
          comment: 'Blocked time after appointment',
        },
      ],
      appointments: [
        {
          resourceType: 'Appointment',
          id: 'appt-1',
          status: 'booked',
          start: '2020-05-05T17:00:00Z',
          end: '2020-05-05T18:00:00Z',
          slot: [{ reference: 'Slot/slot-r1-1' }],
          supportingInformation: [toAppointmentSiteReference(MainClinic)],
          participant: [
            {
              status: 'accepted',
              actor: createReference(DrAliceSmith),
            },
            {
              status: 'accepted',
              actor: createReference(roomOne),
            },
            {
              status: 'accepted',
              actor: createReference(HomerSimpson),
            },
          ],
        },
        {
          resourceType: 'Appointment',
          id: 'appt-2',
          status: 'pending',
          start: '2020-05-05T16:00:00Z',
          end: '2020-05-05T17:00:00Z',
          slot: [],
          supportingInformation: [toAppointmentSiteReference(MainClinic)],
          participant: [
            {
              status: 'accepted',
              actor: createReference(roomOne),
            },
            {
              status: 'accepted',
              actor: createReference(HomerSimpson),
            },
          ],
        },
        {
          resourceType: 'Appointment',
          id: 'appt-4',
          status: 'noshow',
          start: '2020-05-04T16:15:00Z',
          end: '2020-05-04T17:00:00Z',
          slot: [],
          supportingInformation: [toAppointmentSiteReference(MainClinic)],
          participant: [
            {
              status: 'accepted',
              actor: createReference(roomOne),
            },
            {
              status: 'accepted',
              actor: createReference(MargeSimpson),
            },
          ],
        },
      ],
    },
    {
      schedule: ultrasoundMachineSchedule,
      slots: [],
      appointments: [
        {
          resourceType: 'Appointment',
          id: 'appt-5',
          status: 'arrived',
          start: '2020-05-04T17:30:00Z',
          end: '2020-05-04T18:15:00Z',
          slot: [],
          supportingInformation: [toAppointmentSiteReference(MainClinic)],
          participant: [
            {
              status: 'accepted',
              actor: createReference(ultrasoundMachine),
            },
          ],
        },
      ],
    },
  ];

  return (
    <div style={{ height: 600, padding: '1em' }}>
      <MultiCalendar
        sources={sources}
        onSelectAppointment={(appointment, schedule) =>
          alert(`Selected Appointment/${appointment.id} from Schedule/${schedule?.id}`)
        }
        onDoubleClickAppointment={(appointment, schedule) =>
          alert(`Double-clicked Appointment/${appointment.id} from Schedule/${schedule?.id}`)
        }
      />
    </div>
  );
};

const sampleSources: MultiCalendarSource[] = [
  {
    schedule: DrAliceSmithSchedule,
    slots: [
      {
        resourceType: 'Slot',
        id: 'slot-1',
        start: '2020-05-07T15:00:00Z',
        end: '2020-05-07T16:00:00Z',
        status: 'free',
        schedule: createReference(DrAliceSmithSchedule),
        comment: 'Coming in early',
      },
    ],
    appointments: [
      {
        resourceType: 'Appointment',
        id: 'appt-1',
        status: 'booked',
        start: '2020-05-06T17:30:00Z',
        end: '2020-05-06T18:30:00Z',
        supportingInformation: [toAppointmentSiteReference(MainClinic)],
        participant: [
          {
            status: 'accepted',
            actor: createReference(DrAliceSmith),
          },
          {
            status: 'accepted',
            actor: createReference(MargeSimpson),
          },
        ],
      },
      {
        resourceType: 'Appointment',
        id: 'appt-3',
        status: 'proposed',
        start: '2020-05-07T16:00:00Z',
        end: '2020-05-05T17:00:00Z',
        slot: [],
        participant: [
          {
            status: 'accepted',
            actor: createReference(DrAliceSmith),
          },
        ],
      },
    ],
  },
  {
    schedule: roomOneSchedule,
    color: 'green',
    slots: [
      {
        resourceType: 'Slot',
        id: 'slot-r1-2',
        start: '2020-05-05T19:00:00Z',
        end: '2020-05-05T19:20:00Z',
        status: 'busy-unavailable',
        schedule: createReference(roomOneSchedule),
        comment: 'Blocked time after appointment',
      },
    ],
    appointments: [
      {
        resourceType: 'Appointment',
        id: 'appt-2',
        status: 'pending',
        start: '2020-05-05T18:00:00Z',
        end: '2020-05-05T19:00:00Z',
        slot: [],
        supportingInformation: [toAppointmentSiteReference(MainClinic)],
        participant: [
          {
            status: 'accepted',
            actor: createReference(roomOne),
          },
          {
            status: 'accepted',
            actor: createReference(HomerSimpson),
          },
        ],
      },
    ],
  },
];

export const WithHoursOfAvailability = (): JSX.Element => {
  const availableTime: HealthcareServiceAvailableTime[] = [
    // 9-5 am availability on Mondays, Tuesdays, Wednesdays
    {
      daysOfWeek: ['mon', 'tue', 'wed'],
      availableStartTime: '09:00:00',
      availableEndTime: '17:00:00',
    },

    // 24hour availability on Fridays
    {
      daysOfWeek: ['fri'],
      allDay: true,
    },
  ];

  return (
    <div style={{ height: 600, padding: '1em' }}>
      <MultiCalendar
        sources={sampleSources}
        onSelectAppointment={(appointment, schedule) =>
          alert(`Selected Appointment/${appointment.id} from Schedule/${schedule?.id}`)
        }
        onDoubleClickAppointment={(appointment, schedule) =>
          alert(`Double-clicked Appointment/${appointment.id} from Schedule/${schedule?.id}`)
        }
        availableTime={availableTime}
      />
    </div>
  );
};

// In the week of the mocked Monday, May 4. Thursday's evening block runs past midnight into Friday.
const shading: DateTimeRange[] = [
  { start: new Date(2020, 4, 4, 8), end: new Date(2020, 4, 4, 12) },
  { start: new Date(2020, 4, 5, 13), end: new Date(2020, 4, 5, 17, 30) },
  { start: new Date(2020, 4, 6, 8), end: new Date(2020, 4, 6, 18) },
  { start: new Date(2020, 4, 7, 9), end: new Date(2020, 4, 7, 11) },
  { start: new Date(2020, 4, 7, 20), end: new Date(2020, 4, 8, 2) },
];

export const WithShading = (args: { shadingColor: MantineColor }): JSX.Element => {
  const [hovered, setHovered] = useState<Date>();
  return (
    <div style={{ height: 'calc(100vh - 72px)', padding: '1em', boxSizing: 'border-box' }}>
      <MultiCalendar
        sources={sampleSources}
        shading={shading}
        shadingColor={args.shadingColor}
        onHoverShading={setHovered}
        availableTime={[
          {
            daysOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri'],
            availableStartTime: '08:00:00',
            availableEndTime: '18:00:00',
          },
        ]}
        toolbarEnd={
          <Text size="sm" w={140}>
            {hovered
              ? hovered.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
              : 'Off the shading'}
          </Text>
        }
      />
    </div>
  );
};
WithShading.args = { shadingColor: 'teal' };
WithShading.argTypes = {
  shadingColor: { control: 'select', options: Object.keys(DEFAULT_THEME.colors) },
};
WithShading.parameters = { controls: { include: ['shadingColor'] } };

const bookedVisit = {
  resourceType: 'HealthcareService',
  id: 'booked-visit',
  name: 'Booked visit',
} satisfies HealthcareService;

const pendingVisit = {
  resourceType: 'HealthcareService',
  id: 'pending-visit',
  name: 'Pending visit',
} satisfies HealthcareService;

/**
 * A half-hour appointment in one theme color, on a day counted from the mocked Monday, May 4,
 * in the row for the color's place in the theme.
 * @param color - The theme color the appointment is drawn in, which also names its patient.
 * @param row - The color's place in the theme.
 * @param status - Whether the appointment is booked or pending.
 * @param dayOffset - Days after May 4.
 * @returns The appointment.
 */
function colorAppointment(color: string, row: number, status: 'booked' | 'pending', dayOffset: number): Appointment {
  const start = new Date(2020, 4, 4 + dayOffset, 6, 30 * row);
  const service = status === 'booked' ? bookedVisit : pendingVisit;
  return {
    resourceType: 'Appointment',
    id: `${color}-${status}-${dayOffset}`,
    status,
    start: start.toISOString(),
    end: new Date(start.getTime() + 30 * 60_000).toISOString(),
    serviceType: [
      {
        extension: [{ url: ServiceTypeReferenceURI, valueReference: createReference(service) }],
      },
    ],
    supportingInformation: [toAppointmentSiteReference(MainClinic)],
    participant: [
      // No such patient is stored, so the event is labeled with the reference's display.
      { status: 'accepted', actor: { reference: `Patient/${color}`, display: color } },
    ],
  };
}

/**
 * A half-hour busy slot, held by no appointment, on a day counted from the mocked Monday, May 4.
 * @param row - The half-hour row it is drawn in, counted from 6am.
 * @param dayOffset - Days after May 4.
 * @returns The slot.
 */
function busySlot(row: number, dayOffset: number): Slot {
  const start = new Date(2020, 4, 4 + dayOffset, 6, 30 * row);
  return {
    resourceType: 'Slot',
    id: `busy-${dayOffset}`,
    status: 'busy',
    start: start.toISOString(),
    end: new Date(start.getTime() + 30 * 60_000).toISOString(),
    schedule: { reference: 'Schedule/blocked-time' },
  };
}

export const ThemeColors = (): JSX.Element => {
  const theme = useMantineTheme();
  const colors = Object.keys(theme.colors).filter((color) => color !== 'dark' && color !== 'gray');
  const sources: MultiCalendarSource[] = [
    ...colors.map((color, row) => ({
      color,
      slots: [],
      appointments: [
        // Sunday and Monday morning have passed, so these are drawn faded.
        colorAppointment(color, row, 'booked', -1),
        colorAppointment(color, row, 'pending', 0),
        colorAppointment(color, row, 'booked', 1),
        colorAppointment(color, row, 'pending', 2),
      ],
    })),
    // Blocked time is drawn in gray, whichever source holds it, under the colors on Sunday and Tuesday.
    { slots: [busySlot(colors.length, -1), busySlot(colors.length, 1)], appointments: [] },
  ];

  return (
    <div style={{ height: 700, padding: '1em' }}>
      <MultiCalendar
        sources={sources}
        onSelectAppointment={(appointment) => alert(`Selected Appointment/${appointment.id}`)}
        onSelectSlot={(slot) => alert(`Selected Slot/${slot.id}`)}
      />
    </div>
  );
};
ThemeColors.decorators = [withFixtures([bookedVisit, pendingVisit])];

/**
 * Events with shading behind them, narrowed so a strip of it shows beside them: on Tuesday one to four
 * appointments at once, on Wednesday blocked time and an appointment only half over the shading, and on
 * Thursday a draft. The draft keeps its full width, as do Wednesday's last appointment and Friday's, which
 * have no shading behind them.
 * @returns The story.
 */
export const WithShadingBehindEvents = (): JSX.Element => {
  const sources: MultiCalendarSource[] = [
    {
      color: 'blue',
      slots: [busySlot(6, 2)],
      appointments: [
        colorAppointment('blue', 6, 'booked', 1),
        colorAppointment('cyan', 8, 'booked', 1),
        colorAppointment('teal', 10, 'booked', 1),
        colorAppointment('violet', 12, 'booked', 1),
        colorAppointment('lime', 12, 'booked', 1),
        colorAppointment('indigo', 11, 'booked', 2),
        colorAppointment('cyan', 13, 'booked', 2),
        colorAppointment('green', 6, 'booked', 4),
      ],
    },
    {
      color: 'grape',
      slots: [],
      appointments: [
        colorAppointment('grape', 8, 'booked', 1),
        colorAppointment('pink', 10, 'booked', 1),
        colorAppointment('red', 12, 'booked', 1),
      ],
    },
    {
      color: 'orange',
      slots: [],
      appointments: [colorAppointment('orange', 10, 'booked', 1), colorAppointment('yellow', 12, 'booked', 1)],
    },
    { color: 'teal', slots: [], appointments: [colorAppointment('lime', 6, 'booked', 3)], draft: true },
  ];

  return (
    <div style={{ height: 700, padding: '1em' }}>
      <MultiCalendar sources={sources} shading={behindEvents} shadingColor="teal" />
    </div>
  );
};
WithShadingBehindEvents.decorators = [withFixtures([bookedVisit])];

// Tuesday to Thursday. Wednesday's ends partway through its appointment.
const behindEvents: DateTimeRange[] = [
  { start: new Date(2020, 4, 5, 8), end: new Date(2020, 4, 5, 13) },
  { start: new Date(2020, 4, 6, 8), end: new Date(2020, 4, 6, 11, 45) },
  { start: new Date(2020, 4, 7, 8), end: new Date(2020, 4, 7, 13) },
];

const followUpVisit = {
  resourceType: 'HealthcareService',
  id: 'follow-up-visit',
  name: 'Medication management follow-up',
} satisfies HealthcareService;

/**
 * An appointment for the follow-up visit on Tuesday, May 5.
 * @param hour - The hour it starts at.
 * @param minutes - How long it lasts.
 * @param options - How it differs from a single booked visit.
 * @param options.recurring - Whether it is an occurrence of a recurring series.
 * @param options.status - The appointment's status.
 * @returns The appointment.
 */
function followUpAppointment(
  hour: number,
  minutes: number,
  { recurring = false, status = 'booked' }: { recurring?: boolean; status?: Appointment['status'] } = {}
): Appointment {
  const start = new Date(2020, 4, 5, hour);
  return {
    resourceType: 'Appointment',
    id: `follow-up-${hour}`,
    status,
    start: start.toISOString(),
    end: new Date(start.getTime() + minutes * 60_000).toISOString(),
    extension: recurring ? [{ url: RecurrenceIdExtensionURI, valueDateTime: start.toISOString() }] : undefined,
    serviceType: [
      {
        extension: [{ url: ServiceTypeReferenceURI, valueReference: createReference(followUpVisit) }],
      },
    ],
    supportingInformation: [toAppointmentSiteReference(MainClinic)],
    participant: [{ status: 'accepted', actor: createReference(HomerSimpson) }],
  };
}

/**
 * A quarter-hour of blocked time on Tuesday, May 5.
 * @param hour - The hour it starts at.
 * @returns The slot.
 */
function shortBlockedSlot(hour: number): Slot {
  const start = new Date(2020, 4, 5, hour);
  return {
    resourceType: 'Slot',
    id: `short-blocked-${hour}`,
    status: 'busy-unavailable',
    start: start.toISOString(),
    end: new Date(start.getTime() + 15 * 60_000).toISOString(),
    schedule: createReference(DrAliceSmithSchedule),
  };
}

export const ShortAppointments = (): JSX.Element => {
  const sources: MultiCalendarSource[] = [
    {
      schedule: DrAliceSmithSchedule,
      slots: [shortBlockedSlot(15)],
      appointments: [
        followUpAppointment(9, 15, { recurring: true }),
        followUpAppointment(10, 20),
        followUpAppointment(11, 25),
        followUpAppointment(13, 30),
        followUpAppointment(14, 15, { status: 'pending' }),
      ],
    },
    // A source naming no schedule has no one to name beside blocked time, so its time goes there.
    { slots: [shortBlockedSlot(16)], appointments: [] },
  ];

  return (
    <div style={{ height: 700, padding: '1em' }}>
      <MultiCalendar sources={sources} />
    </div>
  );
};
ShortAppointments.decorators = [withFixtures([followUpVisit])];
