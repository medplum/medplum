// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

import type { Patient, Reference } from '@medplum/fhirtypes';

export interface Message {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string | null;
  tool_calls?: any[];
  tool_call_id?: string;
  resources?: Reference[];
  componentCode?: string;
  selectedPatients?: (Patient | Reference<Patient>)[];
}

export interface GeneratedComponent {
  code: string;
  resources?: Reference[];
}
