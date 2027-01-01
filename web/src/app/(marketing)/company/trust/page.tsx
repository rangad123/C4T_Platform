import type { Metadata } from 'next'
import { CtaBanner, Hero, Icon, Section } from '@/components/ds'
import { DeepBand, TickList } from '@/components/sections/blocks'
import s from '@/components/sections/sections.module.css'
import { buildMetadata } from '@/lib/seo/metadata'
import { CLOSING_CTA, COMPANY_CTAS, TRUST_PAGE } from '@/content'

const PATH = '/company/trust'

export const metadata: Metadata = buildMetadata(PATH)

/**
 * The trust centre, ported from `TrustPage` in `design/site/pages.jsx`.
 *
 * It is where a buyer's security reviewer goes, so every line must be true. It
 * claims no certification (the company holds none) and offers no document that
 * does not exist.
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

      <DeepBand>
        <CtaBanner tone="inverse" style={{ background: 'transparent' }} {...CLOSING_CTA} />
      </DeepBand>
    </>
  )
}
