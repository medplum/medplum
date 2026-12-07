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
  /** Whether the booking form decides what the calendar shows, in place of the filters. */
  readonly formDrives: boolean;
  /** The site the filters start on. */
  readonly defaultServiceFacility?: CalendarFilterSite;
}

export interface CalendarFiltersState {
  /** The filters pane's values. */
  readonly filters: CalendarFilterValues;
  /** Changes when the filters move other than through their fields, for the fields to start over on. */
  readonly fieldsKey: number;
  /** Takes the values the filter fields report. */
  readonly changeFilters: (values: CalendarFilterValues) => void;
  /**
   * What narrows the calendars listed and the appointments drawn: the filters, or the form's site
   * alone while the form drives, as a visit type chosen to book hides no appointments.
   */
  readonly applied: CalendarFilterValues;
  /** The visit types the calendars are searched for: the form's while it drives. */
  readonly searchedServices: readonly WithId<HealthcareService>[] | undefined;
}

/**
 * Holds the filters pane's values, and shares their first site with the booking draft: a site chosen in
 * the form becomes the filters' first, and the filters' first is the site the form opens on.
 *
 * @param options - The draft, whether its form drives the calendar, and the site to start on.
 * @returns The filters, and what narrows the calendar now.
 */
export function useCalendarFilters(options: CalendarFiltersOptions): CalendarFiltersState {
  const { draft, formDrives, defaultServiceFacility } = options;
  const { serviceFacility, service, reset } = draft;
  const [filters, setFilters] = useState<CalendarFilterValues>(() =>
    defaultServiceFacility ? { serviceFacilities: [defaultServiceFacility] } : {}
  );
  const [fieldsKey, setFieldsKey] = useState(0);

  const formSite = isFilterSite(serviceFacility) ? serviceFacility : undefined;
  const formSiteKey = formSite && getReferenceString(formSite);
  const formSiteChanged = useChanged(formSiteKey);
  if (formSiteChanged) {
    const next = withFirstSite(filters, formSite);
    if (next !== filters) {
      setFilters(next);
      setFieldsKey((key) => key + 1);
    }
  }

  // While the form doesn't drive, its draft holds nothing but the site, and that follows the filters' first:
  // after the filters change, and after the form was closed with its site cleared from among several.
  // An effect, as `reset` can't run during render; nothing shows the draft until the pane opens.
  const { serviceFacilities: filterSites, services: filterServices } = filters;
  const firstSite = filterSites?.[0];
  const firstSiteKey = firstSite && getReferenceString(firstSite);
  useEffect(() => {
    if (!formDrives && firstSiteKey !== formSiteKey) {
      reset({ defaultServiceFacility: firstSite });
    }
  }, [formDrives, firstSite, firstSiteKey, formSiteKey, reset]);

  // The same lists while their values hold, so the calendar search keyed on them doesn't run again when
  // the filters follow the form or the panes hand the calendar over.
  const formSites = useMemo(() => formSite && [formSite], [formSite]);
  const formFacilities =
    filterSites?.length === 1 && getReferenceString(filterSites[0]) === formSiteKey ? filterSites : formSites;
  const formFilters = useMemo(() => ({ serviceFacilities: formFacilities }), [formFacilities]);
  const formServices = useMemo(() => service && [service], [service]);
  const searchedFilterServices = filterServices?.length ? filterServices : undefined;

  return {
    filters,
    fieldsKey,
    changeFilters: setFilters,
    applied: formDrives ? formFilters : filters,
    searchedServices: formDrives ? formServices : searchedFilterServices,
  };
}

function isFilterSite(site: Reference<Location> | WithId<Location> | undefined): site is CalendarFilterSite {
  return isResourceWithId(site) || isReference(site);
}
