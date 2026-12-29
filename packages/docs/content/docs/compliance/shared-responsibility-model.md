---
id: shared-responsibility-model
title: Medplum Shared Responsibility Model
weight: 25
sidebar_label: Shared Responsibility Model
keywords:
  - shared responsibility
  - security
  - self-hosting
  - access policies
---

Medplum builds and maintains the security features of the platform. You configure those features for your project and secure the applications you build on Medplum.

For example, Medplum’s access policy engine checks requests against the policies you assign. You decide which records a caregiver can read, write the policy that grants that access, and assign it to the right users.

Who operates the platform depends on how you deploy Medplum.

## Deployment models

- **Medplum Cloud.** Medplum runs the platform on AWS, applies security patches, manages backups, and handles disaster recovery. You manage your project, users, credentials, data, and application code.
- **Self-hosted Enterprise.** You manage the same project settings as on Medplum Cloud and also operate the platform and its infrastructure, including the network, database, backups, and disaster recovery. Medplum provides software updates, security fixes, and enterprise support. You install the updates.
- **Self-hosted Community.** You operate and maintain your deployment using Medplum’s open-source software under the Apache 2.0 license. You track releases and apply fixes independently.

The [AWS Shared Responsibility Model](https://aws.amazon.com/compliance/shared-responsibility-model/) describes how AWS and Medplum divide responsibility for the infrastructure underlying Medplum Cloud.

## Who does what

The table compares Medplum Cloud and self-hosted Enterprise. In both cases, “you” means your organization, including your project administrators, developers, and operations team.

| Task                                                                                    | Medplum Cloud | Self-hosted Enterprise |
| --------------------------------------------------------------------------------------- | ------------- | ---------------------- |
| Operate the infrastructure, network, and TLS endpoints                                  | Medplum       | You                    |
| Configure database encryption, manage backups, and recover from outages                 | Medplum       | You                    |
| Investigate vulnerabilities and release fixes for Medplum software and its dependencies | Medplum       | Medplum                |
| Install platform updates and security patches                                           | Medplum       | You                    |
| Maintain the access policy engine                                                       | Medplum       | Medplum                |
| Write, assign, and review access policies                                               | You           | You                    |
| Maintain support for OAuth, multifactor authentication (MFA), and single sign-on (SSO)  | Medplum       | Medplum                |
| Manage user accounts, MFA enrollment, and SSO configuration                             | You           | You                    |
| Protect your client secrets, private keys, and tokens                                   | You           | You                    |
| Maintain the code that generates `AuditEvent` resources                                 | Medplum       | Medplum                |
| Monitor project activity and review audit logs                                          | You           | You                    |
| Configure and operate the isolated bot runtime                                          | Medplum       | You                    |
| Maintain your bot code, dependencies, and secrets                                       | You           | You                    |
| Maintain Medplum’s first-party bot code and dependencies                                | Medplum       | Medplum                |
| Decide who can invoke first-party bots in your project                                  | You           | You                    |
| Secure your subscription and webhook endpoints                                          | You           | You                    |
| Classify your data and decide where to store protected health information (PHI)         | You           | You                    |
| Manage vendor accounts and credentials for Medplum-managed integrations                 | Medplum       | Medplum                |
| Operate the local components of an integration, if any                                  | You           | You                    |
| Maintain the Medplum Agent software                                                     | Medplum       | Medplum                |
| Secure the Agent host and network, manage credentials, and install upgrades             | You           | You                    |
| Secure applications you build on Medplum                                                | You           | You                    |

## Security controls on Medplum Cloud

Medplum Cloud applies platform defaults to every project. Your project’s tier determines which additional controls Medplum enforces. Project administrators cannot disable controls that Medplum enforces.

| Tier        | What Medplum enforces                                                                                                               | What you configure                                                         |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Exploration | Platform defaults                                                                                                                   | All project settings. Use only data that contains no PHI.                  |
| Standard    | Platform defaults                                                                                                                   | MFA requirements, access policies, credential management, and audit review |
| Elevated    | Platform defaults and the additional controls specified for your project, such as mandatory MFA or sender-constrained access tokens | Remaining project settings and any reviews your team performs              |

A Business Associate Agreement (BAA) with Medplum is required before you use PHI on Medplum Cloud. Standard and Elevated projects have a BAA in place. Review your security settings before introducing PHI.

If you self-host, you control the deployment and enforce security settings in your environment. Your Enterprise agreement describes any additional requirements.

## Configuring your project

### Access policies

Medplum enforces the permissions defined in each `AccessPolicy`. You decide what each policy grants and who receives it.

Use Medplum’s example policies as starting points. Before deploying one, test it against your application’s access rules. For example, verify that a caregiver can read the records of a patient in their care and cannot read another patient’s records. Review assignments when relationships change.

### Authentication and client credentials

You configure SSO, decide when to require MFA, and manage enrollment and account removal. On Medplum Cloud, additional MFA requirements may apply to your project.

Medplum displays a client secret once, when you create it, and stores only a keyed hash (HMAC). You limit the client’s permissions, store the secret securely, and rotate it. Anyone with the secret and client ID can authenticate as that client using the secret.

Where supported, Medplum recommends key-based client authentication and sender-constrained tokens. These protect different steps in the OAuth flow.

- **Client authentication.** With `private_key_jwt` or mutual TLS (mTLS), the client proves it holds a private key when it requests a token.
- **Token use.** With DPoP or certificate-bound access tokens, the client also proves it holds the corresponding private key when it calls the API.

### Bots

When you configure a bot, check both **who can trigger it** and **whose permissions it uses**.

- A bot that runs as the invoking user works within that user’s permissions.
- A bot that runs under its own identity uses its own access policy. Review both direct invocations and events that trigger the bot through a `Subscription`. A user who can trigger the bot may be able to perform actions through it that they cannot perform directly.

For bots you build, you maintain the code, dependencies, and secrets and control outbound requests. For first-party bots such as Health Gorilla, DoseSpot, DAW, and eFax, Medplum maintains the code and dependencies and provides updates. You decide which projects and users can invoke those bots and protect any vendor credentials you supply.

### Subscriptions and webhooks

Medplum sends notifications to the endpoints you configure. You secure the receiving endpoints, verify signatures when signing is enabled, and handle notification payloads as PHI.

### Where to store PHI

Medplum treats FHIR resource content as PHI. Keep PHI out of resource IDs, URLs, query strings, project names, and client names.

### Integrations

The team that maintains a connector may differ from the team that manages the vendor account.

| Integration                                | Who maintains the connector? | Who manages the vendor relationship and credentials? |
| ------------------------------------------ | ---------------------------- | ---------------------------------------------------- |
| Medplum-managed integration                | Medplum                      | Medplum                                              |
| Medplum connector with your vendor account | Medplum                      | You                                                  |
| Integration you build                      | You                          | You                                                  |

If you self-host, you also operate the parts of the integration that run in your environment. See the integration addendum in your contract for details about the services Medplum manages and the applicable BAA.

### Medplum Agent

Medplum Agent connects to the Medplum server as a client. Medplum maintains the Agent software. You secure the machine that runs it, restrict network access to channels such as HL7 listeners, manage the Agent’s credentials, and install updates. This also applies when the Agent connects to Medplum Cloud.

### Self-hosted upgrades

Medplum recommends upgrading weekly. Review security releases as they become available and prioritize critical fixes. Older versions may contain known vulnerabilities. See the [Version Policy](/docs/compliance/versions) for release and support timelines.

## Scope

This guide describes how Medplum and your team manage security in practice. For the terms specific to your deployment, see your Master Services Agreement, Business Associate Agreement, and any integration addenda.

## Medplum Cloud architecture {#network-architecture}

The diagram shows the Medplum Cloud production environment: the entry points, the services behind them, and the Snowflake data sharing path to customer accounts.

![Medplum Cloud network architecture. User traffic over TLS 1.3 reaches api.medplum.com, storage.medplum.com and app.medplum.com, each behind AWS WAF. In the Medplum AWS account, a VPC holds an ELB in front of ECS web servers and background workers, backed by RDS PostgreSQL and ElastiCache Redis. Alongside it sit Lambda for event driven automation, CloudWatch for logs and metrics, S3 Tables for data warehouse source tables, and S3 for user content and static assets, each encrypted in transit and at rest. A separate Snowflake AWS account holds the Medplum Snowflake account, whose external tables are shared to per customer databases via secure data sharing.](/img/compliance/medplum-network-architecture.png)

*Medplum Cloud production architecture. Last reviewed December 29, 2026.*
