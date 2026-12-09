// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import type { Slot } from '@medplum/fhirtypes';
import type { JSX } from 'react';
import { useCallback, useState } from 'react';
import type { CalendarSelection, DateTimeRange } from '../types';
import type { BlockTimeFormProps } from './BlockTimeForm/BlockTimeForm';
import { BlockTimeForm } from './BlockTimeForm/BlockTimeForm';
import { CalendarClicks, CalendarHighlight } from './CalendarControl';

export interface BlockPaneProps {
  readonly candidatesByActorType: BlockTimeFormProps['candidatesByActorType'];
  /** The time to start on, read at mount, e.g. the one clicked to open the pane. Defaults to the next half hour. */
  readonly defaultRange: DateTimeRange | undefined;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onBlocked: (slots: WithId<Slot>[]) => void | Promise<void>;
}

/**
 * The Block Time tab: {@link BlockTimeForm}, starting on `defaultRange`, with its time highlighted
 * on the calendar. A click or drag on the calendar sets that time.
 * @param props - The React props.
 * @returns The form and its calendar controls.
 */
export function BlockPane(props: BlockPaneProps): JSX.Element {
  const [range, setRange] = useState(() => props.defaultRange ?? getNextHalfHour());
  // The time as typed, which the form reports as undefined while it holds no whole range.
  const [highlight, setHighlight] = useState<DateTimeRange | undefined>(range);

  const selectInterval = useCallback((interval: CalendarSelection): void => {
    setRange(interval);
    setHighlight(interval);
  }, []);

  return (
    <>
      <CalendarHighlight range={highlight} />
      <CalendarClicks onSelect={selectInterval} />
      <BlockTimeForm
        candidatesByActorType={props.candidatesByActorType}
        defaultRange={range}
        onChangeTime={setHighlight}
        onDirtyChange={props.onDirtyChange}
        onBlocked={props.onBlocked}
      />
    </>
  );
}

/**
 * @returns The half hour starting at the next `:00` or `:30`.
 */
function getNextHalfHour(): DateTimeRange {
  const start = new Date();
  start.setMinutes(start.getMinutes() < 30 ? 30 : 60, 0, 0);
  return { start, end: new Date(start.getTime() + 30 * 60 * 1000) };
}
