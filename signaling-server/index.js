const WebSocket = require('ws');
const { v4: uuidv4 } = require('uuid');

const PORT = process.env.PORT || 8080;

class SignalingServer {
  constructor(port = PORT) {
    this.port = port;
    this.wss = null;
    this.peers = new Map();
  }

  start() {
    this.wss = new WebSocket.Server({ port: this.port });

    console.log(`[Signaling] Signaling server started on port ${this.port}`);

    this.wss.on('connection', (ws, req) => {
      const peerId = uuidv4();
      const peerInfo = {
        id: peerId,
        ws,
        nodeName: null,
        metadata: {}
      };

      this.peers.set(peerId, peerInfo);
      console.log(`[Signaling] Peer connected: ${peerId}`);

      ws.send(JSON.stringify({
        type: 'welcome',
        peerId,
        peers: this._getPeerList()
      }));

      this._broadcast({
        type: 'peer-joined',
        peerId,
        peers: this._getPeerList()
      }, peerId);

      ws.on('message', (message) => {
        try {
          const data = JSON.parse(message.toString());
          this._handleMessage(peerId, data);
        } catch (e) {
          console.error('[Signaling] Invalid message:', e.message);
        }
      });

      ws.on('close', () => {
        console.log(`[Signaling] Peer disconnected: ${peerId}`);
        this.peers.delete(peerId);
        this._broadcast({
          type: 'peer-left',
          peerId,
          peers: this._getPeerList()
        });
      });

      ws.on('error', (err) => {
        console.error(`[Signaling] Peer error ${peerId}:`, err.message);
      });
    });
  }

  _handleMessage(fromId, data) {
    switch (data.type) {
      case 'register':
        this._handleRegister(fromId, data);
        break;
      case 'offer':
      case 'answer':
      case 'ice-candidate':
        this._relayMessage(fromId, data);
        break;
      case 'signal':
        this._relayMessage(fromId, data);
        break;
      case 'peer-list':
        this._sendPeerList(fromId);
        break;
      case 'metadata':
        this._handleMetadata(fromId, data);
        break;
      default:
        break;
    }
  }

  _handleRegister(peerId, data) {
    const peer = this.peers.get(peerId);
    if (peer) {
      peer.nodeName = data.nodeName || null;
      peer.metadata = data.metadata || {};
      this._broadcast({
        type: 'peer-updated',
        peerId,
        peers: this._getPeerList()
      });
    }
  }

  _handleMetadata(peerId, data) {
    const peer = this.peers.get(peerId);
    if (peer) {
      peer.metadata = { ...peer.metadata, ...data.metadata };
      this._broadcast({
        type: 'peer-updated',
        peerId,
        peers: this._getPeerList()
      });
    }
  }

  _relayMessage(fromId, data) {
    const toId = data.to || data.targetId;
    if (!toId) return;

    const targetPeer = this.peers.get(toId);
    if (!targetPeer) {
      const fromPeer = this.peers.get(fromId);
      if (fromPeer) {
        fromPeer.ws.send(JSON.stringify({
          type: 'error',
          message: `Peer ${toId} not found`
        }));
      }
      return;
    }

    const message = {
      ...data,
      from: fromId,
      fromId: fromId
    };

    try {
      targetPeer.ws.send(JSON.stringify(message));
    } catch (e) {
      console.error('[Signaling] Failed to relay message:', e.message);
    }
  }

  _sendPeerList(peerId) {
    const peer = this.peers.get(peerId);
    if (peer) {
      peer.ws.send(JSON.stringify({
        type: 'peer-list',
        peers: this._getPeerList()
      }));
    }
  }

  _getPeerList() {
    const list = [];
    for (const [id, peer] of this.peers.entries()) {
      list.push({
        id,
        nodeName: peer.nodeName,
        metadata: peer.metadata
      });
    }
    return list;
  }

  _broadcast(data, excludeId = null) {
    const message = JSON.stringify(data);
    for (const [id, peer] of this.peers.entries()) {
      if (id !== excludeId) {
        try {
          peer.ws.send(message);
        } catch (e) {
        }
      }
    }
  }

  stop() {
    if (this.wss) {
      this.wss.close();
    }
  }
}

if (require.main === module) {
  const server = new SignalingServer(PORT);
  server.start();
}

module.exports = SignalingServer;
