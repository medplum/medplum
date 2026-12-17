// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { getReferenceString, isReference, isResourceWithId } from '@medplum/core';
import type { HealthcareService, Location, Reference } from '@medplum/fhirtypes';
import { useCallback, useMemo, useState } from 'react';
import type { FormFiltersControl } from './CalendarControl';
import type { CalendarFilterSite, CalendarFilterValues } from './CalendarFilters';

export interface CalendarFiltersOptions {
  /** The filters the form on show sets, if any: its service facility, visit type and the people it names. */
  readonly formFilters: FormFiltersControl | undefined;
  /** The service facility the filters start on. */
  readonly defaultServiceFacility?: CalendarFilterSite;
}

export interface CalendarFiltersState {
  /** The filters pane's values. */
  readonly filters: CalendarFilterValues;
  /** Takes the values the filter fields report. */
  readonly changeFilters: (values: CalendarFilterValues) => void;
  /** The filters' service facility when they hold exactly one, for a form to open on. */
  readonly onlyServiceFacility: CalendarFilterSite | undefined;
  /**
   * Takes a service facility picked in a form: it becomes the filters' only value, dropping their visit
   * types, so the calendar stays on it once the form closes. Picking the one they already hold alone
   * changes nothing, so their visit types stay.
   */
  readonly pickServiceFacility: (serviceFacility: CalendarFilterSite) => void;
  /** Whether the calendar follows the form's filters rather than the pane's: while the form has a service facility. */
  readonly calendarFollowsForm: boolean;
  /**
   * What narrows the calendars listed and the appointments drawn. While the calendar follows the
   * form, that's its service facility alone: a visit type chosen to book hides no appointments.
   */
  readonly activeFilters: CalendarFilterValues;
  /** The visit types the calendars are searched for: the form's while the calendar follows it. */
  readonly searchedServices: readonly WithId<HealthcareService>[] | undefined;
}

/**
 * Holds the filters pane's values, and decides between them and the filters the form on show sets:
 * while the form has a service facility, the calendar follows it, and otherwise the filters pane
 * decides.
 *
 * @param options - The form's filters, and the facility to start on.
 * @returns The filters, and what narrows the calendar now.
 */
export function useCalendarFilters(options: CalendarFiltersOptions): CalendarFiltersState {
  const { formFilters, defaultServiceFacility } = options;
  const [filters, setFilters] = useState<CalendarFilterValues>(() =>
    defaultServiceFacility ? { serviceFacilities: [defaultServiceFacility] } : {}
  );
  const { serviceFacilities: filterSites, services: filterServices } = filters;
  const onlyFilterSite = filterSites?.length === 1 ? filterSites[0] : undefined;
  const onlyFilterSiteKey = onlyFilterSite && getReferenceString(onlyFilterSite);

  const pickServiceFacility = useCallback((serviceFacility: CalendarFilterSite): void => {
    setFilters((previous) => {
      const sites = previous.serviceFacilities;
      return sites?.length === 1 && getReferenceString(sites[0]) === getReferenceString(serviceFacility)
        ? previous
        : { serviceFacilities: [serviceFacility] };
    });
  }, []);

  const formFacility = formFilters?.serviceFacility;
  const formSite = isFilterSite(formFacility) ? formFacility : undefined;
  const formSiteKey = formSite && getReferenceString(formSite);
  const service = formFilters?.service;

  // The calendar search runs again whenever either list changes. Reusing the filters' lists when they
  // hold just the form's facility or visit type keeps a handover between the panes from repeating a
  // search for the same calendars. A handover to other visit types is a different search, and runs.
  const formSiteList = useMemo(() => formSite && [formSite], [formSite]);
  const formSites = onlyFilterSiteKey && onlyFilterSiteKey === formSiteKey ? filterSites : formSiteList;
  const formFilterValues = useMemo(() => ({ serviceFacilities: formSites }), [formSites]);
  const formServiceList = useMemo(() => service && [service], [service]);
  const formServices =
    service && filterServices?.length === 1 && filterServices[0].id === service.id ? filterServices : formServiceList;
  const nonEmptyFilterServices = filterServices?.length ? filterServices : undefined;

  const calendarFollowsForm = formSite !== undefined;
  return {
    filters,
    changeFilters: setFilters,
    onlyServiceFacility: onlyFilterSite,
    pickServiceFacility,
    calendarFollowsForm,
    activeFilters: calendarFollowsForm ? formFilterValues : filters,
    searchedServices: calendarFollowsForm ? formServices : nonEmptyFilterServices,
  };
}

function isFilterSite(site: Reference<Location> | WithId<Location> | undefined): site is CalendarFilterSite {
  return isResourceWithId(site) || isReference(site);
}
