/**
 * Import this FIRST in a test that renders a component using a CSS Module.
 * Under node (tsx, CommonJS) a `.module.css` import returns its class names as
 * themselves (`styles.badge === 'badge'`), so `renderToStaticMarkup` works.
 */
import Module from 'node:module'

const extensions = (Module as unknown as { _extensions: Record<string, unknown> })._extensions
extensions['.css'] = (m: { exports: unknown }) => {
  m.exports = new Proxy({}, { get: (_, k) => (k === '__esModule' ? undefined : String(k)) })
}
