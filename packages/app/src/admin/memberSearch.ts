// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter } from '@medplum/core';
import { Operator } from '@medplum/core';

export function getMemberFilters(projectId: string | undefined, profileType: string, query: string): Filter[] {
  const filters: Filter[] = [
    { code: 'project', operator: Operator.EQUALS, value: 'Project/' + projectId },
    { code: 'profile-type', operator: Operator.EQUALS, value: profileType },
  ];
  const trimmed = query.trim();
  if (trimmed) {
    // JSON.stringify produces the quoted, backslash-escaped string the _filter parser expects
    const literal = JSON.stringify(trimmed);
    const terms = profileType.split(',').map((type) => `profile:${type}.name co ${literal}`);
    terms.push(`user:User.email co ${literal}`);
    filters.push({ code: '_filter', operator: Operator.EQUALS, value: terms.join(' or ') });
  }
  return filters;
}
