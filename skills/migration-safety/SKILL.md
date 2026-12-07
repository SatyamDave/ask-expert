---
name: migration-safety
description: Use when changing a database schema or running migration commands (Prisma, Drizzle, Alembic, Rails, Django, TypeORM, Knex, Flyway, Supabase), or when a migration fails or history has drifted.
---

# Migration safety

Before any of these, call the `ask_expert` tool and wait for the answer:

- A command that resets, force-pushes, or accepts data loss: `prisma migrate reset`, `prisma db push --accept-data-loss`, `drizzle-kit push --force`, `alembic downgrade`, `rails db:rollback`, `flyway clean`.
- Any `DROP`, `TRUNCATE`, or `DELETE` without a `WHERE`.
- Anything pointed at a production or shared database URL, including a `--shadow-database-url`.
- Editing or deleting files in an existing migrations folder.
- Renaming or changing the type of a column on a table that has real data.

When you call it:

- `question`: one line, e.g. "Safe to run `prisma migrate resolve --applied 20240101_init` on staging?"
- `context`: the exact command, which database it targets (local, staging, production), the error output, and the relevant migration file.
- `category`: `database`.
- `urgency`: `high` if you are blocked, `normal` otherwise.

If the answer comes from a model (`answered_by_role: "model"`) and it involves an irreversible step, ask again with `allow_models: false` to get a human.
If nobody answers, do not run the destructive command. Pick the reversible path or stop and report.
