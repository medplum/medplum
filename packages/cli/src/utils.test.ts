// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ContentType } from '@medplum/core';
import { Option } from 'commander';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { create } from 'tar';
import { getCodeContentType, MedplumCommand, safeTarExtract } from './utils';

describe('CLI utils', () => {
  describe('safeTarExtract', () => {
    let srcDir: string;
    let destDir: string;

    beforeEach(() => {
      srcDir = mkdtempSync(join(tmpdir(), 'tar-src-'));
      destDir = mkdtempSync(join(tmpdir(), 'tar-dest-'));
    });

    afterEach(() => {
      rmSync(srcDir, { recursive: true, force: true });
      rmSync(destDir, { recursive: true, force: true });
    });

    function createArchive(files: Record<string, string | Uint8Array>): ReadableStream<Uint8Array> {
      for (const [name, content] of Object.entries(files)) {
        writeFileSync(join(srcDir, name), content);
      }
      return create({ cwd: srcDir, gzip: true }, Object.keys(files));
    }

    test('extracts a gzipped archive', async () => {
      await safeTarExtract(createArchive({ 'a.txt': 'a', 'b.txt': 'b' }), destDir);
      expect(readdirSync(destDir).sort()).toStrictEqual(['a.txt', 'b.txt']);
    });

    test('throws an error when fileCount > MAX_FILES', async () => {
      const files = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`file-${i}.txt`, 'x']));
      await expect(safeTarExtract(createArchive(files), destDir)).rejects.toThrow(
        'Tar extractor reached max number of files'
      );
    });

    test('throws an error when size > MAX_SIZE', async () => {
      const files = { 'big.bin': new Uint8Array(10 * 1024 * 1024 + 1) };
      await expect(safeTarExtract(createArchive(files), destDir)).rejects.toThrow('Tar extractor reached max size');
    });
  });

  test('getCodeContentType', () => {
    expect(getCodeContentType('foo.cjs')).toStrictEqual(ContentType.JAVASCRIPT);
    expect(getCodeContentType('foo.js')).toStrictEqual(ContentType.JAVASCRIPT);
    expect(getCodeContentType('foo.mjs')).toStrictEqual(ContentType.JAVASCRIPT);

    expect(getCodeContentType('foo.cts')).toStrictEqual(ContentType.TYPESCRIPT);
    expect(getCodeContentType('foo.mts')).toStrictEqual(ContentType.TYPESCRIPT);
    expect(getCodeContentType('foo.ts')).toStrictEqual(ContentType.TYPESCRIPT);

    expect(getCodeContentType('foo.txt')).toStrictEqual(ContentType.TEXT);
    expect(getCodeContentType('foo')).toStrictEqual(ContentType.TEXT);
  });

  describe('MedplumCommand', () => {
    const originalConsoleInfo = console.info;

    beforeAll(() => {
      console.info = vi.fn();
    });

    afterAll(() => {
      console.info = originalConsoleInfo;
    });

    test('Default options - reset on each call', async () => {
      // Swapping this `MedplumCommand` with `Command` from `commander.js` causes this test to fail
      // That's because by default each execution is expected to be done with a new command tree (all command objects must be rebuilt for each execution)
      // This is fine in the real world where each lifetime of the process only runs one command
      // But in tests it causes a lot of failures due to sticky options from previous commands overriding defaults for subsequent executions
      const command = new MedplumCommand('test')
        .addOption(
          new Option('--output <format>', 'An optional output format, defaults to table')
            .choices(['table', 'json'])
            .default('table')
        )
        .action(async (opts) => {
          console.info(opts);
        });

      await command.parseAsync(['test', '--output', 'json'], { from: 'user' });
      expect(console.info).toHaveBeenLastCalledWith({ output: 'json' });
      await command.parseAsync(['test'], { from: 'user' });
      expect(console.info).toHaveBeenLastCalledWith({ output: 'table' });

      // Test booleans separately (due to old code only checking `if (option.defaultValue)`)
      const boolDefaultCommand = new MedplumCommand('test')
        .addOption(new Option('--should-output', 'Whether the command should output, defaults to false').default(false))
        .action(async (opts) => {
          console.info(opts);
        });

      await boolDefaultCommand.parseAsync(['test', '--should-output'], { from: 'user' });
      expect(console.info).toHaveBeenLastCalledWith({ shouldOutput: true });
      await boolDefaultCommand.parseAsync(['test'], { from: 'user' });
      expect(console.info).toHaveBeenLastCalledWith({ shouldOutput: false });
    });
  });
});
