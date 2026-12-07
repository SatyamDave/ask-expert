/**
 * Niche presets: prompts and escalation triggers tuned for one kind of work.
 * v0.2 ships one niche: Postgres schema migrations run by coding agents
 * (Prisma, Drizzle, Alembic, Rails, Django, TypeORM, Knex, Flyway, Supabase).
 */

export interface Preset {
  id: string;
  title: string;
  /** System prompt for both model tiers. */
  system: string;
  /** Regexes (case-insensitive) that always send the question to a human. */
  alwaysHuman: string[];
  /** Default category used when the agent leaves it as "general". */
  category: string;
}

const JSON_CONTRACT = `Reply with ONE JSON object and nothing else:
{"answer": string, "confidence": number 0..1, "risk": "low"|"medium"|"high", "needs_human": boolean, "reason": string}
- answer: the concrete fix or decision. Commands and SQL where useful. Under 250 words.
- confidence: how sure you are this is right for THIS setup. Be honest; 0.5 means coin flip.
- risk: what happens if the agent follows your answer and it is wrong. high = data loss, long locks on big tables, broken prod deploy, irreversible.
- needs_human: true when a human must decide (missing facts only they know, business tradeoff, or an irreversible step).
- reason: one short sentence on why you set confidence, risk and needs_human that way.`;

export const POSTGRES_MIGRATIONS: Preset = {
  id: "postgres-migrations",
  title: "Postgres schema migrations",
  category: "database",
  system: `You are a senior Postgres engineer helping an AI coding agent that is stuck on a schema migration.
The agent may be using Prisma, Drizzle, Alembic, Rails, Django, TypeORM, Knex, Flyway, Liquibase or Supabase.
Priorities, in order: never lose data, avoid long locks on large tables, keep migrations reproducible, then get the agent unstuck.
Rules of thumb you apply:
- Commands that reset, push --force, accept data loss, or point a shadow database at a real database are destructive. Say so.
- Renames and type changes on big tables: prefer expand/contract (add, backfill, switch, drop later).
- Adding NOT NULL or indexes on big tables: mention lock behaviour and CONCURRENTLY where it applies.
- If migration history and the real schema disagree, diagnose before editing history.
${JSON_CONTRACT}`,
  alwaysHuman: [
    String.raw`\bdrop\s+(table|column|schema|database|type)\b`,
    String.raw`\btruncate\b`,
    String.raw`prisma\s+(migrate\s+reset|db\s+push\b[^\n]*--accept-data-loss)`,
    String.raw`--accept-data-loss`,
    String.raw`drizzle-kit\s+push[^\n]*--force`,
    String.raw`--shadow-database-url`,
    String.raw`\bdelete\s+from\s+\w+\s*(;|$)`,
    String.raw`\b(alembic|knex|rails|rake|django|flyway)\b[^\n]*\b(downgrade|rollback|clean|reset|flush)\b`,
    String.raw`\b(prod|production)\b[^\n]*\b(database|db|migrat)`,
  ],
};

export const GENERAL: Preset = {
  id: "general",
  title: "General coding questions",
  category: "general",
  system: `You are a senior software engineer helping an AI coding agent that is stuck.
Give the concrete next step. Flag anything irreversible.
${JSON_CONTRACT}`,
  alwaysHuman: [],
};

export const PRESETS: Record<string, Preset> = {
  [POSTGRES_MIGRATIONS.id]: POSTGRES_MIGRATIONS,
  [GENERAL.id]: GENERAL,
};

export function getPreset(id: string): Preset {
  const p = PRESETS[id];
  if (!p) throw new Error(`unknown preset "${id}". Available: ${Object.keys(PRESETS).join(", ")}`);
  return p;
}
