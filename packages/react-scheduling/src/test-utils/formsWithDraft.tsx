// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { JSX } from 'react';
import type { AppointmentBookingFormProps } from '../AppointmentFinder/AppointmentBookingForm';
import { AppointmentBookingForm } from '../AppointmentFinder/AppointmentBookingForm';
import type { AppointmentProposalFormProps } from '../AppointmentFinder/AppointmentProposalForm';
import { AppointmentProposalForm } from '../AppointmentFinder/AppointmentProposalForm';
import type { BookingDraftOptions, NewBookingDraftOptions } from '../AppointmentFinder/useBookingDraft';
import { useBookingDraft } from '../AppointmentFinder/useBookingDraft';

/** The proposal form's props, with the options of the draft a test opens it on. */
export type ProposalFormTestProps = Omit<AppointmentProposalFormProps, 'draft'> & BookingDraftOptions;

/** The booking form's props, with the options of the draft a test opens it on. */
export type BookingFormTestProps = Omit<AppointmentBookingFormProps, 'draft'> & NewBookingDraftOptions;

/**
 * The proposal form over a draft opened on the same props, as a host holding nothing else
 * mounts it. A rerender with other options reaches the draft as its options.
 * @param props - The form's props and the draft's options.
 * @returns The form.
 */
export function ProposalFormWithDraft(props: ProposalFormTestProps): JSX.Element {
  const draft = useBookingDraft(props);
  return <AppointmentProposalForm {...props} draft={draft} />;
}

/**
 * The booking form over a draft opened on the same props. See {@link ProposalFormWithDraft}.
 * @param props - The form's props and the draft's options.
 * @returns The form.
 */
export function BookingFormWithDraft(props: BookingFormTestProps): JSX.Element {
  const draft = useBookingDraft(props);
  return <AppointmentBookingForm {...props} draft={draft} />;
}
