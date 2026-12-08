import type { Metadata } from 'next'
import { Button, CtaBanner, Hero, Icon, Section, SectionHeader, Tag } from '@/components/ds'
import { DeepBand, TickList } from '@/components/sections/blocks'
import s from '@/components/sections/sections.module.css'
import { buildMetadata } from '@/lib/seo/metadata'
import { CLOSING_CTA, COMPANY_CTAS, COMPANY_SECTIONS, TRUST_PAGE } from '@/content'

const PATH = '/company/trust'

export const metadata: Metadata = buildMetadata(PATH)

/**
 * The trust centre, ported from `TrustPage` in `design/site/pages.jsx`.
 *
 * It is where a buyer's security reviewer goes, so every line must be true. It
 * claims no certification: the company holds none.
 *
 * The "documentation available on request" chips are not links, deliberately —
 * none of those documents exists yet, and a link to a 404 on this page is worse
 * than no link.
 */
export default function TrustPage() {
  return (
    <>
      <Hero
        className={s.deep}
        tone="inverse"
        align="center"
        media={false}
        eyebrow={TRUST_PAGE.eyebrow}
        title={TRUST_PAGE.title}
        description={TRUST_PAGE.description}
        primaryCta={COMPANY_CTAS.trust.primary}
        primaryHref="/book-a-demo"
        secondaryCta={COMPANY_CTAS.trust.secondary}
        secondaryHref="/book-a-demo"
      />

      {/* ─── The four panels ─────────────────────────────────────────────── */}
      <Section>
        <div
          className="c4t-grid-2"
          style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: 'var(--space-grid-gap)',
          }}
        >
          {TRUST_PAGE.groups.map((group) => (
            <div
              key={group.title}
              style={{
                background: 'var(--surface-sunken)',
                border: '1px solid var(--border-default)',
                borderRadius: 'var(--radius-panel)',
                padding: 40,
              }}
            >
              <Icon name={group.icon} size={24} style={{ color: 'var(--accent-base)' }} />
              <h2
                className="c4t-heading-lg"
                style={{ margin: '20px 0 24px', color: 'var(--text-primary)' }}
              >
                {group.title}
              </h2>
              <TickList items={group.items} />
            </div>
          ))}
        </div>
      </Section>

      {/* ─── On request ──────────────────────────────────────────────────── */}
      <Section tone="inverse" className={s.deep}>
        <SectionHeader tone="inverse" {...COMPANY_SECTIONS.trustDocs} />
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 40 }}>
          {TRUST_PAGE.docs.map((doc) => (
            <Tag key={doc} tone="inverse">
              {doc}
            </Tag>
          ))}
        </div>
        <div style={{ marginTop: 40 }}>
          <Button variant="inverse" iconRight="arrow-right" href="/book-a-demo">
            {COMPANY_CTAS.trust.primary}
          </Button>
        </div>
      </Section>

      <DeepBand>
        <CtaBanner tone="inverse" style={{ background: 'transparent' }} {...CLOSING_CTA} />
      </DeepBand>
    </>
  )
}
