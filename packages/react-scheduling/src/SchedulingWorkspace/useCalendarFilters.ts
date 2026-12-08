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
  /** The booking pane's draft, which shares its service facility with the filters. */
  readonly bookingDraft: BookingDraft;
  /** Whether the booking pane is open. */
  readonly bookingOpen: boolean;
  /** The draft of the form on show, if any: the booking form's or the reschedule form's. */
  readonly formDraft: BookingDraft | undefined;
  /** The service facility the filters start on. */
  readonly defaultServiceFacility?: CalendarFilterSite;
}

export interface CalendarFiltersState {
  /** The filters pane's values. */
  readonly filters: CalendarFilterValues;
  /** Takes the values the filter fields report. */
  readonly changeFilters: (values: CalendarFilterValues) => void;
  /**
   * Whether the calendar follows the form on show rather than the filters: while there is one and it
   * has a service facility.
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
 * picked in the booking form becomes the filters' only value. The form opens on the filters' facility
 * when they hold exactly one, and blank otherwise. While a form is on show and has a facility, it
 * decides the calendar; until then, the filters do.
 *
 * @param options - The booking draft, whether its pane is open, the form on show, and the facility to start on.
 * @returns The filters, and what narrows the calendar now.
 */
export function useCalendarFilters(options: CalendarFiltersOptions): CalendarFiltersState {
  const { bookingDraft, bookingOpen, formDraft, defaultServiceFacility } = options;
  const { serviceFacility, reset } = bookingDraft;
  const [filters, setFilters] = useState<CalendarFilterValues>(() =>
    defaultServiceFacility ? { serviceFacilities: [defaultServiceFacility] } : {}
  );
  const { serviceFacilities: filterSites, services: filterServices } = filters;
  const onlyFilterSite = filterSites?.length === 1 ? filterSites[0] : undefined;
  const onlyFilterSiteKey = onlyFilterSite && getReferenceString(onlyFilterSite);

  const bookingSite = isFilterSite(serviceFacility) ? serviceFacility : undefined;
  const bookingSiteKey = bookingSite && getReferenceString(bookingSite);
  const bookingSiteChanged = useChanged(bookingSiteKey);
  // Only while the pane is open: while it is closed, the draft's facility follows the filters'.
  if (bookingOpen && bookingSiteChanged && bookingSite && bookingSiteKey !== onlyFilterSiteKey) {
    setFilters({ serviceFacilities: [bookingSite] });
  }

  // In an effect because `reset` can't run during render. That's safe: the draft isn't on screen while
  // the pane is closed.
  useEffect(() => {
    if (!bookingOpen && onlyFilterSiteKey !== bookingSiteKey) {
      reset({ defaultServiceFacility: onlyFilterSite });
    }
  }, [bookingOpen, onlyFilterSite, onlyFilterSiteKey, bookingSiteKey, reset]);

  // The calendar search runs again whenever either list changes. Reusing the filters' lists when they
  // hold just the form's facility or visit type keeps a handover between the panes from repeating a
  // search for the same calendars. A handover to other visit types is a different search, and runs.
  const formFacility = formDraft?.serviceFacility;
  const formSite = isFilterSite(formFacility) ? formFacility : undefined;
  const formSiteKey = formSite && getReferenceString(formSite);
  const formSiteList = useMemo(() => formSite && [formSite], [formSite]);
  const formSites = onlyFilterSiteKey && onlyFilterSiteKey === formSiteKey ? filterSites : formSiteList;
  const formFilters = useMemo(() => ({ serviceFacilities: formSites }), [formSites]);
  const formService = formDraft?.service;
  const formServiceList = useMemo(() => formService && [formService], [formService]);
  const formServices =
    formService && filterServices?.length === 1 && filterServices[0].id === formService.id
      ? filterServices
      : formServiceList;
  const nonEmptyFilterServices = filterServices?.length ? filterServices : undefined;

  const calendarFollowsForm = formSite !== undefined;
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
