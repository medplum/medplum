# FHIR Definitions

Version 4.0.1

http://www.hl7.org/fhir/downloads.html

## AI Transparency on FHIR

The AI Transparency bundles use [HL7 AI Transparency STU 1](https://hl7.org/fhir/uv/aitransparency/1.0.0/package.tgz)
(`hl7.fhir.uv.aitransparency#1.0.0`, FHIR R4, CC0).

- `profiles-aitransparency.json` includes AI-Device, AI-InputPrompt and AI-Provenance.
  AI-Provenance also references AI-ModelCard. AI-Device uses the AIKind and modelCardDescription extensions.
- `valuesets-aitransparency.json` includes AIdeviceTypeCS, AIinputsCS and the AIdeviceTypeVS value set bound to AIKind.
- `v3-codesystems.json` includes AIAST under the existing provenance asserted-by parent
  (`_SECINTPRVABOBV`) in v3-ObservationValue, from `hl7.terminology.r4#7.5.0`.

New servers seed these resources automatically. Existing servers need the new StructureDefinitions for
profile validation. The AIKind binding is preferred, so profile validation does not require a terminology rebuild.

Before rebuilding, check for project or linked-project profiles with the same canonical URLs.
The validator sorts by version and date without giving project copies priority. Pin a distinct version
in `meta.profile` when needed. If two definitions share a URL and version but differ in content,
resolve that conflict first. A version pin cannot distinguish them.

| Purpose | Super Admin without sharding | Super admin API with sharding |
| --- | --- | --- |
| Profile validation | **Rebuild StructureDefinitions** | `POST /admin/super/structuredefinitions` |
| Optional AI terminology for `$lookup`, `$expand` and `$validate-code` | **Rebuild ValueSets** | `POST /admin/super/valuesets` |

With sharding enabled, use the API for each affected shard. Send `Prefer: respond-async` and
`Content-Type: application/json` with the body `{ "shardId": "<id>" }`. The buttons omit the required shard ID.

**The terminology rebuild replaces all base R4 value sets and code systems and can remove imported codes.**
Before rebuilding, make sure you can restore any imports into these systems. Reimport them after the rebuild.
Code systems outside the base R4 project are unaffected.

To refresh the two bundles, use each resource's canonical URL as its entry's `fullUrl`.
Keep the published snapshots and omit the narratives and differentials, as the server does when seeding definitions.
Keep the published `AIdeviceTypeVS.compose` and regenerate its full expansion from `AIdeviceTypeCS`,
omitting the generic `Artificial-Intelligence` code and preserving abstract flags. Medplum uses this expansion
for `$expand` and `$validate-code` because these operations do not apply `compose.exclude`.
