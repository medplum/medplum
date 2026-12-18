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

  useEffect(() => {
    let subscribed = true;
    const initialState = getInitialState(medplum, value);

    setState((prev) => {
      if (initialState.loading && prev.reference === initialState.reference) {
        // Same reference, not cached: keep the current result while it is read again
        return prev;
      }
      return deepEquals(prev, initialState) ? prev : initialState;
    });

    if (initialState.loading) {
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
    }

    return () => {
      subscribed = false;
    };
  }, [medplum, value]);

  return [state.resource, state.loading, state.outcome];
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

  if (isReference(value)) {
    const reference = value.reference;
    const cached = medplum.getCachedReference(value as Reference<T>);
    if (cached) {
      return { reference, resource: cached, loading: false, outcome: allOk };
    }
    return { reference, resource: undefined, loading: true, outcome: undefined };
  }

  return { reference: undefined, resource: undefined, loading: false, outcome: undefined };
}
