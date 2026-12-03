// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Operator, parseFilterParameter } from '@medplum/core';
import { getMemberFilters } from './memberSearch';

describe('getMemberFilters', () => {
  test('Without a query, filters by project and profile type only', () => {
    expect(getMemberFilters('123', 'Practitioner', '   ')).toStrictEqual([
      { code: 'project', operator: Operator.EQUALS, value: 'Project/123' },
      { code: 'profile-type', operator: Operator.EQUALS, value: 'Practitioner' },
    ]);
  });

  test('Escaped query round-trips through the _filter parser', () => {
    const query = String.raw`o"brien \ co or x`;
    const filters = getMemberFilters('123', 'Practitioner', query);
    expect(parseFilterParameter(filters[2].value)).toMatchObject({
      keyword: 'or',
      left: { path: 'profile:Practitioner.name', operator: Operator.CONTAINS, value: query },
      right: { path: 'user:User.email', operator: Operator.CONTAINS, value: query },
    });
  });
});
