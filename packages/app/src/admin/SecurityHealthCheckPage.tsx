// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Group,
  Loader,
  SegmentedControl,
  Stack,
  Table,
  Tabs,
  Text,
  Title,
} from '@mantine/core';
import { formatDateTime } from '@medplum/core';
import type { ProjectMembership, Reference } from '@medplum/fhirtypes';
import { ReferenceDisplay } from '@medplum/react';
import { IconRefresh, IconShieldCheck } from '@tabler/icons-react';
import type { JSX } from 'react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { AdminEntry, ClientEntry, SecurityFinding, SecuritySeverity } from './security/useSecurityHealthCheck';
import { useSecurityHealthCheck } from './security/useSecurityHealthCheck';

const SEVERITY_ORDER: SecuritySeverity[] = ['critical', 'high', 'medium', 'low'];

const SEVERITY_COLORS: Record<SecuritySeverity, string> = {
  critical: 'red',
  high: 'orange',
  medium: 'yellow',
  low: 'gray',
};

const SEVERITY_LABELS: Record<SecuritySeverity, string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

export function SecurityHealthCheckPage(): JSX.Element {
  const { loading, result, error, savedReportUnreadable, run } = useSecurityHealthCheck();
  const partialCoverage = result?.findings.find((f) => f.code === 'partial-coverage');

  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Security Health Check</Title>
        <Stack gap={4} align="flex-end">
          <Button
            variant="default"
            leftSection={<IconRefresh size={16} />}
            onClick={run}
            loading={loading}
            disabled={loading}
          >
            {result ? 'Run again' : 'Run check'}
          </Button>
          {result && (
            <Text size="xs" c="dimmed">
              Last checked {formatDateTime(result.checkedAt)}. Run again to see changes.
            </Text>
          )}
        </Stack>
      </Group>
      <Alert color="blue" title="Alpha">
        This feature is in alpha. Checks and recommendations may change, and new checks will be added over time.
      </Alert>
      <Text c="dimmed">
        Reviews this project's memberships, clients and access policies against Medplum's recommended security
        practices. Each finding explains the risk and how to address it, ranked from most to least severe. Some findings
        may be intentional for your project, so review each one and decide whether it applies.
      </Text>

      {error && (
        <Alert color="red" title="Security check failed">
          {error}
        </Alert>
      )}

      {loading && !result && (
        <Group justify="center" p="xl">
          <Loader />
        </Group>
      )}

      {!loading && !result && !error && (
        <Text c="dimmed">
          {savedReportUnreadable
            ? "The last saved report could not be read. Run a new check to see this project's findings."
            : "Run a check to see this project's findings."}
        </Text>
      )}

      {partialCoverage && (
        <Alert color="yellow" title={partialCoverage.title}>
          {partialCoverage.description}
        </Alert>
      )}

      {result && (
        <Tabs defaultValue="findings" keepMounted={false}>
          <Tabs.List>
            <Tabs.Tab value="findings">Findings ({result.findings.length})</Tabs.Tab>
            <Tabs.Tab value="clients">Clients ({result.clients.length})</Tabs.Tab>
            <Tabs.Tab value="admins">Admins ({result.admins.length})</Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="findings" pt="md">
            <FindingsPanel findings={result.findings} />
          </Tabs.Panel>
          <Tabs.Panel value="clients" pt="md">
            <ClientsPanel clients={result.clients} secretMaxAgeDays={result.secretMaxAgeDays} />
          </Tabs.Panel>
          <Tabs.Panel value="admins" pt="md">
            <AdminsPanel admins={result.admins} findings={result.findings} />
          </Tabs.Panel>
        </Tabs>
      )}

      <Text size="xs" c="dimmed">
        Checks for single sign-on availability and IP restrictions based on client login history are coming soon.
      </Text>
    </Stack>
  );
}

interface FindingsPanelProps {
  readonly findings: SecurityFinding[];
}

function FindingsPanel({ findings }: FindingsPanelProps): JSX.Element {
  const [filter, setFilter] = useState<'all' | SecuritySeverity>('all');

  const counts = useMemo(() => {
    const result: Record<SecuritySeverity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const finding of findings) {
      result[finding.severity]++;
    }
    return result;
  }, [findings]);

  const visible = useMemo(
    () => (filter === 'all' ? findings : findings.filter((f) => f.severity === filter)),
    [findings, filter]
  );

  if (findings.length === 0) {
    return (
      <Alert color="green" icon={<IconShieldCheck />} title="No issues found">
        No security issues were detected in this project's configuration.
      </Alert>
    );
  }

  return (
    <Stack>
      <SegmentedControl
        value={filter}
        onChange={(value) => setFilter(value as 'all' | SecuritySeverity)}
        data={[
          { label: `All (${findings.length})`, value: 'all' },
          ...SEVERITY_ORDER.map((severity) => ({
            label: `${SEVERITY_LABELS[severity]} (${counts[severity]})`,
            value: severity,
          })),
        ]}
      />
      <Table>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Severity</Table.Th>
            <Table.Th>Finding</Table.Th>
            <Table.Th />
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {visible.map((finding, index) => {
            const link = getFindingLink(finding);
            return (
              <Table.Tr key={index}>
                <Table.Td valign="top">
                  <Badge color={SEVERITY_COLORS[finding.severity]} miw="max-content">
                    {SEVERITY_LABELS[finding.severity]}
                  </Badge>
                </Table.Td>
                <Table.Td>
                  <Text fw={500}>{finding.title}</Text>
                  <Text size="sm" c="dimmed">
                    {finding.description}
                  </Text>
                </Table.Td>
                <Table.Td valign="top">
                  {link && (
                    <Anchor component={Link} to={link} size="sm">
                      View
                    </Anchor>
                  )}
                </Table.Td>
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>
    </Stack>
  );
}

/**
 * Props for the Admins tab.
 * - `findings` are all findings; the admin-related ones are shown as alerts above the table.
 */
interface AdminsPanelProps {
  readonly admins: AdminEntry[];
  readonly findings: SecurityFinding[];
}

function AdminsPanel({ admins, findings }: AdminsPanelProps): JSX.Element {
  const warnings = useMemo(() => findings.filter(isAdminFinding), [findings]);

  if (admins.length === 0) {
    return <Text c="dimmed">No members with admin privileges found.</Text>;
  }

  return (
    <Stack>
      {warnings.map((warning, index) => (
        <Alert key={index} color={SEVERITY_COLORS[warning.severity]} title={warning.title}>
          {warning.description}
        </Alert>
      ))}
      <Text size="sm" c="dimmed">
        Admins can manage memberships, access policies, bots and project settings. Remove admin from any member that
        does not need it.
      </Text>
      <Table>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Name</Table.Th>
            <Table.Th>Type</Table.Th>
            <Table.Th>Access policy</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {admins.map((admin) => (
            <Table.Tr key={admin.membership.reference}>
              <Table.Td>
                <Group gap="xs">
                  <Anchor component={Link} to={getMembershipLink(admin.membership, admin.profile)}>
                    {admin.name}
                  </Anchor>
                  {admin.owner && <Badge variant="light">Owner</Badge>}
                  {!admin.active && (
                    <Badge variant="light" color="gray">
                      Inactive
                    </Badge>
                  )}
                </Group>
              </Table.Td>
              <Table.Td>{getProfileType(admin.profile)}</Table.Td>
              <Table.Td>
                {admin.accessPolicy.length === 0 ? (
                  <Text c="dimmed">None</Text>
                ) : (
                  <Stack gap={0}>
                    {admin.accessPolicy.map((policy) => (
                      <ReferenceDisplay key={policy.reference} value={policy} link />
                    ))}
                  </Stack>
                )}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Stack>
  );
}

interface ClientsPanelProps {
  readonly clients: ClientEntry[];
  readonly secretMaxAgeDays: number;
}

function ClientsPanel({ clients, secretMaxAgeDays }: ClientsPanelProps): JSX.Element {
  if (clients.length === 0) {
    return <Text c="dimmed">No client applications found.</Text>;
  }

  return (
    <Stack>
      <Text size="sm" c="dimmed">
        Client applications should have an access policy with IP restrictions, should not be able to write Bots, and
        should rotate their secret at least every {secretMaxAgeDays} days. IP restricted means the access policy blocks
        every address it does not allow. It does not check how wide the allowed ranges are, so review each client's IP
        access rules.
      </Text>
      <Table>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Name</Table.Th>
            <Table.Th>Access policy</Table.Th>
            <Table.Th>IP restricted</Table.Th>
            <Table.Th>Can write Bots</Table.Th>
            <Table.Th>Admin</Table.Th>
            <Table.Th>Secret age</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {clients.map((client) => (
            <Table.Tr key={client.membership.reference}>
              <Table.Td>
                <Group gap="xs">
                  <Anchor component={Link} to={getMembershipLink(client.membership, client.profile)}>
                    {client.name}
                  </Anchor>
                  {!client.active && (
                    <Badge variant="light" color="gray">
                      Inactive
                    </Badge>
                  )}
                </Group>
              </Table.Td>
              <Table.Td>
                {client.hasPolicy ? (
                  <Stack gap={0}>
                    {client.accessPolicy.map((policy) => (
                      <ReferenceDisplay key={policy.reference} value={policy} link />
                    ))}
                  </Stack>
                ) : (
                  <Badge color="red">None</Badge>
                )}
              </Table.Td>
              <Table.Td>
                {client.policiesResolved ? (
                  <YesNoBadge value={client.ipRestricted} good={true} />
                ) : (
                  <Text c="dimmed">Unknown</Text>
                )}
              </Table.Td>
              <Table.Td>
                {client.policiesResolved || client.canWriteBots ? (
                  <YesNoBadge value={client.canWriteBots} good={false} />
                ) : (
                  <Text c="dimmed">Unknown</Text>
                )}
              </Table.Td>
              <Table.Td>
                <YesNoBadge value={client.admin} good={false} />
              </Table.Td>
              <Table.Td>
                {client.secretAgeDays === undefined ? (
                  <Text c="dimmed">Unknown</Text>
                ) : (
                  <Text c={client.secretAgeDays > secretMaxAgeDays ? 'red' : undefined}>
                    {client.secretAgeIsLowerBound ? 'At least ' : ''}
                    {client.secretAgeDays} days
                  </Text>
                )}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Stack>
  );
}

interface YesNoBadgeProps {
  readonly value: boolean;
  readonly good: boolean;
}

/**
 * Yes/No badge colored green when the value is the safe one and red otherwise.
 * @param props - The value and which value is the safe one.
 * @returns The badge.
 */
function YesNoBadge(props: YesNoBadgeProps): JSX.Element {
  return (
    <Badge variant="light" color={props.value === props.good ? 'green' : 'red'}>
      {props.value ? 'Yes' : 'No'}
    </Badge>
  );
}

const PAGE_LINKS: Record<string, string> = {
  'staff-admins': '/admin/users',
  'staff-public-email': '/admin/users',
  'email-domain-lock': '/admin/settings',
};

/**
 * Returns true for findings about admin privileges, which are also shown on the Admins tab.
 * @param finding - A security finding.
 * @returns True for the staff admin count, client admin and patient admin findings.
 */
function isAdminFinding(finding: SecurityFinding): boolean {
  return finding.code === 'staff-admins' || finding.code === 'client-admin' || finding.code === 'patient-admin';
}

/**
 * Returns the admin page to fix a finding on.
 * @param finding - A security finding.
 * @returns The page link, or undefined when there is none.
 */
function getFindingLink(finding: SecurityFinding): string | undefined {
  if (finding.code === 'client-secret-age' && finding.target?.reference) {
    return `/${finding.target.reference}`;
  }
  if (finding.membership && finding.target) {
    return getMembershipLink(finding.membership, finding.target);
  }
  return PAGE_LINKS[finding.code];
}

/**
 * Returns the admin page for a membership.
 * @param membership - The membership.
 * @param profile - The membership's profile.
 * @returns The client, bot or user admin page.
 */
function getMembershipLink(membership: Reference<ProjectMembership>, profile: Reference): string {
  const id = membership.reference?.split('/')[1];
  const profileType = getProfileType(profile);
  if (profileType === 'ClientApplication') {
    return `/admin/clients/${id}`;
  }
  if (profileType === 'Bot') {
    return `/admin/bots/${id}`;
  }
  return `/admin/users/${id}`;
}

/**
 * Returns a profile's resource type.
 * @param profile - The membership's profile.
 * @returns The resource type, or `Unknown`.
 */
function getProfileType(profile: Reference): string {
  return profile.reference?.split('/')[0] ?? 'Unknown';
}
