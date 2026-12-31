// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Notifications, notifications } from '@mantine/notifications';
import type { WithId } from '@medplum/core';
import { createReference } from '@medplum/core';
import type { Encounter, Patient, Practitioner, Task } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render } from '../../test-utils/render';
import { EncountersPage } from './EncountersPage';

const QUERY = '?_count=20&_fields=_lastUpdated,period,status,serviceType&_sort=-_lastUpdated';

describe('EncountersPage', () => {
  let medplum: MockClient;
  let patient: WithId<Patient>;
  let practitioner: WithId<Practitioner>;

  beforeEach(async () => {
    medplum = new MockClient();
    patient = await medplum.createResource({
      resourceType: 'Patient',
      name: [{ given: ['Jane'], family: 'Doe' }],
    });
    practitioner = await medplum.createResource({
      resourceType: 'Practitioner',
      name: [{ given: ['Gregory'], family: 'House' }],
    });
    vi.clearAllMocks();
    notifications.clean();
    notifications.cleanQueue();
  });

  async function createVisit(subject: WithId<Patient>, props?: Partial<Encounter>): Promise<WithId<Encounter>> {
    return medplum.createResource<Encounter>({
      resourceType: 'Encounter',
      status: 'in-progress',
      class: { code: 'AMB', display: 'Ambulatory' },
      type: [{ text: 'Office Visit' }],
      period: { start: '2026-08-10T09:00:00Z' },
      subject: createReference(subject),
      participant: [{ individual: createReference(practitioner) }],
      ...props,
    });
  }

  function renderAt(path: string): ReturnType<typeof render> {
    return render(
      <MemoryRouter initialEntries={[path]}>
        <MedplumProvider medplum={medplum}>
          <Notifications />
          <Routes>
            <Route path="/Patient/:patientId/Encounter" element={<EncountersPage />} />
            <Route path="/Patient/:patientId/Encounter/:encounterId/Task?/:taskId?" element={<EncountersPage />} />
          </Routes>
        </MedplumProvider>
      </MemoryRouter>
    );
  }

  function setup(encounterId?: string): ReturnType<typeof render> {
    const path = encounterId
      ? `/Patient/${patient.id}/Encounter/${encounterId}${QUERY}`
      : `/Patient/${patient.id}/Encounter${QUERY}`;
    return renderAt(path);
  }

  test('Lists the patient encounters with type, status, and practitioner', async () => {
    await createVisit(patient);
    setup();

    expect(await screen.findByText('Office Visit')).toBeInTheDocument();
    expect(screen.getByText('In Progress')).toBeInTheDocument();
    expect(await screen.findByText('Gregory House')).toBeInTheDocument();
  });

  test('Excludes encounters of other patients', async () => {
    const other: WithId<Patient> = await medplum.createResource({
      resourceType: 'Patient',
      name: [{ given: ['John'], family: 'Smith' }],
    });
    await createVisit(patient, { type: [{ text: 'Office Visit' }] });
    await createVisit(other, { type: [{ text: 'Telehealth Visit' }] });
    setup();

    expect(await screen.findByText('Office Visit')).toBeInTheDocument();
    expect(screen.queryByText('Telehealth Visit')).not.toBeInTheDocument();
  });

  test('Shows the encounter chart as the detail pane for the selected encounter', async () => {
    const encounter = await createVisit(patient);
    setup(encounter.id);

    expect(await screen.findByText('Notes & Tasks')).toBeInTheDocument();
    expect(screen.getByText('Billing & Details')).toBeInTheDocument();
  });

  test('Auto-selects the first encounter and opens its chart', async () => {
    await createVisit(patient);
    setup();

    expect(await screen.findByText('Notes & Tasks')).toBeInTheDocument();
  });

  test('Upcoming lists every visit that is not finished', async () => {
    await createVisit(patient, { type: [{ text: 'Planned Visit' }], status: 'planned' });
    await createVisit(patient, { type: [{ text: 'Past Visit' }], status: 'finished' });
    setup();

    expect(await screen.findByRole('tab', { name: 'Upcoming', selected: true })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: /Planned Visit/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Past Visit/ })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Finished' })).toHaveAttribute(
      'href',
      `/Patient/${patient.id}/Encounter?status=finished`
    );
  });

  test('Filters Upcoming by status, then clears the filter', async () => {
    const user = userEvent.setup();
    await createVisit(patient, { type: [{ text: 'Planned Visit' }], status: 'planned' });
    await createVisit(patient, { type: [{ text: 'Current Visit' }], status: 'in-progress' });
    setup();
    expect(await screen.findByRole('link', { name: /Current Visit/ })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Filter visits' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Planned' }));

    // The list reloads after the filter changes, so wait for the filtered rows rather than the old row leaving. Rows
    // are matched as links, since the selected visit's name also shows in its chart.
    await waitFor(() => {
      expect(screen.getByRole('link', { name: /Planned Visit/ })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /Current Visit/ })).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Filter visits' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Clear All Filters' }));

    expect(await screen.findByRole('link', { name: /Current Visit/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Planned Visit/ })).toBeInTheDocument();
  });

  test('Finished lists only finished visits', async () => {
    await createVisit(patient, { type: [{ text: 'Planned Visit' }], status: 'planned' });
    await createVisit(patient, { type: [{ text: 'Past Visit' }], status: 'finished' });
    renderAt(`/Patient/${patient.id}/Encounter?status=finished`);

    expect(await screen.findByRole('tab', { name: 'Finished', selected: true })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: /Past Visit/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Planned Visit/ })).not.toBeInTheDocument();
  });

  test('Shows the empty state when the patient has no encounters', async () => {
    setup();

    expect(await screen.findByText('No visits.')).toBeInTheDocument();
  });

  test('Keeps the task modal open through the search-normalization redirect', async () => {
    const encounter = await createVisit(patient);
    const task = await medplum.createResource<Task>({
      resourceType: 'Task',
      status: 'in-progress',
      intent: 'order',
      code: { text: 'Review Labs' },
      for: createReference(patient),
      encounter: createReference(encounter),
    });
    // No query string, mimicking a relative navigation from the task panel.
    renderAt(`/Patient/${patient.id}/Encounter/${encounter.id}/Task/${task.id}`);

    // The modal title renders the task code as a heading.
    expect(await screen.findByRole('heading', { name: 'Review Labs' })).toBeInTheDocument();
    // Wait for the list to load after the redirect pins the normalized query.
    // 'Office Visit' appears in both the list row and the chart header.
    expect((await screen.findAllByText('Office Visit')).length).toBeGreaterThan(0);
    expect(screen.getByRole('heading', { name: 'Review Labs' })).toBeInTheDocument();
  });

  test('Reflects a task saved in the modal on the chart task list', async () => {
    const user = userEvent.setup();
    const encounter = await createVisit(patient);
    const task = await medplum.createResource<Task>({
      resourceType: 'Task',
      status: 'in-progress',
      intent: 'order',
      code: { text: 'Review Labs' },
      for: createReference(patient),
      encounter: createReference(encounter),
    });
    vi.spyOn(medplum, 'updateResource').mockResolvedValue({ ...task, status: 'completed' });
    renderAt(`/Patient/${patient.id}/Encounter/${encounter.id}/Task/${task.id}`);

    expect(await screen.findByRole('heading', { name: 'Review Labs' })).toBeInTheDocument();
    expect(screen.queryByText('Completed')).not.toBeInTheDocument();

    await user.click(await screen.findByText('Save Changes'));

    // The modal closes and the chart's task badge shows the saved status.
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Review Labs' })).not.toBeInTheDocument();
    });
    expect(await screen.findByText('Completed')).toBeInTheDocument();
  });

  test('Reflects a status change from the chart on the list row', async () => {
    const user = userEvent.setup();
    const encounter = await createVisit(patient);
    setup(encounter.id);

    // Status renders on both the list row badge and the chart header button.
    expect(await screen.findByRole('button', { name: 'In Progress' })).toBeInTheDocument();
    expect(screen.getAllByText('In Progress')).toHaveLength(2);

    await user.click(screen.getByRole('button', { name: 'In Progress' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Finished' }));

    // The chart header and the refreshed list row both show the new status.
    await waitFor(() => {
      expect(screen.getAllByText('Finished')).toHaveLength(2);
    });
    expect(screen.queryByText('In Progress')).not.toBeInTheDocument();
  });
});
