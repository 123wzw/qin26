const fs = require('fs');
const path = require('path');
const express = require('express');
const http = require('http');
const { Server: SocketIOServer } = require('socket.io');
const { v4: uuidv4 } = require('uuid');

const LogCollector = require('./log-collector');
const LogStorage = require('./storage');
const P2PNode = require('./p2p');
const SystemMonitor = require('./monitor');
const LogParser = require('./log-parser');

class Agent {
  constructor(options = {}) {
    this.nodeId = options.nodeId || uuidv4();
    this.nodeName = options.nodeName || `node-${this.nodeId.slice(0, 8)}`;
    this.config = options;

    this.collector = null;
    this.storage = null;
    this.p2p = null;
    this.monitor = null;

    this.app = null;
    this.server = null;
    this.io = null;
    this.webPort = options.webPort || 3000;

    this._gossipCache = new Map();
    this._queryHandlers = new Map();

    this._gossipStats = {
      sent: 0,
      received: 0,
      duplicated: 0,
      forwarded: 0,
      droppedTTL: 0
    };

    this._maxGossipPerSecond = options.maxGossipPerSecond || 50;
    this._gossipTimestamps = [];
  }

  async start() {
    console.log(`[Agent] Starting agent ${this.nodeName} (${this.nodeId})`);

    this.storage = new LogStorage({
      path: this.config.storage?.path || './data/logs.db',
      maxSizeMB: this.config.storage?.maxSizeMB || 1024
    });
    await this.storage.waitReady();

    this.monitor = new SystemMonitor({
      updateInterval: 5000
    });
    this.monitor.start();
    this.monitor.setLogStats(this.storage.getStats());

    this.collector = new LogCollector(this.config.logSources || []);
    this.collector.on('log', (log) => this._handleLog(log));

    this.p2p = new P2PNode({
      nodeId: this.nodeId,
      nodeName: this.nodeName,
      signalingServer: this.config.signalingServer || 'ws://localhost:8080',
      metadata: {
        nodeName: this.nodeName,
        webPort: this.webPort,
        startTime: Date.now()
      }
    });

    this._setupP2PHandlers();

    try {
      await this.p2p.start();
    } catch (e) {
      console.warn('[Agent] Failed to connect to signaling server:', e.message);
      console.warn('[Agent] Running in standalone mode');
    }

    this._setupApiServer();
    this._registerDefaultQueryHandlers();

    setInterval(() => this._updateP2PMetadata(), 10000);

    console.log(`[Agent] Agent started. Web UI: http://localhost:${this.webPort}`);
  }

  _handleLog(log) {
    const enrichedLog = {
      ...log,
      nodeId: this.nodeId,
      nodeName: this.nodeName,
      receivedAt: Date.now()
    };

    this.storage.insert(enrichedLog);
    this.monitor.incrementLogCount(log.source, log.level);

    if (this.io) {
      this.io.emit('log', enrichedLog);
    }

    this._gossipLog(enrichedLog);
  }

  _gossipLog(log) {
    const logId = this._generateLogId(log);

    if (!this.p2p || this.p2p.getPeerCount().connected === 0) return;

    if (!this._checkGossipRateLimit()) {
      return;
    }

    const message = {
      type: 'log-gossip',
      msgId: logId,
      logId,
      log,
      ttl: 5,
      originNode: this.nodeId,
      hopCount: 0
    };

    const sent = this.p2p.broadcastGossip(message);
    if (sent > 0) {
      this._gossipStats.sent++;
    }
  }

  _generateLogId(log) {
    return `${log.nodeId || this.nodeId}-${log.timestamp}-${hashCode(log.raw || log.message || '')}`;
  }

  _setupP2PHandlers() {
    this.p2p.onMessage('log-gossip', (data, fromId) => {
      this._handleGossipLog(data, fromId);
    });

    this.p2p.onMessage('query-request', (data, fromId) => {
      this._handleQueryRequest(data, fromId);
    });

    this.p2p.onMessage('query-result', (data, fromId) => {
      this._handleQueryResult(data, fromId);
    });

    this.p2p.onMessage('status-request', (data, fromId) => {
      this._handleStatusRequest(data, fromId);
    });

    this.p2p.handleRequest('get-status', (data, fromId) => {
      return this.getNodeStatus();
    });

    this.p2p.handleRequest('query-logs', (data, fromId) => {
      return this._executeLocalQuery(data.query);
    });
  }

  _handleGossipLog(data, fromId) {
    const { logId, log, ttl, originNode, hopCount } = data;
    if (!log || !logId) return;

    this._gossipStats.received++;

    if (originNode === this.nodeId) {
      this._gossipStats.duplicated++;
      return;
    }

    if (ttl !== undefined && ttl <= 0) {
      this._gossipStats.droppedTTL++;
      return;
    }

    if (!this._checkGossipRateLimit()) {
      return;
    }

    const cacheKey = logId;
    if (this._gossipCache.has(cacheKey)) {
      this._gossipStats.duplicated++;
      return;
    }
    this._gossipCache.set(cacheKey, Date.now());

    if (this._gossipCache.size > 5000) {
      const oldestKeys = Array.from(this._gossipCache.keys()).slice(0, 1000);
      for (const key of oldestKeys) {
        this._gossipCache.delete(key);
      }
    }

    try {
      this.storage.insert(log);
    } catch (e) {
      console.warn('[Agent] Failed to insert gossiped log:', e.message);
    }

    this.monitor.incrementLogCount(log.source || 'gossip', log.level || 'info');

    if (this.io) {
      this.io.emit('log', log);
    }

    const newHopCount = (hopCount || 0) + 1;
    const newTTL = ttl !== undefined ? ttl - 1 : 5;

    if (newTTL > 0) {
      const forwarded = this.p2p.broadcastGossip({
        type: 'log-gossip',
        msgId: logId,
        logId,
        log,
        ttl: newTTL,
        originNode: originNode || fromId,
        hopCount: newHopCount,
        _gossipDelay: Math.random() * 100 + 50
      }, fromId);

      if (forwarded > 0) {
        this._gossipStats.forwarded++;
      }
    }
  }

  _checkGossipRateLimit() {
    const now = Date.now();
    const oneSecondAgo = now - 1000;

    while (this._gossipTimestamps.length > 0
      && this._gossipTimestamps[0] < oneSecondAgo) {
      this._gossipTimestamps.shift();
    }

    if (this._gossipTimestamps.length >= this._maxGossipPerSecond) {
      return false;
    }

    this._gossipTimestamps.push(now);
    return true;
  }

  _handleQueryRequest(data, fromId) {
  }

  _handleQueryResult(data, fromId) {
  }

  _handleStatusRequest(data, fromId) {
    const status = this.getNodeStatus();
    this.p2p.sendToPeer(fromId, {
      type: 'status-response',
      status
    });
  }

  _registerDefaultQueryHandlers() {
    this._queryHandlers.set('sql', (query) => {
      return this.storage.query({ sql: query });
    });

    this._queryHandlers.set('search', (query) => {
      return this.storage.query({
        messageContains: query.keyword,
        source: query.source,
        level: query.level,
        startTime: query.startTime,
        endTime: query.endTime,
        limit: query.limit || 100,
        offset: query.offset || 0
      });
    });
  }

  _executeLocalQuery(query) {
    try {
      if (query.type === 'sql') {
        return this.storage.query({ sql: query.sql });
      }
      return this.storage.query(query || {});
    } catch (e) {
      return { error: e.message, total: 0, rows: [] };
    }
  }

  _setupApiServer() {
    this.app = express();
    this.server = http.createServer(this.app);
    this.io = new SocketIOServer(this.server);

    this.app.use(express.json());
    this.app.use(express.static(path.join(__dirname, '..', 'web')));

    this.app.get('/api/status', (req, res) => {
      res.json(this.getNodeStatus());
    });

    this.app.get('/api/topology', (req, res) => {
      res.json(this.getFullTopology());
    });

    this.app.get('/api/logs', (req, res) => {
      try {
        const result = this.storage.query({
          source: req.query.source,
          level: req.query.level,
          startTime: req.query.startTime ? parseInt(req.query.startTime, 10) : undefined,
          endTime: req.query.endTime ? parseInt(req.query.endTime, 10) : undefined,
          messageContains: req.query.q,
          limit: req.query.limit ? parseInt(req.query.limit, 10) : 100,
          offset: req.query.offset ? parseInt(req.query.offset, 10) : 0
        });
        res.json(result);
      } catch (e) {
        res.status(400).json({ error: e.message });
      }
    });

    this.app.post('/api/logs', (req, res) => {
      try {
        const logs = Array.isArray(req.body) ? req.body : [req.body];
        const parsedLogs = logs.map(log => ({
          timestamp: log.timestamp || Date.now(),
          source: log.source || 'api',
          level: log.level || 'info',
          message: log.message || '',
          raw: log.raw || JSON.stringify(log),
          ...log
        }));
        for (const log of parsedLogs) {
          this.collector.addLog(log);
        }
        res.json({ success: true, count: parsedLogs.length });
      } catch (e) {
        res.status(400).json({ error: e.message });
      }
    });

    this.app.post('/api/query', (req, res) => {
      try {
        const result = this._executeLocalQuery(req.body);
        res.json(result);
      } catch (e) {
        res.status(400).json({ error: e.message });
      }
    });

    this.app.post('/api/query-all', async (req, res) => {
      try {
        const results = await this.queryAllNodes(req.body);
        res.json(results);
      } catch (e) {
        res.status(400).json({ error: e.message });
      }
    });

    this.app.get('/api/peers', (req, res) => {
      res.json({
        peers: this.p2p.getPeers(),
        count: this.p2p.getPeerCount()
      });
    });

    this.io.on('connection', (socket) => {
      socket.emit('status', this.getNodeStatus());

      socket.on('query-all', async (query) => {
        try {
          const results = await this.queryAllNodes(query);
          socket.emit('query-all-result', results);
        } catch (e) {
          socket.emit('query-all-result', { error: e.message });
        }
      });
    });

    this.server.listen(this.webPort, () => {
      console.log(`[Agent] Web API server listening on port ${this.webPort}`);
    });
  }

  async queryAllNodes(query) {
    const localResult = this._executeLocalQuery(query);

    const results = {
      local: {
        nodeId: this.nodeId,
        nodeName: this.nodeName,
        result: localResult,
        hit: localResult && localResult.total > 0
      }
    };

    const peers = this.p2p.getPeers().filter(p => p.connected);

    const peerPromises = peers.map(async (peer) => {
      try {
        const result = await this.p2p.requestToPeer(peer.id, {
          type: 'query-logs',
          query
        }, 10000);
        return {
          nodeId: peer.id,
          nodeName: peer.nodeName,
          result,
          hit: result && result.total > 0
        };
      } catch (e) {
        return {
          nodeId: peer.id,
          nodeName: peer.nodeName,
          error: e.message,
          hit: false
        };
      }
    });

    const peerResults = await Promise.allSettled(peerPromises);

    for (const promiseResult of peerResults) {
      if (promiseResult.status === 'fulfilled') {
        const r = promiseResult.value;
        results[r.nodeId] = r;
      }
    }

    let totalHits = 0;
    let totalLogs = 0;
    const hitNodes = [];

    for (const key of Object.keys(results)) {
      const r = results[key];
      if (r.hit) {
        totalHits++;
        hitNodes.push(r.nodeId);
      }
      if (r.result && r.result.total) {
        totalLogs += r.result.total;
      }
    }

    return {
      query,
      results,
      summary: {
        totalNodes: Object.keys(results).length,
        hitNodes,
        hitCount: totalHits,
        totalLogs
      }
    };
  }

  getNodeStatus() {
    const sysStats = this.monitor.getStats();
    const logStats = this.storage.getStats();
    const peerCount = this.p2p.getPeerCount();
    const p2pStats = this.p2p.getStats();

    return {
      nodeId: this.nodeId,
      nodeName: this.nodeName,
      timestamp: Date.now(),
      system: {
        cpu: sysStats.cpu,
        memory: sysStats.memory,
        loadAvg: sysStats.loadAvg,
        uptime: sysStats.uptime,
        network: sysStats.network
      },
      process: sysStats.process,
      logs: {
        ...logStats,
        logsPerSecond: sysStats.logStats.logsPerSecond
      },
      p2p: {
        connected: this.p2p.connected,
        peerCount: peerCount.total,
        connectedPeers: peerCount.connected,
        messagesSent: p2pStats.messagesSent,
        messagesReceived: p2pStats.messagesReceived,
        bytesSent: p2pStats.bytesSent,
        bytesReceived: p2pStats.bytesReceived,
        droppedMessages: p2pStats.droppedMessages,
        circuitBreaker: p2pStats.circuitBreaker
      },
      gossip: {
        ...this._gossipStats
      },
      sources: this.collector ? this.collector.sources : []
    };
  }

  getFullTopology() {
    const topology = {
      nodes: [],
      edges: []
    };

    topology.nodes.push({
      id: this.nodeId,
      label: this.nodeName,
      ...this.getNodeStatus(),
      isLocal: true
    });

    const peers = this.p2p.getPeers();
    for (const peer of peers) {
      topology.nodes.push({
        id: peer.id,
        label: peer.nodeName || peer.id,
        ...peer.metadata,
        connected: peer.connected
      });

      topology.edges.push({
        from: this.nodeId,
        to: peer.id
      });
    }

    return topology;
  }

  _updateP2PMetadata() {
    const status = this.getNodeStatus();
    this.p2p.updateMetadata({
      cpu: status.system.cpu,
      memory: status.system.memory.usagePercent,
      totalLogs: status.logs.totalLogs,
      logsPerSecond: status.logs.logsPerSecond,
      lastUpdate: Date.now()
    });

    if (this.io) {
      this.io.emit('status', status);
      this.io.emit('topology', this.getFullTopology());
    }
  }

  stop() {
    if (this.collector) {
      this.collector.stop();
    }
    if (this.monitor) {
      this.monitor.stop();
    }
    if (this.p2p) {
      this.p2p.stop();
    }
    if (this.storage) {
      this.storage.close();
    }
    if (this.server) {
      this.server.close();
    }
  }
}

function hashCode(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36);
}

async function main() {
  const configPath = process.argv[2] || './config.json';
  let config = {};

  if (fs.existsSync(configPath)) {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } else if (fs.existsSync('./config.example.json')) {
    config = JSON.parse(fs.readFileSync('./config.example.json', 'utf8'));
  }

  config.nodeId = process.env.NODE_ID || config.nodeId || uuidv4();
  config.nodeName = process.env.NODE_NAME || config.nodeName || `node-${Date.now()}`;
  config.webPort = process.env.WEB_PORT || config.webPort || 3000;
  config.signalingServer = process.env.SIGNALING_SERVER || config.signalingServer || 'ws://localhost:8080';

  const agent = new Agent(config);
  await agent.start();

  process.on('SIGINT', () => {
    console.log('\n[Agent] Shutting down...');
    agent.stop();
    process.exit(0);
  });
}

if (require.main === module) {
  main().catch(err => {
    console.error('[Agent] Failed to start:', err);
    process.exit(1);
  });
}

module.exports = Agent;
module.exports.LogCollector = LogCollector;
module.exports.LogStorage = LogStorage;
module.exports.P2PNode = P2PNode;
module.exports.SystemMonitor = SystemMonitor;
module.exports.LogParser = LogParser;
