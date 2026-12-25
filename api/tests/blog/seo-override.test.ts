import { describe, expect, it } from 'vitest'
import { updatePostSchema } from '../../src/modules/blog/blog-posts.schema.js'

/**
 * The SEO title and description are overrides: blank means "use the post
 * title / excerpt". A cleared box must reach the post as null, which the
 * public page falls back from; '' would be kept and shown as an empty title.
 */
describe('updatePostSchema SEO overrides', () => {
  it('turns a cleared box into null', () => {
    const parsed = updatePostSchema.parse({ seoTitle: '  ', seoDescription: '' })
    expect(parsed.seoTitle).toBeNull()
    expect(parsed.seoDescription).toBeNull()
  })

  it('keeps a written override and leaves an absent one untouched', () => {
    const parsed = updatePostSchema.parse({ seoTitle: 'Short title' })
    expect(parsed.seoTitle).toBe('Short title')
    expect(parsed.seoDescription).toBeUndefined()
  })
})
