// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { SFTPWrapper } from 'ssh2';
import SftpClient from 'ssh2-sftp-client';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { connectWithRetry } from './sftp-utils';

vi.mock('ssh2-sftp-client');

const config = { host: 'example.com', username: 'user', privateKey: 'key' };

describe('connectWithRetry', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('Retries until a connection succeeds', async () => {
    const connect = vi
      .spyOn(SftpClient.prototype, 'connect')
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValue({} as SFTPWrapper);

    await expect(connectWithRetry(config, 5, 1)).resolves.toBeInstanceOf(SftpClient);
    expect(connect).toHaveBeenCalledTimes(3);
    expect(connect).toHaveBeenCalledWith(config);
  });

  test('Throws the last error once retries are exhausted', async () => {
    const connect = vi.spyOn(SftpClient.prototype, 'connect').mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(connectWithRetry(config, 2, 1)).rejects.toThrow('ECONNREFUSED');
    expect(connect).toHaveBeenCalledTimes(3);
  });
});
