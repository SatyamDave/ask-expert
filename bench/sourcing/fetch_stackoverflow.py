"""Pull real 'stuck on a Postgres migration' questions from Stack Overflow.

Uses the public Stack Exchange API (no key, ~300 requests/day per IP).
Keeps only questions with an accepted answer, which becomes the reference
answer for scoring. Content is CC BY-SA; every item keeps its source URL
and author for attribution.

Run: python3 bench/sourcing/fetch_stackoverflow.py  (writes bench/data/raw-so.json)
"""
import gzip, html, json, re, sys, time, urllib.parse, urllib.request
from pathlib import Path

API = "https://api.stackexchange.com/2.3"
OUT = Path(__file__).resolve().parents[1] / "data" / "raw-so.json"

# (tool label, query params). Tags joined by ';' are AND.
QUERIES = [
    ("prisma", {"tagged": "prisma", "q": "migrate"}),
    ("prisma", {"tagged": "prisma", "q": "migration"}),
    ("drizzle", {"tagged": "drizzle-orm"}),
    ("alembic", {"tagged": "alembic;postgresql"}),
    ("alembic", {"tagged": "alembic"}),
    ("rails", {"tagged": "rails-migrations;postgresql"}),
    ("django", {"tagged": "django-migrations;postgresql"}),
    ("supabase", {"tagged": "supabase", "q": "migration"}),
    ("typeorm", {"tagged": "typeorm", "q": "migration"}),
    ("knex", {"tagged": "knex.js", "q": "migration"}),
    ("flyway", {"tagged": "flyway;postgresql"}),
    ("postgres", {"tagged": "postgresql;database-migration"}),
    ("postgres", {"tagged": "postgresql", "q": "alter table lock"}),
    ("postgres", {"tagged": "postgresql", "q": "add column not null default large table"}),
    ("postgres", {"tagged": "postgresql", "q": "rename column without downtime"}),
]


def get(path, params):
    params = {"site": "stackoverflow", **params}
    url = f"{API}{path}?{urllib.parse.urlencode(params)}"
    with urllib.request.urlopen(url, timeout=30) as r:
        data = r.read()
        if r.headers.get("Content-Encoding") == "gzip":
            data = gzip.decompress(data)
    d = json.loads(data)
    if d.get("backoff"):
        time.sleep(int(d["backoff"]) + 1)
    if "error_id" in d:
        sys.exit(f"API error: {d}")
    return d


def to_text(h):
    h = re.sub(r"<pre[^>]*><code>(.*?)</code></pre>", lambda m: "\n```\n" + m.group(1) + "\n```\n", h, flags=re.S)
    h = re.sub(r"<code>(.*?)</code>", r"`\1`", h, flags=re.S)
    h = re.sub(r"<br\s*/?>|</p>|</li>", "\n", h)
    h = re.sub(r"<[^>]+>", "", h)
    return re.sub(r"\n{3,}", "\n\n", html.unescape(h)).strip()


def main():
    seen, items = set(), []
    for tool, q in QUERIES:
        d = get("/search/advanced", {**q, "accepted": "True", "sort": "votes", "order": "desc",
                                     "pagesize": 40, "filter": "withbody"})
        print(tool, q, len(d["items"]), "quota", d.get("quota_remaining"), file=sys.stderr)
        for it in d["items"]:
            if it["question_id"] in seen or not it.get("accepted_answer_id"):
                continue
            seen.add(it["question_id"])
            items.append({"tool": tool, "q": it})
        time.sleep(0.5)
    ids = [x["q"]["accepted_answer_id"] for x in items]
    answers = {}
    for i in range(0, len(ids), 100):
        d = get("/answers/" + ";".join(map(str, ids[i:i + 100])), {"filter": "withbody", "pagesize": 100})
        for a in d["items"]:
            answers[a["answer_id"]] = a
        time.sleep(0.5)
    out = []
    for x in items:
        q, a = x["q"], answers.get(x["q"]["accepted_answer_id"])
        if not a:
            continue
        out.append({
            "so_id": q["question_id"], "tool": x["tool"], "title": html.unescape(q["title"]),
            "body": to_text(q["body"]), "tags": q["tags"], "score": q["score"],
            "url": q["link"], "author": html.unescape(q["owner"].get("display_name") or ""),
            "accepted_answer": to_text(a["body"]), "answer_score": a["score"],
            "answer_url": f"https://stackoverflow.com/a/{a['answer_id']}",
            "answer_author": html.unescape(a["owner"].get("display_name") or ""),
        })
    OUT.write_text(json.dumps(out, indent=1))
    print(f"wrote {len(out)} items to {OUT}", file=sys.stderr)


if __name__ == "__main__":
    main()
