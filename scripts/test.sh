#!/usr/bin/env bash

# Fail on error
set -e

# Echo commands
set -x

# Set node options
export NODE_OPTIONS='--max-old-space-size=8192'

# Set coverage flags unless NO_COVERAGE is set
if [ -z "$NO_COVERAGE" ]; then
  # The blob reporter records each package's results and coverage for the merge step below.
  COVERAGE_FLAGS="--coverage --reporter=default --reporter=blob"

  # The seed run shares a package with the main server run, so it writes to its own blob
  # file. Sharing the default path lets a leftover seed blob stand in for the server blob.
  SEED_COVERAGE_FLAGS="$COVERAGE_FLAGS --outputFile.blob=.vitest-reports/blob-seed.json"

  # Clear old code coverage data
  rm -rf coverage .vitest-reports packages/*/.vitest-reports
  mkdir -p .vitest-reports
else
  COVERAGE_FLAGS=""
  SEED_COVERAGE_FLAGS=""
fi

# Seed the database
# This is a special "test" which runs all of the seed logic, such as setting up structure definitions
# On a normal developer machine, this is run only rarely when setting up a new database
# This test must be run first, and cannot be run concurrently with other tests
#
# Seeding takes 80-90s and is only needed when the server tests will actually run. When turbo
# already has a cached server test result, the run below replays it (and the seed's outputs),
# so skip the forced seed. The dry run must pass the same args as that run to get the same hash.
seed_database() {
  SHOULD_RUN_SEED_TEST=$(date) time npx turbo run test:seed --filter=./packages/server -- $SEED_COVERAGE_FLAGS
}

# The dry run and the real run must pass the same args after --, or their task hashes differ
TEST_TASK_ARGS=(-- $COVERAGE_FLAGS)

# Any dry-run failure or unparseable output counts as a miss, so we seed. Without pipefail the
# pipeline's status is node's, which always succeeds; don't add pipefail here.
SERVER_TEST_CACHE_STATUS=$(npx turbo run test --filter=./packages/server --dry=json "${TEST_TASK_ARGS[@]}" \
  | node -e 'try { const d = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(d.tasks.find((t) => t.taskId === "@medplum/server#test")?.cache?.status ?? "MISS") } catch { console.log("MISS") }')
SEED_SKIPPED=false
if [ "$SERVER_TEST_CACHE_STATUS" = "HIT" ]; then
  echo "Server tests are cached; skipping database seed"
  SEED_SKIPPED=true
else
  seed_database
fi

# Test
# Even though docs do not have a "test" action, we still will build the docs via the
# global "build" job unless we filter it out
run_tests() {
  rm -rf .turbo/runs
  npx turbo run test --concurrency=1 --filter='!@medplum/docs' --filter='!./examples/*' --summarize "${TEST_TASK_ARGS[@]}"
}

# The real run checks the cache again. If it then misses the server tests (evicted entry, failed
# download), they ran against an unseeded database, so seed and retry once. Only retry when the
# server tests themselves ran and failed, so a flaky failure elsewhere isn't retried away.
server_tests_failed() {
  node -e 'const fs = require("fs"); const dir = ".turbo/runs"; const d = JSON.parse(fs.readFileSync(`${dir}/${fs.readdirSync(dir)[0]}`, "utf8")); const t = d.tasks.find((t) => t.taskId === "@medplum/server#test"); process.exit(t?.cache?.status === "MISS" && t.execution?.exitCode != null && t.execution.exitCode !== 0 ? 0 : 1)'
}

if ! run_tests; then
  if [ "$SEED_SKIPPED" = true ] && server_tests_failed; then
    echo "Server tests missed the cache and failed after the seed was skipped; seeding and retrying"
    seed_database
    run_tests
  else
    exit 1
  fi
fi

if [ -z "$NO_COVERAGE" ]; then
  # A package missing its blob drops out of the merged report entirely, which reads as a
  # healthy percentage rather than a failure. The usual cause is a turbo cache hit for a
  # task whose "outputs" omit .vitest-reports, so nothing gets restored.
  if [ ! -f "packages/server/.vitest-reports/blob.json" ]; then
    echo "error: packages/server produced no blob; check the test task 'outputs' in packages/server/turbo.json" >&2
    exit 1
  fi
  # When the seed was skipped, this comes back from cache: the forced seed wrote it into
  # .vitest-reports, so the test:seed and server test entries both captured it. Turbo keys
  # those entries by the args after --, so jobs without coverage never write them.
  if [ ! -f "packages/server/.vitest-reports/blob-seed.json" ]; then
    echo "error: packages/server produced no seed blob" >&2
    exit 1
  fi
  cp "packages/server/.vitest-reports/blob-seed.json" ".vitest-reports/blob-server-seed.json"

  # Gather every package blob into one directory, which is all --merge-reports accepts.
  # Blobs are matched back to the root config's projects by name, hence the explicit
  # "test.name" in each package config.
  for blob in packages/*/.vitest-reports/blob.json; do
    package=$(echo "$blob" | sed -E 's/packages\/([^/]+)\/.*/\1/')
    cp "$blob" ".vitest-reports/blob-$package.json"
  done

  npx vitest run --merge-reports .vitest-reports --coverage
fi
