// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Alert, Badge, Button, Group, Stack, Text } from '@mantine/core';
import { showNotification } from '@mantine/notifications';
import { createReference, normalizeErrorString } from '@medplum/core';
import type { DetectedIssue, DiagnosticReport } from '@medplum/fhirtypes';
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
    'This patient was created from the lab result because no existing patient matched. Verify the patient before acting on this result.',
  'multiple-requisitions':
    'This result is associated with multiple lab requisitions. Verify it is linked to the correct order before acting on it.',
};

function getIssueCode(issue: DetectedIssue): string | undefined {
  return issue.code?.coding?.find((c) => c.system === LAB_DETECTED_ISSUE_SYSTEM)?.code;
}

/**
 * Fetches the lab-integration DetectedIssues implicating a report (or, for `unknown-patient`, its subject),
 * and provides a way to mark one reviewed.
 * @param report - The DiagnosticReport being displayed.
 * @returns The detected issues, and a function to mark one reviewed.
 */
function useLabDetectedIssues(report: DiagnosticReport): {
  issues: DetectedIssue[];
  markReviewed: (issue: DetectedIssue) => Promise<void>;
} {
  const medplum = useMedplum();
  const [issues, setIssues] = useState<DetectedIssue[]>([]);
  const reportRef = report.id ? `DiagnosticReport/${report.id}` : undefined;
  const subjectRef = report.subject?.reference;

  useEffect(() => {
    let cancelled = false;
    const refs = [reportRef, subjectRef].filter(Boolean);
    if (refs.length === 0) {
      return undefined;
    }
    medplum
      .searchResources('DetectedIssue', { implicated: refs.join(',') })
      .then((results) => {
        if (!cancelled) {
          setIssues(
            results.filter((issue) => {
              const code = getIssueCode(issue);
              if (!code) {
                return false;
              }
              // Patient-level issues would otherwise show on every report for the patient.
              const onReport = issue.implicated?.some((ref) => ref.reference === reportRef);
              return onReport || code === 'unknown-patient';
            })
          );
        }
      })
      .catch((err) => showNotification({ color: 'red', message: normalizeErrorString(err) }));
    return () => {
      cancelled = true;
      setIssues([]);
    };
  }, [medplum, reportRef, subjectRef]);

  const markReviewed = useCallback(
    async (issue: DetectedIssue): Promise<void> => {
      try {
        const profile = medplum.getProfile();
        const updated = await medplum.updateResource<DetectedIssue>({
          ...issue,
          mitigation: [
            ...(issue.mitigation ?? []),
            {
              action: { text: 'Reviewed' },
              date: new Date().toISOString(),
              author: profile?.resourceType === 'Practitioner' ? createReference(profile) : undefined,
            },
          ],
        });
        setIssues((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
      } catch (err) {
        showNotification({ color: 'red', message: normalizeErrorString(err) });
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
      {issues.map((issue) => {
        const code = getIssueCode(issue) as string;
        const reviewed = (issue.mitigation?.length ?? 0) > 0;
        return (
          <Alert
            key={issue.id}
            icon={<IconAlertTriangle size={16} />}
            color={reviewed ? 'gray' : 'yellow'}
            variant="light"
            data-testid={`lab-detected-issue-${code}`}
          >
            <Group justify="space-between" align="center" wrap="nowrap" gap="md">
              <Text size="sm">{ISSUE_MESSAGES[code] ?? 'This result has an issue that needs review.'}</Text>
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
                  onClick={() => markReviewed(issue)}
                >
                  Mark reviewed
                </Button>
              )}
            </Group>
          </Alert>
        );
      })}
    </Stack>
  );
}
