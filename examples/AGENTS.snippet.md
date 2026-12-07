## Asking a human (ask_expert)

You have an `ask_expert` tool. Use it instead of guessing when:

- A change is risky or hard to undo: schema migrations, data deletes or backfills, auth, permissions, billing logic, infra.
- There are two or more reasonable designs and the choice depends on team context. Pass them as `options`.
- You are stuck after two honest attempts.

How to ask well:

- One question, answerable in under a minute. Put the diff, plan or error in `context`.
- Pick a `category` (database, architecture, security, deploy, product, general) and an `urgency`.
- Use `wait_seconds: 120` if you cannot continue without the answer. Otherwise ask async and keep working, then call `get_answer`.
- If the result is `cached: true`, check it really fits. If not, ask again with `allow_cache: false`.
- If nobody answers (`expired`), take the safest option and say so in your summary.
