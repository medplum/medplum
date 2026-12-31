// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { sleep } from '@medplum/core';
import type { Pool, PoolClient } from 'pg';
import { loadTestConfig } from './config/loader';
import {
  acquireAdvisoryLock,
  closeDatabase,
  DatabaseMode,
  getDatabasePool,
  initDatabase,
  prepareDatabasePoolsForShutdown,
  releaseAdvisoryLock,
} from './database';
import { GLOBAL_SHARD_ID, PLACEHOLDER_SHARD_ID, TODO_SHARD_ID } from './fhir/sharding';
import { globalLogger } from './logger';
import { getConnectionShardId } from './sharding/connection-shard-id';

describe('Advisory locks', () => {
  let clientA: PoolClient;
  let clientB: PoolClient;

  beforeEach(async () => {
    const config = await loadTestConfig();
    await initDatabase(config);
    const pool = getDatabasePool(DatabaseMode.READER, GLOBAL_SHARD_ID);
    clientA = await pool.connect();
    clientB = await pool.connect();
    await clientA.query(`SET statement_timeout TO 100`);
    await clientB.query(`SET statement_timeout TO 100`);
  });

  afterEach(async () => {
    clientA.release();
    clientB.release();
    await closeDatabase();
  });

  test('Acquire', async () => {
    const aLock = await acquireAdvisoryLock(clientA, 123, { maxAttempts: 1, retryDelayMs: 10 });
    const bLock = await acquireAdvisoryLock(clientB, 123, { maxAttempts: 1, retryDelayMs: 10 });

    expect(aLock).toBe(true);
    expect(bLock).toBe(false);
  });

  test('Acquire and release', async () => {
    const aLock = await acquireAdvisoryLock(clientA, 123, { maxAttempts: 1, retryDelayMs: 10 });
    expect(aLock).toBe(true);

    let bLock: boolean = false;
    const aPromise = async (): Promise<void> => {
      await sleep(10);
      return releaseAdvisoryLock(clientA, 123);
    };
    const bPromise = async (): Promise<void> => {
      bLock = await acquireAdvisoryLock(clientB, 123, { maxAttempts: 2, retryDelayMs: 20 });
    };

    await Promise.all([aPromise(), bPromise()]);

    expect(bLock).toBe(true);
  });
});

describe('getDatabasePool', () => {
  beforeAll(async () => {
    const config = await loadTestConfig();
    await initDatabase(config);
  });

  afterAll(async () => {
    await closeDatabase();
  });

  // getDatabasePool takes normalized shard IDs, so the placeholder and TODO IDs are not aliases for the global shard
  test.each(['unknown-shard', '', PLACEHOLDER_SHARD_ID, TODO_SHARD_ID, 'toString'])(
    'Throws for a shard with no database: "%s"',
    (shardId) => {
      expect(() => getDatabasePool(DatabaseMode.WRITER, shardId)).toThrow(`Database not set up for shard ${shardId}`);
    }
  );
});

describe('prepareDatabasePoolsForShutdown', () => {
  beforeEach(async () => {
    const config = await loadTestConfig();
    config.database.minConnections = 2;
    await initDatabase(config);
  });

  afterEach(async () => {
    await closeDatabase();
  });

  test('Closes all idle connections regardless of the configured minimum', async () => {
    const pool = getDatabasePool(DatabaseMode.WRITER, GLOBAL_SHARD_ID);
    const clients = await Promise.all([pool.connect(), pool.connect()]);
    expect(getConnectionShardId(pool)).toStrictEqual(GLOBAL_SHARD_ID);
    expect(clients.map(getConnectionShardId)).toStrictEqual([GLOBAL_SHARD_ID, GLOBAL_SHARD_ID]);
    clients.forEach((client) => client.release());
    expect(pool.options.min).toBe(2);
    expect(pool.idleCount).toBe(2);

    prepareDatabasePoolsForShutdown();

    expect(pool.options.min).toBe(0);
    expect(pool.idleCount).toBe(0);
    expect(pool.totalCount).toBe(0);

    await closeDatabase();

    // idempotent
    prepareDatabasePoolsForShutdown();
  });

  test('Handles errors thrown while preparing pools', async () => {
    type PoolWithRemove = Pool & { _remove: (client: PoolClient) => void };

    const writerPool = getDatabasePool(DatabaseMode.WRITER, GLOBAL_SHARD_ID);
    const readerPool = getDatabasePool(DatabaseMode.READER, GLOBAL_SHARD_ID);
    const clients = await Promise.all([writerPool.connect(), readerPool.connect()]);
    clients.forEach((client) => client.release());

    const writerError = new Error('Writer test error');
    const readerError = new Error('Reader test error');
    const writerRemoveSpy = vi.spyOn(writerPool as PoolWithRemove, '_remove').mockImplementation(() => {
      throw writerError;
    });
    const readerRemoveSpy = vi.spyOn(readerPool as PoolWithRemove, '_remove').mockImplementation(() => {
      throw readerError;
    });
    const errorSpy = vi.spyOn(globalLogger, 'error').mockImplementation(() => undefined);

    try {
      prepareDatabasePoolsForShutdown();

      expect(writerRemoveSpy).toHaveBeenCalledTimes(1);
      expect(readerRemoveSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(2);
      expect(errorSpy).toHaveBeenCalledWith('Error purging idle pool connections', {
        err: writerError,
        shardId: GLOBAL_SHARD_ID,
      });
      expect(errorSpy).toHaveBeenCalledWith('Error purging idle pool connections', {
        err: readerError,
        shardId: GLOBAL_SHARD_ID,
      });
    } finally {
      writerRemoveSpy.mockRestore();
      readerRemoveSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  test('Closes connections released during graceful shutdown', async () => {
    const pool = getDatabasePool(DatabaseMode.WRITER, GLOBAL_SHARD_ID);
    const idleClient = await pool.connect();
    const activeClient = await pool.connect();
    idleClient.release();
    expect(pool.idleCount).toBe(1);
    expect(pool.totalCount).toBe(2);

    prepareDatabasePoolsForShutdown();

    expect(pool.idleCount).toBe(0);
    expect(pool.totalCount).toBe(1);

    await pool.query('SELECT 1');
    expect(pool.idleCount).toBe(0);
    expect(pool.totalCount).toBe(1);

    expect(() => activeClient.release()).not.toThrow();
    expect(pool.idleCount).toBe(0);
    expect(pool.totalCount).toBe(0);
  });
});

describe('Database client error handling', () => {
  beforeEach(async () => {
    const config = await loadTestConfig();
    await initDatabase(config);
  });

  afterEach(async () => {
    await closeDatabase();
  });

  test('Handles error event on a checked-out client without throwing', async () => {
    const pool = getDatabasePool(DatabaseMode.WRITER, GLOBAL_SHARD_ID);
    const errorSpy = vi.spyOn(globalLogger, 'error').mockImplementation(() => undefined);
    const client = await pool.connect();
    const err = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });

    try {
      expect(() => client.emit('error', err)).not.toThrow();
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith('Database connection error', err);
    } finally {
      client.release(err);
      errorSpy.mockRestore();
    }
  });

  test('Survives server-side termination of a checked-out client', async () => {
    const pool = getDatabasePool(DatabaseMode.WRITER, GLOBAL_SHARD_ID);
    const errorSpy = vi.spyOn(globalLogger, 'error').mockImplementation(() => undefined);
    const client = await pool.connect();

    try {
      const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const ended = new Promise<void>((resolve) => {
        client.once('end', () => resolve());
      });

      await pool.query('SELECT pg_terminate_backend($1)', [pid]);
      await ended;

      expect(errorSpy).toHaveBeenCalledWith('Database connection error', expect.objectContaining({ code: '57P01' }));
    } finally {
      client.release(true);
      errorSpy.mockRestore();
    }

    const res = await pool.query<{ ok: number }>('SELECT 1 AS ok');
    expect(res.rows[0].ok).toBe(1);
  });

  test('Detaches client error listener on release and logs idle errors once', async () => {
    const pool = getDatabasePool(DatabaseMode.WRITER, GLOBAL_SHARD_ID);
    const errorSpy = vi.spyOn(globalLogger, 'error').mockImplementation(() => undefined);

    try {
      const client = await pool.connect();
      const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      expect(client.listenerCount('error')).toBe(1);
      client.release();

      // Re-acquiring and releasing the same client should not accumulate listeners
      const reused = await pool.connect();
      expect(reused).toBe(client);
      expect(reused.listenerCount('error')).toBe(1);

      // Acquire a separate connection before releasing `reused` so terminating `pid` hits the idle client
      const killer = await pool.connect();
      reused.release();

      // Only pg-pool's idle error listener remains while idle
      expect(client.listenerCount('error')).toBe(1);

      const removed = new Promise<void>((resolve) => {
        pool.once('remove', () => resolve());
      });
      try {
        await killer.query('SELECT pg_terminate_backend($1)', [pid]);
        await removed;
      } finally {
        killer.release();
      }

      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith('Database connection error', expect.objectContaining({ code: '57P01' }));
    } finally {
      errorSpy.mockRestore();
    }
  });
});
