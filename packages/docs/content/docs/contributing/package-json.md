---
id: package-json
title: Working with package.json
weight: 610
---

The Medplum codebase uses NPM workspaces to manage approximately 50 packages in a single monorepo. This structure provides many benefits but can be confusing when it comes to dependency management. This guide explains best practices for working with dependencies in our monorepo.

## Key Concepts

### Use the Pinned npm Version

Use the npm version pinned in the `packageManager` field of the root `package.json`. Older versions of Node may come bundled with npm 10 or older, which may fail when rebuilding `package-lock.json` from scratch.

```bash
# Check your npm version
npm -v

# Install the pinned version (run from the project root)
npm install -g "$(node -p "require('./package.json').packageManager")"
```

### Always Run npm Commands from the Root

```bash
# ✅ DO run npm commands from the project root
cd ~/dev/medplum
npm ci

# ❌ DON'T run npm commands from package directories
cd ~/dev/medplum/packages/core
npm i  # DON'T do this!
```

Package dependency relationships are managed at the workspace level, and running npm commands in individual package directories can break the workspace structure.

### Prefer `npm ci` Over `npm i`

```bash
# ✅ Preferred installation method
npm ci
```

The `npm ci` (clean install) command:

- Uses the exact versions in `package-lock.json`
- Ensures you're using dependencies that have been tested in CI/CD
- Deletes the existing `node_modules` folder to ensure clean installation
- Is faster for fresh installs in most cases

### Use the Reinstall Script for Clean Installations

```bash
# For a completely clean installation
./scripts/reinstall.sh
```

This script:

1. Recursively deletes all `node_modules` folders in the project
2. Runs `npm ci --strict-peer-deps` to ensure peer dependency conflicts are caught immediately

### Never Force Install Dependencies

```bash
# ❌ DON'T use these commands
npm install --force
npm install --legacy-peer-deps
```

These flags bypass important dependency checks and can lead to unpredictable behavior, failed builds, and time-consuming debugging sessions.

The same applies to `--dangerously-allow-all-scripts`. It runs every dependency install script and bypasses the review described in [Dependency install scripts](#dependency-install-scripts).

## Dependency install scripts

npm 12 does not run dependency install scripts (`preinstall`, `install`, `postinstall`, and implicit `node-gyp` builds) unless the project allows them. An install script runs arbitrary code on every developer machine and CI runner that installs the package, so it is a common way to attack the supply chain.

npm 11.18.0 and later obey the same policy because `.npmrc` sets `strict-allow-scripts=true`. The server Docker image uses the npm that ships with its Node base image. Older npm versions ignore `allowScripts` and run every install script, so `engines.npm` in the root `package.json` sets 11.18.0 as the minimum. The Docker build runs `npm ci --engine-strict`, which fails when its npm is older.

The `allowScripts` field in the root `package.json` records the decision for each dependency that has an install script:

- `"name": false` denies the scripts of every version of the package. Use it when the runtime does not use what the script makes. For example, the package already ships prebuilt binaries for the platforms that Medplum supports, or the script only prints a message.
- `"name@1.2.3": true` allows the scripts of one exact version. A version upgrade removes the approval, so each new version needs a new review.
- `"hugo-bin": true` is the one approval for every version. It releases with nearly every Hugo release. Its script only downloads the Hugo binary from the official gohugoio/hugo GitHub releases. Reviewing the script cannot verify that binary, so a pinned approval would add review work without adding safety.

The root `.npmrc` sets `strict-allow-scripts=true`. If a dependency has an install script that `allowScripts` does not cover, `npm ci` and `npm i` fail with `ESTRICTALLOWSCRIPTS`. This applies on developer machines and in CI.

When an install fails with `ESTRICTALLOWSCRIPTS`, do these steps:

1. Run `npm ci --no-strict-allow-scripts`. This installs the packages but does not run the unreviewed scripts.
2. Run `npm install-scripts ls` to show the packages and scripts that need a decision.
3. Run `npm explain <pkg>` to find the dependency that brings in the package.
4. Read the script and find what it makes. Most scripts download a binary, compile native code, or check for a prebuilt binary.
5. If the runtime does not use what the script makes, run `npm install-scripts deny <pkg>`. Passing tests are not enough. A package can fall back to slower JavaScript code when its native build is missing.
6. If the runtime uses what the script makes, review the script for that exact version in `node_modules/<pkg>`. For an upgrade, run `npm diff --diff=<pkg>@<old> --diff=<pkg>@<new>` and read the changes to the script and to the files it runs.
7. Run `npm install-scripts approve <pkg>`. This writes an entry pinned to the installed version. In the pull request description, list each approval and what the script does.

Reject the approval if the script reads environment variables or credentials that it does not need, downloads code from a host that the package does not document, or contains minified or obfuscated code.

The weekly dependency upgrade does not approve install scripts. It comments on its pull request with the packages that need a review. CI fails on that pull request until a person completes the steps above.

Do not run `npm install-scripts prune`. It removes entries for platform-specific packages that are not installed on the current operating system, such as `fsevents` on Linux, and then `npm ci` fails on macOS.

## Adding New Dependencies

Adding dependencies in a monorepo is different from a regular npm project:

1. **Don't** use `npm i [package-name]` directly
2. **Do** manually add the dependency to the appropriate package.json file:

```js
// Example: Adding a dependency to packages/core/package.json
{
  "dependencies": {
    "existing-dependency": "1.0.0",
    "new-dependency": "2.0.0" // Manually add this line
  }
}
```

3. Check if other packages use the same or similar dependency and try to align versions
4. After manually updating package.json, run from the project root:

```bash
cd ~/dev/medplum
npm i --strict-peer-deps --prefer-dedupe
```

This is the most surgical way update to `package-lock.json`

Or use the reinstall script with the update flag:

```bash
./scripts/reinstall.sh --update
```

This will completely delete your `package-lock.json` file and all `node_modules` directories, and rebuild `package-lock.json` from scratch. Depending on the magnitude of your change, sometimes this can be the cleaner option.

## Package.json Best Practices

- Always use exact version strings (not ranges):

  ```js
  // ✅ DO use exact versions
  "dependency": "1.2.3"

  // ❌ DON'T use version ranges
  "dependency": "^1.2.3"
  ```

- The exception is for peerDependencies, which should use broader ranges:

  ```js
  "peerDependencies": {
    "react": "^17.0.2 || ^18.0.0"
  }
  ```

- Keep dependencies in alphabetical order
- Follow conventions from existing packages when creating new ones
- Use our package.json formatter:

```bash
npm run sort-package-json
```

> **Note:** Adding peer dependencies is an advanced topic. Please consult with the core engineering team before adding any peer dependencies to packages.

## Dependency Update Policy

Medplum automatically upgrades dependencies every Monday:

1. GitHub Actions run on a cron timer (early Monday morning Pacific Time)
2. The process:
   - Creates a new git branch
   - Attempts minor upgrades using `npm-check-updates`
   - Installs updates with `./scripts/reinstall.sh --update`
   - Attempts major upgrades using `npm-check-updates`
   - Installs updates again

Given this automatic process, we typically don't upgrade dependencies outside this schedule unless there's a critical security issue or must-have feature.

## Pull Request Checklist

When preparing a pull request that involves dependency changes:

- If you modified a `package.json` file, there should typically be corresponding changes in `package-lock.json`
- If you didn't modify any `package.json` files, there likely shouldn't be changes to `package-lock.json`
- There should only be one `package-lock.json` file (in the root directory)

## Common Troubleshooting

### Issue: "Unable to resolve dependency tree" Error

This usually indicates a peer dependency conflict. Try:

```bash
./scripts/reinstall.sh
```

### Issue: Local Changes to package-lock.json That You Didn't Intend

This can happen if you accidentally ran `npm install` in a package directory. Reset with:

```bash
git checkout -- package-lock.json
./scripts/reinstall.sh
```

### Issue: Unexpected behavior after adding dependencies

Ensure you've run the reinstall script from the root directory:

```bash
./scripts/reinstall.sh --update
```

## Need Help?

If you have questions about dependency management in the Medplum monorepo, please ask in:

- Discord: [Medplum community server](https://discord.gg/medplum)
- Slack: [#eng](https://medplum.slack.com/archives/C051SKJKZ50) channel
