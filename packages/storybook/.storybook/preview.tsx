import { MantineProvider } from '@mantine/core';
import '@mantine/core/styles.css';
import { Notifications } from '@mantine/notifications';
import '@mantine/notifications/styles.css';
import '@mantine/spotlight/styles.css';
import { MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react-hooks';
import '@medplum/react/styles.css';
import type { Decorator } from '@storybook/react';
import { BrowserRouter } from 'react-router';
import { useFakeTimers } from 'sinon';
import { useMemo } from 'storybook/preview-api';
import { withSchedulingHeader } from '../src/decorators';
import { themePresetMap, themePresets } from './themes';

export const parameters = {
  layout: 'fullscreen',
  actions: { argTypesRegex: '^on[A-Z].*' },
  viewMode: 'docs',
  controls: {
    matchers: {
      color: /(background|color)$/i,
      date: /Date$/,
    },
  },
  docs: {
    codePanel: true,
  },
  chromatic: {
    // Don't flag visual diffs based on `<Loader/>` animations
    ignoreSelectors: ['.mantine-Loader-root'],
  },
};

export const initialGlobals = {
  theme: 'medplumDefault',
  colorScheme: 'light',
};

export const globalTypes = {
  theme: {
    name: 'Theme',
    description: 'Mantine theme preset',
    toolbar: {
      icon: 'paintbrush',
      items: themePresets.map((preset) => ({ value: preset.id, title: preset.name })),
      dynamicTitle: true,
    },
  },
  colorScheme: {
    name: 'Color scheme',
    description: 'Mantine color scheme',
    toolbar: {
      icon: 'contrast',
      items: [
        { value: 'light', icon: 'sun', title: 'Light' },
        { value: 'dark', icon: 'moon', title: 'Dark' },
      ],
      dynamicTitle: true,
    },
  },
};

// wrap initialization of MockClient and initial page navigation
// so that resources created in MockFetchClient#initMockRepo have
// consistent timestamps between storybook runs
const clock = useFakeTimers({
  now: new Date(2020, 4, 4, 12, 5),
  toFake: ['Date'],
});
const medplum = new MockClient();
medplum.get('/').then(() => {
  clock.restore();
});

export const decorators: Decorator[] = [
  withSchedulingHeader,
  (Story, ctx) => {
    // Kept for the story's lifetime: a client made per render would come back empty
    // every time a control changed, with whatever the story had stored gone.
    const client = useMemo(
      () => (ctx.parameters.skipDefaultSeeding ? new MockClient({ seedDefaultData: false }) : medplum),
      [ctx.parameters.skipDefaultSeeding]
    );
    return (
      <BrowserRouter>
        <MedplumProvider medplum={client}>
          <Story />
        </MedplumProvider>
      </BrowserRouter>
    );
  },
  (Story, context: { globals: { theme?: string; colorScheme?: 'light' | 'dark' } }) => {
    const selectedTheme = themePresetMap[context.globals.theme ?? 'medplumDefault'] ?? themePresetMap.medplumDefault;
    return (
      <MantineProvider theme={selectedTheme} forceColorScheme={context.globals.colorScheme ?? 'light'}>
        <Notifications />
        <Story />
      </MantineProvider>
    );
  },
];
