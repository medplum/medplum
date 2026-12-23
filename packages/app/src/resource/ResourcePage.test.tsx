// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { getReferenceString, gone, OperationOutcomeError } from '@medplum/core';
import type { Bot, Practitioner, Questionnaire, Subscription, ValueSet } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { act, fireEvent, renderAppRoutes, screen, userEvent } from '../test-utils/render';

describe('ResourcePage', () => {
  async function setup(url: string, medplum = new MockClient()): Promise<void> {
    await act(async () => {
      renderAppRoutes(medplum, url);
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(async () => {
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    vi.useRealTimers();
  });

  test('Not found', async () => {
    await setup('/Practitioner/not-found');
    expect(await screen.findByText('Not found')).toBeInTheDocument();
    expect(screen.getByText('Not found')).toBeInTheDocument();
  });

  test('Restore deleted resource', async () => {
    const medplum = new MockClient();
    const practitioner = await medplum.createResource<Practitioner>({ resourceType: 'Practitioner' });
    medplum.invalidateAll();
    vi.spyOn(medplum, 'readReference').mockRejectedValue(new OperationOutcomeError(gone));
    await setup(`/Practitioner/${practitioner.id}/details`, medplum);
    expect(await screen.findByText('Deleted')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByText('Restore'));
    });

    expect(await screen.findByText('Success')).toBeInTheDocument();
    expect(screen.queryByText('Deleted')).not.toBeInTheDocument();
  });

  test('Details tab renders', async () => {
    await setup('/Practitioner/124/details');
    expect((await screen.findAllByText('Name'))[0]).toBeInTheDocument();
    expect(screen.getByText('Gender')).toBeInTheDocument();
  });

  test('Delete button confirm', async () => {
    // Create a practitioner that we can delete
    const medplum = new MockClient();
    const practitioner = await medplum.createResource<Practitioner>({
      resourceType: 'Practitioner',
    });

    await setup(`/Practitioner/${practitioner.id}/delete`, medplum);
    expect(await screen.findByText('Delete')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByText('Delete'));
    });

    try {
      await medplum.readResource('Practitioner', practitioner.id);
      expect.fail('Should have thrown');
    } catch (err) {
      const outcome = (err as OperationOutcomeError).outcome;
      expect(outcome.id).toEqual('not-found');
    }
  });

  test('History tab renders', async () => {
    await setup('/Practitioner/124/history');
    expect(await screen.findByText('History')).toBeInTheDocument();
  });

  test('Blame tab renders', async () => {
    await setup('/Practitioner/124/blame');
    expect(await screen.findByText('Blame')).toBeInTheDocument();
  });

  test('Patient timeline', async () => {
    await setup('/Patient/123/timeline');
    expect(await screen.findByText('Timeline')).toBeInTheDocument();

    // Expect identifiers
    expect(screen.getByText('abc')).toBeInTheDocument();
    expect(screen.getByText('def')).toBeInTheDocument();
    expect(screen.getByText('456')).toBeInTheDocument();
  });

  test('Encounter timeline', async () => {
    await setup('/Encounter/123/timeline');
    expect(await screen.findByText('Timeline')).toBeInTheDocument();
  });

  test('Questionnaire preview tab appears', async () => {
    await setup('/Questionnaire/123');
    expect(await screen.findByText('Preview')).toBeInTheDocument();
  });

  test('ValueSet preview tab appears', async () => {
    const medplum = new MockClient();
    const valueSet = await medplum.createResource<ValueSet>({
      resourceType: 'ValueSet',
      status: 'active',
      url: 'http://example.com/valueset/test',
    });

    await setup(`/ValueSet/${valueSet.id}`, medplum);
    expect(await screen.findByText('Preview')).toBeInTheDocument();
  });

  test('Questionnaire bots -- create only (default)', async () => {
    const medplum = new MockClient();
    const bot = await medplum.createResource<Bot>({
      resourceType: 'Bot',
      name: 'Test Bot',
    });
    expect(bot.id).toBeDefined();

    await setup('/Questionnaire/123/bots', medplum);
    expect(await screen.findByText('Connect to bot')).toBeInTheDocument();

    const createResourceSpy = vi.spyOn(medplum, 'createResource');

    // Select "Test Bot" in the bot input field

    const input = screen.getByRole('searchbox');

    // Enter "Test"
    await act(async () => {
      fireEvent.change(input, { target: { value: 'Test' } });
    });

    // Wait for the drop down
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    // Press the down arrow
    await act(async () => {
      fireEvent.keyDown(input, { key: 'ArrowDown', code: 'ArrowDown' });
    });

    // Press "Enter"
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    });

    // Click on "Connect"
    await act(async () => {
      fireEvent.click(screen.getByText('Connect'));
    });

    // Bot subscription should now be listed
    expect(
      screen.getByText(
        'Criteria: QuestionnaireResponse?questionnaire=https://example.com/example-questionnaire,Questionnaire/123'
      )
    ).toBeInTheDocument();

    // Should have created a subscription with the `subscription-supported-interaction` extension value of `create`
    expect(createResourceSpy).toHaveBeenLastCalledWith({
      resourceType: 'Subscription',
      status: 'active',
      reason: 'Connect bot Test Bot to questionnaire responses',
      criteria: 'QuestionnaireResponse?questionnaire=https://example.com/example-questionnaire,Questionnaire/123',
      channel: {
        type: 'rest-hook',
        endpoint: 'Bot/123',
      },
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/subscription-supported-interaction',
          valueCode: 'create',
        },
      ],
    });

    // Wait for the drop down
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    // Wait for the drop down
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
  });

  test('Questionnaire bots -- all interactions', async () => {
    const user = userEvent.setup();
    const medplum = new MockClient();
    const bot = await medplum.createResource<Bot>({
      resourceType: 'Bot',
      name: 'Test Bot',
    });
    expect(bot.id).toBeDefined();

    await setup('/Questionnaire/123/bots', medplum);
    expect(await screen.findByText('Connect to bot')).toBeInTheDocument();

    const createResourceSpy = vi.spyOn(medplum, 'createResource');

    // Select "Test Bot" in the bot input field

    const input = screen.getByRole('searchbox');

    // Now let's create a subscription without any extension (fires for all interactions)
    // Select "Test Bot" in the bot input field

    // Enter "Test"
    await act(async () => {
      fireEvent.change(input, { target: { value: 'Test' } });
    });

    // Wait for the drop down
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    // Press the down arrow
    await act(async () => {
      fireEvent.keyDown(input, { key: 'ArrowDown', code: 'ArrowDown' });
    });

    // Press "Enter"
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    });

    const interactionDropdown = screen.getByRole<HTMLSelectElement>('combobox', {
      name: /subscription trigger event/i,
    });

    // We have to disable fake timers for the `selectOptions` to work
    vi.useRealTimers();

    await act(async () => {
      // Find the dropdown for interaction trigger
      await user.selectOptions(interactionDropdown, ['All Interactions']);
    });

    vi.useFakeTimers({ shouldAdvanceTime: true });

    // Click on "Connect"
    await act(async () => {
      fireEvent.click(screen.getByText('Connect'));
    });

    // Bot subscription should now be listed, #2 in the list
    expect(
      screen.getByText(
        'Criteria: QuestionnaireResponse?questionnaire=https://example.com/example-questionnaire,Questionnaire/123'
      )
    ).toBeInTheDocument();

    // Should have created a subscription with the `subscription-supported-interaction` extension value of `create`
    expect(createResourceSpy).toHaveBeenLastCalledWith({
      resourceType: 'Subscription',
      status: 'active',
      reason: 'Connect bot Test Bot to questionnaire responses',
      criteria: 'QuestionnaireResponse?questionnaire=https://example.com/example-questionnaire,Questionnaire/123',
      channel: {
        type: 'rest-hook',
        endpoint: 'Bot/123',
      },
    });
  });

  test('Questionnaire bots -- Subscription only has canonical URL and no reference', async () => {
    const medplum = new MockClient();
    const bot = await medplum.createResource<Bot>({
      resourceType: 'Bot',
      name: 'Test Bot',
    });
    expect(bot.id).toBeDefined();

    const questionnaire = await medplum.createResource<Questionnaire>({
      resourceType: 'Questionnaire',
      url: 'https://example.com/another-example-questionnaire',
      status: 'active',
    });

    const subscription = await medplum.createResource<Subscription>({
      resourceType: 'Subscription',
      status: 'active',
      criteria: `QuestionnaireResponse?questionnaire=${questionnaire.url}`,
      reason: 'Test Questionnaire subscription without Questionnaire reference in criteria',
      channel: {
        type: 'rest-hook',
        endpoint: getReferenceString(bot),
      },
    });
    expect(subscription).toBeDefined();

    await setup(`/Questionnaire/${questionnaire.id}/bots`, medplum);

    // Bot subscription should now be listed
    expect(
      screen.getByText(
        'Criteria: QuestionnaireResponse?questionnaire=https://example.com/another-example-questionnaire'
      )
    ).toBeInTheDocument();
  });

  test('Bot editor', async () => {
    await setup('/Bot/123/editor');
    expect(await screen.findByText('Editor')).toBeInTheDocument();
  });

  test('DiagnosticReport display', async () => {
    await setup('/DiagnosticReport/123/report');
    expect(await screen.findByText('Report')).toBeInTheDocument();
  });

  test('RequestGroup checklist', async () => {
    await setup('/RequestGroup/workflow-request-group-1/checklist');
    expect(await screen.findByText('Checklist')).toBeInTheDocument();
  });

  test('PlanDefinition apply', async () => {
    await setup('/PlanDefinition/workflow-plan-definition-1/apply');
    expect(await screen.findByText('Subject')).toBeInTheDocument();
  });

  test('Left click on tab', async () => {
    window.open = vi.fn();

    await setup('/Practitioner/124/details');

    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    });

    // Change the tab
    expect(screen.getByRole('tab', { name: 'History' })).toHaveAttribute('aria-selected', 'true');

    // Do not open a new browser tab
    expect(window.open).not.toHaveBeenCalled();
  });
});
