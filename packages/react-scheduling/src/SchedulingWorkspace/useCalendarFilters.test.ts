// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { act, renderHook } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { MainClinic, SatelliteClinic, UltrasoundImagingService } from '../stories/scheduling';
import { useCalendarFilters } from './useCalendarFilters';

describe('useCalendarFilters', () => {
  test('Leaves the calendar on the filters pane while the form has no service facility', () => {
    const formFilters = { serviceFacility: undefined, service: UltrasoundImagingService, selections: {} };
    const { result } = renderHook(() => useCalendarFilters({ formFilters, defaultServiceFacility: MainClinic }));

    expect(result.current.calendarFollowsForm).toBe(false);
    expect(result.current.activeFilters).toStrictEqual({ serviceFacilities: [MainClinic] });
    expect(result.current.searchedServices).toBeUndefined();
  });

  test('Makes a picked facility the only one, dropping the visit types, unless it already is', () => {
    const { result } = renderHook(() =>
      useCalendarFilters({ formFilters: undefined, defaultServiceFacility: MainClinic })
    );
    act(() => result.current.changeFilters({ serviceFacilities: [MainClinic], services: [UltrasoundImagingService] }));

    act(() => result.current.pickServiceFacility(MainClinic));
    expect(result.current.filters).toStrictEqual({
      serviceFacilities: [MainClinic],
      services: [UltrasoundImagingService],
    });

    act(() => result.current.pickServiceFacility(SatelliteClinic));
    expect(result.current.filters).toStrictEqual({ serviceFacilities: [SatelliteClinic] });
  });
});
