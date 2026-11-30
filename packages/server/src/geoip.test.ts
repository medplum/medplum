// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { ServerConfig } from './config/utils';
import { initGeoIp, lookupIpAddress } from './geoip';
import { globalLogger } from './logger';

// Fixtures are JSON files standing in for MMDB files; unparseable files simulate corrupt databases.
vi.mock('maxmind', () => ({
  Reader: class {
    readonly metadata: { databaseType: string; buildEpoch: Date };
    private readonly records: Record<string, unknown>;
    constructor(buffer: Buffer) {
      const json = JSON.parse(buffer.toString());
      this.metadata = { databaseType: json.databaseType, buildEpoch: new Date(0) };
      this.records = json.records;
    }
    get(ip: string): unknown {
      return this.records[ip] ?? null;
    }
  },
}));

const asnDb = {
  databaseType: 'DBIP-ASN-Lite (compat=GeoLite2-ASN)',
  records: {
    '8.8.8.8': { autonomous_system_number: 15169, autonomous_system_organization: 'Google LLC' },
    '2606:4700::1111': { autonomous_system_number: 13335, autonomous_system_organization: 'Cloudflare, Inc.' },
    '9.9.9.9': { autonomous_system_number: 'bad', autonomous_system_organization: 42 },
  },
};

const countryDb = {
  databaseType: 'DBIP-Country-Lite',
  records: {
    '8.8.8.8': { country: { iso_code: 'US' } },
    '2606:4700::1111': { country: { iso_code: 'CA' } },
    '1.2.3.4': { country: { iso_code: 'AU' } },
    '9.9.9.9': { country: { iso_code: 'not-a-code' } },
  },
};

describe('GeoIP', () => {
  let dir: string;

  function writeDbs(asn: unknown, country: unknown): void {
    writeFileSync(join(dir, 'asn.mmdb'), typeof asn === 'string' ? asn : JSON.stringify(asn));
    writeFileSync(join(dir, 'country.mmdb'), typeof country === 'string' ? country : JSON.stringify(country));
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'medplum-geoip-'));
  });

  afterEach(async () => {
    rmSync(dir, { recursive: true, force: true });
    await initGeoIp({ geoipDir: dir } as ServerConfig); // Reset readers
    vi.restoreAllMocks();
  });

  test('Resolves IPv4, IPv6, and IPv4-mapped IPv6', async () => {
    writeDbs(asnDb, countryDb);
    await initGeoIp({ geoipDir: dir } as ServerConfig);
    expect(lookupIpAddress('8.8.8.8')).toStrictEqual({ asn: 15169, asOrganization: 'Google LLC', countryCode: 'US' });
    expect(lookupIpAddress('::ffff:8.8.8.8')).toStrictEqual(lookupIpAddress('8.8.8.8'));
    expect(lookupIpAddress('2606:4700:0:0:0:0:0:1111')).toStrictEqual({
      asn: 13335,
      asOrganization: 'Cloudflare, Inc.',
      countryCode: 'CA',
    });
  });

  test('Returns partial results, and undefined for missing records or unexpected schemas', async () => {
    writeDbs(asnDb, countryDb);
    await initGeoIp({ geoipDir: dir } as ServerConfig);
    expect(lookupIpAddress('1.2.3.4')).toStrictEqual({ asn: undefined, asOrganization: undefined, countryCode: 'AU' });
    expect(lookupIpAddress('9.9.9.9')).toBeUndefined();
    expect(lookupIpAddress('4.4.4.4')).toBeUndefined();
  });

  test.each([
    '',
    'not-an-ip',
    '10.0.0.1',
    '192.168.1.1',
    '127.0.0.1',
    '::1',
    'fe80::1',
    '169.254.1.1',
    '::ffff:10.0.0.1',
  ])('Returns undefined for invalid or non-public address %j', async (ip) => {
    writeDbs({ ...asnDb, records: { [ip]: asnDb.records['8.8.8.8'] } }, countryDb);
    await initGeoIp({ geoipDir: dir } as ServerConfig);
    expect(lookupIpAddress(ip)).toBeUndefined();
  });

  test('Missing, corrupt, or wrong-type databases do not throw and do not affect the other database', async () => {
    const warnSpy = vi.spyOn(globalLogger, 'warn');

    await initGeoIp({ geoipDir: dir } as ServerConfig);
    expect(lookupIpAddress('8.8.8.8')).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(2);

    writeDbs('corrupt', countryDb);
    await initGeoIp({ geoipDir: dir } as ServerConfig);
    expect(lookupIpAddress('8.8.8.8')).toStrictEqual({ asn: undefined, asOrganization: undefined, countryCode: 'US' });

    writeDbs(asnDb, asnDb);
    await initGeoIp({ geoipDir: dir } as ServerConfig);
    expect(lookupIpAddress('8.8.8.8')).toStrictEqual({
      asn: 15169,
      asOrganization: 'Google LLC',
      countryCode: undefined,
    });
    expect(warnSpy).toHaveBeenLastCalledWith(
      'GeoIP database unavailable',
      expect.objectContaining({ error: expect.stringContaining('Unexpected database type') })
    );
  });

  test('Accepts MaxMind GeoIP2 ISP and City databases', async () => {
    writeDbs({ ...asnDb, databaseType: 'GeoIP2-ISP' }, { ...countryDb, databaseType: 'GeoIP2-City' });
    await initGeoIp({ geoipDir: dir } as ServerConfig);
    expect(lookupIpAddress('8.8.8.8')).toStrictEqual({ asn: 15169, asOrganization: 'Google LLC', countryCode: 'US' });
  });

  test('Missing directory logs info, not a warning', async () => {
    const warnSpy = vi.spyOn(globalLogger, 'warn');
    const infoSpy = vi.spyOn(globalLogger, 'info');
    await initGeoIp({ geoipDir: join(dir, 'does-not-exist') } as ServerConfig);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith('GeoIP databases not found; IP lookups disabled', expect.anything());
  });
});
