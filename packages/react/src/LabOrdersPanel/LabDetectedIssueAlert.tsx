// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Alert, Badge, Button, Group, Stack, Text } from '@mantine/core';
import { showNotification } from '@mantine/notifications';
import type { WithId } from '@medplum/core';
import { createReference, getReferenceString, normalizeErrorString } from '@medplum/core';
import type { DetectedIssue, DetectedIssueMitigation, DiagnosticReport } from '@medplum/fhirtypes';
import { useMedplum } from '@medplum/react-hooks';
import { IconAlertTriangle } from '@tabler/icons-react';
import type { JSX } from 'react';
import { useCallback, useEffect, useState } from 'react';

/** Code system of the DetectedIssues the Health Gorilla integration files for results it can't cleanly match. */
const LAB_DETECTED_ISSUE_SYSTEM = 'https://www.medplum.com/integrations/health-gorilla/issue-type';

const ISSUE_MESSAGES: Record<string, string> = {
  'unsolicited-diagnostic-report':
    'This result could not be matched to an order in this system. It was filed as an unsolicited report. Verify the patient and order details.',
  'unknown-patient':
    'This patient record was created from a lab result because no existing patient matched. Verify the patient before acting on their results.',
  'multiple-requisitions':
    'This result is associated with multiple lab requisitions. Verify it is linked to the correct order before acting on it.',
};

/** `DetectedIssue.mitigation.action` text recorded when a user marks an issue reviewed. */
const REVIEWED_ACTION = 'Reviewed';

const ISSUE_CODE_QUERY = Object.keys(ISSUE_MESSAGES)
  .map((code) => `${LAB_DETECTED_ISSUE_SYSTEM}|${code}`)
  .join(',');

function getIssueCode(issue: DetectedIssue): string | undefined {
  return issue.code?.coding?.find((c) => c.system === LAB_DETECTED_ISSUE_SYSTEM && c.code && c.code in ISSUE_MESSAGES)
    ?.code;
}

/**
 * Fetches the lab-integration DetectedIssues implicating a report (or, for `unknown-patient`, its subject),
 * and provides a way to mark one reviewed.
 * @param report - The DiagnosticReport being displayed.
 * @returns The detected issues, and a function to mark one reviewed.
 */
function useLabDetectedIssues(report: DiagnosticReport): {
  issues: WithId<DetectedIssue>[];
  markReviewed: (issue: WithId<DetectedIssue>) => Promise<void>;
} {
  const medplum = useMedplum();
  const [issues, setIssues] = useState<WithId<DetectedIssue>[]>([]);
  const reportRef = getReferenceString(report);
  const subjectRef = report.subject?.reference;

  useEffect(() => {
    let cancelled = false;
    const refs = [reportRef, subjectRef].filter(Boolean);
    if (refs.length === 0) {
      return undefined;
    }
    medplum
      .searchResources('DetectedIssue', { implicated: refs.join(','), code: ISSUE_CODE_QUERY, _count: 100 })
      .then((results) => {
        if (!cancelled) {
          setIssues(
            results.filter((issue) => {
              const code = getIssueCode(issue);
              if (!code || issue.status === 'entered-in-error') {
                return false;
              }
              // Patient-level issues would otherwise show on every report for the patient.
              const onReport = reportRef !== undefined && issue.implicated?.some((ref) => ref.reference === reportRef);
              return onReport || code === 'unknown-patient';
            })
          );
        }
      })
      .catch((err) => {
        if (!cancelled) {
          showNotification({ color: 'red', message: normalizeErrorString(err) });
        }
      });
    return () => {
      cancelled = true;
      setIssues([]);
    };
  }, [medplum, reportRef, subjectRef]);

  const markReviewed = useCallback(
    async (issue: WithId<DetectedIssue>): Promise<void> => {
      try {
        const profile = medplum.getProfile();
        const mitigation: DetectedIssueMitigation = {
          action: { text: REVIEWED_ACTION },
          date: new Date().toISOString(),
          author: profile?.resourceType === 'Practitioner' ? createReference(profile) : undefined,
        };
        // Patch, guarded by version, so changes made elsewhere since the issue loaded aren't overwritten.
        const updated = await medplum.patchResource('DetectedIssue', issue.id, [
          { op: 'test', path: '/meta/versionId', value: issue.meta?.versionId },
          issue.mitigation
            ? { op: 'add', path: '/mitigation/-', value: mitigation }
            : { op: 'add', path: '/mitigation', value: [mitigation] },
        ]);
        setIssues((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
      } catch (err) {
        showNotification({ color: 'red', message: normalizeErrorString(err) });
        // The issue may have changed since it was loaded, so refresh it to let the user retry.
        try {
          const latest = await medplum.readResource('DetectedIssue', issue.id, { cache: 'reload' });
          setIssues((prev) => prev.map((i) => (i.id === latest.id ? latest : i)));
        } catch (refreshErr) {
          console.error('Error refreshing DetectedIssue:', refreshErr);
        }
      }
    },
    [medplum]
  );

  return { issues, markReviewed };
}

export interface LabDetectedIssueAlertProps {
  readonly report: DiagnosticReport;
}

/**
 * Shows a warning for each lab-integration DetectedIssue on a report, such as an unsolicited result
 * or a patient created from the result. Reviewed issues stay visible, marked "Reviewed", so the
 * flag never silently disappears.
 * @param props - The DiagnosticReport being displayed.
 * @returns The warnings, or null if there are none.
 */
export function LabDetectedIssueAlert(props: LabDetectedIssueAlertProps): JSX.Element | null {
  const { issues, markReviewed } = useLabDetectedIssues(props.report);

  if (issues.length === 0) {
    return null;
  }

  return (
    <Stack gap="xs">
      {issues.map((issue) => (
        <IssueAlert key={issue.id} issue={issue} onMarkReviewed={markReviewed} />
      ))}
    </Stack>
  );
}

interface IssueAlertProps {
  readonly issue: WithId<DetectedIssue>;
  readonly onMarkReviewed: (issue: WithId<DetectedIssue>) => Promise<void>;
}

function IssueAlert(props: IssueAlertProps): JSX.Element | null {
  const { issue, onMarkReviewed } = props;
  const [saving, setSaving] = useState(false);
  const code = getIssueCode(issue);
  if (!code) {
    return null;
  }
  const reviewed =
    issue.status === 'mitigated' || (issue.mitigation?.some((m) => m.action.text === REVIEWED_ACTION) ?? false);

  async function handleClick(): Promise<void> {
    setSaving(true);
    try {
      await onMarkReviewed(issue);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Alert
      icon={<IconAlertTriangle size={16} />}
      color={reviewed ? 'gray' : 'yellow'}
      variant="light"
      data-testid={`lab-detected-issue-${code}`}
    >
      <Group justify="space-between" align="center" wrap="nowrap" gap="md">
        <Text size="sm">{ISSUE_MESSAGES[code]}</Text>
        {reviewed ? (
          <Badge size="sm" color="green" variant="light" style={{ flexShrink: 0 }}>
            Reviewed
          </Badge>
        ) : (
          <Button
            size="xs"
            variant="light"
            color="yellow"
            style={{ flexShrink: 0 }}
            loading={saving}
            onClick={handleClick}
          >
            Mark reviewed
          </Button>
        )}
      </Group>
    </Alert>
  );
}
