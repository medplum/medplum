// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { HomerSimpson, MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react-hooks';
import type { ReactNode } from 'react';
import { act, fireEvent, render, screen } from '../test-utils/render';
import { SexualOrientation } from './SexualOrientation';

const medplum = new MockClient();

describe('PatientSummary - SexualOrientation', () => {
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
    await setup(<SexualOrientation patient={HomerSimpson} />);
    expect(screen.getByText('Sexual Orientation')).toBeInTheDocument();
  });

  test('Renders existing', async () => {
    await setup(
      <SexualOrientation
        patient={HomerSimpson}
        sexualOrientation={{
          resourceType: 'Observation',
          id: 'sexualOrientation',
          status: 'final',
          code: { text: 'Sexual orientation' },
          valueCodeableConcept: { text: 'Heterosexual' },
        }}
      />
    );
    expect(screen.getByText('Sexual Orientation')).toBeInTheDocument();
    expect(screen.getByText('Heterosexual')).toBeInTheDocument();
  });

  test('Edit status', async () => {
    const create = vi.spyOn(medplum, 'createResource');
    await setup(<SexualOrientation patient={HomerSimpson} />);

    await act(async () => {
      fireEvent.click(screen.getByLabelText('Add item'));
    });

    // Click "Save" button
    const saveButton = await screen.findByText('Save');
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Heterosexual'));
      fireEvent.click(saveButton);
    });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: 'Observation',
        meta: { profile: ['http://hl7.org/fhir/us/core/StructureDefinition/us-core-observation-sexual-orientation'] },
      })
    );
  });

  test('Click on resource', async () => {
    const mockOnClickResource = vi.fn();
    await setup(
      <SexualOrientation
        patient={HomerSimpson}
        sexualOrientation={{
          resourceType: 'Observation',
          id: 'sexualOrientation',
          status: 'final',
          code: { text: 'Sexual orientation' },
          valueCodeableConcept: { text: 'Heterosexual' },
        }}
        onClickResource={mockOnClickResource}
      />
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('sexual-orientation-button'));
    });

    expect(mockOnClickResource).toHaveBeenCalled();
  });
});
