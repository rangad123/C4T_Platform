/**
 * Run with `npx tsx --test tests/build-bug-visibility.test.ts`.
 *
 * A build's "testers can see others' bugs" was a tick-box, so saving a build always sent true or false and
 * overrode the project. The form now offers "Same as the project", which must reach the API as null.
 */
import { api, redirectOf } from './page-harness'
import { test } from 'node:test'
import assert from 'node:assert/strict'

function form(choice: string | null): FormData {
  const data = new FormData()
  for (const [k, v] of Object.entries({
    id: 'p1',
    buildId: 'b1',
    name: 'Release 1',
    status: 'ACTIVE',
  }))
    data.set(k, v)
  if (choice !== null) data.set('testersCanSeeOtherBugs', choice)
  return data
}

for (const who of ['customer', 'admin'] as const) {
  test(`${who}: the build save sends inherit as null, and yes or no as a boolean`, async () => {
    const { updateBuild } = await import(`@/app/app/${who}/projects/[id]/actions`)
    const sent: Record<string, unknown>[] = []
    api.write = (_path, options) => {
      sent.push(options.body as Record<string, unknown>)
      return undefined
    }
    for (const choice of ['inherit', 'yes', 'no']) await redirectOf(() => updateBuild(form(choice)))
    const builds = sent.filter((body) => 'testersCanSeeOtherBugs' in body)
    assert.deepEqual(
      builds.map((body) => body.testersCanSeeOtherBugs),
      [null, true, false],
    )
  })
}
