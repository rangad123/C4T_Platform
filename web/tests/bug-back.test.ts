/**
 * Run with `npx tsx --test tests/bug-back.test.ts`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bugBack, bugHref } from '@/lib/admin/bug-back'

const PROJECT = '/app/admin/projects/cproject000000000000000001'
const LIST = '/app/admin/bugs'

test("goes back to the project's Bugs tab when the bug was not opened from a list", () => {
  assert.deepEqual(bugBack(undefined, PROJECT, LIST), {
    href: `${PROJECT}?section=bugs`,
    toList: false,
    from: undefined,
  })
})

test("returns to the project's bug list it came from, filters and page kept", () => {
  const from = `${PROJECT}?section=bugs&bugStatus=FIXED&bugSeverity=HIGH&bugPage=2`
  assert.deepEqual(bugBack(from, PROJECT, LIST), { href: from, toList: false, from })
})

test('returns to the all-bugs list it came from', () => {
  const from = `${LIST}?status=NEW&projectId=cproject000000000000000001`
  assert.deepEqual(bugBack(from, PROJECT, LIST), { href: from, toList: true, from })
  assert.equal(bugBack(LIST, PROJECT, LIST).toList, true)
})

test('refuses any other address and falls back to the project', () => {
  for (const from of [
    'https://evil.example/app/admin/bugs',
    '//evil.example/app/admin/bugs',
    '/app/admin/projects/cproject000000000000000002?section=bugs', // another project
    `${PROJECT}x?section=bugs`, // a longer id sharing the prefix
    '/app/admin/users',
    '/app/customer/bugs', // another portal's list
  ]) {
    assert.deepEqual(bugBack(from, PROJECT, LIST), {
      href: `${PROJECT}?section=bugs`,
      toList: false,
      from: undefined,
    })
  }
})

test('a portal without an all-bugs list accepts only the project', () => {
  assert.equal(bugBack('/app/tester/bugs', PROJECT).toList, false)
  assert.equal(bugBack('/app/tester/bugs', PROJECT).from, undefined)
})

test('bugHref round-trips the list address through the query string', () => {
  const from = `${PROJECT}?section=bugs&bugStatus=NEW`
  const href = bugHref('/app/admin/bugs/b1', from)
  assert.equal(new URL(href, 'https://x.invalid').searchParams.get('from'), from)
})
