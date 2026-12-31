// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Binary } from '@medplum/fhirtypes';
import { PassThrough } from 'stream';
import type { Mock } from 'vitest';
import { vi } from 'vitest';
import { GoogleCloudStorage } from './storage';

describe('Integration Tests for GoogleCloudStorage', () => {
  const testStorageString = 'your-project-id:your-test-bucket';
  let storage: GoogleCloudStorage;

  beforeEach(() => {
    storage = new GoogleCloudStorage(testStorageString);
  });

  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  const testBinary: Binary = {
    id: 'test123',
    meta: { versionId: 'v1' },
    resourceType: 'Binary', // Added resourceType
    contentType: 'text/plain', // Added contentType
  };

  test('should write and then read a binary file', async () => {
    const content = 'Hello, world!';
    const contentStream = new PassThrough();
    contentStream.end(content);

    await storage.writeBinary(testBinary, 'test.txt', 'text/plain', contentStream);

    const readStream = await storage.readBinary(testBinary);
    let data = '';
    for await (const chunk of readStream) {
      data += chunk;
    }
    expect(data).toEqual(content);
  });

  test('should write a string', async () => {
    const content = 'Hello, world!';

    await storage.writeBinary(testBinary, 'test.txt', 'text/plain', content);

    const readStream = await storage.readBinary(testBinary);
    let data = '';
    for await (const chunk of readStream) {
      data += chunk;
    }
    expect(data).toEqual(content);
  });

  test('should skip a missing source when copying', async () => {
    // The bucket is private; the mocked @google-cloud/storage makes its file() a vi.fn
    const mocked = storage as unknown as { bucket: { file: Mock } };
    const file = mocked.bucket.file;
    file.mockReturnValueOnce({
      copy: vi.fn().mockRejectedValue(Object.assign(new Error('No such object'), { code: 404 })),
    });
    await expect(storage.copyFile('source', 'destination')).resolves.toBeUndefined();

    file.mockReturnValueOnce({
      copy: vi.fn().mockRejectedValue(Object.assign(new Error('Permission denied'), { code: 403 })),
    });
    await expect(storage.copyFile('source', 'destination')).rejects.toThrow('Permission denied');
  });

  test('should generate a valid signed URL', async () => {
    const url = await storage.getPresignedUrl(testBinary);
    expect(url).toContain('https://');
  });
});
