'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { readTriageProgress } from '@/lib/triage/run-actions'

/**
 * Moves the progress by itself while triage is running. It asks only for the
 * triage state, on the visitor's own rate limit, and re-reads the whole page
 * (many API calls on the platform-wide limit) only when that state changed.
 */
export function AutoRefresh({
  active,
  projectId,
  bugIds = [],
}: {
  active: boolean
  projectId: string
  /** Watch only these reports; all of the project's when empty. */
  bugIds?: string[]
}) {
  const router = useRouter()
  const watched = bugIds.join(',')
  useEffect(() => {
    if (!active) return
    let last: string | null = null
    const timer = setInterval(async () => {
      if (document.hidden) return
      const now = await readTriageProgress(projectId, watched).catch(() => null)
      if (now === null || now === last) return
      last = now
      router.refresh()
    }, 10_000)
    return () => clearInterval(timer)
  }, [active, projectId, watched, router])
  return null
}
