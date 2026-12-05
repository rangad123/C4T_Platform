/**
 * Who gets a Bug Triage notification, and its words (ported from Crowd4Test's triage notify rules). Pure: notify.ts loads the facts
 * and asks these functions.
 *
 *   R1  never the person who acted
 *   R2  no repeat while an identical notice is still unread
 *   R3  "critical" once per bug, ever
 *   R4  at most UNREAD_CAP unread notices per person and project, except critical and assigned
 */
export type TriageEvent = "assigned" | "retest" | "reopened" | "critical" | "duplicates" | "awaiting_review" | "run_finished";

export const UNREAD_CAP = 10;

export type SkipRule = "R1" | "R2" | "R3" | "R4";

export function recipientsOf(event: TriageEvent, f: { targetUserId: string | null; assigneeId: string | null; retesterId: string | null; approvers: string[]; runStarter: string | null }): string[] {
    const one = (id: string | null) => (id ? [id] : []);
    switch (event) {
        case "assigned":
        case "retest":
            return one(f.targetUserId);
        case "reopened":
            return [...one(f.assigneeId), ...one(f.retesterId)];
        case "critical":
        case "duplicates":
        case "awaiting_review":
            return f.approvers;
        case "run_finished":
            return one(f.runStarter);
    }
}

export function applyRules(input: {
    event: TriageEvent;
    actorId: string | null;
    candidates: string[];
    /** People holding an unread notice identical to this one (R2). */
    unreadSame: Set<string>;
    /** People who ever got "critical" for this bug (R3). */
    criticalBefore: Set<string>;
    /** Unread notices per person on this project (R4). */
    unreadInProject: Map<string, number>;
}): { sent: string[]; skipped: { userId: string; rule: SkipRule }[] } {
    const sent: string[] = [];
    const skipped: { userId: string; rule: SkipRule }[] = [];
    for (const id of new Set(input.candidates)) {
        const rule: SkipRule | null =
            id === input.actorId
                ? "R1"
                : input.event === "critical" && input.criticalBefore.has(id)
                  ? "R3"
                  : input.unreadSame.has(id)
                    ? "R2"
                    : input.event !== "critical" && input.event !== "assigned" && (input.unreadInProject.get(id) ?? 0) >= UNREAD_CAP
                      ? "R4"
                      : null;
        if (rule) skipped.push({ userId: id, rule });
        else sent.push(id);
    }
    return { sent, skipped };
}

/** Title (what happened) and body (what to do), plain sentences. */
export function copyOf(
    event: TriageEvent,
    f: { ref: string; bugTitle: string; projectName: string; duplicates: number; run: { status: string; done: number; failed: number; message: string | null } | null },
): { title: string; body: string } {
    switch (event) {
        case "assigned":
            return { title: `${f.ref} was assigned to you`, body: f.bugTitle };
        case "retest":
            return { title: `${f.ref} is ready for your retest`, body: f.bugTitle };
        case "reopened":
            return { title: `${f.ref} was reopened`, body: f.bugTitle };
        case "critical":
            return { title: `Critical bug ${f.ref}: ${f.bugTitle}`, body: `It needs attention first in ${f.projectName}.` };
        case "duplicates":
            return { title: `Possible duplicates of ${f.ref}`, body: `${f.duplicates} possible ${f.duplicates === 1 ? "duplicate" : "duplicates"} to review.` };
        case "awaiting_review":
            return { title: `Bugs need a decision in ${f.projectName}`, body: "Open Bug triage to decide on each one." };
        case "run_finished": {
            const r = f.run;
            if (r?.status !== "done") return { title: `AI triage stopped in ${f.projectName}`, body: r?.message || "Open the project to see why." };
            const analysed = `${r.done} ${r.done === 1 ? "bug" : "bugs"} analysed`;
            return { title: `AI triage finished in ${f.projectName}`, body: r.failed ? `${analysed}, ${r.failed} could not be.` : `${analysed}.` };
        }
    }
}
