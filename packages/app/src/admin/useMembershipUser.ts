// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { isReference } from '@medplum/core';
import type { OperationOutcome, ProjectMembership, Reference, User } from '@medplum/fhirtypes';
import { useResource } from '@medplum/react';

export interface MembershipUser {
  userRef?: Reference<User>;
  user?: WithId<User>;
  outcome?: OperationOutcome;
}

export function useMembershipUser(membership: ProjectMembership): MembershipUser {
  const userRef = isReference<User>(membership.user, 'User') ? membership.user : undefined;
  const [user, { outcome }] = useResource<User>(userRef);
  return { userRef, user, outcome };
}
