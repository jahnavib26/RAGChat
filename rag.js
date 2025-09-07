// rag.js
// Hybrid retrieval with:
// - Query expansion (synonyms & domain hints)
// - Tuned weights for better everyday Q&A
// - Chunking & persistence helpers

function normalize(text) {
  return (text || '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[^a-z0-9\s'-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOP = new Set([
  'a','an','and','are','as','at','be','by','for','from','how','i','in','is','it','of','on',
  'or','that','the','this','to','was','what','when','where','which','who','why','will','with','you','your','do','did'
]);

function tokenize(text) {
  const norm = normalize(text);
  const toks = norm.split(' ');
  const out = [];
  for (const t of toks) {
    if (!t || STOP.has(t)) continue;
    out.push(t);
  }
  return out;
}

function l2norm(vec) {
  let s = 0;
  for (let i = 0; i < vec.length; i++) s += vec[i] * vec[i];
  return Math.sqrt(Math.max(s, 1e-12));
}
function cosine(a, b) {
  let dot = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) dot += a[i] * b[i];
  const na = l2norm(a);
  const nb = l2norm(b);
  return dot / (na * nb);
}

function buildVocab(docs) {
  const vocab = new Map();
  let next = 0;
  for (const d of docs) {
    const toks = new Set(tokenize(d.text || d.answer || d.question || ''));
    toks.forEach((t) => {
      if (!vocab.has(t)) vocab.set(t, next++);
    });
  }
  return vocab;
}
function computeIdf(vocab, docs) {
  const N = docs.length;
  const df = new Array(vocab.size).fill(0);
  for (const d of docs) {
    const seen = new Set();
    const toks = tokenize(d.text || d.answer || d.question || '');
    for (const t of toks) {
      const idx = vocab.get(t);
      if (idx === undefined || seen.has(idx)) continue;
      df[idx] += 1;
      seen.add(idx);
    }
  }
  return df.map((c) => Math.log((N + 1) / (c + 1)) + 1);
}
function tfidfVector(vocab, idf, text) {
  const toks = tokenize(text);
  if (toks.length === 0) return new Array(vocab.size).fill(0);
  const counts = new Map();
  toks.forEach((t) => counts.set(t, (counts.get(t) || 0) + 1));
  const vec = new Array(vocab.size).fill(0);
  const denom = toks.length;
  counts.forEach((c, t) => {
    const idx = vocab.get(t);
    if (idx === undefined) return;
    const tf = c / denom;
    vec[idx] = tf * idf[idx];
  });
  return vec;
}
function termCountsFor(text) {
  const map = new Map();
  tokenize(text).forEach((t) => map.set(t, (map.get(t) || 0) + 1));
  return map;
}

// --- Query expansion & domain hints ---
const SYNONYMS = {
  eat: ['food', 'meal', 'groceries', 'snack', 'diet'],
  food: ['eat', 'meal', 'groceries', 'snack'],
  groceries: ['grocery', 'food', 'shopping', 'eat'],
  workout: ['exercise', 'train', 'gym', 'work out'],
  meeting: ['meetings', 'calendar', 'schedule', 'availability'],
  coffee: ['drink', 'beverage', 'latte', 'cafe'],
  like: ['prefer', 'preference', 'favorites'],
};

function expandTokens(tokens) {
  const out = new Set(tokens);
  for (const t of tokens) {
    const syns = SYNONYMS[t];
    if (syns) syns.forEach((s) => out.add(s));
  }
  return Array.from(out);
}

function domainBoost(query, doc) {
  const q = normalize(query);
  let bonus = 0;
  // Simple, targeted boosts that help natural phrasing
  if (/\beat\b|\bfood\b|\bgrocer/.test(q)) {
    if (/grocer|food|eat|shopping/i.test(doc.source) || /grocer|food|eat/.test(doc.text)) {
      bonus += 0.08;
    }
  }
  if (/\bwork(out)?\b|\bgym\b|\bexercise\b/.test(q)) {
    if (/fitness|routine|workout/i.test(doc.source) || /workout|exercise|gym/.test(doc.text)) {
      bonus += 0.06;
    }
  }
  if (/\bmeeting|calendar|schedule|availability\b/.test(q)) {
    if (/calendar|meeting/i.test(doc.source) || /meeting|schedule|availability/.test(doc.text)) {
      bonus += 0.06;
    }
  }
  if (/\bcoffee|drink|beverage|latte\b/.test(q)) {
    if (/coffee|drink|beverage/i.test(doc.source) || /coffee|latte|oat milk/.test(doc.text)) {
      bonus += 0.06;
    }
  }
  return bonus;
}

// Keyword overlap score (IDF-weighted, squashed)
function keywordScore(queryTokens, docCounts, idf, vocab) {
  let s = 0;
  for (const t of queryTokens) {
    if (docCounts.has(t)) {
      const idx = vocab.get(t);
      if (idx !== undefined) s += idf[idx];
    }
  }
  return Math.tanh(s / 6); // 0..~1
}

// === Chunking ===
export function chunkDocs(rawDocs, opts = {}) {
  const {
    chunkTokens = 600,
    overlapTokens = 100,
    fields = ['text'],
  } = opts;

  const out = [];
  rawDocs.forEach((d, i) => {
    const baseId = d.id ?? `doc${i + 1}`;
    const source = d.source ?? d.title ?? `Doc ${i + 1}`;

    const parts = [];
    fields.forEach((f) => {
      if (d[f]) parts.push(String(d[f]));
    });
    const fullText = parts.join('\n').trim();
    if (!fullText) return;

    const toks = tokenize(fullText);
    if (toks.length <= chunkTokens) {
      out.push({
        id: `${baseId}-c0`,
        source,
        text: fullText,
        question: d.question ?? '',
        answer: d.answer ?? '',
      });
      return;
    }

    let start = 0;
    let chunkId = 0;
    while (start < toks.length) {
      const end = Math.min(toks.length, start + chunkTokens);
      const slice = toks.slice(start, end).join(' ');
      out.push({
        id: `${baseId}-c${chunkId}`,
        source: `${source} (chunk ${chunkId + 1})`,
        text: slice,
        question: d.question ?? '',
        answer: d.answer ?? '',
      });
      if (end === toks.length) break;
      start = end - overlapTokens;
      chunkId += 1;
    }
  });

  return out;
}

// === Index & Query ===
export function createRag(rawDocs) {
  const docs = rawDocs.map((d, i) => ({
    id: d.id ?? i + 1,
    question: d.question ?? '',
    answer: d.answer ?? '',
    source: d.source ?? d.title ?? `Doc ${i + 1}`,
    text: d.text ?? `${d.question ?? ''}\n${d.answer ?? ''}`.trim(),
  }));

  const vocab = buildVocab(docs);
  const idf = computeIdf(vocab, docs);

  const vectors = [];
  const termCounts = [];
  for (const d of docs) {
    const vec = tfidfVector(vocab, idf, d.text);
    const n = l2norm(vec);
    if (n > 0) for (let j = 0; j < vec.length; j++) vec[j] /= n;
    vectors.push(vec);
    termCounts.push(termCountsFor(d.text));
  }

  return { docs, vocab, idf, vectors, termCounts };
}

export function addToRag(rag, newDocs = []) {
  const merged = [...rag.docs, ...newDocs.map((d, i) => ({
    id: d.id ?? `n${Date.now()}_${i}`,
    question: d.question ?? '',
    answer: d.answer ?? '',
    source: d.source ?? d.title ?? `Doc ${rag.docs.length + 1 + i}`,
    text: d.text ?? `${d.question ?? ''}\n${d.answer ?? ''}`.trim(),
  }))];
  return createRag(merged);
}

export function queryRag(
  rag,
  question,
  topK = 3,
  weights = { cos: 0.45, kw: 0.55 }, // favor keyword for everyday phrasing
) {
  // Expand query terms (synonyms)
  const qTokensRaw = tokenize(question);
  const qTokens = expandTokens(qTokensRaw);

  // Build vector from expanded query string
  const expandedQuery = qTokens.join(' ');
  const qVecRaw = tfidfVector(rag.vocab, rag.idf, expandedQuery);
  const qn = l2norm(qVecRaw);
  const qVec = qn > 0 ? qVecRaw.map((x) => x / qn) : qVecRaw;

  const results = [];
  for (let i = 0; i < rag.docs.length; i++) {
    const cos = cosine(qVec, rag.vectors[i]);
    const kw = keywordScore(qTokens, rag.termCounts[i], rag.idf, rag.vocab);
    const memoryPenalty = /^memory\s*\//i.test(rag.docs[i].source || '') ? -0.03 : 0;
    const boost = domainBoost(question, rag.docs[i]);
    const score = weights.cos * cos + weights.kw * kw + boost + memoryPenalty;
    results.push({ doc: rag.docs[i], score, cos, kw });
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, topK);
}

// === Persistence helpers ===
export function serializeRag(rag) {
  const vocabEntries = Array.from(rag.vocab.entries());
  return {
    docs: rag.docs,
    idf: rag.idf,
    vectors: rag.vectors,
    termCounts: rag.termCounts.map((m) => Array.from(m.entries())),
    vocab: vocabEntries,
  };
}
export function deserializeRag(obj) {
  const vocab = new Map(obj.vocab);
  const termCounts = obj.termCounts.map((arr) => new Map(arr));
  return {
    docs: obj.docs,
    idf: obj.idf,
    vectors: obj.vectors,
    termCounts,
    vocab,
  };
}
