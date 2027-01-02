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
  getStatus,
  isGone,
  isNotFound,
  normalizeErrorString,
  OperationOutcomeError,
  RecurrenceIdExtensionURI,
  RecurrenceTemplateExtensionURI,
  resolveId,
  SchedulingExternalUrlURI,
  SchedulingMedicalNecessityURI,
} from '@medplum/core';
import type {
  Appointment,
  Bundle,
  CodeableConcept,
  Parameters,
  ParametersParameter,
  Reference,
  Slot,
} from '@medplum/fhirtypes';
import { CodeableConceptInput, ResourceName } from '@medplum/react';
import { useMedplum, useResource } from '@medplum/react-hooks';
import { IconCalendarCancel, IconCalendarCheck, IconCalendarEvent, IconExternalLink } from '@tabler/icons-react';
import type { JSX } from 'react';
import { Fragment, useCallback, useState } from 'react';
import { getNonPatientActors, getPatientParticipant } from '../../actors';
import type { AppointmentWrite } from '../../AppointmentFinder/AppointmentFinder.writes';
import { readAppointmentWrite } from '../../AppointmentFinder/AppointmentFinder.writes';
import { AppointmentNotesInput } from '../../AppointmentFinder/AppointmentNotesInput';
import { AppointmentStatusBadge } from '../../AppointmentStatusBadge';
import { AppointmentPatientName } from '../../CalendarBase/AppointmentPatientName';
import { APPOINTMENT_CANCELLATION_REASON_VALUE_SET } from '../../constants';
import { getMedicalRecordNumber } from '../../patients';
import { ServiceTypeDisplay } from '../../ServiceTypeDisplay';
import { partitionServiceTypes } from '../../serviceTypes';
import { VersionConflictAlert } from '../../VersionConflictAlert';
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
  /**
   * See {@link AppointmentProposalFormProps.commentMaxLength}. Notes already longer than this
   * hold up the cancellation only once they are edited.
   */
  readonly commentMaxLength?: number;
  /** Called once a reload has discarded the cancellation, after `$cancel` refused a stale version. */
  readonly onReloaded: () => void;
}

export interface AppointmentDetailsProps {
  readonly appointment: WithId<Appointment>;
  readonly onCancelled?: (appointment: WithId<Appointment>) => void | Promise<void>;
  /** Called with what `$confirm` wrote: the appointment, now `booked`, and the Slots it holds. */
  readonly onConfirmed?: (confirmation: AppointmentWrite) => void | Promise<void>;
  /** Called when Reschedule is pressed, for the host to open the form that moves the visit. Without it, none is offered. */
  readonly onReschedule?: () => void;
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
  const { appointment, onCancelled, cancellationReasonValueSet, commentMaxLength, onReloaded } = props;
  const medplum = useMedplum();
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<unknown>();
  const [reloading, setReloading] = useState(false);
  const [reason, setReason] = useState<CodeableConcept>();
  const [comment, setComment] = useState(appointment.comment ?? '');
  // The notes were filled from this version, so the cancellation must not land on a newer one.
  const [openedVersionId] = useState(appointment.meta?.versionId);

  const trimmedComment = comment.trim();
  const commentEdited = trimmedComment !== (appointment.comment ?? '');
  const commentTooLong = commentEdited && commentMaxLength !== undefined && trimmedComment.length > commentMaxLength;

  async function cancel(): Promise<void> {
    if (!reason || commentTooLong) {
      return;
    }
    setCancelling(true);
    setCancelError(undefined);
    try {
      const parameter: ParametersParameter[] = [{ name: 'cancelationReason', valueCodeableConcept: reason }];
      if (commentEdited) {
        // FHIR has no empty strings, so cleared notes are removed rather than sent blank.
        parameter.push(
          trimmedComment ? { name: 'comment', valueString: trimmedComment } : { name: 'remove', valueCode: 'comment' }
        );
      }
      const cancelled = await medplum.post<WithId<Appointment>>(
        medplum.fhirUrl('Appointment', appointment.id, '$cancel'),
        { resourceType: 'Parameters', parameter } satisfies Parameters,
        undefined,
        openedVersionId ? { headers: { 'If-Match': `W/"${openedVersionId}"` } } : undefined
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
  }

  // Puts the appointment as the server now holds it into the workspace, discarding the cancellation.
  async function reload(): Promise<void> {
    setReloading(true);
    try {
      const latest = await medplum.readResource('Appointment', appointment.id, { cache: 'no-cache' });
      medplum.notifyResourceModified({
        resourceType: 'Appointment',
        operation: 'update',
        id: latest.id,
        resource: latest,
      });
      onReloaded();
    } catch (error) {
      if (error instanceof OperationOutcomeError && (isNotFound(error.outcome) || isGone(error.outcome))) {
        medplum.notifyResourceModified({ resourceType: 'Appointment', operation: 'delete', id: appointment.id });
        return;
      }
      setCancelError(error);
    } finally {
      setReloading(false);
    }
  }

  const conflict = cancelError instanceof OperationOutcomeError && getStatus(cancelError.outcome) === 412;

  return (
    <>
      {conflict && <VersionConflictAlert subject="This appointment" reloading={reloading} onReload={reload} />}
      {cancelError !== undefined && !conflict && (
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
        creatable={false}
        withHelpText={false}
        required
        onChange={setReason}
      />
      <AppointmentNotesInput value={comment} maxLength={commentMaxLength} onChange={setComment} />
      <Button color="red" loading={cancelling} disabled={!reason || commentTooLong || conflict} onClick={cancel}>
        Confirm Cancellation
      </Button>
    </>
  );
}

/**
 * Shows a detail view of a single appointment
 *
 * Has a sub-view for cancelling the appointment. One past its edit window (see
 * `isPastEditWindow`) is shown read-only, though a cancellation already open can still finish.
 *
 * @param props - The React props
 * @param props.appointment - The Appointment resource to detail
 * @param props.cancellationReasonValueSet - The value set to offer cancellation reasons from,
 * in place of the default binding
 * @param props.onCancelled - A callback that can be invoked after a successful $cancel
 * @param props.onConfirmed - A callback that can be invoked after a successful $confirm
 * @param props.onReschedule - A callback that can be invoked when Reschedule is pressed
 * @param props.onUpdated - A callback that can be invoked after the editable details are saved
 * @param props.procedureBinding - The value set the procedure code field binds to
 * @param props.diagnosisBinding - The value set the diagnosis code field binds to
 * @param props.mrnSystem - The system a project issues medical record numbers under
 * @param props.commentMaxLength - The most characters the notes may be edited to hold
 * @returns The details component
 */
export function AppointmentDetails(props: AppointmentDetailsProps): JSX.Element {
  const {
    appointment,
    onCancelled,
    onConfirmed,
    onReschedule,
    onUpdated,
    procedureBinding,
    diagnosisBinding,
    mrnSystem,
    commentMaxLength,
  } = props;
  const patient = getPatientParticipant(appointment)?.actor;
  const [patientResource] = useResource(patient);
  const [editing, setEditing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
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
      {!editing && !cancelling && <Detail label="Notes" value={appointment.comment} />}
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
            commentMaxLength={commentMaxLength}
            onReloaded={() => setCancelling(false)}
          />
          <Button variant="default" onClick={() => setCancelling(false)}>
            Back to Appointment Details
          </Button>
        </Stack>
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
          onCancel={() => setEditing(false)}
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
              {reschedulable && onReschedule && (
                <Button
                  variant="outline"
                  leftSection={<IconCalendarEvent size={16} stroke={1.8} />}
                  onClick={onReschedule}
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
