/**
 * The Node.js imports generated scripts carry, written once: the generators paste exactly these lines, and the code-test guard
 * (custom/guard.ts) trusts exactly these lines, so a generated test that is taken over or imported from Git passes as it is.
 * The same modules imported any other way (another name, other members) are still refused.
 */
export const TOTP_IMPORT = 'import { createHmac } from "node:crypto";\n';
export const CLEANUP_IMPORTS = 'import * as cleanupFs from "node:fs";\nimport * as cleanupPath from "node:path";\n';
export const RISKY_FS_IMPORT = 'import * as riskyFs from "node:fs";\n';
export const TLS_IMPORT = 'import * as tls from "node:tls";\n';
export const UPLOAD_IMPORTS = 'import { copyFileSync as testFileCopy, existsSync as testFileExists, mkdirSync as testFileMkdir, readFileSync as testFileRead } from "node:fs";\nimport { join as testFileJoin } from "node:path";\n';

export const GENERATED_NODE_IMPORTS = TOTP_IMPORT + CLEANUP_IMPORTS + RISKY_FS_IMPORT + TLS_IMPORT + UPLOAD_IMPORTS;
