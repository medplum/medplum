#!/usr/bin/env bash

# Fail on error
set -e

# Echo commands
set -x

rm -rf node_modules

for dir in `ls packages`; do
  if test -d "packages/$dir/node_modules"; then
    rm -rf "packages/$dir/node_modules"
  fi
done

for dir in `ls examples`; do
  if test -d "examples/$dir/node_modules"; then
    rm -rf "examples/$dir/node_modules"
  fi
done

# If called with "--update", then use npm i
if [ "$1" == "--update" ]; then
  rm -rf package-lock.json
  npm i --strict-peer-deps --prefer-dedupe

  # Run again so the lockfile matches what later installs would write. A fresh
  # install leaves `dev` off packages that a dependency also bundles, and keeps
  # extraneous optional peer deps that the next install prunes.
  # See https://github.com/npm/cli/pull/10490#issuecomment-8005934219
  # and https://github.com/npm/cli/issues/9249 for details
  npm i --strict-peer-deps --prefer-dedupe
else
  npm ci --strict-peer-deps
fi
