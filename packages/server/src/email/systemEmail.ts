// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
// Modified by Sayvo: system emails (invites, password resets) use the clinic's own email settings first.
import type { WithId } from '@medplum/core';
import { normalizeErrorString } from '@medplum/core';
import type { Project } from '@medplum/fhirtypes';
import type Mail from 'nodemailer/lib/mailer';
import type { Repository } from '../fhir/repo';
import { globalLogger } from '../logger';
import { sendEmail } from './email';
import { getProjectSmtpConfig } from './utils';

/**
 * Sends an email that the server itself originates, such as a staff invite or a password reset.
 *
 * Each clinic is its own project. If the clinic saved its own mail server (Settings > Email), the email goes through it.
 * If the clinic has none, the server's shared sender is used. If the clinic's settings fail, for example because a password
 * expired, the shared sender is used so that nobody is locked out of a password reset.
 * @param repo - The repository to use.
 * @param options - The nodemailer options.
 * @param project - The clinic's project, if known.
 */
export async function sendSystemEmail(repo: Repository, options: Mail.Options, project?: WithId<Project>): Promise<void> {
  let clinicSmtp = false;
  if (project) {
    try {
      clinicSmtp = !!getProjectSmtpConfig(project);
    } catch {
      // Saved but incomplete: try it, then fall back below.
      clinicSmtp = true;
    }
  }

  if (!project || !clinicSmtp) {
    await sendEmail(repo, options);
    return;
  }

  try {
    // sendEmail changes the options it is given, so the fallback below starts from an untouched copy.
    await sendEmail(repo, { ...options }, project);
  } catch (err) {
    globalLogger.warn("Clinic email settings failed; using the shared sender", {
      projectId: project.id,
      err: normalizeErrorString(err),
    });
    await sendEmail(repo, options);
  }
}
