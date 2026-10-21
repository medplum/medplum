// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Group, Text } from '@mantine/core';
import { getDisplayString, getReferenceString, isReference, isResource } from '@medplum/core';
import type { Patient, Reference, Resource } from '@medplum/fhirtypes';
import { useMedplum } from '@medplum/react-hooks';
import type { JSX, ReactNode } from 'react';
import { forwardRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AsyncAutocompleteOption, AsyncAutocompleteProps } from '../AsyncAutocomplete/AsyncAutocomplete';
import { AsyncAutocomplete } from '../AsyncAutocomplete/AsyncAutocomplete';
import { ResourceAvatar } from '../ResourceAvatar/ResourceAvatar';

/**
 * Search parameter overrides for specific resource types.
 * Use this to specify the search parameter to use for a given resource type.
 * Otherwise it will fallback to "name" if the resource type is in NAME_RESOURCE_TYPES.
 * Otherwise it will fallback to "_id".
 */
const SEARCH_CODES: Record<string, string> = {
  Device: 'device-name',
  Observation: 'code',
  Subscription: 'criteria',
  User: 'email:contains',
};

/**
 * Resource types that should use the "name" search parameter.
 * This is the full list of resource types that have a "name" search parameter.
 * Otherwise it will fallback to "_id".
 */
const NAME_RESOURCE_TYPES = [
  'AccessPolicy',
  'Account',
  'ActivityDefinition',
  'Bot',
  'CapabilityStatement',
  'CareTeam',
  'ClientApplication',
  'CodeSystem',
  'CompartmentDefinition',
  'ConceptMap',
  'EffectEvidenceSynthesis',
  'Endpoint',
  'EventDefinition',
  'Evidence',
  'EvidenceVariable',
  'ExampleScenario',
  'GraphDefinition',
  'Group',
  'HealthcareService',
  'ImplementationGuide',
  'InsurancePlan',
  'Library',
  'Location',
  'Measure',
  'MedicinalProduct',
  'MessageDefinition',
  'NamingSystem',
  'OperationDefinition',
  'Organization',
  'Patient',
  'Person',
  'PlanDefinition',
  'Practitioner',
  'Project',
  'Questionnaire',
  'RelatedPerson',
  'ResearchDefinition',
  'ResearchElementDefinition',
  'ResearchStudy',
  'RiskEvidenceSynthesis',
  'SearchParameter',
  'StructureDefinition',
  'StructureMap',
  'TerminologyCapabilities',
  'TestScript',
  'UserConfiguration',
  'ValueSet',
];

/**
 * Converts a FHIR resource to an AsyncAutocomplete option.
 * @param resource - The FHIR resource.
 * @returns An AsyncAutocompleteOption for the resource.
 */
function toOption<T extends Resource>(resource: T): AsyncAutocompleteOption<T> {
  return {
    value: getReferenceString(resource) ?? '',
    label: getDisplayString(resource),
    resource,
  };
}

/**
 * Returns the search parameter to use for the given resource type.
 * If the resource type is in SEARCH_CODES, then that value is used.
 * Otherwise, if the resource type is in NAME_RESOURCE_TYPES, then "name" is used.
 * Otherwise, "_id" is used.
 * @param resourceType - The FHIR resource type.
 * @returns The search parameter to use for the autocomplete input.
 */
function getSearchParamForResourceType(resourceType: string): string {
  return SEARCH_CODES[resourceType] ?? (NAME_RESOURCE_TYPES.includes(resourceType) ? 'name' : '_id');
}

/**
 * Default item component for resource autocomplete inputs.
 * Displays the resource avatar, display name, and birth date or ID.
 */
export const DefaultResourceItemComponent = forwardRef<HTMLDivElement, AsyncAutocompleteOption<Resource>>(
  ({ label, resource, active: _active, ...others }: AsyncAutocompleteOption<Resource>, ref) => {
    return (
      <div ref={ref} {...others}>
        <Group wrap="nowrap">
          <ResourceAvatar value={resource} />
          <div>
            <Text>{label}</Text>
            <Text size="xs" c="dimmed">
              {(resource as Patient).birthDate || resource.id}
            </Text>
          </div>
        </Group>
      </div>
    );
  }
);

DefaultResourceItemComponent.displayName = 'DefaultResourceItemComponent';

export interface MultiResourceInputProps<T extends Resource = Resource> {
  readonly resourceType: T['resourceType'];
  readonly name: string;
  /**
   * Initial selected values. Each entry may be a full resource or a reference that will be
   * resolved on mount. Treated as uncontrolled — changes after mount are ignored.
   */
  readonly defaultValue?: (T | Reference<T>)[];
  /**
   * The selected values, each a full resource or a reference to resolve. Passing this (`[]` for none)
   * makes the input controlled; see `AsyncAutocompleteProps.value`. A reference that cannot be read
   * is left out of the selection.
   */
  readonly value?: readonly (T | Reference<T>)[];
  readonly searchCriteria?: Record<string, string>;
  /** The search parameter, with any modifier, that the typed text is sent as (e.g. `name:contains`). Defaults to one chosen by resource type. */
  readonly searchParam?: string;
  readonly placeholder?: string;
  readonly required?: boolean;
  readonly itemComponent?: (props: AsyncAutocompleteOption<T>) => JSX.Element | ReactNode;
  /** Called whenever the selection changes. Receives the full array of selected resources. */
  readonly onChange?: (value: T[]) => void;
  readonly disabled?: boolean;
  readonly label?: AsyncAutocompleteProps<T>['label'];
  /**
   * Names the field for assistive technology, for use instead of a visible `label` (don't pass both). The name
   * goes on the search box and on a group around the whole field, which keeps the chosen resources named while the
   * search box is hidden (disabled or at `maxValues`).
   */
  readonly 'aria-label'?: AsyncAutocompleteProps<T>['aria-label'];
  readonly error?: AsyncAutocompleteProps<T>['error'];
  /** Maximum number of resources that can be selected. Defaults to uncapped. */
  readonly maxValues?: number;
  /** Render the options dropdown inside the DOM tree (not a portal); defaults to portalled. */
  readonly withinPortal?: boolean;
  /** Whether to show a button that clears the whole selection. Defaults to true. */
  readonly clearable?: boolean;
}

export function MultiResourceInput<T extends Resource = Resource>(
  props: MultiResourceInputProps<T>
): JSX.Element | null {
  const medplum = useMedplum();
  const { resourceType, searchCriteria, searchParam } = props;
  const ItemComponent = props.itemComponent ?? DefaultResourceItemComponent;
  const onChange = props.onChange;
  const controlled = props.value !== undefined;
  const { resources: valueResources, remember } = useControlledResources(props.value);

  // Capture initial defaultValue at mount — treated as uncontrolled (initial-only).
  // The Mantine MultiSelect component does not reliably handle changes to defaultValue after mount.
  const initialDefaultValue = useRef(controlled ? undefined : props.defaultValue);

  // undefined = still resolving references, [] = ready with no defaults, T[] = ready with resolved resources
  const [defaultResources, setDefaultResources] = useState<T[] | undefined>(
    controlled || !props.defaultValue || props.defaultValue.length === 0 ? [] : undefined
  );

  useEffect(() => {
    let cancelled = false;
    const items = initialDefaultValue.current;

    if (items && items.length > 0) {
      Promise.allSettled(
        items.map((item): Promise<T> => {
          if (isResource(item)) {
            return Promise.resolve(item);
          }
          if (isReference(item)) {
            const ref: Reference<T> = item;
            return medplum.readReference(ref);
          }
          return Promise.reject(new Error('Not a resolvable item'));
        })
      )
        .then((settled) => {
          if (!cancelled) {
            setDefaultResources(settled.filter((r) => r.status === 'fulfilled').map((r) => r.value));
          }
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
    };
  }, [medplum]);

  const loadValues = useCallback(
    async (input: string, signal: AbortSignal): Promise<T[]> => {
      const searchParams = new URLSearchParams({
        [searchParam ?? getSearchParamForResourceType(resourceType)]: input ?? '',
        _count: '10',
        ...searchCriteria,
      });

      const resources = await medplum.searchResources(resourceType, searchParams, { signal });
      return resources as unknown as T[];
    },
    [medplum, resourceType, searchCriteria, searchParam]
  );

  const handleChange = useCallback(
    (newResources: T[]) => {
      if (controlled) {
        remember(newResources);
      }
      if (onChange) {
        onChange(newResources);
      }
    },
    [controlled, remember, onChange]
  );

  if (defaultResources === undefined) {
    // Default references are still resolving — defer render to avoid
    // Mantine MultiSelect issues with defaultValue changing after mount.
    return null;
  }

  return (
    <AsyncAutocomplete<T>
      disabled={props.disabled}
      name={props.name}
      label={props.label}
      aria-label={props['aria-label']}
      error={props.error}
      required={props.required}
      itemComponent={ItemComponent}
      defaultValue={defaultResources}
      value={valueResources}
      placeholder={props.placeholder}
      maxValues={props.maxValues}
      toOption={toOption}
      loadOptions={loadValues}
      onChange={handleChange}
      withinPortal={props.withinPortal}
      clearable={props.clearable ?? true}
    />
  );
}

/**
 * Resolves a controlled `value` to resources. Resources the user picks are remembered by reference
 * string, so a pick the parent stores as a reference comes back without a refetch. While a reference
 * is being read, the last fully resolved selection is shown.
 * @param value - The controlled value, or undefined when uncontrolled.
 * @returns The resources to show, and `remember` for resources the user picked.
 */
function useControlledResources<T extends Resource>(
  value: readonly (T | Reference<T>)[] | undefined
): { resources: T[] | undefined; remember: (resources: T[]) => void } {
  const medplum = useMedplum();
  // null marks a reference that could not be read
  const [known, setKnown] = useState<Record<string, T | null>>({});

  const remember = useCallback((resources: T[]) => {
    setKnown((prev) => {
      let next = prev;
      for (const resource of resources) {
        const key = getReferenceString(resource);
        if (key && prev[key] !== resource) {
          next = next === prev ? { ...prev } : next;
          next[key] = resource;
        }
      }
      return next;
    });
  }, []);

  const { resolved, pendingKey } = useMemo(() => {
    if (!value) {
      return { resolved: undefined, pendingKey: '' };
    }
    const resolved: T[] = [];
    const pending = new Set<string>();
    for (const item of value) {
      if (isResource<T>(item)) {
        resolved.push(item);
      } else if (isReference<T>(item)) {
        const resource = item.reference in known ? known[item.reference] : medplum.getCachedReference(item);
        if (resource) {
          resolved.push(resource);
        } else if (resource === undefined) {
          pending.add(item.reference);
        }
      }
    }
    return { resolved, pendingKey: pending.size > 0 ? JSON.stringify([...pending]) : '' };
  }, [medplum, value, known]);

  useEffect(() => {
    if (!pendingKey) {
      return;
    }
    const references: string[] = JSON.parse(pendingKey);
    Promise.allSettled(references.map((reference) => medplum.readReference<T>({ reference })))
      .then((results) => {
        setKnown((prev) => {
          const next = { ...prev };
          results.forEach((result, i) => {
            next[references[i]] = result.status === 'fulfilled' ? result.value : null;
          });
          return next;
        });
      })
      .catch(() => {});
  }, [medplum, pendingKey]);

  const [lastResolved, setLastResolved] = useState(resolved);
  if (!pendingKey && resolved !== lastResolved) {
    setLastResolved(resolved);
  }

  return { resources: pendingKey ? lastResolved : resolved, remember };
}
