import { useEffect, useRef, useState } from 'react'
import type { DesktopHostConfiguration } from '../../../client-bridge/src/desktop-bridge.ts'

// The composer may have unmounted while the author is looking at Run Records.
// Notify that view without sending a new workspace snapshot or the suggestion.
export const nextPromptSettled = 'writing-agent:next-prompt-settled'

export function useNextPrompt(host: DesktopHostConfiguration | undefined, turnId: string | undefined, available: boolean) {
  const dismissed = useRef<string>()
  const [hint, setHint] = useState<{ turnId: string; text: string } | null>(null)
  const predict = host?.nextPromptSuggestion
  useEffect(() => {
    setHint(null)
    if (!predict || !turnId || !available || dismissed.current === turnId) return
    let current = true
    // Give automatic handoffs and authors who are already typing priority.
    const timer = window.setTimeout(() => {
      void predict(turnId, 'predict').then(text => {
        if (current && text && dismissed.current !== turnId) setHint({ turnId, text })
      }).catch(() => { /* A missing hint never interrupts writing. */ })
        .finally(() => window.dispatchEvent(new Event(nextPromptSettled)))
    }, 300)
    return () => { current = false; window.clearTimeout(timer) }
  }, [predict, turnId, available])

  function dismiss() {
    if (!turnId || !predict || dismissed.current === turnId) return
    dismissed.current = turnId
    setHint(null)
    void predict(turnId, 'dismiss').catch(() => {})
  }

  return { text: available && hint && hint.turnId === turnId ? hint.text : null, dismiss }
}
