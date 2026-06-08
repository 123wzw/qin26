const fs = require('fs');
const path = require('path');

class InvertedIndex {
  constructor(options = {}) {
    this.indexPath = options.path || './data/search-index.json';
    this.maxIndexSize = options.maxIndexSize || 1000000;

    this.dictionary = new Map();
    this.docCount = 0;
    this.totalTokens = 0;

    this._dirty = false;
    this._saveTimer = null;
    this._saveInterval = options.saveInterval || 10000;

    this._stopWords = new Set([
      'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to',
      'for', 'of', 'with', 'by', 'from', 'is', 'are', 'was', 'were',
      'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did',
      'will', 'would', 'could', 'should', 'may', 'might', 'shall', 'can',
      'this', 'that', 'these', 'those', 'it', 'its', 'they', 'them', 'their',
      'we', 'our', 'us', 'you', 'your', 'he', 'she', 'him', 'her', 'his',
      'not', 'no', 'nor', 'none', 'nothing', 'nobody', 'nowhere',
      'if', 'then', 'else', 'when', 'where', 'what', 'which', 'who',
      'how', 'all', 'any', 'both', 'each', 'few', 'more', 'most',
      'other', 'some', 'such', 'only', 'own', 'same', 'so', 'than',
      'too', 'very', 'just', 'about', 'also', 'into', 'through',
      'during', 'before', 'after', 'above', 'below', 'between',
      'up', 'down', 'out', 'off', 'over', 'under', 'again', 'further'
    ]);
  }

  async init() {
    this._ensureDir();

    if (fs.existsSync(this.indexPath)) {
      try {
        const data = JSON.parse(fs.readFileSync(this.indexPath, 'utf-8'));
        this.docCount = data.docCount || 0;
        this.totalTokens = data.totalTokens || 0;

        if (data.dictionary) {
          for (const [term, postings] of Object.entries(data.dictionary)) {
            this.dictionary.set(term, new Set(postings));
          }
        }

        console.log(`[InvertedIndex] Loaded index: ${this.dictionary.size} terms, ${this.docCount} docs`);
      } catch (e) {
        console.warn('[InvertedIndex] Failed to load index, creating new:', e.message);
      }
    }

    this._saveTimer = setInterval(() => {
      if (this._dirty) {
        this._saveToDisk();
        this._dirty = false;
      }
    }, this._saveInterval);

    return this;
  }

  _ensureDir() {
    const dir = path.dirname(this.indexPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  _saveToDisk() {
    try {
      const dictObj = {};
      let count = 0;
      const maxTerms = this.maxIndexSize;

      for (const [term, postings] of this.dictionary) {
        if (count >= maxTerms) break;
        dictObj[term] = Array.from(postings);
        count++;
      }

      const data = {
        docCount: this.docCount,
        totalTokens: this.totalTokens,
        dictionary: dictObj,
        savedAt: Date.now()
      };

      const tmpPath = this.indexPath + '.tmp';
      fs.writeFileSync(tmpPath, JSON.stringify(data));
      fs.renameSync(tmpPath, this.indexPath);
    } catch (e) {
      console.error('[InvertedIndex] Save failed:', e.message);
    }
  }

  tokenize(text) {
    if (!text || typeof text !== 'string') return [];

    const tokens = [];
    const lowerText = text.toLowerCase();

    const regex = /[\w\u4e00-\u9fa5]+/g;
    let match;
    while ((match = regex.exec(lowerText)) !== null) {
      const token = match[0];
      if (token.length < 2) continue;
      if (this._stopWords.has(token)) continue;
      tokens.push(token);
    }

    for (let i = 0; i < lowerText.length - 1; i++) {
      const char1 = lowerText[i];
      const char2 = lowerText[i + 1];
      if (/[\u4e00-\u9fa5]/.test(char1) && /[\u4e00-\u9fa5]/.test(char2)) {
        tokens.push(char1 + char2);
      }
    }

    return tokens;
  }

  addDocument(docId, text) {
    const tokens = this.tokenize(text);
    if (tokens.length === 0) return;

    const uniqueTokens = new Set(tokens);

    for (const token of uniqueTokens) {
      if (!this.dictionary.has(token)) {
        this.dictionary.set(token, new Set());
      }
      this.dictionary.get(token).add(docId);
    }

    this.docCount++;
    this.totalTokens += tokens.length;
    this._dirty = true;

    if (this.dictionary.size > this.maxIndexSize * 1.2) {
      this._pruneIndex();
    }
  }

  _pruneIndex() {
    const entries = Array.from(this.dictionary.entries())
      .sort((a, b) => b[1].size - a[1].size);

    this.dictionary.clear();
    for (let i = 0; i < this.maxIndexSize && i < entries.length; i++) {
      this.dictionary.set(entries[i][0], entries[i][1]);
    }
  }

  search(query, options = {}) {
    const { limit = 100, offset = 0 } = options;

    const tokens = this.tokenize(query);
    if (tokens.length === 0) {
      return { total: 0, docs: [], query };
    }

    const results = new Map();

    for (const token of tokens) {
      const postings = this.dictionary.get(token);
      if (!postings) continue;

      const idf = Math.log(this.docCount / postings.size);
      const tfidfWeight = idf * (1 + Math.log(1));

      for (const docId of postings) {
        const current = results.get(docId) || 0;
        results.set(docId, current + tfidfWeight);
      }
    }

    const sorted = Array.from(results.entries())
      .sort((a, b) => b[1] - a[1]);

    const total = sorted.length;
    const docs = sorted.slice(offset, offset + limit).map(([docId, score]) => ({
      docId,
      score: Math.round(score * 1000) / 1000
    }));

    return {
      total,
      docs,
      query,
      tokens
    };
  }

  searchPhrase(phrase, options = {}) {
    const { limit = 100, offset = 0 } = options;

    const tokens = this.tokenize(phrase);
    if (tokens.length === 0) {
      return { total: 0, docs: [], query: phrase };
    }

    let resultSet = null;

    for (const token of tokens) {
      const postings = this.dictionary.get(token);
      if (!postings) {
        return { total: 0, docs: [], query: phrase, tokens };
      }

      if (resultSet === null) {
        resultSet = new Set(postings);
      } else {
        resultSet = new Set([...resultSet].filter(x => postings.has(x)));
      }

      if (resultSet.size === 0) break;
    }

    const docs = Array.from(resultSet || [])
      .slice(offset, offset + limit)
      .map(docId => ({ docId, score: tokens.length }));

    return {
      total: resultSet ? resultSet.size : 0,
      docs,
      query: phrase,
      tokens
    };
  }

  getStats() {
    return {
      termCount: this.dictionary.size,
      docCount: this.docCount,
      totalTokens: this.totalTokens,
      avgTokensPerDoc: this.docCount > 0 ? Math.round(this.totalTokens / this.docCount) : 0
    };
  }

  close() {
    if (this._saveTimer) {
      clearInterval(this._saveTimer);
      this._saveTimer = null;
    }
    if (this._dirty) {
      this._saveToDisk();
    }
    this.dictionary.clear();
  }
}

module.exports = InvertedIndex;
