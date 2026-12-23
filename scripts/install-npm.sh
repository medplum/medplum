#!/bin/sh

# Installs the npm version pinned by `packageManager` in ./package.json, verified against its sha512 hash.

# Fail on error
set -e

PACKAGE_MANAGER="$(node -p "require('./package.json').packageManager")"
SPEC="${PACKAGE_MANAGER%%+*}"
EXPECTED="${PACKAGE_MANAGER#*+sha512.}"
DEST="${RUNNER_TEMP:-$(mktemp -d)}"

# Pack outside the repository so its .npmrc does not apply. npm 11 rejects registry tarballs under allow-remote=root.
cd "$DEST"
PACKED="$(npm pack "$SPEC")"
TARBALL="$DEST/$(printf '%s\n' "$PACKED" | tail -n1)"
ACTUAL="$(node -e "process.stdout.write(require('crypto').createHash('sha512').update(require('fs').readFileSync(process.argv[1])).digest('hex'))" "$TARBALL")"
if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "::error::$SPEC tarball sha512 $ACTUAL does not match packageManager ($PACKAGE_MANAGER)"
  exit 1
fi
npm install -g "$TARBALL"
hash -r
if [ "$(npm -v)" != "${SPEC#npm@}" ]; then
  echo "::error::$(command -v npm) is npm $(npm -v), not ${SPEC#npm@}. Put the npm install prefix first on PATH."
  exit 1
fi
echo "npm $(npm -v)"
