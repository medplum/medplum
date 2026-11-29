#!/usr/bin/env bash

# Downloads and validates the DB-IP Lite ASN and Country databases into build-assets/geoip
# for the server Docker image. Uses the current UTC month, falling back to the previous month
# only when the current month is not yet published (HTTP 404). Any other failure fails the build.
#
# Must run from the repository root after `npm ci` (the `maxmind` package validates the databases).

set -euo pipefail

OUT_DIR="build-assets/geoip"
MIN_BYTES=$((1024 * 1024))
MAX_BYTES=$((200 * 1024 * 1024))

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
      --retry 3 --retry-delay 5 --retry-connrefused --max-filesize "$MAX_BYTES" \
      --output "$TMP_DIR/$name.mmdb.gz" --write-out '%{http_code}' \
      "https://download.db-ip.com/free/dbip-$name-lite-$release.mmdb.gz")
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

# Validates gzip integrity, size, MMDB structure, database type, and record schema.
validate() {
  local name="$1" expected_type="$2"
  gzip --test "$TMP_DIR/$name.mmdb.gz"
  gzip --decompress --stdout "$TMP_DIR/$name.mmdb.gz" > "$TMP_DIR/$name.mmdb"
  local size
  size=$(wc -c < "$TMP_DIR/$name.mmdb")
  if (( size < MIN_BYTES || size > MAX_BYTES )); then
    echo "$name.mmdb size $size is outside expected range" >&2
    return 1
  fi
  node -e '
    const { Reader } = require("maxmind");
    const [path, expectedType] = process.argv.slice(1);
    const reader = new Reader(require("node:fs").readFileSync(path));
    const { databaseType } = reader.metadata;
    if (!databaseType.includes(expectedType)) {
      throw new Error(`${path}: unexpected database type ${databaseType}`);
    }
    for (const ip of ["8.8.8.8", "2606:4700:4700::1111"]) {
      const record = reader.get(ip);
      const ok = expectedType === "ASN"
        ? typeof record?.autonomous_system_number === "number" && typeof record?.autonomous_system_organization === "string"
        : /^[A-Z]{2}$/.test(record?.country?.iso_code ?? "");
      if (!ok) {
        throw new Error(`${path}: unexpected record for ${ip}: ${JSON.stringify(record)}`);
      }
    }
  ' "$TMP_DIR/$name.mmdb" "$expected_type"
}

sha256() {
  sha256sum "$1" | cut -d ' ' -f 1
}

ASN_RELEASE=$(download asn)
validate asn ASN
COUNTRY_RELEASE=$(download country)
validate country Country

jq -n \
  --arg asnRelease "$ASN_RELEASE" \
  --arg asnGz "$(sha256 "$TMP_DIR/asn.mmdb.gz")" \
  --arg asnMmdb "$(sha256 "$TMP_DIR/asn.mmdb")" \
  --arg countryRelease "$COUNTRY_RELEASE" \
  --arg countryGz "$(sha256 "$TMP_DIR/country.mmdb.gz")" \
  --arg countryMmdb "$(sha256 "$TMP_DIR/country.mmdb")" \
  '{
    provider: "DB-IP",
    license: "CC-BY-4.0",
    url: "https://db-ip.com",
    databases: {
      asn: { release: $asnRelease, sha256: $asnMmdb, downloadSha256: $asnGz },
      country: { release: $countryRelease, sha256: $countryMmdb, downloadSha256: $countryGz }
    }
  }' > "$TMP_DIR/metadata.json"

cat > "$TMP_DIR/ATTRIBUTION.txt" <<EOF
IP geolocation and ASN data provided by DB-IP (https://db-ip.com), licensed under
Creative Commons Attribution 4.0 International (https://creativecommons.org/licenses/by/4.0/).

Files:
  asn.mmdb      DB-IP IP to ASN Lite, release $ASN_RELEASE (https://db-ip.com/db/download/ip-to-asn-lite)
  country.mmdb  DB-IP IP to Country Lite, release $COUNTRY_RELEASE (https://db-ip.com/db/download/ip-to-country-lite)

Modifications: the databases are decompressed from the gzip files published by DB-IP
and renamed. Their contents are otherwise unmodified. SHA-256 digests are in metadata.json.

This data is licensed separately from Medplum, which is licensed under the Apache License 2.0.
EOF

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"
cp "$TMP_DIR/asn.mmdb" "$TMP_DIR/country.mmdb" "$TMP_DIR/metadata.json" "$TMP_DIR/ATTRIBUTION.txt" "$OUT_DIR/"
chmod 0644 "$OUT_DIR"/*
cat "$OUT_DIR/metadata.json"
