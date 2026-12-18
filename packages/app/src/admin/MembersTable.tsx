// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Group, SegmentedControl, Text, TextInput, VisuallyHidden } from '@mantine/core';
import { useDebouncedCallback } from '@mantine/hooks';
import type { SearchRequest, WithId } from '@medplum/core';
import { deepEquals } from '@medplum/core';
import type { Bundle, Project, ProjectMembership, Resource, User } from '@medplum/fhirtypes';
import type { SearchControlAdditionalColumn, SearchLoadEvent } from '@medplum/react';
import { SearchControl, setFilters, useMedplum } from '@medplum/react';
import { IconCheck, IconSearch, IconX } from '@tabler/icons-react';
import type { JSX, ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { getProjectId } from '../utils';
import { getMemberFilters, SEARCH_DEBOUNCE_MS } from './memberSearch';
import type { MfaMethod } from './mfa';
import { getAllowedMfaMethods, getEnrolledMfaMethods } from './mfa';

export interface ProfileTypeOption {
  readonly label: string;
  readonly value: string;
}

export interface MemberTableProps {
  readonly profileTypeOptions: ProfileTypeOption[];
  readonly fields: string[];
  readonly toolbarLeft?: ReactNode;
  readonly toolbarRight?: ReactNode;
  /**
   * When true, appends a read-only enrollment column for each MFA method the project
   * allows (see the `allowedMfaMethods` project setting): "Authenticator" for TOTP
   * and "Email MFA" for email. Only meaningful for tables of human users; requires
   * project admin access to read the members' User resources.
   */
  readonly showMfaEnrollment?: boolean;
  /** Shows a search box that matches members by profile name or User email. */
  readonly showSearch?: boolean;
}

const MFA_ENROLLMENT_COLUMN_NAMES: Record<MfaMethod, string> = {
  totp: 'MFA: Authenticator',
  email: 'MFA: Email',
};

const STATUS_ICON_SIZE = 16;

/**
 * Returns the bare id of a membership's `User/{id}` reference, if it has one.
 * @param membership - The ProjectMembership row resource.
 * @returns The user id, or undefined when the membership has no User reference.
 */
function getMemberUserId(membership: Resource): string | undefined {
  const ref = (membership as ProjectMembership).user?.reference;
  return ref?.startsWith('User/') ? ref.slice('User/'.length) : undefined;
}

export function MemberTable(props: MemberTableProps): JSX.Element {
  const medplum = useMedplum();
  const projectId = getProjectId(medplum);
  const navigate = useNavigate();
  const [profileType, setProfileType] = useState(props.profileTypeOptions[0].value);

  const { showMfaEnrollment } = props;
  const [allowedMfaMethods, setAllowedMfaMethods] = useState<MfaMethod[] | undefined>();
  const [memberUsers, setMemberUsers] = useState<Record<string, User>>({});

  // Load the project's allowed MFA methods to decide which enrollment columns to show.
  useEffect(() => {
    if (!showMfaEnrollment || !projectId) {
      return;
    }
    medplum
      .get<{ project: WithId<Project> }>(`admin/projects/${projectId}`)
      .then((result) => setAllowedMfaMethods(getAllowedMfaMethods(result.project?.setting)))
      .catch(() => setAllowedMfaMethods(undefined));
  }, [medplum, projectId, showMfaEnrollment]);

  // After each search load, batch-read the member Users so the enrollment columns can
  // reflect each member's enrolled factors. Users the admin cannot read (e.g.
  // server-scoped users) are omitted from the batch and render as unknown ("—").
  const handleLoad = useCallback(
    (e: SearchLoadEvent): void => {
      if (!showMfaEnrollment) {
        return;
      }
      const entries = e.response.entry ?? [];
      const ids = Array.from(
        new Set(
          entries
            .map((entry) => (entry.resource ? getMemberUserId(entry.resource) : undefined))
            .filter((id): id is string => id !== undefined)
        )
      );
      if (ids.length === 0) {
        setMemberUsers({});
        return;
      }
      const bundle: Bundle = {
        resourceType: 'Bundle',
        type: 'batch',
        entry: ids.map((id) => ({ request: { method: 'GET', url: `User/${id}` } })),
      };
      medplum
        .executeBatch(bundle)
        .then((result) => {
          const users: Record<string, User> = {};
          for (const entry of result.entry ?? []) {
            const resource = entry.resource;
            if (resource?.resourceType === 'User' && resource.id) {
              users[resource.id] = resource;
            }
          }
          setMemberUsers(users);
        })
        .catch(() => setMemberUsers({}));
    },
    [medplum, showMfaEnrollment]
  );

  const additionalColumns = useMemo<SearchControlAdditionalColumn[] | undefined>(() => {
    if (!showMfaEnrollment) {
      return undefined;
    }
    const columns: SearchControlAdditionalColumn[] = [
      {
        name: 'Project-scoped',
        renderCell: (resource: Resource): ReactNode => {
          const userId = getMemberUserId(resource);
          const user = userId ? memberUsers[userId] : undefined;
          return user?.project ? (
            <>
              <IconCheck
                size={STATUS_ICON_SIZE}
                color="var(--mantine-color-blue-6)"
                style={{ verticalAlign: 'middle' }}
                aria-hidden="true"
              />
              <VisuallyHidden>Project-scoped</VisuallyHidden>
            </>
          ) : (
            <>
              <IconX
                size={STATUS_ICON_SIZE}
                color="var(--mantine-color-gray-6)"
                style={{ verticalAlign: 'middle' }}
                aria-hidden="true"
              />
              <VisuallyHidden>Not project-scoped</VisuallyHidden>
            </>
          );
        },
      },
    ];
    if (allowedMfaMethods && allowedMfaMethods.length > 0) {
      columns.push(
        ...allowedMfaMethods
          .toSorted((a, b) => b.localeCompare(a))
          .map((method) => ({
            name: MFA_ENROLLMENT_COLUMN_NAMES[method],
            renderCell: (resource: Resource): ReactNode => {
              const userId = getMemberUserId(resource);
              const user = userId ? memberUsers[userId] : undefined;
              if (!user) {
                return (
                  <Text c="dimmed" size="sm">
                    —
                  </Text>
                );
              }
              return getEnrolledMfaMethods(user).includes(method) ? (
                <>
                  <IconCheck
                    size={STATUS_ICON_SIZE}
                    color="var(--mantine-color-blue-6)"
                    style={{ verticalAlign: 'middle' }}
                    aria-hidden="true"
                  />
                  <VisuallyHidden>Enrolled</VisuallyHidden>
                </>
              ) : (
                <>
                  <IconX
                    size={STATUS_ICON_SIZE}
                    color="var(--mantine-color-gray-6)"
                    style={{ verticalAlign: 'middle' }}
                    aria-hidden="true"
                  />
                  <VisuallyHidden>Not enrolled</VisuallyHidden>
                </>
              );
            },
          }))
      );
    }
    return columns;
  }, [showMfaEnrollment, allowedMfaMethods, memberUsers]);

  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<SearchRequest>({
    resourceType: 'ProjectMembership',
    filters: getMemberFilters(projectId, profileType, ''),
    fields: props.fields,
    count: 100,
  });

  // setFilters resets to page 1, so skip it when the filters are unchanged (e.g. a trailing space)
  const applyQuery = useDebouncedCallback(
    (value: string) =>
      setSearch((s) => {
        const filters = getMemberFilters(projectId, profileType, value);
        return deepEquals(filters, s.filters) ? s : setFilters(s, filters);
      }),
    { delay: SEARCH_DEBOUNCE_MS }
  );

  function handleQueryChange(value: string): void {
    setQuery(value);
    applyQuery(value);
  }

  function handleProfileTypeChange(value: string): void {
    applyQuery.cancel();
    setProfileType(value);
    setSearch((s) => setFilters(s, getMemberFilters(projectId, value, query)));
  }

  const showSegmentedControl = props.profileTypeOptions.length > 1;
  const showToolbar =
    showSegmentedControl || !!props.showSearch || props.toolbarLeft !== undefined || props.toolbarRight !== undefined;

  return (
    <>
      {showToolbar && (
        <Group justify="space-between" align="center" mb="md" wrap="nowrap">
          <Group gap="md" wrap="nowrap">
            {showSegmentedControl && (
              <SegmentedControl
                value={profileType}
                onChange={handleProfileTypeChange}
                data={props.profileTypeOptions}
              />
            )}
            {props.showSearch && (
              <TextInput
                w={260}
                placeholder="Search by name or email"
                aria-label="Search by name or email"
                leftSection={<IconSearch size={16} />}
                value={query}
                onChange={(e) => handleQueryChange(e.currentTarget.value)}
              />
            )}
            {props.toolbarLeft}
          </Group>
          {props.toolbarRight}
        </Group>
      )}
      <SearchControl
        search={search}
        onClick={(e) => navigate(`./${e.resource.id}`)}
        onChange={(e) => setSearch(e.definition)}
        onLoad={handleLoad}
        additionalColumns={additionalColumns}
        hideFilters
        hideToolbar
      />
    </>
  );
}
