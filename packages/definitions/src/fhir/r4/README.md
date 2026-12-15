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

New installations include these resources. For existing installations, follow the
[Super Admin guide](../../../../docs/content/docs/self-hosting/super-admin-guide.md#rebuild-resources).
The binding on AIKind is preferred, so validating these profiles does not require a terminology rebuild.

To refresh the two bundles, use each resource's canonical URL as its entry's `fullUrl`.
Keep the published snapshots and omit the narratives and differentials, as the server does when seeding definitions.
Keep the published `AIdeviceTypeVS.compose` and regenerate its full expansion from `AIdeviceTypeCS`,
omitting the generic `Artificial-Intelligence` code and preserving abstract flags. Medplum uses this expansion
for `$expand` and `$validate-code`. The expansion and the composition must describe the same codes.
