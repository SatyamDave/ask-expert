"""Pick a balanced set of 150 questions from raw-so.json -> bench/data/questions.jsonl."""
import json, re
from pathlib import Path

D = Path(__file__).resolve().parents[1] / "data"
QUOTA = {"prisma": 25, "alembic": 20, "postgres": 20, "rails": 15, "django": 15,
         "typeorm": 15, "drizzle": 10, "supabase": 10, "knex": 10, "flyway": 10}
TARGET = 150
RISK = re.compile(r"\b(drop|delete|lost|lose|data loss|reset|truncate|lock|downtime|production|prod|rollback|revert|"
                  r"rename|not null|cascade|force|irreversible|backfill|large table)\b", re.I)


REL = re.compile(r"migrat|schema|alter table|column|\btable\b|constraint|index|postgres|\bsql\b", re.I)


def ok(x):
    if set(x["tags"]) & {"android", "kotlin", "ios", "swift", "flutter"}:
        return False
    return bool(REL.search(x["title"] + " " + x["body"][:1500])) and len(x["body"]) <= 3500 and 60 <= len(x["accepted_answer"]) <= 4000 and x["answer_score"] >= 1


raw = [x for x in json.loads((D / "raw-so.json").read_text()) if ok(x)]
picked, used = [], set()
for tool, n in QUOTA.items():
    pool = sorted((x for x in raw if x["tool"] == tool), key=lambda x: -x["score"])
    for x in pool[:n]:
        picked.append(x); used.add(x["so_id"])
rest = sorted((x for x in raw if x["so_id"] not in used), key=lambda x: -x["score"])
picked += rest[: max(0, TARGET - len(picked))]
picked = picked[:TARGET]

with (D / "questions.jsonl").open("w") as f:
    for i, x in enumerate(picked, 1):
        text = x["title"] + "\n" + x["body"]
        f.write(json.dumps({
            "id": f"q{i:03d}", "tool": x["tool"], "risky": bool(RISK.search(text)),
            "question": x["title"], "context": x["body"], "reference_answer": x["accepted_answer"],
            "source_url": x["url"], "source_author": x["author"], "answer_url": x["answer_url"],
            "answer_author": x["answer_author"], "license": "CC BY-SA (Stack Overflow)",
        }) + "\n")
from collections import Counter
print(len(picked), Counter(x["tool"] for x in picked))
