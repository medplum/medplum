// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Binary } from '@medplum/fhirtypes';
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { access, copyFile, mkdir, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream';
import { getLogger } from '../logger';
import type { PresignedUrlOptions } from './base';
import { BaseBinaryStorage } from './base';
import type { BinarySource } from './types';
import { checkFileMetadata } from './utils';

/**
 * The FileSystemStorage class stores binary blobs on the file system.
 * Files are stored in <baseDir>/binary.id/binary.meta.versionId.
 */
export class FileSystemStorage extends BaseBinaryStorage {
  private readonly baseDir: string;

  constructor(baseDir: string) {
    super();
    this.baseDir = baseDir;
  }

  writeBinary(
    binary: Binary,
    filename: string | undefined,
    contentType: string | undefined,
    stream: BinarySource
  ): Promise<void> {
    checkFileMetadata(filename, contentType);
    return this.writeFile(this.getKey(binary), contentType, stream);
  }

  async writeFile(key: string, _contentType: string | undefined, input: BinarySource): Promise<void> {
    const fullPath = this.getPath(key);
    await this.ensureDirForFileExists(fullPath);

    const writeStream = createWriteStream(fullPath, { flags: 'w' });
    return new Promise((resolve, reject) => {
      pipeline(input, writeStream, (err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }

  async readFile(key: string): Promise<Readable> {
    const filePath = this.getPath(key);
    try {
      await access(filePath);
      return createReadStream(filePath);
    } catch (err: any) {
      getLogger().debug('File not found', err);
      throw new Error('File not found');
    }
  }

  readFileByUrlForTests(url: URL): string {
    const [_empty, _storage, binaryId, versionId] = url.pathname.split('/');
    const binary: Binary = {
      resourceType: 'Binary',
      id: binaryId,
      meta: { versionId: versionId },
      contentType: 'test',
    };
    return readFileSync(this.getPath(this.getKey(binary)), 'utf8');
  }

  async copyFile(sourceKey: string, destinationKey: string): Promise<void> {
    const sourcePath = this.getPath(sourceKey);
    const destinationPath = this.getPath(destinationKey);
    await this.ensureDirForFileExists(destinationPath);
    try {
      await copyFile(sourcePath, destinationPath);
    } catch (err) {
      // The destination directory exists, so ENOENT means the source is missing
      if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) {
        throw err;
      }
    }
  }

  async deleteFile(key: string): Promise<void> {
    // force: true makes delete idempotent: it does not throw if the file is absent.
    await rm(this.getPath(key), { force: true });
  }

  async getPresignedUrl(_binary: Binary, _opts?: PresignedUrlOptions): Promise<string> {
    // The built-in storage route needs the Binary's project, which only the repository can supply
    throw new Error('Use getPresignedUrl from storage/loader for file system storage');
  }

  private async ensureDirForFileExists(filePath: string): Promise<void> {
    const dir = filePath.substring(0, filePath.lastIndexOf(sep));
    await this.ensureDirExists(dir);
  }

  private async ensureDirExists(dirPath: string): Promise<void> {
    await mkdir(dirPath, { recursive: true });
  }

  private getPath(key: string): string {
    const baseDir = resolve(this.baseDir);
    const fullPath = resolve(baseDir, key.replace('binary/', ''));
    if (!fullPath.startsWith(baseDir + sep)) {
      throw new Error('Invalid storage key');
    }
    return fullPath;
  }
}
