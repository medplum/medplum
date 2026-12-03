// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { FhirFilterComparison, FhirFilterConnective } from '@medplum/core';
import { Operator, parseFilterParameter, splitSearchOnComma } from '@medplum/core';
import { getMemberFilters } from './memberSearch';

describe('getMemberFilters', () => {
  test('Without a query, filters by project and profile type only', () => {
    expect(getMemberFilters('123', 'Practitioner', '   ')).toStrictEqual([
      { code: 'project', operator: Operator.EQUALS, value: 'Project/123' },
      { code: 'profile-type', operator: Operator.EQUALS, value: 'Practitioner' },
    ]);
  });

  test('Query survives the _filter parser and the server comma split unchanged', () => {
    const query = String.raw`o"brien, \ co or x`;
    const filter = parseFilterParameter(
      getMemberFilters('123', 'Practitioner', query)[2].value
    ) as FhirFilterConnective;
    expect(filter).toMatchObject({
      keyword: 'or',
      left: { path: 'profile:Practitioner.name', operator: Operator.CONTAINS },
      right: { path: 'user:User.email', operator: Operator.CONTAINS },
    });
    expect(splitSearchOnComma((filter.left as FhirFilterComparison).value)).toStrictEqual([query]);
  });
});
