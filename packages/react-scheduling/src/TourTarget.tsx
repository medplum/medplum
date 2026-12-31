// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Stack } from '@mantine/core';
import type { JSX, ReactNode } from 'react';

/**
 * The parts of the scheduling UI a host's in-app guide can point at, by `data-tour-id`.
 *
 * Nothing in this package reads these: hosts target them from outside it, for instance with
 * a product-tour tool's CSS selectors. Renaming or removing one breaks a host's guide without
 * any error on either side, so treat it as a breaking change.
 */
export type TourTargetId =
  | 'booking-facility-and-visit-type'
  | 'booking-patient'
  | 'booking-provider'
  | 'booking-room-and-device'
  | 'booking-repeat'
  | 'booking-date-time'
  | 'booking-notes'
  | 'booking-requirement-fields';

export interface TourTargetProps {
  readonly id: TourTargetId;
  readonly children: ReactNode;
}

/**
 * Marks the fields it wraps as one stop on a host's product tour, under `data-tour-id`.
 *
 * A box of its own rather than `display: contents`, so a guide has something to highlight.
 * Spaced like the form stacks it sits in, so fields grouped in it keep their spacing.
 *
 * Render it inside whatever condition shows its fields, so a hidden field leaves no empty
 * target behind.
 *
 * @param props - The React props.
 * @returns The fields, marked.
 */
export function TourTarget(props: TourTargetProps): JSX.Element {
  return (
    <Stack gap="sm" data-tour-id={props.id}>
      {props.children}
    </Stack>
  );
}
