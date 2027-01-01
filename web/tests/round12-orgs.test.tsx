/**
 * Run with `npx tsx --test tests/round12-orgs.test.tsx`. Round 12, organisations:
 * a refused archive shows the API's own sentence, and a suspended organisation
 * is told so wherever it could create, submit or invite, instead of a button
 * that can only be refused.
 */
import { api, redirectOf, renderPage, viewer } from './page-harness'
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

beforeEach(() => {
  api.reset()
  viewer.role = 'CUSTOMER'
})

const SUSPENDED = /Your organisation is suspended/
const refuse = (status: number, message: string) => () => {
  throw new ApiError(status, { error: { code: 'REFUSED', message } })
}
/** As `assertNotSuspended` in the API words it. */
const refuseSuspended = refuse(
  403,
  'Your organisation is suspended, so you cannot create or submit projects or invite people. Contact your account manager.',
)
const form = (fields: Record<string, string>) => {
  const data = new FormData()
  for (const [name, value] of Object.entries(fields)) data.set(name, value)
  return data
}
const organisation = (status: string) => ({
  id: 'o1',
  name: 'Acme',
  slug: 'acme',
  status,
  orgRole: 'OWNER',
})

test('a refused archive returns what the API said, and success goes to the list', async () => {
  const { archiveOrganisation } = await import('@/app/app/admin/organisations/[id]/actions')
  const sentence =
    "This organisation's wallet still holds ₹500.00. An organisation with money in its wallet cannot be archived. Suspend it instead."
  api.write = refuse(409, sentence)
  assert.equal(await archiveOrganisation(form({ id: 'o1', confirm: 'ARCHIVE' })), sentence)

  let called = false
  api.write = () => (called = true)
  assert.match((await archiveOrganisation(form({ id: 'o1', confirm: 'no' }))) ?? '', /Type ARCHIVE/)
  assert.equal(called, false)
  assert.equal(
    await redirectOf(() => archiveOrganisation(form({ id: 'o1', confirm: 'archive' }))),
    '/app/admin/organisations',
  )
})

test('organisation page: suspended says so and offers no invitation, active offers them', async () => {
  const { default: Page } = await import('@/app/app/customer/organisation/page')
  const members = (status: string) => {
    api.reply('organisations/mine', [organisation(status)])
    api.reply('organisations/o1', { members: [], _count: { projects: 0 } })
    api.reply('organisations/o1/invitations', [
      {
        id: 'i1',
        email: 'new@example.com',
        orgRole: 'MEMBER',
        message: null,
        expiresAt: '2030-01-01T00:00:00Z',
        createdAt: '2027-01-01T00:00:00Z',
        state: 'PENDING',
        invitedBy: null,
      },
    ])
    return renderPage(
      Page({ searchParams: Promise.resolve({ section: 'members', edit: 'add-member' }) }),
    )
  }
  const suspended = await members('SUSPENDED')
  assert.match(suspended, SUSPENDED)
  assert.doesNotMatch(suspended, /Add member|Resend|Send invitation/)
  assert.match(suspended, /Withdraw/)

  const active = await members('ACTIVE')
  assert.doesNotMatch(active, SUSPENDED)
  assert.match(active, /Add member/)
  assert.match(active, /Resend/)
})

test('projects, dashboard and the new-project page say why nothing can be started', async () => {
  const { default: Projects } = await import('@/app/app/customer/projects/page')
  const { default: Dashboard } = await import('@/app/app/customer/page')
  const { default: NewProject } = await import('@/app/app/customer/projects/new/page')
  const pages = async (status: string) => {
    api.reply('organisations/mine', [organisation(status)])
    api.page('projects', [], 0)
    api.reply('stats/customer', { projects: {}, openBugs: 0, openCriticalBugs: 0 })
    const searchParams = Promise.resolve({})
    return {
      offers: [
        await renderPage(Projects({ searchParams })),
        await renderPage(Dashboard({ searchParams })),
      ],
      wizard: await renderPage(NewProject({ searchParams })),
    }
  }
  const suspended = await pages('SUSPENDED')
  for (const html of suspended.offers) {
    assert.match(html, SUSPENDED)
    assert.doesNotMatch(html, /href="\/app\/customer\/projects\/new"/)
  }
  assert.match(suspended.wizard, SUSPENDED)

  const active = await pages('ACTIVE')
  for (const html of active.offers) {
    assert.doesNotMatch(html, SUSPENDED)
    assert.match(html, /href="\/app\/customer\/projects\/new"/)
  }
  assert.doesNotMatch(active.wizard, SUSPENDED)
})

test('a refusal for suspension is not worded as "not an owner" or "no organisation"', async () => {
  const { inviteTeamMemberAction } = await import('@/app/app/customer/organisation/actions')
  const { changeProjectStatus } = await import('@/app/app/customer/projects/[id]/actions')
  const { createProjectFromWizard } = await import('@/app/app/customer/projects/new/actions')
  api.write = refuseSuspended

  assert.match(
    await redirectOf(() => inviteTeamMemberAction(form({ id: 'o1', email: 'a@example.com' }))),
    /notice=org-suspended/,
  )
  assert.match(
    await redirectOf(() => changeProjectStatus(form({ id: 'p1', status: 'SUBMITTED' }))),
    /notice=org-suspended/,
  )
  const project = form({
    title: 'Checkout',
    buildName: '1.0',
    maxTesters: '3',
    startDate: '2027-02-01',
    endDate: '2027-02-10',
    instructions: 'Test it',
  })
  assert.match(await redirectOf(() => createProjectFromWizard(project)), /error=org-suspended/)
})
