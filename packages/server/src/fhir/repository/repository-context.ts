// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

import type { WithId } from '@medplum/core';
import type { AccessPolicy, ClientApplication, Project, ProjectMembership, Reference } from '@medplum/fhirtypes';
import type { ShardRouting } from '../sharding';

/**
 * The RepositoryContext interface defines standard metadata for repository actions.
 * In practice, there will be one Repository per HTTP request.
 * And the RepositoryContext represents the context of that request,
 * such as "who is the current user?" and "what is the current project?"
 */
export interface RepositoryContext {
  routing: ShardRouting;

  /**
   * The current author reference.
   * This should be a FHIR reference string (i.e., "resourceType/id").
   * Where resource type is ClientApplication, Patient, Practitioner, etc.
   * This value will be included in every resource as meta.author.
   */
  author: Reference;

  /**
   * Optional individual, device, or organization for whom the change was made.
   * This value will be included in every resource as meta.onBehalfOf.
   */
  onBehalfOf?: Reference;

  /**
   * The authenticating ClientApplication for the current login, when present.
   * This is the application that obtained the access token, which may differ
   * from the acting `author` (e.g. when using `X-Medplum-On-Behalf-Of`, or for
   * a SMART on FHIR app acting on behalf of a user). It is recorded as an
   * additional non-requestor `agent[]` participant on per-interaction AuditEvents
   * so the audit trail captures which client performed an action.
   * Absent on the pure `client_credentials` / system paths.
   */
  client?: Reference<ClientApplication>;

  /**
   * The ProjectMembership this repository acts as, when it was created for a login.
   * A Binary whose `securityContext` is this membership is readable even when the access policy does not include the
   * membership itself.
   */
  membership?: Reference<ProjectMembership>;

  remoteAddress?: string;

  /**
   * Projects that the Repository is allowed to access.
   * If undefined, the repository acts on behalf of the server
   * instead of a particular user.
   * If not undefined, must have at least one element, and the first element
   * is considered the "current project". The repository sets meta.project to
   * the current project in edited resources. The R4 Project is appended if not already present
   * by the Repository constructor.
   */
  projects?: WithId<Project>[];

  /**
   * Optional compartment restriction.
   * If the compartments array is provided,
   * all queries will be restricted to those compartments.
   */
  accessPolicy?: AccessPolicy;

  /**
   * Optional flag for system administrators,
   * which grants system-level access.
   */
  superAdmin?: boolean;

  /**
   * Optional flag for project administrators,
   * which grants additional project-level access.
   */
  projectAdmin?: boolean;

  /**
   * Optional flag to validate resources in strict mode.
   * Strict mode validates resources against StructureDefinition resources,
   * which includes strict date validation, backbone elements, and more.
   * Non-strict mode uses the official FHIR JSONSchema definition, which is
   * significantly more relaxed.
   */
  strictMode?: boolean;

  /**
   * Optional flag to validate references on write operations.
   * If enabled, the repository will check that all references are valid,
   * and that the current user has access to the referenced resource.
   */
  checkReferencesOnWrite?: boolean;

  validateTerminology?: boolean;

  /**
   * Optional flag to include Medplum extended meta fields.
   * Medplum tracks additional metadata for each resource, such as:
   * 1) "author" - Reference to the last user who modified the resource.
   * 2) "project" - Reference to the project that owns the resource.
   * 3) "compartment" - References to all compartments the resource is in.
   */
  extendedMode?: boolean;

  /**
   * Optional flag to skip scheduling background jobs for writes.
   */
  skipBackgroundJobs?: boolean;
}
