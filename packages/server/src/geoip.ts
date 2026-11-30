// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { normalizeErrorString } from '@medplum/core';
import ipaddr from 'ipaddr.js';
import type { AsnResponse, CountryResponse, Response } from 'maxmind';
import { Reader } from 'maxmind';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ServerConfig } from './config/utils';
import { globalLogger } from './logger';
import { isUnsafeIpAddress } from './util/url';

/**
 * IP geolocation and ASN data provided by DB-IP (https://db-ip.com),
 * licensed under Creative Commons Attribution 4.0 International (https://creativecommons.org/licenses/by/4.0/).
 */
export const DEFAULT_GEOIP_DIR = join(import.meta.dirname, '../geoip'); // packages/server/geoip from src/ or dist/

export interface IpAddressInfo {
  readonly asn?: number;
  readonly asOrganization?: string;
  readonly countryCode?: string;
}

let asnReader: Reader<AsnResponse> | undefined;
let countryReader: Reader<CountryResponse> | undefined;

/**
 * Opens the ASN and Country MMDB databases.
 * Never throws: a missing or invalid database is logged and its lookups return undefined.
 * @param config - The server config. `geoipDir` is the directory containing `asn.mmdb` and `country.mmdb`.
 */
export async function initGeoIp(config: ServerConfig): Promise<void> {
  const dir = config.geoipDir ?? DEFAULT_GEOIP_DIR;
  if (!existsSync(dir)) {
    // Expected outside the official Docker image (local development, npm installs)
    globalLogger.info('GeoIP databases not found; IP lookups disabled', { dir });
    asnReader = undefined;
    countryReader = undefined;
    return;
  }
  // Also accept MaxMind's GeoIP2 ISP and City databases, which share these record schemas
  asnReader = await openReader<AsnResponse>(join(dir, 'asn.mmdb'), ['ASN', 'ISP']);
  countryReader = await openReader<CountryResponse>(join(dir, 'country.mmdb'), ['Country', 'City']);
}

async function openReader<T extends Response>(path: string, expectedTypes: string[]): Promise<Reader<T> | undefined> {
  try {
    const reader = new Reader<T>(await readFile(path));
    const { databaseType, buildEpoch } = reader.metadata;
    if (!expectedTypes.some((type) => databaseType.includes(type))) {
      throw new Error(`Unexpected database type: ${databaseType}`);
    }
    globalLogger.info('GeoIP database loaded', { path, databaseType, buildEpoch: buildEpoch.toISOString() });
    return reader;
  } catch (err) {
    globalLogger.warn('GeoIP database unavailable', { path, error: normalizeErrorString(err) });
    return undefined;
  }
}

/**
 * Resolves a public IP address to its ASN and country.
 * This is an approximate signal for enrichment and investigation; do not use it for authorization decisions.
 * @param ip - IPv4 or IPv6 address, already resolved through the trusted proxy configuration.
 * @returns The IP address info, or undefined for invalid, non-public, or unknown addresses.
 */
export function lookupIpAddress(ip: string): IpAddressInfo | undefined {
  if (!ipaddr.isValid(ip) || isUnsafeIpAddress(ip)) {
    return undefined;
  }
  const normalized = ipaddr.process(ip).toString();
  const asnRecord = safeGet(asnReader, normalized);
  const countryCode = safeGet(countryReader, normalized)?.country?.iso_code;
  const info: IpAddressInfo = {
    asn: typeof asnRecord?.autonomous_system_number === 'number' ? asnRecord.autonomous_system_number : undefined,
    asOrganization:
      typeof asnRecord?.autonomous_system_organization === 'string'
        ? asnRecord.autonomous_system_organization
        : undefined,
    countryCode: typeof countryCode === 'string' && /^[A-Z]{2}$/.test(countryCode) ? countryCode : undefined,
  };
  return info.asn === undefined && info.asOrganization === undefined && info.countryCode === undefined
    ? undefined
    : info;
}

// Lookups run on request paths such as login, so a corrupt search tree must not throw
function safeGet<T extends Response>(reader: Reader<T> | undefined, ip: string): T | null | undefined {
  try {
    return reader?.get(ip);
  } catch {
    return undefined;
  }
}
