// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from 'vitest';
import { getSettingsMenus, getSettingsNavbarPathname } from './settingsMenus';

const ACCOUNT = '/Settings/Practitioner/123';

describe('settingsMenus', () => {
  test('lists account and eligibility always and the billing sections only with the billing feature', () => {
    expect(getSettingsMenus(ACCOUNT, false).map((menu) => menu.title)).toEqual([undefined, 'Personal', 'Eligibility']);
    const [back, personal, eligibility, billing] = getSettingsMenus(ACCOUNT, true);
    expect(eligibility.links?.map((link) => link.href)).toEqual(['/Settings/Eligibility']);
    expect(back.links?.map((link) => link.href)).toEqual(['/']);
    expect(personal.links?.map((link) => link.href)).toEqual([ACCOUNT]);
    expect(billing.title).toBe('Candid Billing');
    expect(billing.links?.map((link) => link.href)).toEqual([
      '/Settings/Billing/Organizations',
      '/Settings/Billing/Practitioners',
      '/Settings/Billing/Payers/Organization',
      '/Settings/Billing/Directory',
    ]);
  });

  test.each([
    ['/Settings/Practitioner/123/history', ACCOUNT],
    ['/settings/billing/organizations/org-1', '/Settings/Billing/Organizations'],
    ['/Settings/Billing/Payers/Organization/org-1', '/Settings/Billing/Payers/Organization'],
    ['/Settings/Billing/PractitionersX', '/Settings/Billing/PractitionersX'],
  ])('highlights the link %s is under', (pathname, expected) => {
    expect(getSettingsNavbarPathname(pathname, getSettingsMenus(ACCOUNT, true))).toBe(expected);
  });
});
