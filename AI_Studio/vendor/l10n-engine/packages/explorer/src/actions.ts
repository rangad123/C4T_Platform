// Candidate actions and the safety policy. Pure: no browser imports.
import type { FormInfo, PageSnapshot, UiElement } from './state.ts';
import { normalizeUrl } from './state.ts';
import { inputVariants } from './inputs.ts';

export type Action =
  | { kind: 'navigate'; url: string }
  | { kind: 'click'; elementId: string }
  | { kind: 'fill'; elementId: string; value: string; variant: string }
  | { kind: 'submit'; formId: string }
  | { kind: 'switch-locale'; locale: string }
  | { kind: 'reload' }
  | { kind: 'back' };

export interface Policy {
  /** Backed by @l10n/browser parseScope in the runner. */
  scopeAllows(url: string): boolean;
  /** true ONLY for dedicated benchmark apps. */
  dataChangingAllowed: boolean;
}

/** Stable reason codes (coverage keys them). */
export type DenyReason =
  | 'out-of-scope' | 'non-http' | 'download' | 'destructive' | 'data-changing' | 'ambiguous-submit'
  | 'password-field' | 'file-input' | 'unknown-element' | 'not-interactable';

export type PolicyResult = { allowed: true } | { allowed: false; reason: DenyReason; detail: string };

/** Stable identity of an action (key order fixed per kind). */
export function actionKey(a: Action): string {
  switch (a.kind) {
    case 'navigate': return `navigate ${normalizeUrl(a.url)}`;
    case 'click': return `click ${a.elementId}`;
    case 'fill': return `fill ${a.elementId} ${a.variant}`;
    case 'submit': return `submit ${a.formId}`;
    case 'switch-locale': return `switch-locale ${a.locale}`;
    default: return a.kind;
  }
}

const CLICKABLE_ROLES = new Set(['button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'switch', 'checkbox', 'radio', 'combobox', 'treeitem']);
const FILLABLE_TAGS = new Set(['input', 'textarea']);

/** Every action the page offers (links become clicks; `navigate` is for URLs the runner discovers elsewhere). Unsafe ones are included on purpose so checkPolicy can deny and coverage count them. */
/** `tick` (T108) runs before each element; it may throw to stop (the explorer's deadline). */
export function candidateActions(s: PageSnapshot, locales: string[], seed = 0, tick?: () => void): Action[] {
  const out: Action[] = [];
  const urls = new Set<string>();
  for (const e of s.elements) {
    tick?.();
    if (!e.visible || !e.enabled) continue;
    const tag = e.tag.toLowerCase();
    if (e.href !== undefined) {
      // Links are clicks (not navigations) so the policy also sees the label and the download attribute.
      const url = resolve(e.href, s.url);
      const key = url && normalizeUrl(url);
      if (key && key !== normalizeUrl(s.url) && urls.has(key)) continue; // one link per target URL
      if (key) urls.add(key);
      out.push({ kind: 'click', elementId: e.id });
    } else if (FILLABLE_TAGS.has(tag) && !isButtonType(e.inputType)) {
      const variants = inputVariants(e, s.locale, seed);
      if (variants.length) for (const v of variants) out.push({ kind: 'fill', elementId: e.id, ...v });
      else out.push({ kind: 'click', elementId: e.id }); // checkbox, radio, file, password (denied by policy)…
    } else if (CLICKABLE_ROLES.has(e.role) || tag === 'button' || tag === 'summary' || tag === 'select') {
      out.push({ kind: 'click', elementId: e.id });
    }
  }
  for (const f of s.forms) out.push({ kind: 'submit', formId: f.id });
  for (const l of locales) if (l !== s.locale) out.push({ kind: 'switch-locale', locale: l });
  out.push({ kind: 'reload' }, { kind: 'back' });
  return out;
}

function resolve(href: string, base: string): string | undefined {
  try {
    return new URL(href, base).toString();
  } catch {
    return undefined;
  }
}

const isButtonType = (t?: string) => t === 'submit' || t === 'button' || t === 'reset' || t === 'image';

/** A click that submits a form: <input type=submit|image>, or a <button> in a form without type="button"/"reset". */
export function submitsForm(e: UiElement): boolean {
  if (!e.formId) return false;
  if (e.inputType === 'submit' || e.inputType === 'image') return true;
  return e.tag.toLowerCase() === 'button' && (e.inputType === undefined || e.inputType === 'submit');
}

// Downloads are never followed: archives, installers, disk images, documents (PDF/Office) and media.
// PDF is included: it leaves the localized UI under test and headless Chromium downloads it.
const DOWNLOAD_EXT = /\.(exe|msi|dmg|pkg|deb|rpm|apk|appimage|zip|rar|7z|tar|gz|tgz|bz2|xz|iso|img|bin|pdf|docx?|xlsx?|pptx?|odt|ods|csv|mp3|mp4|mov|avi|wav|mkv)$/i;

// Path/query tokens of destructive or session-ending endpoints: /logout, /user/1/delete, ?action=delete, logout.php
const DESTRUCTIVE_HREF = /(^|[^a-z])(log-?out|log-?off|sign-?out|delete|remove|destroy|unsubscribe|deactivate|checkout|purchase|pay|buy)([^a-z]|$)/;

// Secondary signal only (structure comes first). Small on purpose; matched on the accessible name.
// Latin/Cyrillic entries match whole words; other scripts match as substrings (no word spaces in CJK).
const DESTRUCTIVE_WORDS = [
  // en
  'delete', 'remove', 'log out', 'logout', 'sign out', 'pay', 'pay now', 'buy', 'buy now', 'purchase', 'checkout', 'place order', 'subscribe', 'unsubscribe',
  // de
  'löschen', 'entfernen', 'abmelden', 'bezahlen', 'kaufen', 'jetzt kaufen', 'bestellen', 'abonnieren', 'kündigen',
  // fr
  'supprimer', 'retirer', 'déconnexion', 'se déconnecter', 'payer', 'acheter', 'commander', "s'abonner", 'se désabonner',
  // es
  'eliminar', 'borrar', 'cerrar sesión', 'pagar', 'comprar', 'suscribirse', 'darse de baja',
  // it
  'elimina', 'rimuovi', 'esci', 'paga', 'acquista', 'abbonati', 'disiscriviti',
  // pt
  'excluir', 'apagar', 'remover', 'sair', 'assinar',
  // ru
  'удалить', 'выйти', 'оплатить', 'купить', 'заказать', 'подписаться', 'отписаться',
  // ar
  'حذف', 'إزالة', 'تسجيل الخروج', 'ادفع', 'دفع', 'شراء', 'اشترك',
  // he
  'מחק', 'הסר', 'התנתק', 'שלם', 'תשלום', 'קנה', 'הירשם',
  // fa
  'خروج', 'پرداخت', 'خرید',
  // ja
  '削除', 'ログアウト', '購入', '支払', '注文', '登録解除',
  // zh
  '删除', '刪除', '移除', '退出', '登出', '注销', '支付', '付款', '购买', '購買', '订阅', '下单',
  // ko
  '삭제', '제거', '로그아웃', '결제', '구매', '주문', '구독',
];
const WORD_PATTERNS = DESTRUCTIVE_WORDS.map((w) => /^[\p{Script=Latin}\p{Script=Cyrillic}\s']+$/u.test(w)
  ? { w, re: new RegExp(`(?<![\\p{L}\\p{N}])${w}(?![\\p{L}\\p{N}])`, 'u') }
  : { w, re: new RegExp(w, 'u') });

function destructiveWord(name: string): string | undefined {
  const n = name.normalize('NFC').toLocaleLowerCase();
  return WORD_PATTERNS.find((p) => p.re.test(n))?.w;
}

function destructiveHref(url: URL): boolean {
  let path = url.pathname + url.search;
  try {
    path = decodeURIComponent(path);
  } catch { /* malformed escape: test the raw string */ }
  return DESTRUCTIVE_HREF.test(path.toLowerCase());
}

/** The policy's destructive-URL test, for the network guard (requests the snapshot never showed). */
export function isDestructiveUrl(raw: string): boolean {
  try {
    return destructiveHref(new URL(raw));
  } catch {
    return false;
  }
}

const deny = (reason: DenyReason, detail: string): PolicyResult => ({ allowed: false, reason, detail });
const ALLOW: PolicyResult = { allowed: true };

function checkUrl(raw: string, base: string, p: Policy, el?: UiElement): PolicyResult {
  let u: URL;
  try {
    u = new URL(raw, base);
  } catch {
    return deny('non-http', `unparseable URL ${JSON.stringify(raw)}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return deny('non-http', `${u.protocol} URL`);
  if (!p.scopeAllows(u.toString())) return deny('out-of-scope', `${u.host} is not in scope`);
  if (el?.download) return deny('download', 'link has the download attribute');
  if (DOWNLOAD_EXT.test(u.pathname)) return deny('download', `file extension in ${u.pathname}`);
  if (!p.dataChangingAllowed && destructiveHref(u)) return deny('destructive', `destructive URL pattern in ${u.pathname}${u.search}`);
  return ALLOW;
}

/** T105: the page lookups checkPolicy needs, built once per snapshot so a step does not rescan the page per candidate.
 *  First match wins (as Array.find did); form fields keep page order (as Array.filter did). Rebuild after the snapshot changes. */
export interface PolicyIndex { byId: Map<string, UiElement>; byForm: Map<string | undefined, UiElement[]>; forms: Map<string, FormInfo> }
export function policyIndex(s: PageSnapshot): PolicyIndex {
  const ix: PolicyIndex = { byId: new Map(), byForm: new Map(), forms: new Map() };
  for (const e of s.elements) {
    if (!ix.byId.has(e.id)) ix.byId.set(e.id, e);
    const f = ix.byForm.get(e.formId);
    if (f) f.push(e); else ix.byForm.set(e.formId, [e]);
  }
  for (const f of s.forms) if (!ix.forms.has(f.id)) ix.forms.set(f.id, f);
  return ix;
}

function checkSubmit(formId: string, s: PageSnapshot, p: Policy, ix: PolicyIndex): PolicyResult {
  const fields = ix.byForm.get(formId) ?? [];
  if (fields.some((e) => e.inputType === 'password')) return deny('password-field', `form ${formId} has a password field (no credential guessing)`);
  if (fields.some((e) => e.inputType === 'file')) return deny('file-input', `form ${formId} has a file input`);
  const form = ix.forms.get(formId);
  let target = form?.action ?? undefined;
  if (form?.method === 'get' && form.fields) {
    // A GET submit navigates to action?fields: hidden inputs like action=delete must face the same href test as links.
    try {
      const u = new URL(form.action ?? s.url, s.url);
      u.search = new URLSearchParams(form.fields.map((f) => [f.name, f.value])).toString();
      target = u.href;
    } catch { /* unparseable action: checkUrl below denies it */ }
  }
  if (target) {
    const r = checkUrl(target, s.url, p);
    if (!r.allowed) return r;
  }
  if (p.dataChangingAllowed) return ALLOW;
  const method = form?.method ?? null;
  if (method === null) return deny('ambiguous-submit', `form ${formId} method is unknown`);
  if (method !== 'get' && method !== 'dialog') return deny('data-changing', `form ${formId} uses ${method.toUpperCase()}`);
  for (const e of fields) {
    const w = submitsForm(e) || e.role === 'button' ? destructiveWord(e.name) : undefined;
    if (w) return deny('destructive', `submit control "${e.name}" matches "${w}"`);
  }
  return ALLOW;
}

/** `ix` must be policyIndex(s) of this same, unchanged snapshot; pass it when checking many actions on one page. */
export function checkPolicy(a: Action, s: PageSnapshot, p: Policy, ix?: PolicyIndex): PolicyResult {
  switch (a.kind) {
    case 'navigate': return checkUrl(a.url, s.url, p);
    case 'submit': return checkSubmit(a.formId, s, p, ix ?? policyIndex(s));
    case 'switch-locale': case 'reload': case 'back': return ALLOW;
  }
  ix ??= policyIndex(s);
  const e = ix.byId.get(a.elementId);
  if (!e) return deny('unknown-element', `no element ${a.elementId}`);
  if (!e.visible || !e.enabled) return deny('not-interactable', `${a.elementId} is hidden or disabled`);
  if (e.inputType === 'password') return deny('password-field', 'no credential guessing');
  if (e.inputType === 'file') return deny('file-input', 'file uploads are not exercised');
  if (a.kind === 'fill') return ALLOW;
  if (e.href !== undefined) {
    const r = checkUrl(e.href, s.url, p, e);
    if (!r.allowed) return r;
  }
  if (submitsForm(e)) return checkSubmit(e.formId!, s, p, ix);
  const w = p.dataChangingAllowed ? undefined : destructiveWord(e.name);
  return w ? deny('destructive', `control "${e.name}" matches "${w}"`) : ALLOW;
}
