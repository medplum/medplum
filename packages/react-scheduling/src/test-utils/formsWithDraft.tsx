// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { JSX } from 'react';
import { useState } from 'react';
import type { AppointmentBookingFormProps } from '../AppointmentFinder/AppointmentBookingForm';
import { AppointmentBookingForm } from '../AppointmentFinder/AppointmentBookingForm';
import { addDays, startOfDay } from '../AppointmentFinder/AppointmentFinder.times';
import type { AppointmentProposalFormProps } from '../AppointmentFinder/AppointmentProposalForm';
import { AppointmentProposalForm } from '../AppointmentFinder/AppointmentProposalForm';
import type { BookingDraftOptions, NewBookingDraftOptions } from '../AppointmentFinder/useBookingDraft';
import { useBookingDraft } from '../AppointmentFinder/useBookingDraft';
import type { DateTimeRange } from '../types';

/** The proposal form's props, with the options of the draft a test opens it on. The search covers today unless told otherwise. */
export type ProposalFormTestProps = Omit<AppointmentProposalFormProps, 'draft'> &
  Omit<BookingDraftOptions, 'searchRange'> &
  Partial<Pick<BookingDraftOptions, 'searchRange'>>;

/** The booking form's props, with the options of the draft a test opens it on. See {@link ProposalFormTestProps}. */
export type BookingFormTestProps = Omit<AppointmentBookingFormProps, 'draft'> &
  Omit<NewBookingDraftOptions, 'searchRange'> &
  Partial<Pick<NewBookingDraftOptions, 'searchRange'>>;

/**
 * The proposal form over a draft opened on the same props, as a host holding nothing else
 * mounts it. A rerender with other options reaches the draft as its options. The search covers
 * the `searchRange` given, or else the day the form mounts on.
 * @param props - The form's props and the draft's options.
 * @returns The form.
 */
export function ProposalFormWithDraft(props: ProposalFormTestProps): JSX.Element {
  const [today] = useState(getToday);
  const draft = useBookingDraft({ ...props, searchRange: props.searchRange ?? today });
  return <AppointmentProposalForm {...props} draft={draft} />;
}

/**
 * The booking form over a draft opened on the same props. See {@link ProposalFormWithDraft}.
 * @param props - The form's props and the draft's options.
 * @returns The form.
 */
export function BookingFormWithDraft(props: BookingFormTestProps): JSX.Element {
  const [today] = useState(getToday);
  const draft = useBookingDraft({ ...props, searchRange: props.searchRange ?? today });
  return <AppointmentBookingForm {...props} draft={draft} />;
}

function getToday(): DateTimeRange {
  const start = startOfDay(new Date());
  return { start, end: addDays(start, 1) };
}
