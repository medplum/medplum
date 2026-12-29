// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient } from '@medplum/core';
import { locationUtils } from '@medplum/core';
import type { Claim, ClaimResponse, Contract } from '@medplum/fhirtypes';

// Identifier system shared by the deployed Candid Health integration bots. The bots are looked up
// by identifier so nothing renders (or runs) in projects where they are not deployed.
export const CANDID_INTEGRATION_SYSTEM = 'https://medplum.com/integrations/candid-health';

// Bot that resolves a Candid Health claim portal URL. The URL itself lives in the bot's secrets,
// so it is never hardcoded here.
export const CANDID_CLAIM_URL_BOT_IDENTIFIER = {
  system: CANDID_INTEGRATION_SYSTEM,
  value: 'get-candid-claim-portal-url',
};

// Bot that pulls the latest encounter state from Candid and refreshes the ClaimResponse.
export const CANDID_GET_ENCOUNTER_BOT_IDENTIFIER = {
  system: CANDID_INTEGRATION_SYSTEM,
  value: 'get-encounter',
};

// Bot that searches the Candid Health payer directory.
export const CANDID_GET_PAYERS_BOT_IDENTIFIER = {
  system: CANDID_INTEGRATION_SYSTEM,
  value: 'candid-get-payers',
};

/**
 * Bot that registers a Practitioner or Organization as a Candid organization provider and stamps
 * the Candid provider ID back onto the resource.
 */
export const CANDID_CREATE_PROVIDER_BOT_IDENTIFIER = {
  system: CANDID_INTEGRATION_SYSTEM,
  value: 'candid-create-provider',
};

/**
 * Profile the medplum-ee candid-health package publishes for billing organizations (NPI, Tax ID, `prov` type,
 * complete address). Saving claims it so the server enforces those; an unresolvable profile is skipped.
 */
export const CANDID_BILLING_ORGANIZATION_PROFILE =
  'https://medplum.com/profiles/integrations/candid-health/StructureDefinition/candid-billing-organization';

/**
 * Companion profile for the practitioners claims are rendered by: it requires the NPI identifier
 * and the NUCC taxonomy code Candid needs on an individual provider.
 */
export const CANDID_PRACTITIONER_PROFILE =
  'https://medplum.com/profiles/integrations/candid-health/StructureDefinition/candid-practitioner';

/**
 * Bot that pushes a provider's current details to the Candid organization provider it is already
 * registered as; it resolves that provider by the identifier below.
 */
export const CANDID_EDIT_PROVIDER_BOT_IDENTIFIER = {
  system: CANDID_INTEGRATION_SYSTEM,
  value: 'candid-edit-provider',
};

/**
 * Bot that lists the organization providers registered in Candid, by NPI, as FHIR resources. It answers whether
 * Candid knows a provider now; the identifier below only records that a registration once succeeded here.
 */
export const CANDID_LIST_PROVIDERS_BOT_IDENTIFIER = {
  system: CANDID_INTEGRATION_SYSTEM,
  value: 'candid-list-providers',
};

/**
 * Bot that fetches a provider's Candid payer contracts as FHIR Contract resources. Contracts belong to the
 * contracting (billing) provider, so it is queried with that provider's Candid organization provider ID.
 */
export const CANDID_GET_CONTRACTS_BOT_IDENTIFIER = {
  system: CANDID_INTEGRATION_SYSTEM,
  value: 'candid-get-contracts',
};

/**
 * Bot that adds a practitioner to, or removes them from, the rendering providers of every pending and effective
 * Candid contract a billing organization holds. Both IDs are Candid organization provider IDs; the bot is
 * idempotent, so it is safe to run on every save.
 */
export const CANDID_LINK_RENDERING_PROVIDER_BOT_IDENTIFIER = {
  system: CANDID_INTEGRATION_SYSTEM,
  value: 'candid-link-rendering-provider',
};

/** Identifier the candid-get-contracts bot stamps on each Contract it maps from Candid. */
export const CANDID_CONTRACT_ID_SYSTEM = 'https://candidhealth.com/contract-id';

/**
 * Identifier the candid-create-provider bot writes onto the registered resource; its presence
 * means the provider exists in Candid.
 */
export const CANDID_ORGANIZATION_PROVIDER_ID_SYSTEM = 'https://candidhealth.com/organization-provider-id';

/**
 * Extensions candid-create-provider reads isBilling/isRendering from, since FHIR has no native field for them;
 * a resource carrying neither is rejected.
 */
export const CANDID_IS_BILLING_PROVIDER_EXTENSION =
  'https://candidhealth.com/fhir/StructureDefinition/is-billing-provider';
export const CANDID_IS_RENDERING_PROVIDER_EXTENSION =
  'https://candidhealth.com/fhir/StructureDefinition/is-rendering-provider';

// Identifier systems the Candid bots use to resolve a payer Organization back to the Candid
// directory (see medplum-ee payer-lookup.ts). The Candid UUID is the preferred, unambiguous key.
export const CANDID_PAYER_UUID_SYSTEM = 'https://www.joincandidhealth.com/payer-uuid';
export const CHC_PAYER_ID_SYSTEM = 'https://www.joincandidhealth.com/chc-payerid';
// Legacy system stamped by imports before the bot moved to Candid's payers.v4 API; kept only as
// a display fallback for previously imported payers.
export const CMS_PAYER_ID_SYSTEM = 'https://www.cms.gov/payer-id';

// Capability-specific payer ID systems stamped by the candid-get-payers bot (Candid payers.v4).
export const CANDID_ELIGIBILITY_PAYER_ID_SYSTEM = 'https://www.joincandidhealth.com/eligibility-payerid';
export const CANDID_REMITTANCE_PAYER_ID_SYSTEM = 'https://www.joincandidhealth.com/remittance-payerid';

// Coding system for Candid's payer category (e.g. MEDICARE, BCBS), stamped in Organization.type.
export const CANDID_PAYER_CATEGORY_SYSTEM = 'https://www.joincandidhealth.com/payer-category';

// Extensions carrying the best support state per capability across Candid's clearinghouses.
export const CANDID_ELIGIBILITY_SUPPORT_EXTENSION =
  'https://candidhealth.com/fhir/StructureDefinition/eligibility-support';
export const CANDID_PROFESSIONAL_CLAIMS_SUPPORT_EXTENSION =
  'https://candidhealth.com/fhir/StructureDefinition/professional-claims-support';
export const CANDID_REMITTANCE_SUPPORT_EXTENSION =
  'https://candidhealth.com/fhir/StructureDefinition/remittance-support';

// Identifier the send-to-candid bot writes onto the ClaimResponse; its presence marks the
// claim as a Candid claim.
export const CANDID_ENCOUNTER_ID_SYSTEM = 'https://candidhealth.com/encounter-id';

export function isCandidClaimResponse(claimResponse: ClaimResponse): boolean {
  return claimResponse.identifier?.some((id) => id.system === CANDID_ENCOUNTER_ID_SYSTEM) ?? false;
}

// Extension the get-encounter bot writes the source (Candid) claim status into.
export const SOURCE_CLAIM_STATUS_EXTENSION_URL = 'https://medplum.com/fhir/StructureDefinition/source-claim-status';

// System of the Candid claim status codes (e.g. `waiting_for_provider`, `finalized_paid`).
export const CANDID_CLAIM_STATUS_SYSTEM = 'https://candidhealth.com/claim-status';

// The submit operation writes the Candid encounter id onto both the Claim and its ClaimResponse.
export function getCandidEncounterId(resource: Claim | ClaimResponse): string | undefined {
  return resource.identifier?.find((id) => id.system === CANDID_ENCOUNTER_ID_SYSTEM)?.value;
}

export function getCandidClaimStatus(claimResponse: ClaimResponse): string | undefined {
  return claimResponse.extension
    ?.find((e) => e.url === SOURCE_CLAIM_STATUS_EXTENSION_URL)
    ?.valueCodeableConcept?.coding?.find((c) => c.system === CANDID_CLAIM_STATUS_SYSTEM)?.code;
}

/**
 * Executes the Candid `get-encounter` bot, which refreshes the stored ClaimResponse with the
 * latest claim state from Candid Health. The bot takes the Candid encounter ID as input, which
 * can come from either the Claim or its ClaimResponse (the submit operation writes it onto both).
 * No-op when the resource has no Candid encounter ID or the bot is not deployed in the project.
 *
 * @param medplum - The Medplum client.
 * @param resource - The Claim or ClaimResponse carrying the Candid encounter-id identifier.
 * @returns True when the bot ran, false otherwise.
 */
export async function refreshCandidClaimResponse(
  medplum: MedplumClient,
  resource: Claim | ClaimResponse
): Promise<boolean> {
  const encounterId = getCandidEncounterId(resource);
  if (!encounterId) {
    return false;
  }
  const bot = await medplum.searchOne('Bot', {
    identifier: `${CANDID_GET_ENCOUNTER_BOT_IDENTIFIER.system}|${CANDID_GET_ENCOUNTER_BOT_IDENTIFIER.value}`,
  });
  if (!bot?.id) {
    return false;
  }
  await medplum.executeBot(bot.id, { encounterId }, 'application/json');
  return true;
}

/**
 * Whether a Contract mapped by candid-get-contracts is in force: Candid marked it effective (FHIR `executed`) and
 * today falls within its applies window. Candid sends plain dates, so the comparison is on the user's local
 * calendar date rather than the UTC one.
 * @param contract - The Contract as returned by the candid-get-contracts bot.
 * @param today - The date to test against; defaults to now.
 * @returns True when the contract is executed and today is within its start/end dates.
 */
export function isContractInForce(contract: Contract, today: Date = new Date()): boolean {
  if (contract.status !== 'executed') {
    return false;
  }
  const start = contract.applies?.start?.slice(0, 10);
  if (!start) {
    return false;
  }
  const date = toLocalCalendarDate(today);
  const end = contract.applies?.end?.slice(0, 10);
  return start <= date && (!end || end >= date);
}

/**
 * Formats a date as `YYYY-MM-DD` in the local time zone, matching the plain calendar dates Candid sends.
 * @param date - The date to format.
 * @returns The local calendar date.
 */
export function toLocalCalendarDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * The payer names the contracts stand under, deduplicated in order of first appearance.
 * @param contracts - Contracts as returned by the candid-get-contracts bot.
 * @returns The distinct payer display names.
 */
export function getContractPayerNames(contracts: Contract[]): string[] {
  const names = contracts.map((contract) => contract.authority?.[0]?.display).filter((name): name is string => !!name);
  return Array.from(new Set(names));
}

/**
 * Opens a claim's page in Candid, using the bot that looks up its URL.
 * @param medplum - The Medplum client.
 * @param response - The claim's Candid ClaimResponse.
 */
export async function openCandidClaim(medplum: MedplumClient, response: ClaimResponse): Promise<void> {
  const bot = await medplum.searchOne('Bot', {
    identifier: `${CANDID_CLAIM_URL_BOT_IDENTIFIER.system}|${CANDID_CLAIM_URL_BOT_IDENTIFIER.value}`,
  });
  if (!bot?.id) {
    throw new Error('The Candid claim link bot is not deployed in this project');
  }
  const result = (await medplum.executeBot(bot.id, response, 'application/fhir+json')) as { url?: string };
  if (result?.url) {
    locationUtils.openInNewTab(result.url);
  }
}
