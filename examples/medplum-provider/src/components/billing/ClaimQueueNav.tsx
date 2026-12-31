// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Stack } from '@mantine/core';
import { formatSearchQuery } from '@medplum/core';
import { useMedplum } from '@medplum/react';
import type { JSX } from 'react';
import { Fragment, useEffect, useState } from 'react';
import { BillingNavDivider, BillingNavGroup, BillingNavLink } from './BillingNavLink';
import type { ClaimIssueScan } from './claimIssues';
import { ALL_OPEN_QUEUE_ID, CLAIM_QUEUES, getClaimQueue, getScannedQueueIds, isAgingQueue } from './claimQueues';

export interface ClaimQueueNavProps {
  readonly baseUrl: string;
  readonly queueId: string;
  /** The open claims' issues, once checked, which count the scanned queues. */
  readonly issues: ClaimIssueScan | undefined;
  readonly onNavigate: (queueId: string) => void;
  /** Bump to reload the counts. */
  readonly version: number;
}

/**
 * The claims worklist queues as sidebar links, grouped by where the claim is, each with its claim count.
 * @param props - The ClaimQueueNav React props.
 * @returns The ClaimQueueNav React node.
 */
export function ClaimQueueNav(props: ClaimQueueNavProps): JSX.Element {
  const { baseUrl, queueId, issues, onNavigate, version } = props;
  const counts = useQueueCounts(version);
  // The aging buckets are picked from the summary above the All Open list, not the sidebar.
  const queues = CLAIM_QUEUES.filter((queue) => !isAgingQueue(queue));
  // An aging bucket narrows All Open, so All Open stays highlighted while one is picked.
  const activeId = isAgingQueue(getClaimQueue(queueId)) ? ALL_OPEN_QUEUE_ID : queueId;

  return (
    <Stack gap={2} component="nav" aria-label="Claim queues">
      {queues.map((queue, i) => {
        const showGroup = queue.group && queues[i - 1]?.group !== queue.group;
        const count = queue.scanned ? issues && getScannedQueueIds(queue, issues).length : counts[queue.id];
        return (
          <Fragment key={queue.id}>
            {showGroup && queue.group === 'Pre-Submission' && <BillingNavDivider />}
            {showGroup && <BillingNavGroup>{queue.group}</BillingNavGroup>}
            <BillingNavLink
              href={`${baseUrl}/${queue.id}`}
              label={queue.label}
              dotColor={queue.color}
              count={count}
              active={queue.id === activeId}
              onNavigate={() => onNavigate(queue.id)}
            />
          </Fragment>
        );
      })}
      <BillingNavDivider />
    </Stack>
  );
}

/**
 * Counts the claims in each searchable queue other than the aging buckets, which are counted with their totals.
 * @param version - Bump to reload.
 * @returns The count per queue ID, filled in as each count arrives.
 */
function useQueueCounts(version: number): Record<string, number> {
  const medplum = useMedplum();
  const [counts, setCounts] = useState<Record<string, number>>({});

  useEffect(() => {
    let active = true;
    const today = new Date();
    for (const queue of CLAIM_QUEUES) {
      if (!queue.filters || isAgingQueue(queue)) {
        continue;
      }
      const query = formatSearchQuery({
        resourceType: 'Claim',
        filters: queue.filters(today),
        count: 0,
        total: 'accurate',
      });
      medplum
        .search('Claim', query.slice(1), { cache: 'no-cache' })
        .then((bundle) => {
          if (active && bundle.total !== undefined) {
            setCounts((prev) => ({ ...prev, [queue.id]: bundle.total as number }));
          }
        })
        .catch(console.error);
    }
    return () => {
      active = false;
    };
  }, [medplum, version]);

  return counts;
}
