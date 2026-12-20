'use strict';
// GeminiGroundingMetadata port (grounding chunks/supports/queries for Google Search).

class GeminiGroundingMetadata {
  constructor() {
    this.entryPoint = null;
    this.sources = [];
    this.wireSourceIndices = []; // number | null
    this.supports = []; // {segment, references:[{index:{source?|wire?}, confidence}]}
    this.emittedSupports = [];
    this.queries = [];
  }

  static fromWire(wire) {
    if (!Array.isArray(wire)) return null;
    const g = new GeminiGroundingMetadata();
    if (Array.isArray(wire[0])) {
      const fields = {};
      if (typeof wire[0][0] === 'string') fields.renderedContent = wire[0][0];
      if (typeof wire[0][1] === 'string') fields.sdkBlob = wire[0][1];
      if (Object.keys(fields).length) g.entryPoint = fields;
    }
    for (const source of Array.isArray(wire[1]) ? wire[1] : []) {
      const web = source && source[0];
      const uri = Array.isArray(web) && typeof web[0] === 'string' ? web[0] : '';
      if (!uri) { g.wireSourceIndices.push(null); continue; }
      const value = { uri };
      if (typeof web[1] === 'string') value.title = web[1];
      g.wireSourceIndices.push(g.sources.length);
      g.sources.push({ web: value });
    }
    for (const support of Array.isArray(wire[2]) ? wire[2] : []) {
      const indices = Array.isArray(support[1]) ? support[1] : [];
      const scores = Array.isArray(support[2]) ? support[2] : [];
      const localIndices = g.sources.length > 0 && !indices.some((x) => (Number.isInteger(x) ? x : -1) >= g.wireSourceIndices.length);
      const references = [];
      indices.forEach((rawIdx, slot) => {
        if (!Number.isInteger(rawIdx) || rawIdx < 0) return;
        const confidence = typeof scores[slot] === 'number' ? scores[slot] : null;
        if (localIndices) {
          const src = g.wireSourceIndices[rawIdx];
          if (src == null) return;
          references.push({ index: { type: 'source', value: src }, confidence });
        } else {
          references.push({ index: { type: 'wire', value: rawIdx }, confidence });
        }
      });
      if (!references.length) continue;
      let segment = null;
      if (Array.isArray(support[0])) {
        const fields = {};
        ['partIndex', 'startIndex', 'endIndex'].forEach((key, i) => {
          const v = support[0][i];
          if (Number.isInteger(v)) fields[key] = v;
        });
        if (typeof support[0][3] === 'string') fields.text = support[0][3];
        segment = fields;
      }
      g.supports.push({ segment, references });
    }
    g.queries = (Array.isArray(wire[4]) ? wire[4] : []).filter((q) => typeof q === 'string');
    if (!g.entryPoint && !g.sources.length && !g.supports.length && !g.queries.length && !g.wireSourceIndices.length) return null;
    return g;
  }

  clone() {
    const g = new GeminiGroundingMetadata();
    g.entryPoint = this.entryPoint ? JSON.parse(JSON.stringify(this.entryPoint)) : null;
    g.sources = JSON.parse(JSON.stringify(this.sources));
    g.wireSourceIndices = this.wireSourceIndices.slice();
    g.supports = JSON.parse(JSON.stringify(this.supports.map((s) => ({
      segment: s.segment,
      references: s.references.map((r) => ({ index: r.index, confidence: r.confidence })),
    }))));
    g.emittedSupports = JSON.parse(JSON.stringify(this.emittedSupports));
    g.queries = this.queries.slice();
    return g;
  }

  merge(next) {
    if (!next) return;
    if (next.entryPoint) this.entryPoint = JSON.parse(JSON.stringify(next.entryPoint));
    for (const q of next.queries) if (!this.queries.includes(q)) this.queries.push(q);
    const sourceIndices = [];
    for (const source of next.sources) {
      const existing = this.sources.findIndex((s) => JSON.stringify(s) === JSON.stringify(source));
      if (existing >= 0) sourceIndices.push(existing);
      else { sourceIndices.push(this.sources.length); this.sources.push(source); }
    }
    for (const idx of next.wireSourceIndices) {
      this.wireSourceIndices.push(idx == null ? null : sourceIndices[idx]);
    }
    for (const support of next.supports) {
      const copy = JSON.parse(JSON.stringify(support));
      for (const ref of copy.references) {
        if (ref.index.type === 'source') ref.index.value = sourceIndices[ref.index.value];
      }
      const exists = this.supports.some((s) => JSON.stringify(s) === JSON.stringify(copy));
      if (!exists) this.supports.push(copy);
    }
  }

  static payload(entryPoint, sources, supports, queries) {
    const value = {};
    if (entryPoint) value.searchEntryPoint = entryPoint;
    if (sources.length) value.groundingChunks = sources;
    if (supports.length) value.groundingSupports = supports;
    if (queries.length) value.webSearchQueries = queries;
    return Object.keys(value).length ? value : null;
  }

  sourceIndexFor(index, keepingWireIndices) {
    if (index.type === 'source') return index.value;
    if (keepingWireIndices) return index.value;
    return index.value < this.wireSourceIndices.length ? this.wireSourceIndices[index.value] : null;
  }

  renderSupport(support, keepingWireIndices = false) {
    const indices = [];
    const scores = [];
    for (const ref of support.references) {
      const idx = this.sourceIndexFor(ref.index, keepingWireIndices);
      if (idx == null) continue;
      indices.push(idx);
      if (ref.confidence != null) scores.push(ref.confidence);
    }
    if (!indices.length) return null;
    const fields = { groundingChunkIndices: indices, segment: support.segment };
    if (scores.length === indices.length) fields.confidenceScores = scores;
    return fields;
  }

  toJSONValue(keepingWireIndices = false) {
    const resolved = [];
    for (const support of this.supports) {
      const v = this.renderSupport(support, keepingWireIndices);
      if (v && !resolved.some((x) => JSON.stringify(x) === JSON.stringify(v))) resolved.push(v);
    }
    return GeminiGroundingMetadata.payload(this.entryPoint, this.sources, resolved, this.queries);
  }

  streamDelta(next) {
    if (!next) return null;
    const firstNewSource = this.sources.length;
    const firstNewQuery = this.queries.length;
    this.merge(next);
    const ready = [];
    let pending = [];
    for (const support of this.supports) {
      const value = this.renderSupport(support, false);
      if (value && !this.emittedSupports.some((x) => JSON.stringify(x) === JSON.stringify(value))) {
        this.emittedSupports.push(value);
        ready.push(value);
      }
      const keptRefs = support.references.filter((ref) => {
        if (ref.index.type === 'source') return false;
        return !(ref.index.value < this.wireSourceIndices.length);
      });
      if (keptRefs.length) pending.push({ segment: support.segment, references: keptRefs });
    }
    this.supports = pending;
    return GeminiGroundingMetadata.payload(
      next.entryPoint,
      this.sources.slice(firstNewSource),
      ready,
      this.queries.slice(firstNewQuery),
    );
  }
}

module.exports = { GeminiGroundingMetadata };
