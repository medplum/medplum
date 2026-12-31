// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Patient, Reference } from '@medplum/fhirtypes';
import type { JSX, KeyboardEvent } from 'react';
import { memo, useState } from 'react';
import type { UseSpacesConversationResult } from '../../hooks/useSpacesConversation';
import { PromptComposer } from '../../pages/spaces/PromptComposer';

export type ConversationComposerProps = Pick<
  UseSpacesConversationResult,
  'status' | 'models' | 'model' | 'setModel' | 'reasoningEffort' | 'setReasoningEffort' | 'send'
>;

/**
 * Holds the draft, so typing does not re-render the thread. Memoized so streaming does not
 * re-render the composer.
 */
export const ConversationComposer = memo(function ConversationComposer(props: ConversationComposerProps): JSX.Element {
  const { status, models, model, setModel, reasoningEffort, setReasoningEffort, send } = props;
  const [input, setInput] = useState('');
  const [selectedPatients, setSelectedPatients] = useState<(Patient | Reference<Patient>)[]>([]);

  const handleSend = (overrideInput?: string): void => {
    if (send(overrideInput ?? input, selectedPatients)) {
      setInput('');
    }
  };

  const handleKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  return (
    <PromptComposer
      input={input}
      onInputChange={setInput}
      onKeyDown={handleKeyDown}
      onSend={handleSend}
      loading={status !== 'idle'}
      models={models}
      selectedModel={model}
      onModelChange={setModel}
      selectedReasoningEffort={reasoningEffort}
      onReasoningEffortChange={setReasoningEffort}
      selectedPatients={selectedPatients}
      setSelectedPatients={setSelectedPatients}
    />
  );
});
