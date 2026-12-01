// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Stack } from '@mantine/core';
import type { WithId } from '@medplum/core';
import type { HealthcareService, Location, Reference } from '@medplum/fhirtypes';
import type { JSX } from 'react';
import { useCallback, useState } from 'react';
import { AppointmentServiceSelect } from '../AppointmentFinder/AppointmentServiceSelect';
import { isServiceKeptAtLocation } from '../AppointmentFinder/AppointmentServiceSelect.utils';
import { BOOKABLE_SERVICE_FACILITY_SEARCH_CRITERIA } from '../constants';
import { ServiceFacilityInput } from '../ServiceFacilityInput';

/**
 * The chosen filter values, used to constrain visible Schedules and Appointments.
 */
export interface CalendarFilterValues {
  /**
   * The chosen site, or absent until one is chosen: no calendars are shown without one.
   * A reference only when it is the site the filters started on and the user has not
   * changed it.
   */
  readonly serviceFacility?: WithId<Location> | (Reference<Location> & { reference: string });
  /** The chosen visit type, or absent for every visit type. */
  readonly service?: WithId<HealthcareService>;
}

export interface CalendarFiltersProps {
  /**
   * What the filters start on. Read once on mount, and not reported through
   * `onChange`: the caller already holds it.
   */
  readonly defaultValue?: CalendarFilterValues;
  /** Reports both filters, whichever one changed. */
  readonly onChange: (values: CalendarFilterValues) => void;
}

/**
 * Fields narrowing which calendars and appointments are visible
 *
 * Typeaheads rather than lists: a tenant might have dozens of sites or visit
 * types. The same pickers the booking form uses, so a visit type is searched
 * for the same way wherever it is chosen.
 *
 * The filters are not peers. A site decides which visit types are available
 * there, so choosing a site drops a chosen visit type the new site does not
 * hold — the same rule `AppointmentProposalForm` applies when its site
 * changes. A visit type never changes the sites on offer, and is not offered
 * until there is a site.
 *
 * @param props - Component props
 * @returns A React Node with the Service Facility and Visit Type fields in it
 */
export function CalendarFilters(props: CalendarFiltersProps): JSX.Element {
  const { defaultValue, onChange } = props;
  const [serviceFacility, setServiceFacility] = useState<CalendarFilterValues['serviceFacility']>(
    defaultValue?.serviceFacility
  );
  const [service, setService] = useState<WithId<HealthcareService> | undefined>(defaultValue?.service);

  // Key to remount field relying on `defaultValue` on change
  // see: https://github.com/medplum/medplum/issues/10288
  const [serviceFieldKey, setServiceFieldKey] = useState(0);

  const selectServiceFacility = useCallback(
    (next: WithId<Location> | undefined): void => {
      setServiceFacility(next);
      // Clear a service selection if it is not available at the newly selected service facility.
      // With no facility it is kept, unoffered, for the next one to be checked against.
      const kept = service && isServiceKeptAtLocation(service, next) ? service : undefined;
      if (kept !== service) {
        setService(undefined);
        setServiceFieldKey((key) => key + 1);
      }
      onChange({ serviceFacility: next, service: kept });
    },
    [onChange, service]
  );

  const selectService = useCallback(
    (next: WithId<HealthcareService> | undefined): void => {
      setService(next);
      onChange({ serviceFacility, service: next });
    },
    [serviceFacility, onChange]
  );

  return (
    <Stack gap="xs">
      <ServiceFacilityInput
        label="Service Facility"
        placeholder="Choose a service facility"
        searchCriteria={BOOKABLE_SERVICE_FACILITY_SEARCH_CRITERIA}
        defaultValue={serviceFacility}
        onChange={selectServiceFacility}
        required
      />
      <AppointmentServiceSelect
        key={serviceFieldKey}
        label="Visit Type"
        placeholder="All visit types"
        required={false}
        serviceFacility={serviceFacility}
        defaultValue={service}
        onChange={selectService}
        disabled={!serviceFacility}
      />
    </Stack>
  );
}
