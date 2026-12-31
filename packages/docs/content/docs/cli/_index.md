---
id: index
title: Intro
---

The Medplum CLI (Command Line Interface) is a set of command line tools to quickly deploy Medplum web applications and Medplum bots.

## Prerequisites

The Medplum CLI requires a [supported version](/docs/compliance/versions#nodejs) of [Node.js](https://docs.npmjs.com/downloading-and-installing-node-js-and-npm).

## Installation

Add globally:

```bash
npm install --global @medplum/cli
```

Or add as a package dependency:

```bash
npm install @medplum/cli
```

## Authentication

Use one of these authentication options:

1. Stored credentials in `~/.medplum/credentials`. You can use the `medplum login` command (see below) to automatically create this file.
2. Client credentials in environment variables `MEDPLUM_CLIENT_ID` and `MEDPLUM_CLIENT_SECRET`. `dotenv` is enabled, so you can store them in a `.env` file.
3. Client credentials in optional command flags.

- `--client-id <clientId>`
  - FHIR server client id
- `--client-secret <clientSecret>`
  - FHIR server client secret

## Usage

If installed globally, you can use the `medplum` command directly:

```bash
medplum <command> <args>
```

If installed as a package dependency, you can use the `medplum` command via `npx`:

```bash
npx medplum <command> <args>
```

By default, the `medplum` command uses the Medplum hosted API at "https://api.medplum.com". If you want to use the `medplum` command against your own self-hosted server, you can use the `MEDPLUM_BASE_URL` environment variable. `dotenv` is enabled, so you can store this value in a `.env` file.

### Configuration precedence

Settings such as the base URL and client credentials can come from command line flags, a saved profile (see `medplum profile`), or environment variables. Each setting is resolved separately, from highest to lowest precedence:

1. Command line flags, such as `--base-url`
2. The profile named with `-p` / `--profile`
3. Environment variables, such as `MEDPLUM_BASE_URL`
4. The profile named by the `MEDPLUM_PROFILE` environment variable, or the `default` profile
5. Built-in defaults, such as `https://api.medplum.com/`

In short, anything you type on the command line wins, then environment variables, then saved profiles.

### optional flags for medplum commands

- `--base-url <baseUrl>`
  - FHIR server base url
- `--fhir-url-path <fhirUrlPath>`
  - FHIR server url path
- `--tokenUrl <tokenUrl>`
  - FHIR server token url
- `--authorizeUrl <authorizeUrl>`
  - FHIR server authorize url

```bash
medplum get --base-url https://api.example.com 'Patient/homer-simpson'
```

### Auth

#### `login`

The `login` command opens a web browser to a Medplum authentication page.

On successful login, the command writes credentials to disk at `~/.medplum/credentials`.

The `medplum` command will then load those credentials on all future runs.

Example:

```bash
medplum login
```

#### `logout`

The `logout` command signs out of every session stored in the current profile. Each session is revoked on the server, which invalidates both its access token and its refresh token, and the tokens are then removed from disk. Other profile settings, such as the base URL, are kept.

```bash
medplum logout
```

If a session cannot be revoked (for example, because the server is unreachable), the stored tokens are kept so you can run `medplum logout` again.

Client credentials stored in a profile are not tokens and are not removed by `logout`. To delete them, use `medplum profile remove`.

#### `whoami`

The `whoami` command displays whether the client is authenticated, and, if so, the name of the current user and current Medplum project.

```bash
medplum whoami
```

### RESTful Operations

The `medplum` command can be used as a convenient tool for basic Medplum CRUD and RESTful operations.

While all API endpoints are available to any command line HTTP client such as `curl` or `wget`, there are a few advantages to using the `medplum` command:

1. Authentication and credentials - login once using the `login` command, and the `Authorization` header will be set automatically.
2. URL prefixes - adds the base URL (i.e., "https://api.medplum.com") and FHIR path prefix (i.e., "fhir/R4/").
3. Pretty print - formats the JSON with spaces and newlines.
4. Medplum extended mode - adds the `X-Medplum` HTTP header for private Medplum fields.

#### `get`

Makes an HTTP `GET` request.

```bash
medplum get <url>
```

Example: Search for patients:

```bash
medplum get 'Patient?name=homer'
```

Example: Read patient by ID:

```bash
medplum get Patient/$id
```

#### flags

- `--as-transaction`
  - Convert the output response to a transaction Bundle. See [Bundle processing semantics](/docs/fhir-datastore/fhir-batch-requests#batches-vs-transactions).

#### `post`

Makes an HTTP `POST` request.

```bash
medplum post <url> <body>
```

Example: Create a patient:

```bash
medplum post Patient '{"resourceType":"Patient","name":[{"family":"Simpson"}]}'
```

Example: Invoke a FHIR operation:

```bash
medplum post 'Patient/$validate' '{"resourceType":"Patient","name":[{"family":"Simpson"}]}'
```

#### `put`

Makes an HTTP `PUT` request.

```bash
medplum put <url> <body>
```

Example: Update a patient:

```bash
medplum put Patient/$id '{"resourceType":"Patient","name":[{"family":"Simpson"}]}'
```

#### `patch`

Makes an HTTP `PATCH` request.

```bash
medplum patch <url> <body>
```

Example: Update a patient with [JSONPatch](https://jsonpatch.com/):

```bash
medplum patch Patient/$id '[{"op":"add","path":"/active","value":[true]}]'
```

#### `delete`

Makes an HTTP `DELETE` request.

```bash
medplum delete <url>
```

Example: Delete patient by ID:

```bash
medplum delete Patient/$id
```

### Project

`project` will have administration commands for visibility and management

#### `current`

Sees your current project

```bash
medplum project current
```

#### `list`

Sees your list of project ids and names

```bash
medplum project list
```

#### `switch`

Switching to another project from the current one

```bash
medplum project switch <projectId>
```

#### `invite`

Invite a user to a project

```bash
medplum project invite <firstName> <lastName> <email>
```

#### optional flags for `invite`

- `--send-email`

  - If you want to send the email when inviting the user

- `--admin`

  - If the user you are inviting is an admin

- `--role` `-r` `<role>`
  - The type of role the new user will have
  - Choices are Patient, Practitioner, and RelatedPerson
    - Default will be Practitioner

### AWS

`aws` includes commands for creating and managing AWS resources.

The AWS commands require [AWS authentication and access credentials](https://docs.aws.amazon.com/cli/latest/userguide/cli-chap-authentication.html). Please make sure your credentials are configured before using the `aws` commands.

{{< warning >}}

The `aws` commands are in beta, and likely to change.

{{< /warning >}}

#### list

List your Medplum deployments. This command lists AWS CloudFormation stacks with the `medplum:environment` tag.

```bash
medplum aws list
```

#### describe

Describe a Medplum deployment. Displays select AWS resources such as ECS Cluster, ECS Service, and S3 buckets from the AWS CloudFormation stack with the corresponding `medplum:environment` tag.

```bash
medplum aws describe <name>
```

#### update-app

Updates the app S3 bucket in a Medplum deployment to the latest version.

```bash
medplum aws update-app <name>
```

#### update-server

Updates the ECS Service in a Medplum deployment to the latest version.

```bash
medplum aws update-server <name>
```

### Bots

#### Bots Config file

Create a Medplum config file called `medplum.config.json`:

```json
{
  "bots": [
    {
      "name": "hello-world",
      "id": "f0465c2e-11d4-4c36-b834-8e86f7472b4b",
      "source": "src/index.ts",
      "dist": "dist/index.js"
    }
  ]
}
```

The `name` property is a friendly name you can use to reference the Bot in commands.

The `id` property refers to the Bot ID in your Medplum project.

The `source` property is the file path to the original source. When you "save" the Bot, the contents of this file will be saved to the Bot `code` property. This file can be JavaScript or TypeScript.

The `dist` property is the optional file path to the compiled source. If omitted, the command falls back to using the `source` property. When you "deploy" the Bot, the contents of this file will be deployed to the Bot runtime. This file must be JavaScript.

#### bot save

Updates the `code` value on a `Bot` resource

Syntax:

```bash
npx medplum bot save <bot name>
```

Example:

```bash
npx medplum bot save hello-world
```

#### bot deploy

Deploys the Bot code

Syntax:

```bash
npx medplum bot deploy <bot name>
```

Example:

```bash
npx medplum bot deploy hello-world
```

#### bot create

Creates a bot and saves it

Syntax:

```bash
npx medplum bot create <bot name> <project id> <source file> <dist file>
```

#### Bots Example

Create a Medplum config file `medplum.config.json`:

```json
{
  "bots": [
    {
      "name": "hello-world",
      "id": "f0465c2e-11d4-4c36-b834-8e86f7472b4b",
      "source": "src/hello-world.ts",
      "dist": "dist/hello-world.js"
    }
  ]
}
```

Replace the sample `id` with your Bot's ID.

Write your bot in `src/hello-world.ts`. This can be TypeScript. It can reference `@medplum/core` and `node-fetch`:

```ts
import { MedplumClient } from '@medplum/core';
import { Resource } from '@medplum/fhirtypes';

export async function handler(medplum: MedplumClient, event: BotEvent): Promise<any> {
  console.log('Hello world');
}
```

You can use the Medplum CLI to save it:

```bash
npx medplum bot save hello-world
```

Compile with vanilla `tsc` (no bundler required)

```bash
npx tsc
```

The result will be JavaScript output in `dist/hello-world.js`:

```javascript
export async function handler(medplum, input) {
  console.log('Hello world');
}
```

You can then use the Medplum CLI to deploy it.

```bash
npx medplum bot deploy hello-world
```

### Package

`package` includes commands for building and publishing Medplum marketplace packages.

A package is described by a `manifest.json` in the package directory. The manifest declares the bots the package implements, how consumers reach them, and any reference data it ships.

[`@medplum/package-types`](https://www.npmjs.com/package/@medplum/package-types), which the CLI installs, includes a JSON Schema for the manifest. Point `$schema` at it, and your editor completes and checks the fields as you type:

```json
{
  "$schema": "./node_modules/@medplum/package-types/dist/manifest.schema.json",
  "schemaVersion": 1,
  "package": "example-terminology",
  "displayName": "Example Terminology",
  "vendor": "Example Vendor",
  "version": "1.0.0",
  "majorVersion": 1,
  "type": "reference-data",
  "channel": "stable",
  "compatibility": { "minMedplumVersion": "5.3.1" },
  "artifacts": {
    "data": { "bundles": ["./data/value-sets.json"] }
  }
}
```

{{< warning >}}

The `package` commands are in beta, and likely to change.

{{< /warning >}}

#### validate

Validates `manifest.json` without contacting a server. It checks the fields against the schema first, and reports any that are unknown, missing or of the wrong type. It then checks what they mean: semver shape, identifier uniqueness, a runtime for every bot, and every consumer-to-impl cross reference.

```bash
medplum package validate [packageDir]
```

`packageDir` defaults to the current directory.

##### optional flags for `package validate`

- `--existing-versions <versions>`
  - Comma-separated list of versions already published for this package
  - Any collision with the manifest's `version` is reported as an error

#### build

Compiles a manifest into the artifacts an install consumes: the install `Bundle` written into the customer project, and the impl `Bot` specs deployed into the package's implementation project. Validation runs first, so a build implies a `validate`.

```bash
medplum package build [packageDir]
```

Writes `install-bundle.json`, `impl-bots.json`, and `build-manifest.json` to the output directory.

##### optional flags for `package build`

- `-t, --target <target>`

  - Deployment target the manifest is compiled for
  - Choices are `local`, `staging`, and `production`
  - Defaults to `staging`

- `-o, --out <dir>`
  - Output directory
  - Defaults to `<packageDir>/dist/package/<target>`

#### publish

Publishes a package to a Medplum server: creates or reuses the implementation project, deploys the impl bots into it, uploads the install Bundle as a `Binary`, and registers an immutable `PackageRelease` in the catalog.

```bash
medplum package publish [packageDir] --apply
```

Publishing requires super-admin credentials. It runs as a dry run unless `--apply` is passed, because a real publish deploys bot code into a shared project and registers a release that cannot be rewritten afterward.

The publisher marks each implementation project it creates with a `marketplaceImplProject` system setting, which only a super admin can write, and reuses a project only when it carries both that marker and the package's impl-project identifier. It refuses a project that has the identifier but not the marker, a marked project that exports anything besides `Bot`, and a marked project that has any `ProjectMembership`.

##### optional flags for `package publish`

- `-t, --target <target>`

  - Deployment target the manifest is compiled for
  - Choices are `local`, `staging`, and `production`
  - Defaults to `staging`

- `--apply`

  - Perform server writes. Without it, the command validates and builds only.

- `--force`

  - Overwrite an already-published version instead of refusing
  - Recorded on the publish `AuditEvent`

- `--catalog-project <projectId>`
  - Project to publish the `Package`, `PackageRelease`, and `Binary` into

### Bulk

`bulk` includes commands for requesting bulk data export from a FHIR resource server. `bulk` also includes the functionality to import ndjson files generated by bulk data exports from other systems.

#### export

`bulk export` handles the request flows documented at https://build.fhir.org/ig/HL7/bulk-data/export.html and downloads all attachment files.

```bash
medplum bulk export [options]
```

##### optional flags for `bulk export`

- `-e, --export-level <exportLevel>`

  - Export level. Defaults to system level export.

    - "Group/:id" - Group of Patients
    - "Patient" - All Patients.

- `-t, --types <types>`

  - Resource types to export

- `-s, --since <since>`

  - Resources will be included in the response if their state has changed after the supplied time (e.g. if Resource.meta.lastUpdated is later than the supplied \_since time).

- `-d, --target-directory <targetDirectory>`

  - Target directory to save files from the bulk export operations.

#### import

`bulk import` imports ndjson files generated by bulk data exports. See [Building Migration Pipelines](/docs/migration/migration-pipelines#choosing-synchronous-or-asynchronous-processing) for result handling and rerun limitations.

```bash
medplum bulk import [options] <filename>
```

##### optional flags for `bulk import`

- `--num-resources-per-request <numResourcesPerRequest>`

  - number of resources to import per batch request. Defaults to 25.

- `-d, --target-directory <targetDirectory>`

  - Target directory of file to be imported.

### Generate Types

`generate-types` generates TypeScript definitions from FHIR StructureDefinitions, such as your own profiles. Input files can contain a single StructureDefinition, an array, or a Bundle, and StructureDefinitions must include a `snapshot`. See [TypeScript Types for Profiles](/docs/fhir-datastore/profiles#typescript-types-for-profiles) for details.

```bash
medplum generate-types [options] [files...]
```

For example:

```bash
medplum generate-types us-core-profiles.json --output-dir src/types/us-core
```

```bash
medplum generate-types --profile-url https://example.com/profiles/my-patient/1.0.0 --output-dir src/types/profiles
```

##### optional flags for `generate-types`

- `--profile-url <url>`

  - Canonical URL of a StructureDefinition to fetch from your Medplum server. Can be repeated to fetch multiple profiles. Uses the same authentication options as other commands.

- `-o, --output-dir <outputDir>`

  - Output directory for the generated `.d.ts` files. Defaults to the current directory.
