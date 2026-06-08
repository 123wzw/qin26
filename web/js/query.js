let currentTab = 'search';
let lastQueryResult = null;

window.switchTab = function(tab) {
  currentTab = tab;

  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });

  document.querySelectorAll('.tab-content').forEach(content => {
    content.classList.add('hidden');
  });
  document.getElementById(`tab-${tab}`).classList.remove('hidden');
};

window.executeQuery = function() {
  const queryAllNodes = document.getElementById('queryAllNodes').checked;
  let query = {};

  if (currentTab === 'search') {
    const keyword = document.getElementById('searchInput').value.trim();
    const source = document.getElementById('sourceSelect').value;
    const level = document.getElementById('levelSelect').value;
    const limit = parseInt(document.getElementById('limitInput').value, 10) || 50;

    query = {
      type: 'search',
      keyword,
      source: source || undefined,
      level: level || undefined,
      limit
    };
  } else {
    const sql = document.getElementById('sqlInput').value.trim();
    query = {
      type: 'sql',
      sql
    };
  }

  if (queryAllNodes) {
    executeDistributedQuery(query);
  } else {
    executeLocalQuery(query);
  }
};

function executeLocalQuery(query) {
  fetch('/api/query', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(query)
  })
    .then(r => r.json())
    .then(result => {
      displayResults({
        query,
        results: {
          local: {
            nodeId: 'local',
            nodeName: '本地节点',
            result: result,
            hit: result.total > 0
          }
        },
        summary: {
          totalNodes: 1,
          hitNodes: result.total > 0 ? ['local'] : [],
          hitCount: result.total > 0 ? 1 : 0,
          totalLogs: result.total
        }
      });

      if (window.clearHitHighlight) {
        window.clearHitHighlight();
      }
    })
    .catch(e => {
      console.error('Query error:', e);
      alert('查询失败: ' + e.message);
    });
}

function executeDistributedQuery(query) {
  document.getElementById('resultsSummary').innerHTML = '<span style="color: #38bdf8;">正在查询所有节点...</span>';

  fetch('/api/query-all', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(query)
  })
    .then(r => r.json())
    .then(result => {
      displayResults(result);

      if (result.summary && result.summary.hitNodes && window.highlightHitNodes) {
        window.highlightHitNodes(result.summary.hitNodes);
      }

      updateNodeListWithHits(result.summary?.hitNodes || []);
    })
    .catch(e => {
      console.error('Distributed query error:', e);
      document.getElementById('resultsSummary').innerHTML = '<span style="color: #ef4444;">查询失败: ' + escapeHtml(e.message) + '</span>';
    });
}

function displayResults(data) {
  lastQueryResult = data;
  const { results, summary } = data;

  document.getElementById('resultsSummary').innerHTML = `
    查询完成 · 共 ${summary.totalNodes} 个节点 · 
    <span style="color: ${summary.hitCount > 0 ? '#f59e0b' : '#64748b'};">
      ${summary.hitCount} 个节点命中
    </span> · 
    共 ${formatNumber(summary.totalLogs)} 条记录
  `;

  const hitContainer = document.getElementById('hitNodes');
  hitContainer.innerHTML = '';

  for (const nodeId of Object.keys(results)) {
    const nodeResult = results[nodeId];
    if (!nodeResult.hit && !nodeResult.error) continue;

    const badge = document.createElement('span');
    badge.className = 'hit-node-badge';
    const count = nodeResult.result?.total || 0;
    const name = nodeResult.nodeName || nodeId.slice(0, 8);

    if (nodeResult.error) {
      badge.style.background = 'rgba(239, 68, 68, 0.15)';
      badge.style.borderColor = '#ef4444';
      badge.style.color = '#ef4444';
      badge.innerHTML = `${escapeHtml(name)} <span class="count" style="background: #ef4444; color: white;">错误</span>`;
    } else {
      badge.innerHTML = `${escapeHtml(name)} <span class="count">${count}</span>`;
    }

    hitContainer.appendChild(badge);
  }

  const tbody = document.getElementById('resultsBody');
  tbody.innerHTML = '';

  let allLogs = [];
  for (const nodeId of Object.keys(results)) {
    const nodeResult = results[nodeId];
    if (nodeResult.result?.rows) {
      for (const row of nodeResult.result.rows) {
        allLogs.push({
          ...row,
          _nodeId: nodeId,
          _nodeName: nodeResult.nodeName
        });
      }
    }
  }

  allLogs.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  allLogs = allLogs.slice(0, 200);

  for (const log of allLogs) {
    const tr = document.createElement('tr');
    const level = log.level || 'info';
    const nodeName = log._nodeName || log.nodeName || log._nodeId?.slice(0, 8) || '-';

    tr.innerHTML = `
      <td>${formatTimestamp(log.timestamp)}</td>
      <td>${escapeHtml(nodeName)}</td>
      <td>${escapeHtml(log.source || '-')}</td>
      <td><span class="log-level ${level}">${level}</span></td>
      <td>${escapeHtml((log.message || log.raw || '').slice(0, 150))}</td>
    `;
    tbody.appendChild(tr);
  }

  if (allLogs.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: #64748b; padding: 20px;">没有找到匹配的日志</td></tr>';
  }
}

function updateNodeListWithHits(hitNodeIds) {
  const hitSet = new Set(hitNodeIds);
  const nodeItems = document.querySelectorAll('.node-item');

  for (const item of nodeItems) {
    const nodeId = item.dataset.nodeId;
    item.classList.toggle('hit', hitSet.has(nodeId));
  }
}

function formatNumber(n) {
  if (typeof n !== 'number') return '0';
  if (n < 1000) return n.toString();
  if (n < 1000000) return (n / 1000).toFixed(1) + 'K';
  return (n / 1000000).toFixed(1) + 'M';
}

function formatTimestamp(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  const pad = (n) => n.toString().padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function escapeHtml(text) {
  if (typeof text !== 'string') return String(text || '');
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    executeQuery();
  }
});

socket.on('query-all-result', (result) => {
  if (result.error) {
    document.getElementById('resultsSummary').innerHTML = '<span style="color: #ef4444;">查询失败: ' + escapeHtml(result.error) + '</span>';
    return;
  }
  displayResults(result);
  if (result.summary && result.summary.hitNodes && window.highlightHitNodes) {
    window.highlightHitNodes(result.summary.hitNodes);
  }
  updateNodeListWithHits(result.summary?.hitNodes || []);
});
