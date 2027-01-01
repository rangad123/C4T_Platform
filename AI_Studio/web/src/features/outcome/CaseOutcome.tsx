import { Download, LoaderCircle, Network, OctagonPause, TriangleAlert, X } from "lucide-react";
import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Disclosure, EmptyState } from "../../components/ui";
import { friendlyJobErrors } from "../../lib/labels";
import { routes } from "../../lib/router";
import { adviceOf, maybeSameLine } from "../../../../src/platform/cases/outcome-types";
import { ResultCard, ResultGroup, ResultList, type ResultRow } from "../agent-workspace/Results";
import { agentInputsHref } from "../requirements/AgentInputs";
import { OutcomeTree } from "./OutcomeTree";
import { PRIORITY_LABEL, TYPE_TEXT, alikeTogether, buildTree, casesForNode, kindsLine, lastRunNote, nodeCaseCounts, nodeOfCase, notOpenedLine, outcomeCounts, pagesWithoutCases, plural, searchCases, summaryLine, unplacedCases, worstFirst, type CaseOutcome as Outcome, type CaseOutcomeCase, type CaseOutcomeTreeNode } from "./outcome";
import "./outcome.css";

const ALIKE = "Test cases that may be the same";
/** A case's mark opened: which case it may be, and the way there. */
type Alike = (c: CaseOutcomeCase) => ReactNode;

/** From this many test cases on, the list has a search. */
const SEARCH_FROM = 10;

/**
 * The outcome of a Test Case Generation project (founder 2026-11-19 P3, P7, R8, R15), from little to much: how many test cases and the one
 * download, what a person must look at, the test cases by page (one list: the search and the page tree narrow it), the pages without any,
 * and what would make them better. Nothing else: no pass or fail, no runs of tests, no scripts.
 *
 * `downloadHref` is the workbook's address (GET /api/projects/:id/outcome/workbook); leave it out when the person may not export, and the
 * button is not shown. With `onDownload` the button calls it instead of following the address, so a refused download can show its sentence
 * (a click with a modifier key keeps the browser's own behaviour). `emptyActions` are the actions of the empty state; `find` is what the
 * list is searched for at first.
 */
export function CaseOutcome({ outcome, projectId, downloadHref, onDownload, emptyActions, find }: { outcome: Outcome; projectId: string; downloadHref?: string | null; onDownload?: () => void; emptyActions?: ReactNode; find?: string }) {
    const headingId = useId();
    const { tree, cases } = outcome;
    if (!tree.length && !cases.length)
        return (
            <section className="card" data-testid="case-outcome">
                <Empty outcome={outcome} actions={emptyActions} />
            </section>
        );
    const last = outcome.runs[0];
    const note = lastRunNote(outcome.runs);
    const { technical } = adviceOf(outcome);
    const without = pagesWithoutCases(tree, cases);
    const nodes = tree.length;
    const bare = without.same.length + without.other.length;
    return (
        <div data-testid="case-outcome">
            <ResultCard
                id={headingId}
                title={summaryLine(outcome)}
                summaryTestId="outcome-summary"
                summary={cases.length > 0 && `${bare ? `${nodes - bare} of the ${nodes} ${outcomeCounts(outcome).areas ? "pages and areas" : "pages"} ${nodes - bare === 1 ? "has" : "have"} test cases of ${nodes - bare === 1 ? "its" : "their"} own. ` : ""}${kindsLine(cases)}`}
            >
                {note && (
                    <p className={`oc-note is-${last.status}`} data-testid="outcome-run-note">
                        {last.status === "running" ? <LoaderCircle size={16} className="spin" aria-hidden /> : last.status === "stopped" ? <OctagonPause size={16} aria-hidden /> : <TriangleAlert size={16} aria-hidden />}
                        {note}
                    </p>
                )}
                {downloadHref && outcome.runs.length > 0 && (
                    <div>
                        <a
                            className="btn btn-primary"
                            href={downloadHref}
                            download
                            data-testid="outcome-download"
                            onClick={
                                onDownload &&
                                ((e) => {
                                    e.preventDefault();
                                    onDownload();
                                })
                            }
                        >
                            <Download size={18} aria-hidden />
                            Download test cases
                        </a>
                    </div>
                )}
                <Cases outcome={outcome} projectId={projectId} find={find} />
                {bare > 0 && (
                    <div data-testid="outcome-without">
                        <Disclosure label={`Pages without test cases (${bare})`}>
                            <div className="stack-sm">
                                <PageList note="The same page as one that has test cases, with another filter or number in its address:" nodes={without.same} />
                                <PageList note="No test case starts here. One that starts on another page may still pass through:" nodes={without.other} />
                            </div>
                        </Disclosure>
                    </div>
                )}
                <ResultGroup title="Make these better" testId="outcome-better" rows={betterRows(outcome, projectId)} />
                {technical.length > 0 && (
                    <div data-testid="outcome-missing">
                        <Disclosure label="Technical details">
                            <p className="t-meta" style={{ margin: "0 0 8px" }}>
                                How the AI read the application: what it could not back with the text it cited was left out.
                            </p>
                            <ul className="oc-plain">
                                {technical.map((m, i) => (
                                    <li key={i}>{m}</li>
                                ))}
                            </ul>
                        </Disclosure>
                    </div>
                )}
            </ResultCard>
        </div>
    );
}

/** What needs a person, and the one list of test cases: by page, or flat while a search, a page of the tree or "Show them" narrows it. */
function Cases({ outcome, projectId, find = "" }: { outcome: Outcome; projectId: string; find?: string }) {
    const { tree, cases } = outcome;
    const [selected, setSelected] = useState<string | null>(null);
    const [q, setQ] = useState(find);
    /** The cases one of the buttons asked for, and what they are. */
    const [only, setOnly] = useState<{ title: string; ids: readonly string[] } | null>(null);
    const head = useRef<HTMLHeadingElement>(null);
    const roots = useMemo(() => buildTree(tree), [tree]);
    const counts = useMemo(() => nodeCaseCounts(tree, cases), [tree, cases]);
    const titles = useMemo(() => new Map(tree.map((n) => [n.node, n.title || n.node])), [tree]);
    const titleOf = (c: CaseOutcomeCase) => titles.get(nodeOfCase(c)) ?? c.page;

    const node = tree.find((n) => n.node === selected) ?? null;
    const page = node && outcome.pages.find((p) => p.path === node.page);
    const narrowed = Boolean(node || only || q.trim());
    const shown = (only?.title === ALIKE ? alikeTogether : worstFirst)(searchCases(casesForNode(cases, node ? node.node : null), q, titleOf).filter((c) => !only || only.ids.includes(c.id)));
    const { pages, areas } = outcomeCounts(outcome);
    const heading = narrowed ? `${only?.title ?? "Test cases"}${node ? ` on ${node.title || node.node}` : ""}${q.trim() ? ` matching “${q.trim()}”` : ""}` : areas ? (pages ? "Test cases by page and requirement area" : "Test cases by requirement area") : "Test cases by page";
    const clear = () => (setSelected(null), setQ(""), setOnly(null));
    // The button pressed may go with the list it was in: the list's heading takes the focus.
    const showOnly = (title: string, list: readonly string[]) => (clear(), setOnly({ title, ids: list }), head.current?.focus());
    const alike: Alike = (c) => {
        const here = (c.maybeSame ?? []).filter((id) => cases.some((x) => x.id === id));
        const elsewhere = (c.maybeSame ?? []).filter((id) => !here.includes(id));
        if (!here.length && !elsewhere.length) return null;
        return (
            <div data-testid="case-alike">
                <p style={{ margin: "0 0 8px" }}>{maybeSameLine(c, 10)}, in other words. None is left out: compare them, and use one if they check the same thing.</p>
                {here.length > 0 && (
                    <Button size="sm" onClick={() => showOnly(ALIKE, [c.id, ...here])}>
                        Show them together
                    </Button>
                )}
                {elsewhere.map((id) => (
                    <a key={id} href={routes.projectCase(projectId, id)} style={{ marginRight: 12 }}>
                        Open {id}
                    </a>
                ))}
            </div>
        );
    };

    const unplaced = unplacedCases(tree, cases);
    const groups = tree.filter((n) => counts.get(n.node)).map((n) => groupRow(n.node, n.title || n.node, n.page, casesForNode(cases, n.node), alike, outcome.pages.find((p) => p.path === n.page)?.purpose));
    if (unplaced.length) groups.push(groupRow("\u0000", "Not tied to a page", "", unplaced, alike));

    return (
        <>
            <ResultGroup title="Look at these first" testId="outcome-first" rows={firstRows(outcome, showOnly)} />
            <div className="stack-sm" data-testid="outcome-cases">
                <div className="oc-cases-head">
                    <h4 className="t-card" style={{ margin: 0, overflowWrap: "anywhere" }} aria-live="polite" ref={head} tabIndex={-1}>
                        {heading} ({shown.length})
                    </h4>
                    {narrowed && (
                        <Button size="sm" variant="ghost" icon={X} onClick={clear}>
                            Show all
                        </Button>
                    )}
                </div>
                {cases.length > SEARCH_FROM && <input className="input" type="search" placeholder="Search test cases" aria-label="Search test cases" value={q} onChange={(e) => setQ(e.target.value)} />}
                {pages > 0 && (
                    <Disclosure label={`Page tree (${plural(pages, "page")})`}>
                        <p className="t-meta" style={{ margin: "0 0 8px" }}>
                            How the pages lead to each other. Choose one to see only its test cases.
                        </p>
                        <OutcomeTree roots={roots} counts={counts} selected={selected} onSelect={setSelected} label={areas ? "Pages and requirement areas" : "Pages of the application"} />
                    </Disclosure>
                )}
                {node?.page && (
                    <p className="oc-page-line">
                        <span className="oc-mono">{page?.url || node.page}</span>
                        {page?.purpose && <span>{page.purpose}</span>}
                    </p>
                )}
                {!narrowed ? (
                    groups.length > 0 ? (
                        <ResultList rows={groups} testId="case-group" />
                    ) : (
                        <p className="t-meta">No test cases yet.</p>
                    )
                ) : shown.length > 0 ? (
                    <ResultList rows={shown.map((c) => caseRow(c, alike, node ? undefined : titleOf(c)))} testId="case-row" />
                ) : (
                    <p className="t-meta">{q.trim() ? "No test case matches." : "No test case starts on this page."}</p>
                )}
            </div>
        </>
    );
}

/** One page (or requirement area) with its test cases inside, critical first. */
function groupRow(id: string, title: string, path: string, cases: CaseOutcomeCase[], alike: Alike, purpose?: string): ResultRow {
    const n = (f: (c: CaseOutcomeCase) => unknown) => cases.filter(f).length;
    const critical = n((c) => c.priority === "critical");
    const look = n((c) => c.flags?.length);
    return {
        id,
        title,
        where: [path && path !== title ? path : "", plural(cases.length, "test case"), critical && `${critical} critical`, look && `${look} ${look === 1 ? "needs" : "need"} a look`].filter(Boolean).join(" · "),
        what: purpose,
        extra: (
            <div className="oc-nest">
                <ResultList rows={worstFirst(cases).map((c) => caseRow(c, alike))} testId="case-row" />
            </div>
        ),
    };
}

/** One test case: its title and priority; open, its steps and what should happen. `page` is named where the list is not by page. */
function caseRow(c: CaseOutcomeCase, alike: Alike, page?: string): ResultRow {
    return {
        id: c.id,
        title: c.title,
        where: [c.id, `${PRIORITY_LABEL[c.priority]} priority`, c.type === "manual" && "Manual", page, c.start && `starts on ${c.start}`, maybeSameLine(c, 2)].filter(Boolean).join(" · "),
        badge: c.flags?.length ? { tone: "warning", label: "Needs a look" } : undefined,
        what: <CaseDetail c={c} />,
        extra: alike(c),
    };
}

/** What a person must see before using the test cases: each is one row, opened for the why and what to do. */
function firstRows(o: Outcome, show: (title: string, ids: readonly string[]) => void): ResultRow[] {
    const flagged = o.cases.filter((c) => c.flags?.length);
    const why = new Map<string, string[]>();
    for (const c of flagged) for (const f of c.flags!) why.set(f, [...(why.get(f) ?? []), c.id]);
    const alike = o.cases.filter((c) => c.maybeSame?.length);
    const uncovered = o.uncovered ?? [];
    const notOpened = notOpenedLine(o.notOpened);
    return [
        ...(flagged.length
            ? [
                  {
                      id: "flagged",
                      title: `${plural(flagged.length, "test case needs", "test cases need")} a look`,
                      what: (
                          <ul className="oc-plain" data-testid="outcome-flags">
                              {[...why].map(([f, ids]) => (
                                  <li key={f}>
                                      {f}: {ids.join(", ")}
                                  </li>
                              ))}
                          </ul>
                      ),
                      fix: `Complete ${flagged.length === 1 ? "it" : "them"} in the downloaded workbook before anyone uses ${flagged.length === 1 ? "it" : "them"}.`,
                      extra: (
                          <div>
                              <Button size="sm" onClick={() => show("Test cases that need a look", flagged.map((c) => c.id))}>
                                  {flagged.length === 1 ? "Show it" : "Show them"}
                              </Button>
                          </div>
                      ),
                  },
              ]
            : []),
        ...(uncovered.length
            ? [
                  {
                      id: "uncovered",
                      title: `${plural(uncovered.length, "requirement has", "requirements have")} no test case`,
                      what: (
                          <ul className="oc-plain" data-testid="outcome-uncovered">
                              {uncovered.map((r) => (
                                  <li key={r.ref}>
                                      <span className="oc-mono">{r.ref}</span> {r.title}
                                  </li>
                              ))}
                          </ul>
                      ),
                      fix: `Run the agent again, or write ${uncovered.length === 1 ? "one" : "them"} by hand.`,
                  },
              ]
            : []),
        ...(notOpened
            ? [
                  {
                      id: "not-opened",
                      title: notOpened,
                      what: (
                          <div className="stack-sm" data-testid="outcome-not-opened">
                              <p style={{ margin: 0 }}>{o.notOpened === 1 ? "It has no test cases and is not counted as a page." : "They have no test cases and are not counted as pages."}</p>
                              {(o.notOpenedPaths?.length ?? 0) > 0 && <PathList paths={o.notOpenedPaths!} />}
                          </div>
                      ),
                      fix: `Open ${o.notOpened === 1 ? "it" : "them"} yourself. If ${o.notOpened === 1 ? "it" : "they"} should work, run the agent again.`,
                  },
              ]
            : []),
        ...(alike.length
            ? [
                  {
                      id: "alike",
                      title: plural(alike.length, "test case may be the same as another one", "test cases may be the same as another one"),
                      what: "They say much the same in other words. All are kept and counted, because two alike test cases can still check different things.",
                      fix: "Compare them, and leave out of the downloaded workbook the ones you do not need.",
                      extra: (
                          <div>
                              <Button size="sm" onClick={() => show(ALIKE, alike.map((c) => c.id))}>
                                  Show them
                              </Button>
                          </div>
                      ),
                  },
              ]
            : []),
        ...adviceOf(o).broken.map((text) => ({ id: text, title: text.split(": ")[0]!, what: text })),
    ];
}

/** The things a person can add so the next run writes better test cases. */
function betterRows(o: Outcome, projectId: string): ResultRow[] {
    const advice = adviceOf(o);
    return [
        ...(advice.requirements
            ? [
                  {
                      id: "requirements",
                      title: "Add a requirements document",
                      what: "Without one, the test cases say what the application does today, not what it should do.",
                      extra: <a href={routes.requirements(projectId)}>Open Requirements</a>,
                  },
              ]
            : []),
        ...(advice.api
            ? [
                  {
                      id: "api",
                      title: "Add the API description",
                      what: "With an OpenAPI document the agent sees every operation the application’s API offers, not only the ones the pages called.",
                      extra: <a href={agentInputsHref(projectId)}>Open What the agents need</a>,
                  },
              ]
            : []),
    ];
}

function PathList({ paths }: { paths: string[] }) {
    return (
        <ul className="oc-plain oc-mono">
            {paths.map((p) => (
                <li key={p}>{p}</li>
            ))}
        </ul>
    );
}

function PageList({ note, nodes }: { note: string; nodes: CaseOutcomeTreeNode[] }) {
    if (!nodes.length) return null;
    return (
        <>
            <p style={{ margin: 0 }}>{note}</p>
            <ul className="oc-plain">
                {nodes.map((n) => (
                    <li key={n.node}>
                        {n.title && n.title !== n.node && `${n.title} `}
                        <span className="oc-mono">{n.node}</span>
                    </li>
                ))}
            </ul>
        </>
    );
}

/** "The AI’s answers could not be used: …" with a space after, or nothing when no reason was stored. */
function failedWhy(reason: string | undefined): string {
    const why = friendlyJobErrors(reason)[0];
    return why ? `${why.title}: ${why.body} ` : "";
}

function Empty({ outcome, actions }: { outcome: Outcome; actions?: ReactNode }) {
    const last = outcome.runs[0];
    if (last?.status === "running")
        return (
            <EmptyState icon={LoaderCircle} title="Exploring the application">
                Pages and test cases appear here as the run finds them.
            </EmptyState>
        );
    if (last)
        return (
            <EmptyState icon={OctagonPause} title={last.status === "stopped" ? "The run was stopped before it found a page" : "The run ended before it found a page"} actions={actions}>
                {/* Why it ended, in the Runs tab's words (fresh review a6). */}
                {last.status === "failed" && failedWhy(last.reason)}
                Explore again to build the map of the application and write its test cases.
            </EmptyState>
        );
    return (
        <EmptyState icon={Network} title="Not explored yet" actions={actions}>
            Explore the application. We will build a map of its pages and write test cases for each one.
        </EmptyState>
    );
}

function CaseDetail({ c }: { c: CaseOutcomeCase }) {
    const flags = c.flags ?? [];
    const data = c.testData ?? [];
    return (
        <div className="oc-detail">
            {flags.length > 0 && (
                <ul className="oc-flags" data-testid="case-flags">
                    {flags.map((f, i) => (
                        <li key={i}>{f}</li>
                    ))}
                </ul>
            )}
            <Lines label="Before you start" lines={c.preconditions} />
            {c.steps.length > 0 && (
                <div>
                    <span className="oc-label">Steps</span>
                    <ol className="oc-steps">
                        {c.steps.map((s, i) => (
                            <li key={i}>
                                <span>{s.action}</span>
                                {s.expected && <span className="oc-expect">Expected: {s.expected}</span>}
                            </li>
                        ))}
                    </ol>
                </div>
            )}
            {data.length > 0 && (
                <div>
                    <span className="oc-label">Test data</span>
                    <ul className="oc-data">
                        {data.map((d, i) => (
                            <li key={i}>
                                <span className={`badge ${d.kind === "valid" ? "badge-neutral" : "badge-brand"}`}>{DATA_KIND[d.kind]}</span> {d.field}:{" "}
                                {d.missing ? <mark className="oc-data-missing">Missing, fill in before running</mark> : <span className="oc-mono">{d.value || "(empty)"}</span>}
                            </li>
                        ))}
                    </ul>
                </div>
            )}
            <Lines label="Expected result" lines={c.expected} />
            <Lines label="Requirement" lines={c.requirement ? [c.requirement] : []} />
            <p className="t-meta" style={{ margin: 0 }}>
                {TYPE_TEXT[c.type]}
            </p>
        </div>
    );
}

const DATA_KIND = { valid: "Valid", invalid: "Invalid", boundary: "Boundary" } as const;

function Lines({ label, lines }: { label: string; lines: string[] }) {
    if (!lines.length) return null;
    return (
        <div>
            <span className="oc-label">{label}</span>
            {lines.length === 1 ? (
                <p style={{ margin: 0 }}>{lines[0]}</p>
            ) : (
                <ul>
                    {lines.map((l, i) => (
                        <li key={i}>{l}</li>
                    ))}
                </ul>
            )}
        </div>
    );
}
