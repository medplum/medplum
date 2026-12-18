// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

import type {
  CodeableConcept,
  Medication,
  MedicationRequest,
  Organization,
  Parameters,
  ParametersParameter,
  Reference,
} from '@medplum/fhirtypes';
import { isResource } from './types';
import { getExtensionValue, getIdentifier, resolveId } from './utils';

/** Re-export common coding systems used with medication-order drug search. */
export { NDC, RXNORM } from './constants';

/**
 * Stable error when a bot response does not match {@link MedicationOrderResponse}.
 */
export const INVALID_MEDICATION_ORDER_RESPONSE = 'Invalid response from order medication bot';

/**
 * Stable error when a bot response is not a Medication array.
 */
export const INVALID_MEDICATION_SEARCH_RESPONSE = 'Invalid response from medication search bot';

/**
 * Stable error when an order-set widget-url response is missing `launchUrl`.
 */
export const INVALID_MEDICATION_ORDER_SET_RESPONSE = 'Invalid response from order-set bot';

/**
 * Canonical CodeSystem URL for `MedicationRequest.statusReason` values stamped
 * by Medplum-managed order flows when a draft MR has to be retired without a
 * confirmed vendor outcome.
 *
 * Downstream reconciliation (vendor webhook bots, audit reports) should match
 * `statusReason.coding[?(@.system==MEDICATION_REQUEST_STATUS_REASON_SYSTEM)]`
 * to recognize records that originated from this soft-delete path rather than
 * a clinician decision.
 */
export const MEDICATION_REQUEST_STATUS_REASON_SYSTEM =
  'https://medplum.com/fhir/CodeSystem/medication-request-status-reason';

/**
 * Code stamped on `MedicationRequest.statusReason` when an order-medication
 * operation never returned a verifiable response — the vendor side may have
 * created (and sent) the prescription, or it may have rejected the request, and
 * we cannot tell from the client. Used in place of a hard `DELETE` so the
 * record stays addressable for later reconciliation against vendor webhooks.
 */
export const MEDICATION_REQUEST_STATUS_REASON_RESPONSE_NOT_RECEIVED = 'response-not-received';

/**
 * Builds the `statusReason` CodeableConcept used when soft-deleting a draft
 * `MedicationRequest` whose vendor-side outcome is unknown (see
 * {@link MEDICATION_REQUEST_STATUS_REASON_RESPONSE_NOT_RECEIVED}).
 *
 * Paired with `status: 'unknown'` (a valid FHIR R4 MedicationRequest status),
 * this is the standard shape every order-medication caller should write when
 * `orderMedication(...)` throws after the draft MR has been created.
 *
 * @returns A `CodeableConcept` carrying our canonical system + code and a
 *   human-readable `text` summary.
 */
export function buildMedicationRequestResponseLostStatusReason(): CodeableConcept {
  return {
    coding: [
      {
        system: MEDICATION_REQUEST_STATUS_REASON_SYSTEM,
        code: MEDICATION_REQUEST_STATUS_REASON_RESPONSE_NOT_RECEIVED,
        display: 'Order-medication response not received',
      },
    ],
    text: 'The order-medication operation did not return a verifiable response; vendor-side state is unknown.',
  };
}

/**
 * Vendor-neutral drug line for {@link MedicationOrderRequest}.
 */
export interface MedicationOrderDrugInput {
  readonly ndc?: string;
  readonly rxNorm?: string;
  readonly routedMedId?: number;
  /**
   * Vendor formulation key, paired with {@link MedicationOrderDrugInput.routedMedId} to order a drug that
   * has no dose-level product to resolve an NDC from — OTC / topical /
   * wide-multi-strength generics for which the vendor's dose-format lookup
   * returns nothing. Supply {@link MedicationOrderDrugInput.drugName} alongside it, since there is no
   * catalog row to derive a name from.
   */
  readonly gcnSeqno?: number;
  /** Drug name, required for a {@link MedicationOrderDrugInput.gcnSeqno}-keyed line (no catalog row to name it). */
  readonly drugName?: string;
  /**
   * Dose text for a {@link MedicationOrderDrugInput.gcnSeqno}-keyed line, e.g. `"solution"`.
   *
   * Optional, and only worth sending when the caller holds dose text *separate*
   * from {@link MedicationOrderDrugInput.drugName} — a hand-entered form, say. Passing a full product
   * label duplicates it in the description the vendor renders. When omitted, the
   * vendor derives the dose from the formulation key or falls back to the sig.
   */
  readonly line1?: string;
  readonly quantity: number;
  readonly quantityQualifier?: string;
  readonly refill?: number;
  readonly drugOrder?: number;
  readonly sigLine3?: string;
  readonly useSubstitution?: boolean;
}

/**
 * Vendor-neutral input for an order-medication bot (matches the ScriptSure bot shape).
 */
export interface MedicationOrderRequest {
  readonly patientId: string;
  readonly medicationRequestId?: string;
  readonly combinationMed?: boolean;
  readonly drugs?: MedicationOrderDrugInput[];
  readonly compoundTitle?: string;
  readonly compoundQuantity?: number;
  readonly compoundQuantityQualifier?: string;
  readonly compoundSigs?: { readonly sigOrder: number; readonly line3: string; readonly drugId?: number }[];
  readonly conditionIds?: string[];
  readonly coverageId?: string;
  readonly payerOrganizationId?: string;
  readonly pharmacyOrganizationId?: string;
  readonly diagnoses?: { readonly icdId: string; readonly name: string }[];
  readonly pharmacyNcpdpId?: string;
  readonly pharmacyName?: string;
  readonly writtenDate?: string;
  readonly fillDate?: string;
  /** Days supply for ScriptSure pending order duration (used when no draft MR, e.g. compound). */
  readonly durationDays?: number;
  /** Notes to pharmacist (ScriptSure pending-order pharmacyNote); also stored on draft MR as `note`. */
  readonly pharmacyNote?: string;
  /** Free-text patient instructions (additional sig); maps to dosageInstruction[0].patientInstruction when using MR path. */
  readonly patientInstruction?: string;
  readonly appId?: string;
  /** Selected practice location for multi-practice deployments. */
  readonly organization?: Reference<Organization>;
}

/**
 * Vendor-neutral output from an order-medication bot.
 */
export interface MedicationOrderResponse {
  readonly orderId: number;
  /**
   * Vendor-side patient id (numeric in ScriptSure today; other vendors may use a different
   * shape). Kept as `number` for backwards compatibility with the ScriptSure bot output.
   */
  readonly vendorPatientId: number;
  readonly launchUrl: string;
  readonly medicationRequestId?: string;
  readonly pendingOrderStatus?: 'queued' | 'reused';
}

/**
 * Vendor-neutral input for an order-set widget-URL bot.
 *
 * One of `planDefinitionId` (Medplum reverse-lookup to the vendor's orderset id
 * via a cross-system identifier) or `vendorOrderSetId` (escape hatch when no
 * synced PD exists) is required. Bots reject input where both are set so the
 * intent is unambiguous on the wire.
 */
export interface MedicationOrderSetRequest {
  readonly patientId: string;
  readonly planDefinitionId?: string;
  /**
   * Vendor-side order-set id. Numeric in ScriptSure today; kept as
   * `number | string` so vendors with non-numeric ids can adopt the operation
   * without a wire-format change.
   */
  readonly vendorOrderSetId?: number | string;
  readonly appId?: string;
  /** Selected practice location for multi-practice deployments. */
  readonly organization?: Reference<Organization>;
}

/**
 * Vendor-neutral output from an order-set widget-URL bot.
 *
 * The bot itself does not create FHIR resources — it just resolves the vendor
 * ids and returns an iframe URL the prescriber loads to review/sign the whole
 * order set in one pass. Optional echoes (`vendorPatientId`, `vendorOrderSetId`,
 * `planDefinitionId`) are surfaced for diagnostics and audit logging.
 */
export interface MedicationOrderSetResponse {
  readonly launchUrl: string;
  readonly vendorPatientId?: number | string;
  readonly vendorOrderSetId?: number | string;
  readonly planDefinitionId?: string;
}

/**
 * Parameters for a drug search bot used by {@link MedicationOrderRequest} flows.
 */
export interface MedicationSearchParams {
  readonly term?: string;
  readonly ndc?: string;
  readonly rxNorm?: string;
  readonly routedMedId?: number;
  /**
   * Vendor formulation keys under {@link MedicationSearchParams.routedMedId}, from the name-search hit.
   * Only used when the drug has no dose-level products: each key is resolved to
   * its marketed strength so the caller still gets selectable formulations
   * instead of an empty result. Ignored otherwise.
   */
  readonly gcnSeqnos?: number[];
  readonly searchOtc?: boolean;
  readonly searchSupply?: boolean;
  readonly searchBrand?: boolean;
  readonly searchGeneric?: boolean;
  readonly includeCode?: boolean;
  /** When true, drug-search bot returns quantity qualifiers from GET /v3/prescription/quantityqualifier instead of Medication[]. */
  readonly quantityQualifiers?: boolean;
}

/**
 * Vendor-neutral mapping of the extension URLs / identifier systems used to read
 * pending medication-order state stamped on a `MedicationRequest`.
 */
export interface MedicationOrderExtensions {
  readonly pendingOrderIdSystem: string;
  readonly pendingOrderStatusUrl: string;
  /**
   * @deprecated Vendor bots no longer store the launch URL on the `MedicationRequest`: it
   * carries the prescriber's session token. Use the `launchUrl` returned by the order operation.
   */
  readonly iframeUrlExtension: string;
  /**
   * Identifier system for the vendor's per-prescription message id (SureScripts
   * `messageId` in ScriptSure). Stamped on a draft `MedicationRequest` by the
   * cart-checkout flow and used to reconcile the approval webhook back to the
   * draft. Optional so existing single-order consumers don't have to populate it.
   * Consumed by the paired `medplum-ee` cart-checkout / prescription-webhook bots.
   */
  readonly messageIdSystem?: string;
}

/**
 * Type guard: validates an order-medication bot response.
 * @param value - Unknown bot JSON payload.
 * @returns True when the value matches MedicationOrderResponse.
 */
export function isMedicationOrderResponse(value: unknown): value is MedicationOrderResponse {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.orderId === 'number' &&
    Number.isFinite(obj.orderId) &&
    typeof obj.vendorPatientId === 'number' &&
    Number.isFinite(obj.vendorPatientId) &&
    typeof obj.launchUrl === 'string' &&
    obj.launchUrl.length > 0
  );
}

/**
 * Type guard: validates an order-set widget-URL bot response.
 * @param value - Unknown bot JSON payload.
 * @returns True when the value matches {@link MedicationOrderSetResponse}.
 */
export function isMedicationOrderSetResponse(value: unknown): value is MedicationOrderSetResponse {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return typeof obj.launchUrl === 'string' && obj.launchUrl.length > 0;
}

/**
 * Type guard: validates an array of Medication resources (drug search bot output).
 *
 * Walks every entry rather than spot-checking the first so a tuple-shaped
 * payload like `[Medication, MedicationRequest]` is rejected (see PR
 * [#8999](https://github.com/medplum/medplum/pull/8999#discussion_r3276251617)).
 *
 * @param value - Unknown bot JSON payload.
 * @returns True when the value is an array (possibly empty) where every entry
 *   passes `isResource<Medication>`.
 */
export function isMedicationArray(value: unknown): value is Medication[] {
  if (!Array.isArray(value)) {
    return false;
  }
  return value.every((entry) => isResource<Medication>(entry, 'Medication'));
}

/**
 * Reads the pending medication-order id from MedicationRequest identifiers.
 * @param medicationRequest - Draft or active MR carrying vendor identifiers.
 * @param ext - Vendor extension URL and identifier system configuration.
 * @returns The pending order id string, if present.
 */
export function getPendingMedicationOrderId(
  medicationRequest: MedicationRequest,
  ext: MedicationOrderExtensions
): string | undefined {
  return getIdentifier(medicationRequest, ext.pendingOrderIdSystem);
}

/**
 * Reads the pending medication-order status code from MedicationRequest extensions.
 * @param medicationRequest - MR to read.
 * @param ext - Vendor extension URL configuration.
 * @returns The status code (e.g. queued), if present.
 */
export function getPendingMedicationOrderStatus(
  medicationRequest: MedicationRequest,
  ext: MedicationOrderExtensions
): string | undefined {
  const v = getExtensionValue(medicationRequest, ext.pendingOrderStatusUrl);
  return typeof v === 'string' ? v : undefined;
}

/**
 * Reads the medication-order iframe launch URL from MedicationRequest extensions.
 * @param medicationRequest - MR to read.
 * @param ext - Vendor extension URL configuration.
 * @returns The launch URL, if present.
 * @deprecated Only finds URLs stored by older vendor bots, whose session token may still be
 * live. Use the `launchUrl` returned by the order operation instead.
 */
export function getMedicationOrderIframeUrl(
  medicationRequest: MedicationRequest,
  ext: MedicationOrderExtensions
): string | undefined {
  const v = getExtensionValue(medicationRequest, ext.iframeUrlExtension);
  return typeof v === 'string' ? v : undefined;
}

// ============================================================================
// Custom FHIR operation ↔ Parameters serialization
//
// The vendor-neutral drug-search / order-medication custom FHIR operations
// (e.g. POST /fhir/R4/MedicationRequest/$order-medication) accept a `Parameters`
// resource on the wire. These helpers convert between the runtime TS shapes
// and that envelope so `useMedicationOrder` doesn't need to know the encoding
// rules.
// ============================================================================

/**
 * Builds a typed `ParametersParameter` entry. Use only when `value` is defined;
 * `undefined` should be filtered out upstream so optional fields don't leak as
 * empty `valueXxx` keys.
 *
 * @param name - Parameter name (matches `OperationDefinition.parameter[].name`).
 * @param key - The `valueXxx` key (e.g. `valueString`, `valueInteger`).
 * @param value - The runtime JS value to place under `valueXxx`.
 * @returns A `ParametersParameter` ready to push into `Parameters.parameter`.
 */
function param(name: string, key: string, value: unknown): ParametersParameter {
  return { name, [key]: value };
}

/**
 * Returns the inner `valueXxx` (or `resource`, or parsed `part`) for a single
 * `ParametersParameter` entry. Matches the unwrap rules used by the server's
 * `buildOutputParameters` round-trip and by the bot-side `parseInput` helper.
 *
 * @param p - The parameter entry to read.
 * @returns The unwrapped JS value, or `undefined` when none is present.
 */
function readParameterValue(p: ParametersParameter): unknown {
  if (p.resource !== undefined) {
    return p.resource;
  }
  if (p.part?.length) {
    return p.part;
  }
  for (const key of Object.keys(p)) {
    if (key.startsWith('value')) {
      return (p as unknown as Record<string, unknown>)[key];
    }
  }
  return undefined;
}

/**
 * Encodes a {@link MedicationSearchParams} as a FHIR `Parameters` body for the
 * vendor-neutral `$drug-search` (and `$drug-quantity-qualifiers`) custom
 * operations. Optional fields are omitted entirely so the wire payload stays
 * minimal and mirrors the legacy `executeBot` plain-JSON shape that the bot's
 * `parseInput` helper would otherwise have to coerce.
 *
 * @param params - Drug search parameters (vendor-neutral subset).
 * @returns A `Parameters` resource ready to POST.
 */
export function medicationSearchParamsToParameters(params: MedicationSearchParams): Parameters {
  const parameter: ParametersParameter[] = [];
  if (params.term !== undefined) {
    parameter.push(param('term', 'valueString', params.term));
  }
  if (params.ndc !== undefined) {
    parameter.push(param('ndc', 'valueString', params.ndc));
  }
  if (params.rxNorm !== undefined) {
    parameter.push(param('rxNorm', 'valueString', params.rxNorm));
  }
  if (params.routedMedId !== undefined) {
    parameter.push(param('routedMedId', 'valueInteger', params.routedMedId));
  }
  for (const gcnSeqno of params.gcnSeqnos ?? []) {
    parameter.push(param('gcnSeqnos', 'valueInteger', gcnSeqno));
  }
  if (params.searchOtc !== undefined) {
    parameter.push(param('searchOtc', 'valueBoolean', params.searchOtc));
  }
  if (params.searchSupply !== undefined) {
    parameter.push(param('searchSupply', 'valueBoolean', params.searchSupply));
  }
  if (params.searchBrand !== undefined) {
    parameter.push(param('searchBrand', 'valueBoolean', params.searchBrand));
  }
  if (params.searchGeneric !== undefined) {
    parameter.push(param('searchGeneric', 'valueBoolean', params.searchGeneric));
  }
  if (params.includeCode !== undefined) {
    parameter.push(param('includeCode', 'valueBoolean', params.includeCode));
  }
  if (params.quantityQualifiers !== undefined) {
    parameter.push(param('quantityQualifiers', 'valueBoolean', params.quantityQualifiers));
  }
  return { resourceType: 'Parameters', parameter };
}

/**
 * Encodes a single {@link MedicationOrderDrugInput} as a `ParametersParameter`
 * (named entry containing nested `part:` for the drug fields). Used by
 * {@link medicationOrderRequestToParameters}; each drug line becomes a
 * separate top-level `drugs` entry so the OperationDefinition's
 * `max: '*'` cardinality serializes correctly.
 *
 * @param name - The outer parameter name (`drugs` for the primary list).
 * @param drug - A single drug line.
 * @returns A `ParametersParameter` with `part:` for each defined field.
 */
function drugLineToParameter(name: string, drug: MedicationOrderDrugInput): ParametersParameter {
  const part: ParametersParameter[] = [];
  if (drug.ndc !== undefined) {
    part.push(param('ndc', 'valueString', drug.ndc));
  }
  if (drug.rxNorm !== undefined) {
    part.push(param('rxNorm', 'valueString', drug.rxNorm));
  }
  if (drug.routedMedId !== undefined) {
    part.push(param('routedMedId', 'valueInteger', drug.routedMedId));
  }
  if (drug.gcnSeqno !== undefined) {
    part.push(param('gcnSeqno', 'valueInteger', drug.gcnSeqno));
  }
  if (drug.drugName !== undefined) {
    part.push(param('drugName', 'valueString', drug.drugName));
  }
  if (drug.line1 !== undefined) {
    part.push(param('line1', 'valueString', drug.line1));
  }
  part.push(param('quantity', 'valueDecimal', drug.quantity));
  if (drug.quantityQualifier !== undefined) {
    part.push(param('quantityQualifier', 'valueString', drug.quantityQualifier));
  }
  if (drug.refill !== undefined) {
    part.push(param('refill', 'valueInteger', drug.refill));
  }
  if (drug.drugOrder !== undefined) {
    part.push(param('drugOrder', 'valueInteger', drug.drugOrder));
  }
  if (drug.sigLine3 !== undefined) {
    part.push(param('sigLine3', 'valueString', drug.sigLine3));
  }
  if (drug.useSubstitution !== undefined) {
    part.push(param('useSubstitution', 'valueBoolean', drug.useSubstitution));
  }
  return { name, part };
}

/**
 * Encodes a {@link MedicationOrderRequest} as a FHIR `Parameters` body for the
 * vendor-neutral `$order-medication` custom operation.
 *
 * Nested arrays (`drugs`, `compoundSigs`, `diagnoses`) are emitted as one
 * `parameter` entry per element so the OperationDefinition's `max: '*'`
 * cardinality round-trips; primitive arrays (`conditionIds`) likewise emit
 * one entry per id. Optional fields are omitted entirely.
 *
 * @param req - The order-medication request (vendor-neutral).
 * @returns A `Parameters` resource ready to POST.
 */
export function medicationOrderRequestToParameters(req: MedicationOrderRequest): Parameters {
  const parameter: ParametersParameter[] = [];

  parameter.push(param('patientId', 'valueId', req.patientId));
  if (req.medicationRequestId !== undefined) {
    parameter.push(param('medicationRequestId', 'valueId', req.medicationRequestId));
  }
  if (req.combinationMed !== undefined) {
    parameter.push(param('combinationMed', 'valueBoolean', req.combinationMed));
  }
  if (req.drugs) {
    for (const d of req.drugs) {
      parameter.push(drugLineToParameter('drugs', d));
    }
  }
  if (req.compoundTitle !== undefined) {
    parameter.push(param('compoundTitle', 'valueString', req.compoundTitle));
  }
  if (req.compoundQuantity !== undefined) {
    parameter.push(param('compoundQuantity', 'valueDecimal', req.compoundQuantity));
  }
  if (req.compoundQuantityQualifier !== undefined) {
    parameter.push(param('compoundQuantityQualifier', 'valueString', req.compoundQuantityQualifier));
  }
  if (req.compoundSigs) {
    for (const sig of req.compoundSigs) {
      const part: ParametersParameter[] = [
        param('sigOrder', 'valueInteger', sig.sigOrder),
        param('line3', 'valueString', sig.line3),
      ];
      if (sig.drugId !== undefined) {
        part.push(param('drugId', 'valueInteger', sig.drugId));
      }
      parameter.push({ name: 'compoundSigs', part });
    }
  }
  if (req.conditionIds) {
    for (const id of req.conditionIds) {
      parameter.push(param('conditionIds', 'valueId', id));
    }
  }
  if (req.coverageId !== undefined) {
    parameter.push(param('coverageId', 'valueId', req.coverageId));
  }
  if (req.payerOrganizationId !== undefined) {
    parameter.push(param('payerOrganizationId', 'valueId', req.payerOrganizationId));
  }
  if (req.pharmacyOrganizationId !== undefined) {
    parameter.push(param('pharmacyOrganizationId', 'valueId', req.pharmacyOrganizationId));
  }
  if (req.diagnoses) {
    for (const dx of req.diagnoses) {
      parameter.push({
        name: 'diagnoses',
        part: [param('icdId', 'valueString', dx.icdId), param('name', 'valueString', dx.name)],
      });
    }
  }
  if (req.pharmacyNcpdpId !== undefined) {
    parameter.push(param('pharmacyNcpdpId', 'valueString', req.pharmacyNcpdpId));
  }
  if (req.pharmacyName !== undefined) {
    parameter.push(param('pharmacyName', 'valueString', req.pharmacyName));
  }
  if (req.writtenDate !== undefined) {
    parameter.push(param('writtenDate', 'valueDate', req.writtenDate));
  }
  if (req.fillDate !== undefined) {
    parameter.push(param('fillDate', 'valueDate', req.fillDate));
  }
  if (req.durationDays !== undefined) {
    parameter.push(param('durationDays', 'valueInteger', req.durationDays));
  }
  if (req.pharmacyNote !== undefined) {
    parameter.push(param('pharmacyNote', 'valueString', req.pharmacyNote));
  }
  if (req.patientInstruction !== undefined) {
    parameter.push(param('patientInstruction', 'valueString', req.patientInstruction));
  }
  if (req.appId !== undefined) {
    parameter.push(param('appId', 'valueString', req.appId));
  }
  const organizationId = resolveId(req.organization);
  if (organizationId !== undefined) {
    parameter.push(param('organizationId', 'valueString', organizationId));
  }

  return { resourceType: 'Parameters', parameter };
}

/**
 * Decodes the `Parameters` response from the `$order-medication` custom
 * operation into a typed {@link MedicationOrderResponse}. Throws
 * `INVALID_MEDICATION_ORDER_RESPONSE` when required fields are missing.
 *
 * @param params - The `Parameters` resource returned by the operation.
 * @returns A vendor-neutral {@link MedicationOrderResponse}.
 */
export function parametersToMedicationOrderResponse(params: Parameters): MedicationOrderResponse {
  const map: Record<string, unknown> = {};
  for (const p of params.parameter ?? []) {
    if (p.name) {
      map[p.name] = readParameterValue(p);
    }
  }
  const candidate = {
    orderId: typeof map.orderId === 'number' ? map.orderId : Number.NaN,
    vendorPatientId: typeof map.vendorPatientId === 'number' ? map.vendorPatientId : Number.NaN,
    launchUrl: typeof map.launchUrl === 'string' ? map.launchUrl : '',
    medicationRequestId: typeof map.medicationRequestId === 'string' ? map.medicationRequestId : undefined,
    pendingOrderStatus:
      map.pendingOrderStatus === 'queued' || map.pendingOrderStatus === 'reused' ? map.pendingOrderStatus : undefined,
  };
  if (!isMedicationOrderResponse(candidate)) {
    throw new Error(INVALID_MEDICATION_ORDER_RESPONSE);
  }
  return candidate;
}

/**
 * Encodes a {@link MedicationOrderSetRequest} as a FHIR `Parameters` body for
 * the vendor-neutral `$order-set-url` custom operation
 * (`POST /fhir/R4/PlanDefinition/$order-set-url`). Optional fields are omitted
 * entirely so the wire payload mirrors the legacy `executeBot` plain-JSON
 * shape the bot's `parseInput` helper would otherwise have to coerce.
 *
 * `vendorOrderSetId` is encoded as `valueInteger` when numeric and
 * `valueString` otherwise — keeping the operation usable by future vendors
 * whose order-set ids are not numeric.
 *
 * @param req - Order-set request (vendor-neutral).
 * @returns A `Parameters` resource ready to POST.
 */
export function medicationOrderSetRequestToParameters(req: MedicationOrderSetRequest): Parameters {
  const parameter: ParametersParameter[] = [];
  parameter.push(param('patientId', 'valueId', req.patientId));
  if (req.planDefinitionId !== undefined) {
    parameter.push(param('planDefinitionId', 'valueId', req.planDefinitionId));
  }
  if (req.vendorOrderSetId !== undefined) {
    if (typeof req.vendorOrderSetId === 'number') {
      parameter.push(param('vendorOrderSetId', 'valueInteger', req.vendorOrderSetId));
    } else {
      parameter.push(param('vendorOrderSetId', 'valueString', req.vendorOrderSetId));
    }
  }
  if (req.appId !== undefined) {
    parameter.push(param('appId', 'valueString', req.appId));
  }
  const organizationId = resolveId(req.organization);
  if (organizationId !== undefined) {
    parameter.push(param('organizationId', 'valueString', organizationId));
  }
  return { resourceType: 'Parameters', parameter };
}

/**
 * Decodes the `Parameters` response from the `$order-set-url` custom operation
 * into a typed {@link MedicationOrderSetResponse}. Throws
 * `INVALID_MEDICATION_ORDER_SET_RESPONSE` when `launchUrl` is missing or empty.
 *
 * Echoed vendor ids (`vendorPatientId`, `vendorOrderSetId`) are preserved as
 * the wire type — `number` when sent as `valueInteger`, `string` when sent as
 * `valueString` — so downstream code can read either without conversion.
 *
 * @param params - The `Parameters` resource returned by the operation.
 * @returns A vendor-neutral {@link MedicationOrderSetResponse}.
 */
export function parametersToMedicationOrderSetResponse(params: Parameters): MedicationOrderSetResponse {
  const map: Record<string, unknown> = {};
  for (const p of params.parameter ?? []) {
    if (p.name) {
      map[p.name] = readParameterValue(p);
    }
  }
  const candidate: MedicationOrderSetResponse = {
    launchUrl: typeof map.launchUrl === 'string' ? map.launchUrl : '',
    vendorPatientId:
      typeof map.vendorPatientId === 'number' || typeof map.vendorPatientId === 'string'
        ? map.vendorPatientId
        : undefined,
    vendorOrderSetId:
      typeof map.vendorOrderSetId === 'number' || typeof map.vendorOrderSetId === 'string'
        ? map.vendorOrderSetId
        : undefined,
    planDefinitionId: typeof map.planDefinitionId === 'string' ? map.planDefinitionId : undefined,
  };
  if (!isMedicationOrderSetResponse(candidate)) {
    throw new Error(INVALID_MEDICATION_ORDER_SET_RESPONSE);
  }
  return candidate;
}

// ============================================================================
// Cart checkout (multi-medication → single Approve Queue widget)
// ============================================================================

/**
 * Stable error when a checkout-medications bot response does not match
 * {@link MedicationCheckoutResponse}.
 */
export const INVALID_MEDICATION_CHECKOUT_RESPONSE = 'Invalid response from checkout-medications bot';

/**
 * Per-line outcome from a cart checkout. A single bad line is reported here as
 * `failed` rather than rolling back the lines that already queued.
 */
export interface MedicationCheckoutItemResult {
  readonly medicationRequestId: string;
  /**
   * Vendor per-line reference returned at checkout, for diagnostics/audit. The
   * concrete meaning is vendor-specific: a cart-item id for cart-based vendors
   * (ScriptSure MedCart `rxId`) or a per-prescription id for queue-based ones.
   * Optional because the vendor may not mint one at add time. On a `failed`
   * item it names the draft's out-of-date line, still in the vendor's cart, so
   * the approval widget shows the draft's previous version.
   */
  readonly vendorLineId?: string;
  readonly status: 'queued' | 'failed';
  /**
   * True when the line was **not** added because the same drug was already in
   * the vendor's cart (the vendor-recommended duplicate check matched). Reported
   * as `status: 'queued'` with this flag set so the caller can surface it.
   */
  readonly duplicate?: boolean;
  /**
   * True when the draft changed after an earlier checkout staged it, so its old
   * line was taken out of the vendor's cart and the draft was staged again.
   * Only set on `status: 'queued'` items. `vendorLineId` is then the new line;
   * with `duplicate` also set, the drug is already on another line, no line was
   * added for this draft and `vendorLineId` is absent.
   */
  readonly replaced?: boolean;
  readonly error?: string;
}

/**
 * Vendor-neutral input for a cart-checkout bot: submit a set of draft
 * `MedicationRequest`s (the cart) to the vendor's electronic approval queue.
 */
export interface MedicationCheckoutRequest {
  readonly patientId: string;
  readonly medicationRequestIds: string[];
  readonly appId?: string;
  /** Selected practice location; omit for single-practice prescribers. */
  readonly organization?: Reference<Organization>;
  /**
   * Show only this request's lines in the approval widget. Other lines staged
   * from drafts are taken out of the vendor cart first and their drafts are
   * kept for a later checkout. Omit for the default whole-cart behavior;
   * `false` is the same as omitting it.
   */
  readonly exclusive?: boolean;
}

/**
 * One line an exclusive checkout took out of the vendor cart, keeping its
 * draft. `failed` means the line is still in the cart (see `error`).
 */
export interface MedicationCheckoutUnstagedItem {
  readonly medicationRequestId?: string;
  /** Vendor line id, when the vendor reported one. */
  readonly vendorLineId?: string;
  readonly status: 'unstaged' | 'failed';
  readonly error?: string;
}

/**
 * One line an exclusive checkout left in the vendor cart, so the approval
 * widget still shows it.
 * - `vendor-only`: no draft of this patient staged the line.
 * - `locked`: the vendor reports the cart as in use by another user, so nothing was removed.
 * - `concurrent`: someone else added the line while the checkout ran.
 * - `other`: a reason this client version does not recognize.
 */
export interface MedicationCheckoutRetainedItem {
  readonly reason: 'vendor-only' | 'locked' | 'concurrent' | 'other';
  readonly vendorLineId?: string;
  readonly medicationRequestId?: string;
  /** Vendor-supplied display text; render as plain text. */
  readonly drugName?: string;
  /** Vendor-supplied display name of whoever staged the line; render as plain text. */
  readonly createdBy?: string;
}

/**
 * Vendor-neutral output from a cart-checkout bot: a single embeddable approval
 * widget URL (the vendor's batch sign-off surface) plus per-line results.
 */
export interface MedicationCheckoutResponse {
  readonly approvalUrl: string;
  /** Vendor-side patient id (numeric in ScriptSure today). */
  readonly vendorPatientId: number;
  readonly items: MedicationCheckoutItemResult[];
  /**
   * Set only for `exclusive` requests: true when the approval widget shows
   * exactly this request's lines. When false, see `retainedItems` and failed
   * `unstagedItems` for what else the prescriber will see. Absent when the
   * deployed bot predates the option (it ignores the input), so treat absent as
   * false.
   */
  readonly exclusive?: boolean;
  /** Exclusive requests only. */
  readonly unstagedItems?: MedicationCheckoutUnstagedItem[];
  /** Exclusive requests only. */
  readonly retainedItems?: MedicationCheckoutRetainedItem[];
}

/**
 * Type guard: validates a checkout-medications bot response.
 * @param value - Unknown bot JSON payload.
 * @returns True when the value matches {@link MedicationCheckoutResponse}.
 */
export function isMedicationCheckoutResponse(value: unknown): value is MedicationCheckoutResponse {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.approvalUrl === 'string' &&
    obj.approvalUrl.length > 0 &&
    typeof obj.vendorPatientId === 'number' &&
    Number.isFinite(obj.vendorPatientId) &&
    Array.isArray(obj.items)
  );
}

/**
 * Encodes a {@link MedicationCheckoutRequest} as a FHIR `Parameters` body for
 * the vendor-neutral `$checkout-medications` custom operation
 * (`POST /fhir/R4/MedicationRequest/$checkout-medications`).
 *
 * `medicationRequestIds` is emitted as one `parameter` entry per id so the
 * OperationDefinition's `max: '*'` cardinality round-trips. Optional fields are
 * omitted entirely.
 *
 * @param req - Cart checkout request (vendor-neutral).
 * @returns A `Parameters` resource ready to POST.
 */
export function medicationCheckoutRequestToParameters(req: MedicationCheckoutRequest): Parameters {
  const parameter: ParametersParameter[] = [];
  parameter.push(param('patientId', 'valueId', req.patientId));
  for (const id of req.medicationRequestIds) {
    parameter.push(param('medicationRequestIds', 'valueId', id));
  }
  if (req.appId !== undefined) {
    parameter.push(param('appId', 'valueString', req.appId));
  }
  const organizationId = resolveId(req.organization);
  if (organizationId !== undefined) {
    parameter.push(param('organizationId', 'valueString', organizationId));
  }
  if (req.exclusive !== undefined) {
    parameter.push(param('exclusive', 'valueBoolean', req.exclusive));
  }
  return { resourceType: 'Parameters', parameter };
}

/**
 * Parses a single repeating `items` out-parameter (its nested `part:`) into a
 * {@link MedicationCheckoutItemResult}. Returns `undefined` when the required
 * `medicationRequestId` / `status` fields are missing or malformed.
 *
 * @param part - The `part` array of one `items` parameter entry.
 * @returns The parsed item result, or `undefined`.
 */
function checkoutItemFromPart(part: ParametersParameter[] | undefined): MedicationCheckoutItemResult | undefined {
  if (!part?.length) {
    return undefined;
  }
  const map: Record<string, unknown> = {};
  for (const p of part) {
    if (p.name) {
      map[p.name] = readParameterValue(p);
    }
  }
  const medicationRequestId = typeof map.medicationRequestId === 'string' ? map.medicationRequestId : '';
  const status = map.status === 'queued' || map.status === 'failed' ? map.status : undefined;
  if (!medicationRequestId || !status) {
    return undefined;
  }
  return {
    medicationRequestId,
    status,
    vendorLineId: typeof map.vendorLineId === 'string' ? map.vendorLineId : undefined,
    duplicate: map.duplicate === true ? true : undefined,
    replaced: map.replaced === true ? true : undefined,
    error: typeof map.error === 'string' ? map.error : undefined,
  };
}

/**
 * Parses one repeating `unstagedItems` out-parameter. Returns `undefined` when
 * the `status` is missing or unknown.
 *
 * @param part - The `part` array of one `unstagedItems` parameter entry.
 * @returns The parsed unstaged line, or `undefined`.
 */
function unstagedItemFromPart(part: ParametersParameter[] | undefined): MedicationCheckoutUnstagedItem | undefined {
  const map: Record<string, unknown> = {};
  for (const p of part ?? []) {
    if (p.name) {
      map[p.name] = readParameterValue(p);
    }
  }
  const status = map.status === 'unstaged' || map.status === 'failed' ? map.status : undefined;
  if (!status) {
    return undefined;
  }
  const str = (key: string): string | undefined => (typeof map[key] === 'string' ? map[key] : undefined);
  return {
    medicationRequestId: str('medicationRequestId'),
    vendorLineId: str('vendorLineId'),
    status,
    error: str('error'),
  };
}

/**
 * Parses one repeating `retainedItems` out-parameter. Never drops an entry:
 * each one is a line still in the widget, so an unknown or missing `reason`
 * becomes `other`.
 *
 * @param part - The `part` array of one `retainedItems` parameter entry.
 * @returns The parsed retained line.
 */
function retainedItemFromPart(part: ParametersParameter[] | undefined): MedicationCheckoutRetainedItem {
  const map: Record<string, unknown> = {};
  for (const p of part ?? []) {
    if (p.name) {
      map[p.name] = readParameterValue(p);
    }
  }
  const reason =
    map.reason === 'vendor-only' || map.reason === 'locked' || map.reason === 'concurrent' ? map.reason : 'other';
  const str = (key: string): string | undefined => (typeof map[key] === 'string' ? map[key] : undefined);
  return {
    reason,
    vendorLineId: str('vendorLineId'),
    medicationRequestId: str('medicationRequestId'),
    drugName: str('drugName'),
    createdBy: str('createdBy'),
  };
}

/**
 * Decodes the `Parameters` response from the `$checkout-medications` custom
 * operation into a typed {@link MedicationCheckoutResponse}. Throws
 * `INVALID_MEDICATION_CHECKOUT_RESPONSE` when required top-level fields are
 * missing.
 *
 * The repeating `items` parameter is collected across every occurrence (each is
 * one queued/failed line); the scalar `approvalUrl` / `vendorPatientId` are read
 * once.
 *
 * `exclusive` is decoded fail-closed, since a client opens the approval widget
 * without a warning on `true`: it is `true` only when every `exclusive` value is
 * `true` and no retained, failed, or unparseable unstaged line comes with it.
 *
 * @param params - The `Parameters` resource returned by the operation.
 * @returns A vendor-neutral {@link MedicationCheckoutResponse}.
 */
export function parametersToMedicationCheckoutResponse(params: Parameters): MedicationCheckoutResponse {
  const items: MedicationCheckoutItemResult[] = [];
  const unstagedItems: MedicationCheckoutUnstagedItem[] = [];
  const retainedItems: MedicationCheckoutRetainedItem[] = [];
  const exclusiveValues: unknown[] = [];
  let unparsedUnstaged = 0;
  const map: Record<string, unknown> = {};
  for (const p of params.parameter ?? []) {
    if (!p.name) {
      continue;
    }
    if (p.name === 'items') {
      const item = checkoutItemFromPart(p.part);
      if (item) {
        items.push(item);
      }
    } else if (p.name === 'unstagedItems') {
      const item = unstagedItemFromPart(p.part);
      if (item) {
        unstagedItems.push(item);
      } else {
        unparsedUnstaged++;
      }
    } else if (p.name === 'retainedItems') {
      retainedItems.push(retainedItemFromPart(p.part));
    } else if (p.name === 'exclusive') {
      exclusiveValues.push(readParameterValue(p));
    } else {
      map[p.name] = readParameterValue(p);
    }
  }
  const exclusive =
    exclusiveValues.every((value) => value === true) &&
    retainedItems.length === 0 &&
    unparsedUnstaged === 0 &&
    !unstagedItems.some((item) => item.status === 'failed');
  const candidate: MedicationCheckoutResponse = {
    approvalUrl: typeof map.approvalUrl === 'string' ? map.approvalUrl : '',
    vendorPatientId: typeof map.vendorPatientId === 'number' ? map.vendorPatientId : Number.NaN,
    items,
    // Empty repeating parameters are omitted on the wire, so an exclusive
    // response is recognized by its `exclusive` flag, not by the lists.
    ...(exclusiveValues.some((value) => typeof value === 'boolean') ? { exclusive, unstagedItems, retainedItems } : {}),
  };
  if (!isMedicationCheckoutResponse(candidate)) {
    throw new Error(INVALID_MEDICATION_CHECKOUT_RESPONSE);
  }
  return candidate;
}

// ============================================================================
// Cart management (remove one item / clear the whole cart)
// ============================================================================

/**
 * Stable error when a cart-management bot response does not match
 * {@link MedicationCartManageResponse}.
 */
export const INVALID_MEDICATION_CART_RESPONSE = 'Invalid response from cart-management bot';

/**
 * Per-item outcome from a cart remove/clear. `removed` = the vendor cart item
 * was deleted; `not-in-cart` = the draft was not staged (nothing to remove);
 * `failed` = the vendor delete failed (see `error`).
 */
export interface MedicationCartItemResult {
  readonly medicationRequestId?: string;
  /** Vendor cart-item reference that was removed (ScriptSure MedCart `rxId`), when known. */
  readonly vendorLineId?: string;
  readonly status: 'removed' | 'not-in-cart' | 'failed';
  readonly error?: string;
}

/**
 * Vendor-neutral input to remove a single draft `MedicationRequest` from the
 * patient's vendor cart (`$remove-cart-medication`).
 */
export interface MedicationCartRemoveRequest {
  readonly patientId: string;
  readonly medicationRequestId: string;
}

/**
 * Vendor-neutral input to clear the patient's whole vendor cart (`$clear-cart`).
 */
export interface MedicationCartClearRequest {
  readonly patientId: string;
}

/**
 * Vendor-neutral output from a cart remove/clear: the vendor patient id, the
 * number of cart items actually removed, and the per-line outcomes (one for a
 * remove, N for a clear).
 */
export interface MedicationCartManageResponse {
  /** Vendor-side patient id (numeric in ScriptSure today). */
  readonly vendorPatientId: number;
  readonly removedCount: number;
  readonly items: MedicationCartItemResult[];
}

/**
 * Type guard: validates a cart-management bot response.
 * @param value - Unknown bot JSON payload.
 * @returns True when the value matches {@link MedicationCartManageResponse}.
 */
export function isMedicationCartManageResponse(value: unknown): value is MedicationCartManageResponse {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.vendorPatientId === 'number' &&
    Number.isFinite(obj.vendorPatientId) &&
    typeof obj.removedCount === 'number' &&
    Number.isFinite(obj.removedCount) &&
    Array.isArray(obj.items)
  );
}

/**
 * Encodes a {@link MedicationCartRemoveRequest} as a FHIR `Parameters` body for
 * the `$remove-cart-medication` custom operation. Emits the `action: 'remove'`
 * discriminator the shared cart-management bot dispatches on.
 *
 * @param req - Remove request (vendor-neutral).
 * @returns A `Parameters` resource ready to POST.
 */
export function medicationCartRemoveRequestToParameters(req: MedicationCartRemoveRequest): Parameters {
  return {
    resourceType: 'Parameters',
    parameter: [
      param('patientId', 'valueId', req.patientId),
      param('action', 'valueCode', 'remove'),
      param('medicationRequestId', 'valueId', req.medicationRequestId),
    ],
  };
}

/**
 * Encodes a {@link MedicationCartClearRequest} as a FHIR `Parameters` body for
 * the `$clear-cart` custom operation. Emits the `action: 'clear'` discriminator.
 *
 * @param req - Clear request (vendor-neutral).
 * @returns A `Parameters` resource ready to POST.
 */
export function medicationCartClearRequestToParameters(req: MedicationCartClearRequest): Parameters {
  return {
    resourceType: 'Parameters',
    parameter: [param('patientId', 'valueId', req.patientId), param('action', 'valueCode', 'clear')],
  };
}

/**
 * Parses a single repeating `items` out-parameter (its nested `part:`) into a
 * {@link MedicationCartItemResult}. Returns `undefined` when the required
 * `status` field is missing or malformed.
 *
 * @param part - The `part` array of one `items` parameter entry.
 * @returns The parsed item result, or `undefined`.
 */
function cartItemFromPart(part: ParametersParameter[] | undefined): MedicationCartItemResult | undefined {
  if (!part?.length) {
    return undefined;
  }
  const map: Record<string, unknown> = {};
  for (const p of part) {
    if (p.name) {
      map[p.name] = readParameterValue(p);
    }
  }
  const status =
    map.status === 'removed' || map.status === 'not-in-cart' || map.status === 'failed' ? map.status : undefined;
  if (!status) {
    return undefined;
  }
  return {
    status,
    medicationRequestId: typeof map.medicationRequestId === 'string' ? map.medicationRequestId : undefined,
    vendorLineId: typeof map.vendorLineId === 'string' ? map.vendorLineId : undefined,
    error: typeof map.error === 'string' ? map.error : undefined,
  };
}

/**
 * Decodes the `Parameters` response from the `$remove-cart-medication` /
 * `$clear-cart` custom operations into a typed {@link MedicationCartManageResponse}.
 * Throws {@link INVALID_MEDICATION_CART_RESPONSE} when required top-level fields
 * are missing.
 *
 * @param params - The `Parameters` resource returned by the operation.
 * @returns A vendor-neutral {@link MedicationCartManageResponse}.
 */
export function parametersToMedicationCartManageResponse(params: Parameters): MedicationCartManageResponse {
  const items: MedicationCartItemResult[] = [];
  const map: Record<string, unknown> = {};
  for (const p of params.parameter ?? []) {
    if (!p.name) {
      continue;
    }
    if (p.name === 'items') {
      const item = cartItemFromPart(p.part);
      if (item) {
        items.push(item);
      }
    } else {
      map[p.name] = readParameterValue(p);
    }
  }
  const candidate: MedicationCartManageResponse = {
    vendorPatientId: typeof map.vendorPatientId === 'number' ? map.vendorPatientId : Number.NaN,
    removedCount: typeof map.removedCount === 'number' ? map.removedCount : Number.NaN,
    items,
  };
  if (!isMedicationCartManageResponse(candidate)) {
    throw new Error(INVALID_MEDICATION_CART_RESPONSE);
  }
  return candidate;
}

// ============================================================================
// Cart contents ($get-cart)
// ============================================================================

/**
 * Stable error when a cart-read bot response does not match
 * {@link MedicationCartContentsResponse}.
 */
export const INVALID_MEDICATION_CART_CONTENTS_RESPONSE = 'Invalid response from get-cart bot';

/**
 * Reconciliation verdict for one cart line, comparing what the vendor holds
 * against the local draft `MedicationRequest`s:
 *
 * - `in-sync`: the vendor line matches a draft. The normal case.
 * - `vendor-only`: the vendor holds a line with no local draft — staged through
 *   another UI or by a session whose draft is gone. The prescriber will still
 *   see it in the approval widget, so a draft-derived cart count under-reports.
 * - `not-staged`: a draft that has not been checked out yet, so the vendor
 *   legitimately does not hold it. Benign, not drift.
 * - `missing-from-vendor`: a draft the vendor no longer holds. Resolves the
 *   ambiguity left by a failed `removeFromCart`: the line really is gone.
 */
export type MedicationCartLineStatus = 'in-sync' | 'vendor-only' | 'not-staged' | 'missing-from-vendor';

/** One reconciled line in a {@link MedicationCartContentsResponse}. */
export interface MedicationCartLine {
  readonly status: MedicationCartLineStatus;
  /** Local draft id; absent for `vendor-only` lines. */
  readonly medicationRequestId?: string;
  /** Vendor cart-item reference; absent for `not-staged` drafts. */
  readonly vendorLineId?: string;
  /** Display fields off the vendor line; absent for `not-staged` drafts (render those from the draft). */
  readonly drugName?: string;
  readonly ndc?: string;
  readonly rxnorm?: string;
  readonly quantity?: number;
  /** Vendor readiness hint (e.g. `Ready`, `Incomplete`); not a guarantee the line will send. */
  readonly validationState?: string;
  /** Who staged the line, per the vendor. Identifies the source of an unexpected line. */
  readonly createdBy?: string;
  readonly createdAt?: string;
}

/** Vendor-neutral input to read the patient's vendor cart (`$get-cart`). */
export interface MedicationCartContentsRequest {
  readonly patientId: string;
}

/**
 * Vendor-neutral view of the patient's cart as the vendor holds it, reconciled
 * against local drafts.
 *
 * `vendorTotal` is what the prescriber will see in the approval widget;
 * `draftCount` is what the local record says. They diverge whenever `items`
 * contains a line that is not `in-sync` or `not-staged` — the drift a
 * draft-derived cart badge cannot detect on its own.
 */
export interface MedicationCartContentsResponse {
  /** Vendor-side patient id (numeric in ScriptSure today). */
  readonly vendorPatientId: number;
  readonly vendorTotal: number;
  readonly draftCount: number;
  /** True when the vendor reports the cart locked; a write may conflict. */
  readonly locked: boolean;
  readonly items: MedicationCartLine[];
}

/**
 * Type guard: validates a cart-read bot response.
 * @param value - Unknown bot JSON payload.
 * @returns True when the value matches {@link MedicationCartContentsResponse}.
 */
export function isMedicationCartContentsResponse(value: unknown): value is MedicationCartContentsResponse {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.vendorPatientId === 'number' &&
    Number.isFinite(obj.vendorPatientId) &&
    typeof obj.vendorTotal === 'number' &&
    Number.isFinite(obj.vendorTotal) &&
    typeof obj.draftCount === 'number' &&
    Number.isFinite(obj.draftCount) &&
    typeof obj.locked === 'boolean' &&
    Array.isArray(obj.items)
  );
}

/**
 * Encodes a {@link MedicationCartContentsRequest} as a FHIR `Parameters` body
 * for the `$get-cart` custom operation. No `action` discriminator: unlike
 * remove/clear, this operation has its own read-only bot.
 *
 * @param req - Cart-contents request (vendor-neutral).
 * @returns A `Parameters` resource ready to POST.
 */
export function medicationCartContentsRequestToParameters(req: MedicationCartContentsRequest): Parameters {
  return { resourceType: 'Parameters', parameter: [param('patientId', 'valueId', req.patientId)] };
}

/**
 * Parses a single repeating `items` out-parameter (its nested `part:`) into a
 * {@link MedicationCartLine}. Returns `undefined` when `status` is missing or
 * not a known verdict.
 *
 * @param part - The `part` array of one `items` parameter entry.
 * @returns The parsed cart line, or `undefined`.
 */
function cartLineFromPart(part: ParametersParameter[] | undefined): MedicationCartLine | undefined {
  if (!part?.length) {
    return undefined;
  }
  const map: Record<string, unknown> = {};
  for (const p of part) {
    if (p.name) {
      map[p.name] = readParameterValue(p);
    }
  }
  const status =
    map.status === 'in-sync' ||
    map.status === 'vendor-only' ||
    map.status === 'not-staged' ||
    map.status === 'missing-from-vendor'
      ? map.status
      : undefined;
  if (!status) {
    return undefined;
  }
  const str = (key: string): string | undefined => (typeof map[key] === 'string' ? map[key] : undefined);
  return {
    status,
    medicationRequestId: str('medicationRequestId'),
    vendorLineId: str('vendorLineId'),
    drugName: str('drugName'),
    ndc: str('ndc'),
    rxnorm: str('rxnorm'),
    quantity: typeof map.quantity === 'number' ? map.quantity : undefined,
    validationState: str('validationState'),
    createdBy: str('createdBy'),
    createdAt: str('createdAt'),
  };
}

/**
 * Decodes the `Parameters` response from the `$get-cart` custom operation into
 * a typed {@link MedicationCartContentsResponse}. Throws
 * {@link INVALID_MEDICATION_CART_CONTENTS_RESPONSE} when required top-level
 * fields are missing.
 *
 * @param params - The `Parameters` resource returned by the operation.
 * @returns A vendor-neutral {@link MedicationCartContentsResponse}.
 */
export function parametersToMedicationCartContentsResponse(params: Parameters): MedicationCartContentsResponse {
  const items: MedicationCartLine[] = [];
  const map: Record<string, unknown> = {};
  for (const p of params.parameter ?? []) {
    if (!p.name) {
      continue;
    }
    if (p.name === 'items') {
      const item = cartLineFromPart(p.part);
      if (item) {
        items.push(item);
      }
    } else {
      map[p.name] = readParameterValue(p);
    }
  }
  const candidate: MedicationCartContentsResponse = {
    vendorPatientId: typeof map.vendorPatientId === 'number' ? map.vendorPatientId : Number.NaN,
    vendorTotal: typeof map.vendorTotal === 'number' ? map.vendorTotal : Number.NaN,
    draftCount: typeof map.draftCount === 'number' ? map.draftCount : Number.NaN,
    // Passed through unchecked so the guard below can reject a missing lock
    // state, exactly as `Number.NaN` does for the counts. `map.locked === true`
    // would collapse "the bot never told us" into "not locked" — reporting a
    // cart as safe to write on the strength of a field we never received.
    locked: map.locked as boolean,
    items,
  };
  if (!isMedicationCartContentsResponse(candidate)) {
    throw new Error(INVALID_MEDICATION_CART_CONTENTS_RESPONSE);
  }
  return candidate;
}

// ============================================================================
// Order-set sync ($sync-orderset)
// ============================================================================

/**
 * Per-action outcome from the vendor-neutral `$sync-orderset` operation. A
 * `'failed'` row carries `error` and was NOT added to the vendor order set, so
 * a later apply/signing session would open with fewer meds than the
 * `PlanDefinition` requested — callers must surface these.
 */
export interface OrderSetSyncSequenceResult {
  readonly actionTitle?: string;
  readonly activityDefinitionUrl?: string;
  readonly scriptSureSequenceId?: number;
  readonly scriptSureOrderId?: number;
  readonly status: 'synced' | 'failed';
  readonly error?: string;
}

/**
 * Vendor-neutral decoded response from the `$sync-orderset` custom operation
 * (`POST /fhir/R4/PlanDefinition/$sync-orderset`). `failedCount > 0` means the
 * synced vendor order set carries fewer meds than the `PlanDefinition`.
 */
export interface OrderSetSyncResponse {
  readonly mode: 'created' | 'noop-already-synced';
  readonly planDefinitionId?: string;
  readonly scriptSureOrdersetId?: number;
  readonly syncedCount: number;
  readonly failedCount: number;
  readonly results: OrderSetSyncSequenceResult[];
}

/**
 * Decodes one repeating `results` part list from the `$sync-orderset` response
 * into a typed {@link OrderSetSyncSequenceResult}.
 *
 * @param parts - The `part[]` entries of a single `results` output parameter.
 * @returns The decoded per-action row.
 */
function partsToSyncSequenceResult(parts: ParametersParameter[]): OrderSetSyncSequenceResult {
  const map: Record<string, unknown> = {};
  for (const part of parts) {
    if (part.name) {
      map[part.name] = readParameterValue(part);
    }
  }
  return {
    actionTitle: typeof map.actionTitle === 'string' ? map.actionTitle : undefined,
    activityDefinitionUrl: typeof map.activityDefinitionUrl === 'string' ? map.activityDefinitionUrl : undefined,
    scriptSureSequenceId: typeof map.scriptSureSequenceId === 'number' ? map.scriptSureSequenceId : undefined,
    scriptSureOrderId: typeof map.scriptSureOrderId === 'number' ? map.scriptSureOrderId : undefined,
    status: map.status === 'failed' ? 'failed' : 'synced',
    error: typeof map.error === 'string' ? map.error : undefined,
  };
}

/**
 * Decodes the `Parameters` response from the `$sync-orderset` custom operation
 * into a typed {@link OrderSetSyncResponse}, including the repeating per-action
 * `results` rows the server previously dropped.
 *
 * @param params - The `Parameters` resource returned by the operation.
 * @returns A vendor-neutral {@link OrderSetSyncResponse}.
 */
export function parametersToOrderSetSyncResponse(params: Parameters): OrderSetSyncResponse {
  const map: Record<string, unknown> = {};
  const results: OrderSetSyncSequenceResult[] = [];
  for (const p of params.parameter ?? []) {
    if (!p.name) {
      continue;
    }
    if (p.name === 'results' && p.part?.length) {
      results.push(partsToSyncSequenceResult(p.part));
    } else {
      map[p.name] = readParameterValue(p);
    }
  }
  return {
    mode: map.mode === 'noop-already-synced' ? 'noop-already-synced' : 'created',
    planDefinitionId: typeof map.planDefinitionId === 'string' ? map.planDefinitionId : undefined,
    scriptSureOrdersetId: typeof map.scriptSureOrdersetId === 'number' ? map.scriptSureOrdersetId : undefined,
    syncedCount:
      typeof map.syncedCount === 'number' ? map.syncedCount : results.filter((r) => r.status === 'synced').length,
    failedCount:
      typeof map.failedCount === 'number' ? map.failedCount : results.filter((r) => r.status === 'failed').length,
    results,
  };
}
