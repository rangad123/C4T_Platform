/** Where an imported test came from. */

export interface GitProvenance {
    /** Host (and port) of the repository, as shown to people. */
    host: string;
    /** `owner/repo` on that host. */
    path: string;
    ref: string;
    commit: string;
    importedAt: string;
    /** The link to the stored repository row, and the file inside the repository. */
    repoId: string;
    file: string;
}

export function buildProvenance(p: { host: string; path: string; ref: string; commit: string; repoId: string; file: string; now?: Date }): GitProvenance {
    return { host: p.host, path: p.path, ref: p.ref, commit: p.commit, importedAt: (p.now ?? new Date()).toISOString(), repoId: p.repoId, file: p.file };
}
