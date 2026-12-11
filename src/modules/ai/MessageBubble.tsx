import { useState } from 'react';

import { accent } from '../../shared/theme/accent';
import { Button } from '../../shared/ui/Button';
import { LazyMarkdown } from '../../shared/ui/LazyMarkdown';
import { copyText } from '../../shared/util/clipboard';

import type { Message } from './api';

type Props = {
  message: Pick<Message, 'role' | 'content' | 'stopped'>;
  /** When true, show a "(stopped)" suffix for partial assistant replies. */
  showStoppedHint?: boolean;
};

export const MessageBubble = ({ message, showStoppedHint = true }: Props) => {
  const [copied, setCopied] = useState(false);
  const isUser = message.role === 'user';

  const onCopy = async () => {
    if (!(await copyText(message.content))) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div className={`flex w-full ${isUser ? 'justify-end' : 'justify-start'}`}>
      <div
        className="relative group max-w-[78%] @max-2xl:max-w-[88%] min-w-0 break-words rounded-[var(--r-card-inner)] px-4 py-3 text-body t-primary @max-2xl:[&_table]:block @max-2xl:[&_table]:overflow-x-auto"
        style={{
          background: isUser ? accent(0.16) : 'var(--bg-elev)',
          // Break long URLs and unbroken tokens so bubbles in narrow
          // sidebars (notes chat @ 340-400 px) don't push content past
          // their own rounded edge.
          overflowWrap: 'anywhere',
          wordBreak: 'break-word',
        }}
      >
        <LazyMarkdown source={message.content} codeCopy={!isUser} className="t-primary text-body" />
        {message.stopped && showStoppedHint && (
          <div className="t-tertiary text-meta italic mt-1">(stopped)</div>
        )}
        <Button
          size="xs"
          variant="solid"
          tone="neutral"
          onClick={onCopy}
          aria-label="Copy message"
          className="absolute -top-2 -right-2 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity"
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
    </div>
  );
};
