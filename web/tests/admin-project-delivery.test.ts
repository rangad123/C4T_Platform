/**
 * Run with `npx tsx --test tests/admin-project-delivery.test.ts`.
 *
 * "Save priority and progress" sits in the Build section of an admin project.
 * A refusal used to open the Edit the brief dialog with "The brief could not
 * be saved", and both outcomes dropped the reader back on the first section.
 */
import { api, redirectOf } from './page-harness'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

function form(): FormData {
  const data = new FormData()
  for (const [k, v] of Object.entries({
    id: 'p1',
    section: 'build',
    buildId: 'b1',
    priority: 'HIGH',
    progressPercent: '40',
  }))
    data.set(k, v)
  return data
}

test('a refused save comes back to the Build section with its own notice, not the brief dialog', async () => {
  const { updateProjectDelivery } = await import('@/app/app/admin/projects/[id]/actions')
  api.write = () => {
    throw new ApiError(403, {
      error: { code: 'FORBIDDEN', message: 'You cannot update this project' },
    })
  }
  const url = new URL(await redirectOf(() => updateProjectDelivery(form())), 'http://localhost')
  assert.equal(url.searchParams.get('edit'), null)
  assert.equal(url.searchParams.get('error'), null)
  assert.equal(url.searchParams.get('section'), 'build')
  assert.equal(url.searchParams.get('buildId'), 'b1')
  assert.equal(url.searchParams.get('notice'), 'delivery-failed')
  assert.equal(url.searchParams.get('detail'), 'You cannot update this project')
})

test('a saved change stays on the Build section and says so', async () => {
  const { updateProjectDelivery } = await import('@/app/app/admin/projects/[id]/actions')
  const sent: unknown[] = []
  api.write = (_path, options) => {
    sent.push(options.body)
    return undefined
  }
  const url = new URL(await redirectOf(() => updateProjectDelivery(form())), 'http://localhost')
  assert.deepEqual(sent, [{ priority: 'HIGH', progressPercent: 40 }])
  assert.equal(url.searchParams.get('section'), 'build')
  assert.equal(url.searchParams.get('notice'), 'delivery-saved')
})
