// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import SftpClient from 'ssh2-sftp-client';
import type { SftpConnectConfig } from 'ssh2-sftp-client';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Connects to an SFTP server, retrying failed attempts with exponential backoff.
 * ssh2-sftp-client v13 dropped its built-in `retries` connect options, so this restores that behavior.
 * @param config - The SFTP connection config.
 * @param retries - Number of retries after the first failed attempt.
 * @param minTimeoutMs - Delay before the first retry, in milliseconds.
 * @param factor - Multiplier applied to the delay after each retry.
 * @returns A connected SFTP client.
 */
export async function connectWithRetry(
  config: SftpConnectConfig,
  retries = 5,
  minTimeoutMs = 2000,
  factor = 2
): Promise<SftpClient> {
  for (let attempt = 0; ; attempt++) {
    // Fresh client per attempt so a failed connection never leaks state into the next one
    const sftp = new SftpClient();
    try {
      await sftp.connect(config);
      return sftp;
    } catch (err) {
      if (attempt >= retries) {
        throw err;
      }
      const delayMs = minTimeoutMs * factor ** attempt;
      console.log(`SFTP connect attempt ${attempt + 1} failed, retrying in ${delayMs}ms`);
      await sleep(delayMs);
    }
  }
}
