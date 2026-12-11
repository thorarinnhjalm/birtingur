import { useCallback, useEffect, useRef, useState } from 'react';

// VoiceOver skips a message identical to the previous one from the same
// region, so a repeat gets an inaudible no-break space appended.
let lastAnnounced = '';

/**
 * Copies text and returns a short message to render inside a
 * `<span role="status">` next to the button, replacing alert(). The message
 * clears itself so no stale "copied" is left for screen readers, and a failed
 * copy is reported too instead of being swallowed.
 */
export function useCopyFeedback(messages: { copied: string; failed: string }, clearAfterMs = 2500) {
  const [message, setMessage] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = useCallback(
    async (text: string) => {
      let next: string;
      try {
        await navigator.clipboard.writeText(text);
        next = messages.copied;
      } catch {
        next = messages.failed;
      }
      if (next === lastAnnounced) next += ' ';
      lastAnnounced = next;
      clearTimeout(timer.current);
      setMessage(next);
      timer.current = setTimeout(() => setMessage(''), clearAfterMs);
    },
    [messages.copied, messages.failed, clearAfterMs],
  );

  return { message, copy };
}
