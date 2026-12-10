// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import type { Location } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { describe, expect, test, vi } from 'vitest';
import {
  MainClinic,
  SatelliteClinic,
  SchedulingFixtures,
  TelehealthService,
  UltrasoundImagingService,
} from '../stories/scheduling';
import {
  clickAutocompleteOption,
  installAutocompleteTimers,
  openAutocomplete,
  removePill,
  settleAutocomplete,
  typeInAutocomplete,
} from '../test-utils/asyncAutocomplete';
import { changeSite, chooseSite, hasPill } from '../test-utils/bookingForm';
import { renderWithMedplum, screen } from '../test-utils/render';
import type { CalendarFilterValues } from './CalendarFilters';
import { CalendarFilters } from './CalendarFilters';

const medplum = new MockClient();
await Promise.all(SchedulingFixtures.map(async (resource) => medplum.createResource(resource)));

/**
 * Renders the fields and keeps whatever they last reported, which is all a host sees
 * of them.
 *
 * @param defaultValue - What the fields start on.
 * @returns A reader for the latest report, empty until something is chosen, and how
 * many reports there have been.
 */
function setup(defaultValue?: CalendarFilterValues): {
  readonly latest: () => CalendarFilterValues;
  readonly reports: () => number;
} {
  let reported: CalendarFilterValues = {};
  let count = 0;
  renderWithMedplum(
    <CalendarFilters
      defaultValue={defaultValue}
      onChange={(next) => {
        reported = next;
        count++;
      }}
    />,
    medplum
  );
  return { latest: () => reported, reports: () => count };
}

function siteIds(values: CalendarFilterValues): (string | undefined)[] | undefined {
  return values.serviceFacilities?.map((site) => site.id);
}

function serviceIds(values: CalendarFilterValues): string[] | undefined {
  return values.services?.map((service) => service.id);
}

function serviceFacilityField(): HTMLElement {
  return screen.getByPlaceholderText('Choose a service facility');
}

function serviceField(): HTMLElement {
  return screen.getByPlaceholderText('All visit types');
}

describe('CalendarFilters', () => {
  installAutocompleteTimers();

  describe('Service facility', () => {
    test('offers the sites, not the rooms held inside them', async () => {
      setup();

      await openAutocomplete(serviceFacilityField());

      expect(screen.getByText('Uro Associates - Main Clinic')).toBeInTheDocument();
      expect(screen.getByText('Uro Associates - Satellite')).toBeInTheDocument();
      // Named only, without the generic resource row's avatar and id.
      expect(screen.queryByText(SatelliteClinic.id)).not.toBeInTheDocument();
      // Exam Room A is a calendar, listed under Rooms — never a site to filter by.
      expect(screen.queryByText('Exam Room A')).not.toBeInTheDocument();
      expect(screen.queryByText('Exam Room A Bed 1')).not.toBeInTheDocument();
    });

    test('leaves out a site that is inactive because it is not live yet', async () => {
      await medplum.createResource({ resourceType: 'Location', name: 'Uro Associates - North', status: 'inactive' });
      setup();

      await openAutocomplete(serviceFacilityField());

      // Neither clinic records a status, and both are still offered.
      expect(screen.getByText('Uro Associates - Main Clinic')).toBeInTheDocument();
      expect(screen.getByText('Uro Associates - Satellite')).toBeInTheDocument();
      expect(screen.queryByText('Uro Associates - North')).not.toBeInTheDocument();
    });

    test('searching narrows the sites to what was typed, without listing every one', async () => {
      const searchResources = vi.spyOn(medplum, 'searchResources');
      setup();

      await typeInAutocomplete(serviceFacilityField(), 'Satellite');

      expect(screen.getByText('Uro Associates - Satellite')).toBeInTheDocument();
      expect(screen.queryByText('Uro Associates - Main Clinic')).not.toBeInTheDocument();
      // The server did the narrowing, so a tenant with more sites than one page holds
      // still reaches the one it typed for.
      const criteria = searchResources.mock.calls.find(([resourceType]) => resourceType === 'Location')?.[1];
      // Matched anywhere in the name, as "Satellite" is past its first word.
      expect(new URLSearchParams(criteria as Record<string, string>).get('name:contains')).toBe('Satellite');
      searchResources.mockRestore();
    });

    test('reports the chosen site', async () => {
      const { latest } = setup();

      await openAutocomplete(serviceFacilityField());
      await clickAutocompleteOption('Uro Associates - Satellite');

      expect(siteIds(latest())).toStrictEqual(['satellite-clinic']);
    });

    test('taking the pill off leaves no site chosen', async () => {
      const { latest } = setup();
      await chooseSite('Satellite', 'Uro Associates - Satellite');
      expect(siteIds(latest())).toStrictEqual(['satellite-clinic']);

      // The pill's own remove button, which is aria-hidden with tabindex=-1, so a screen reader
      // has no route to it yet. Tracked in https://github.com/medplum/medplum/issues/10609.
      await removePill('Uro Associates - Satellite');

      expect(latest().serviceFacilities).toStrictEqual([]);
      // Shown as well as reported, so the sidebar does not claim a site that no longer stands. Read
      // off the placeholder: the site's name stays on screen in the open options.
      expect(serviceFacilityField()).toBeInTheDocument();
    });
  });

  test('each field holds several values, reported in the order chosen', async () => {
    const { latest } = setup({ serviceFacilities: [MainClinic] });
    await settleAutocomplete();

    await chooseSite('Satellite', 'Uro Associates - Satellite');
    await typeInAutocomplete(screen.getByPlaceholderText('All visit types'), 'Telehealth');
    await clickAutocompleteOption('Telehealth Consult');
    await typeInAutocomplete(screen.getByPlaceholderText('Add a visit type'), 'Ultrasound');
    await clickAutocompleteOption('Ultrasound Imaging');

    expect(siteIds(latest())).toStrictEqual(['main-clinic', 'satellite-clinic']);
    expect(serviceIds(latest())).toStrictEqual(['telehealth-consult', 'ultrasound-imaging']);
  });

  describe('Visit Type', () => {
    test('is not offered until there is a site', async () => {
      setup();
      await settleAutocomplete();

      expect(screen.queryByPlaceholderText('All visit types')).not.toBeInTheDocument();

      await chooseSite('Main', 'Uro Associates - Main Clinic');

      expect(serviceField()).toBeInTheDocument();
    });

    test('offers only the visit types configured for scheduling', async () => {
      setup({ serviceFacilities: [MainClinic] });

      await openAutocomplete(serviceField());

      expect(screen.getByText('Ultrasound Imaging')).toBeInTheDocument();
      expect(screen.getByText('Telehealth Consult')).toBeInTheDocument();
      // Walk-in Clinic carries no SchedulingParameters, so nothing could be booked against it.
      expect(screen.queryByText('Walk-in Clinic')).not.toBeInTheDocument();
    });

    test('searching narrows the visit types to what was typed', async () => {
      setup({ serviceFacilities: [MainClinic] });

      await typeInAutocomplete(serviceField(), 'Telehealth');

      expect(screen.getByText('Telehealth Consult')).toBeInTheDocument();
      expect(screen.queryByText('Ultrasound Imaging')).not.toBeInTheDocument();
    });

    test('taking the pill off goes back to every visit type', async () => {
      const { latest } = setup({ serviceFacilities: [MainClinic] });
      await openAutocomplete(serviceField());
      await clickAutocompleteOption('Telehealth Consult');
      expect(serviceIds(latest())).toStrictEqual(['telehealth-consult']);

      await removePill('Telehealth Consult');

      expect(latest().services).toStrictEqual([]);
      expect(serviceField()).toBeInTheDocument();
    });

    test('reports the chosen visit type', async () => {
      const { latest } = setup({ serviceFacilities: [MainClinic] });

      await openAutocomplete(serviceField());
      await clickAutocompleteOption('Telehealth Consult');

      expect(serviceIds(latest())).toStrictEqual(['telehealth-consult']);
    });

    test('a chosen site narrows the visit types to the ones held there', async () => {
      setup();
      await chooseSite('Satellite', 'Uro Associates - Satellite');

      await openAutocomplete(serviceField());

      // Ultrasound Imaging names the main clinic; telehealth names no site at all, so
      // it survives every site change.
      expect(screen.getByText('Telehealth Consult')).toBeInTheDocument();
      expect(screen.queryByText('Ultrasound Imaging')).not.toBeInTheDocument();
    });
  });

  test('several sites offer the visit types held at any of them', async () => {
    setup({ serviceFacilities: [SatelliteClinic, MainClinic] });
    await settleAutocomplete();

    await openAutocomplete(serviceField());

    // Ultrasound Imaging names the main clinic alone, and each visit type is listed once.
    expect(screen.getByText('Ultrasound Imaging')).toBeInTheDocument();
    expect(screen.getAllByText('Telehealth Consult')).toHaveLength(1);
  });

  describe('starting on a site', () => {
    test('shows the site without reporting it', async () => {
      const { reports } = setup({ serviceFacilities: [SatelliteClinic] });
      await settleAutocomplete();

      expect(screen.getByText('Uro Associates - Satellite')).toBeInTheDocument();
      expect(screen.queryByPlaceholderText('Choose a service facility')).not.toBeInTheDocument();
      expect(reports()).toBe(0);
    });

    test('narrows the visit types to the ones held there from the start', async () => {
      setup({ serviceFacilities: [SatelliteClinic] });

      await openAutocomplete(serviceField());

      expect(screen.getByText('Telehealth Consult')).toBeInTheDocument();
      expect(screen.queryByText('Ultrasound Imaging')).not.toBeInTheDocument();
    });

    test('taking the pill off leaves no site chosen', async () => {
      const { latest } = setup({ serviceFacilities: [SatelliteClinic] });
      await settleAutocomplete();

      await removePill('Uro Associates - Satellite');

      expect(latest().serviceFacilities).toStrictEqual([]);
      expect(serviceFacilityField()).toBeInTheDocument();
    });
  });

  describe('the rule between them', () => {
    test('changing site drops a chosen visit type the new site does not hold', async () => {
      const { latest } = setup({ serviceFacilities: [MainClinic] });
      await openAutocomplete(serviceField());
      await clickAutocompleteOption('Ultrasound Imaging');
      expect(serviceIds(latest())).toStrictEqual(['ultrasound-imaging']);

      await changeSite('Uro Associates - Main Clinic', 'Satellite', 'Uro Associates - Satellite');

      expect(latest().services).toStrictEqual([]);
      // Reported *and* shown: the field ignores `defaultValue` after mount, so a stale
      // pill would leave the sidebar claiming a filter that no longer stands.
      expect(serviceField()).toBeInTheDocument();
      expect(screen.queryByText('Ultrasound Imaging')).not.toBeInTheDocument();
    });

    test('changing site keeps a chosen visit type the new site does hold', async () => {
      const { latest } = setup({ serviceFacilities: [MainClinic] });
      await openAutocomplete(serviceField());
      await clickAutocompleteOption('Telehealth Consult');

      await changeSite('Uro Associates - Main Clinic', 'Satellite', 'Uro Associates - Satellite');

      expect(serviceIds(latest())).toStrictEqual(['telehealth-consult']);
    });

    test('taking one of several sites off drops only the visit types none of the rest hold', async () => {
      const west: WithId<Location> = { resourceType: 'Location', id: 'west-clinic', name: 'Uro Associates - West' };
      const { latest } = setup({
        serviceFacilities: [SatelliteClinic, MainClinic, west],
        services: [UltrasoundImagingService, TelehealthService],
      });
      await settleAutocomplete();

      // Ultrasound Imaging names the main clinic alone, which is still chosen.
      await removePill('Uro Associates - West');
      expect(serviceIds(latest())).toStrictEqual(['ultrasound-imaging', 'telehealth-consult']);

      await removePill('Uro Associates - Main Clinic');
      expect(serviceIds(latest())).toStrictEqual(['telehealth-consult']);
      expect(hasPill('Telehealth Consult')).toBe(true);
      expect(hasPill('Ultrasound Imaging')).toBe(false);
    });

    test('clearing the site keeps a visit type only that site held', async () => {
      const { latest } = setup({ serviceFacilities: [MainClinic] });
      await openAutocomplete(serviceField());
      await clickAutocompleteOption('Ultrasound Imaging');

      // Nothing about this one has stopped being true, so it is not the site's to drop:
      // it waits, unoffered, for the next site to be checked against.
      await removePill('Uro Associates - Main Clinic');
      await settleAutocomplete();

      expect(serviceIds(latest())).toStrictEqual(['ultrasound-imaging']);
      // Still shown, too — the visit type field must not have been remounted, which
      // would have emptied it.
      expect(screen.getByText('Ultrasound Imaging')).toBeInTheDocument();
      expect(screen.queryByPlaceholderText('All visit types')).not.toBeInTheDocument();
    });

    test('a chosen visit type never changes the sites on offer', async () => {
      setup({ serviceFacilities: [MainClinic] });
      await openAutocomplete(serviceField());
      await clickAutocompleteOption('Telehealth Consult');

      await removePill('Uro Associates - Main Clinic');
      await openAutocomplete(serviceFacilityField());

      expect(screen.getByText('Uro Associates - Main Clinic')).toBeInTheDocument();
      expect(screen.getByText('Uro Associates - Satellite')).toBeInTheDocument();
    });
  });
});
