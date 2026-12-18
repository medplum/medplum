// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { concatUrls } from '@medplum/core';
import type { Binary } from '@medplum/fhirtypes';
import { createSign } from 'node:crypto';
import { getConfig } from '../config/loader';
import type { PresignedUrlOptions } from './base';

/**
 * Generates a presigned URL for a Binary resource.
 * This URL can be used to access the binary data securely.
 * This presigned URL is only valid when using the built-in storage handler.
 * @param binary - The Binary resource to generate a presigned URL for.
 * @param opts - Optional parameters.
 * @param opts.upload - True if the URL should allow uploading binary contents.
 * @returns The presigned URL as a string.
 */
export async function generatePresignedUrl(binary: Binary, opts?: PresignedUrlOptions): Promise<string> {
  const config = getConfig();
  const storageBaseUrl = config.storageBaseUrl;
  const result = new URL(concatUrls(storageBaseUrl, `${binary.id}/${binary.meta?.versionId}`));

  const dateLessThan = new Date();
  dateLessThan.setHours(dateLessThan.getHours() + 1);
  result.searchParams.set('Expires', Math.floor(dateLessThan.getTime() / 1000).toString());

  // Selects the shard to read the Binary from. Empty for a Binary without a project.
  result.searchParams.set('Project', binary.meta?.project ?? '');

  const url = (opts?.upload ? 'PUT ' : 'GET ') + result.toString();
  if (config.signingKey) {
    const privateKey = { key: config.signingKey, passphrase: config.signingKeyPassphrase };
    const signature = createSign('sha256').update(url).sign(privateKey, 'base64');
    result.searchParams.set('Signature', signature);
  }

  return result.toString();
}
