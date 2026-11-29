import { Router } from 'express'
import { authRouter } from '../modules/auth/auth.routes.js'
import { usersRouter } from '../modules/users/users.routes.js'
import { organisationsRouter } from '../modules/organisations/organisations.routes.js'
import { testersRouter } from '../modules/testers/testers.routes.js'
import { projectsRouter } from '../modules/projects/projects.routes.js'
import { bugsRouter } from '../modules/bugs/bugs.routes.js'
import { bugTrackerRouter } from '../modules/bug-tracker/bug-tracker.routes.js'
import { managersRouter } from '../modules/managers/managers.routes.js'
import { communicationRouter } from '../modules/communication/communication.routes.js'
import { broadcastsRouter } from '../modules/communication/broadcasts.routes.js'
import { ratingsRouter } from '../modules/ratings/ratings.routes.js'
import { badgesRouter } from '../modules/badges/badges.routes.js'
import { transactionsRouter } from '../modules/transactions/transactions.routes.js'
import { settingsRouter } from '../modules/settings/settings.routes.js'
import { notificationsRouter } from '../modules/notifications/notifications.routes.js'
import { uploadsRouter } from '../modules/uploads/uploads.routes.js'
import { statsRouter } from '../modules/stats/stats.routes.js'
import { leadsRouter } from '../modules/leads/leads.routes.js'
import { catalogRouter } from '../modules/catalog/catalog.routes.js'
import { paymentAccountsRouter } from '../modules/payment-accounts/payment-accounts.routes.js'
import { testingRouter } from '../modules/testing/testing.routes.js'
import { reportsRouter } from '../modules/reports/reports.routes.js'
import { blogRouter } from '../modules/blog/blog.routes.js'
import { hrmsRouter } from '../modules/hrms/hrms.routes.js'
import { aiStudioRouter } from '../modules/ai-studio/ai-studio.routes.js'
import { orgFinanceRouter } from '../modules/org-finance/org-finance.routes.js'
import { automationRouter } from '../modules/automation/automation.routes.js'
import { triageRouter } from '../modules/triage/triage.routes.js'

/**
 * API v1. Every route is mounted under /v1 so a future breaking change can ship
 * as /v2 alongside it rather than through a flag day.
 */
export const v1Router = Router()

v1Router.use('/auth', authRouter)
v1Router.use('/users', usersRouter)
v1Router.use('/organisations', organisationsRouter)
v1Router.use('/testers', testersRouter)
v1Router.use('/catalog', catalogRouter)
v1Router.use('/projects', projectsRouter)
v1Router.use('/bugs', bugsRouter)
/** Jira export: an organisation's connection and per-bug exports. */
v1Router.use('/bug-tracker', bugTrackerRouter)
v1Router.use('/managers', managersRouter)
/**
 * Mounted BEFORE `communicationRouter` so `/communication/broadcasts` is not
 * swallowed by that router's own `/:id`-shaped routes.
 */
v1Router.use('/communication/broadcasts', broadcastsRouter)
v1Router.use('/communication', communicationRouter)
v1Router.use('/ratings', ratingsRouter)
v1Router.use('/badges', badgesRouter)
v1Router.use('/transactions', transactionsRouter)
/** Organisation wallets, escrow per build, plans (customer finance). */
v1Router.use('/org-finance', orgFinanceRouter)
/** Automation modules and run reports per build (round 52). */
v1Router.use('/automation', automationRouter)
v1Router.use('/settings', settingsRouter)
v1Router.use('/payment-accounts', paymentAccountsRouter)
v1Router.use('/notifications', notificationsRouter)
v1Router.use('/uploads', uploadsRouter)
v1Router.use('/stats', statsRouter)
v1Router.use('/blog', blogRouter)
v1Router.use('/reports', reportsRouter)
/**
 * The whole HRMS product — a deliberately separate identity domain (see the
 * schema's HRMS section and hr-auth.middleware.ts). Mounted here, well
 * before `testingRouter` below, so it is never accidentally swept under that
 * router's blanket `authenticate` — see the warning on that line.
 */
v1Router.use('/hrms', hrmsRouter)
/** Bug triage: engineering issues built from bug reports (docs/bug-triage/). */
v1Router.use('/triage', triageRouter)
/**
 * AI Studio's server-to-server reads, behind a service token instead of a
 * session. Also above `testingRouter`, whose blanket `authenticate` would
 * otherwise demand a user session as well.
 */
v1Router.use('/ai-studio', aiStudioRouter)
/**
 * ⚠ `/leads` is the only router here whose POST is UNAUTHENTICATED — the
 * marketing site's contact form has no session to present. It applies its own
 * rate limit and applies `authenticate` per-route on the admin endpoints. See
 * the note at the top of leads.routes.ts before adding anything to it.
 */
v1Router.use('/leads', leadsRouter)

/**
 * Mounted at the v1 root, not a prefix — the router's own routes already
 * spell out `/test-cases/*` and `/builds/:buildId/*` (a test case is not
 * "owned" by one single collection path the way projects/bugs are, and
 * `builds` already lives nested under `/projects/:id/builds` for create/
 * list/rename — this covers the reads a build id alone is enough for).
 *
 * ⚠ LAST, AND IT HAS TO STAY LAST. A router mounted at `/` receives every
 * request that reaches this line, and this one opens with
 * `testingRouter.use(authenticate)`. Anything mounted after it is therefore
 * authenticated whether it asked to be or not.
 *
 * That is not hypothetical: it sat above `/leads`, so `POST /v1/leads` — the
 * one route on this API that must work without a session — answered 401 to
 * every demo request the marketing site submitted. The site's own fallback
 * hid it, showing the visitor a confirmation and writing the enquiry to the
 * web server's log, so the form looked healthy while the leads table stopped
 * growing.
 */
v1Router.use('/', testingRouter)
