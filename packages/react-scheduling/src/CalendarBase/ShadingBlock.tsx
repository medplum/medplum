// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { CSSProperties, JSX } from 'react';
import type { DateTimeRange } from '../types';
// Its own sheet, for the same reason as AppointmentEvent's: CalendarBase's would load ahead of
// FullCalendar's theme.
import classes from './ShadingBlock.module.css';

export interface ShadingBlockProps {
  /** The part of the block one day's column shows. */
  readonly range: DateTimeRange;
  /** A CSS color. */
  readonly color: string;
}

/**
 * A shaded block, drawn behind a day's events across the whole of its column. Carries its times for
 * `useShadingHover` to read the time under the pointer from.
 * @param props - The React props.
 * @returns The block.
 */
export function ShadingBlock(props: ShadingBlockProps): JSX.Element {
  const { range, color } = props;
  return (
    <div
      className={classes.block}
      data-testid="shading"
      data-shading-start={range.start.getTime()}
      data-shading-end={range.end.getTime()}
      style={{ '--shading-color': color } as CSSProperties}
    />
  );
}
