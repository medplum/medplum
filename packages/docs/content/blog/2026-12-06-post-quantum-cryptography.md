---
id: 2026-12-06-post-quantum-cryptography
slug: post-quantum-cryptography
title: 'Preparing for a Post-Quantum World'
description: "Medplum's 2027 cryptographic security roadmap and the implications for healthcare interoperability."
authors: cody
blog_tags: [security, compliance, interop, auth]
---

## TL;DR

Medplum has already enabled hybrid post-quantum TLS on our hosted platform. In alignment with recent announcements from Google, Cloudflare, and other major technology providers, we are accelerating our cryptographic modernization efforts throughout 2027.

**What's changing:**

- Phasing out TLS 1.2 and legacy cipher suites.
- Transitioning toward mandatory hybrid post-quantum TLS key establishment.
- Introducing post-quantum JWT signing and verification algorithms.
- Adopting post-quantum certificates as ecosystem support matures.

**How to prepare:**

- Ensure your applications and integrations support TLS 1.3.
- Upgrade to actively maintained language runtimes and cryptographic libraries with post-quantum support.
- Review authentication implementations for dependencies on specific JWT algorithms or key types.

There are no immediate breaking changes. Medplum will provide advance notice, technical requirements, and migration guidance before enforcing new requirements.

<!--more-->

## Why now?

On December 2, 2026, the [National Security Agency issued guidance](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/) urging owners, operators, and vendors of U.S. National Security Systems to accelerate their transition to post-quantum cryptography (PQC).

Although this guidance is not directed specifically at healthcare organizations, we believe the underlying security considerations are equally relevant to healthcare infrastructure.

The announcement was followed by accelerated migration commitments from major technology providers:

- [Cloudflare](https://blog.cloudflare.com/project-quantum-leap/) moved its target for completing its post-quantum migration from 2029 to 2027, including TLS, SSH, and JWT authentication.
- [OpenAI and Anthropic](https://openai.com/index/joint-statement-recent-advances-cryptography/) confirmed that they had found weaknesses in some widely used cryptography while testing unreleased AI models, and that they reported those findings to the U.S. government first. Both announced plans to accelerate their own migrations to the first half of 2027, with critical systems transitioning earlier.
- Amazon, Anthropic, Apple, Cloudflare, Google, Microsoft, OpenAI, and Oracle [jointly endorsed](https://www.anthropic.com/news/joint-statement-post-quantum-cryptography) the accelerated transition.

The [joint statement from ONCD, NSA, and CISA](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/article/4662453/joint-statement-from-oncd-nsa-and-cisa-on-recent-advances-in-cryptographic-and/) emphasizes that recent AI advances "do not present an immediate and widespread threat" to existing cryptography.

Nevertheless, advances in artificial intelligence and quantum computing are changing the assumptions that underpin long-term cryptographic security.

## Two different threats, two different timelines

The post-quantum transition affects two fundamental aspects of internet security: confidentiality and authentication.

|                           | Confidentiality                                  | Authentication                                            |
| ------------------------- | ------------------------------------------------ | --------------------------------------------------------- |
| Purpose                   | Protect information from disclosure              | Establish identity and trust                              |
| Classical algorithms      | ECDHE (X25519, P-256)                            | RSA, ECDSA, EdDSA                                         |
| Post-quantum alternatives | ML-KEM                                           | ML-DSA, SLH-DSA                                           |
| Primary risk              | Future decryption of previously captured traffic | Future impersonation and signature forgery                |
| Migration urgency         | **Now**: captured traffic is already at risk     | **Before practical attacks**: long coordination lead time |

### Confidentiality: harvest now, decrypt later

An adversary does not need a quantum computer today to benefit from one in the future. Encrypted network traffic can be collected and stored with the expectation that future cryptographic advances will make it possible to decrypt that traffic.

Healthcare is particularly exposed to this threat. Unlike passwords or credit card numbers, genetic information, diagnoses, and historical clinical records cannot simply be replaced when compromised.

The confidentiality requirements of healthcare data routinely extend decades beyond the useful lifespan of the software systems that process it.

This makes post-quantum TLS key establishment important today, regardless of when practical quantum attacks become possible.

### Authentication: a coordination problem

Digital signatures have a different risk profile.

Breaking a JWT signing algorithm in the future does not expose previously encrypted network traffic. A short-lived authentication token captured today will generally have expired long before such an attack becomes practical.

However, the cryptographic keys and trust relationships underlying those tokens often remain in use for years. If an attacker can break a trusted signing algorithm, they may be able to forge new credentials or impersonate legitimate applications.

The urgency comes from the time required to coordinate a migration across certificate authorities, identity providers, software libraries, healthcare standards, and regulatory programs.

## Transport security: HTTPS and TLS

Medplum has already enabled hybrid post-quantum TLS key establishment on our hosted platform.

Hybrid key establishment combines classical elliptic curve cryptography with post-quantum cryptography using mechanisms such as `X25519MLKEM768`. The combination is designed to remain secure if either underlying mechanism remains secure.

Compatible clients negotiate this protection automatically, without changes to the FHIR API or application-level protocols.

During 2027, we intend to:

1. Retire legacy TLS cipher suites and key exchange algorithms.
2. Phase out TLS 1.2 in favor of TLS 1.3.
3. Transition toward mandatory hybrid post-quantum key establishment.
4. Adopt post-quantum TLS certificates as production-ready support becomes available.

These steps are related. Hybrid ML-KEM key establishment is a TLS 1.3 capability, so retiring TLS 1.2 is a necessary step toward requiring post-quantum connections.

Our cryptographic modernization efforts will also address outbound connections, including webhooks, Subscriptions, and Bots communicating with customer and partner endpoints. Protecting healthcare data requires securing traffic in both directions. As with inbound connections, we will provide advance notice before enforcing new requirements on outbound connections.

A connection can already benefit from post-quantum key establishment while continuing to use a classical RSA or ECDSA certificate. A complete transition will eventually require changes to the public key infrastructure used to authenticate HTTPS servers.

Modern symmetric encryption and hashing algorithms do not require the same fundamental replacement. Established algorithms such as AES-256 and SHA-384 remain important components of post-quantum security architectures.

## Application security: JWTs

Medplum's hosted platform currently signs access tokens with RS256, and new signing keys in self-hosted deployments default to ES384. Both RSA and elliptic curve signatures are vulnerable to a sufficiently advanced quantum computer.

In May 2026, the IETF published [RFC 9964 — ML-DSA for JOSE and COSE](https://www.rfc-editor.org/rfc/rfc9964.html), establishing standardized post-quantum signing algorithms for JWTs.

Medplum intends to introduce support for these algorithms as part of our 2027 roadmap.

### The engineering implications

Post-quantum signatures are substantially larger than classical signatures.

| Signing algorithm    | Raw signature | Base64url-encoded signature |
| -------------------- | ------------- | --------------------------- |
| ES256                | 64 bytes      | 86 bytes                    |
| RS256 (2048-bit key) | 256 bytes     | 342 bytes                   |
| ML-DSA-44            | 2,420 bytes   | 3,227 bytes                 |
| ML-DSA-65            | 3,309 bytes   | 4,412 bytes                 |
| ML-DSA-87            | 4,627 bytes   | 6,170 bytes                 |

These figures represent only the signature portion of a JWT, excluding its header and payload.

Access tokens are usually sent in the `Authorization` header, and many servers and reverse proxies limit request headers to about 8 KB (for example, nginx's default `large_client_header_buffers`). An ML-DSA-87 signature alone uses most of that budget before the JWT header and payload are added. Applications that store tokens in browser cookies face a tighter limit of approximately 4 KB, which even the smallest ML-DSA signature nearly fills.

This also has implications for API gateways, logging, and bandwidth.

The transition provides an opportunity to reconsider where digitally signed tokens are necessary. OAuth 2.0 supports both self-contained and opaque access tokens, each with different security, performance, and architectural tradeoffs.

We will consider these tradeoffs alongside compatibility requirements for existing SDKs, applications, and integrations, including systems that independently validate Medplum-issued tokens.

## The healthcare interoperability challenge

Healthcare has an additional complication: specific cryptographic algorithms are embedded in interoperability standards and regulatory frameworks.

Federal healthcare interoperability initiatives, including CMS-0057-F and the ASTP/ONC Health IT Certification Program, reference standards that predate the standardization of post-quantum cryptography.

For example, the [SMART App Launch asymmetric client authentication specification](https://hl7.org/fhir/smart-app-launch/STU2.2/client-confidential-asymmetric.html) establishes the following requirements:

- Clients must support both `RS384` and `ES384`.
- Authorization servers must support at least one of those algorithms.

Both algorithms are quantum-vulnerable.

Similarly, [OpenID Connect Core](https://openid.net/specs/openid-connect-core-1_0.html#ServerMTI) generally requires OpenID Providers to support `RS256` for signing identity tokens.

These dependencies extend across healthcare interoperability infrastructure:

| Standard or initiative | Cryptographic dependency                      |
| ---------------------- | --------------------------------------------- |
| SMART on FHIR          | Asymmetric client authentication              |
| SMART Backend Services | System-to-system authentication               |
| OpenID Connect         | Identity token signatures                     |
| Da Vinci CRD           | CDS Hooks request authentication              |
| Da Vinci DTR           | SMART application authentication              |
| Da Vinci PAS           | System-to-system authorization                |
| UDAP / FAST Security   | Certificate-based trust and signed assertions |

The precise requirements vary by implementation guide, version, and regulatory program.

Many of these standards permit additional signing algorithms, allowing organizations to introduce post-quantum authentication while preserving existing interoperability. However, retiring classical algorithms entirely will require coordination across standards organizations, regulators, certification programs, and technology providers.

Medplum will maintain compatibility with applicable healthcare interoperability and regulatory requirements throughout this transition.

## Beyond post-quantum: cryptographic agility

On November 30, 2026, Anthropic [published theoretical research](https://github.com/anthropics/formal-math/tree/main/lattices) advancing the analysis of lattice-based cryptography, the mathematical foundation of ML-KEM and ML-DSA.

The research does not demonstrate a practical attack against either standardized algorithm. OpenAI and Anthropic have also clarified that this research is separate from the weaknesses described in their joint statement.

Nevertheless, the research illustrates an important principle: today's post-quantum algorithms may not be tomorrow's preferred algorithms.

This is one of the advantages of hybrid TLS key establishment. Combining classical and post-quantum cryptography reduces dependence on any single mathematical approach. If weaknesses emerge in one component, the other may continue to provide protection.

The ML-DSA algorithms standardized in RFC 9964, by contrast, are standalone post-quantum signatures rather than hybrid constructions. Hybrid digital signatures remain an area of ongoing standardization.

We believe organizations should invest in **cryptographic agility**: the ability to introduce, replace, and retire cryptographic algorithms without fundamentally redesigning their systems.

For Medplum, this includes:

- Supporting multiple standardized algorithms during transition periods.
- Binding cryptographic keys to their permitted algorithms.
- Enforcing explicit algorithm policies for individual applications and integration partners.
- Validating signatures against trusted configuration rather than relying on algorithm identifiers supplied in untrusted JWT headers.
- Improving cryptographic monitoring and key rotation capabilities.
- Maintaining flexibility to adopt alternative cryptographic approaches, including hash-based signatures such as SLH-DSA.

Simply adding support for post-quantum algorithms is not sufficient. An integration that continues to accept classical signatures after migrating to a post-quantum algorithm may remain vulnerable to attacks against the classical algorithm.

Successful migration requires the ability to retire weaker algorithms at the individual trust relationship level.

## Hosted and self-hosted Medplum

As an open-source healthcare developer platform, Medplum serves organizations using both our hosted infrastructure and self-hosted deployments.

For customers using Medplum's hosted platform, we manage the public-facing TLS configuration.

For self-hosted customers, TLS typically terminates at infrastructure operated by the customer, such as a load balancer, ingress controller, or reverse proxy. Enabling post-quantum TLS requires changes at that layer.

We encourage self-hosted customers to enable TLS 1.3 and hybrid ML-KEM key establishment at their public-facing endpoints, review cryptographic protections between infrastructure components, and monitor negotiated protocols and algorithms.

If you deploy with the [Medplum CDK](/docs/self-hosting/install-on-aws), set `loadBalancerSslPolicy` to a post-quantum ELB security policy such as `ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09`. The default `RECOMMENDED_TLS` policy does not enable post-quantum key establishment.

Our application-level cryptographic modernization efforts are intended to benefit both hosted and self-hosted Medplum deployments.

## Preparing your applications

Many widely used cryptographic libraries and language runtimes already support post-quantum TLS.

| Technology                | Post-quantum TLS readiness                                        |
| ------------------------- | ----------------------------------------------------------------- |
| OpenSSL 3.5+              | Hybrid ML-KEM key establishment enabled by default                |
| Go 1.24+                  | Hybrid ML-KEM key establishment enabled by default                |
| Node.js 24.5+             | Official builds include OpenSSL 3.5 with hybrid ML-KEM support    |
| Modern Chrome and Firefox | Hybrid post-quantum TLS support                                   |
| Python                    | Depends on the underlying OpenSSL version and configuration       |
| Java                      | Depends on the JDK version and TLS security provider              |
| .NET                      | Depends on the underlying operating system and TLS implementation |

These versions are compatibility reference points, not recommendations to install older or unsupported releases.

Customers should use actively maintained software versions and verify that their deployed applications actually negotiate post-quantum connections. Supporting a cryptographic algorithm does not necessarily mean that it is enabled or used.

Additional attention should be given to legacy healthcare integrations, enterprise proxies, and systems that have not recently updated their TLS implementations.

For authentication, customers should inventory systems that sign or verify JWTs, identify algorithm and key type dependencies, and review infrastructure limits that may affect larger cryptographic signatures.

## A call to action for healthcare standards organizations

Healthcare organizations are implementing a major new generation of interoperability infrastructure under CMS-0057-F and the ASTP/ONC HTI-4 final rule. At the same time, leading technology companies are accelerating plans to migrate away from the classical cryptography underlying many of those interoperability standards.

We believe the healthcare interoperability community should begin addressing this now.

We encourage HL7, ASTP/ONC, CMS, certification organizations, and other industry stakeholders to collaborate on:

- Incorporating standardized post-quantum signing algorithms into SMART on FHIR and related implementation guides.
- Establishing a migration path away from mandatory classical asymmetric algorithms.
- Updating interoperability testing and certification tools, including Inferno, to support post-quantum authentication.
- Providing regulatory guidance that enables early adoption without jeopardizing certification or compliance.
- Coordinating cryptographic modernization across payer, provider, and health information exchange infrastructure.

**Healthcare should not have to choose between regulatory compliance and modern cryptographic security.**

## Further reading

- [NSA — Immediate Transition to Post-Quantum Cryptography](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/)
- [ONCD, NSA, and CISA — Joint Statement on Recent Advances in Cryptographic and Cybersecurity Capabilities](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/article/4662453/joint-statement-from-oncd-nsa-and-cisa-on-recent-advances-in-cryptographic-and/)
- [Cloudflare — Project Quantum Leap](https://blog.cloudflare.com/project-quantum-leap/)
- [OpenAI and Anthropic — Joint Statement on Recent Advances in Cryptography](https://openai.com/index/joint-statement-recent-advances-cryptography/)
- [Industry Joint Statement on Post-Quantum Cryptography](https://www.anthropic.com/news/joint-statement-post-quantum-cryptography)
- [NIST — Post-Quantum Cryptography Project](https://csrc.nist.gov/projects/post-quantum-cryptography)
- [IETF — RFC 9964: ML-DSA for JOSE and COSE](https://www.rfc-editor.org/rfc/rfc9964.html)
- [HL7 — SMART App Launch: Asymmetric Client Authentication](https://hl7.org/fhir/smart-app-launch/STU2.2/client-confidential-asymmetric.html)
- [OpenSSL 3.5 — TLS Group Configuration](https://docs.openssl.org/3.5/man3/SSL_CTX_set1_curves/)
- [Go 1.24 — Release Notes](https://go.dev/doc/go1.24)
