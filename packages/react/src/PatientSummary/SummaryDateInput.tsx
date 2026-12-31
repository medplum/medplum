// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { TextInput } from '@mantine/core';
import { isDateString, isValidCalendarDate } from '@medplum/core';
import type { JSX } from 'react';
import { DateTimeInput } from '../DateTimeInput/DateTimeInput';

interface SummaryDateInputProps {
  readonly name: string;
  readonly label: string;
  readonly defaultValue?: string;
  readonly required?: boolean;
  readonly disabled?: boolean;
  readonly onChange?: (value: string) => void;
  readonly type: 'date' | 'dateTime';
}

export function SummaryDateInput(props: SummaryDateInputProps): JSX.Element {
  const { type, onChange, ...input } = props;
  if (type === 'dateTime' && !isDateString(input.defaultValue)) {
    return <DateTimeInput {...input} onChange={onChange} />;
  }

  // Native date inputs require a whole day. Keep a partial FHIR date editable at its original precision.
  const partial = input.defaultValue && input.defaultValue.length < 10;
  return (
    <TextInput
      {...input}
      type={partial ? 'text' : 'date'}
      placeholder={partial ? 'YYYY, YYYY-MM or YYYY-MM-DD' : undefined}
      onChange={(event) => {
        const { value } = event.currentTarget;
        const valid = !value || (isDateString(value) && isValidCalendarDate(value));
        event.currentTarget.setCustomValidity(valid ? '' : 'Enter a valid date as YYYY, YYYY-MM or YYYY-MM-DD');
        onChange?.(value);
      }}
    />
  );
}
