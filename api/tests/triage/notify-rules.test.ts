import { describe, expect, it } from 'vitest'
import {
  UNREAD_CAP,
  applyRules,
  copyOf,
  eventKey,
  recipientsOf,
  type Candidate,
  type TriageEvent,
} from '../../src/modules/triage/notify/rules.js'

/** PHASE_4_DESIGN §4.2–4.3, without a database. */

const people = { managers: ['pm'], owners: ['owner'], assigneeId: 'asg' }
const I = 'iss1'
const of = (e: TriageEvent) => recipientsOf(e, people).sort()

describe('recipients (§4.2)', () => {
  it('follow the table for every event', () => {
    expect(of({ kind: 'critical', issueId: I })).toEqual(['asg', 'owner', 'pm'])
    expect(of({ kind: 'duplicates', issueId: I, attached: 1, proposed: 0 })).toEqual(['pm'])
    expect(of({ kind: 'awaitingReview', issueId: I })).toEqual(['pm'])
    expect(of({ kind: 'assigned', issueId: I, assigneeId: 'new', actorId: 'pm' })).toEqual(['new'])
    expect(of({ kind: 'retestFailed', issueId: I, via: 'report' })).toEqual(['asg'])
    expect(of({ kind: 'retestFailed', issueId: I, via: 'execution' })).toEqual(['asg', 'pm'])
    expect(of({ kind: 'reopened', issueId: I, via: 'decision' })).toEqual(['asg'])
    expect(of({ kind: 'reopened', issueId: I, via: 'newReport' })).toEqual(['asg', 'pm'])
  })

  it('an unassigned issue has no assignee recipient', () => {
    expect(
      recipientsOf(
        { kind: 'reopened', issueId: I, via: 'decision' },
        { ...people, assigneeId: null },
      ),
    ).toEqual([])
  })
})

describe('keys', () => {
  it('critical carries the recurrence count; review is per project', () => {
    const f = { projectId: 'p1', recurrenceCount: 2 }
    expect(eventKey({ kind: 'critical', issueId: I }, f)).toBe('critical:iss1:2')
    expect(eventKey({ kind: 'duplicates', issueId: I, attached: 1, proposed: 0 }, f)).toBe(
      'dup:iss1',
    )
    expect(eventKey({ kind: 'awaitingReview', issueId: I }, f)).toBe('review:p1')
    expect(eventKey({ kind: 'assigned', issueId: I, assigneeId: 'u', actorId: 'a' }, f)).toBe(
      'assigned:iss1:u',
    )
    expect(eventKey({ kind: 'retestFailed', issueId: I, via: 'report' }, f)).toBe('retest:iss1')
    expect(eventKey({ kind: 'reopened', issueId: I, via: 'newReport' }, f)).toBe('reopened:iss1')
  })
})

const user = (id: string, role = 'SUB_ADMIN', deleted = false): Candidate => ({ id, role, deleted })
const base = {
  actorId: null as string | null,
  unreadSameKey: new Set<string>(),
  anySameKey: new Set<string>(),
  unreadInProject: new Map<string, number>(),
}

describe('rules (§4.3)', () => {
  it('R1: never the actor', () => {
    const r = applyRules({
      ...base,
      kind: 'critical',
      actorId: 'a',
      candidates: [user('a'), user('b')],
    })
    expect(r).toEqual({ sent: ['b'], skipped: [{ userId: 'a', rule: 'R1' }] })
  })

  it('testers, USERs and deleted accounts never get TRIAGE', () => {
    const r = applyRules({
      ...base,
      kind: 'assigned',
      candidates: [
        user('t', 'TESTER'),
        user('u', 'USER'),
        user('d', 'CUSTOMER', true),
        user('c', 'CUSTOMER'),
        user('x', 'ADMIN'),
      ],
    })
    expect(r.sent).toEqual(['c', 'x'])
    expect(r.skipped.map((s) => s.rule)).toEqual(['role', 'role', 'role'])
  })

  it('R2: skipped while an unread one with the same key exists; read ones do not count', () => {
    const r = applyRules({
      ...base,
      kind: 'duplicates',
      candidates: [user('a'), user('b')],
      unreadSameKey: new Set(['a']),
      anySameKey: new Set(['a', 'b']),
    })
    expect(r).toEqual({ sent: ['b'], skipped: [{ userId: 'a', rule: 'R2' }] })
  })

  it('R3: critical is once ever per key, read or not', () => {
    const r = applyRules({
      ...base,
      kind: 'critical',
      candidates: [user('a'), user('b')],
      anySameKey: new Set(['a']),
    })
    expect(r).toEqual({ sent: ['b'], skipped: [{ userId: 'a', rule: 'R3' }] })
  })

  it('R4: at the cap only critical and assigned go through', () => {
    const full = new Map([['a', UNREAD_CAP]])
    const below = new Map([['a', UNREAD_CAP - 1]])
    for (const kind of ['duplicates', 'awaitingReview', 'retestFailed', 'reopened'] as const) {
      expect(
        applyRules({ ...base, kind, candidates: [user('a')], unreadInProject: full }).skipped,
      ).toEqual([{ userId: 'a', rule: 'R4' }])
      expect(
        applyRules({ ...base, kind, candidates: [user('a')], unreadInProject: below }).sent,
      ).toEqual(['a'])
    }
    expect(
      applyRules({ ...base, kind: 'critical', candidates: [user('a')], unreadInProject: full })
        .sent,
    ).toEqual(['a'])
    expect(
      applyRules({ ...base, kind: 'assigned', candidates: [user('a')], unreadInProject: full })
        .sent,
    ).toEqual(['a'])
    expect(UNREAD_CAP).toBe(10)
  })

  it('a person listed twice is considered once', () => {
    expect(
      applyRules({ ...base, kind: 'critical', candidates: [user('a'), user('a')] }).sent,
    ).toEqual(['a'])
  })
})

describe('copy', () => {
  it('duplicates says what joined and what waits for review', () => {
    const f = { reference: 'TRI-1', title: 'Pay fails', projectTitle: 'Shop' }
    expect(copyOf({ kind: 'duplicates', issueId: I, attached: 2, proposed: 0 }, f).body).toBe(
      '2 more reports joined TRI-1.',
    )
    expect(copyOf({ kind: 'duplicates', issueId: I, attached: 0, proposed: 1 }, f).body).toBe(
      '1 possible duplicate to review.',
    )
    expect(copyOf({ kind: 'awaitingReview', issueId: I }, f)).toEqual({
      title: 'Issues need a decision in Shop',
      body: 'Open bug triage to decide on each one.',
    })
  })

  it('critical says Critical for a Critical issue and Urgent for a P0 that is not Critical', () => {
    const f = { reference: 'TRI-1', title: 'Pay fails', projectTitle: 'Shop' }
    expect(copyOf({ kind: 'critical', issueId: I }, { ...f, severity: 'CRITICAL' }).title).toBe(
      'Critical issue TRI-1: Pay fails',
    )
    expect(copyOf({ kind: 'critical', issueId: I }, { ...f, severity: 'HIGH' }).title).toBe(
      'Urgent issue TRI-1: Pay fails',
    )
  })

  it('a failed retest and a reopen by a new report say to check the fix', () => {
    const f = { reference: 'TRI-1', title: 'Pay fails', projectTitle: 'Shop' }
    expect(copyOf({ kind: 'retestFailed', issueId: I, via: 'execution' }, f)).toEqual({
      title: 'A retest failed on TRI-1',
      body: 'A related test case failed after the fix. Check the fix.',
    })
    expect(copyOf({ kind: 'retestFailed', issueId: I, via: 'report' }, f).body).toBe(
      'A reporter reopened their report after the fix. Check the fix.',
    )
    expect(copyOf({ kind: 'reopened', issueId: I, via: 'newReport' }, f)).toEqual({
      title: 'TRI-1 was reopened',
      body: 'The same bug was reported again after the fix. Check the fix.',
    })
  })
})
