// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Group, Select } from '@mantine/core';
import { DateTimeInput } from '@medplum/react';
import { getBrowserTimezone, getTimezoneOptions, timezoneFilter } from '@medplum/react-scheduling';
import type { JSX } from 'react';
import { useMemo, useState } from 'react';
import { instantToWallClock, wallClockToInstant } from '../../utils/specimenTimeZone';

export interface SpecimenCollectionTimeInputProps {
  readonly defaultValue?: Date;
  /** IANA time zone. Defaults to the browser's. */
  readonly defaultTimeZone?: string;
  readonly onChange: (collected: Date | undefined, timeZone: string) => void;
}

/**
 * Specimen collection time and the time zone it is in. Changing the time zone keeps the time as
 * entered, since it is the clock time at the collection site.
 * @param props - The SpecimenCollectionTimeInput React props.
 * @returns The SpecimenCollectionTimeInput React node.
 */
export function SpecimenCollectionTimeInput(props: SpecimenCollectionTimeInputProps): JSX.Element {
  const { defaultValue, onChange } = props;
  const [timeZone, setTimeZone] = useState(props.defaultTimeZone ?? getBrowserTimezone());
  const [wallClock, setWallClock] = useState(() => defaultValue && instantToWallClock(defaultValue, timeZone));
  const [defaultWallClock] = useState(() => wallClock?.toISOString());
  const options = useMemo(() => getTimezoneOptions([timeZone]), [timeZone]);

  const update = (newWallClock: Date | undefined, newTimeZone: string): void => {
    setWallClock(newWallClock);
    setTimeZone(newTimeZone);
    onChange(newWallClock && wallClockToInstant(newWallClock, newTimeZone), newTimeZone);
  };

  return (
    <Group grow align="flex-start">
      <DateTimeInput
        label="Specimen collection time"
        name="specimen-collection-time"
        defaultValue={defaultWallClock}
        onChange={(value) => update(value ? new Date(value) : undefined, timeZone)}
      />
      <Select
        label="Collection time zone"
        data={options}
        filter={timezoneFilter}
        value={timeZone}
        onChange={(value) => value && update(wallClock, value)}
        allowDeselect={false}
        searchable
        comboboxProps={{ keepMounted: false }}
        nothingFoundMessage="No matching time zone"
      />
    </Group>
  );
}
