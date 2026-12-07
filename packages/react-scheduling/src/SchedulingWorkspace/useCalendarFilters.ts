// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { getReferenceString, isReference, isResourceWithId } from '@medplum/core';
import type { HealthcareService, Location, Reference } from '@medplum/fhirtypes';
import { useEffect, useMemo, useState } from 'react';
import type { BookingDraft } from '../AppointmentFinder/useBookingDraft';
import { useChanged } from '../hooks/useChanged';
import type { CalendarFilterSite, CalendarFilterValues } from './CalendarFilters';
import { withFirstSite } from './SchedulingWorkspace.utils';

export interface CalendarFiltersOptions {
  /** The booking pane's draft, whose site is the filters' first. */
  readonly draft: BookingDraft;
  /** Whether the booking pane is open, showing the draft rather than following the filters. */
  readonly bookingOpen: boolean;
  /** Whether the calendar follows the booking form rather than the filters. */
  readonly calendarFollowsForm: boolean;
  /** The site the filters start on. */
  readonly defaultServiceFacility?: CalendarFilterSite;
}

export interface CalendarFiltersState {
  /** The filters pane's values. */
  readonly filters: CalendarFilterValues;
  /** The key for `CalendarFilters`, changed when the form moves the filters so their fields start over. */
  readonly filterFieldsKey: number;
  /** Takes the values the filter fields report. */
  readonly changeFilters: (values: CalendarFilterValues) => void;
  /**
   * What narrows the calendars listed and the appointments drawn: the filters, or the form's site
   * alone while the calendar follows the form, as a visit type chosen to book hides no appointments.
   */
  readonly activeFilters: CalendarFilterValues;
  /** The visit types the calendars are searched for: the form's while the calendar follows it. */
  readonly searchedServices: readonly WithId<HealthcareService>[] | undefined;
}

/**
 * Holds the filters pane's values, and shares their first site with the booking draft: a site chosen in
 * the form becomes the filters' first, and the filters' first is the site the form opens on.
 *
 * @param options - The draft, whether its pane is open and the calendar follows its form, and the site to start on.
 * @returns The filters, and what narrows the calendar now.
 */
export function useCalendarFilters(options: CalendarFiltersOptions): CalendarFiltersState {
  const { draft, bookingOpen, calendarFollowsForm, defaultServiceFacility } = options;
  const { serviceFacility, service, reset } = draft;
  const [filters, setFilters] = useState<CalendarFilterValues>(() =>
    defaultServiceFacility ? { serviceFacilities: [defaultServiceFacility] } : {}
  );
  const [filterFieldsKey, setFilterFieldsKey] = useState(0);

  const formSite = isFilterSite(serviceFacility) ? serviceFacility : undefined;
  const formSiteKey = formSite && getReferenceString(formSite);
  if (useChanged(formSiteKey)) {
    const next = withFirstSite(filters, formSite);
    if (next !== filters) {
      setFilters(next);
      setFilterFieldsKey((key) => key + 1);
    }
  }

  // While the pane is closed, the draft holds nothing but the site, and that follows the
  // filters' first: after the filters change, and after the form was closed with its site cleared from
  // among several. An effect, as `reset` can't run during render; nothing shows the draft until the pane opens.
  const { serviceFacilities: filterSites, services: filterServices } = filters;
  const firstSite = filterSites?.[0];
  const firstSiteKey = firstSite && getReferenceString(firstSite);
  useEffect(() => {
    if (!bookingOpen && firstSiteKey !== formSiteKey) {
      reset({ defaultServiceFacility: firstSite });
    }
  }, [bookingOpen, firstSite, firstSiteKey, formSiteKey, reset]);

  // The same lists while their values hold, so the calendar search keyed on them doesn't run again when
  // the filters follow the form or the panes hand the calendar over.
  const formSiteList = useMemo(() => formSite && [formSite], [formSite]);
  const filtersHoldOnlyFormSite = filterSites?.length === 1 && getReferenceString(filterSites[0]) === formSiteKey;
  const formFilters = useMemo(
    () => ({ serviceFacilities: filtersHoldOnlyFormSite ? filterSites : formSiteList }),
    [filtersHoldOnlyFormSite, filterSites, formSiteList]
  );
  const formServices = useMemo(() => service && [service], [service]);
  const nonEmptyFilterServices = filterServices?.length ? filterServices : undefined;

  return {
    filters,
    filterFieldsKey,
    changeFilters: setFilters,
    activeFilters: calendarFollowsForm ? formFilters : filters,
    searchedServices: calendarFollowsForm ? formServices : nonEmptyFilterServices,
  };
}

function isFilterSite(site: Reference<Location> | WithId<Location> | undefined): site is CalendarFilterSite {
  return isResourceWithId(site) || isReference(site);
}
