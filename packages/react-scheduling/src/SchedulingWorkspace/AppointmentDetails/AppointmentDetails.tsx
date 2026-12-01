// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Alert, Button, Divider, Stack, Text, Title } from '@mantine/core';
import type { WithId } from '@medplum/core';
import {
  formatCodeableConcept,
  getAppointmentSite,
  getExtension,
  getExtensionValue,
  getPrimaryProvider,
  normalizeErrorString,
  RecurrenceIdExtensionURI,
  RecurrenceTemplateExtensionURI,
  resolveId,
  SchedulingExternalUrlURI,
  SchedulingMedicalNecessityURI,
} from '@medplum/core';
import type { Appointment, Bundle, CodeableConcept, Parameters, Reference, Slot } from '@medplum/fhirtypes';
import { CodeableConceptInput, ResourceName } from '@medplum/react';
import { useMedplum, useResource } from '@medplum/react-hooks';
import { IconCalendarCancel, IconCalendarCheck, IconCalendarEvent, IconExternalLink } from '@tabler/icons-react';
import type { JSX } from 'react';
import { Fragment, useCallback, useState } from 'react';
import { getNonPatientActors, getPatientParticipant } from '../../actors';
import type { AppointmentWrite } from '../../AppointmentFinder/AppointmentFinder.writes';
import { readAppointmentWrite } from '../../AppointmentFinder/AppointmentFinder.writes';
import type { AppointmentReschedule } from '../../AppointmentFinder/AppointmentRescheduleForm';
import { AppointmentRescheduleForm } from '../../AppointmentFinder/AppointmentRescheduleForm';
import { AppointmentStatusBadge } from '../../AppointmentStatusBadge';
import { AppointmentPatientName } from '../../CalendarBase/AppointmentPatientName';
import { APPOINTMENT_CANCELLATION_REASON_VALUE_SET } from '../../constants';
import { getMedicalRecordNumber } from '../../patients';
import { ServiceTypeDisplay } from '../../ServiceTypeDisplay';
import { partitionServiceTypes } from '../../serviceTypes';
import { Detail } from '../Detail';
import {
  EDIT_WINDOW_HOURS,
  formatWhen,
  isCancelable,
  isPastEditWindow,
  isReschedulable,
} from '../SchedulingWorkspace.utils';
import classes from './AppointmentDetails.module.css';
import { AppointmentDetailsForm } from './AppointmentDetailsForm';

export interface AppointmentCancelFormProps {
  readonly appointment: WithId<Appointment>;
  readonly onCancelled?: (appointment: WithId<Appointment>) => void | Promise<void>;
  /** Overrides the value set the cancellation reason is coded against. */
  readonly cancellationReasonValueSet?: string;
}

export interface AppointmentDetailsProps {
  /**
   * Allows users to override scheduling rules when rescheduling or reassigning
   * an appointment, including its length. The host controls access.
   */
  readonly canBypassSchedulingRules?: boolean;
  readonly appointment: WithId<Appointment>;
  readonly onCancelled?: (appointment: WithId<Appointment>) => void | Promise<void>;
  /** Called with what `$confirm` wrote: the appointment, now `booked`, and the Slots it holds. */
  readonly onConfirmed?: (confirmation: AppointmentWrite) => void | Promise<void>;
  /**
   * Called with what a move wrote, after the view has gone back to the details.
   *
   * The appointment shown is the one the host handed over, so a host keeping this
   * mounted hands over the moved one — from its own data, or from this callback.
   */
  readonly onRescheduled?: (reschedule: AppointmentReschedule) => void | Promise<void>;
  /**
   * Prototype. Called by the Reschedule button in place of opening the reschedule form here, for a
   * host that shows that form somewhere of its own.
   */
  readonly onReschedule?: () => void;
  /**
   * Called when the reschedule form's time search opens or closes, including when
   * picking an offered time closes it.
   *
   * The times render beside that form rather than under it, so a host showing this in a
   * drawer or a panel has to widen it to fit them — under the width they need they wrap,
   * and the times land below the form instead.
   *
   * Leaving the reschedule view reports the search closed whether or not it was open:
   * the form goes with the view, and so does the room it asked for.
   */
  readonly onToggleTimeFinder?: (open: boolean) => void;
  /** Overrides the value set the cancellation reason is coded against. */
  readonly cancellationReasonValueSet?: string;
  /** The ValueSet the procedure code field binds to. Defaults to the full CPT value set. */
  readonly procedureBinding?: string;
  /** The ValueSet the diagnosis code field binds to. Defaults to the full ICD-10-CM value set. */
  readonly diagnosisBinding?: string;
  /** See {@link AppointmentProposalFormProps.mrnSystem}. */
  readonly mrnSystem?: string;
  /** See {@link AppointmentDetailsFormProps.commentMaxLength}. */
  readonly commentMaxLength?: number;
  /** Called with the appointment as written, after the visit type's codes or the notes are saved. */
  readonly onUpdated?: (appointment: WithId<Appointment>) => void | Promise<void>;
}

export function AppointmentCancelForm(props: AppointmentCancelFormProps): JSX.Element {
  const { appointment, onCancelled, cancellationReasonValueSet } = props;
  const medplum = useMedplum();
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<unknown>();
  const [reason, setReason] = useState<CodeableConcept>();

  const cancel = useCallback(async (): Promise<void> => {
    if (!reason) {
      return;
    }
    setCancelling(true);
    setCancelError(undefined);
    try {
      const cancelled = await medplum.post<WithId<Appointment>>(
        medplum.fhirUrl('Appointment', appointment.id, '$cancel'),
        {
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'cancelationReason',
              valueCodeableConcept: reason,
            },
          ],
        } satisfies Parameters
      );

      // `$cancel` is a custom operation, so the MedplumClient cannot tell what it changed.
      // Announce changes to the Appointment so other UI can reflect this update.
      medplum.notifyResourceModified({
        resourceType: 'Appointment',
        operation: 'update',
        id: cancelled.id,
        resource: cancelled,
      });
      // The operation deleted the Slots the appointment was holding. Read off the
      // appointment as it stood before.
      for (const slot of appointment.slot ?? []) {
        const id = resolveId(slot);
        if (id) {
          medplum.notifyResourceModified({ resourceType: 'Slot', operation: 'delete', id });
        }
      }

      try {
        await onCancelled?.(cancelled);
      } catch (error) {
        console.error(error);
      }
    } catch (err: unknown) {
      setCancelError(err);
    } finally {
      setCancelling(false);
    }
  }, [appointment, medplum, onCancelled, reason]);

  return (
    <>
      {cancelError !== undefined && (
        <Alert color="red" title="Could not cancel this appointment">
          {normalizeErrorString(cancelError)}
        </Alert>
      )}
      <CodeableConceptInput
        name="cancelationReason"
        path="Appointment.cancelationReason"
        binding={cancellationReasonValueSet ?? APPOINTMENT_CANCELLATION_REASON_VALUE_SET}
        label="Cancellation reason"
        placeholder="Search reasons"
        maxValues={1}
        creatable={true}
        withHelpText={false}
        required
        onChange={setReason}
      />
      <Button color="red" loading={cancelling} disabled={!reason} onClick={cancel}>
        Confirm Cancellation
      </Button>
    </>
  );
}

/**
 * Shows a detail view of a single appointment
 *
 * Has sub-views for rescheduling and cancelling the appointment. One past its edit window
 * (see `isPastEditWindow`) is shown read-only, though a view already open can still finish.
 *
 * @param props - The React props
 * @param props.appointment - The Appointment resource to detail
 * @param props.cancellationReasonValueSet - The value set to offer cancellation reasons from,
 * in place of the default binding
 * @param props.onCancelled - A callback that can be invoked after a successful $cancel
 * @param props.onConfirmed - A callback that can be invoked after a successful $confirm
 * @param props.onRescheduled - A callback that can be invoked after a successful $reschedule
 * @param props.onUpdated - A callback that can be invoked after the editable details are saved
 * @param props.procedureBinding - The value set the procedure code field binds to
 * @param props.diagnosisBinding - The value set the diagnosis code field binds to
 * @param props.mrnSystem - The system a project issues medical record numbers under
 * @param props.commentMaxLength - The most characters the notes may be edited to hold
 * @param props.onToggleTimeFinder - A callback told when the reschedule form's time search
 * opens or closes, for a host that has to widen to fit it
 * @returns The details component
 */
export function AppointmentDetails(props: AppointmentDetailsProps): JSX.Element {
  const {
    appointment,
    onCancelled,
    onConfirmed,
    onToggleTimeFinder,
    onRescheduled,
    onReschedule,
    onUpdated,
    procedureBinding,
    diagnosisBinding,
    mrnSystem,
    commentMaxLength,
  } = props;
  const patient = getPatientParticipant(appointment)?.actor;
  const patientResource = useResource(patient);
  const [editing, setEditing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [rescheduling, setRescheduling] = useState(false);
  const medplum = useMedplum();
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState<unknown>();

  const innerOnCancelled = useCallback(
    (appointment: WithId<Appointment>) => {
      setCancelling(false);
      return onCancelled?.(appointment);
    },
    [setCancelling, onCancelled]
  );

  const confirm = useCallback(async (): Promise<void> => {
    setConfirming(true);
    setConfirmError(undefined);
    try {
      const confirmation = readAppointmentWrite(
        await medplum.post<Bundle<WithId<Appointment> | WithId<Slot>>>(
          medplum.fhirUrl('Appointment', appointment.id, '$confirm'),
          { resourceType: 'Parameters' } satisfies Parameters
        ),
        '$confirm'
      );

      // `$confirm` is a custom operation, so the MedplumClient cannot tell what it changed:
      // the appointment was booked, and the Slots it holds firmed up from `busy-tentative`.
      for (const resource of [...confirmation.appointments, ...confirmation.slots]) {
        medplum.notifyResourceModified({
          resourceType: resource.resourceType,
          operation: 'update',
          id: resource.id,
          resource,
        });
      }

      try {
        await onConfirmed?.(confirmation);
      } catch (error) {
        console.error(error);
      }
    } catch (err: unknown) {
      setConfirmError(err);
    } finally {
      setConfirming(false);
    }
  }, [appointment.id, medplum, onConfirmed]);

  function stopRescheduling(): void {
    setRescheduling(false);
    // The form is going, and with it any times it had open beside itself.
    onToggleTimeFinder?.(false);
  }

  function finishRescheduling(reschedule: AppointmentReschedule): void | Promise<void> {
    // Back to the details, which are read off the appointment the host hands over: the
    // one just written, once whatever is watching the appointment has caught up.
    stopRescheduling();
    return onRescheduled?.(reschedule);
  }

  const cancelable = isCancelable(appointment);
  const locked = isPastEditWindow(appointment);
  const reschedulable = isReschedulable(appointment);
  const externalUrl = getExternalUrl(appointment);
  const { visitType, procedures } = partitionServiceTypes(appointment);
  const medicalNecessity = getExtensionValue(appointment, SchedulingMedicalNecessityURI);
  const site = getAppointmentSite(appointment);
  const { primary, providers, rooms, devices, others } = partitionActors(appointment);
  const mrn = patientResource?.resourceType === 'Patient' && getMedicalRecordNumber(patientResource, mrnSystem);

  const summary = (
    <>
      <Detail label="Status" value={<AppointmentStatusBadge status={appointment.status} />} />
      <Detail label="Patient" value={patient && <AppointmentPatientName appointment={appointment} />} />
      <Detail label="MRN" value={mrn} />
      <Detail label="When" value={formatWhen(appointment)} />
      <Detail label="Repeats" value={formatSeries(appointment)} />
      <Detail label="Visit type" value={visitType && <ServiceTypeDisplay appointment={appointment} />} />
      <Detail label="Primary provider" value={primary && <ResourceName value={primary} link={false} inherit />} />
      <Detail label={primary ? 'Other providers' : 'Providers'} value={listActors(providers)} />
      <Detail label="Rooms" value={listActors(rooms)} />
      <Detail label="Devices" value={listActors(devices)} />
      <Detail label="With" value={listActors(others)} />
      <Detail label="Service facility" value={site && <ResourceName value={site} link={false} inherit />} />
      {!editing && <Detail label="Notes" value={appointment.comment} />}
      <Detail label="Cancellation reason" value={formatCodeableConcept(appointment.cancelationReason) || undefined} />
    </>
  );
  const codes = (
    <>
      <Detail label="Procedure codes" value={procedures.map((concept) => formatCodeableConcept(concept)).join(', ')} />
      <Detail
        label="Diagnosis codes"
        value={appointment.reasonCode?.map((concept) => formatCodeableConcept(concept)).join(', ')}
      />
      <Detail
        label="Medical necessity"
        value={typeof medicalNecessity === 'boolean' && (medicalNecessity ? 'Confirmed' : 'Not confirmed')}
      />
    </>
  );

  // The whole visit stays in view above the cancellation, to check it is the one to call off.
  // The cancellation takes the foot, where Cancel Appointment was pressed.
  if (cancelling) {
    return (
      <Stack gap="sm" className={classes.details}>
        <Title order={5}>Cancel this appointment</Title>
        {summary}
        {codes}
        <Stack gap="sm" className={classes.actions}>
          <Divider />
          <AppointmentCancelForm
            appointment={appointment}
            onCancelled={innerOnCancelled}
            cancellationReasonValueSet={props.cancellationReasonValueSet}
          />
          <Button variant="default" onClick={() => setCancelling(false)}>
            Back to Appointment Details
          </Button>
        </Stack>
      </Stack>
    );
  }

  if (rescheduling) {
    return (
      <Stack gap="sm" className={`${classes.details} ${classes.rescheduling}`}>
        <Title order={5}>Reschedule appointment</Title>
        <AppointmentRescheduleForm
          appointment={appointment}
          onToggleTimeFinder={onToggleTimeFinder}
          onRescheduled={finishRescheduling}
          canBypassSchedulingRules={props.canBypassSchedulingRules}
        >
          <Button variant="default" onClick={stopRescheduling}>
            Back to Appointment Details
          </Button>
        </AppointmentRescheduleForm>
      </Stack>
    );
  }

  // What can be done to the visit sits at the foot of the pane.
  return (
    <Stack gap="sm" className={classes.details}>
      {editing && <Title order={5}>Edit appointment</Title>}
      {summary}
      {editing ? (
        <AppointmentDetailsForm
          appointment={appointment}
          procedureBinding={procedureBinding}
          diagnosisBinding={diagnosisBinding}
          commentMaxLength={commentMaxLength}
          onUpdated={(updated) => {
            setEditing(false);
            return onUpdated?.(updated);
          }}
        >
          <Button variant="default" onClick={() => setEditing(false)}>
            Back to Appointment Details
          </Button>
        </AppointmentDetailsForm>
      ) : (
        codes
      )}
      {!editing && (
        <Stack gap="sm" className={classes.actions}>
          <Divider />
          {/* `$confirm` also accepts `proposed`, but only what `$hold` left `pending` is offered. */}
          {!locked && appointment.status === 'pending' && (
            <>
              {confirmError !== undefined && (
                <Alert color="red" title="Could not confirm this appointment">
                  {normalizeErrorString(confirmError)}
                </Alert>
              )}
              <Button loading={confirming} leftSection={<IconCalendarCheck size={16} stroke={1.8} />} onClick={confirm}>
                Confirm
              </Button>
            </>
          )}
          {externalUrl && (
            <Button
              component="a"
              href={externalUrl}
              rel="noreferrer"
              variant="outline"
              rightSection={<IconExternalLink size={16} stroke={1.8} />}
            >
              View details
            </Button>
          )}
          {locked ? (
            <Text size="sm" c="dimmed">
              {`Appointments that ended more than ${EDIT_WINDOW_HOURS} hours ago can't be changed.`}
            </Text>
          ) : (
            <>
              <Button variant="outline" onClick={() => setEditing(true)}>
                Edit
              </Button>
              {reschedulable && (
                <Button
                  variant="outline"
                  leftSection={<IconCalendarEvent size={16} stroke={1.8} />}
                  onClick={onReschedule ?? (() => setRescheduling(true))}
                >
                  Reschedule
                </Button>
              )}
              {cancelable && (
                <Button
                  variant="outline"
                  color="red"
                  leftSection={<IconCalendarCancel size={16} stroke={1.8} />}
                  onClick={() => setCancelling(true)}
                >
                  Cancel Appointment
                </Button>
              )}
            </>
          )}
        </Stack>
      )}
    </Stack>
  );
}

/**
 * Sorts who the visit is held on into its primary provider, its other providers, its rooms
 * and devices, and anything else.
 * @param appointment - The appointment being described.
 * @returns The primary provider when one is marked, and the rest in the order the appointment lists them.
 */
function partitionActors(appointment: Appointment): {
  primary?: Reference;
  providers: Reference[];
  rooms: Reference[];
  devices: Reference[];
  others: Reference[];
} {
  const marked = getPrimaryProvider(appointment);
  const primary = marked?.reference ? marked : undefined;
  const providers: Reference[] = [];
  const rooms: Reference[] = [];
  const devices: Reference[] = [];
  const others: Reference[] = [];
  for (const actor of getNonPatientActors(appointment)) {
    if (primary && actor.reference === primary.reference) {
      continue;
    }
    switch (actor.reference?.split('/')[0]) {
      case 'Practitioner':
      case 'PractitionerRole':
        providers.push(actor);
        break;
      case 'Location':
        rooms.push(actor);
        break;
      case 'Device':
        devices.push(actor);
        break;
      default:
        others.push(actor);
    }
  }
  return { primary, providers, rooms, devices, others };
}

function listActors(actors: Reference[]): JSX.Element[] | undefined {
  if (actors.length === 0) {
    return undefined;
  }
  return actors.map((actor, index) => (
    <Fragment key={actor.reference ?? `actor-${index}`}>
      {index > 0 && ', '}
      <ResourceName value={actor} link={false} inherit />
    </Fragment>
  ));
}

/**
 * Reads the link to this visit in an external system.
 * @param appointment - The appointment being described.
 * @returns The link, or undefined when there is none or it is not `https`.
 */
function getExternalUrl(appointment: Appointment): string | undefined {
  const value = getExtensionValue(appointment, SchedulingExternalUrlURI);
  if (typeof value !== 'string' || !URL.canParse(value)) {
    return undefined;
  }
  return new URL(value).protocol === 'https:' ? value : undefined;
}

/**
 * Says where the visit falls in a recurring series, for one `$book` wrote as part of one.
 * @param appointment - The appointment being described.
 * @returns Its place in the series, or undefined for a visit that does not repeat.
 */
function formatSeries(appointment: Appointment): string | undefined {
  const position = getExtension(appointment, RecurrenceIdExtensionURI)?.valuePositiveInt;
  if (position === undefined) {
    return undefined;
  }
  // Only the first occurrence keeps the template, so only it says how many there are.
  const count = getExtension(appointment, RecurrenceTemplateExtensionURI, 'occurrenceCount')?.valuePositiveInt;
  return count ? `Weekly · visit ${position} of ${count}` : `Weekly · visit ${position}`;
}
