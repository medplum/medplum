// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { BotResponseStream, WithId } from '@medplum/core';
import type {
  Agent,
  Bot,
  ClientApplication,
  Cron,
  Device,
  Login,
  Patient,
  Practitioner,
  Project,
  ProjectMembership,
  ProjectSetting,
  Reference,
  RelatedPerson,
  Subscription,
} from '@medplum/fhirtypes';

export interface BotExecutionRequest {
  readonly bot: WithId<Bot>;
  readonly runAs: WithId<ProjectMembership>;
  readonly runAsProject?: WithId<Project>;
  /** The caller's login when `runAs` is the caller's own membership */
  readonly callerLogin?: Login;
  /** Whether package code caused this run from outside the current request, such as by a write that fired a subscription */
  readonly fromPackageCode?: boolean;
  /** The route a caller invoked the bot through */
  readonly entryPoint?: 'execute' | 'custom-operation' | 'cds' | 'agent';
  readonly requester?: Reference<Bot | ClientApplication | Patient | Practitioner | RelatedPerson>;
  readonly input: any;
  readonly contentType: string;
  readonly subscription?: Subscription;
  readonly cron?: WithId<Cron>;
  readonly agent?: Agent;
  readonly device?: Device;
  readonly remoteAddress?: string;
  readonly forwardedFor?: string;
  readonly requestTime?: string;
  readonly traceId?: string;
  /** Headers from the original request, when invoked by HTTP request */
  readonly headers?: Record<string, string | string[] | undefined>;
  /** Default headers to add to MedplumClient, such as HTTP cookies */
  readonly defaultHeaders?: Record<string, string>;
  /** Optional response stream when invoked with SSE (Server Side Events) */
  readonly responseStream?: BotResponseStream;
}

export interface BotExecutionContext extends BotExecutionRequest {
  readonly accessToken: string;
  readonly secrets: Record<string, ProjectSetting>;
}

export interface BotExecutionResult {
  /**
   * true if Medplum invoked the configured runtime, the handler completed without throwing,
   * and the handler did not return a non-OK `OperationOutcome`
   * false runtime failed, handler threw, execution was rejected or timed out, or handler
   * returned a non-OK `OperationOutcome`
   */
  readonly success: boolean;
  readonly logResult: string;
  readonly returnValue?: any;
}
