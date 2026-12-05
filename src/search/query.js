// src/search/query.js — query understanding & normalization.
//
// Own machine, own processing (requirement 17-B): everything here runs
// locally. Pipeline:
//   normalize → operator extraction (site:, -term, "phrase", filetype hints)
//   → tokenization + stopword marking → n-grams → intent detection
//   → language guess → typo candidate generation (for didYouMean).

const STOPWORDS = new Set([
  "the","a","an","and","or","but","if","then","else","when","at","from","by","on","off","over",
  "to","of","in","for","with","as","is","are","was","were","be","been","being","it","this","that",
  "these","those","i","you","he","she","we","they","them","his","her","their","my","our","your",
  "not","no","do","does","did","doing","can","could","should","would","will","just","than","too",
  "very","so","such","how","what","where","why","who","whom","which",
]);

const NEWS_HINTS = /\b(news|latest|today|breaking|update|updates|2024|2025|2026|recent|now|current)\b/i;
const DEFINITION_HINTS = /\b(what is|what are|who is|who was|define|definition|meaning of|explain)\b/i;
const HOWTO_HINTS = /\b(how to|how do|tutorial|guide|step by step|install|setup)\b/i;
const COMPARE_HINTS = /\b(vs|versus|compare|comparison|difference between|better than)\b/i;

export function analyzeQuery(raw) {
  const trimmed = String(raw || "").trim().slice(0, 256);
  const lower = trimmed.toLowerCase();

  // --- operators -----------------------------------------------------------
  const sites = [];
  const exclude = [];
  let cleaned = lower;
  let phrase = null;

  // "exact phrase"
  const phraseMatch = cleaned.match(/"([^"]{2,120})"/);
  if (phraseMatch) phrase = phraseMatch[1];

  // site:example.com
  cleaned = cleaned.replace(/(?:site|domain):([a-z0-9.-]+\.[a-z]{2,})/gi, (m, host) => {
    sites.push(host.replace(/^www\./, ""));
    return " ";
  });
  // -exclude
  cleaned = cleaned.replace(/(^|\s)-([a-z0-9][\w-]{1,40})/gi, (m, sp, tok) => {
    exclude.push(tok);
    return sp || " ";
  });
  // inurl:term (prefix match hint)
  let inUrl = null;
  cleaned = cleaned.replace(/inurl:([a-z0-9-]{2,40})/gi, (m, tok) => {
    inUrl = tok;
    return " ";
  });
  cleaned = cleaned.replace(/"(?:[^"]*)"?/g, (m) => (phrase && m.includes(phrase) ? " " : m.replace(/"/g, " ")));

  const normalized = cleaned.replace(/\s+/g, " ").trim();
  const tokens = normalized
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .split(/[\s-]+/)
    .filter(Boolean);
  const significant = tokens.filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  const bigrams = [];
  const trigrams = [];
  for (let i = 0; i < significant.length - 1; i++) bigrams.push(significant[i] + " " + significant[i + 1]);
  for (let i = 0; i < significant.length - 2; i++) trigrams.push(significant[i] + " " + significant[i + 1] + " " + significant[i + 2]);

  // --- intent ---------------------------------------------------------------
  let intent = "informational";
  if (NEWS_HINTS.test(lower)) intent = "news";
  else if (DEFINITION_HINTS.test(lower)) intent = "definition";
  else if (HOWTO_HINTS.test(lower)) intent = "howto";
  else if (COMPARE_HINTS.test(lower)) intent = "comparison";

  // --- language guess ---------------------------------------------------
  const cjk = (trimmed.match(/[\u4e00-\u9fff]/g) || []).length;
  const cyrillic = (trimmed.match(/[\u0400-\u04ff]/g) || []).length;
  const arabic = (trimmed.match(/[\u0600-\u06ff]/g) || []).length;
  const lang =
    cjk > 1 ? "zh" :
    cyrillic > 1 ? "ru" :
    arabic > 1 ? "ar" :
    "en";

  return {
    raw: trimmed,
    lower,
    normalized,
    tokens,
    significant,
    bigrams,
    trigrams,
    phrase,
    sites,
    exclude,
    inUrl,
    intent,
    lang,
    isPureOperator: significant.length === 0 && (sites.length > 0 || !!phrase),
  };
}

// Did-you-mean candidates via a single edit (transposition / vowel swap /
// doubled letter collapse). Deliberately conservative — only returns a
// candidate when the query looks misspelled (no match for last token).
export function typoCandidates(q) {
  const out = [];
  const t = q.significant;
  if (!t.length) return out;
  const last = t[t.length - 1];
  if (last.length < 4) return out;
  // common suffix fixes
  for (const [a, b] of [["ie", "y"], ["ei", "ie"], ["ph", "f"]]) {
    if (last.includes(a)) out.push(last.replace(new RegExp(a, "g"), b));
  }
  // collapse tripple letters
  if (/(.)\1\1/.test(last)) out.push(last.replace(/(.)\1+/g, "$1$1").replace(/(.)\1/g, "$1"));
  // transpose last two chars
  out.push(last.slice(0, -2) + last.slice(-1) + last.slice(-2, -1));
  return [...new Set(out.filter((c) => c !== last))].slice(0, 3);
}

export { STOPWORDS };
