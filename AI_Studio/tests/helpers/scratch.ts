import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../../src/config.js";

/** A fresh folder under .validation, which is git-ignored and so missing in a fresh checkout. */
export function scratchDir(prefix: string): string {
    const root = path.join(REPO_ROOT, ".validation");
    fs.mkdirSync(root, { recursive: true });
    return fs.mkdtempSync(path.join(root, prefix));
}
