// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Reference } from '@medplum/fhirtypes';
import { useMemo, useState } from 'react';
import type { GeneratedComponent } from '../../types/spaces';
import type { ComponentPreviewTab } from './ComponentPreview';

type InspectorPreview = { status: 'streaming' } | { status: 'ready'; component: GeneratedComponent };

/** A panel that a resource can be opened from, and that Back returns to. */
type InspectorOrigin =
  | { kind: 'results'; refs: Reference[] }
  | { kind: 'component'; preview: InspectorPreview; initialTab?: ComponentPreviewTab };

export type InspectorState =
  { kind: 'closed' } | InspectorOrigin | { kind: 'resource'; ref: Reference; back?: InspectorOrigin };

export interface UseSpaceInspectorOptions {
  readonly generating: boolean;
  readonly generatedComponent: GeneratedComponent | undefined;
}

export interface UseSpaceInspectorResult {
  readonly state: InspectorState;
  readonly openResults: (refs: Reference[]) => void;
  /** Shows one resource with no Back, as when it is opened from the thread. */
  readonly openResource: (ref: Reference) => void;
  /** Shows one resource picked in the open results list or component's Resources tab; Back returns there. */
  readonly drillIn: (ref: Reference) => void;
  readonly openComponent: (component: GeneratedComponent) => void;
  readonly openStreaming: () => void;
  /** Leaves a resource for the panel it was opened from, or closes when there is none. */
  readonly back: () => void;
  readonly close: () => void;
}

const CLOSED: InspectorState = { kind: 'closed' };
const STREAMING: InspectorState = { kind: 'component', preview: { status: 'streaming' } };

/**
 * Holds which right-hand panel a conversation shows. It follows component generation: opens on
 * the streaming code, switches to the finished component, and closes if none arrives. A panel the
 * user opens during generation stays; one they closed reopens for the finished component.
 * @param options - The conversation's generation state.
 * @returns The panel state and the actions that change it. The same object until the state changes.
 */
export function useSpaceInspector(options: UseSpaceInspectorOptions): UseSpaceInspectorResult {
  const { generating, generatedComponent } = options;
  const [state, setState] = useState<InspectorState>(CLOSED);

  const isStreaming = state.kind === 'component' && state.preview.status === 'streaming';

  const [prevGenerating, setPrevGenerating] = useState(generating);
  if (generating !== prevGenerating) {
    setPrevGenerating(generating);
    if (generating) {
      setState(STREAMING);
    } else if (isStreaming) {
      setState(CLOSED);
    }
  }

  const [prevGenerated, setPrevGenerated] = useState(generatedComponent);
  if (generatedComponent !== prevGenerated) {
    setPrevGenerated(generatedComponent);
    if (generatedComponent && (isStreaming || state.kind === 'closed')) {
      setState({ kind: 'component', preview: { status: 'ready', component: generatedComponent } });
    }
  }

  return useMemo(
    () => ({
      state,
      openResults: (refs) => setState({ kind: 'results', refs }),
      openResource: (ref) => setState({ kind: 'resource', ref }),
      drillIn: (ref) =>
        setState((current) => {
          let back: InspectorOrigin | undefined;
          if (current.kind === 'results') {
            back = current;
          } else if (current.kind === 'component') {
            back = { ...current, initialTab: 'resources' };
          }
          return { kind: 'resource', ref, back };
        }),
      openComponent: (component) => setState({ kind: 'component', preview: { status: 'ready', component } }),
      openStreaming: () => setState(STREAMING),
      back: () => setState((current) => (current.kind === 'resource' && current.back) || CLOSED),
      close: () => setState(CLOSED),
    }),
    [state]
  );
}
