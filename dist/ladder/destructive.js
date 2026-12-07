/**
 * Destructive database command patterns for the guard hook and the ladder.
 * Kept here so src/ladder/presets.ts and hooks/guard.mjs (standalone plugin copy)
 * share one list. A test checks the two copies are identical.
 *
 * Commands are normalized before matching: shell quotes and backslash escapes
 * are removed, so `psql -c "DELETE FROM users"` looks like `psql -c DELETE FROM users`.
 * Wrappers such as npx, bunx, pnpm dlx, yarn, and VAR=value prefixes sit before the
 * tool name and do not affect matching.
 */
/** Remove shell quoting so wrapped SQL matches the same patterns as bare SQL. */
export function normalizeCommand(cmd) {
    return cmd
        .replace(/\\(["'`$\\])/g, "$1")
        .replace(/["'`]/g, " ")
        .replace(/\\\n/g, " ");
}
export const DESTRUCTIVE_PATTERNS = [
    // SQL
    String.raw `\bdrop\s+(table|column|schema|database|type|owned|materialized\s+view|view)\b`,
    String.raw `\btruncate\b`,
    // DELETE with no WHERE in the same statement (stops at ; , end of line, && or ||)
    String.raw `\bdelete\s+from\s+(?:only\s+)?[\w.$]+(?:\s*\.\s*[\w$]+)*(?:\s*\*)?(?:\s+(?:as\s+)?(?!(?:where|using|returning|cascade)\b)[\w$]+)?\s*(?:cascade\b\s*)?(?=$|[;\n|&)}])`,
    // Prisma
    String.raw `prisma\s+migrate\s+reset\b`,
    String.raw `prisma\s+db\s+push\b[^;\n]*--(force-reset|accept-data-loss)`,
    String.raw `--accept-data-loss`,
    // Drizzle
    String.raw `drizzle-kit\s+push\b[^;\n]*--force`,
    String.raw `--shadow-database-url`,
    // Supabase
    String.raw `\bsupabase\b[^;\n]*\bdb\s+reset\b`,
    // Other migration tools
    String.raw `\b(alembic|knex|rails|rake|django|flyway)\b[^;\n]*\b(downgrade|rollback|clean|reset|flush)\b`,
    String.raw `\bdropdb\b`,
    // Production targets
    String.raw `\b(prod|production)\b[^\n]*\b(database|db|migrat)`,
];
export function matchDestructive(patterns, text) {
    const hay = normalizeCommand(text);
    return patterns.filter((p) => {
        try {
            return new RegExp(p, "im").test(hay);
        }
        catch {
            return false;
        }
    });
}
//# sourceMappingURL=destructive.js.map