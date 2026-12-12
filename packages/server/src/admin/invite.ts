// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { InviteRequest, ProfileResource, SearchRequest, WithId } from '@medplum/core';
import {
  AccessPolicyInteraction,
  allOk,
  badRequest,
  conflict,
  createReference,
  DEFAULT_MAX_SEARCH_COUNT,
  escapeSearchValue,
  getReferenceString,
  isCreated,
  isNotFound,
  multipleMatches,
  normalizeErrorString,
  OperationOutcomeError,
  Operator,
  parseSearchRequest,
  resolveId,
} from '@medplum/core';
import type {
  AccessPolicy,
  Patient,
  Project,
  ProjectMembership,
  Reference,
  RelatedPerson,
  User,
} from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { oneOf } from 'express-validator';
import type Mail from 'nodemailer/lib/mailer';
import { hasExternalAuth } from '../auth/method';
import { resetPassword } from '../auth/resetpassword';
import { bcryptHashPassword, createProjectMembership, isPractitionerEmailDomainAllowed } from '../auth/utils';
import { getConfig } from '../config/loader';
import { getAuthenticatedContext, tryGetRequestContext } from '../context';
import { sendEmail } from '../email/email';
import { getAllowedProjects, getRepoForProjects } from '../fhir/accesspolicy';
import { getDefaultAccessPolicy, getDefaultPatientAccessPolicy } from '../fhir/default-access-policies';
import type { SystemRepository } from '../fhir/repo';
import { getGlobalSystemRepo, getProjectSystemRepo } from '../fhir/repo';
import { sendFhirResponse } from '../fhir/response';
import { getLogger } from '../logger';
import { generateSecret } from '../oauth/keys';
import { LogThrottle } from '../util/logthrottle';
import { emailField, makeValidationMiddleware, passwordField, stringField } from '../util/validator';

const unverifiedEmailMatchLogThrottle = new LogThrottle(10 * 60 * 1000); // 10 minute window

export const inviteValidator = makeValidationMiddleware([
  stringField('resourceType', 'Resource type is required').isIn(['Patient', 'Practitioner', 'RelatedPerson']),
  stringField('firstName', 'First name is required').notEmpty(),
  stringField('lastName', 'Last name is required').notEmpty(),
  oneOf([emailField(), stringField('externalId', 'External ID cannot be empty').notEmpty()], {
    message: 'Either email or externalId is required',
  }),
  stringField('patient.reference', 'Patient must be a reference to a Patient resource')
    .optional()
    .matches(/^Patient\/[^/]+$/)
    .withMessage('Patient must be a reference to a Patient resource'),
  passwordField().optional(),
]);

export async function inviteHandler(req: Request, res: Response): Promise<void> {
  const ctx = getAuthenticatedContext();

  const inviteRequest = { ...req.body } as ServerInviteRequest;
  const { projectId } = req.params;
  if (ctx.project.superAdmin) {
    inviteRequest.project = await ctx.systemRepo.readResource('Project', projectId as string);
  } else {
    inviteRequest.project = ctx.project;
  }

  const { membership } = await inviteUser(inviteRequest);
  return sendFhirResponse(req, res, allOk, membership);
}

export interface ServerInviteRequest extends InviteRequest {
  project: WithId<Project>;
}

export interface ServerInviteResponse {
  user: WithId<User>;
  profile: WithId<ProfileResource>;
  membership: WithId<ProjectMembership>;
}

export async function inviteUser(request: ServerInviteRequest): Promise<ServerInviteResponse> {
  const systemRepo = await getProjectSystemRepo(request.project);
  const logger = getLogger();

  if (request.email) {
    request.email = request.email.toLowerCase();
  }

  const { project, email } = request;
  const invitedBySuperAdmin = tryGetRequestContext()?.authState?.project?.superAdmin;
  if (
    email &&
    !invitedBySuperAdmin &&
    request.resourceType === 'Practitioner' &&
    !isPractitionerEmailDomainAllowed(email, project, getConfig().blockedEmailDomains)
  ) {
    throw new OperationOutcomeError(badRequest('Email domain is not allowed for this project', 'email'));
  }

  let existingUser = false;
  let passwordResetUrl: string | undefined;

  // Upsert User resource
  const userResource = await makeUserResource(request);
  let user: WithId<User>;
  if (email) {
    // If inviting with an email address, check for existing memberships
    // tied to this project/email combination that are at a different scope
    // than the one we would create. This avoids confusion of someone
    // having separate server-scoped and project-scoped user records.
    //
    // This check is bypassed if the caller explicitly passes `forceNewMembership: true`.
    // It is intentionally separate from the conditional create: the ProjectMembership
    // is created later in the invite flow, so wrapping only this check and User creation
    // in a larger transaction does not make the cross-resource invariant atomic.
    if (!request.forceNewMembership) {
      const projectFilter = userResource.project
        ? { code: 'user:User.project', operator: Operator.MISSING, value: 'true' }
        : { code: 'user:User.project', operator: Operator.EXACT, value: `Project/${project.id}` };

      const existingMemberships = await systemRepo.searchResources<ProjectMembership>({
        resourceType: 'ProjectMembership',
        filters: [
          { code: 'user:User.email', operator: Operator.EXACT, value: escapeSearchValue(email) },
          { code: 'project', operator: Operator.EXACT, value: `Project/${project.id}` },
          projectFilter,
        ],
      });

      if (existingMemberships.length > 0) {
        throw new OperationOutcomeError(conflict('User is already a member of this project'));
      }
    }

    const searchRequest: SearchRequest<User> = {
      resourceType: 'User',
      filters: [
        {
          code: 'email',
          operator: Operator.EXACT,
          value: escapeSearchValue(email),
        },
        userResource.project
          ? { code: 'project', operator: Operator.EQUALS, value: `Project/${project.id}` }
          : { code: 'project', operator: Operator.MISSING, value: 'true' },
      ],
    };

    const { resource: result, outcome } = await systemRepo.conditionalCreate(userResource, searchRequest);
    user = result;
    existingUser = !isCreated(outcome);
  } else {
    user = await systemRepo.createResource(userResource);
  }

  logger.info('User created', { id: user.id, email });
  // Users on a domain with an external identity provider cannot set a password, so they get no link
  if (!existingUser && !(email && (await hasExternalAuth(email)))) {
    passwordResetUrl = await resetPassword(systemRepo, user, 'invite');
  }

  // Upsert profile Resource (e.g. Patient or Practitioner)
  const profile = await upsertProfileResource(systemRepo, request, user);

  // Upsert ProjectMembership resource to connect User to profile resource in the given Project
  const membership = await upsertProjectMembership(systemRepo, request, project, user, profile);

  if (existingUser) {
    logUnverifiedEmailMatch(user, membership, 'invite');
  }

  if (email && request.sendEmail !== false) {
    await sendInviteEmail(systemRepo, request, user, existingUser, passwordResetUrl);
  }

  return { user, profile, membership };
}

/**
 * Diagnostic logging for a membership granted to an existing User that was matched by email address
 * but has not verified that address.
 * @param user - The existing User matched by email address.
 * @param membership - The ProjectMembership granted to the User.
 * @param source - The operation that granted the membership.
 */
export function logUnverifiedEmailMatch(
  user: WithId<User>,
  membership: WithId<ProjectMembership>,
  source: 'invite' | 'project-init'
): void {
  if (user.emailVerified) {
    return;
  }
  const projectId = resolveId(membership.project);
  unverifiedEmailMatchLogThrottle.maybeLog([projectId, user.id].join('|'), (suppressed) => {
    getLogger().warn('Membership granted to existing user with unverified email', {
      source,
      userId: user.id,
      userProject: user.project?.reference,
      projectId,
      membershipId: membership.id,
      profile: membership.profile.reference,
      admin: membership.admin,
      invitedBy: membership.invitedBy?.reference,
      suppressed,
    });
  });
}

async function makeUserResource(request: ServerInviteRequest): Promise<User> {
  const { firstName, lastName, externalId, scope, mfaRequired } = request;
  const email = request.email?.toLowerCase();
  const password = request.password ?? generateSecret(16);
  const passwordHash = await bcryptHashPassword(password);

  // Default scoping: Patients are project-scoped, Practitioners/RelatedPersons are server-scoped.
  // Either default can be overridden with scope: 'project' | 'server'.
  // Users with an externalId are always project-scoped regardless of resourceType.
  let project: Reference<Project> | undefined = undefined;
  if ((request.resourceType === 'Patient' && scope !== 'server') || externalId || scope === 'project') {
    project = createReference(request.project);
  }

  return {
    resourceType: 'User',
    meta: project ? { project: resolveId(project) } : undefined,
    firstName,
    lastName,
    email,
    passwordHash,
    project,
    mfaRequired,
  };
}

async function upsertProfileResource(
  systemRepo: SystemRepository,
  request: ServerInviteRequest,
  user: WithId<User>
): Promise<WithId<ProfileResource>> {
  if (request.membership?.profile) {
    const profile = await systemRepo.readReference(request.membership.profile);
    if (profile.meta?.project !== request.project.id) {
      throw new OperationOutcomeError(badRequest('Profile does not belong to project'));
    }
    if (profile.resourceType !== request.resourceType) {
      throw new OperationOutcomeError(badRequest('Profile resourceType does not match request'));
    }
    return profile;
  } else {
    const { resourceType, firstName, lastName, project, email, patient } = request;
    const resource = {
      resourceType,
      meta: {
        project: project.id,
      },
      name: [
        {
          given: [firstName],
          family: lastName,
        },
      ],
      telecom: email ? [{ system: 'email', use: 'work', value: email }] : undefined,
    } as ProfileResource;

    // RelatedPerson.patient is a required FHIR field. Validate and attach the
    // patient reference when one is provided. The requirement is only enforced
    // below, when a new RelatedPerson would actually be created.
    if (resourceType === 'RelatedPerson' && patient) {
      let referencedPatient: WithId<Patient>;
      try {
        referencedPatient = await systemRepo.readReference<Patient>(patient);
      } catch (err) {
        // Convert notFound into a descriptive badRequest, since a bad patient
        // reference in the request is a client error (consistent with access policies).
        if (err instanceof OperationOutcomeError && isNotFound(err.outcome)) {
          throw new OperationOutcomeError(badRequest(`Patient ${getReferenceString(patient)} does not exist`));
        }
        throw err;
      }
      if (referencedPatient.meta?.project !== project.id) {
        throw new OperationOutcomeError(badRequest('Patient does not belong to project'));
      }
      (resource as RelatedPerson).patient = createReference(referencedPatient);
    }

    if (email) {
      const filters = [
        {
          code: '_project',
          operator: Operator.EQUALS,
          value: project.id,
        },
        {
          code: 'email',
          operator: Operator.EQUALS,
          value: escapeSearchValue(email),
        },
      ];

      // Match RelatedPerson for the requested patient
      if (resourceType === 'RelatedPerson' && patient) {
        filters.push({
          code: 'patient',
          operator: Operator.EQUALS,
          value: (resource as RelatedPerson).patient.reference as string,
        });
      }

      // Inviting by email may match an existing profile (e.g. a previously
      // created RelatedPerson), in which case no patient is required. Only
      // enforce the patient requirement when a new RelatedPerson would be created.
      return systemRepo.withTransaction(
        async (txRepo) => {
          const matches = await searchAvailableProfiles(txRepo, { resourceType, filters }, project, user);
          if (matches.length > 1) {
            // Duplicates are rejected rather than arbitrarily picking one (mirrors conditionalCreate).
            throw new OperationOutcomeError(multipleMatches);
          }
          if (matches.length === 1) {
            return matches[0];
          }
          if (resourceType === 'RelatedPerson' && !patient) {
            throw new OperationOutcomeError(badRequest('Patient is required to create a RelatedPerson'));
          }
          const profile = await txRepo.createResource(resource);
          getLogger().info('Profile created', {
            reference: getReferenceString(profile),
            project: getReferenceString(project),
            email,
          });
          return profile;
        },
        {
          resourceTypes: [resourceType],
          source: 'upsertProfileResource',
          // Serializable covers profile search and creation only; membership assignment happens separately.
          serializable: true,
        }
      );
    } else {
      // Without an email there is nothing to match against, so a new resource is
      // always created and the RelatedPerson patient requirement applies.
      if (resourceType === 'RelatedPerson' && !patient) {
        throw new OperationOutcomeError(badRequest('Patient is required to create a RelatedPerson'));
      }
      const profile = await systemRepo.createResource(resource);
      getLogger().info('Profile created', {
        reference: getReferenceString(profile),
        project: getReferenceString(project),
        email,
      });
      return profile;
    }
  }
}

/**
 * Searches for existing profile resources for the invited user.
 * A profile is unavailable if any membership in the project for another user references it,
 * including inactive memberships, so that reactivating a membership never leaves two users on one profile.
 * @param projectSystemRepo - The project system repository.
 * @param searchRequest - The profile search criteria.
 * @param project - The project.
 * @param user - The invited user.
 * @returns The matching profiles.
 */
async function searchAvailableProfiles(
  projectSystemRepo: SystemRepository,
  searchRequest: SearchRequest<ProfileResource>,
  project: WithId<Project>,
  user: WithId<User>
): Promise<WithId<ProfileResource>[]> {
  const profiles = await projectSystemRepo.searchResources<ProfileResource>({
    ...searchRequest,
    count: DEFAULT_MAX_SEARCH_COUNT,
  });
  if (profiles.length === 0) {
    return profiles;
  }
  if (profiles.length >= DEFAULT_MAX_SEARCH_COUNT) {
    throw new OperationOutcomeError(badRequest('Too many matching profiles'));
  }
  const memberships = await getGlobalSystemRepo().searchResources<ProjectMembership>({
    resourceType: 'ProjectMembership',
    filters: [
      { code: 'project', operator: Operator.EQUALS, value: getReferenceString(project) },
      { code: 'profile', operator: Operator.EQUALS, value: profiles.map(getReferenceString).join(',') },
    ],
    count: DEFAULT_MAX_SEARCH_COUNT,
  });
  if (memberships.length >= DEFAULT_MAX_SEARCH_COUNT) {
    throw new OperationOutcomeError(badRequest('Too many matching profiles'));
  }
  const userRef = getReferenceString(user);
  const assigned = new Set(
    memberships.filter((m) => m.user?.reference !== userRef).map((m) => m.profile?.reference as string)
  );
  return profiles.filter((profile) => !assigned.has(getReferenceString(profile)));
}

/**
 * Validates that all access policy references exist and belong to the project.
 * Uses batch reading to validate all policies in a single database query.
 * @param systemRepo - The system repository.
 * @param request - The invite request containing access policy references.
 * @param project - The project to validate against.
 * @throws OperationOutcomeError if any access policy is invalid.
 */
async function validateAccessPolicies(
  systemRepo: SystemRepository,
  request: ServerInviteRequest,
  project: WithId<Project>
): Promise<void> {
  // Collect all access policy references
  const references: Reference<AccessPolicy>[] = [];

  if (request.accessPolicy) {
    references.push(request.accessPolicy);
  }

  if (Array.isArray(request.access)) {
    for (const access of request.access) {
      if (access.policy) {
        references.push(access.policy);
      }
    }
  }

  if (request.membership?.accessPolicy) {
    references.push(request.membership.accessPolicy);
  }

  if (Array.isArray(request.membership?.access)) {
    for (const access of request.membership.access) {
      if (access.policy) {
        references.push(access.policy);
      }
    }
  }

  // If no references to validate, return early
  if (references.length === 0) {
    return;
  }

  // Batch read all access policies at once
  const results = await systemRepo.readReferences<AccessPolicy>(references);
  const projectRepo = getRepoForProjects(await getAllowedProjects(project, systemRepo));

  // Validate each result
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    const reference = references[i];
    const policyRefString = getReferenceString(reference);

    if (result instanceof Error) {
      // Convert notFound errors to badRequest with specific message
      if (result instanceof OperationOutcomeError && isNotFound(result.outcome)) {
        throw new OperationOutcomeError(badRequest(`Access policy ${policyRefString} does not exist`));
      }
      // For other errors, rethrow
      throw result;
    }

    if (!projectRepo.canPerformInteraction(AccessPolicyInteraction.READ, result)) {
      throw new OperationOutcomeError(badRequest(`Access policy ${policyRefString} does not belong to this project`));
    }
  }
}

async function upsertProjectMembership(
  systemRepo: SystemRepository,
  request: ServerInviteRequest,
  project: WithId<Project>,
  user: WithId<User>,
  profile: WithId<ProfileResource>
): Promise<WithId<ProjectMembership>> {
  // Validate access policies before creating/updating membership
  await validateAccessPolicies(systemRepo, request, project);

  const partialMembership: Partial<ProjectMembership> = {
    externalId: request.externalId,
    accessPolicy: request.accessPolicy,
    access: request.access,
    admin: request.admin,
    invitedBy: tryGetRequestContext()?.authState?.membership?.user,
    ...request.membership,
  };

  // Patients only. RelatedPerson and Practitioner invites are unchanged.
  // Also applies on upsert when no policy is provided in the request.
  if (request.resourceType === 'Patient' && !partialMembership.accessPolicy && !partialMembership.access?.length) {
    const defaultPolicy = getDefaultPatientAccessPolicy(project);
    if (defaultPolicy) {
      partialMembership.accessPolicy = defaultPolicy;
    }
  }

  // RelatedPerson's profile is not the patient. Put the associated Patient on
  // ProjectMembership.access.parameter so login substitutes it for %patient in the policy
  // criteria. Without that parameter, login would substitute the RelatedPerson profile.
  if (
    request.resourceType === 'RelatedPerson' &&
    !partialMembership.accessPolicy &&
    !partialMembership.access?.length
  ) {
    const defaultPolicy = getDefaultAccessPolicy(project, 'RelatedPerson');
    const patientRef = (profile as RelatedPerson).patient;
    if (defaultPolicy && patientRef) {
      partialMembership.access = [
        {
          policy: defaultPolicy,
          parameter: [{ name: 'patient', valueReference: patientRef }],
        },
      ];
    }
  }

  // Apply default membership policy for Practitioner invites, based on whether the member is
  // an admin. Admins get the Admin default policy; everyone else gets the Practitioner default.
  if (request.resourceType === 'Practitioner' && !partialMembership.accessPolicy && !partialMembership.access?.length) {
    const defaultPolicy = getDefaultAccessPolicy(project, partialMembership.admin ? 'Admin' : 'Practitioner');
    if (defaultPolicy) {
      partialMembership.accessPolicy = defaultPolicy;
    }
  }

  if (request.forceNewMembership) {
    return createProjectMembership(systemRepo, user, project, profile, partialMembership);
  }

  const membershipSearch: SearchRequest<ProjectMembership> = {
    resourceType: 'ProjectMembership',
    filters: [
      { code: 'user', operator: Operator.EQUALS, value: getReferenceString(user) },
      { code: 'project', operator: Operator.EQUALS, value: getReferenceString(project) },
    ],
  };

  if (!request.upsert) {
    const { resource: membership, outcome } = await systemRepo.conditionalCreate<ProjectMembership>(
      {
        ...partialMembership,
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: createReference(user),
        profile: createReference(profile),
      },
      membershipSearch
    );
    if (!isCreated(outcome)) {
      throw new OperationOutcomeError(conflict('User is already a member of this project'));
    }
    return membership;
  }

  // Upsert ProjectMembership resource to connect User to profile resource in the given Project
  const membership = await systemRepo.withTransaction(
    async (txRepo) => {
      const existingMembership = await searchForExistingMembership(
        txRepo,
        user,
        project,
        request.membershipSearchCriteria
      );
      if (existingMembership) {
        if (existingMembership.profile?.reference !== getReferenceString(profile)) {
          throw new OperationOutcomeError(
            conflict('User is already a member of this project with a different profile')
          );
        }

        // Update the existing membership
        // Be careful to preserve the critical properties: id, project, user, and profile
        return txRepo.updateResource<ProjectMembership>({
          ...existingMembership,
          ...partialMembership,
          resourceType: 'ProjectMembership',
          id: existingMembership.id,
          project: createReference(project),
          user: createReference(user),
          profile: createReference(profile),
        });
      } else {
        return createProjectMembership(txRepo, user, project, profile, partialMembership);
      }
    },
    {
      resourceTypes: ['ProjectMembership', profile.resourceType],
      source: 'upsertProjectMembership',
      serializable: true,
    }
  );

  return membership;
}

async function searchForExistingMembership(
  systemRepo: SystemRepository,
  user: WithId<User>,
  project: WithId<Project>,
  membershipSearchCriteria?: Record<string, string | string[]>
): Promise<ProjectMembership | undefined> {
  const searchRequest = parseSearchRequest<ProjectMembership>('ProjectMembership', membershipSearchCriteria);
  const memberships = await systemRepo.searchResources<ProjectMembership>({
    resourceType: 'ProjectMembership',
    filters: [
      {
        code: 'user',
        operator: Operator.EQUALS,
        value: getReferenceString(user),
      },
      {
        code: 'project',
        operator: Operator.EQUALS,
        value: getReferenceString(project),
      },
      ...(searchRequest.filters ?? []),
    ],
    count: 2,
  });

  if (memberships.length > 1) {
    throw new OperationOutcomeError(multipleMatches);
  }

  return memberships[0];
}

async function sendInviteEmail(
  systemRepo: SystemRepository,
  request: ServerInviteRequest,
  user: User,
  existing: boolean,
  resetPasswordUrl: string | undefined
): Promise<void> {
  const options: Mail.Options = { to: user.email };
  if (existing || !resetPasswordUrl) {
    // Existing user, or a user who signs in through an external identity provider
    options.subject = `Medplum: Welcome to ${request.project.name}`;
    options.text = [
      `You were invited to ${request.project.name}`,
      '',
      `The next time you sign in, you will see ${request.project.name} as an option.`,
      '',
      `You can sign in here: ${getConfig().appBaseUrl}signin`,
      '',
      'Thank you,',
      'Medplum',
      '',
    ].join('\n');
  } else {
    // New user
    options.subject = 'Welcome to Medplum';
    options.text = [
      `You were invited to ${request.project.name}`,
      '',
      'Please click on the following link to create your account:',
      '',
      resetPasswordUrl,
      '',
      'Thank you,',
      'Medplum',
      '',
    ].join('\n');
  }
  // A server-scoped user is shared with other projects, so their mail must not go through this project's SMTP
  const emailProject = user.project?.reference === getReferenceString(request.project) ? request.project : undefined;
  try {
    await sendEmail(systemRepo, options, emailProject);
  } catch (err) {
    getLogger().warn('Invite email failed', { projectId: request.project.id, err: normalizeErrorString(err) });
    // A common error for new self-hosted Medplum servers is that SES is not configured.
    // A long time ago, we made the mistake of establishing a convention of HTTP 200 + OperationOutcome for this case.
    // To preserve this behavior, we throw an OperationOutcomeError with allOk ID.
    throw new OperationOutcomeError({
      resourceType: 'OperationOutcome',
      id: allOk.id,
      issue: [
        {
          severity: 'error',
          code: 'exception',
          details: {
            text: 'Could not send email. Make sure you have AWS SES set up.',
          },
        },
      ],
    });
  }
}
