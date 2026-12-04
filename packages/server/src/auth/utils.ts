// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ProfileResource, WithId } from '@medplum/core';
import {
  badRequest,
  createReference,
  forbidden,
  getReferenceString,
  getStatus,
  OperationOutcomeError,
  Operator,
  resolveId,
} from '@medplum/core';
import type {
  AccessPolicy,
  ContactPoint,
  Login,
  OperationOutcome,
  Project,
  ProjectMembership,
  Reference,
  User,
} from '@medplum/fhirtypes';
import bcrypt from 'bcrypt';
import type { Handler, NextFunction, Request, Response } from 'express';
import { randomInt } from 'node:crypto';
import { authenticator } from 'otplib';
import { toDataURL } from 'qrcode';
import { getConfig } from '../config/loader';
import { EMAIL_MFA_CODE_EXPIRATION_MS, MAX_PASSWORD_LENGTH, TOTP_ENROLLMENT_EXPIRATION_MS } from '../constants';
import type { AuthenticatedRequestContext } from '../context';
import { sendEmail } from '../email/email';
import { getProjectAppName } from '../email/utils';
import { getDefaultPatientAccessPolicy } from '../fhir/default-access-policies';
import { sendOutcome } from '../fhir/outcomes';
import { getInactiveReason } from '../fhir/projectmembership';
import type { SystemRepository } from '../fhir/repo';
import { getGlobalSystemRepo } from '../fhir/repo';
import { parseSmartScopes } from '../fhir/smart';
import { getLogger } from '../logger';
import { getClientApplication, getMembershipsForLogin } from '../oauth/utils';
import { getCacheRedis } from '../redis';

export type MfaMethod = 'totp' | 'email';

/** App name used in MFA emails for projects that have not been white-labeled. */
const DEFAULT_APP_NAME = 'Medplum';

/** Authenticator app issuer used for projects that have not been white-labeled. */
const DEFAULT_MFA_ISSUER = 'medplum.com';

/**
 * Returns true if the login is limited by SMART resource scopes (e.g. `patient/Observation.rs`).
 * @param login - The login.
 * @returns True if the login has SMART resource scopes.
 */
export function hasSmartResourceScopes(login: Login): boolean {
  return parseSmartScopes(login.scope).length > 0;
}

/**
 * Returns the User reference of the authenticated caller, for routes that manage the caller's own account.
 * On-Behalf-Of is not allowed, because these routes must act on the caller's account, not the target's.
 * Logins with SMART resource scopes are not allowed, because they grant access to specific FHIR resources
 * rather than to the user's account.
 * @param ctx - The authenticated request context.
 * @returns The caller's User reference.
 */
export function getCallerUserReference(ctx: AuthenticatedRequestContext): Reference<User> {
  const { login, membership, onBehalfOfMembership } = ctx.authState;
  if (
    onBehalfOfMembership ||
    !membership.user?.reference?.startsWith('User/') ||
    membership.user.reference !== login.user?.reference ||
    hasSmartResourceScopes(login)
  ) {
    throw new OperationOutcomeError(forbidden);
  }
  return membership.user as Reference<User>;
}

/**
 * Returns true if the user signed in directly (password or Google).
 * Such logins may manage the user's account and sessions across all of the user's projects.
 * @param login - The login.
 * @returns True if the login may manage the user's account.
 */
export function canManageUserAccount(login: Login): boolean {
  return login.authMethod === 'password' || login.authMethod === 'google';
}

/**
 * Reads the User of the authenticated caller, for routes that manage the caller's own account.
 * A project-scoped User can only be managed from its own Project.
 * A server-scoped User can only be managed from a login where the user signed in directly.
 * @param ctx - The authenticated request context.
 * @returns The caller's User.
 */
export async function readUserForAccountManagement(ctx: AuthenticatedRequestContext): Promise<WithId<User>> {
  const user = await ctx.systemRepo.readReference<User>(getCallerUserReference(ctx));
  const allowed = user.project
    ? user.project.reference === getReferenceString(ctx.project)
    : canManageUserAccount(ctx.authState.login);
  if (!allowed) {
    getLogger().warn('Account update denied', {
      userId: user.id,
      projectId: ctx.project.id,
      authMethod: ctx.authState.login.authMethod,
    });
    throw new OperationOutcomeError(forbidden);
  }
  return user;
}

/**
 * Returns the MFA methods that a project allows users to enroll in.
 * Controlled by the `allowedMfaMethods` project setting, a comma-delimited
 * string (e.g. "totp", "email", or "totp,email"). When unset, only TOTP
 * authenticator enrollment is offered, preserving the historical behavior.
 * @param project - The project to read the setting from.
 * @returns The list of allowed MFA methods.
 */
export function getAllowedMfaMethods(project: Project | undefined): MfaMethod[] {
  const value = project?.setting?.find((s) => s.name === 'allowedMfaMethods')?.valueString;
  if (!value) {
    return ['totp'];
  }
  const methods = value
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is MfaMethod => s === 'totp' || s === 'email');
  return methods.length > 0 ? methods : ['totp'];
}

export function getAllowedEmailDomains(project: Project | undefined): string[] {
  return (
    project?.setting
      ?.filter((s) => s.name === 'allowedPractitionerEmailDomain')
      .map((s) => s.valueString?.trim().toLowerCase())
      .filter((domain): domain is string => !!domain) ?? []
  );
}

/**
 * Determines whether an email address is allowed to be used for a new Practitioner user or invite.
 *
 * `blockedDomains` (typically the server-wide `blockedEmailDomains` config setting) always
 * takes precedence: a blocked domain is rejected even if it also appears in the project's
 * `allowedPractitionerEmailDomain` setting.
 * @param email - The email address to check.
 * @param project - The project the email is being used with, if known.
 * @param blockedDomains - Domains that are never allowed, regardless of project settings.
 * @returns True if the email's domain is allowed.
 */
export function isPractitionerEmailDomainAllowed(
  email: string,
  project: Project | undefined,
  blockedDomains: string[] = []
): boolean {
  const atIndex = email.lastIndexOf('@');
  const domain = atIndex === -1 ? '' : email.slice(atIndex + 1).toLowerCase();

  if (blockedDomains.some((blocked) => blocked.trim().toLowerCase() === domain)) {
    return false;
  }

  const allowedDomains = getAllowedEmailDomains(project);
  if (allowedDomains.length === 0) {
    return true;
  }
  return allowedDomains.includes(domain);
}

/**
 * Access policy for a self-registered patient.
 * Requires `Project.setting` `openPatientRegistration` to be `true`, then {@link getDefaultPatientAccessPolicy}.
 * @param project - The project a user is attempting to register into.
 * @returns The access policy reference, or undefined when registration is not allowed.
 */
export function getOpenRegistrationAccessPolicy(project: Project): Reference<AccessPolicy> | undefined {
  if (project.setting?.find((s) => s.name === 'openPatientRegistration')?.valueBoolean !== true) {
    return undefined;
  }
  return getDefaultPatientAccessPolicy(project);
}

/**
 * Determines whether a project accepts open self-registration.
 * @param project - The project a user is attempting to register into.
 * @returns An OperationOutcome describing the rejection, or undefined if registration is allowed.
 */
export function projectRegistrationAllowed(project: Project): OperationOutcome | undefined {
  const inactiveReason = getInactiveReason(project);
  if (inactiveReason) {
    return badRequest(inactiveReason);
  }
  if (!getOpenRegistrationAccessPolicy(project)) {
    return badRequest('Project does not allow open registration');
  }
  return undefined;
}

/**
 * Determines whether MFA is required for a user logging in to a project.
 *
 * The project's `mfaRequired` setting (a boolean) can only *tighten* the
 * requirement: enabling it forces MFA across the whole project even for users
 * whose own `User.mfaRequired` flag is unset or `false`. It never relaxes a
 * user who individually requires MFA.
 * @param user - The user logging in.
 * @param project - The project the user is logging in to, if known.
 * @returns True if the user must use MFA.
 */
export function isMfaRequired(user: User, project: Project | undefined): boolean {
  const projectMfaRequired = project?.setting?.find((s) => s.name === 'mfaRequired')?.valueBoolean;
  return Boolean(projectMfaRequired) || Boolean(user.mfaRequired);
}

/**
 * Builds the authenticator (TOTP) enrollment payload offered to a login.
 *
 * Each login is offered its own secret, kept for `TOTP_ENROLLMENT_EXPIRATION_MS`
 * so the URI is stable across repeated calls for that login. It only becomes
 * `User.mfaSecret` when the same login confirms it with a code, so the secret
 * of an enrolled authenticator is never part of an offer.
 *
 * The issuer is the project's app name and the account name identifies the user,
 * so the entry reads as "Acme Health" / "alice@example.com" in the user's
 * authenticator app. Authenticator apps show the issuer as the entry's title, so
 * it is the part that carries the branding; the Key URI spec forbids colons in
 * either field because apps split the label on the first one. Projects without an
 * `appName` keep the `medplum.com` issuer.
 * @param login - The login the enrollment is offered to.
 * @param user - The user enrolling in an authenticator app.
 * @param project - The project the user is logging in to, if known.
 * @returns The enrollment URI and a QR code data URL for it.
 */
export async function buildTotpEnrollment(
  login: Login,
  user: WithId<User>,
  project: Project | undefined
): Promise<{ enrollUri: string; enrollQrCode: string }> {
  const offered = authenticator.generateSecret();
  // Stores the new secret unless the login already has one, which is returned instead
  const mfaSecret =
    (await getCacheRedis().set(
      getTotpEnrollmentKey(login, user),
      offered,
      'PX',
      TOTP_ENROLLMENT_EXPIRATION_MS,
      'NX',
      'GET'
    )) ?? offered;
  const issuer = (getProjectAppName(project) ?? DEFAULT_MFA_ISSUER).replaceAll(':', '');
  const enrollUri = authenticator.keyuri(user.email ?? user.id, issuer, mfaSecret);
  return { enrollUri, enrollQrCode: await toDataURL(enrollUri) };
}

/**
 * Returns the authenticator (TOTP) secret that `buildTotpEnrollment` offered to a login.
 * @param login - The login confirming the enrollment.
 * @param user - The user enrolling in an authenticator app.
 * @returns The offered secret, or undefined if none was offered or the offer has expired.
 */
export async function getTotpEnrollmentSecret(login: Login, user: WithId<User>): Promise<string | undefined> {
  return (await getCacheRedis().get(getTotpEnrollmentKey(login, user))) ?? undefined;
}

/**
 * Ends the authenticator (TOTP) enrollment offer made to a login.
 * @param login - The login the enrollment was offered to.
 * @param user - The user the enrollment was offered for.
 */
export async function clearTotpEnrollmentSecret(login: Login, user: WithId<User>): Promise<void> {
  await getCacheRedis().del(getTotpEnrollmentKey(login, user));
}

/**
 * Enrolls the user in TOTP with the secret that was offered to the login, and ends the offer.
 * @param login - The login that confirmed the offered secret.
 * @param user - The user.
 * @param secret - The offered secret.
 */
export async function enrollTotp(login: Login, user: WithId<User>, secret: string): Promise<void> {
  try {
    // If the user changed since it was read (e.g. another login enrolled), fail rather than overwrite it
    await getGlobalSystemRepo().updateResource(
      { ...user, mfaSecret: secret, mfaEnrolled: true, mfaMethod: addMfaMethod(user, 'totp') },
      { ifMatch: user.meta?.versionId }
    );
  } catch (err) {
    if (err instanceof OperationOutcomeError && getStatus(err.outcome) === 412) {
      throw new OperationOutcomeError(badRequest('Already enrolled'));
    }
    throw err;
  }
  await clearTotpEnrollmentSecret(login, user);
}

/**
 * Returns the union of the user's existing MFA methods plus the new method.
 * @param user - The user.
 * @param method - The method to add.
 * @returns The updated list of MFA methods.
 */
export function addMfaMethod(user: User, method: MfaMethod): MfaMethod[] {
  const methods = getEnrolledMfaMethods(user);
  if (!methods.includes(method)) {
    methods.push(method);
  }
  return methods;
}

function getTotpEnrollmentKey(login: Login, user: WithId<User>): string {
  if (!login.id) {
    throw new OperationOutcomeError(badRequest('Invalid login'));
  }
  return `medplum:mfa:totp-enroll:${user.id.toLowerCase()}:${login.id.toLowerCase()}`;
}

/**
 * Returns the MFA methods that a user has enrolled in.
 * Existing users enrolled before the introduction of `User.mfaMethod` are
 * treated as TOTP, which was the only method at the time.
 * @param user - The user.
 * @returns The list of enrolled MFA methods, or an empty array if not enrolled.
 */
export function getEnrolledMfaMethods(user: User): MfaMethod[] {
  if (user.mfaMethod && user.mfaMethod.length > 0) {
    return user.mfaMethod;
  }
  return user.mfaEnrolled ? ['totp'] : [];
}

/**
 * Clears the emailed MFA code from a login so it cannot be reused.
 * Patched rather than written from `login`, which may predate a refresh-token rotation.
 * @param login - The login holding the code.
 */
export async function clearMfaEmailCode(login: WithId<Login>): Promise<void> {
  if (login.emailMfa) {
    await getGlobalSystemRepo().patchResource<Login>('Login', login.id, [{ op: 'remove', path: '/emailMfa' }]);
  }
}

/**
 * Generates a single-use 6-digit code for email-based MFA, stores a hash of it
 * (along with its expiration time) on the login, and emails the code to the user.
 * The code is cleared once it is verified (see verifyMfaToken).
 * @param login - The login to attach the hashed code to.
 * @param user - The user to email.
 * @param project - The project the user is logging in to, if known. Supplies the
 * app name in the message, and the project-level SMTP configuration if the user is scoped to that project.
 */
export async function sendMfaEmailCode(
  login: WithId<Login>,
  user: User,
  project: WithId<Project> | undefined
): Promise<void> {
  const systemRepo = getGlobalSystemRepo();
  const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
  const codeHash = await bcryptHashPassword(code);
  const expiresAt = new Date(Date.now() + EMAIL_MFA_CODE_EXPIRATION_MS).toISOString();
  // Patched rather than written from `login`, which may predate a refresh-token rotation
  await systemRepo.patchResource<Login>('Login', login.id, [
    { op: 'add', path: '/emailMfa', value: { codeHash, expiresAt } },
  ]);
  const expirationMinutes = Math.floor(EMAIL_MFA_CODE_EXPIRATION_MS / 60_000);
  const appName = getProjectAppName(project) ?? DEFAULT_APP_NAME;
  await sendEmail(
    systemRepo,
    {
      to: user.email,
      subject: `Your ${appName} verification code: ${code}`,
      text: [
        `Below is your requested ${appName} verification code. You can copy it into the open browser window to confirm your login.`,
        '',
        code,
        '',
        `This code will expire in ${expirationMinutes} minutes. If you did not try to sign in, you can safely ignore this email.`,
        '',
        'Thank you,',
        `The ${appName} Team`,
        '',
      ].join('\n'),
    },
    // Like other account emails, use the project's relay only for a user scoped to that project
    project && user.project?.reference === getReferenceString(project) ? project : undefined
  );
}

/**
 * Verifies that the supplied token matches the single-use email code stored on
 * the login (and that it has not expired). Used both to complete email-based
 * MFA enrollment and to satisfy the email factor when changing MFA settings.
 * @param login - The login holding the hashed email code, if any.
 * @param token - The user supplied 6-digit code.
 * @returns True if the code matches and is unexpired.
 */
export async function verifyEmailMfaCode(login: Login, token: string | undefined): Promise<boolean> {
  if (!token || !login.emailMfa) {
    return false;
  }
  return new Date(login.emailMfa.expiresAt).getTime() >= Date.now() && bcrypt.compare(token, login.emailMfa.codeHash);
}

export async function createProfile(
  systemRepo: SystemRepository,
  project: Project,
  resourceType: 'Patient' | 'Practitioner' | 'RelatedPerson',
  firstName: string,
  lastName: string,
  email: string | undefined
): Promise<WithId<ProfileResource>> {
  const logger = getLogger();
  logger.info('Creating profile', { resourceType, firstName, lastName });
  let telecom: ContactPoint[] | undefined = undefined;
  if (email) {
    telecom = [{ system: 'email', use: 'work', value: email }];
  }

  const result = await systemRepo.createResource({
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
    telecom,
  } as ProfileResource);
  logger.info('Created profile', { id: result.id });
  return result;
}

export async function createProjectMembership(
  systemRepo: SystemRepository,
  user: User,
  project: Project,
  profile: ProfileResource,
  details?: Partial<ProjectMembership>
): Promise<WithId<ProjectMembership>> {
  const logger = getLogger();
  logger.info('Creating project membership', { name: project.name });

  const result = await systemRepo.createResource<ProjectMembership>({
    ...details,
    resourceType: 'ProjectMembership',
    project: createReference(project),
    user: createReference(user),
    profile: createReference(profile),
  });
  logger.info('Created project memberships', { id: result.id });
  return result;
}

/**
 * Reads the project associated with a login, if one is set.
 * @param login - The login resource.
 * @returns The project, or undefined if the login has no concrete project.
 */
export async function getLoginProject(login: Login): Promise<WithId<Project> | undefined> {
  const reference = login.project?.reference;
  if (!reference || reference === 'Project/new') {
    return undefined;
  }
  try {
    return await getGlobalSystemRepo().readReference<Project>(login.project as Reference<Project>);
  } catch {
    return undefined;
  }
}

/**
 * Sends a login response to the client.
 * If the user has multiple profiles, sends the list of profiles to choose from.
 * Otherwise, sends the authorization code.
 * @param res - The response object.
 * @param login - The login details.
 */
export async function sendLoginResult(res: Response, login: Login): Promise<void> {
  const systemRepo = getGlobalSystemRepo();
  const user = await systemRepo.readReference<User>(login.user as Reference<User>);
  const project = await getLoginProject(login);

  if (isMfaRequired(user, project) && !user.mfaEnrolled && login.authMethod === 'password' && !login.mfaVerified) {
    const { enrollUri, enrollQrCode } = await buildTotpEnrollment(login, user, project);
    res.json({
      login: login.id,
      mfaEnrollRequired: true,
      enrollUri,
      enrollQrCode,
      allowedMfaMethods: getAllowedMfaMethods(project),
    });
    return;
  }

  if (user.mfaEnrolled && login.authMethod === 'password' && !login.mfaVerified) {
    const mfaMethods = getEnrolledMfaMethods(user);
    // If email is the user's only MFA method, send the verification code
    // immediately so they can enter it without any further interaction. A set
    // emailMfa means a code has already been issued for this login, so
    // don't re-send (e.g. when the login status endpoint is queried again).
    if (mfaMethods.length === 1 && mfaMethods[0] === 'email' && !login.emailMfa) {
      await sendMfaEmailCode(login as WithId<Login>, user, project);
    }
    res.json({ login: login.id, mfaRequired: true, mfaMethods, email: user.email });
    return;
  }

  if (login.project?.reference === 'Project/new') {
    // User is creating a new project.
    res.json({ login: login.id });
    return;
  }

  if (login.membership) {
    // User only has one profile, so proceed
    sendLoginCookie(res, login);
    res.json({
      login: login.id,
      code: login.code,
    });
    return;
  }

  // User has multiple profiles, so the user needs to select
  const memberships = await getMembershipsForLogin(login);
  const uniqueRefs = [...new Map(memberships.map((m) => [m.project.reference, m.project])).values()];
  const projects = await systemRepo.readReferences<Project>(uniqueRefs);
  const freshProjectMap = new Map<string, Reference<Project>>();
  for (const project of projects) {
    if (!(project instanceof Error)) {
      freshProjectMap.set(getReferenceString(project), createReference(project));
    }
  }

  const redactedMemberships = memberships.map((m) => ({
    id: m.id,
    project: m.project.reference ? freshProjectMap.get(m.project.reference) : m.project,
    profile: m.profile,
    identifier: m.identifier,
  }));
  res.json({
    login: login.id,
    memberships: redactedMemberships,
  });
}

/**
 * Adds a login cookie to the response if this is a OAuth2 client login.
 * @param res - The response object.
 * @param login - The login details.
 */
export function sendLoginCookie(res: Response, login: Login): void {
  if (login.client) {
    const cookieName = 'medplum-' + resolveId(login.client);
    res.cookie(cookieName, login.cookie as string, {
      maxAge: 3600 * 1000,
      sameSite: 'none',
      secure: true,
      httpOnly: true,
    });
  }
}

/**
 * Verifies the recaptcha response from the client.
 * @param secretKey - The Recaptcha secret key to use for verification.
 * @param recaptchaToken - The Recaptcha response from the client.
 * @returns True on success, false on failure.
 */
export async function verifyRecaptcha(secretKey: string, recaptchaToken: string): Promise<boolean> {
  const url =
    'https://www.google.com/recaptcha/api/siteverify' +
    '?secret=' +
    encodeURIComponent(secretKey) +
    '&response=' +
    encodeURIComponent(recaptchaToken);

  const response = await fetch(url, { method: 'POST', headers: { 'Accept-Encoding': 'identity' } });
  const json = (await response.json()) as { success: boolean };
  return json.success;
}

/**
 * Returns project ID if clientId is provided.
 * @param clientId - clientId from the client
 * @param projectId - projectId from the client
 * @returns The Project ID
 * @throws OperationOutcomeError
 */
export async function getProjectIdByClientId(
  clientId: string | undefined,
  projectId: string | undefined
): Promise<string | undefined> {
  // For OAuth2 flow, check the clientId
  if (clientId) {
    const client = await getClientApplication(clientId);
    const clientProjectId = client.meta?.project;
    if (!clientProjectId && projectId !== 'new') {
      // A client without a project (server config `defaultOAuthClients`) can sign users in to any project
      return projectId;
    }
    if (projectId !== undefined && projectId !== clientProjectId) {
      throw new OperationOutcomeError(badRequest('Invalid projectId'));
    }
    return clientProjectId;
  }

  return projectId;
}

/**
 * Returns a project by recaptcha site key.
 * @param recaptchaSiteKey - reCAPTCHA site key from the client.
 * @param projectId - Optional project ID from the client.
 * @returns Project if found, otherwise undefined.
 */
function getProjectByRecaptchaSiteKey(
  recaptchaSiteKey: string,
  projectId: string | undefined
): Promise<WithId<Project> | undefined> {
  const filters = [
    {
      code: 'recaptcha-site-key',
      operator: Operator.EQUALS,
      value: recaptchaSiteKey,
    },
  ];

  if (projectId) {
    filters.push({
      code: '_id',
      operator: Operator.EQUALS,
      value: projectId,
    });
  }

  return getGlobalSystemRepo().searchOne<Project>({ resourceType: 'Project', filters });
}

/**
 * Returns the bcrypt hash of the password.
 *
 * Rejects passwords longer than {@link MAX_PASSWORD_LENGTH} bytes as a
 * defense-in-depth backstop. Route validators are the front line, but enforcing
 * the cap at the single hashing chokepoint means any current or future caller is
 * protected regardless of the route it came through.
 * @param password - The input password.
 * @returns The bcrypt hash of the password.
 */
export function bcryptHashPassword(password: string): Promise<string> {
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_LENGTH) {
    throw new OperationOutcomeError(badRequest(`Password must be no more than ${MAX_PASSWORD_LENGTH} characters`));
  }
  return bcrypt.hash(password, getConfig().bcryptHashSalt);
}

export function validateRecaptcha(projectValidation?: (p: Project) => OperationOutcome | undefined): Handler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const recaptchaSiteKey = req.body.recaptchaSiteKey;
    const config = getConfig();
    let secretKey: string | undefined = config.recaptchaSecretKey;

    if (recaptchaSiteKey && recaptchaSiteKey !== config.recaptchaSiteKey) {
      // If the recaptcha site key is not the main Medplum recaptcha site key,
      // then it must be associated with a Project.
      // The user can only authenticate with that project.
      const project = await getProjectByRecaptchaSiteKey(recaptchaSiteKey, req.body.projectId);
      if (!project) {
        sendOutcome(res, badRequest('Invalid recaptchaSiteKey'));
        return;
      }
      secretKey = project.site?.find((s) => s.recaptchaSiteKey === recaptchaSiteKey)?.recaptchaSecretKey;
      if (!secretKey) {
        sendOutcome(res, badRequest('Invalid recaptchaSecretKey'));
        return;
      }

      const validationOutcome = projectValidation?.(project);
      if (validationOutcome) {
        sendOutcome(res, validationOutcome);
        return;
      }
    }

    if (secretKey) {
      if (!req.body.recaptchaToken) {
        sendOutcome(res, badRequest('Recaptcha token is required'));
        return;
      }

      if (!(await verifyRecaptcha(secretKey, req.body.recaptchaToken))) {
        sendOutcome(res, badRequest('Recaptcha failed'));
        return;
      }
    }
    next();
  };
}
