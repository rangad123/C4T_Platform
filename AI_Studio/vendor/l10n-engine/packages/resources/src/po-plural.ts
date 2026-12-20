/**
 * Safe evaluator for the gettext `Plural-Forms: plural=<C expression>` header.
 * The header is untrusted file content, so it is parsed with a tiny precedence-climbing
 * parser over a whitelisted token set — never `eval`/`new Function`.
 */
type Fn = (n: number) => number;

const LEVELS = [['||'], ['&&'], ['==', '!='], ['<', '>', '<=', '>='], ['+', '-'], ['*', '/', '%']];
const b = (x: boolean) => (x ? 1 : 0);

function apply(op: string, a: number, c: number): number {
  switch (op) {
    case '||': return b(!!a || !!c);
    case '&&': return b(!!a && !!c);
    case '==': return b(a === c);
    case '!=': return b(a !== c);
    case '<': return b(a < c);
    case '>': return b(a > c);
    case '<=': return b(a <= c);
    case '>=': return b(a >= c);
    case '+': return a + c;
    case '-': return a - c;
    case '*': return a * c;
    case '/': return c === 0 ? 0 : Math.trunc(a / c);
    default: return c === 0 ? 0 : a % c;
  }
}

export function compilePluralExpression(expr: string): Fn | undefined {
  if (expr.length > 1000) return undefined;
  const toks: string[] = [];
  const re = /\s*(\d+|n|&&|\|\||[=!<>]=|[-+*/%<>!?:()])\s*/y;
  for (let i = 0; i < expr.length; i = re.lastIndex) {
    re.lastIndex = i;
    const m = re.exec(expr);
    if (!m) return undefined;
    toks.push(m[1]);
  }
  let p = 0;
  const fail = (): never => { throw new SyntaxError('bad plural expression'); };
  const ternary = (): Fn => {
    const cond = binary(0);
    if (toks[p] !== '?') return cond;
    p++;
    const yes = ternary();
    if (toks[p++] !== ':') fail();
    const no = ternary();
    return (n) => (cond(n) ? yes(n) : no(n));
  };
  const binary = (level: number): Fn => {
    if (level === LEVELS.length) return unary();
    let left = binary(level + 1);
    while (LEVELS[level].includes(toks[p])) {
      const op = toks[p++];
      const l = left, r = binary(level + 1);
      left = (n) => apply(op, l(n), r(n));
    }
    return left;
  };
  const unary = (): Fn => {
    const t = toks[p++];
    if (t === '!') { const f = unary(); return (n) => b(!f(n)); }
    if (t === '(') { const f = ternary(); if (toks[p++] !== ')') fail(); return f; }
    if (t === 'n') return (n) => n;
    if (t !== undefined && /^\d+$/.test(t)) { const v = Number(t); return () => v; }
    return fail();
  };
  try {
    const f = ternary();
    return p === toks.length ? f : undefined;
  } catch {
    return undefined;
  }
}

const CLDR_ORDER = ['zero', 'one', 'two', 'few', 'many', 'other'];

/**
 * Maps msgstr[i] → CLDR category for `locale`: each index takes the category that
 * Intl.PluralRules picks most often for the integers 0..1000 the header routes to it.
 * Without a usable header, falls back to CLDR order (the common gettext convention).
 */
export function pluralIndexCategories(locale: string, nplurals: number, expr: string | undefined): (Intl.LDMLPluralRule | undefined)[] {
  const rules = new Intl.PluralRules(locale);
  const f = expr ? compilePluralExpression(expr) : undefined;
  if (!f) {
    const cats = rules.resolvedOptions().pluralCategories.slice().sort((x, y) => CLDR_ORDER.indexOf(x) - CLDR_ORDER.indexOf(y));
    return Array.from({ length: nplurals }, (_, i) => cats[i]);
  }
  const votes = Array.from({ length: nplurals }, () => new Map<Intl.LDMLPluralRule, number>());
  for (let n = 0; n <= 1000; n++) {
    const i = f(n);
    if (i >= 0 && i < nplurals) { const c = rules.select(n); votes[i].set(c, (votes[i].get(c) ?? 0) + 1); }
  }
  return votes.map((v) => [...v].sort((x, y) => y[1] - x[1])[0]?.[0]);
}
