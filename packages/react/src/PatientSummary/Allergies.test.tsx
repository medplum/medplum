// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { createReference } from '@medplum/core';
import type { AllergyIntolerance } from '@medplum/fhirtypes';
import { HomerSimpson, MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react-hooks';
import type { ReactNode } from 'react';
import { act, fireEvent, render, screen, selectAutocompleteOption } from '../test-utils/render';
import { Allergies } from './Allergies';

const medplum = new MockClient();

describe('PatientSummary - Allergies', () => {
  async function setup(children: ReactNode): Promise<void> {
    await act(async () => {
      render(<MedplumProvider medplum={medplum}>{children}</MedplumProvider>);
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('Renders empty', async () => {
    await setup(<Allergies patient={HomerSimpson} allergies={[]} />);
    expect(screen.getByText('Allergies')).toBeInTheDocument();
  });

  test('Renders existing', async () => {
    await setup(
      <Allergies
        patient={HomerSimpson}
        allergies={[
          {
            resourceType: 'AllergyIntolerance',
            id: 'peanut',
            patient: { reference: 'Patient/123' },
            code: { text: 'Peanut' },
          },
        ]}
      />
    );
    expect(screen.getByText('Allergies')).toBeInTheDocument();
    expect(screen.getByText('Peanut')).toBeInTheDocument();
  });

  test('Add allergy', async () => {
    await setup(<Allergies patient={HomerSimpson} allergies={[]} />);

    await act(async () => {
      fireEvent.click(screen.getByLabelText('Add item'));
    });

    const input = (await screen.findAllByRole('searchbox'))[0] as HTMLInputElement;
    await selectAutocompleteOption(input, 'Test', 'Test Display');

    expect(screen.getByText('Test Display')).toBeDefined();

    // Click "Save" button
    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });
  });

  test('Edit allergy', async () => {
    const allergy: AllergyIntolerance = {
      resourceType: 'AllergyIntolerance',
      id: 'peanut',
      patient: createReference(HomerSimpson),
      code: { text: 'Peanut' },
    };

    await setup(<Allergies patient={HomerSimpson} allergies={[allergy]} />);

    await act(async () => {
      fireEvent.click(screen.getByText('Peanut'));
    });

    const input = (await screen.findAllByRole('searchbox'))[0] as HTMLInputElement;
    await selectAutocompleteOption(input, 'Test', 'Test Display');

    expect(screen.getByText('Test Display')).toBeDefined();

    // Click "Save" button
    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });
  });

  test.each(['Hives', 'Hives\nafter exposure', undefined])(
    'Preserves reactions with first manifestation text %s on save',
    async (text) => {
      const allergy: AllergyIntolerance = {
        resourceType: 'AllergyIntolerance',
        id: 'peanut',
        patient: createReference(HomerSimpson),
        encounter: { reference: 'Encounter/original' },
        code: { text: 'Peanut' },
        onsetDateTime: '1998',
        recordedDate: '2024-06-15T12:00:00Z',
        reaction: [
          { severity: 'severe', manifestation: [{ coding: [{ code: 'hives' }], text }, { text: 'Swelling' }] },
          { manifestation: [{ text: 'Rash' }] },
        ],
      };
      const update = vi.spyOn(medplum, 'updateResource');
      await setup(<Allergies patient={HomerSimpson} allergies={[allergy]} />);
      fireEvent.click(screen.getByText('Peanut'));
      expect(screen.getByLabelText('Onset')).toHaveValue('1998');
      await act(async () => {
        fireEvent.click(screen.getByText('Save'));
      });

      expect(update).toHaveBeenCalledWith(allergy);
    }
  );

  test.each(['Itching', ''])('Updates only the first manifestation text to "%s"', async (text) => {
    const allergy: AllergyIntolerance = {
      resourceType: 'AllergyIntolerance',
      id: 'peanut',
      patient: createReference(HomerSimpson),
      code: { text: 'Peanut' },
      reaction: [
        { severity: 'moderate', manifestation: [{ text: 'Hives' }, { text: 'Swelling' }] },
        { manifestation: [{ text: 'Rash' }] },
      ],
    };
    const update = vi.spyOn(medplum, 'updateResource');
    await setup(<Allergies patient={HomerSimpson} allergies={[allergy]} />);
    fireEvent.click(screen.getByText('Peanut'));
    fireEvent.change(screen.getByLabelText('Reaction'), { target: { value: text } });
    fireEvent.change(screen.getByLabelText('Onset'), { target: { value: '2024-01-03T10:00' } });
    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });

    expect(update.mock.calls[0][0]).toMatchObject({
      onsetDateTime: new Date('2024-01-03T10:00').toISOString(),
      reaction: [
        { severity: 'moderate', manifestation: text ? [{ text }, { text: 'Swelling' }] : [{ text: 'Swelling' }] },
        { manifestation: [{ text: 'Rash' }] },
      ],
    });
  });

  test('Replaces a coded manifestation when its text is edited', async () => {
    const allergy: AllergyIntolerance = {
      resourceType: 'AllergyIntolerance',
      id: 'peanut',
      patient: createReference(HomerSimpson),
      code: { text: 'Peanut' },
      reaction: [{ severity: 'severe', manifestation: [{ coding: [{ code: 'hives' }], text: 'Hives' }] }],
    };
    const update = vi.spyOn(medplum, 'updateResource');
    await setup(<Allergies patient={HomerSimpson} allergies={[allergy]} />);
    fireEvent.click(screen.getByText('Peanut'));
    fireEvent.change(screen.getByDisplayValue('Hives'), { target: { value: 'Itching' } });
    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });
    expect((update.mock.calls[0][0] as AllergyIntolerance).reaction).toEqual([
      { severity: 'severe', manifestation: [{ text: 'Itching' }] },
    ]);
  });

  test('Cannot silently remove a severe reaction by clearing its only manifestation', async () => {
    const allergy: AllergyIntolerance = {
      resourceType: 'AllergyIntolerance',
      id: 'peanut',
      patient: createReference(HomerSimpson),
      code: { text: 'Peanut' },
      reaction: [{ severity: 'severe', manifestation: [{ text: 'Hives' }] }],
    };
    const update = vi.spyOn(medplum, 'updateResource');
    await setup(<Allergies patient={HomerSimpson} allergies={[allergy]} />);
    fireEvent.click(screen.getByText('Peanut'));
    const input = screen.getByDisplayValue('Hives');
    fireEvent.change(input, { target: { value: '' } });
    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });
    expect(input).toBeInvalid();
    expect(update).not.toHaveBeenCalled();
  });

  test('Allergy status colors', async () => {
    await setup(
      <Allergies
        patient={HomerSimpson}
        allergies={[
          {
            resourceType: 'AllergyIntolerance',
            id: 'active',
            patient: createReference(HomerSimpson),
            code: { text: 'Active Allergy' },
            clinicalStatus: {
              coding: [
                {
                  code: 'active',
                  system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical',
                  display: 'Active',
                },
              ],
            },
          },
          {
            resourceType: 'AllergyIntolerance',
            id: 'inactive',
            patient: createReference(HomerSimpson),
            code: { text: 'Inactive Allergy' },
            clinicalStatus: {
              coding: [
                {
                  code: 'inactive',
                  system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical',
                  display: 'Inactive',
                },
              ],
            },
          },
          {
            resourceType: 'AllergyIntolerance',
            id: 'resolved',
            patient: createReference(HomerSimpson),
            code: { text: 'Resolved Allergy' },
            clinicalStatus: {
              coding: [
                {
                  code: 'resolved',
                  system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical',
                  display: 'Resolved',
                },
              ],
            },
          },
          {
            resourceType: 'AllergyIntolerance',
            id: 'unknown',
            patient: createReference(HomerSimpson),
            code: { text: 'Unknown Allergy' },
            clinicalStatus: {
              coding: [
                {
                  code: 'unknown',
                  system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical',
                  display: 'Unknown',
                },
              ],
            },
          },
        ]}
      />
    );

    const activeBadge = screen.getByText('active').closest('[class*="mantine-Badge-root"]');
    expect(activeBadge).toHaveStyle({ '--badge-color': 'var(--mantine-color-red-light-color)' });

    const inactiveBadge = screen.getByText('inactive').closest('[class*="mantine-Badge-root"]');
    expect(inactiveBadge).toHaveStyle({ '--badge-color': 'var(--mantine-color-orange-light-color)' });

    const resolvedBadge = screen.getByText('resolved').closest('[class*="mantine-Badge-root"]');
    expect(resolvedBadge).toHaveStyle({ '--badge-color': 'var(--mantine-color-blue-light-color)' });

    const unknownBadge = screen.getByText('unknown').closest('[class*="mantine-Badge-root"]');
    expect(unknownBadge).toHaveStyle({ '--badge-color': 'var(--mantine-color-gray-light-color)' });
  });
});
