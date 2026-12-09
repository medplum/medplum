// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import Client from 'ssh2-sftp-client';
import type { FileInfo } from 'ssh2-sftp-client';

/**
 * This Bot demonstrates Medplum's SFTP capabilities.
 * It uses the ssh2-sftp-client library to list all the files on a demo SFTP server.
 * @returns The data returned by the `list` command
 */
export async function handler(): Promise<FileInfo[] | boolean> {
  console.log('SFTP test');
  let data: FileInfo[] | undefined = undefined;
  try {
    const sftp = new Client();
    await sftp.connect({
      host: 'test.rebex.net',
      username: 'demo',
      password: process.env.SFTP_PASSWORD,
    });
    data = await sftp.list('.');
    console.log('data', data);
  } catch (err) {
    console.log('error', err);
    return false;
  }
  return data;
}
