// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { getReferenceString, isReference, isResourceWithId } from '@medplum/core';
import type { HealthcareService, Location, Reference } from '@medplum/fhirtypes';
import { useEffect, useMemo, useState } from 'react';
import type { BookingDraft } from '../AppointmentFinder/useBookingDraft';
import { useChanged } from '../hooks/useChanged';
import type { CalendarFilterSite, CalendarFilterValues } from './CalendarFilters';

export interface CalendarFiltersOptions {
  /** The booking pane's draft. */
  readonly draft: BookingDraft;
  /** Whether the booking pane is open. */
  readonly bookingOpen: boolean;
  /** Whether the booking pane is open on Book Appointment. */
  readonly formShown: boolean;
  /** The service facility the filters start on. */
  readonly defaultServiceFacility?: CalendarFilterSite;
}

export interface CalendarFiltersState {
  /** The filters pane's values. */
  readonly filters: CalendarFilterValues;
  /** Takes the values the filter fields report. */
  readonly changeFilters: (values: CalendarFilterValues) => void;
  /**
   * Whether the calendar follows the booking form rather than the filters: while the form is on
   * show and has a service facility.
   */
  readonly calendarFollowsForm: boolean;
  /**
   * What narrows the calendars listed and the appointments drawn. While the calendar follows the
   * form, that's the form's service facility alone: a visit type chosen to book hides no appointments.
   */
  readonly activeFilters: CalendarFilterValues;
  /** The visit types the calendars are searched for: the form's while the calendar follows it. */
  readonly searchedServices: readonly WithId<HealthcareService>[] | undefined;
}

/**
 * Holds the filters pane's values, and shares a service facility with the booking form. A facility
 * picked in the form becomes the filters' only value. The form opens on the filters' facility when
 * they hold exactly one, and blank otherwise. Until the form has a facility, the filters keep
 * deciding the calendar.
 *
 * @param options - The draft, whether its pane is open and its form shown, and the facility to start on.
 * @returns The filters, and what narrows the calendar now.
 */
export function useCalendarFilters(options: CalendarFiltersOptions): CalendarFiltersState {
  const { draft, bookingOpen, formShown, defaultServiceFacility } = options;
  const { serviceFacility, service, reset } = draft;
  const [filters, setFilters] = useState<CalendarFilterValues>(() =>
    defaultServiceFacility ? { serviceFacilities: [defaultServiceFacility] } : {}
  );
  const { serviceFacilities: filterSites, services: filterServices } = filters;
  const onlyFilterSite = filterSites?.length === 1 ? filterSites[0] : undefined;
  const onlyFilterSiteKey = onlyFilterSite && getReferenceString(onlyFilterSite);

  const formSite = isFilterSite(serviceFacility) ? serviceFacility : undefined;
  const formSiteKey = formSite && getReferenceString(formSite);
  const formSiteChanged = useChanged(formSiteKey);
  // Only while the pane is open: while it is closed, the draft's facility follows the filters'.
  if (bookingOpen && formSiteChanged && formSite && formSiteKey !== onlyFilterSiteKey) {
    setFilters({ serviceFacilities: [formSite] });
  }

  // In an effect because `reset` can't run during render. That's safe: the draft isn't on screen while
  // the pane is closed.
  useEffect(() => {
    if (!bookingOpen && onlyFilterSiteKey !== formSiteKey) {
      reset({ defaultServiceFacility: onlyFilterSite });
    }
  }, [bookingOpen, onlyFilterSite, onlyFilterSiteKey, formSiteKey, reset]);

  // The calendar search runs again whenever either list changes. Reusing the filters' lists when they
  // hold just the form's facility or visit type keeps a handover between the panes from repeating a
  // search for the same calendars. A handover to other visit types is a different search, and runs.
  const formSiteList = useMemo(() => formSite && [formSite], [formSite]);
  const formSites = onlyFilterSiteKey && onlyFilterSiteKey === formSiteKey ? filterSites : formSiteList;
  const formFilters = useMemo(() => ({ serviceFacilities: formSites }), [formSites]);
  const formServiceList = useMemo(() => service && [service], [service]);
  const formServices =
    service && filterServices?.length === 1 && filterServices[0].id === service.id ? filterServices : formServiceList;
  const nonEmptyFilterServices = filterServices?.length ? filterServices : undefined;

  const calendarFollowsForm = formShown && formSite !== undefined;
  return {
    filters,
    changeFilters: setFilters,
    calendarFollowsForm,
    activeFilters: calendarFollowsForm ? formFilters : filters,
    searchedServices: calendarFollowsForm ? formServices : nonEmptyFilterServices,
  };
}

function isFilterSite(site: Reference<Location> | WithId<Location> | undefined): site is CalendarFilterSite {
  return isResourceWithId(site) || isReference(site);
}
