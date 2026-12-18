// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient, WithId } from '@medplum/core';
import { allOk, deepEquals, isReference, isResource, normalizeOperationOutcome } from '@medplum/core';
import type { OperationOutcome, Reference, Resource } from '@medplum/fhirtypes';
import { useEffect, useState } from 'react';
import { useMedplum } from '../MedplumProvider/MedplumProvider.context';

interface ResourceState<T extends Resource> {
  /** The reference string this state was resolved for; undefined for a resource value. */
  reference: string | undefined;
  resource: WithId<T> | undefined;
  loading: boolean;
  outcome: OperationOutcome | undefined;
}

/**
 * React Hook to use a FHIR reference.
 * Handles the complexity of resolving references and caching resources.
 *
 * `loading` is `true` from the first render whenever a reference has to be read from the server,
 * so `resource`, `loading`, and `outcome` are never all unset while a read is pending.
 * When the value changes to a different reference, `resource` is cleared until the new one is read.
 *
 * @param value - The resource or reference to resource.
 * @returns A 3-element tuple containing the resolved resource, loading flag, and operation outcome.
 */
export function useResource<T extends Resource>(
  value: Reference<T> | Partial<T> | undefined
): [WithId<T> | undefined, boolean, OperationOutcome | undefined] {
  const medplum = useMedplum();
  const [state, setState] = useState<ResourceState<T>>(() => getInitialState(medplum, value));

  // Update during render, not in an effect, so a changed input never returns the previous input's result
  let current = state;
  const nextState = getInitialState(medplum, value);
  if (!isCurrent(state, nextState)) {
    current = nextState;
    setState(nextState);
  }

  useEffect(() => {
    const initialState = getInitialState(medplum, value);
    if (!initialState.loading) {
      return undefined;
    }

    let subscribed = true;
    const setStateIfChanged = (next: ResourceState<T>): void => {
      if (subscribed) {
        setState((prev) => (deepEquals(prev, next) ? prev : next));
      }
    };
    const { reference } = initialState;
    medplum
      .readReference(value as Reference<T>)
      .then((resource) => setStateIfChanged({ reference, resource, loading: false, outcome: allOk }))
      .catch((err) =>
        setStateIfChanged({ reference, resource: undefined, loading: false, outcome: normalizeOperationOutcome(err) })
      );

    return () => {
      subscribed = false;
    };
  }, [medplum, value]);

  return [current.resource, current.loading, current.outcome];
}

/**
 * Returns true if the current state still holds for the input value's synchronous state.
 * @param state - The current state.
 * @param next - The synchronous state for the current input value.
 * @returns True if the current state can be kept.
 */
function isCurrent<T extends Resource>(state: ResourceState<T>, next: ResourceState<T>): boolean {
  if (state.reference !== next.reference) {
    return false;
  }
  if (next.loading) {
    // Same reference, not cached: keep the current result while the effect reads it again
    return true;
  }
  return state.resource === next.resource || deepEquals(state.resource, next.resource);
}

/**
 * Returns the state that can be determined synchronously from the input value.
 * A resource, or a reference to a cached resource, resolves immediately.
 * Any other reference is loading until it is read from the server.
 * @param medplum - The medplum client.
 * @param value - The resource or reference to resource.
 * @returns The initial state for the input value.
 */
function getInitialState<T extends Resource>(
  medplum: MedplumClient,
  value: Reference<T> | Partial<T> | undefined
): ResourceState<T> {
  if (isResource(value)) {
    return { reference: undefined, resource: value as WithId<T>, loading: false, outcome: allOk };
  }

  if (isReference(value) && value.reference) {
    const reference = value.reference;
    const cached = medplum.getCachedReference(value as Reference<T>);
    if (cached) {
      return { reference, resource: cached, loading: false, outcome: allOk };
    }
    return { reference, resource: undefined, loading: true, outcome: undefined };
  }

  return { reference: undefined, resource: undefined, loading: false, outcome: undefined };
}
