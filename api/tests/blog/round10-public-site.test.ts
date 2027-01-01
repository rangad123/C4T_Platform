import { beforeAll, describe, expect, it } from 'vitest'
import { BlogPostStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { anon } from '../helpers/client.js'

/** Round 10, public-site lane: what the public blog reads return. */

let w: World

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
})

describe('a scheduled post whose time has come', () => {
  it('reads as published, with its date, on the very first visit', async () => {
    const due = new Date(Date.now() - 60_000)
    await prisma.blogPost.create({
      data: {
        title: 'Goes out at nine',
        slug: 'goes-out-at-nine',
        content: '<p>Hello</p>',
        authorId: w.admin.id,
        status: BlogPostStatus.SCHEDULED,
        scheduledAt: due,
      },
    })

    const res = await anon().get('/v1/blog/posts/goes-out-at-nine')
    expect(res.status).toBe(200)
    // The page shows "Scheduled — preview only" and a noindex tag for anything else.
    expect(res.body.data.status).toBe('PUBLISHED')
    expect(res.body.data.publishedAt).toBe(due.toISOString())
  })

  it('carries its date in the list on the first read too', async () => {
    const due = new Date(Date.now() - 30_000)
    await prisma.blogPost.create({
      data: {
        title: 'Listed at ten',
        slug: 'listed-at-ten',
        content: '<p>Hello</p>',
        authorId: w.admin.id,
        status: BlogPostStatus.SCHEDULED,
        scheduledAt: due,
      },
    })

    const res = await anon().get('/v1/blog/posts?search=Listed%20at%20ten')
    expect(res.status).toBe(200)
    expect(res.body.data).toHaveLength(1)
    expect(res.body.data[0].publishedAt).toBe(due.toISOString())
  })
})

describe('a post in a retired category', () => {
  it('says the category is retired, so the page does not link to its 404', async () => {
    const category = await prisma.blogCategory.create({
      data: { name: 'Old news', slug: 'old-news', isActive: false },
    })
    await prisma.blogPost.create({
      data: {
        title: 'Filed under old news',
        slug: 'filed-under-old-news',
        content: '<p>Hello</p>',
        authorId: w.admin.id,
        status: BlogPostStatus.PUBLISHED,
        publishedAt: new Date(),
        categoryId: category.id,
      },
    })

    const page = await anon().get('/v1/blog/categories/old-news')
    expect(page.status).toBe(404)

    const res = await anon().get('/v1/blog/posts/filed-under-old-news')
    expect(res.status).toBe(200)
    expect(res.body.data.category).toEqual({ name: 'Old news', slug: 'old-news', isActive: false })
  })
})
