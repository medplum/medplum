// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { createContext } from 'react';

/**
 * What a single click on an event would do where the pointer is:
 * - `open`: open the event.
 * - `pick`: pick the time under the pointer, from the shading behind the event.
 * - `none`: nothing, as clicks pick times but no shading is behind the event there. A double click opens it.
 */
export type EventClickEffect = 'open' | 'pick' | 'none';

/** Provided by `CalendarBase` to the events it draws. */
export const EventClickEffectContext = createContext<EventClickEffect>('open');
