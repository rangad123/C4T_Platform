/** Two answers that are one value written differently: the same trimmed text, the same number, or the same instant. */
export function sameValueAs(a: unknown, b: unknown): boolean {
    if (a === undefined || b === undefined) return false;
    if (typeof a === "string" && typeof b === "string" && a.trim() === b.trim()) return true;
    const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
    if (Number.isFinite(num(a)) && num(a) === num(b)) return true;
    const isDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/i.test(v.trim());
    // A date-time without a zone is read as UTC, as a date alone is: the server's own time zone must not decide.
    const utc = (s: string) => (/z$|[+-]\d{2}:?\d{2}$/i.test(s) || !/[T ]/.test(s) ? s : `${s.replace(" ", "T")}Z`);
    const when = (v: unknown) => (typeof v === "number" ? v : isDate(v) ? Date.parse(utc(String(v).trim())) : NaN);
    return (isDate(a) || isDate(b)) && Number.isFinite(when(a)) && when(a) === when(b);
}
