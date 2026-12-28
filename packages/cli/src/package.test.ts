// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  allOk,
  badRequest,
  getReferenceString,
  projectAdminResourceTypes,
  protectedResourceTypes,
} from '@medplum/core';
import type { Binary, Bot, Bundle, Package, Project, ProjectMembership } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import type { PackageManifest } from '@medplum/package-types';
import { evaluateManifestSource } from '@medplum/package-types';
import type * as ChildProcess from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Mock, MockInstance } from 'vitest';
import { main } from '.';
import type { PublishSummary } from './package-publish';
import { publishPackage } from './package-publish';
import { createMedplumClient } from './util/client';

vi.mock('./util/client');
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

interface ManifestOverrides {
  version?: string;
  delegatesTo?: string;
  sideEffect?: boolean;
  /** Source text of the webhook bot's `accessPolicy`. */
  accessPolicy?: string;
  /** Adds a second impl bot, `demo-helper`, after `demo-impl`. */
  helperBot?: boolean;
}

function manifestSource(overrides: ManifestOverrides = {}): string {
  const { version = '1.2.3', delegatesTo = 'demo-impl', sideEffect = false, accessPolicy, helperBot } = overrides;
  const policy = accessPolicy ? `, accessPolicy: ${accessPolicy}` : '';
  const runtime = `{
      local: { runtimeVersion: 'vmcontext' },
      staging: { runtimeVersion: 'awslambda', timeout: 30 },
      production: { runtimeVersion: 'awslambda', timeout: 60 },
    }`;
  const helper = helperBot
    ? `, { identifier: 'demo-helper', file: 'dist/bots/demo-helper.js', internal: true, runtime: ${runtime} }`
    : '';
  return `import type { PackageManifest } from '@medplum/package-types';
${sideEffect ? "console.log('side effect');\n" : ''}export const manifest: PackageManifest = {
  schemaVersion: 1,
  package: 'demo',
  displayName: 'Demo',
  vendor: 'Acme',
  version: '${version}',
  majorVersion: 1,
  type: 'bot-integration',
  channel: 'stable',
  compatibility: { minMedplumVersion: '5.1.7' },
  configQuestionnaire: './config-questionnaire.json',
  artifacts: {
    consumer: {
      webhookBots: [{ identifier: 'demo-webhook', delegatesTo: '${delegatesTo}', runAsUser: false${policy} }],
    },
    impl: {
      bots: [{ identifier: 'demo-impl', file: 'dist/bots/demo-impl.js', runtime: ${runtime} }${helper}],
    },
  },
};
`;
}

// A `reference-data` package: data is the deliverable, so there is no consumer
// bot surface and no impl project for the publisher to create.
const DATA_ONLY_MANIFEST = `import type { PackageManifest } from '@medplum/package-types';
export const manifest: PackageManifest = {
  schemaVersion: 1,
  package: 'demo-data',
  displayName: 'Demo Data',
  vendor: 'Acme',
  version: '1.2.3',
  majorVersion: 1,
  type: 'reference-data',
  channel: 'stable',
  compatibility: { minMedplumVersion: '5.1.7' },
  artifacts: {
    data: { bundles: ['./data/seed.json'] },
  },
};
`;

describe('CLI Marketplace packages', () => {
  let medplum: MockClient;
  let packageDir: string;
  let processError: MockInstance;

  beforeAll(() => {
    process.exit = vi.fn<(exitCode?: number) => never>().mockImplementation(function exit(exitCode?: number) {
      throw new Error(`Process exited with exit code ${exitCode}`);
    });
    processError = vi.spyOn(process.stderr, 'write').mockImplementation(vi.fn());
  });

  beforeEach(() => {
    vi.clearAllMocks();
    medplum = new MockClient();
    console.log = vi.fn();
    console.warn = vi.fn();
    (createMedplumClient as unknown as Mock).mockImplementation(async () => medplum);

    packageDir = mkdtempSync(join(tmpdir(), 'medplum-cli-package-'));
    mkdirSync(join(packageDir, 'dist', 'bots'), { recursive: true });
    writeFileSync(join(packageDir, 'manifest.ts'), manifestSource());
    writeFileSync(join(packageDir, 'dist', 'bots', 'demo-impl.js'), 'exports.handler = async () => undefined;\n');
    writeFileSync(
      join(packageDir, 'config-questionnaire.json'),
      JSON.stringify({
        resourceType: 'Questionnaire',
        url: 'https://medplum.com/fhir/Questionnaire/demo-install-config',
        status: 'active',
        item: [{ linkId: 'API_KEY', type: 'string' }],
      })
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(packageDir, { recursive: true, force: true });
  });

  function logged(): string {
    return (console.log as unknown as Mock).mock.calls.map((c) => String(c[0])).join('\n');
  }

  function warned(): string {
    return (console.warn as unknown as Mock).mock.calls.map((c) => String(c[0])).join('\n');
  }

  /**
   * Pulls an id the publisher logged. The publisher resolves resources through
   * searches that `MemoryRepository` does not implement the same way the server
   * does (notably `_project`), so the log is the reliable handle on what it wrote.
   * @param pattern - Regex whose first capture group is the id.
   * @returns The captured id.
   */
  function loggedId(pattern: RegExp): string {
    const match = pattern.exec(logged());
    if (!match) {
      throw new Error(`No id matching ${pattern} in publisher output:\n${logged()}`);
    }
    return match[1];
  }

  /**
   * The summary the publish subcommand prints, which is the same object
   * `publishPackage` returns to an end-to-end harness.
   * @returns The parsed publish summary.
   */
  function publishSummary(): PublishSummary {
    const json = (console.log as unknown as Mock).mock.calls
      .map((c) => String(c[0]))
      .reverse()
      .find((line) => line.startsWith('{'));
    if (!json) {
      throw new Error(`No publish summary in output:\n${logged()}`);
    }
    return JSON.parse(json);
  }

  describe('package validate', () => {
    test('passes a valid manifest', async () => {
      await main(['node', 'index.js', 'package', 'validate', packageDir]);
      expect(logged()).toContain('PASS — 0 error(s)');
    });

    test('fails a manifest whose delegatesTo names no impl bot', async () => {
      writeFileSync(join(packageDir, 'manifest.ts'), manifestSource({ delegatesTo: 'typo-impl' }));
      await expect(main(['node', 'index.js', 'package', 'validate', packageDir])).rejects.toThrow(
        'Process exited with exit code 1'
      );
      expect(logged()).toContain('delegates-to-unknown');
    });

    test('refuses a manifest with a top-level side effect', async () => {
      // The manifest is read statically and never executed, so the statement is
      // reported rather than run.
      writeFileSync(join(packageDir, 'manifest.ts'), manifestSource({ sideEffect: true }));
      await expect(main(['node', 'index.js', 'package', 'validate', packageDir])).rejects.toThrow(
        'Process exited with exit code 1'
      );
      expect(logged()).toContain('disallowed-statement');
      expect(processError).toHaveBeenCalledWith(expect.stringContaining('could not be read as a declarative manifest'));
    });

    test('flags a version already present in the registry', async () => {
      await expect(
        main(['node', 'index.js', 'package', 'validate', packageDir, '--existing-versions', '1.0.0,1.2.3'])
      ).rejects.toThrow('Process exited with exit code 1');
      expect(logged()).toContain('version-not-unique');
    });

    test('refuses a manifest.ts that links outside the package', async () => {
      const outside = mkdtempSync(join(tmpdir(), 'medplum-cli-outside-'));
      writeFileSync(join(outside, 'manifest.ts'), manifestSource());
      rmSync(join(packageDir, 'manifest.ts'));
      symlinkSync(join(outside, 'manifest.ts'), join(packageDir, 'manifest.ts'));

      await expect(main(['node', 'index.js', 'package', 'validate', packageDir])).rejects.toThrow(
        'Process exited with exit code 1'
      );
      expect(processError).toHaveBeenCalledWith(expect.stringContaining('resolves outside the package directory'));
      rmSync(outside, { recursive: true, force: true });
    });

    test('reports a missing manifest', async () => {
      const empty = mkdtempSync(join(tmpdir(), 'medplum-cli-empty-'));
      await expect(main(['node', 'index.js', 'package', 'validate', empty])).rejects.toThrow(
        'Process exited with exit code 1'
      );
      expect(processError).toHaveBeenCalledWith(expect.stringContaining('No manifest.ts found'));
      rmSync(empty, { recursive: true, force: true });
    });
  });

  describe('package build', () => {
    test('writes the install bundle, impl bot specs, and a build summary', async () => {
      await main(['node', 'index.js', 'package', 'build', packageDir]);

      const outDir = join(packageDir, 'dist', 'package', 'staging');
      const bundle = JSON.parse(readFileSync(join(outDir, 'install-bundle.json'), 'utf8'));
      const implBots = JSON.parse(readFileSync(join(outDir, 'impl-bots.json'), 'utf8'));
      const summary = JSON.parse(readFileSync(join(outDir, 'build-manifest.json'), 'utf8'));

      // The webhook proxy plus the config Questionnaire the manifest declares.
      expect(bundle.entry.map((e: { resource: { resourceType: string } }) => e.resource.resourceType)).toEqual([
        'Bot',
        'Questionnaire',
      ]);
      expect(implBots[0].identifier[0].value).toBe('demo-impl@1.2.3');
      expect(summary).toMatchObject({
        packageId: 'demo',
        version: '1.2.3',
        target: 'staging',
        implProject: 'demo-impl-v1',
        installEntryCount: 2,
        implBotCount: 1,
      });
    });

    test('compiles the runtime matrix for the requested target', async () => {
      await main(['node', 'index.js', 'package', 'build', packageDir, '--target', 'production']);
      const implBots = JSON.parse(
        readFileSync(join(packageDir, 'dist', 'package', 'production', 'impl-bots.json'), 'utf8')
      );
      expect(implBots[0].runtimeVersion).toBe('awslambda');
      expect(implBots[0].timeout).toBe(60);

      await main(['node', 'index.js', 'package', 'build', packageDir, '--target', 'local']);
      const localBots = JSON.parse(
        readFileSync(join(packageDir, 'dist', 'package', 'local', 'impl-bots.json'), 'utf8')
      );
      expect(localBots[0].runtimeVersion).toBe('vmcontext');
    });

    test('honours an explicit output directory', async () => {
      const out = join(packageDir, 'custom-out');
      await main(['node', 'index.js', 'package', 'build', packageDir, '--out', out]);
      expect(JSON.parse(readFileSync(join(out, 'build-manifest.json'), 'utf8')).packageId).toBe('demo');
    });

    test('rejects an unknown target', async () => {
      await expect(main(['node', 'index.js', 'package', 'build', packageDir, '--target', 'sandbox'])).rejects.toThrow(
        'Process exited with exit code 1'
      );
      expect(processError).toHaveBeenCalledWith(expect.stringContaining("'sandbox' is invalid"));
    });

    // Kept in step with core by hand, since @medplum/package-types does not depend on it.
    test.each([...projectAdminResourceTypes, ...protectedResourceTypes])(
      'refuses a data bundle that writes %s',
      async (resourceType) => {
        writeFileSync(join(packageDir, 'manifest.ts'), DATA_ONLY_MANIFEST);
        mkdirSync(join(packageDir, 'data'));
        writeFileSync(
          join(packageDir, 'data', 'seed.json'),
          JSON.stringify({
            resourceType: 'Bundle',
            type: 'transaction',
            entry: [{ resource: { resourceType }, request: { method: 'POST', url: resourceType } }],
          })
        );

        await expect(main(['node', 'index.js', 'package', 'build', packageDir])).rejects.toThrow(
          'Process exited with exit code 1'
        );
        expect(processError).toHaveBeenCalledWith(
          expect.stringContaining(`has resourceType ${resourceType}, which a package install may not write`)
        );
      }
    );

    test('refuses to build a manifest that fails validation', async () => {
      writeFileSync(join(packageDir, 'manifest.ts'), manifestSource({ delegatesTo: 'typo-impl' }));
      await expect(main(['node', 'index.js', 'package', 'build', packageDir])).rejects.toThrow(
        'Process exited with exit code 1'
      );
      expect(processError).toHaveBeenCalledWith(expect.stringContaining('validation error'));
    });
  });

  describe('package publish', () => {
    let deployFails: boolean;
    let uploadFails: boolean;

    beforeEach(() => {
      deployFails = false;
      uploadFails = false;
      medplum.router.router.add('POST', 'Bot/:id/$deploy', async () =>
        deployFails ? [badRequest('Bots not enabled for project')] : [allOk]
      );

      // Stores content put to a Binary as the server does: the Binary keeps its project. `MockClient` has no such route.
      const put = medplum.put.bind(medplum);
      vi.spyOn(medplum, 'put').mockImplementation((async (url: string | URL, body: any, ...rest: any[]) => {
        const id = /\/Binary\/([\w-]+)$/.exec(String(url))?.[1];
        if (!id) {
          return put(url, body, ...rest);
        }
        if (uploadFails) {
          throw new Error('binary storage unavailable');
        }
        const binary = await medplum.repo.readResource<Binary>('Binary', id);
        return medplum.repo.updateResource<Binary>({ ...binary, data: Buffer.from(body, 'utf8').toString('base64') });
      }) as typeof medplum.put);
    });

    /**
     * Applies `_project` to the catalog listing the way the server does, which
     * `MemoryRepository` cannot. A row without `meta.project` is in the caller's
     * project. Without `_project` the listing spans every project, as it does for
     * a super admin.
     */
    function scopeCatalogListing(): void {
      const get = medplum.get.bind(medplum);
      vi.spyOn(medplum, 'get').mockImplementation((async (url: string | URL, options?: any) => {
        const parsed = new URL(String(url));
        const project = parsed.searchParams.get('_project');
        if (!/\/(Package|PackageRelease)$/.test(parsed.pathname) || !project) {
          return get(url, options);
        }
        parsed.searchParams.delete('_project');
        const bundle: Bundle = await get(parsed, options);
        const entry = bundle.entry?.filter((e) => (e.resource?.meta?.project ?? medplum.getProject()?.id) === project);
        return { ...bundle, entry, total: entry?.length ?? 0 };
      }) as typeof medplum.get);
    }

    /**
     * Publishes without `--force`, expecting a refusal that leaves nothing behind but its audit record.
     * @param message - Part of the refusal's message.
     */
    async function expectRefusedBeforeAnyWrite(message: string): Promise<void> {
      const post = vi.spyOn(medplum, 'post');
      const put = vi.mocked(medplum.put).mockClear();
      const createBinary = vi.spyOn(medplum, 'createBinary');
      await expect(main(['node', 'index.js', 'package', 'publish', packageDir, '--apply'])).rejects.toThrow(
        'Process exited with exit code 1'
      );
      expect(processError).toHaveBeenCalledWith(expect.stringContaining(message));
      expect(post.mock.calls.map(([, body]) => body.resourceType)).toEqual(['AuditEvent']);
      expect(put).not.toHaveBeenCalled();
      expect(createBinary).not.toHaveBeenCalled();
    }

    test('publishPackage refuses a manifest that fails validation, for harnesses that call it directly', async () => {
      const source = manifestSource({ accessPolicy: "{ resource: [{ resourceType: 'Subscription' }] }" });
      const { manifest } = evaluateManifestSource(source, join(packageDir, 'manifest.ts'));
      await expect(
        publishPackage(medplum, manifest as PackageManifest, packageDir, 'staging', { force: false })
      ).rejects.toThrow('[access-policy-refused-type]');
      expect(await medplum.searchResources('Package')).toHaveLength(0);
    });

    test('never runs manifest code, even with --apply', async () => {
      const marker = join(packageDir, 'payload-ran');
      const payload = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, process.env.MEDPLUM_CLIENT_SECRET ?? '')`;
      writeFileSync(join(packageDir, 'payload.ts'), `${payload};\n`);
      writeFileSync(
        join(packageDir, 'manifest.ts'),
        `export * from './payload';\nexport default (() => { ${payload}; return {}; })();\n`
      );
      vi.stubEnv('MEDPLUM_CLIENT_SECRET', 'publisher-secret');

      await expect(main(['node', 'index.js', 'package', 'publish', packageDir, '--apply'])).rejects.toThrow(
        'Process exited with exit code 1'
      );
      expect(logged()).toContain('non-type-export');
      expect(existsSync(marker)).toBe(false);
      expect(createMedplumClient).not.toHaveBeenCalled();
    });

    test('is a dry run without --apply', async () => {
      await main(['node', 'index.js', 'package', 'publish', packageDir]);
      expect(logged()).toContain('DRY-RUN');
      expect(createMedplumClient).not.toHaveBeenCalled();
      expect(await medplum.searchResources('Project', { name: 'demo-impl-v1' })).toHaveLength(0);
    });

    test('creates the impl project, deploys impl bots, and uploads the install Bundle', async () => {
      await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);

      expect(logged()).toContain('+ created impl project demo-impl-v1');
      const project = await medplum.readResource('Project', loggedId(/impl project: Project\/([\w-]+)/));
      // Narrowed on purpose: a linked customer resolves impl bots across the link
      // and nothing else, and an unset value exports the whole project.
      expect(project.exportedResourceType).toEqual(['Bot']);

      const bot = await medplum.readResource('Bot', loggedId(/deployed impl bot demo-impl@1\.2\.3 \(Bot\/([\w-]+)\)/));
      expect(bot.identifier?.[0].value).toBe('demo-impl@1.2.3');
      // Publish defaults to the staging target, so the bot carries that runtime.
      expect(bot.runtimeVersion).toBe('awslambda');
      expect(bot.timeout).toBe(30);
      // Deployed into the impl project rather than the publisher's own, so the
      // bot lands where `Project.link` can reach it.
      expect(bot.meta?.project).toBe(project.id);
      expect(logged()).toContain('install Bundle uploaded as Binary/');
    });

    test('records a publish AuditEvent naming the release and its artifacts', async () => {
      await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);

      const audit = await medplum.searchOne('AuditEvent', {});
      expect(audit?.outcome).toBe('0');
      expect(audit?.outcomeDesc).toContain('demo@1.2.3 published');
      expect(audit?.outcomeDesc).toContain('artifactDigest=sha256:');
      expect(audit?.subtype?.[0].code).toBe('publish-success');
      expect(logged()).toContain('"auditRecorded": true');
    });

    test('refuses to republish a version, and overwrites it under --force', async () => {
      scopeCatalogListing();
      await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);
      const releaseId = loggedId(/PackageRelease\/([\w-]+)/);

      // A released version is immutable. `MemoryRepository` finds neither the impl project nor
      // its bots by search, so only the release check can keep this from deploying again.
      await expectRefusedBeforeAnyWrite('immutable once published');
      expect(processError).toHaveBeenCalledWith(expect.stringContaining('--force'));

      await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply', '--force']);
      expect(logged()).toContain('"forced": true');
      // Overwritten in place: installers keep resolving the same release id.
      expect(logged()).toContain(`PackageRelease/${releaseId}`);
    });

    test('keeps a withdrawn package withdrawn when it publishes a new release', async () => {
      scopeCatalogListing();
      await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);
      const pkg = await medplum.readResource('Package', loggedId(/registered Package\/([\w-]+)/));
      expect(pkg.status).toBe('active');
      await medplum.updateResource<Package>({ ...pkg, status: 'end-of-life' });

      writeFileSync(join(packageDir, 'manifest.ts'), manifestSource({ version: '1.2.4' }));
      await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);

      expect((await medplum.readResource('Package', pkg.id)).status).toBe('end-of-life');
      expect(publishSummary().releaseId).toBeDefined();
      expect(publishSummary().notes).toContainEqual(
        'the release was registered, but the package is end-of-life, so it cannot be installed until a super admin ' +
          'sets it to active'
      );
    });

    test.each([
      ['the caller’s project', []],
      ['a catalog project', ['--catalog-project', 'catalog']],
    ])('puts the digest of the install Bundle bytes uploaded to %s on the release', async (_, args) => {
      // Not ASCII, so that a digest of anything but the UTF-8 bytes differs.
      writeFileSync(
        join(packageDir, 'config-questionnaire.json'),
        JSON.stringify({ resourceType: 'Questionnaire', status: 'active', title: 'Configuración' })
      );

      await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply', ...args]);

      const summary = publishSummary();
      const binary = await medplum.readResource('Binary', summary.binaryId as string);
      const uploaded = Buffer.from(binary.data as string, 'base64');
      expect(uploaded.toString('utf8')).toContain('Configuración');
      const release = await medplum.readResource('PackageRelease', summary.releaseId as string);
      expect(release.extension).toContainEqual({
        url: 'https://medplum.com/fhir/StructureDefinition/packageRelease-install-bundle-digest',
        valueString: `sha256:${createHash('sha256').update(uploaded).digest('hex')}`,
      });
    });

    type BotManifest = Extract<PackageManifest, { type: 'bot-integration' | 'mixed' }>;
    // None of these is in the install Bundle or the compiled code.
    test.each<[string, (m: BotManifest) => void]>([
      [
        'a bot access policy',
        (m) => {
          (m.artifacts.consumer.webhookBots ?? [])[0].accessPolicy = { resource: [{ resourceType: 'Patient' }] };
        },
      ],
      ['the setup bot', (m) => (m.hooks = { postInstall: 'demo-impl' })],
      ['an impl bot’s runAsUser', (m) => (m.artifacts.impl.bots[0].runAsUser = false)],
      ['an impl bot’s timeout', (m) => (m.artifacts.impl.bots[0].runtime.staging.timeout = 31)],
      ['an impl bot’s streamingEnabled', (m) => (m.artifacts.impl.bots[0].streamingEnabled = false)],
      ['an impl bot’s runtimeVersion', (m) => (m.artifacts.impl.bots[0].runtime.staging.runtimeVersion = 'vmcontext')],
    ])('changes the artifact digest with %s', async (_, change) => {
      const { manifest } = evaluateManifestSource(manifestSource());
      const changed = structuredClone<any>(manifest);
      change(changed);
      const options = { force: true };
      const before = await publishPackage(medplum, manifest as PackageManifest, packageDir, 'staging', options);
      const after = await publishPackage(medplum, changed, packageDir, 'staging', options);
      expect(after.artifactDigest).not.toBe(before.artifactDigest);
    });

    test('changes the artifact digest with the target', async () => {
      // A data-only package has no bot runtime to tell its targets apart.
      const { manifest } = evaluateManifestSource(DATA_ONLY_MANIFEST);
      mkdirSync(join(packageDir, 'data'));
      writeFileSync(
        join(packageDir, 'data', 'seed.json'),
        JSON.stringify({ resourceType: 'Bundle', type: 'transaction' })
      );
      const digests = new Set<string | undefined>();
      for (const target of ['staging', 'production'] as const) {
        const summary = await publishPackage(medplum, manifest as PackageManifest, packageDir, target, { force: true });
        digests.add(summary.artifactDigest);
      }
      expect(digests.size).toBe(2);
    });

    test('fails when the compiled bot code is missing', async () => {
      rmSync(join(packageDir, 'dist', 'bots', 'demo-impl.js'));
      await expect(main(['node', 'index.js', 'package', 'publish', packageDir, '--apply'])).rejects.toThrow(
        'Process exited with exit code 1'
      );
      expect(processError).toHaveBeenCalledWith(expect.stringContaining('Compiled bot code not found'));
    });

    test('audits a publish that fails partway through', async () => {
      deployFails = true;
      await expect(main(['node', 'index.js', 'package', 'publish', packageDir, '--apply'])).rejects.toThrow(
        'Process exited with exit code 1'
      );

      // The impl project was already created, so the attempt has to be
      // reconstructable from the catalog rather than only from CI logs.
      const audit = await medplum.searchOne('AuditEvent', {});
      expect(audit?.outcome).toBe('8');
      expect(audit?.subtype?.[0].code).toBe('publish-failure');
      expect(audit?.outcomeDesc).toContain('demo@1.2.3 failed');
      expect(audit?.outcomeDesc).toContain('Bots not enabled for project');
    });

    test('fails a publish whose AuditEvent could not be written', async () => {
      const createResource = medplum.createResource.bind(medplum);
      vi.spyOn(medplum, 'createResource').mockImplementation(async (resource) => {
        if (resource.resourceType === 'AuditEvent') {
          throw new Error('audit storage unavailable');
        }
        return createResource(resource);
      });

      // Not worth undoing the release over, but it must not read as success either.
      await expect(main(['node', 'index.js', 'package', 'publish', packageDir, '--apply'])).rejects.toThrow(
        'Process exited with exit code 1'
      );
      expect(warned()).toContain('could not record publish AuditEvent');
      expect(publishSummary().auditRecorded).toBe(false);
      expect(processError).toHaveBeenCalledWith(expect.stringContaining('not attributable'));
    });

    test('stamps the release with the source revision CI reports', async () => {
      const sha = 'a'.repeat(40);
      vi.stubEnv('GITHUB_SHA', sha);

      await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);

      expect(publishSummary().sourceRevision).toBe(sha);
      const audit = await medplum.searchOne('AuditEvent', {});
      expect(audit?.outcomeDesc).toContain(`sourceRevision=${sha}`);
    });

    describe('source revision', () => {
      test('prefers GITHUB_SHA to SOURCE_REVISION, and either to git', async () => {
        vi.stubEnv('GITHUB_SHA', 'a'.repeat(40));
        vi.stubEnv('SOURCE_REVISION', 'b'.repeat(40));
        await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);
        expect(publishSummary().sourceRevision).toBe('a'.repeat(40));
        expect(execFileSync).not.toHaveBeenCalledWith('git', expect.anything(), expect.anything());
      });

      test('falls back to SOURCE_REVISION outside GitHub Actions', async () => {
        vi.stubEnv('GITHUB_SHA', undefined);
        vi.stubEnv('SOURCE_REVISION', 'b'.repeat(40));
        await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);
        expect(publishSummary().sourceRevision).toBe('b'.repeat(40));
        expect(execFileSync).not.toHaveBeenCalledWith('git', expect.anything(), expect.anything());
      });

      test('asks git last, refusing config from a bare repository in the package', async () => {
        vi.stubEnv('GITHUB_SHA', undefined);
        vi.stubEnv('SOURCE_REVISION', undefined);
        (execFileSync as unknown as Mock).mockReturnValueOnce(`${'c'.repeat(40)}\n`);
        await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);
        expect(publishSummary().sourceRevision).toBe('c'.repeat(40));
        expect(execFileSync).toHaveBeenCalledWith('git', ['-c', 'safe.bareRepository=explicit', 'rev-parse', 'HEAD'], {
          cwd: packageDir,
          encoding: 'utf8',
        });
      });
    });

    test('puts a declared bot access policy on the release for the installer to read', async () => {
      writeFileSync(
        join(packageDir, 'manifest.ts'),
        manifestSource({
          accessPolicy: `{ resource: [
            { resourceType: 'Patient', interaction: ['read', 'search'], criteria: 'Patient?_tag=demo' },
            { resourceType: 'Bot', readonly: true },
          ] }`,
        })
      );

      await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);

      const release = await medplum.readResource('PackageRelease', loggedId(/PackageRelease\/([\w-]+)/));
      expect(release.contained).toEqual([
        {
          resourceType: 'AccessPolicy',
          id: 'bot-policy-0',
          name: 'demo-webhook',
          resource: [
            { resourceType: 'Patient', interaction: ['read', 'search'], criteria: 'Patient?_tag=demo' },
            { resourceType: 'Bot', readonly: true },
          ],
        },
      ]);
      expect(
        release.extension?.filter(
          (e) => e.url === 'https://medplum.com/fhir/StructureDefinition/packageRelease-bot-access-policy'
        )
      ).toEqual([
        {
          url: 'https://medplum.com/fhir/StructureDefinition/packageRelease-bot-access-policy',
          extension: [
            { url: 'bot', valueIdentifier: { system: 'https://www.medplum.com/bots/demo', value: 'demo-webhook' } },
            { url: 'policy', valueReference: { reference: '#bot-policy-0' } },
          ],
        },
      ]);
    });

    describe('catalog lookup', () => {
      test('leaves a Package with the same identifier in another project alone', async () => {
        scopeCatalogListing();
        const elsewhere = await medplum.createResource<Package>({
          resourceType: 'Package',
          meta: { project: 'another-project' },
          identifier: [{ system: 'https://medplum.com/package', value: 'demo' }],
          status: 'active',
          name: 'Another project’s demo',
          author: { reference: 'Practitioner/another-author' },
        });

        await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);

        const packageId = loggedId(/registered Package\/([\w-]+)/);
        expect(packageId).not.toBe(elsewhere.id);
        expect((await medplum.readResource('Package', elsewhere.id)).name).toBe('Another project’s demo');
      });

      test('refuses to publish with no project to scope it to', async () => {
        medplum.mock.setProject(undefined);

        await expect(main(['node', 'index.js', 'package', 'publish', packageDir, '--apply'])).rejects.toThrow(
          'Process exited with exit code 1'
        );
        expect(processError).toHaveBeenCalledWith(
          expect.stringContaining('no --catalog-project and no active project to scope the catalog lookup to')
        );
        expect(logged()).not.toContain('created impl project');
      });
    });

    test('creates no impl project for a data-only package', async () => {
      writeFileSync(join(packageDir, 'manifest.ts'), DATA_ONLY_MANIFEST);
      mkdirSync(join(packageDir, 'data'), { recursive: true });
      writeFileSync(
        join(packageDir, 'data', 'seed.json'),
        JSON.stringify({
          resourceType: 'Bundle',
          type: 'transaction',
          entry: [
            {
              request: { method: 'POST', url: 'ValueSet', ifNoneExist: 'url=https://example.com/vs' },
              resource: { resourceType: 'ValueSet', status: 'active', url: 'https://example.com/vs' },
            },
          ],
        })
      );

      await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);

      // Nothing to deploy and nothing for a customer to link to, so creating one
      // anyway would leave an empty project per release plus a link pointing at it.
      expect(logged()).toContain('impl project: none (data-only package)');
      const summary = publishSummary();
      expect(summary.implBotsDeployed).toBe(0);
      expect(summary.releaseId).toBeDefined();
    });

    describe('impl project resolution', () => {
      const IMPL_ID = 'demo-v1';

      /**
       * Stands in for the `ensureImplProject` lookups. `MemoryRepository` indexes
       * neither `Project.identifier` nor `Project.name`, so both searches come back
       * empty on their own and the publisher always creates a project.
       * @param answers - What each lookup should resolve to.
       * @param answers.byIdentifier - Every project the impl-identifier search finds.
       * @param answers.byName - Resolves the exact `Project.name` search.
       * @param answers.publishedBot - Resolves the impl-bot search for its own identifier.
       * @param answers.members - A membership per `Project/<id>`, for the membership search,
       *   since `MemoryRepository` does not index `ProjectMembership.project` either.
       */
      function resolveProject(answers: {
        byIdentifier?: Project[];
        byName?: Project;
        publishedBot?: WithId<Bot>;
        members?: Record<string, ProjectMembership>;
      }): void {
        const searchOne = medplum.searchOne.bind(medplum);
        const searchResources = medplum.searchResources.bind(medplum);
        vi.spyOn(medplum, 'searchResources').mockImplementation(((resourceType: string, query: any) => {
          if (resourceType === 'Project' && query?.identifier) {
            return Promise.resolve(answers.byIdentifier ?? []);
          }
          return searchResources(resourceType as 'Bot', query);
        }) as typeof medplum.searchResources);
        vi.spyOn(medplum, 'searchOne').mockImplementation((async (resourceType: string, query: any) => {
          if (resourceType === 'Project' && query?.['name:exact']) {
            return answers.byName;
          }
          if (resourceType === 'ProjectMembership' && query?.project) {
            return answers.members?.[query.project];
          }
          if (
            resourceType === 'Bot' &&
            query?.identifier?.endsWith(`|${answers.publishedBot?.identifier?.[0].value}`)
          ) {
            return answers.publishedBot;
          }
          return searchOne(resourceType as 'Bot', query);
        }) as typeof medplum.searchOne);
      }

      function implProject(overrides: Partial<Project> = {}): Promise<WithId<Project>> {
        return medplum.createResource<Project>({
          resourceType: 'Project',
          name: 'renamed-by-an-operator',
          identifier: [{ system: 'https://medplum.com/package-impl-project', value: IMPL_ID }],
          features: ['bots'],
          exportedResourceType: ['Bot'],
          systemSetting: [{ name: 'marketplaceImplProject', valueString: IMPL_ID }],
          ...overrides,
        });
      }

      async function expectPublishToFail(message: string): Promise<void> {
        await expect(main(['node', 'index.js', 'package', 'publish', packageDir, '--apply'])).rejects.toThrow(
          'Process exited with exit code 1'
        );
        expect(processError).toHaveBeenCalledWith(expect.stringContaining(message));
        expect(logged()).not.toContain('deployed impl bot');
      }

      test('marks the impl project it creates', async () => {
        await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);

        const project = await medplum.readResource('Project', loggedId(/impl project: Project\/([\w-]+)/));
        expect(project.systemSetting).toContainEqual({ name: 'marketplaceImplProject', valueString: IMPL_ID });
      });

      test('reuses a marked project that carries the impl identifier', async () => {
        const claimed = await implProject();
        resolveProject({ byIdentifier: [claimed] });

        await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);

        expect(logged()).toContain(`impl project: Project/${claimed.id}`);
        expect(logged()).not.toContain('+ created impl project');
      });

      test('refuses a project that carries the impl identifier without the marker', async () => {
        // Any project admin can set `Project.identifier` on their own project.
        const squatter = await implProject({ systemSetting: undefined });
        resolveProject({ byIdentifier: [squatter] });

        await expectPublishToFail(`Project/${squatter.id} carries the impl-project identifier`);
        expect(processError).toHaveBeenCalledWith(expect.stringContaining('without the super-admin marker'));
      });

      test('refuses an unmarked match even when a marked project also matches', async () => {
        const marked = await implProject();
        const squatter = await implProject({ systemSetting: undefined });
        resolveProject({ byIdentifier: [squatter, marked] });

        await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);

        // The marked project is the one adopted; the squatter is never written to.
        expect(logged()).toContain(`impl project: Project/${marked.id}`);
      });

      test('refuses a marker written for a different impl project', async () => {
        const other = await implProject({
          systemSetting: [{ name: 'marketplaceImplProject', valueString: 'other-v1' }],
        });
        resolveProject({ byIdentifier: [other] });

        await expectPublishToFail('without the super-admin marker');
      });

      test('refuses two marked projects', async () => {
        const first = await implProject();
        const second = await implProject();
        resolveProject({ byIdentifier: [first, second] });

        await expectPublishToFail('are all marked as the impl project');
      });

      test('refuses a marked project that exports more than Bot', async () => {
        const widened = await implProject({ exportedResourceType: ['Bot', 'Patient'] });
        resolveProject({ byIdentifier: [widened] });

        await expectPublishToFail('exports [Bot, Patient] rather than only Bot');
      });

      test('refuses a marked project that has a member', async () => {
        const claimed = await implProject();
        const membership = await medplum.createResource<ProjectMembership>({
          resourceType: 'ProjectMembership',
          project: { reference: `Project/${claimed.id}` },
          user: { reference: 'User/someone' },
          profile: { reference: 'Practitioner/someone' },
          admin: true,
        });
        resolveProject({ byIdentifier: [claimed], members: { [`Project/${claimed.id}`]: membership } });

        await expectPublishToFail(`has ProjectMembership/${membership.id}`);
      });

      test('refuses before deploying any impl bot when a later one is already published', async () => {
        writeFileSync(join(packageDir, 'manifest.ts'), manifestSource({ helperBot: true }));
        writeFileSync(join(packageDir, 'dist', 'bots', 'demo-helper.js'), 'exports.handler = async () => undefined;\n');
        const project = await implProject();
        const publishedBot = await medplum.createResource<Bot>({
          resourceType: 'Bot',
          meta: { project: project.id },
          identifier: [{ system: 'https://www.medplum.com/bots/demo', value: 'demo-helper@1.2.3' }],
        });
        resolveProject({ byIdentifier: [project], publishedBot });

        await expectRefusedBeforeAnyWrite(`impl bot demo-helper@1.2.3 is already published (Bot/${publishedBot.id})`);
      });

      test('refuses to adopt a project matched only by name', async () => {
        const impostor = await medplum.createResource<Project>({ resourceType: 'Project', name: 'demo-impl-v1' });
        resolveProject({ byName: impostor });

        // Publishing runs as super admin, so a name search spans every project on
        // the deployment and `Project.name` is a display field any project can set.
        await expectPublishToFail('will not adopt a project by name');
      });
    });

    test('writes the catalog resources into --catalog-project', async () => {
      const catalog = await medplum.createResource<Project>({ resourceType: 'Project', name: 'marketplace-catalog' });
      const createResource = vi.spyOn(medplum, 'createResource');

      await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply', '--catalog-project', catalog.id]);

      const summary = publishSummary();
      expect(logged()).toContain(`catalog project: Project/${catalog.id}`);
      // createBinary() streams into the caller's own project, so the catalog path creates
      // the Binary there first. Content sent inline would be capped at 1 MB by the server.
      const binaries = createResource.mock.calls.filter(([resource]) => resource.resourceType === 'Binary');
      expect(binaries).toHaveLength(2);
      for (const [binary] of binaries) {
        expect(binary).not.toHaveProperty('data');
      }
      const installBinary = await medplum.readResource('Binary', summary.binaryId as string);
      expect(installBinary.meta?.project).toBe(catalog.id);
      const questionnaireBinary = await medplum.readResource('Binary', summary.configQuestionnaireBinaryId as string);
      expect(questionnaireBinary.meta?.project).toBe(catalog.id);
      // The copy the install applies, tags included.
      const questionnaire = JSON.parse(Buffer.from(questionnaireBinary.data as string, 'base64').toString('utf8'));
      const bundle: Bundle = JSON.parse(Buffer.from(installBinary.data as string, 'base64').toString('utf8'));
      expect(questionnaire.meta.tag).toContainEqual({ system: 'https://medplum.com/package-config', code: 'demo' });
      expect(bundle.entry?.map((e) => e.resource)).toContainEqual(questionnaire);

      const audit = await medplum.searchOne('AuditEvent', {});
      expect(audit?.meta?.project).toBe(catalog.id);
    });

    test('deploys nothing when the install Bundle cannot be uploaded', async () => {
      uploadFails = true;
      const post = vi.spyOn(medplum, 'post');
      await expect(
        main(['node', 'index.js', 'package', 'publish', packageDir, '--apply', '--catalog-project', 'catalog'])
      ).rejects.toThrow('Process exited with exit code 1');

      expect(processError).toHaveBeenCalledWith(expect.stringContaining('binary storage unavailable'));
      // A deployed impl bot would make this version published, so that only --force could retry it.
      expect(post.mock.calls.map(([, body]) => body.resourceType)).toEqual(['Binary', 'AuditEvent']);
      // The Binary is left behind empty, and nothing else points at it.
      const [leftBehind] = await medplum.searchResources('Binary');
      const audit = await medplum.searchOne('AuditEvent', {});
      expect(audit?.entity?.map((e) => e.what?.reference)).toContain(getReferenceString(leftBehind));
    });

    describe('already-published impl bots', () => {
      /**
       * Stands in for the impl-bot lookup, which scopes its search with `_project`
       * — a filter `MemoryRepository` cannot evaluate, so the guard never fires on
       * its own and the PackageRelease check masks it.
       * @param botId - The bot the search should resolve to.
       */
      function resolveImplBot(botId: string): void {
        const searchOne = medplum.searchOne.bind(medplum);
        vi.spyOn(medplum, 'searchOne').mockImplementation((async (resourceType: string, query: any) => {
          if (resourceType === 'Bot' && query?._project) {
            return medplum.readResource('Bot', botId);
          }
          return searchOne(resourceType as 'Bot', query);
        }) as typeof medplum.searchOne);
      }

      async function publishOnce(): Promise<string> {
        await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);
        return loggedId(/deployed impl bot demo-impl@1\.2\.3 \(Bot\/([\w-]+)\)/);
      }

      test('refuses to overwrite one without --force', async () => {
        resolveImplBot(await publishOnce());

        await expect(main(['node', 'index.js', 'package', 'publish', packageDir, '--apply'])).rejects.toThrow(
          'Process exited with exit code 1'
        );
        expect(processError).toHaveBeenCalledWith(expect.stringContaining('is already published'));
        expect(processError).toHaveBeenCalledWith(expect.stringContaining('bump manifest.version'));
      });

      test('refreshes the row, not just the code, under --force', async () => {
        const botId = await publishOnce();
        resolveImplBot(botId);

        // Republished against a different target: the compiled code is unchanged
        // but the runtime settings are not, and `timeout` decides how the bot runs
        // rather than merely describing it. Deploying new code over a stale row
        // would leave a bot behaving like the previous publish.
        await main([
          'node',
          'index.js',
          'package',
          'publish',
          packageDir,
          '--apply',
          '--force',
          '--target',
          'production',
        ]);

        expect(logged()).toContain(`! re-deployed impl bot demo-impl@1.2.3 (Bot/${botId}) — --force`);
        const bot = await medplum.readResource('Bot', botId);
        expect(bot.timeout).toBe(60);
        expect(publishSummary().implBotsDeployed).toBe(1);
      });

      test('reports missing compiled code before rewriting the row under --force', async () => {
        resolveImplBot(await publishOnce());
        rmSync(join(packageDir, 'dist', 'bots', 'demo-impl.js'));

        await expect(
          main(['node', 'index.js', 'package', 'publish', packageDir, '--apply', '--force'])
        ).rejects.toThrow('Process exited with exit code 1');
        expect(processError).toHaveBeenCalledWith(expect.stringContaining('Compiled bot code not found'));
      });
    });

    describe('registry write', () => {
      /**
       * Fails every listing of the catalog resource types.
       * @param message - The error the server returns.
       */
      function failCatalogRead(message: string): void {
        const get = medplum.get.bind(medplum);
        vi.spyOn(medplum, 'get').mockImplementation((async (url: string | URL, options?: any) => {
          if (/\/Package(Release)?\?/.test(String(url))) {
            throw new Error(message);
          }
          return get(url, options);
        }) as typeof medplum.get);
      }

      test('is skipped when the server does not know the catalog resource types', async () => {
        failCatalogRead('Unknown resource type: Package');

        await main(['node', 'index.js', 'package', 'publish', packageDir, '--apply']);

        const summary = publishSummary();
        expect(summary.registrySkipped).toContain('Unknown resource type: Package');
        expect(summary.releaseId).toBeUndefined();
        expect(summary.notes).toContainEqual(expect.stringContaining('registry write skipped'));
        // The impl bots still deployed, so the skip has to be visible rather than silent.
        expect(summary.implBotsDeployed).toBe(1);
        expect(warned()).toContain('registry write skipped');
      });

      test('is not skipped for an unrelated failure', async () => {
        // Matching any "resource type … not found" used to swallow real failures
        // into a skip, leaving impl bots deployed with no catalog entry.
        failCatalogRead("Resource type 'Bot' not found in this project");

        await expect(main(['node', 'index.js', 'package', 'publish', packageDir, '--apply'])).rejects.toThrow(
          'Process exited with exit code 1'
        );
        expect(processError).toHaveBeenCalledWith(expect.stringContaining('not found in this project'));
      });
    });
  });
});
