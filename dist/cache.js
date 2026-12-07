const STOPWORDS = new Set("a an the is are was were be been am do does did to of in on for with and or but if then than this that these those it its i we you our my your should would could can will shall may might must please just so as at by from into about what which who whom how why when where".split(" "));
/** Lowercase, strip punctuation, drop stopwords, crude plural trim. */
export function tokenize(text) {
    return text
        .toLowerCase()
        .replace(/[^a-z0-9_\s.-]/g, " ")
        .split(/[\s]+/)
        .map((t) => t.replace(/^[.-]+|[.-]+$/g, ""))
        .filter((t) => t.length > 1 && !STOPWORDS.has(t))
        .map((t) => (t.length > 4 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t));
}
function termFreq(tokens) {
    const m = new Map();
    for (const t of tokens)
        m.set(t, (m.get(t) ?? 0) + 1);
    // Bigrams keep word order meaningful ("A or B" vs "B or A" still match, "drop column" vs "column drop" differ less).
    for (let i = 0; i + 1 < tokens.length; i++) {
        const bg = `${tokens[i]}_${tokens[i + 1]}`;
        m.set(bg, (m.get(bg) ?? 0) + 0.5);
    }
    return m;
}
/** Default similarity: cosine over term frequencies (unigrams plus half weight bigrams). */
export class CosineSimilarity {
    name = "cosine-tf";
    score(a, b) {
        const ta = termFreq(tokenize(a));
        const tb = termFreq(tokenize(b));
        if (ta.size === 0 || tb.size === 0)
            return 0;
        let dot = 0;
        let na = 0;
        let nb = 0;
        for (const [, v] of ta)
            na += v * v;
        for (const [, v] of tb)
            nb += v * v;
        for (const [k, v] of ta) {
            const w = tb.get(k);
            if (w)
                dot += v * w;
        }
        return dot / (Math.sqrt(na) * Math.sqrt(nb));
    }
}
/**
 * Answer cache backed by the request log. A new question is compared with
 * previously answered ones in the same category. Question text counts most,
 * context counts a little, so "is this migration safe?" with very different
 * SQL will not match.
 */
export class AnswerCache {
    store;
    similarity;
    opts;
    constructor(store, similarity = new CosineSimilarity(), opts = { threshold: 0.8, maxAgeDays: 90 }) {
        this.store = store;
        this.similarity = similarity;
        this.opts = opts;
    }
    combinedScore(qa, ca, qb, cb) {
        const q = this.similarity.score(qa, qb);
        const hasA = Boolean(ca && ca.trim());
        const hasB = Boolean(cb && cb.trim());
        if (!hasA && !hasB)
            return q;
        if (hasA !== hasB)
            return q * 0.85;
        const c = this.similarity.score(ca, cb);
        return 0.7 * q + 0.3 * c;
    }
    lookup(question, context, category, options) {
        const since = this.opts.maxAgeDays > 0 ? Date.now() - this.opts.maxAgeDays * 86_400_000 : 0;
        const optKey = options && options.length ? JSON.stringify(options) : null;
        let best;
        for (const row of this.store.answeredForCache(since, this.opts.includeModelAnswers ?? false)) {
            if (row.category !== category)
                continue;
            // Option questions only reuse answers to the same option set.
            if ((row.options_json ?? null) !== optKey)
                continue;
            const s = this.combinedScore(question, context, row.question, row.context);
            if (s >= this.opts.threshold && (!best || s > best.similarity))
                best = { row, similarity: s };
        }
        return best;
    }
}
//# sourceMappingURL=cache.js.map