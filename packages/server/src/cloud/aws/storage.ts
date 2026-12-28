// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/cloudfront-signer';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl as s3GetSignedUrl } from '@aws-sdk/s3-request-presigner';
import { concatUrls } from '@medplum/core';
import type { Binary } from '@medplum/fhirtypes';
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { getConfig } from '../../config/loader';
import type { PresignedUrlOptions } from '../../storage/base';
import { BaseBinaryStorage } from '../../storage/base';
import type { BinarySource } from '../../storage/types';

interface SseCParams {
  SSECustomerAlgorithm: string;
  SSECustomerKey: string;
  SSECustomerKeyMD5: string;
}

/**
 * The S3Storage class stores binary data in an AWS S3 bucket.
 * Files are stored in bucket/binary/binary.id/binary.meta.versionId.
 */
export class S3Storage extends BaseBinaryStorage {
  private readonly client: S3Client;
  readonly bucket: string;
  private readonly sseC: SseCParams | undefined;

  constructor(bucket: string) {
    super();
    const config = getConfig();
    this.client = new S3Client({ region: config.awsRegion });
    this.bucket = bucket;

    if (config.sseCustomerKey) {
      this.sseC = {
        SSECustomerAlgorithm: 'AES256',
        SSECustomerKey: config.sseCustomerKey,
        SSECustomerKeyMD5: createHash('md5').update(Buffer.from(config.sseCustomerKey, 'base64')).digest('base64'),
      };
    }
  }

  /**
   * Writes a file to S3.
   *
   * Early implementations used the simple "PutObjectCommand" to write the blob to S3.
   * However, PutObjectCommand does not support streaming.
   *
   * We now use the `@aws-sdk/lib-storage` package.
   *
   * Learn more:
   * https://github.com/aws/aws-sdk-js-v3/blob/main/UPGRADING.md#s3-multipart-upload
   * https://github.com/aws/aws-sdk-js-v3/tree/main/lib/lib-storage
   *
   * Be mindful of Cache-Control settings.
   *
   * Because we use signed URLs intended for one hour use,
   * we set "max-age" to 1 hour = 3600 seconds.
   *
   * But we want CloudFront to cache the response for 1 day,
   * so we set "s-maxage" to 1 day = 86400 seconds.
   *
   * Learn more:
   * https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/Expiration.html
   * @param key - The S3 key.
   * @param contentType - Optional binary content type.
   * @param stream - The Node.js stream of readable content.
   */
  async writeFile(key: string, contentType: string | undefined, stream: BinarySource): Promise<void> {
    const upload = new Upload({
      params: {
        Bucket: this.bucket,
        Key: key,
        CacheControl: 'max-age=3600, s-maxage=86400',
        ContentType: contentType ?? 'application/octet-stream',
        Body: stream,
        ...this.sseC,
      },
      client: this.client,
      queueSize: 3,
    });

    await upload.done();
  }

  async readFile(key: string): Promise<Readable> {
    const output = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...this.sseC,
      })
    );
    return output.Body as Readable;
  }

  async deleteFile(key: string): Promise<void> {
    // S3 DeleteObject is idempotent: deleting a missing key returns success.
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      })
    );
  }

  async copyFile(sourceKey: string, destinationKey: string): Promise<void> {
    try {
      await this.client.send(
        new CopyObjectCommand({
          CopySource: `${this.bucket}/${sourceKey}`,
          Bucket: this.bucket,
          Key: destinationKey,
          ...this.sseC,
          ...(this.sseC && {
            CopySourceSSECustomerAlgorithm: this.sseC.SSECustomerAlgorithm,
            CopySourceSSECustomerKey: this.sseC.SSECustomerKey,
            CopySourceSSECustomerKeyMD5: this.sseC.SSECustomerKeyMD5,
          }),
        })
      );
    } catch (err) {
      if (!(err instanceof S3ServiceException && err.name === 'NoSuchKey')) {
        throw err;
      }
    }
  }

  /**
   * Returns the tags on an S3 object as a key/value map.
   * @param key - The S3 key.
   * @returns The object tags.
   */
  async getObjectTags(key: string): Promise<Record<string, string>> {
    const response = await this.client.send(new GetObjectTaggingCommand({ Bucket: this.bucket, Key: key }));
    const tags: Record<string, string> = {};
    for (const tag of response.TagSet ?? []) {
      if (tag.Key) {
        tags[tag.Key] = tag.Value ?? '';
      }
    }
    return tags;
  }

  /**
   * Replaces all tags on an S3 object.
   * @param key - The S3 key.
   * @param tags - The complete new tag set.
   */
  async putObjectTags(key: string, tags: Record<string, string>): Promise<void> {
    await this.client.send(
      new PutObjectTaggingCommand({
        Bucket: this.bucket,
        Key: key,
        Tagging: { TagSet: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) },
      })
    );
  }

  /**
   * Returns a presigned URL for the Binary resource content.
   *
   * Reference:
   * https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/modules/_aws_sdk_cloudfront_signer.html
   *
   * @param binary - Binary resource.
   * @param opts - Optional parameters.
   * @returns Presigned URL to access the binary data.
   */
  async getPresignedUrl(binary: Binary, opts?: PresignedUrlOptions): Promise<string> {
    const config = getConfig();

    if (!config.signingKey || !config.signingKeyId || opts?.upload) {
      const Key = this.getKey(binary);
      const cmd = opts?.upload
        ? new PutObjectCommand({ Bucket: this.bucket, Key, ...this.sseC })
        : new GetObjectCommand({ Bucket: this.bucket, Key, ...this.sseC });
      return s3GetSignedUrl(this.client, cmd, { expiresIn: 3600 });
    }

    const storageBaseUrl = config.storageBaseUrl;
    const unsignedUrl = concatUrls(storageBaseUrl, `${binary.id}/${binary.meta?.versionId}`);
    const dateLessThan = new Date();
    dateLessThan.setHours(dateLessThan.getHours() + 1);
    return getSignedUrl({
      url: unsignedUrl,
      keyPairId: config.signingKeyId,
      dateLessThan: dateLessThan.toISOString(),
      privateKey: config.signingKey,
      passphrase: config.signingKeyPassphrase,
    });
  }
}
