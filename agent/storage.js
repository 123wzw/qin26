const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');
const InvertedIndex = require('./search-index');

class LogStorage {
  constructor(options = {}) {
    this.dbPath = options.path || './data/logs.db';
    this.maxSizeMB = options.maxSizeMB || 1024;
    this.db = null;
    this._ready = false;
    this._initPromise = null;
    this._saveTimer = null;
    this._saveInterval = options.saveInterval || 5000;
    this._dirty = false;

    this.searchIndex = null;
    this._useSearchIndex = options.searchIndex !== false;

    this.stats = {
      totalLogs: 0,
      logsToday: 0,
      bySource: {},
      byLevel: {}
    };

    this._initPromise = this._init();
  }

  async _init() {
    this._ensureDir();

    const SQL = await initSqlJs({
      locateFile: file => path.join(__dirname, '..', 'node_modules', 'sql.js', 'dist', file)
    });

    if (fs.existsSync(this.dbPath)) {
      try {
        const fileBuffer = fs.readFileSync(this.dbPath);
        this.db = new SQL.Database(fileBuffer);
      } catch (e) {
        console.warn('Failed to load existing database, creating new one:', e.message);
        this.db = new SQL.Database();
      }
    } else {
      this.db = new SQL.Database();
    }

    this._initSchema();
    this._loadStats();

    this._ready = true;

    if (this._useSearchIndex) {
      this.searchIndex = new InvertedIndex({
        path: this.dbPath.replace('.db', '-search-index.json'),
        saveInterval: this._saveInterval * 2
      });
      await this.searchIndex.init();
      await this._rebuildSearchIndex();
    }

    this._saveTimer = setInterval(() => {
      if (this._dirty) {
        this._saveToDisk();
        this._dirty = false;
      }
    }, this._saveInterval);

    return this;
  }

  async waitReady() {
    await this._initPromise;
  }

  _ensureDir() {
    const dir = path.dirname(this.dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        source TEXT NOT NULL,
        level TEXT NOT NULL,
        message TEXT,
        data TEXT,
        raw TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_logs_timestamp ON logs(timestamp);
      CREATE INDEX IF NOT EXISTS idx_logs_source ON logs(source);
      CREATE INDEX IF NOT EXISTS idx_logs_level ON logs(level);
      CREATE INDEX IF NOT EXISTS idx_logs_source_timestamp ON logs(source, timestamp);
      CREATE INDEX IF NOT EXISTS idx_logs_level_timestamp ON logs(level, timestamp);
    `);
  }

  _saveToDisk() {
    try {
      const data = this.db.export();
      const buffer = Buffer.from(data);
      const tmpPath = this.dbPath + '.tmp';
      fs.writeFileSync(tmpPath, buffer);
      fs.renameSync(tmpPath, this.dbPath);
    } catch (e) {
      console.error('Failed to save database:', e.message);
    }
  }

  insert(log) {
    if (!this._ready) {
      throw new Error('Database not ready');
    }

    const data = log.data || JSON.stringify(log);
    const dataStr = typeof data === 'string' ? data : JSON.stringify(data);

    const stmt = this.db.prepare(
      'INSERT INTO logs (timestamp, source, level, message, data, raw) VALUES (?, ?, ?, ?, ?, ?)'
    );

    stmt.run([
      log.timestamp || Date.now(),
      log.source || 'unknown',
      log.level || 'info',
      log.message || log.raw || '',
      dataStr,
      log.raw || ''
    ]);

    stmt.free();
    this._dirty = true;
    this._updateStatsOnInsert(log);

    const result = this.db.exec('SELECT last_insert_rowid() as id');
    const logId = result[0]?.values[0]?.[0] || 0;

    if (this.searchIndex && logId > 0) {
      const indexText = this._buildIndexText(log);
      this.searchIndex.addDocument(logId, indexText);
    }

    return logId;
  }

  insertBatch(logs) {
    if (!this._ready || !logs || logs.length === 0) return 0;

    const stmt = this.db.prepare(
      'INSERT INTO logs (timestamp, source, level, message, data, raw) VALUES (?, ?, ?, ?, ?, ?)'
    );

    let count = 0;
    let startId = 0;

    for (const log of logs) {
      const data = log.data || JSON.stringify(log);
      const dataStr = typeof data === 'string' ? data : JSON.stringify(data);

      stmt.run([
        log.timestamp || Date.now(),
        log.source || 'unknown',
        log.level || 'info',
        log.message || log.raw || '',
        dataStr,
        log.raw || ''
      ]);

      if (count === 0) {
        const result = this.db.exec('SELECT last_insert_rowid() as id');
        startId = result[0]?.values[0]?.[0] || 0;
      }

      this._updateStatsOnInsert(log);
      count++;
    }

    stmt.free();
    this._dirty = true;

    if (this.searchIndex && count > 0) {
      for (let i = 0; i < count; i++) {
        const log = logs[i];
        const logId = startId + i;
        const indexText = this._buildIndexText(log);
        this.searchIndex.addDocument(logId, indexText);
      }
    }

    return count;
  }

  _buildIndexText(log) {
    const parts = [];
    if (log.message) parts.push(log.message);
    if (log.raw) parts.push(log.raw);
    if (log.source) parts.push(log.source);
    if (log.level) parts.push(log.level);
    if (log.host) parts.push(log.host);
    if (log.method) parts.push(log.method);
    if (log.path) parts.push(log.path);
    if (log.status) parts.push(String(log.status));
    if (log.userAgent) parts.push(log.userAgent);
    if (log.process) parts.push(log.process);
    return parts.join(' ');
  }

  async _rebuildSearchIndex() {
    if (!this.searchIndex) return;

    const idxStats = this.searchIndex.getStats();
    if (idxStats.docCount >= this.stats.totalLogs && idxStats.docCount > 0) {
      console.log('[Storage] Search index is up to date');
      return;
    }

    console.log('[Storage] Rebuilding search index...');
    const startTime = Date.now();

    const batchSize = 1000;
    let offset = 0;
    let count = 0;

    this.searchIndex = new InvertedIndex({
      path: this.dbPath.replace('.db', '-search-index.json'),
      saveInterval: this._saveInterval * 2
    });
    await this.searchIndex.init();

    while (true) {
      const sql = `SELECT id, timestamp, source, level, message, raw, data
                   FROM logs
                   ORDER BY id ASC
                   LIMIT ${batchSize} OFFSET ${offset}`;

      const results = this.db.exec(sql);
      if (results.length === 0 || results[0].values.length === 0) break;

      for (const row of results[0].values) {
        const logId = row[0];
        const logData = this._safeJsonParse(row[5]) || {};
        const indexText = [
          row[3],
          row[2],
          row[4] || '',
          row[5] || '',
          logData.host || '',
          logData.method || '',
          logData.path || '',
          logData.process || '',
          logData.userAgent || ''
        ].join(' ');

        this.searchIndex.addDocument(logId, indexText);
        count++;
      }

      offset += batchSize;
      if (results[0].values.length < batchSize) break;
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[Storage] Search index rebuilt: ${count} docs in ${elapsed}s`);
  }

  query(options = {}) {
    if (!this._ready) {
      return { total: 0, rows: [], limit: options.limit || 100, offset: options.offset || 0 };
    }

    const {
      sql,
      source,
      level,
      startTime,
      endTime,
      messageContains,
      searchText,
      limit = 100,
      offset = 0,
      orderBy = 'timestamp',
      order = 'DESC',
      useSearchIndex
    } = options;

    if (sql) {
      return this._querySql(sql);
    }

    const searchQuery = searchText || messageContains;
    const useIndex = useSearchIndex !== false && this.searchIndex && searchQuery && searchQuery.length > 1;

    if (useIndex) {
      return this._queryWithSearchIndex({
        source,
        level,
        startTime,
        endTime,
        searchText: searchQuery,
        limit,
        offset,
        orderBy,
        order
      });
    }

    const where = [];
    const params = [];

    if (source) {
      where.push('source = ?');
      params.push(source);
    }
    if (level) {
      where.push('level = ?');
      params.push(level);
    }
    if (startTime) {
      where.push('timestamp >= ?');
      params.push(startTime);
    }
    if (endTime) {
      where.push('timestamp <= ?');
      params.push(endTime);
    }
    if (searchQuery) {
      where.push('(message LIKE ? OR raw LIKE ?)');
      params.push(`%${searchQuery}%`);
      params.push(`%${searchQuery}%`);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const orderClause = `ORDER BY ${orderBy} ${order === 'ASC' ? 'ASC' : 'DESC'}`;
    const limitClause = `LIMIT ${parseInt(limit, 10)} OFFSET ${parseInt(offset, 10)}`;

    const querySql = `SELECT id, timestamp, source, level, message, data FROM logs ${whereClause} ${orderClause} ${limitClause}`;
    const countSql = `SELECT COUNT(*) as count FROM logs ${whereClause}`;

    const rows = this._execQuery(querySql, params);
    const countResult = this._execQuery(countSql, params);

    const parsedRows = rows.map(row => ({
      id: row[0],
      timestamp: row[1],
      source: row[2],
      level: row[3],
      message: row[4],
      data: this._safeJsonParse(row[5])
    }));

    return {
      total: countResult[0]?.[0] || 0,
      limit,
      offset,
      rows: parsedRows,
      searchMethod: 'scan'
    };
  }

  _queryWithSearchIndex(options) {
    const {
      source,
      level,
      startTime,
      endTime,
      searchText,
      limit = 100,
      offset = 0,
      orderBy = 'timestamp',
      order = 'DESC'
    } = options;

    const searchResult = this.searchIndex.search(searchText, { limit: 10000 });

    if (searchResult.total === 0) {
      return { total: 0, rows: [], limit, offset, searchMethod: 'index', searchTokens: searchResult.tokens };
    }

    const docIds = searchResult.docs.map(d => d.docId);
    const scoreMap = new Map(searchResult.docs.map(d => [d.docId, d.score]));

    const where = ['id IN (' + docIds.map(() => '?').join(',') + ')';
    const params = [...docIds];

    if (source) {
      where.push('source = ?');
      params.push(source);
    }
    if (level) {
      where.push('level = ?');
      params.push(level);
    }
    if (startTime) {
      where.push('timestamp >= ?');
      params.push(startTime);
    }
    if (endTime) {
      where.push('timestamp <= ?');
      params.push(endTime);
    }

    const whereClause = `WHERE ${where.join(' AND ')}`;
    const orderClause = `ORDER BY ${orderBy} ${order === 'ASC' ? 'ASC' : 'DESC'}`;
    const countSql = `SELECT COUNT(*) as count FROM logs ${whereClause}`;
    const querySql = `SELECT id, timestamp, source, level, message, data FROM logs ${whereClause} ${orderClause}`;

    const countResult = this._execQuery(countSql, params);
    const allRows = this._execQuery(querySql, params);

    const total = countResult[0]?.[0] || 0;

    const rows = allRows.map(row => ({
      id: row[0],
      timestamp: row[1],
      source: row[2],
      level: row[3],
      message: row[4],
      data: this._safeJsonParse(row[5]),
      _score: scoreMap.get(row[0]) || 0
    }));

    if (orderBy === 'relevance') {
      rows.sort((a, b) => order === 'ASC' ? a._score - b._score : b._score - a._score);
    }

    const pagedRows = rows.slice(offset, offset + limit);

    return {
      total,
      limit,
      offset,
      rows: pagedRows,
      searchMethod: 'index',
      searchTokens: searchResult.tokens,
      indexHit: searchResult.total,
      filteredHit: total
    };
  }

  _querySql(sql) {
    const trimmed = sql.trim();
    const isSelect = /^SELECT\s/i.test(trimmed);

    if (!isSelect) {
      throw new Error('Only SELECT queries are allowed for safety');
    }

    if (/;\s*(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER)\s/i.test(trimmed)) {
      throw new Error('Only SELECT queries are allowed for safety');
    }

    const results = this.db.exec(sql);
    const rows = [];

    if (results.length > 0) {
      const columns = results[0].columns;
      for (const valueRow of results[0].values) {
        const row = {};
        for (let i = 0; i < columns.length; i++) {
          row[columns[i]] = valueRow[i];
        }
        if (row.data) {
          row.data = this._safeJsonParse(row.data);
        }
        rows.push(row);
      }
    }

    return {
      total: rows.length,
      rows
    };
  }

  _execQuery(sql, params = []) {
    const stmt = this.db.prepare(sql);
    stmt.bind(params);

    const rows = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    stmt.free();

    return rows.map(row => {
      return Object.values(row);
    });
  }

  _safeJsonParse(str) {
    if (!str) return str;
    try {
      return JSON.parse(str);
    } catch (e) {
      return str;
    }
  }

  _updateStatsOnInsert(log) {
    this.stats.totalLogs++;
    this.stats.bySource[log.source] = (this.stats.bySource[log.source] || 0) + 1;
    this.stats.byLevel[log.level] = (this.stats.byLevel[log.level] || 0) + 1;

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    if (log.timestamp >= todayStart.getTime()) {
      this.stats.logsToday++;
    }
  }

  _loadStats() {
    try {
      const totalResult = this.db.exec('SELECT COUNT(*) as count FROM logs');
      this.stats.totalLogs = totalResult[0]?.values[0]?.[0] || 0;

      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      const todayResult = this.db.exec(
        `SELECT COUNT(*) as count FROM logs WHERE timestamp >= ${todayStart.getTime()}`
      );
      this.stats.logsToday = todayResult[0]?.values[0]?.[0] || 0;

      const bySource = this.db.exec('SELECT source, COUNT(*) as count FROM logs GROUP BY source');
      this.stats.bySource = {};
      if (bySource.length > 0) {
        for (const row of bySource[0].values) {
          this.stats.bySource[row[0]] = row[1];
        }
      }

      const byLevel = this.db.exec('SELECT level, COUNT(*) as count FROM logs GROUP BY level');
      this.stats.byLevel = {};
      if (byLevel.length > 0) {
        for (const row of byLevel[0].values) {
          this.stats.byLevel[row[0]] = row[1];
        }
      }
    } catch (e) {
      console.warn('Failed to load stats:', e.message);
    }
  }

  getStats() {
    return { ...this.stats };
  }

  close() {
    if (this._saveTimer) {
      clearInterval(this._saveTimer);
      this._saveTimer = null;
    }
    if (this._dirty && this.db) {
      this._saveToDisk();
    }
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}

module.exports = LogStorage;
