// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { HomerSimpson, MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react';
import type { JSX } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '../../test-utils/render';
import { ComponentPreview } from './ComponentPreview';

const simpleCode = `import { Text } from '@mantine/core';

export default function Demo(): JSX.Element {
  return <Text>Hello preview</Text>;
}
`;

describe('ComponentPreview', () => {
  let medplum: MockClient;

  beforeEach(() => {
    medplum = new MockClient();
    vi.clearAllMocks();
  });

  function setup(ui: JSX.Element): ReturnType<typeof render> {
    return render(<MedplumProvider medplum={medplum}>{ui}</MedplumProvider>);
  }

  test('Renders the live preview by default', async () => {
    setup(<ComponentPreview code={simpleCode} />);

    // Only the active panel is exposed to the accessibility tree, so a tabpanel
    // query resolves to whichever tab is currently selected.
    const panel = await waitFor(() => screen.getByRole('tabpanel'));
    expect(panel).toHaveTextContent('Hello preview');
    expect(screen.getByRole('tab', { name: 'Preview' })).toHaveAttribute('aria-selected', 'true');
  });

  test('Renders a component declared as an arrow function', async () => {
    const arrowCode = `const Demo = () => <Text>Arrow preview</Text>;\n\nexport default Demo;\n`;
    setup(<ComponentPreview code={arrowCode} />);

    await waitFor(() => expect(screen.getByRole('tabpanel')).toHaveTextContent('Arrow preview'));
  });

  test('Renders a default export wrapped in memo', async () => {
    const memoCode = `function Demo(): JSX.Element {
  return <Text>Memo preview</Text>;
}

export default memo(Demo);
`;
    setup(<ComponentPreview code={memoCode} />);

    await waitFor(() => expect(screen.getByRole('tabpanel')).toHaveTextContent('Memo preview'));
  });

  test('Skips an all-caps constant declared after the component', async () => {
    const constantCode = `function Demo(): JSX.Element {
  return <Text>{LABEL}</Text>;
}

const LABEL = 'Constant preview';
`;
    setup(<ComponentPreview code={constantCode} />);

    await waitFor(() => expect(screen.getByRole('tabpanel')).toHaveTextContent('Constant preview'));
  });

  test('Resolves Tooltip inside a chart to the Recharts tooltip', async () => {
    const chartCode = `function Chart() {
  const data = [{ x: 1, y: 2 }, { x: 2, y: 3 }];
  return (
    <Card>
      <Text>Mini chart</Text>
      <LineChart width={400} height={200} data={data}>
        <XAxis dataKey="x" />
        <YAxis />
        <Tooltip />
        <Line dataKey="y" isAnimationActive={false} />
      </LineChart>
    </Card>
  );
}
`;
    setup(<ComponentPreview code={chartCode} />);

    await waitFor(() => expect(screen.getByRole('tabpanel')).toHaveTextContent('Mini chart'));
    expect(screen.getByRole('tabpanel')).not.toHaveTextContent('Tooltip component children');
    expect(screen.queryByText('Component failed to render')).not.toBeInTheDocument();
  });

  test.each([
    ['adds one when the chart has none', ''],
    ['keeps the one the chart declares', '<Tooltip />'],
  ])('Chart tooltip: %s', async (_name, tooltip) => {
    const chartCode = `function Chart() {
  return (
    <BarChart width={400} height={200} data={[{ x: 'Jan', y: 2 }]}>
      <XAxis dataKey="x" />
      ${tooltip}
      <Bar dataKey="y" isAnimationActive={false} />
    </BarChart>
  );
}
`;
    setup(<ComponentPreview code={chartCode} />);

    const panel = await screen.findByRole('tabpanel');
    await waitFor(() => expect(panel.querySelectorAll('.recharts-tooltip-wrapper')).toHaveLength(1));
  });

  test('Default chart tooltip shows each series in its own color', async () => {
    const chartCode = `function Chart() {
  return (
    <LineChart width={400} height={200} data={[{ x: 'Jan', a: 2, b: 3 }, { x: 'Feb', a: 4, b: 5 }]}>
      <XAxis dataKey="x" />
      <Line dataKey="a" stroke="#ff0000" isAnimationActive={false} />
      <Line dataKey="b" stroke="#0000ff" isAnimationActive={false} />
    </LineChart>
  );
}
`;
    setup(<ComponentPreview code={chartCode} />);

    const panel = await screen.findByRole('tabpanel');
    const chart = await waitFor(() => {
      const wrapper = panel.querySelector('.recharts-wrapper');
      expect(wrapper).not.toBeNull();
      return wrapper as Element;
    });
    fireEvent.mouseMove(chart, { clientX: 200, clientY: 100 });

    await waitFor(() => expect(panel.querySelectorAll('.recharts-tooltip-item')).toHaveLength(2));
    const [first, second] = panel.querySelectorAll('.recharts-tooltip-item');
    expect(first).toHaveStyle({ color: '#ff0000' });
    expect(second).toHaveStyle({ color: '#0000ff' });
  });

  test('Shows the untransformed source on the Code tab', async () => {
    setup(<ComponentPreview code={simpleCode} />);

    fireEvent.click(screen.getByRole('tab', { name: 'Code' }));

    const panel = await waitFor(() => screen.getByRole('tabpanel'));
    // The code tab shows the original source, imports and `export default` included.
    expect(panel).toHaveTextContent("import { Text } from '@mantine/core';");
    expect(panel).toHaveTextContent('export default function Demo()');
  });

  test('Omits the Resources tab when there are no resources', () => {
    setup(<ComponentPreview code={simpleCode} />);
    expect(screen.queryByRole('tab', { name: 'Resources' })).not.toBeInTheDocument();

    setup(<ComponentPreview code={simpleCode} resources={[]} />);
    expect(screen.queryByRole('tab', { name: 'Resources' })).not.toBeInTheDocument();
  });

  test('Renders resources and reports clicks', async () => {
    const reference = `Patient/${HomerSimpson.id}`;
    const onResourceClick = vi.fn();
    setup(<ComponentPreview code={simpleCode} resources={[{ reference }]} onResourceClick={onResourceClick} />);

    fireEvent.click(screen.getByRole('tab', { name: 'Resources' }));

    const box = await screen.findByTestId('resource-box');
    expect(box).toHaveTextContent('Patient');

    fireEvent.click(box);
    expect(onResourceClick).toHaveBeenCalledWith({ reference });
  });

  test('Renders resources without an onResourceClick handler', async () => {
    const reference = `Patient/${HomerSimpson.id}`;
    setup(<ComponentPreview code={simpleCode} resources={[{ reference }]} />);

    fireEvent.click(screen.getByRole('tab', { name: 'Resources' }));

    const box = await screen.findByTestId('resource-box');
    // The default no-op click handler must not throw.
    expect(() => fireEvent.click(box)).not.toThrow();
  });

  test('Surfaces render errors instead of crashing', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const brokenCode = `export default function Demo(): JSX.Element {
  return <Text>{missingVariable}</Text>;
}
`;

    setup(<ComponentPreview code={brokenCode} />);

    await waitFor(() => expect(screen.getByText(/missingVariable/)).toBeInTheDocument());
    expect(screen.getByRole('tabpanel')).not.toHaveTextContent('Hello preview');
    consoleError.mockRestore();
  });

  test('Reports the missing render call when the code declares no component', async () => {
    setup(<ComponentPreview code={`const value = 1;\n`} />);

    // No detectable component name means no `render(...)` call is appended, which
    // react-live rejects in noInline mode rather than rendering an empty preview.
    await waitFor(() => expect(screen.getByText(/must call `render`/)).toBeInTheDocument());
  });
});
