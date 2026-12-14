#!/usr/bin/env bash

# Downloads and validates the DB-IP Lite ASN and Country databases.
#
# Usage: scripts/download-geoip.sh [destination]
#   destination defaults to packages/server/geoip, where the server looks by default
#   (both in local development and in the Docker image).
#
# Uses the current UTC month, falling back to the previous month only when the current month
# is not yet published (HTTP 404). Any other failure exits non-zero.
#
# Requires curl and node, and `npm ci` (the `maxmind` package validates the databases).

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DEST="${1:-$ROOT/packages/server/geoip}"
# Resolve to an absolute path without creating it, so a failed run leaves no empty directory behind
[[ "$DEST" == /* ]] || DEST="$PWD/$DEST"

# Run from the repository root so node can resolve the `maxmind` package
cd "$ROOT"

TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT

YEAR=$(date -u +%Y)
MONTH=$((10#$(date -u +%m)))
CURRENT_RELEASE=$(printf '%04d-%02d' "$YEAR" "$MONTH")
if [[ $MONTH -eq 1 ]]; then
  PREVIOUS_RELEASE=$(printf '%04d-12' $((YEAR - 1)))
else
  PREVIOUS_RELEASE=$(printf '%04d-%02d' "$YEAR" $((MONTH - 1)))
fi

# Downloads one database to $TMP_DIR/<name>.mmdb.gz and prints the release used.
download() {
  local name="$1"
  local release status
  for release in "$CURRENT_RELEASE" "$PREVIOUS_RELEASE"; do
    # --retry covers timeouts, connection errors, 408, 429, and 5xx responses
    status=$(curl --silent --show-error --location --proto '=https' --tlsv1.2 \
      --retry 3 --retry-delay 5 --retry-connrefused --max-filesize 209715200 \
      --output "$TMP_DIR/$name.mmdb.gz" --write-out '%{http_code}' \
      "https://download.db-ip.com/free/dbip-$name-lite-$release.mmdb.gz") || {
      echo "curl failed downloading $name $release" >&2
      return 1
    }
    if [[ "$status" == "200" ]]; then
      echo "$release"
      return 0
    fi
    if [[ "$status" != "404" ]]; then
      echo "Unexpected HTTP $status downloading $name $release" >&2
      return 1
    fi
    echo "$name $release not published yet (HTTP 404)" >&2
  done
  echo "No $name database found for $CURRENT_RELEASE or $PREVIOUS_RELEASE" >&2
  return 1
}

ASN_RELEASE=$(download asn)
COUNTRY_RELEASE=$(download country)

# Decompress, validate (size, MMDB structure, database type, record schema), and write the
# databases, metadata.json, and ATTRIBUTION.txt. Nothing is written unless both databases pass.
node - "$TMP_DIR" "$DEST" "$ASN_RELEASE" "$COUNTRY_RELEASE" <<'EOF'
const { createHash } = require('node:crypto');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { gunzipSync } = require('node:zlib');
const { Reader } = require('maxmind');

const [tmpDir, dest, asnRelease, countryRelease] = process.argv.slice(2);
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

const databases = {
  asn: {
    release: asnRelease,
    type: 'ASN',
    isValid: (r) => typeof r?.autonomous_system_number === 'number' && typeof r?.autonomous_system_organization === 'string',
  },
  country: {
    release: countryRelease,
    type: 'Country',
    isValid: (r) => /^[A-Z]{2}$/.test(r?.country?.iso_code ?? ''),
  },
};

const outputs = {};
const metadata = { provider: 'DB-IP', license: 'CC-BY-4.0', url: 'https://db-ip.com', databases: {} };
for (const [name, db] of Object.entries(databases)) {
  const gz = readFileSync(join(tmpDir, `${name}.mmdb.gz`));
  const mmdb = gunzipSync(gz);
  if (mmdb.length < 1024 * 1024 || mmdb.length > 200 * 1024 * 1024) {
    throw new Error(`${name}.mmdb size ${mmdb.length} is outside expected range`);
  }
  const reader = new Reader(mmdb);
  if (!reader.metadata.databaseType.includes(db.type)) {
    throw new Error(`${name}.mmdb: unexpected database type ${reader.metadata.databaseType}`);
  }
  for (const ip of ['8.8.8.8', '2606:4700:4700::1111']) {
    const record = reader.get(ip);
    if (!db.isValid(record)) {
      throw new Error(`${name}.mmdb: unexpected record for ${ip}: ${JSON.stringify(record)}`);
    }
  }
  outputs[`${name}.mmdb`] = mmdb;
  metadata.databases[name] = { release: db.release, sha256: sha256(mmdb), downloadSha256: sha256(gz) };
}

outputs['metadata.json'] = JSON.stringify(metadata, null, 2) + '\n';
outputs['ATTRIBUTION.txt'] = `IP geolocation and ASN data provided by DB-IP (https://db-ip.com), licensed under
Creative Commons Attribution 4.0 International (https://creativecommons.org/licenses/by/4.0/).

Files:
  asn.mmdb      DB-IP IP to ASN Lite, release ${asnRelease} (https://db-ip.com/db/download/ip-to-asn-lite)
  country.mmdb  DB-IP IP to Country Lite, release ${countryRelease} (https://db-ip.com/db/download/ip-to-country-lite)

Modifications: the databases are decompressed from the gzip files published by DB-IP
and renamed. Their contents are otherwise unmodified. SHA-256 digests are in metadata.json.

This data is licensed separately from Medplum, which is licensed under the Apache License 2.0.
`;

mkdirSync(dest, { recursive: true });
for (const [file, content] of Object.entries(outputs)) {
  writeFileSync(join(dest, file), content, { mode: 0o644 });
}
console.log(`Wrote GeoIP databases to ${dest}`);
console.log(outputs['metadata.json']);
EOF
