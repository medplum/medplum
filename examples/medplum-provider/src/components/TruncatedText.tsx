// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { TextProps } from '@mantine/core';
import { Text, Tooltip } from '@mantine/core';
import type { JSX, ReactNode } from 'react';
import { useEffect, useState } from 'react';

export interface TruncatedTextProps extends TextProps {
  readonly children: ReactNode;
}

/**
 * One line of text, cut off with an ellipsis when it doesn't fit, with a tooltip showing all of it only then.
 * @param props - Text props; the children are the full text.
 * @returns The text.
 */
export function TruncatedText(props: TruncatedTextProps): JSX.Element {
  const { children, ...others } = props;
  // Held in state, not a ref: turning the tooltip on or off can remount the text, and the observer must follow it.
  const [el, setEl] = useState<HTMLParagraphElement | null>(null);
  const [truncated, setTruncated] = useState(false);

  // A resize observer reports the element's size when it starts observing, and again whenever it changes.
  useEffect(() => {
    const observer = new ResizeObserver(() => setTruncated(!!el && el.scrollWidth > el.clientWidth));
    if (el) {
      observer.observe(el);
    }
    return () => observer.disconnect();
  }, [el, children]);

  return (
    <Tooltip label={children} disabled={!truncated} position="bottom" openDelay={500} multiline maw={400}>
      <Text ref={setEl} truncate {...others}>
        {children}
      </Text>
    </Tooltip>
  );
}
