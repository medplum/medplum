import { MoonIcon, SunIcon } from '@storybook/icons';
// The manager bundle is compiled with the classic JSX transform, so React must be in scope
import React from 'react';
import { ToggleButton } from 'storybook/internal/components';
import { addons, types, useGlobals } from 'storybook/manager-api';

const ADDON_ID = 'medplum/color-scheme';

function ColorSchemeTool(): React.JSX.Element {
  const [globals, updateGlobals] = useGlobals();
  const dark = globals.colorScheme === 'dark';
  return (
    <ToggleButton
      padding="small"
      variant="ghost"
      pressed={dark}
      ariaLabel="Dark mode"
      tooltip="Toggle dark mode"
      onClick={() => updateGlobals({ colorScheme: dark ? 'light' : 'dark' })}
    >
      {dark ? <MoonIcon /> : <SunIcon />}
    </ToggleButton>
  );
}

addons.register(ADDON_ID, () => {
  addons.add(`${ADDON_ID}/tool`, {
    type: types.TOOL,
    title: 'Color scheme',
    match: ({ viewMode }) => viewMode === 'story' || viewMode === 'docs',
    render: () => <ColorSchemeTool />,
  });
});
