/**
 * Running text made inert in GitHub Markdown, since it carries what the app showed: no @mention (GitHub would notify that account), no
 * #n cross-link to another issue, no link, image or formatting. An e-mail address keeps its @ (GitHub mentions only after a non-word).
 */
export const inert = (s: string): string =>
    s
        .replace(/[\\`*_[\]<>|~]/g, "\\$&")
        .replace(/(?<!\w)@(?=\w)/g, "@\u200b")
        .replace(/#(?=\d)/g, "#\u200b");
