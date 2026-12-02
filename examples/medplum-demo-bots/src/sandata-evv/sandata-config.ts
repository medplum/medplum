// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { BotEvent } from '@medplum/core';
import missouri from './configs/missouri.json';
import type { SandataConfig } from './sandata-evv';

/*
 * State configurations. Sandata states share one record structure but differ in identifiers, codes, and a few extra
 * fields, so each state is a configuration object rather than code. Choose one with the Bot secret SANDATA_CONFIG.
 */

/** Example configuration. Replace these values with the ones from your state's specification. */
export const EXAMPLE_CONFIG: SandataConfig = {
  provider: { qualifier: 'MedicaidID', identifierSystem: 'https://example.com/fhir/state-medicaid-provider-id' },
  client: {
    qualifier: 'ClientMedicaidID',
    visitQualifier: 'ClientMedicaidID',
    identifierSystem: 'https://example.com/fhir/state-medicaid-id',
  },
  employee: { qualifier: 'EmployeeSSN', identifierSystem: 'http://hl7.org/fhir/sid/us-ssn', maskSsn: true },
  timeZone: 'US/Eastern',
  serviceCodeSystem: 'https://example.com/fhir/CodeSystem/home-care-services',
  services: {
    'personal-care': { payerId: 'STATE_MEDICAID', payerProgram: 'PCS', procedureCode: 'T1019' },
    homemaker: { payerId: 'STATE_MEDICAID', payerProgram: 'PCS', procedureCode: 'S5130' },
  },
  taskCodeSystem: 'https://example.com/fhir/CodeSystem/home-care-tasks',
  // Placeholder IDs: each state publishes its own task list
  taskIds: {
    bathing: '100',
    'dressing-grooming': '101',
    'meal-preparation': '102',
    laundry: '103',
  },
  reasonCodeSystem: 'https://example.com/fhir/CodeSystem/evv-reason-codes',
  visitEventSystem: 'https://example.com/fhir/CodeSystem/visit-verification-event',
};

/**
 * Missouri, from the JSON samples in Missouri's EVV vendor materials: 8-digit DCN and FCSR identifiers, a required
 * date of birth, and upper case codes. The payer, program, and procedure code are sample values: verify them against
 * the current Missouri specification.
 */
export const MISSOURI_CONFIG = missouri as SandataConfig;

const CONFIGS: Record<string, SandataConfig> = { example: EXAMPLE_CONFIG, missouri: MISSOURI_CONFIG };

/**
 * Gets the configuration named by the SANDATA_CONFIG Bot secret: "example" (the default) or "missouri".
 * @param secrets - The Bot secrets.
 * @returns The configuration.
 */
export function getConfig(secrets: BotEvent['secrets']): SandataConfig {
  const name = secrets['SANDATA_CONFIG']?.valueString?.trim() || 'example';
  const config = CONFIGS[name];
  if (!config) {
    throw new Error(`Unknown SANDATA_CONFIG "${name}". Use ${Object.keys(CONFIGS).join(' or ')}`);
  }
  return config;
}
