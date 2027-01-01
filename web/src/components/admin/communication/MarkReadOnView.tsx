'use client'

import { useEffect, useRef } from 'react'
import { useRouter } from 'next/navigation'

/**
 * Marks a notification read once the thing it points at is actually on
 * screen, then refreshes so the badge in the header drops immediately.
 *
 * ── Why a component and not a Server Action
 *
 * Opening an announcement is a GET. A Server Component render must not have
 * side effects — the same render runs on a prefetch, and marking something
 * read because a link was hovered is a bug the reader cannot undo. Doing it
 * from an effect ties the write to the page genuinely being displayed.
 *
 * ── Why it lives here rather than on the bell
 *
 * The bell already marks its own rows read on click, but that is only one of
 * two ways in: an announcement is just as often opened from the inbox list,
 * where no notification was clicked at all. Both paths land on the same page,
 * so putting it on the page covers both without either knowing about the
 * other.
 *
 * The write is fire-and-forget. If it fails the item stays unread, which is
 * the safe direction to fail in — the reader sees it again rather than losing
 * it silently.
 */
export function MarkReadOnView({
  notificationId,
  link,
}: {
  notificationId?: string | null
  /**
   * Instead of one id: every unread notice pointing at this record, as the
   * API stored it (`/app/bugs/:id`). A bug opened from an email has no id to
   * hand, and left unread its notices held back the next email about it.
   */
  link?: string
}) {
  const router = useRouter()
  // Strict mode runs effects twice in development; the ref keeps that from
  // firing two writes for one view.
  const sent = useRef<string | null>(null)
  const key = notificationId ?? link ?? null

  useEffect(() => {
    if (!key || sent.current === key) return
    sent.current = key

    void fetch('/app/notifications', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(notificationId ? { id: notificationId } : { link }),
    })
      .then(async (res) => {
        // Only refresh on success. A failed write with a refresh would redraw
        // the same unread state and look like the click did nothing. By link,
        // only when something was unread: most views of a bug have nothing to
        // mark, and a refresh re-renders the whole page.
        if (!res.ok) return
        if (notificationId) return router.refresh()
        const { marked } = (await res.json()) as { marked?: number }
        if (marked) router.refresh()
      })
      .catch(() => {
        // Left unread deliberately — see above.
      })
  }, [key, notificationId, link, router])

  return null
}
