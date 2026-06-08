const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const Tail = require('tail').Tail;
const LogParser = require('./log-parser');

class LogCollector extends EventEmitter {
  constructor(sources = []) {
    super();
    this.sources = [];
    this.tails = new Map();
    this.parsers = new Map();
    this.stats = {
      totalLines: 0,
      bySource: {}
    };

    for (const source of sources) {
      this.addSource(source);
    }
  }

  addSource(source) {
    const sourceId = `${source.type}:${source.path}`;
    this.sources.push({ ...source, id: sourceId });

    const parser = new LogParser(source.type, source);
    this.parsers.set(sourceId, parser);

    this.stats.bySource[sourceId] = 0;

    if (fs.existsSync(source.path)) {
      this._startTailing(source, sourceId, parser);
    } else {
      console.warn(`[Collector] Log file not found: ${source.path}`);
      this._watchForFile(source, sourceId, parser);
    }
  }

  _watchForFile(source, sourceId, parser) {
    const dir = path.dirname(source.path);
    if (!fs.existsSync(dir)) return;

    const watcher = fs.watch(dir, (eventType, filename) => {
      if (filename && path.basename(source.path) === filename) {
        if (fs.existsSync(source.path)) {
          watcher.close();
          this._startTailing(source, sourceId, parser);
        }
      }
    });
  }

  _startTailing(source, sourceId, parser) {
    try {
      const tail = new Tail(source.path, {
        fromBeginning: source.fromBeginning || false,
        follow: true,
        logger: { info: () => {}, error: () => {} }
      });

      tail.on('line', (line) => {
        this._handleLine(sourceId, parser, line);
      });

      tail.on('error', (err) => {
        console.error(`[Collector] Error tailing ${source.path}:`, err.message);
      });

      tail.watch();
      this.tails.set(sourceId, tail);
      console.log(`[Collector] Started tailing: ${source.path} (${source.type})`);
    } catch (e) {
      console.error(`[Collector] Failed to tail ${source.path}:`, e.message);
    }
  }

  _handleLine(sourceId, parser, line) {
    if (!line || line.trim() === '') return;

    const log = parser.parse(line);
    if (!log) return;

    this.stats.totalLines++;
    this.stats.bySource[sourceId] = (this.stats.bySource[sourceId] || 0) + 1;

    this.emit('log', log);
  }

  addLog(log) {
    this.stats.totalLines++;
    const sourceId = log.source || 'unknown';
    this.stats.bySource[sourceId] = (this.stats.bySource[sourceId] || 0) + 1;
    this.emit('log', log);
  }

  addLogs(logs) {
    for (const log of logs) {
      this.addLog(log);
    }
  }

  getStats() {
    return { ...this.stats, sources: [...this.sources] };
  }

  stop() {
    for (const tail of this.tails.values()) {
      try {
        tail.unwatch();
      } catch (e) {}
    }
    this.tails.clear();
  }

  parseLine(type, line, options = {}) {
    const parser = new LogParser(type, options);
    return parser.parse(line);
  }

  parseBatch(type, lines, options = {}) {
    const parser = new LogParser(type, options);
    return parser.parseBatch(lines);
  }
}

module.exports = LogCollector;
