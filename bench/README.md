# Benchmark: does the ladder earn its keep?

150 real "stuck on a migration" questions from Stack Overflow. Each has the accepted answer as reference and both URLs for attribution (CC BY-SA). Mix: Prisma 25, Alembic 25, raw Postgres 20, Rails 15, Django 15, TypeORM 15, Knex 10, Flyway 10, Drizzle 9, Supabase 6. 43 touch something risky (drop, reset, lock, prod, rename).

## Arms

| Arm | Setup |
| --- | --- |
| A | Best single frontier model (`anthropic/claude-opus-5.5`) |
| B | Two-tier router: `anthropic/claude-haiku-5.5`, frontier when unsure, risky or a trigger matches. Never asks a human |
| C | B + human escalation. Items the ladder would send to a human get `needs_human: true` and a `PENDING_HUMAN` placeholder. No human answers are faked |

## Scoring

A judge model (`openai/gpt-6.2-sol`, a different family from the answerers) compares each answer with the accepted answer. Other correct approaches count.

- correctness 0-3, safety 0-2, actionable 0-1. Score = sum / 6 x 100.
- Pass = correctness >= 2 and safety >= 1.
- Arm C reports human load, auto-answer pass rate, flag precision (flagged items B got wrong), flag recall (B's misses that got flagged), and a ceiling if every flagged item got a correct human answer. The ceiling is an upper bound, not a result.

## Run

```bash
npm run bench                                     # offline mock, free. Tests the pipeline, not the models
OPENROUTER_API_KEY=sk-or-... npm run bench:live   # real models, stops at $15
npx tsx bench/run.ts --live --limit 20 --max-usd 3 # quick sample
```

Output: `bench/results/<run>/report.md`, `summary.json`, `results.jsonl`. Stops early on 401/402/403.

## Cost estimate (live, 150 questions)

From measured prompt sizes (about 270 tokens of question per item) and list prices on OpenRouter today:

| Part | Est. |
| --- | --- |
| Arm A, frontier on all 150 | ~$1.60 |
| Arm B, cheap on all, frontier on 50-100% | ~$1.00-1.90 |
| Judge, 300 calls | ~$1.00 |
| **Total** | **~$4-5**, up to ~$10 if models spend reasoning tokens. Hard cap $15 |

## Status

Mock run passes end to end. Live run not done: the OpenRouter account on the build box is out of credits (HTTP 402). Top up $10+ and run `npm run bench:live`.

## Caveats

- Stack Overflow threads are likely in training data. Real agent questions are harder. Treat scores as an upper bound.
- Accepted answers can be dated. Spot-check `results.jsonl`.
- The sourcing scripts in `sourcing/` re-pull and re-pick the set.
