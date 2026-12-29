// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { HomerSimpson, MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react-hooks';
import type { ReactNode } from 'react';
import { act, fireEvent, render, screen } from '../test-utils/render';
import { Vitals } from './Vitals';

const medplum = new MockClient();

describe('PatientSummary - Vitals', () => {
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
  });

  test('Renders empty', async () => {
    await setup(<Vitals patient={HomerSimpson} vitals={[]} />);
    expect(screen.getByText('Vitals')).toBeInTheDocument();
  });

  test('Renders existing', async () => {
    await setup(
      <Vitals
        patient={HomerSimpson}
        vitals={[
          {
            resourceType: 'Observation',
            id: 'height',
            status: 'final',
            code: { coding: [{ code: '8302-2', display: 'height' }] },
            valueQuantity: { value: 180, unit: 'cm' },
          },
        ]}
      />
    );
    expect(screen.getByText('Vitals')).toBeInTheDocument();
    expect(screen.getByText('180 cm')).toBeInTheDocument();
  });

  test('Add vitals', async () => {
    await setup(<Vitals patient={HomerSimpson} vitals={[]} />);

    await act(async () => {
      fireEvent.click(screen.getByLabelText('Add item'));
    });

    await screen.findByLabelText('BP Sys');

    // Enter systolic
    await act(async () => {
      fireEvent.change(screen.getByLabelText('BP Sys'), { target: { value: '100' } });
    });

    // Enter diastolic
    await act(async () => {
      fireEvent.change(screen.getByLabelText('BP Dias'), { target: { value: '80' } });
    });

    // Enter temperature
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Temp'), { target: { value: '98.6' } });
    });

    // Click "Save" button
    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });
  });

  test('Saves notes entered in the notes textarea', async () => {
    const createSpy = vi.spyOn(medplum, 'createResource');
    await setup(<Vitals patient={HomerSimpson} vitals={[]} />);

    await act(async () => {
      fireEvent.click(screen.getByLabelText('Add item'));
    });

    await screen.findByLabelText('BP Sys');
    await act(async () => {
      fireEvent.change(screen.getByLabelText('BP Sys'), { target: { value: '120' } });
      fireEvent.change(screen.getByLabelText('BP Dias'), { target: { value: '80' } });
      fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'Patient seated and rested' } });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });

    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: 'Observation',
        note: [{ text: 'Patient seated and rested' }],
      })
    );
    createSpy.mockRestore();
  });

  test('Keeps modal open and shows error when saving fails', async () => {
    const createSpy = vi.spyOn(medplum, 'createResource').mockRejectedValue(new Error('Save failed'));
    await setup(<Vitals patient={HomerSimpson} vitals={[]} />);

    await act(async () => {
      fireEvent.click(screen.getByLabelText('Add item'));
    });

    await screen.findByLabelText('BP Sys');
    await act(async () => {
      fireEvent.change(screen.getByLabelText('BP Sys'), { target: { value: '120' } });
      fireEvent.change(screen.getByLabelText('BP Dias'), { target: { value: '80' } });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });

    expect(await screen.findByText(/Save failed/)).toBeInTheDocument();
    expect(screen.getByText('Add Vitals')).toBeInTheDocument();
    createSpy.mockRestore();
  });
});
