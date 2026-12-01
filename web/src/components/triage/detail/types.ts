import type { ReactNode } from 'react'
import type { EvidenceIndex } from '@/lib/triage/evidence'
import type { IssueDetail, MatchView, RecommendationView } from '@/lib/triage/types'

/** The GET /v1/bugs/:id fields the issue page shows (the bug route's own access checks apply). */
export interface TriageBugRead {
  id: string
  reference: string
  title: string
  description: string
  preCondition: string | null
  stepsToReproduce: string
  expectedResult: string | null
  actualResult: string | null
  videoUrl: string | null
  reproducibility: string
  deviceModel: string | null
  osName: string | null
  osVersion: string | null
  browser: string | null
  appVersion: string | null
  networkType: string | null
  createdAt: string
  attachments: readonly {
    id: string
    caption: string | null
    createdAt: string
    file: {
      id: string
      originalName: string
      mimeType: string
      sizeBytes: number
      downloadUrl: string | null
    }
  }[]
  comments: readonly {
    id: string
    body: string
    isInternal: boolean
    createdAt: string
    author: { firstName: string | null; lastName: string | null } | null
  }[]
}

export type Portal = 'admin' | 'customer'

export interface IssueViewData {
  detail: IssueDetail
  /** Member bug reads that succeeded (at most 20), keyed by bug id. */
  bugs: Map<string, TriageBugRead>
  index: EvidenceIndex
  /** `/app/admin` or `/app/customer`. */
  portalBase: string
}

/**
 * Named slots for P3X's decision controls. The view never decides who may do what;
 * each control renders itself (or nothing) from its DecisionContext.
 */
export interface IssueSlots {
  notice?: ReactNode
  /** The next-action bar (status decisions plus "More actions": link, merge, edit). */
  status?: ReactNode
  assign?: ReactNode
  /** "Run AI analysis", under "What is happening". */
  analyse?: ReactNode
  severityPriority?: ReactNode
  requestInfo?: ReactNode
  recommendation?: (rec: RecommendationView) => ReactNode
  match?: (match: MatchView) => ReactNode
  report?: (bugId: string) => ReactNode
  /** Phase 4: P4X "Seen in other projects", P4R "Fix verification", P4J Jira panel (aside). */
  elsewhere?: ReactNode
  regression?: ReactNode
  jira?: ReactNode
}
