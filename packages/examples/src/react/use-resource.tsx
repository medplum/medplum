// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Alert, Button, Loader, Text } from '@mantine/core';
import { showNotification } from '@mantine/notifications';
import { getDisplayString, isGone, isNotFound, isOk, normalizeErrorString } from '@medplum/core';
import type { Encounter, Patient, Practitioner, Reference, Task } from '@medplum/fhirtypes';
import { OperationOutcomeAlert, ResourceTable } from '@medplum/react';
import { useResource } from '@medplum/react-hooks';
import type { JSX } from 'react';
import { useEffect } from 'react';

// start-block basic
export function PatientDetails({ patient }: { patient: Reference<Patient> }): JSX.Element | null {
  const [resource, { loading, outcome }] = useResource(patient);

  if (loading) {
    return <Loader />;
  }
  if (outcome && !isOk(outcome)) {
    return <OperationOutcomeAlert outcome={outcome} />;
  }
  if (!resource) {
    return null;
  }
  return <ResourceTable value={resource} />;
}
// end-block basic

// start-block optional
export function TaskOwner({ task }: { task: Task }): JSX.Element {
  const [owner, { loading }] = useResource(task.owner);

  if (!task.owner) {
    return <Text c="dimmed">Unassigned</Text>;
  }
  if (owner) {
    return <Text>{getDisplayString(owner)}</Text>;
  }
  // The reference's display is a copy saved with the Task: use it while loading, or if the read failed
  return <Text c="dimmed">{task.owner.display ?? (loading ? 'Loading...' : 'Unknown owner')}</Text>;
}
// end-block optional

// start-block notFound
export function PractitionerName({ practitioner }: { practitioner: Reference<Practitioner> }): JSX.Element {
  const [resource, { loading, outcome }] = useResource(practitioner);

  if (loading) {
    return <Loader size="xs" />;
  }
  if (outcome && (isNotFound(outcome) || isGone(outcome))) {
    return <Text c="dimmed">Practitioner no longer available</Text>;
  }
  if (outcome && !isOk(outcome)) {
    return <Alert color="red">{normalizeErrorString(outcome)}</Alert>;
  }
  return <Text>{resource ? getDisplayString(resource) : 'Unknown'}</Text>;
}
// end-block notFound

// start-block combined
interface StartVisitButtonProps {
  readonly patient: Reference<Patient>;
  readonly encounter: Reference<Encounter>;
  readonly onStart: (patient: Patient, encounter: Encounter) => void;
}

export function StartVisitButton(props: StartVisitButtonProps): JSX.Element {
  const [patient, { loading: patientLoading }] = useResource(props.patient);
  const [encounter, { loading: encounterLoading }] = useResource(props.encounter);

  return (
    <Button
      loading={patientLoading || encounterLoading}
      disabled={!patient || !encounter}
      onClick={() => patient && encounter && props.onStart(patient, encounter)}
    >
      Start visit
    </Button>
  );
}
// end-block combined

// start-block sideEffect
export function useTaskWithErrorNotification(task: Reference<Task>): Task | undefined {
  const [resource, { outcome }] = useResource(task);

  useEffect(() => {
    if (outcome && !isOk(outcome)) {
      showNotification({ color: 'red', title: 'Unable to load task', message: normalizeErrorString(outcome) });
    }
  }, [outcome]);

  return resource;
}
// end-block sideEffect
