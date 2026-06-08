let topologyNetwork = null;
let topologyNodes = null;
let topologyEdges = null;
let hitNodeIds = new Set();

window.initTopology = function(topology) {
  const container = document.getElementById('topology-graph');

  const nodes = new vis.DataSet();
  const edges = new vis.DataSet();

  for (const node of topology.nodes) {
    nodes.add(createNodeData(node));
  }

  for (const edge of topology.edges) {
    edges.add({
      id: `${edge.from}-${edge.to}`,
      from: edge.from,
      to: edge.to,
      color: {
        color: '#334155',
        highlight: '#38bdf8',
        hover: '#475569'
      },
      width: 2,
      smooth: {
        type: 'continuous'
      }
    });
  }

  const options = {
    nodes: {
      shape: 'dot',
      size: 25,
      font: {
        color: '#e2e8f0',
        size: 12,
        face: 'arial'
      },
      borderWidth: 2,
      borderWidthSelected: 3
    },
    edges: {
      smooth: {
        type: 'continuous'
      }
    },
    physics: {
      enabled: true,
      barnesHut: {
        gravitationalConstant: -3000,
        centralGravity: 0.3,
        springLength: 150,
        springConstant: 0.04
      },
      stabilization: {
        enabled: true,
        iterations: 100
      }
    },
    interaction: {
      hover: true,
      tooltipDelay: 200,
      hideEdgesOnDrag: false
    }
  };

  topologyNodes = nodes;
  topologyEdges = edges;
  topologyNetwork = new vis.Network(container, { nodes, edges }, options);

  topologyNetwork.on('selectNode', function(params) {
    if (params.nodes.length > 0) {
      const nodeId = params.nodes[0];
      showNodeInfo(nodeId);
    }
  });

  window.topologyNetwork = topologyNetwork;
  window.topologyNodes = nodes;
  window.topologyEdges = edges;
};

window.updateTopology = function(topology) {
  if (!topologyNodes || !topologyEdges) {
    window.initTopology(topology);
    return;
  }

  const existingIds = new Set(topologyNodes.getIds());
  const newIds = new Set(topology.nodes.map(n => n.id));

  for (const id of existingIds) {
    if (!newIds.has(id)) {
      topologyNodes.remove(id);
    }
  }

  const existingEdgeIds = new Set(topologyEdges.getIds());
  const newEdgeIds = new Set(topology.edges.map(e => `${e.from}-${e.to}`));

  for (const id of existingEdgeIds) {
    if (!newEdgeIds.has(id)) {
      topologyEdges.remove(id);
    }
  }

  for (const node of topology.nodes) {
    const nodeData = createNodeData(node);
    if (existingIds.has(node.id)) {
      topologyNodes.update(nodeData);
    } else {
      topologyNodes.add(nodeData);
    }
  }

  for (const edge of topology.edges) {
    const edgeId = `${edge.from}-${edge.to}`;
    if (!existingEdgeIds.has(edgeId)) {
      const isHit = hitNodeIds.has(edge.from) && hitNodeIds.has(edge.to);
      topologyEdges.add({
        id: edgeId,
        from: edge.from,
        to: edge.to,
        color: {
          color: isHit ? '#f59e0b' : '#334155',
          highlight: '#38bdf8',
          hover: '#475569'
        },
        width: isHit ? 3 : 2,
        smooth: {
          type: 'continuous'
        }
      });
    }
  }
};

function createNodeData(node) {
  const isLocal = node.isLocal;
  const isHit = hitNodeIds.has(node.id);
  const cpu = node.system?.cpu || node.cpu || 0;
  const memory = node.system?.memory?.usagePercent || node.memory || 0;
  const totalLogs = node.logs?.totalLogs || node.totalLogs || 0;

  let color = {
    background: '#1e293b',
    border: '#38bdf8',
    highlight: {
      background: '#38bdf8',
      border: '#0ea5e9'
    },
    hover: {
      background: '#334155',
      border: '#38bdf8'
    }
  };

  if (isHit) {
    color = {
      background: '#78350f',
      border: '#f59e0b',
      highlight: {
        background: '#f59e0b',
        border: '#d97706'
      },
      hover: {
        background: '#92400e',
        border: '#f59e0b'
      }
    };
  }

  if (isLocal) {
    color = {
      background: '#14532d',
      border: '#22c55e',
      highlight: {
        background: '#22c55e',
        border: '#16a34a'
      },
      hover: {
        background: '#166534',
        border: '#22c55e'
      }
    };
    if (isHit) {
      color = {
        background: '#78350f',
        border: '#22c55e',
        highlight: {
          background: '#f59e0b',
          border: '#22c55e'
        }
      };
    }
  }

  const size = isHit ? 35 : (isLocal ? 30 : 25);

  return {
    id: node.id,
    label: node.label || node.nodeName || node.id.slice(0, 8),
    title: createNodeTooltip(node),
    color: color,
    size: size,
    font: {
      color: isHit ? '#f59e0b' : (isLocal ? '#22c55e' : '#e2e8f0'),
      size: 12,
      face: 'arial',
      strokeWidth: 3,
      strokeColor: '#0f172a'
    },
    shape: 'dot'
  };
}

function createNodeTooltip(node) {
  const name = node.label || node.nodeName || node.id;
  const cpu = node.system?.cpu || node.cpu || '?';
  const memory = node.system?.memory?.usagePercent || node.memory || '?';
  const totalLogs = node.logs?.totalLogs || node.totalLogs || '?';
  const logsPerSec = node.logs?.logsPerSecond || node.logsPerSecond || '?';
  const peerCount = node.p2p?.peerCount || '?';

  return `
    <div style="font-family: arial; font-size: 12px; padding: 8px;">
      <div style="font-weight: bold; font-size: 14px; margin-bottom: 8px; color: #38bdf8;">
        ${escapeHtml(name)}
      </div>
      <div>CPU: <b>${cpu}%</b></div>
      <div>内存: <b>${memory}%</b></div>
      <div>总日志: <b>${formatNum(totalLogs)}</b></div>
      <div>日志/秒: <b>${logsPerSec}</b></div>
      <div>连接节点: <b>${peerCount}</b></div>
      ${node.isLocal ? '<div style="color: #22c55e; margin-top: 4px;">本地节点</div>' : ''}
    </div>
  `;
}

function formatNum(n) {
  if (typeof n !== 'number') return n;
  if (n < 1000) return n.toString();
  if (n < 1000000) return (n / 1000).toFixed(1) + 'K';
  return (n / 1000000).toFixed(1) + 'M';
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

window.highlightHitNodes = function(nodeIds) {
  hitNodeIds = new Set(nodeIds);

  if (!topologyNodes) return;

  const allNodes = topologyNodes.get();
  const updates = [];

  for (const node of allNodes) {
    const isHit = hitNodeIds.has(node.id);
    const isLocal = false;

    if (isHit) {
      updates.push({
        id: node.id,
        color: {
          background: '#78350f',
          border: '#f59e0b',
          highlight: {
            background: '#f59e0b',
            border: '#d97706'
          }
        },
        size: 35,
        font: {
          color: '#f59e0b',
          size: 13,
          face: 'arial',
          strokeWidth: 3,
          strokeColor: '#0f172a'
        }
      });
    } else {
      updates.push({
        id: node.id,
        color: {
          background: '#1e293b',
          border: '#334155',
          highlight: {
            background: '#38bdf8',
            border: '#0ea5e9'
          }
        },
        size: 25,
        font: {
          color: '#94a3b8',
          size: 12,
          face: 'arial',
          strokeWidth: 3,
          strokeColor: '#0f172a'
        }
      });
    }
  }

  topologyNodes.update(updates);

  if (topologyEdges) {
    const allEdges = topologyEdges.get();
    const edgeUpdates = [];

    for (const edge of allEdges) {
      const isHit = hitNodeIds.has(edge.from) && hitNodeIds.has(edge.to);
      edgeUpdates.push({
        id: edge.id,
        color: {
          color: isHit ? '#f59e0b' : '#334155',
          highlight: '#38bdf8'
        },
        width: isHit ? 3 : 2
      });
    }

    topologyEdges.update(edgeUpdates);
  }
};

window.clearHitHighlight = function() {
  hitNodeIds.clear();
  fetch('/api/topology')
    .then(r => r.json())
    .then(topology => {
      window.updateTopology(topology);
    })
    .catch(e => console.error(e));
};

function showNodeInfo(nodeId) {
  console.log('Selected node:', nodeId);
}
