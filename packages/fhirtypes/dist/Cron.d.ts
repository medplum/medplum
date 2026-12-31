// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
/*
 * This is a generated file
 * Do not edit manually.
 */

import type { Bot } from './Bot.d.ts';
import type { Extension } from './Extension.d.ts';
import type { Identifier } from './Identifier.d.ts';
import type { Meta } from './Meta.d.ts';
import type { Narrative } from './Narrative.d.ts';
import type { ProjectMembership } from './ProjectMembership.d.ts';
import type { Reference } from './Reference.d.ts';
import type { Resource } from './Resource.d.ts';

/**
 * A scheduled job that executes a Bot on a recurring schedule.
 */
export interface Cron {

  /**
   * This is a Cron resource
   */
  readonly resourceType: 'Cron';

  /**
   * The logical id of the resource, as used in the URL for the resource.
   * Once assigned, this value never changes.
   */
  id?: string;

  /**
   * The metadata about the resource. This is content that is maintained by
   * the infrastructure. Changes to the content might not always be
   * associated with version changes to the resource.
   */
  meta?: Meta;

  /**
   * A reference to a set of rules that were followed when the resource was
   * constructed, and which must be understood when processing the content.
   * Often, this is a reference to an implementation guide that defines the
   * special rules along with other profiles etc.
   */
  implicitRules?: string;

  /**
   * The base language in which the resource is written.
   */
  language?: string;

  /**
   * A human-readable narrative that contains a summary of the resource and
   * can be used to represent the content of the resource to a human. The
   * narrative need not encode all the structured data, but is required to
   * contain sufficient detail to make it &quot;clinically safe&quot; for a human to
   * just read the narrative. Resource definitions may define what content
   * should be represented in the narrative to ensure clinical safety.
   */
  text?: Narrative;

  /**
   * These resources do not have an independent existence apart from the
   * resource that contains them - they cannot be identified independently,
   * and nor can they have their own independent transaction scope.
   */
  contained?: Resource[];

  /**
   * May be used to represent additional information that is not part of
   * the basic definition of the resource. To make the use of extensions
   * safe and manageable, there is a strict set of governance  applied to
   * the definition and use of extensions. Though any implementer can
   * define an extension, there is a set of requirements that SHALL be met
   * as part of the definition of the extension.
   */
  extension?: Extension[];

  /**
   * May be used to represent additional information that is not part of
   * the basic definition of the resource and that modifies the
   * understanding of the element that contains it and/or the understanding
   * of the containing element's descendants. Usually modifier elements
   * provide negation or qualification. To make the use of extensions safe
   * and manageable, there is a strict set of governance applied to the
   * definition and use of extensions. Though any implementer is allowed to
   * define an extension, there is a set of requirements that SHALL be met
   * as part of the definition of the extension. Applications processing a
   * resource are required to check for modifier extensions.
   *
   * Modifier extensions SHALL NOT change the meaning of any elements on
   * Resource or DomainResource (including cannot change the meaning of
   * modifierExtension itself).
   */
  modifierExtension?: Extension[];

  /**
   * An identifier for this cron job.
   */
  identifier?: Identifier[];

  /**
   * Whether the scheduled job runs. Setting this to false unregisters the
   * job while leaving the schedule itself intact, so the job can be turned
   * back on without redefining it.
   */
  active: boolean;

  /**
   * The project membership whose identity and access policy the scheduled
   * job assumes when it runs.
   */
  onBehalfOf: Reference<ProjectMembership>;

  /**
   * Input passed to the target each time the scheduled job runs, with the
   * same structure as Parameters.parameter. The target is always invoked
   * with the whole Cron resource, so these parameters arrive alongside the
   * schedule that produced them.
   */
  parameter?: CronParameter[];

  /**
   * A schedule for the job to be executed, as a five-field cron
   * expression. Jobs run at most once a minute, so a seconds field is not
   * supported. An expression that is not a valid cron expression is
   * rejected on write.
   */
  cronString: string;

  /**
   * The point in time after which the job no longer runs. A job whose end
   * time has already passed is never scheduled, and a running one is
   * removed once the time passes. When absent, the job runs until it is
   * disabled or deleted.
   */
  endTime?: string;

  /**
   * The target invoked each time the scheduled job runs.
   */
  targetReference: Reference<Bot>;
}

/**
 * Input passed to the target each time the scheduled job runs, with the
 * same structure as Parameters.parameter. The target is always invoked
 * with the whole Cron resource, so these parameters arrive alongside the
 * schedule that produced them.
 */
export interface CronParameter {

  /**
   * The name of the parameter (reference to the operation definition).
   */
  name: string;

  /**
   * If the parameter is a data type.
   */
  valueBoolean?: boolean;

  /**
   * If the parameter is a data type.
   */
  valueDateTime?: string;

  /**
   * If the parameter is a data type.
   */
  valueDecimal?: number;

  /**
   * If the parameter is a data type.
   */
  valueInteger?: number;

  /**
   * If the parameter is a data type.
   */
  valueString?: string;

  /**
   * If the parameter is a data type.
   */
  valueReference?: Reference;

  /**
   * If the parameter is a whole resource.
   */
  resource?: Resource;
}

/**
 * If the parameter is a data type.
 */
export type CronParameterValue = boolean | number | Reference | string;
