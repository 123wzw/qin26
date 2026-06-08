const EventEmitter = require('events');
const WebSocket = require('ws');
const { v4: uuidv4 } = require('uuid');

class CircuitBreaker {
  constructor(options = {}) {
    this.failureThreshold = options.failureThreshold || 5;
    this.successThreshold = options.successThreshold || 2;
    this.timeout = options.timeout || 30000;
    this.state = 'closed';
    this.failureCount = 0;
    this.successCount = 0;
    this.lastFailureTime = 0;
  }

  recordFailure() {
    this.failureCount++;
    this.lastFailureTime = Date.now();
    this.successCount = 0;

    if (this.failureCount >= this.failureThreshold && this.state === 'closed') {
      this.state = 'open';
      console.warn(`[CircuitBreaker] Circuit opened after ${this.failureCount} failures`);
    }
  }

  recordSuccess() {
    if (this.state === 'half-open') {
      this.successCount++;
      if (this.successCount >= this.successThreshold) {
        this.state = 'closed';
        this.failureCount = 0;
        this.successCount = 0;
        console.log('[CircuitBreaker] Circuit closed');
      }
    } else {
      this.failureCount = Math.max(0, this.failureCount - 1);
    }
  }

  canAttempt() {
    if (this.state === 'closed') return true;
    if (this.state === 'open') {
      if (Date.now() - this.lastFailureTime >= this.timeout) {
        this.state = 'half-open';
        this.successCount = 0;
        return true;
      }
      return false;
    }
    return true;
  }

  getState() {
    return {
      state: this.state,
      failureCount: this.failureCount,
      successCount: this.successCount,
      lastFailureTime: this.lastFailureTime
    };
  }

  reset() {
    this.state = 'closed';
    this.failureCount = 0;
    this.successCount = 0;
    this.lastFailureTime = 0;
  }
}

class LRUSet {
  constructor(maxSize = 10000) {
    this.maxSize = maxSize;
    this.map = new Map();
  }

  has(key) {
    if (this.map.has(key)) {
      const value = this.map.get(key);
      this.map.delete(key);
      this.map.set(key, value);
      return true;
    }
    return false;
  }

  add(key) {
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    this.map.set(key, Date.now());

    if (this.map.size > this.maxSize) {
      const firstKey = this.map.keys().next().value;
      this.map.delete(firstKey);
    }
  }

  delete(key) {
    this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}

class P2PNode extends EventEmitter {
  constructor(options = {}) {
    super();
    this.nodeId = options.nodeId || uuidv4();
    this.nodeName = options.nodeName || this.nodeId;
    this.signalingServer = options.signalingServer || 'ws://localhost:8080';
    this.metadata = options.metadata || {};
    this.peers = new Map();
    this.ws = null;
    this.connected = false;
    this._messageHandlers = new Map();
    this._requestHandlers = new Map();
    this._pendingRequests = new Map();

    this._reconnectAttempts = 0;
    this._maxReconnectAttempts = options.maxReconnectAttempts || Infinity;
    this._baseReconnectDelay = options.baseReconnectDelay || 1000;
    this._maxReconnectDelay = options.maxReconnectDelay || 60000;
    this._reconnectJitter = options.reconnectJitter ?? true;
    this._connectTimeout = options.connectTimeout || 10000;
    this._reconnectTimer = null;
    this._connectTimer = null;
    this._isStopping = false;

    this._signalingBreaker = new CircuitBreaker({
      failureThreshold: 5,
      successThreshold: 3,
      timeout: 30000
    });

    this._peerBreakers = new Map();

    this._seenMessageIds = new LRUSet(20000);

    this._stats = {
      messagesSent: 0,
      messagesReceived: 0,
      bytesSent: 0,
      bytesReceived: 0,
      droppedMessages: 0,
      gossipCount: 0
    };

    this._rateLimit = {
      maxMessagesPerSecond: options.maxMessagesPerSecond || 100,
      _messageTimestamps: [],
      _bytesPerSecond: options.maxBytesPerSecond || 1024 * 1024
    };

    this._useWebRTC = options.useWebRTC || false;
  }

  async start() {
    this._isStopping = false;
    return this._connectSignaling();
  }

  stop() {
    this._isStopping = true;

    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._connectTimer) {
      clearTimeout(this._connectTimer);
      this._connectTimer = null;
    }

    for (const peer of this.peers.values()) {
      if (peer.channel) {
        try {
          peer.channel.close();
        } catch (e) {}
        peer.connected = false;
        peer.channel = null;
      }
    }
    this.peers.clear();
    this._peerBreakers.clear();

    if (this.ws) {
      try {
        this.ws.close();
      } catch (e) {}
      this.ws = null;
    }
    this.connected = false;

    this._seenMessageIds.clear();
    this._signalingBreaker.reset();
  }

  _connectSignaling() {
    return new Promise((resolve, reject) => {
      if (this._isStopping) {
        reject(new Error('Node is stopping'));
        return;
      }

      if (!this._signalingBreaker.canAttempt()) {
        const state = this._signalingBreaker.getState();
        const waitTime = Math.max(0, state.lastFailureTime + 30000 - Date.now());
        console.warn(`[P2P] Circuit breaker open, waiting ${Math.ceil(waitTime / 1000)}s...`);
        reject(new Error('Circuit breaker open'));
        return;
      }

      if (this._connectTimer) {
        clearTimeout(this._connectTimer);
      }

      try {
        console.log(`[P2P] Connecting to signaling server: ${this.signalingServer} (attempt ${this._reconnectAttempts + 1})`);

        this.ws = new WebSocket(this.signalingServer, {
          handshakeTimeout: this._connectTimeout
        });

        this._connectTimer = setTimeout(() => {
          console.warn('[P2P] Signaling connection timeout');
          this._signalingBreaker.recordFailure();
          try {
            this.ws?.terminate();
          } catch (e) {}
          this._handleConnectFailure(new Error('Connection timeout'));
        }, this._connectTimeout);

        this.ws.on('open', () => {
          clearTimeout(this._connectTimer);
          this._connectTimer = null;

          console.log(`[P2P] Connected to signaling server`);
          this.connected = true;
          this._reconnectAttempts = 0;
          this._signalingBreaker.recordSuccess();
          this._sendRegister();

          this.emit('connected');
          resolve();
        });

        this.ws.on('message', (data) => {
          this._stats.messagesReceived++;
          this._stats.bytesReceived += data.length;

          try {
            const msg = JSON.parse(data.toString());
            this._handleSignalingMessage(msg);
          } catch (e) {
            console.error('[P2P] Failed to parse signaling message:', e.message);
          }
        });

        this.ws.on('close', (code, reason) => {
          clearTimeout(this._connectTimer);
          this._connectTimer = null;

          console.log(`[P2P] Disconnected from signaling server (code: ${code})`);
          this.connected = false;
          this._signalingBreaker.recordFailure();
          this._handleDisconnect();
        });

        this.ws.on('error', (err) => {
          console.error('[P2P] Signaling error:', err.message);
          this._signalingBreaker.recordFailure();

          if (!this.connected) {
            clearTimeout(this._connectTimer);
            this._connectTimer = null;
            this._handleConnectFailure(err);
            reject(err);
          }
        });
      } catch (e) {
        clearTimeout(this._connectTimer);
        this._connectTimer = null;
        reject(e);
      }
    });
  }

  _handleConnectFailure(err) {
    if (this._isStopping) return;

    this._reconnectAttempts++;

    if (this._reconnectAttempts >= this._maxReconnectAttempts) {
      console.error('[P2P] Max reconnect attempts reached, giving up');
      this.emit('max-reconnect-reached');
      return;
    }

    const delay = this._calculateReconnectDelay();
    console.log(`[P2P] Reconnecting in ${Math.round(delay)}ms (attempt ${this._reconnectAttempts})...`);

    this._reconnectTimer = setTimeout(() => {
      if (!this._isStopping) {
        this._connectSignaling().catch(() => {});
      }
    }, delay);
  }

  _calculateReconnectDelay() {
    const exponent = Math.min(this._reconnectAttempts, 10);
    let delay = this._baseReconnectDelay * Math.pow(2, exponent);

    delay = Math.min(delay, this._maxReconnectDelay);

    if (this._reconnectJitter) {
      const jitter = delay * 0.2 * (Math.random() - 0.5);
      delay += jitter;
    }

    return Math.max(delay, this._baseReconnectDelay);
  }

  _handleDisconnect() {
    if (this._isStopping) return;

    for (const peer of this.peers.values()) {
      peer.connected = false;
      if (peer.channel) {
        try {
          peer.channel.close();
        } catch (e) {}
        peer.channel = null;
      }
    }

    this.emit('disconnected');

    if (this._reconnectAttempts < this._maxReconnectAttempts) {
      this._handleConnectFailure(new Error('Disconnected'));
    }
  }

  _sendRegister() {
    this._sendSignaling({
      type: 'register',
      nodeName: this.nodeName,
      metadata: {
        ...this.metadata,
        nodeId: this.nodeId
      }
    });
  }

  _sendSignaling(data) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    const msg = JSON.stringify(data);
    const msgSize = Buffer.byteLength(msg);

    if (!this._checkRateLimit(msgSize)) {
      this._stats.droppedMessages++;
      return false;
    }

    try {
      this.ws.send(msg);
      this._stats.messagesSent++;
      this._stats.bytesSent += msgSize;
      return true;
    } catch (e) {
      console.error('[P2P] Failed to send signaling message:', e.message);
      return false;
    }
  }

  _checkRateLimit(messageSize) {
    const now = Date.now();
    const oneSecondAgo = now - 1000;

    while (this._rateLimit._messageTimestamps.length > 0
      && this._rateLimit._messageTimestamps[0] < oneSecondAgo) {
      this._rateLimit._messageTimestamps.shift();
    }

    if (this._rateLimit._messageTimestamps.length >= this._rateLimit.maxMessagesPerSecond) {
      return false;
    }

    this._rateLimit._messageTimestamps.push(now);
    return true;
  }

  _handleSignalingMessage(msg) {
    switch (msg.type) {
      case 'welcome':
        this.nodeId = msg.peerId || this.nodeId;
        this._updatePeerList(msg.peers || []);
        this.emit('welcome', { peerId: this.nodeId, peers: msg.peers });
        break;

      case 'peer-joined':
        this._updatePeerList(msg.peers || []);
        this._onPeerJoined(msg.peerId);
        this.emit('peer-joined', { peerId: msg.peerId, peers: msg.peers });
        break;

      case 'peer-left':
        this._updatePeerList(msg.peers || []);
        this._onPeerLeft(msg.peerId);
        this.emit('peer-left', { peerId: msg.peerId, peers: msg.peers });
        break;

      case 'peer-updated':
        this._updatePeerList(msg.peers || []);
        this.emit('peer-updated', { peers: msg.peers });
        break;

      case 'peer-list':
        this._updatePeerList(msg.peers || []);
        this.emit('peer-list', msg.peers);
        break;

      case 'signal':
      case 'data':
        this._handlePeerMessage(msg);
        break;

      case 'offer':
      case 'answer':
      case 'ice-candidate':
        this._handleWebRTCSignaling(msg);
        break;

      case 'error':
        console.error('[P2P] Signaling error:', msg.message);
        break;

      default:
        break;
    }
  }

  _updatePeerList(peers) {
    const currentIds = new Set(this.peers.keys());
    const newIds = new Set(peers.map(p => p.id));

    for (const peerInfo of peers) {
      if (peerInfo.id === this.nodeId) continue;

      if (!this.peers.has(peerInfo.id)) {
        this.peers.set(peerInfo.id, {
          id: peerInfo.id,
          nodeName: peerInfo.nodeName,
          metadata: peerInfo.metadata || {},
          connected: false,
          channel: null,
          lastMessageTime: 0,
          messageCount: 0,
          bytesReceived: 0,
          bytesSent: 0
        });
        this._peerBreakers.set(peerInfo.id, new CircuitBreaker({
          failureThreshold: 3,
          timeout: 15000
        }));
      } else {
        const peer = this.peers.get(peerInfo.id);
        peer.nodeName = peerInfo.nodeName;
        peer.metadata = peerInfo.metadata || {};
      }
    }

    for (const id of currentIds) {
      if (!newIds.has(id) && id !== this.nodeId) {
        const peer = this.peers.get(id);
        if (peer?.channel) {
          try { peer.channel.close(); } catch (e) {}
        }
        this.peers.delete(id);
        this._peerBreakers.delete(id);
      }
    }
  }

  _onPeerJoined(peerId) {
    if (peerId === this.nodeId) return;
    console.log(`[P2P] Peer joined: ${peerId}`);
    this._establishConnection(peerId);
  }

  _onPeerLeft(peerId) {
    console.log(`[P2P] Peer left: ${peerId}`);
    const peer = this.peers.get(peerId);
    if (peer) {
      if (peer.channel) {
        try { peer.channel.close(); } catch (e) {}
        peer.channel = null;
      }
      peer.connected = false;
    }
  }

  _establishConnection(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return false;
    if (peer.connected) return true;

    const breaker = this._peerBreakers.get(peerId);
    if (breaker && !breaker.canAttempt()) {
      console.warn(`[P2P] Peer ${peerId} circuit breaker open, skipping connection`);
      return false;
    }

    try {
      peer.connected = true;
      peer.channel = {
        send: (data) => {
          return this._sendSignaling({
            type: 'signal',
            to: peerId,
            data
          });
        },
        close: () => {
          peer.connected = false;
        }
      };

      if (breaker) breaker.recordSuccess();

      this.emit('peer-connected', { peerId, peer });
      return true;
    } catch (e) {
      console.error(`[P2P] Failed to establish connection to ${peerId}:`, e.message);
      if (breaker) breaker.recordFailure();
      peer.connected = false;
      return false;
    }
  }

  _handlePeerMessage(msg) {
    const fromId = msg.from || msg.fromId;
    if (!fromId) return;

    const peer = this.peers.get(fromId);
    if (!peer) {
      this._updatePeerList([{ id: fromId, nodeName: fromId.slice(0, 8), metadata: {} }]);
    }

    const currentPeer = this.peers.get(fromId);
    if (currentPeer) {
      currentPeer.lastMessageTime = Date.now();
      currentPeer.messageCount++;
      currentPeer.bytesReceived += JSON.stringify(msg).length;
    }

    if (currentPeer && !currentPeer.connected) {
      this._establishConnection(fromId);
    }

    const data = msg.data;
    if (!data) return;

    const msgId = data.msgId || data.logId || data.requestId;
    if (msgId && this._seenMessageIds.has(msgId)) {
      return;
    }
    if (msgId) {
      this._seenMessageIds.add(msgId);
    }

    if (data.type && this._messageHandlers.has(data.type)) {
      const handler = this._messageHandlers.get(data.type);
      try {
        handler(data, fromId);
      } catch (e) {
        console.error('[P2P] Error handling message:', e.message);
      }
    }

    if (data.requestId) {
      this._handleRequest(data, fromId);
    }

    this.emit('message', { from: fromId, data });
  }

  _handleWebRTCSignaling(msg) {
  }

  sendToPeer(peerId, data) {
    const peer = this.peers.get(peerId);
    if (!peer || !peer.connected || !peer.channel) {
      return false;
    }

    const msgId = data.msgId || uuidv4();
    const dataWithId = { ...data, msgId };

    const result = peer.channel.send(dataWithId);
    if (result) {
      peer.bytesSent += JSON.stringify(dataWithId).length;
    }
    return result;
  }

  broadcast(data) {
    const msgId = data.msgId || uuidv4();
    const dataWithId = { ...data, msgId };

    let count = 0;
    for (const peer of this.peers.values()) {
      if (peer.connected && peer.channel) {
        if (peer.channel.send(dataWithId)) {
          count++;
        }
      }
    }
    return count;
  }

  broadcastGossip(data, excludeId = null) {
    const msgId = data.msgId || uuidv4();

    if (this._seenMessageIds.has(msgId)) {
      return 0;
    }
    this._seenMessageIds.add(msgId);

    const peers = Array.from(this.peers.values()).filter(p => p.connected && p.id !== excludeId);

    if (peers.length === 0) return 0;

    const ttl = data.ttl ?? 5;
    if (ttl <= 0) return 0;

    const fanout = Math.min(peers.length, Math.ceil(Math.sqrt(peers.length)) + 2);

    const shuffled = peers.sort(() => Math.random() - 0.5);
    const targets = shuffled.slice(0, fanout);

    const dataWithId = {
      ...data,
      msgId,
      ttl: ttl - 1
    };

    const delay = data._gossipDelay ?? Math.random() * 100;

    let count = 0;
    if (delay > 0) {
      setTimeout(() => {
        for (const peer of targets) {
          if (peer.channel.send(dataWithId)) {
            count++;
          }
        }
        this._stats.gossipCount++;
      }, delay);
    } else {
      for (const peer of targets) {
        if (peer.channel.send(dataWithId)) {
          count++;
        }
      }
      this._stats.gossipCount++;
    }

    return count;
  }

  onMessage(type, handler) {
    this._messageHandlers.set(type, handler);
  }

  requestToPeer(peerId, data, timeout = 5000) {
    return new Promise((resolve, reject) => {
      const requestId = uuidv4();
      const timer = setTimeout(() => {
        this._pendingRequests.delete(requestId);

        const breaker = this._peerBreakers.get(peerId);
        if (breaker) breaker.recordFailure();

        reject(new Error('Request timeout'));
      }, timeout);

      this._pendingRequests.set(requestId, { resolve, reject, timer, peerId });

      const sent = this.sendToPeer(peerId, {
        ...data,
        requestId
      });

      if (!sent) {
        clearTimeout(timer);
        this._pendingRequests.delete(requestId);
        reject(new Error('Failed to send request'));
      }
    });
  }

  _handleRequest(data, fromId) {
    const requestId = data.requestId;
    if (!requestId) return;

    if (this._requestHandlers.has(data.type)) {
      const handler = this._requestHandlers.get(data.type);
      Promise.resolve()
        .then(() => handler(data, fromId))
        .then(result => {
          this.sendToPeer(fromId, {
            type: 'response',
            requestId,
            result
          });
        })
        .catch(err => {
          this.sendToPeer(fromId, {
            type: 'response',
            requestId,
            error: err.message
          });
        });
    }

    if (data.type === 'response') {
      const pending = this._pendingRequests.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this._pendingRequests.delete(requestId);

        const breaker = this._peerBreakers.get(pending.peerId);
        if (breaker) breaker.recordSuccess();

        if (data.error) {
          pending.reject(new Error(data.error));
        } else {
          pending.resolve(data.result);
        }
      }
    }
  }

  handleRequest(type, handler) {
    this._requestHandlers.set(type, handler);
  }

  getPeers() {
    const result = [];
    for (const [id, peer] of this.peers.entries()) {
      result.push({
        id,
        nodeName: peer.nodeName,
        metadata: peer.metadata,
        connected: peer.connected,
        lastMessageTime: peer.lastMessageTime,
        messageCount: peer.messageCount,
        bytesSent: peer.bytesSent,
        bytesReceived: peer.bytesReceived
      });
    }
    return result;
  }

  getPeerCount() {
    let connected = 0;
    for (const peer of this.peers.values()) {
      if (peer.connected) connected++;
    }
    return {
      total: this.peers.size,
      connected
    };
  }

  updateMetadata(metadata) {
    this.metadata = { ...this.metadata, ...metadata };
    this._sendSignaling({
      type: 'metadata',
      metadata: this.metadata
    });
  }

  getStats() {
    return {
      ...this._stats,
      peers: this.getPeerCount(),
      connected: this.connected,
      circuitBreaker: this._signalingBreaker.getState(),
      seenMessageCacheSize: this._seenMessageIds.size
    };
  }

  getTopology() {
    return {
      nodeId: this.nodeId,
      nodeName: this.nodeName,
      peers: this.getPeers(),
      stats: this.getStats()
    };
  }
}

module.exports = P2PNode;
module.exports.CircuitBreaker = CircuitBreaker;
module.exports.LRUSet = LRUSet;
