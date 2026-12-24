// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ContentType } from '@medplum/core';
import type { Binary } from '@medplum/fhirtypes';
import { createSign, randomUUID } from 'crypto';
import express from 'express';
import type { Server } from 'http';
import { request as httpRequest } from 'http';
import type { AddressInfo } from 'net';
import { Readable } from 'stream';
import request from 'supertest';
import { initApp, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import type { ServerConfig } from '../config/utils';
import { getTestProjectSystemRepo } from '../fhir/repository/test-utils';
import { createTestProject, streamToString, withTestContext } from '../test.setup';
import { getBinaryStorage } from './loader';
import { generatePresignedUrl } from './presign';

const app = express();
let config: ServerConfig;
let server: Server;
let binary: Binary;

// Signature verification covers the full URL including host, so requests must go to the
// address that storageBaseUrl points at. Strip the origin and let supertest supply it.
function toPath(url: string): string {
  const parsed = new URL(url);
  return parsed.pathname + parsed.search;
}

describe('Storage Routes', () => {
  const systemRepo = getTestProjectSystemRepo();
  beforeAll(async () => {
    config = await loadTestConfig();
    server = await initApp(app, config);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    config.storageBaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/storage/`;

    binary = await withTestContext(async () => {
      const result = await systemRepo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: ContentType.TEXT,
      });
      return result;
    });

    const req = new Readable();
    req.push('hello world');
    req.push(null);
    (req as any).headers = {};
    await getBinaryStorage().writeBinary(binary, 'hello.txt', ContentType.TEXT, req);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Missing signature', async () => {
    const res = await request(app).get(`/storage/${binary.id}?Expires=123`);
    expect(res).toHaveStatus(401);
  });

  test('Missing expires', async () => {
    const res = await request(app).get(`/storage/${binary.id}?Signature=xyz`);
    expect(res).toHaveStatus(410);
  });

  test('Invalid signature', async () => {
    const dateLessThan = new Date();
    dateLessThan.setHours(dateLessThan.getHours() + 1);
    const res = await request(app).get(`/storage/${binary.id}?Signature=xyz&Expires=${dateLessThan.getTime()}`);
    expect(res).toHaveStatus(401);
  });

  test('Success', async () => {
    const url = await generatePresignedUrl(binary);
    const res = await request(server).get(toPath(url));
    expect(res).toHaveStatus(200);
  });

  test('Binary not found', async () => {
    const url = await generatePresignedUrl({
      resourceType: 'Binary',
      id: randomUUID(),
      contentType: ContentType.TEXT,
    });
    const res = await request(server).get(toPath(url));
    expect(res).toHaveStatus(404);
  });

  test('File not found', async () => {
    // Create a Binary resource without writing a file to disk
    const resource = await withTestContext(async () => {
      const result = await systemRepo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: ContentType.TEXT,
      });
      return result;
    });

    const url = await generatePresignedUrl(resource);
    const res = await request(server).get(toPath(url));
    expect(res).toHaveStatus(404);
  });

  test('Write success', async () => {
    const url = await generatePresignedUrl(binary, { upload: true });
    const res = await request(server).put(toPath(url)).set('Content-Type', 'text/plain').send('foo bar baz quux');
    expect(res).toHaveStatus(200);
    // text/plain is also handled by a global body parser, which must not consume the upload
    expect(await streamToString(await getBinaryStorage().readBinary(binary))).toBe('foo bar baz quux');
  });

  test('Earlier version is readable but not writable', async () => {
    const v1 = await withTestContext(() =>
      systemRepo.createResource<Binary>({ resourceType: 'Binary', contentType: ContentType.TEXT })
    );
    await getBinaryStorage().writeBinary(v1, undefined, ContentType.TEXT, 'v1 content');
    const readUrl = await generatePresignedUrl(v1);
    const writeUrl = await generatePresignedUrl(v1, { upload: true });
    const v2 = await withTestContext(() => systemRepo.updateResource(v1, { forceNewVersion: true }));
    await getBinaryStorage().writeBinary(v2, undefined, ContentType.TEXT, 'v2 content');

    const writeRes = await request(server).put(toPath(writeUrl)).set('Content-Type', 'text/plain').send('stale');
    expect(writeRes).toHaveStatus(412);
    const readRes = await request(server).get(toPath(readUrl));
    expect(readRes).toHaveStatus(200);
    expect(readRes.text).toBe('v1 content');
    expect(await streamToString(await getBinaryStorage().readBinary(v1))).toBe('v1 content');
    expect(await streamToString(await getBinaryStorage().readBinary(v2))).toBe('v2 content');
  });

  test('Deleting the Binary revokes its URLs', async () => {
    const resource = await withTestContext(() =>
      systemRepo.createResource<Binary>({ resourceType: 'Binary', contentType: ContentType.TEXT })
    );
    await getBinaryStorage().writeBinary(resource, undefined, ContentType.TEXT, 'content');
    const readUrl = await generatePresignedUrl(resource);
    const writeUrl = await generatePresignedUrl(resource, { upload: true });
    await withTestContext(() => systemRepo.deleteResource('Binary', resource.id));

    expect(await request(server).get(toPath(readUrl))).toHaveStatus(410);
    const writeRes = await request(server).put(toPath(writeUrl)).set('Content-Type', 'text/plain').send('after');
    expect(writeRes).toHaveStatus(410);
    expect(await streamToString(await getBinaryStorage().readBinary(resource))).toBe('content');
  });

  test('Write mismatched content type', async () => {
    const url = await generatePresignedUrl(binary, { upload: true });
    const res = await request(server)
      .put(toPath(url))
      .set('Content-Type', 'text/plain')
      .set('content-type', 'application/json')
      .send('{}');
    expect(res).toHaveStatus(400);
  });

  test('Write missing signature', async () => {
    const res = await request(app).put(`/storage/${binary.id}?Expires=123`);
    expect(res).toHaveStatus(401);
  });

  test('Write missing expires', async () => {
    const res = await request(app).put(`/storage/${binary.id}?Signature=xyz`);
    expect(res).toHaveStatus(410);
  });

  test('Write invalid signature', async () => {
    const dateLessThan = new Date();
    dateLessThan.setHours(dateLessThan.getHours() + 1);
    const res = await request(app).put(`/storage/${binary.id}?Signature=xyz&Expires=${dateLessThan.getTime()}`);
    expect(res).toHaveStatus(401);
  });

  describe('Request path must match the signed URL', () => {
    let other: Binary;

    beforeAll(async () => {
      other = await withTestContext(() =>
        systemRepo.createResource<Binary>({ resourceType: 'Binary', contentType: ContentType.TEXT })
      );
      await getBinaryStorage().writeBinary(other, 'other.txt', ContentType.TEXT, Readable.from('other content'));
    });

    test.each([
      ['GET', (signed: string) => `/storage/${other.id}/..\\${signed}`],
      ['PUT', (signed: string) => `/storage/${other.id}/..\\${signed}`],
      ['GET', (signed: string) => `/storage/${other.id}/%2e%2e\\${signed}`],
      ['GET', (signed: string) => `/api/storage/${other.id}/..\\..\\..\\storage\\${signed}`],
    ])('%s %#', async (method, buildPath) => {
      const port = (server.address() as AddressInfo).port;
      const url = new URL(await generatePresignedUrl(binary, { upload: method === 'PUT' }));
      const path = buildPath(`${binary.id}\\${binary.meta?.versionId}`) + url.search;

      // Supertest would normalize the path before sending it
      const status = await new Promise((resolve, reject) => {
        httpRequest({ host: '127.0.0.1', port, method, path }, (res) => resolve(res.resume().statusCode))
          .on('error', reject)
          .end();
      });
      expect(status).toBe(401);
    });
  });

  describe('Project query param', () => {
    let projectId: string;
    let projectBinary: Binary;

    // Signs the URL as the server does, so a test can build URLs the server does not issue
    function signUrl(url: URL, prefix: string): string {
      url.searchParams.delete('Signature');
      const signature = createSign('sha256')
        .update(prefix + url.toString())
        .sign({ key: config.signingKey as string, passphrase: config.signingKeyPassphrase }, 'base64');
      url.searchParams.set('Signature', signature);
      return toPath(url.toString());
    }

    beforeAll(async () => {
      const { project, repo } = await createTestProject({ withRepo: true });
      projectId = project.id;
      projectBinary = await withTestContext(async () => {
        return repo.createResource<Binary>({
          resourceType: 'Binary',
          contentType: ContentType.TEXT,
          meta: { project: projectId },
        });
      });

      const req = new Readable();
      req.push('project hello');
      req.push(null);
      (req as any).headers = {};
      await getBinaryStorage().writeBinary(projectBinary, 'hello.txt', ContentType.TEXT, req);
    });

    test('Presigned URL includes Project before Signature', async () => {
      const url = await generatePresignedUrl(projectBinary);
      const parsed = new URL(url);
      expect(parsed.searchParams.get('Project')).toBe(projectId);
      const projectIdx = parsed.search.indexOf('Project=');
      const signatureIdx = parsed.search.indexOf('Signature=');
      expect(projectIdx).toBeGreaterThanOrEqual(0);
      expect(signatureIdx).toBeGreaterThanOrEqual(0);
      expect(projectIdx).toBeLessThan(signatureIdx);
    });

    test('Presigned URL has an empty Project when binary has no project', async () => {
      const url = await generatePresignedUrl(binary);
      const parsed = new URL(url);
      expect(parsed.searchParams.get('Project')).toBe('');
    });

    test('GET success for a binary without a project', async () => {
      expect(binary.meta?.project).toBeUndefined();
      const url = await generatePresignedUrl(binary);
      const res = await request(server).get(toPath(url));
      expect(res).toHaveStatus(200);
    });

    test('GET with empty Project fails for a binary with a project', async () => {
      const url = new URL(await generatePresignedUrl(projectBinary));
      url.searchParams.set('Project', '');
      const res = await request(server).get(signUrl(url, 'GET '));
      expect(res).toHaveStatus(401);
    });

    test('GET with a Project fails for a binary without a project', async () => {
      const url = await generatePresignedUrl({ ...binary, meta: { ...binary.meta, project: projectId } });
      const res = await request(server).get(toPath(url));
      expect(res).toHaveStatus(401);
    });

    test('GET signed URL without Project fails', async () => {
      const url = new URL(await generatePresignedUrl(projectBinary));
      url.searchParams.delete('Project');
      const res = await request(server).get(signUrl(url, 'GET '));
      expect(res).toHaveStatus(400);
      expect(res.text).toBe('Missing Project');
    });

    test('GET signature without HTTP method fails', async () => {
      const url = new URL(await generatePresignedUrl(projectBinary));
      const res = await request(server).get(signUrl(url, ''));
      expect(res).toHaveStatus(401);
      expect(res.text).toBe('Invalid signature');
    });

    test('GET success for a binary with a project', async () => {
      const url = await generatePresignedUrl(projectBinary);
      const res = await request(server).get(toPath(url));
      expect(res).toHaveStatus(200);
    });

    test('GET with Project of another project fails', async () => {
      const url = await generatePresignedUrl({
        ...projectBinary,
        meta: { ...projectBinary.meta, project: randomUUID() },
      });
      const res = await request(server).get(toPath(url));
      expect(res).toHaveStatus(401);
    });

    test('GET tampered Project fails signature', async () => {
      const url = await generatePresignedUrl(projectBinary);
      const res = await request(server).get(toPath(url.replace(`Project=${projectId}`, `Project=${randomUUID()}`)));
      expect(res).toHaveStatus(401);
    });

    test('PUT success with Project param', async () => {
      const url = await generatePresignedUrl(projectBinary, { upload: true });
      const res = await request(server)
        .put(toPath(url))
        .set('Content-Type', 'text/plain')
        .send('project upload content');
      expect(res).toHaveStatus(200);
    });

    test('PUT tampered Project fails signature', async () => {
      const url = await generatePresignedUrl(projectBinary, { upload: true });
      const res = await request(server)
        .put(toPath(url.replace(`Project=${projectId}`, `Project=${randomUUID()}`)))
        .set('Content-Type', 'text/plain')
        .send('tampered');
      expect(res).toHaveStatus(401);
    });
  });
});
