// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import type { Location, Reference } from '@medplum/fhirtypes';
import type { AsyncAutocompleteOption } from '@medplum/react';
import { MultiResourceInput, ResourceInput } from '@medplum/react';
import type { JSX } from 'react';
import { AppointmentOptionRow } from './AppointmentFinder/AppointmentOptionRow';
import { SERVICE_FACILITY_SEARCH_CRITERIA, SERVICE_FACILITY_SEARCH_PARAM } from './constants';

export interface ServiceFacilityInputProps {
  readonly label: string;
  readonly placeholder: string;
  /** Narrows which sites to offer. Defaults to every site, inactive ones included. */
  readonly searchCriteria?: Record<string, string>;
  /** Read once, at mount. */
  readonly defaultValue?: WithId<Location> | Reference<Location>;
  readonly onChange: (location: WithId<Location> | undefined) => void;
  /** Whether to show a button that clears the choice. Defaults to false. */
  readonly clearable?: boolean;
  /** Whether the field is marked required. Defaults to false. */
  readonly required?: boolean;
}

/**
 * Chooses one of the sites scheduling offers, listed by name alone.
 * @param props - The React props.
 * @returns The field.
 */
export function ServiceFacilityInput(props: Readonly<ServiceFacilityInputProps>): JSX.Element {
  return (
    <ResourceInput<WithId<Location>>
      resourceType="Location"
      name="serviceFacility"
      label={props.label}
      placeholder={props.placeholder}
      searchCriteria={props.searchCriteria ?? SERVICE_FACILITY_SEARCH_CRITERIA}
      searchParam={SERVICE_FACILITY_SEARCH_PARAM}
      defaultValue={props.defaultValue as WithId<Location> | Reference<WithId<Location>> | undefined}
      itemComponent={ServiceFacilityItem}
      onChange={props.onChange}
      clearable={props.clearable ?? false}
      required={props.required}
    />
  );
}

export interface ServiceFacilitiesInputProps {
  readonly label: string;
  readonly placeholder: string;
  /** Narrows which sites to offer. Defaults to every site, inactive ones included. */
  readonly searchCriteria?: Record<string, string>;
  /** Read once, at mount. */
  readonly defaultValue?: readonly (WithId<Location> | Reference<Location>)[];
  readonly onChange: (locations: WithId<Location>[]) => void;
  /** Whether the field is marked required. Defaults to false. */
  readonly required?: boolean;
}

/**
 * Chooses any number of the sites scheduling offers, for a field that filters rather than books.
 * @param props - The React props.
 * @returns The field.
 */
export function ServiceFacilitiesInput(props: Readonly<ServiceFacilitiesInputProps>): JSX.Element {
  return (
    <MultiResourceInput<WithId<Location>>
      resourceType="Location"
      name="serviceFacilities"
      label={props.label}
      placeholder={props.placeholder}
      searchCriteria={props.searchCriteria ?? SERVICE_FACILITY_SEARCH_CRITERIA}
      searchParam={SERVICE_FACILITY_SEARCH_PARAM}
      defaultValue={props.defaultValue as (WithId<Location> | Reference<WithId<Location>>)[] | undefined}
      itemComponent={ServiceFacilityItem}
      onChange={props.onChange}
      clearable={false}
      required={props.required}
    />
  );
}

export function ServiceFacilityItem(props: Readonly<AsyncAutocompleteOption<Location>>): JSX.Element {
  // Undefined rather than false, so rows not chosen keep no room for the check.
  return <AppointmentOptionRow label={props.label} active={props.active || undefined} />;
}
