// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react-hooks';
import { act, fireEvent, render, screen } from '../test-utils/render';
import { NewProjectForm } from './NewProjectForm';

describe('NewProjectForm', () => {
  test('Shows pending activation instead of continuing sign in', async () => {
    const medplum = new MockClient();
    medplum.startNewProject = vi.fn(async () => ({
      login: '1',
      projectActivationRequired: true,
      supportEmail: 'support@example.com',
    }));
    const handleAuthResponse = vi.fn();

    render(
      <MedplumProvider medplum={medplum}>
        <NewProjectForm login="1" handleAuthResponse={handleAuthResponse} />
      </MedplumProvider>
    );

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Project Name', { exact: false }), { target: { value: 'My Project' } });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create Project' }));
    });

    expect(await screen.findByText('Project pending activation')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'support@example.com' })).toHaveAttribute(
      'href',
      'mailto:support@example.com'
    );
    expect(screen.queryByRole('button', { name: 'Create Project' })).not.toBeInTheDocument();
    expect(handleAuthResponse).not.toHaveBeenCalled();
  });
});
