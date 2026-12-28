// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import * as Mantine from '@mantine/core';
import { Alert, Box, Code, ScrollArea, Stack, Tabs } from '@mantine/core';
import type { Reference } from '@medplum/fhirtypes';
import type { ComponentType, JSX, ReactNode } from 'react';
import { Children, Component, isValidElement, useState } from 'react';
import { LiveError, LivePreview, LiveProvider } from 'react-live';
import * as Recharts from 'recharts';
import { ResourceBox } from './ResourceBox';

interface ErrorBoundaryState {
  hasError: boolean;
}

class ComponentErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  render(): ReactNode {
    if (this.state.hasError) {
      return <Alert color="red">Component failed to render</Alert>;
    }
    return this.props.children;
  }
}

export type ComponentPreviewTab = 'preview' | 'code' | 'resources';

interface ComponentPreviewProps {
  code: string;
  resources?: Reference[];
  initialTab?: ComponentPreviewTab;
  onResourceClick?: (ref: Reference) => void;
}

/**
 * Adds a hover tooltip to a Recharts chart unless the generated code already declares one.
 * @param Chart - The Recharts chart component.
 * @returns The chart with a default tooltip.
 */
function withDefaultTooltip<P extends { children?: ReactNode }>(Chart: ComponentType<P>): ComponentType<P> {
  return function ChartWithTooltip(props: P): JSX.Element {
    const hasTooltip = Children.toArray(props.children).some(
      (child) => isValidElement(child) && child.type === Recharts.Tooltip
    );
    return (
      <Chart {...props}>
        {props.children}
        {!hasTooltip && (
          <Recharts.Tooltip
            contentStyle={{
              backgroundColor: 'var(--mantine-color-body)',
              borderColor: 'var(--mantine-color-default-border)',
            }}
            labelStyle={{ color: 'var(--mantine-color-text)' }}
            cursor={{ fill: 'var(--mantine-color-default-hover)', stroke: 'var(--mantine-color-default-border)' }}
          />
        )}
      </Chart>
    );
  };
}

/**
 * Everything generated code may reference. Recharts and Mantine both export `Text` and `Tooltip`.
 * Mantine wins for `Text`, since prose is far more common than SVG text. Recharts wins for
 * `Tooltip`: a chart tooltip is what generated code means by it, and Mantine's throws when it
 * has no child element. Mantine's version stays reachable as `MantineTooltip`.
 */
const scope = {
  ...Recharts,
  ...Mantine,
  Tooltip: Recharts.Tooltip,
  ChartTooltip: Recharts.Tooltip,
  MantineTooltip: Mantine.Tooltip,
  AreaChart: withDefaultTooltip(Recharts.AreaChart),
  BarChart: withDefaultTooltip(Recharts.BarChart),
  ComposedChart: withDefaultTooltip(Recharts.ComposedChart),
  LineChart: withDefaultTooltip(Recharts.LineChart),
  PieChart: withDefaultTooltip(Recharts.PieChart),
  RadarChart: withDefaultTooltip(Recharts.RadarChart),
  RadialBarChart: withDefaultTooltip(Recharts.RadialBarChart),
  ScatterChart: withDefaultTooltip(Recharts.ScatterChart),
};

/**
 * Finds the component to render: the default export when it names one (directly, as a
 * function declaration, or wrapped as in `memo(Foo)`), otherwise the last top-level
 * PascalCase `function`/`const` declaration so helpers declared before the component
 * are skipped. All-caps names are constants, not components.
 * @param code - The generated source, before imports and exports are stripped.
 * @returns The component name, or undefined when none can be identified.
 */
function findComponentName(code: string): string | undefined {
  const defaultExport = code.match(/^export\s+default\s+(.+)$/m)?.[1];
  if (defaultExport) {
    const named =
      defaultExport.match(/^function\s+([A-Za-z_$][\w$]*)/) ??
      defaultExport.match(/^[A-Za-z_$][\w$]*\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/) ??
      defaultExport.match(/^([A-Za-z_$][\w$]*)\s*;?\s*$/);
    if (named) {
      return named[1];
    }
  }
  const declarations = [...code.matchAll(/^(?:export\s+)?(?:function|const)\s+([A-Z][\w$]*)\b/gm)]
    .map((m) => m[1])
    .filter((name) => /[a-z]/.test(name));
  return declarations.at(-1);
}

function transformCode(code: string): string {
  const componentName = findComponentName(code);

  // Imports may span multiple lines
  let transformed = code
    .replace(/^import\s[\s\S]*?from\s+['"][^'"]+['"];?[ \t]*$/gm, '')
    .replace(/^import\s+['"][^'"]+['"];?[ \t]*$/gm, '');

  // Remove export statements but keep the component definition. A bare default export
  // (`export default Foo`, `export default memo(Foo)`) goes entirely: the render call
  // below names the component, and wrappers like memo are not in scope.
  transformed = transformed.replace(/^export\s+default\s+(?!function\b|class\b).*$/gm, '');
  transformed = transformed.replace(/^export\s+default\s+/gm, '');
  transformed = transformed.replace(/^export\s+/gm, '');

  // Add render call at the end if we found a component
  if (componentName) {
    transformed = `${transformed.trim()}\nrender(<${componentName} />)`;
  }

  return transformed;
}

export function ComponentPreview(props: ComponentPreviewProps): JSX.Element {
  const { code, resources, initialTab = 'preview', onResourceClick } = props;
  const [activeTab, setActiveTab] = useState<string | null>(initialTab);

  const transformedCode = transformCode(code);

  return (
    <Tabs value={activeTab} onChange={setActiveTab}>
      <Tabs.List>
        <Tabs.Tab value="preview">Preview</Tabs.Tab>
        <Tabs.Tab value="code">Code</Tabs.Tab>
        {resources && resources.length > 0 && <Tabs.Tab value="resources">Resources</Tabs.Tab>}
      </Tabs.List>

      <Tabs.Panel value="preview" pt="md">
        <LiveProvider code={transformedCode} scope={scope} noInline>
          <Box p="md">
            <LiveError />
            {/* Keyed on the code so a failure in one component does not stick to the next */}
            <ComponentErrorBoundary key={code}>
              <LivePreview />
            </ComponentErrorBoundary>
          </Box>
        </LiveProvider>
      </Tabs.Panel>

      <Tabs.Panel value="code" pt="md">
        <ScrollArea>
          <Code block style={{ whiteSpace: 'pre-wrap' }}>
            {code}
          </Code>
        </ScrollArea>
      </Tabs.Panel>

      {resources && resources.length > 0 && (
        <Tabs.Panel value="resources" pt="md">
          <Stack gap="xs">
            {resources.map((ref) => (
              <ResourceBox key={ref.reference} reference={ref} onClick={onResourceClick ?? (() => undefined)} />
            ))}
          </Stack>
        </Tabs.Panel>
      )}
    </Tabs>
  );
}
