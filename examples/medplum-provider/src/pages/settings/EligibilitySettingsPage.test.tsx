// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { notifications } from '@mantine/notifications';
import type { ValueSet } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react';
import { screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render } from '../../test-utils/render';
import type { ServiceType } from '../../utils/eligibility';
import {
  buildEligibilityServiceTypesValueSet,
  DEFAULT_ELIGIBILITY_SERVICE_TYPE,
  ELIGIBILITY_SERVICE_TYPES_VALUESET_URL,
  X12_SERVICE_TYPE_CODE_SYSTEM,
} from '../../utils/eligibility';
import { EligibilitySettingsPage } from './EligibilitySettingsPage';

const MENTAL_HEALTH: ServiceType = { code: 'MH', display: 'Mental Health' };

describe('EligibilitySettingsPage', () => {
  let medplum: MockClient;

  /**
   * Serves the saved eligibility service types ValueSet, or none, to the page.
   * @param valueSet - The saved ValueSet, if any.
   */
  const mockValueSet = (valueSet?: ValueSet): void => {
    vi.spyOn(medplum, 'searchOne').mockImplementation((async (resourceType: string) =>
      resourceType === 'ValueSet' ? valueSet : undefined) as any);
  };

  const setup = (): void => {
    render(
      <MedplumProvider medplum={medplum}>
        <MemoryRouter>
          <EligibilitySettingsPage />
        </MemoryRouter>
      </MedplumProvider>
    );
  };

  /**
   * Serves the shared CodeSystem's service types to the picker. Only `$expand` is answered; every other post falls
   * through to the mock server. `UC` carries no display, as a code the CodeSystem has not been given one for.
   */
  const mockExpand = (): void => {
    const original = medplum.post.bind(medplum);
    vi.spyOn(medplum, 'post').mockImplementation((url, ...rest) => {
      if (url.toString().endsWith('ValueSet/$expand')) {
        return Promise.resolve({
          resourceType: 'ValueSet',
          expansion: {
            contains: [
              { system: X12_SERVICE_TYPE_CODE_SYSTEM, code: '30', display: 'Health Benefit Plan Coverage' },
              { system: X12_SERVICE_TYPE_CODE_SYSTEM, code: '33', display: 'Chiropractic' },
              { system: X12_SERVICE_TYPE_CODE_SYSTEM, code: 'MH', display: 'Mental Health' },
              { system: X12_SERVICE_TYPE_CODE_SYSTEM, code: 'UC' },
            ],
          },
        });
      }
      return original(url, ...rest);
    });
  };

  beforeEach(() => {
    medplum = new MockClient();
    notifications.clean();
    mockExpand();
  });

  /**
   * Finds the pill for a picked service type. The closed dropdown stays mounted, so the label can also match a
   * hidden option; the pill is the match outside one.
   * @param label - The option label, e.g. `Mental Health (MH)`.
   * @returns The pill label element, or none when the service type is not picked.
   */
  const queryPill = (label: string): HTMLElement | undefined =>
    screen.queryAllByText(label).find((el) => !el.closest('[role="option"]'));
  const findPill = (label: string): Promise<HTMLElement> =>
    waitFor(() => {
      const pill = queryPill(label);
      if (!pill) {
        throw new Error(`No pill for ${label}`);
      }
      return pill;
    });
  const removePill = async (user: UserEvent, label: string): Promise<void> => {
    const pill = (await findPill(label)).parentElement as HTMLElement;
    await user.click(within(pill).getByRole('button', { hidden: true }));
  };

  test('starts from Health Benefit Plan Coverage and saves the picked codes as a new ValueSet', async () => {
    const user = userEvent.setup();
    mockValueSet();
    const createSpy = vi.spyOn(medplum, 'createResourceIfNoneExist');
    const showSpy = vi.spyOn(notifications, 'show');
    setup();

    expect(await findPill('Health Benefit Plan Coverage (30)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(medplum.post).toHaveBeenCalledWith(
      medplum.fhirUrl('ValueSet', '$expand'),
      expect.objectContaining({
        parameter: [
          {
            name: 'valueSet',
            resource: expect.objectContaining({ compose: { include: [{ system: X12_SERVICE_TYPE_CODE_SYSTEM }] } }),
          },
        ],
      })
    );

    await user.type(screen.getByRole('textbox', { name: 'Service types' }), 'Mental Health');
    await user.click(await screen.findByRole('option', { name: 'Mental Health (MH)', hidden: true }));
    expect(await findPill('Mental Health (MH)')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(showSpy).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Eligibility checks now ask about 2 service types.' })
      )
    );
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: 'ValueSet',
        url: 'https://www.medplum.com/provider/eligibility-service-types',
        compose: {
          include: [
            {
              system: X12_SERVICE_TYPE_CODE_SYSTEM,
              concept: [
                { code: '30', display: 'Health Benefit Plan Coverage' },
                { code: 'MH', display: 'Mental Health' },
              ],
            },
          ],
        },
      }),
      `url=${ELIGIBILITY_SERVICE_TYPES_VALUESET_URL}`
    );
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  test('patches the ValueSet another save created first instead of adding a second one', async () => {
    const user = userEvent.setup();
    mockValueSet();
    const existing = await medplum.createResource(
      buildEligibilityServiceTypesValueSet([DEFAULT_ELIGIBILITY_SERVICE_TYPE])
    );
    vi.spyOn(medplum, 'createResourceIfNoneExist').mockResolvedValue(existing);
    const patchSpy = vi.spyOn(medplum, 'patchResource');
    setup();

    await user.type(await screen.findByRole('textbox', { name: 'Service types' }), 'Mental Health');
    await user.click(await screen.findByRole('option', { name: 'Mental Health (MH)', hidden: true }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith('ValueSet', existing.id, [
        expect.objectContaining({
          op: 'add',
          path: '/compose',
          value: {
            include: [
              {
                system: X12_SERVICE_TYPE_CODE_SYSTEM,
                concept: [
                  { code: '30', display: 'Health Benefit Plan Coverage' },
                  { code: 'MH', display: 'Mental Health' },
                ],
              },
            ],
          },
        }),
      ])
    );
    expect(await findPill('Mental Health (MH)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  test('keeps the picker and Save disabled when the saved ValueSet cannot be read', async () => {
    vi.spyOn(medplum, 'searchOne').mockImplementation((async (resourceType: string) => {
      if (resourceType === 'ValueSet') {
        throw new Error('Forbidden');
      }
      return undefined;
    }) as any);
    setup();

    expect(await screen.findByText(/Could not load the saved service types: Forbidden/)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Service types' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(queryPill('Health Benefit Plan Coverage (30)')).toBeUndefined();
  });

  test('says the service type list is unavailable when the CodeSystem cannot be expanded', async () => {
    const user = userEvent.setup();
    mockValueSet();
    vi.spyOn(medplum, 'post').mockRejectedValue(new Error('No CodeSystem'));
    const showSpy = vi.spyOn(notifications, 'show');
    setup();

    await waitFor(() =>
      expect(showSpy).toHaveBeenCalledWith(expect.objectContaining({ title: 'Error', message: 'No CodeSystem' }))
    );
    expect(await findPill('Health Benefit Plan Coverage (30)')).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Service types' }), 'xyz');

    expect(await screen.findByText('Service type list unavailable')).toBeInTheDocument();
  });

  test('shows the saved codes and patches the ValueSet when they change', async () => {
    const user = userEvent.setup();
    const valueSet = await medplum.createResource(
      buildEligibilityServiceTypesValueSet([DEFAULT_ELIGIBILITY_SERVICE_TYPE, MENTAL_HEALTH])
    );
    mockValueSet(valueSet);
    const patchSpy = vi.spyOn(medplum, 'patchResource');
    const showSpy = vi.spyOn(notifications, 'show');
    setup();

    expect(await findPill('Mental Health (MH)')).toBeInTheDocument();
    await removePill(user, 'Mental Health (MH)');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(showSpy).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Eligibility checks now ask about 1 service type.' })
      )
    );
    expect(patchSpy).toHaveBeenCalledWith('ValueSet', valueSet.id, [
      {
        op: 'add',
        path: '/compose',
        value: {
          include: [
            {
              system: X12_SERVICE_TYPE_CODE_SYSTEM,
              concept: [{ code: '30', display: 'Health Benefit Plan Coverage' }],
            },
          ],
        },
      },
    ]);
    expect(queryPill('Mental Health (MH)')).toBeUndefined();
  });

  test('offers a service type the CodeSystem has no display for by its code alone', async () => {
    const user = userEvent.setup();
    mockValueSet();
    setup();

    await user.type(await screen.findByRole('textbox', { name: 'Service types' }), 'UC');
    await user.click(await screen.findByRole('option', { name: 'UC', hidden: true }));

    expect(await findPill('UC')).toBeInTheDocument();
  });

  test('clears the service types and saves the ValueSet without them', async () => {
    const user = userEvent.setup();
    const valueSet = await medplum.createResource(
      buildEligibilityServiceTypesValueSet([DEFAULT_ELIGIBILITY_SERVICE_TYPE, MENTAL_HEALTH])
    );
    mockValueSet(valueSet);
    const patchSpy = vi.spyOn(medplum, 'patchResource');
    const showSpy = vi.spyOn(notifications, 'show');
    setup();

    expect(await findPill('Mental Health (MH)')).toBeInTheDocument();
    await removePill(user, 'Mental Health (MH)');
    await removePill(user, 'Health Benefit Plan Coverage (30)');
    expect(screen.queryByText('Pick at least one service type')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(showSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Eligibility checks now ask about Health Benefit Plan Coverage (30) alone.',
        })
      )
    );
    expect(patchSpy).toHaveBeenCalledWith('ValueSet', valueSet.id, [{ op: 'remove', path: '/compose' }]);
    expect(queryPill('Health Benefit Plan Coverage (30)')).toBeUndefined();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  test('reports a failed save and keeps the picks', async () => {
    const user = userEvent.setup();
    mockValueSet();
    vi.spyOn(medplum, 'createResourceIfNoneExist').mockRejectedValue(new Error('Server down'));
    const showSpy = vi.spyOn(notifications, 'show');
    setup();

    await user.type(await screen.findByRole('textbox', { name: 'Service types' }), 'Chiropractic');
    await user.click(await screen.findByRole('option', { name: 'Chiropractic (33)', hidden: true }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(showSpy).toHaveBeenCalledWith(expect.objectContaining({ title: 'Error', message: 'Server down' }))
    );
    expect(queryPill('Chiropractic (33)')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });
});
