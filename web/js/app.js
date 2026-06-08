const socket = io();
let currentStatus = null;

socket.on('connect', () => {
  console.log('Connected to server');
});

socket.on('status', (status) => {
  currentStatus = status;
  updateStatusDisplay(status);
  updateNodeList();
});

socket.on('log', (log) => {
  addLiveLog(log);
});

socket.on('topology', (topology) => {
  if (window.updateTopology) {
    window.updateTopology(topology);
  }
});

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function formatTime(seconds) {
  if (seconds < 60) return Math.floor(seconds) + 's';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ' + Math.floor(seconds % 60) + 's';
  if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ' + Math.floor((seconds % 3600) / 60) + 'm';
  return Math.floor(seconds / 86400) + 'd ' + Math.floor((seconds % 86400) / 3600) + 'h';
}

function formatTimestamp(ts) {
  const d = new Date(ts);
  const pad = (n) => n.toString().padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function updateStatusDisplay(status) {
  document.getElementById('cpuBar').style.width = status.system.cpu + '%';
  document.getElementById('cpuValue').textContent = status.system.cpu + '%';
  document.getElementById('memoryBar').style.width = status.system.memory.usagePercent + '%';
  document.getElementById('memoryValue').textContent = status.system.memory.usagePercent + '%';
  document.getElementById('nodeName').textContent = status.nodeName;
  document.getElementById('uptime').textContent = formatTime(status.system.uptime);
  document.getElementById('nodeCount').textContent = status.p2p.peerCount + 1;
  document.getElementById('totalLogs').textContent = formatNumber(status.logs.totalLogs);
  document.getElementById('logsPerSecond').textContent = status.logs.logsPerSecond.toFixed(1);

  updateLevelStats(status.logs.byLevel || {});
}

function formatNumber(n) {
  if (n < 1000) return n.toString();
  if (n < 1000000) return (n / 1000).toFixed(1) + 'K';
  return (n / 1000000).toFixed(1) + 'M';
}

function updateLevelStats(byLevel) {
  const container = document.getElementById('levelStats');
  container.innerHTML = '';

  const levels = ['error', 'warn', 'info', 'debug', 'unknown'];
  for (const level of levels) {
    const count = byLevel[level] || 0;
    if (count === 0 && level === 'unknown') continue;

    const item = document.createElement('div');
    item.className = 'level-item';
    item.innerHTML = `
      <span class="level-dot ${level}"></span>
      <span class="level-name">${level}</span>
      <span class="level-count">${formatNumber(count)}</span>
    `;
    container.appendChild(item);
  }
}

function updateNodeList() {
  const container = document.getElementById('nodeList');

  fetch('/api/topology')
    .then(r => r.json())
    .then(topology => {
      container.innerHTML = '';

      for (const node of topology.nodes) {
        const item = document.createElement('div');
        item.className = `node-item ${node.isLocal ? 'local' : ''}`;
        item.dataset.nodeId = node.id;

        const cpu = node.system?.cpu || 0;
        const logs = node.logs?.totalLogs || '?';

        item.innerHTML = `
          <span class="node-status ${node.connected !== false ? 'online' : 'offline'}"></span>
          <div class="node-info">
            <div class="node-name">${node.label || node.nodeName || node.id.slice(0, 8)}</div>
            <div class="node-sub">CPU: ${cpu}% · 日志: ${formatNumber(logs)}</div>
          </div>
        `;
        container.appendChild(item);
      }
    })
    .catch(e => {
      console.error('Failed to load topology:', e);
    });
}

function addLiveLog(log) {
  const container = document.getElementById('liveLogs');
  const item = document.createElement('div');
  item.className = 'live-log-item';

  const levelClass = log.level || 'info';
  const source = log.source || 'unknown';
  const message = log.message || log.raw || '';

  item.innerHTML = `
    <span class="live-log-time">${formatTimestamp(log.timestamp || Date.now())}</span>
    <span class="live-log-source">[${source}]</span>
    <span class="live-log-level log-level ${levelClass}">${log.level || 'info'}</span>
    <span class="live-log-message">${escapeHtml(message.slice(0, 200))}</span>
  `;

  container.insertBefore(item, container.firstChild);

  while (container.children.length > 50) {
    container.removeChild(container.lastChild);
  }
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

document.addEventListener('DOMContentLoaded', () => {
  updateNodeList();

  fetch('/api/status')
    .then(r => r.json())
    .then(status => {
      currentStatus = status;
      updateStatusDisplay(status);
    })
    .catch(e => console.error(e));

  fetch('/api/topology')
    .then(r => r.json())
    .then(topology => {
      if (window.initTopology) {
        window.initTopology(topology);
      }
    })
    .catch(e => console.error(e));
});

window.fitTopology = function() {
  if (window.topologyNetwork) {
    window.topologyNetwork.fit();
  }
};

window.refreshTopology = function() {
  fetch('/api/topology')
    .then(r => r.json())
    .then(topology => {
      if (window.updateTopology) {
        window.updateTopology(topology);
      }
      updateNodeList();
    })
    .catch(e => console.error(e));
};
