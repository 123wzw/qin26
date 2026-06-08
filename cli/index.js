#!/usr/bin/env node

const { Command } = require('commander');
const { exec, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const chalk = require('chalk');
const { v4: uuidv4 } = require('uuid');
const os = require('os');
const crypto = require('crypto');

const program = new Command();

program
  .name('p2plog')
  .description('P2P 分布式日志收集系统 CLI 工具')
  .version('1.0.0');

program
  .command('start')
  .description('启动本地 Agent 节点')
  .option('-c, --config <path>', '配置文件路径', './config.json')
  .option('-n, --name <name>', '节点名称')
  .option('-p, --port <port>', 'Web 端口', '3000')
  .option('-s, --signaling <url>', '信令服务器地址', 'ws://localhost:8080')
  .action((options) => {
    startAgent(options);
  });

program
  .command('signaling')
  .description('启动信令服务器')
  .option('-p, --port <port>', '端口', '8080')
  .action((options) => {
    startSignaling(options);
  });

program
  .command('deploy')
  .description('一键部署 Agent 到远程服务器')
  .argument('<host>', '远程服务器地址 (user@host)')
  .option('-p, --port <port>', 'SSH 端口', '22')
  .option('-k, --key <path>', 'SSH 私钥路径', `${os.homedir()}/.ssh/id_rsa`)
  .option('-n, --name <name>', '节点名称')
  .option('-s, --signaling <url>', '信令服务器地址', 'ws://localhost:8080')
  .option('--install-dir <dir>', '安装目录', '/opt/p2p-log-collector')
  .option('--no-nat', '禁用 NAT 穿透配置')
  .action((host, options) => {
    deployAgent(host, options);
  });

program
  .command('query')
  .description('查询日志')
  .option('-u, --url <url>', 'Agent API 地址', 'http://localhost:3000')
  .option('-q, --keyword <keyword>', '关键词搜索')
  .option('-l, --level <level>', '日志级别 (error/warn/info/debug)')
  .option('--source <source>', '日志来源')
  .option('--sql <sql>', 'SQL 查询')
  .option('--all', '分布式查询所有节点')
  .option('--limit <limit>', '返回数量限制', '50')
  .action((options) => {
    queryLogs(options);
  });

program
  .command('status')
  .description('查看节点状态')
  .option('-u, --url <url>', 'Agent API 地址', 'http://localhost:3000')
  .action((options) => {
    showStatus(options);
  });

program
  .command('peers')
  .description('查看 P2P 节点列表')
  .option('-u, --url <url>', 'Agent API 地址', 'http://localhost:3000')
  .action((options) => {
    showPeers(options);
  });

program
  .command('topology')
  .description('查看网络拓扑')
  .option('-u, --url <url>', 'Agent API 地址', 'http://localhost:3000')
  .action((options) => {
    showTopology(options);
  });

program
  .command('cert')
  .description('证书管理')
  .addCommand(new Command('generate')
    .description('生成证书对')
    .option('-o, --output <dir>', '输出目录', './certs')
    .action(generateCert)
  )
  .addCommand(new Command('exchange')
    .description('与远程节点交换证书')
    .argument('<host>', '远程服务器地址 (user@host)')
    .option('-p, --port <port>', 'SSH 端口', '22')
    .option('-k, --key <path>', 'SSH 私钥路径', `${os.homedir()}/.ssh/id_rsa`)
    .option('--cert-dir <dir>', '本地证书目录', './certs')
    .option('--remote-dir <dir>', '远程证书目录', '/opt/p2p-log-collector/certs')
    .action(exchangeCert)
  );

program
  .command('demo')
  .description('启动演示环境（信令服务器 + 多个 Agent）')
  .option('--nodes <count>', '节点数量', '3')
  .option('--base-port <port>', '起始端口', '3000')
  .option('--signaling-port <port>', '信令服务器端口', '8080')
  .action((options) => {
    startDemo(options);
  });

function startAgent(options) {
  const agentPath = path.join(__dirname, '..', 'agent', 'index.js');
  const configPath = path.resolve(options.config);

  const env = { ...process.env };
  if (options.name) env.NODE_NAME = options.name;
  if (options.port) env.WEB_PORT = options.port;
  if (options.signaling) env.SIGNALING_SERVER = options.signaling;

  console.log(chalk.blue(`[Agent] 启动 Agent 节点...`));
  console.log(chalk.blue(`  配置文件: ${configPath}`));
  console.log(chalk.blue(`  Web 端口: ${options.port}`));
  console.log(chalk.blue(`  信令服务器: ${options.signaling}`));

  const child = exec(`node "${agentPath}" "${configPath}"`, {
    env,
    stdio: 'inherit'
  });

  child.on('exit', (code) => {
    process.exit(code);
  });
}

function startSignaling(options) {
  const signalingPath = path.join(__dirname, '..', 'signaling-server', 'index.js');

  console.log(chalk.green(`[Signaling] 启动信令服务器...`));
  console.log(chalk.green(`  端口: ${options.port}`));

  const env = { ...process.env, PORT: options.port };

  const child = exec(`node "${signalingPath}"`, {
    env,
    stdio: 'inherit'
  });

  child.on('exit', (code) => {
    process.exit(code);
  });
}

function deployAgent(host, options) {
  console.log(chalk.blue(`[Deploy] 开始部署 Agent 到 ${host}...`));
  console.log(chalk.blue(`  SSH 端口: ${options.port}`));
  console.log(chalk.blue(`  安装目录: ${options.installDir}`));
  console.log(chalk.blue(`  信令服务器: ${options.signaling}`));

  const nodeName = options.name || `node-${uuidv4().slice(0, 8)}`;
  const installDir = options.installDir;

  const commands = [
    `mkdir -p ${installDir}`,
    `mkdir -p ${installDir}/data`,
    `mkdir -p ${installDir}/certs`
  ];

  const sshCommand = commands.join(' && ');

  console.log(chalk.yellow('\n步骤 1/5: 初始化远程目录...'));
  runSSH(host, options.port, options.key, sshCommand, (err) => {
    if (err) {
      console.error(chalk.red('部署失败:'), err.message);
      return;
    }
    console.log(chalk.green('  ✓ 目录创建成功'));

    console.log(chalk.yellow('\n步骤 2/5: 生成节点证书...'));
    const certDir = path.join(os.tmpdir(), `p2p-cert-${nodeName}`);
    if (!fs.existsSync(certDir)) {
      fs.mkdirSync(certDir, { recursive: true });
    }
    generateCertPair(certDir, nodeName);
    console.log(chalk.green('  ✓ 证书生成成功'));

    console.log(chalk.yellow('\n步骤 3/5: 上传文件到远程服务器...'));
    uploadFiles(host, options.port, options.key, certDir, installDir, () => {
      console.log(chalk.green('  ✓ 文件上传成功'));

      console.log(chalk.yellow('\n步骤 4/5: 安装依赖并配置服务...'));
      setupService(host, options.port, options.key, installDir, nodeName, options.signaling, options.nat, () => {
        console.log(chalk.green('  ✓ 服务配置完成'));

        console.log(chalk.yellow('\n步骤 5/5: 启动 Agent 服务...'));
        startRemoteService(host, options.port, options.key, installDir, () => {
          console.log(chalk.green('  ✓ Agent 启动成功'));
          console.log(chalk.green.bold('\n部署完成！'));
          console.log(chalk.green(`  节点名称: ${nodeName}`));
          console.log(chalk.green(`  安装路径: ${installDir}`));
          console.log(chalk.green(`  信令服务器: ${options.signaling}`));
          console.log();
        });
      });
    });
  });
}

function runSSH(host, port, key, command, callback) {
  const keyArg = key && fs.existsSync(key) ? `-i "${key}"` : '';
  const cmd = `ssh -p ${port} ${keyArg} -o StrictHostKeyChecking=no ${host} "${command}"`;

  exec(cmd, (err, stdout, stderr) => {
    if (err) {
      callback(new Error(stderr || err.message));
    } else {
      callback(null, stdout);
    }
  });
}

function uploadFiles(host, port, key, localDir, remoteDir, callback) {
  const files = [
    'agent',
    'web',
    'signaling-server',
    'package.json'
  ];

  const keyArg = key && fs.existsSync(key) ? `-i "${key}"` : '';
  const projectRoot = path.join(__dirname, '..');

  let uploaded = 0;
  const total = files.length + 1;

  function next() {
    if (uploaded >= total) {
      callback();
      return;
    }

    const src = path.join(projectRoot, files[uploaded] || '');
    const scpCmd = `scp -P ${port} ${keyArg} -o StrictHostKeyChecking=no -r "${src}" ${host}:${remoteDir}/`;

    exec(scpCmd, (err) => {
      if (err) {
        console.log(chalk.yellow(`  警告: 上传 ${files[uploaded]} 失败，跳过`));
      }
      uploaded++;
      next();
    });
  }

  const certSrc = path.join(localDir, '*');
  const certScp = `scp -P ${port} ${keyArg} -o StrictHostKeyChecking=no "${certSrc}" ${host}:${remoteDir}/certs/`;

  exec(certScp, (err) => {
    if (err) {
      console.log(chalk.yellow('  警告: 上传证书失败'));
    }
    uploaded++;
    next();
  });
}

function setupService(host, port, key, installDir, nodeName, signaling, natDisabled, callback) {
  const script = `
    cd ${installDir}
    if command -v npm &> /dev/null; then
      npm install --production 2>&1 | tail -5
    elif command -v node &> /dev/null; then
      echo "Node.js 已安装，但 npm 不可用"
    else
      echo "警告: Node.js 未安装，请手动安装"
    fi
    
    cat > ${installDir}/config.json << 'EOF'
{
  "nodeId": "${nodeName}",
  "nodeName": "${nodeName}",
  "signalingServer": "${signaling}",
  "webPort": 3000,
  "logSources": [
    {
      "type": "syslog",
      "path": "/var/log/syslog"
    },
    {
      "type": "nginx",
      "path": "/var/log/nginx/access.log",
      "format": "combined"
    }
  ],
  "storage": {
    "path": "${installDir}/data/logs.db",
    "maxSizeMB": 1024
  },
  "p2p": {
    "natTraversal": ${!natDisabled}
  }
}
EOF

    if command -v systemctl &> /dev/null; then
      cat > /etc/systemd/system/p2p-log-agent.service << 'EOF2'
[Unit]
Description=P2P Log Collector Agent
After=network.target

[Service]
Type=simple
WorkingDirectory=${installDir}
ExecStart=/usr/bin/env node ${installDir}/agent/index.js ${installDir}/config.json
Restart=always
RestartSec=10
User=root

[Install]
WantedBy=multi-user.target
EOF2
      systemctl daemon-reload
      systemctl enable p2p-log-agent
    fi
  `;

  runSSH(host, port, key, script, (err) => {
    if (err) {
      callback(err);
    } else {
      callback();
    }
  });
}

function startRemoteService(host, port, key, installDir, callback) {
  const cmd = `
    if command -v systemctl &> /dev/null; then
      systemctl start p2p-log-agent
      systemctl status p2p-log-agent | head -5
    else
      cd ${installDir}
      nohup node agent/index.js config.json > agent.log 2>&1 &
      echo "Agent started with PID: \$!"
    fi
  `;

  runSSH(host, port, key, cmd, (err, stdout) => {
    if (err) {
      callback(err);
    } else {
      console.log(chalk.gray(stdout));
      callback();
    }
  });
}

function generateCertPair(dir, name) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: {
      type: 'spki',
      format: 'pem'
    },
    privateKeyEncoding: {
      type: 'pkcs8',
      format: 'pem'
    }
  });

  fs.writeFileSync(path.join(dir, 'cert.pub'), publicKey);
  fs.writeFileSync(path.join(dir, 'cert.key'), privateKey);

  const certInfo = {
    nodeId: name,
    publicKey: publicKey,
    createdAt: new Date().toISOString()
  };
  fs.writeFileSync(path.join(dir, 'cert.json'), JSON.stringify(certInfo, null, 2));
}

function generateCert(options) {
  const outputDir = path.resolve(options.output);
  const name = `node-${uuidv4().slice(0, 8)}`;

  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  generateCertPair(outputDir, name);

  console.log(chalk.green('✓ 证书生成成功'));
  console.log(chalk.gray(`  目录: ${outputDir}`));
  console.log(chalk.gray(`  公钥: cert.pub`));
  console.log(chalk.gray(`  私钥: cert.key`));
  console.log(chalk.gray(`  节点ID: ${name}`));
}

function exchangeCert(host, options) {
  console.log(chalk.blue(`[Cert] 与 ${host} 交换证书...`));

  const localCertDir = path.resolve(options.certDir);
  const localPubPath = path.join(localCertDir, 'cert.pub');

  if (!fs.existsSync(localPubPath)) {
    console.error(chalk.red('错误: 本地证书不存在，请先生成证书'));
    return;
  }

  const localPub = fs.readFileSync(localPubPath, 'utf8');
  console.log(chalk.green('  ✓ 读取本地公钥成功'));

  const keyArg = options.key && fs.existsSync(options.key) ? `-i "${options.key}"` : '';

  const getRemoteCertCmd = `mkdir -p ${options.remoteDir} && cat ${options.remoteDir}/cert.pub 2>/dev/null || echo "NOT_FOUND"`;
  const scpCmd = `scp -P ${options.port} ${keyArg} -o StrictHostKeyChecking=no "${localPubPath}" ${host}:${options.remoteDir}/peers/`;

  runSSH(host, options.port, options.key, `mkdir -p ${options.remoteDir}/peers`, (err) => {
    if (err) {
      console.error(chalk.red('创建远程目录失败:'), err.message);
      return;
    }

    exec(scpCmd, (scpErr) => {
      if (scpErr) {
        console.error(chalk.red('上传本地公钥失败:'), scpErr.message);
        return;
      }
      console.log(chalk.green('  ✓ 本地公钥已上传'));

      runSSH(host, options.port, options.key, getRemoteCertCmd, (err2, stdout) => {
        if (err2) {
          console.error(chalk.red('获取远程公钥失败:'), err2.message);
          return;
        }

        if (stdout.trim() === 'NOT_FOUND') {
          console.log(chalk.yellow('  提示: 远程节点尚未生成证书'));
        } else {
          const peersDir = path.join(localCertDir, 'peers');
          if (!fs.existsSync(peersDir)) {
            fs.mkdirSync(peersDir, { recursive: true });
          }

          const remoteHost = host.split('@')[1] || host;
          fs.writeFileSync(path.join(peersDir, `${remoteHost}.pub`), stdout.trim());
          console.log(chalk.green('  ✓ 远程公钥已保存'));
        }

        console.log(chalk.green.bold('\n证书交换完成！'));
      });
    });
  });
}

function queryLogs(options) {
  const url = options.url.replace(/\/$/, '');

  let queryData;
  if (options.sql) {
    queryData = { type: 'sql', sql: options.sql };
  } else {
    queryData = {
      keyword: options.keyword,
      source: options.source,
      level: options.level,
      limit: parseInt(options.limit, 10) || 50
    };
  }

  const endpoint = options.all ? '/api/query-all' : '/api/query';

  fetch(`${url}${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(queryData)
  })
    .then(r => r.json())
    .then(data => {
      if (options.all) {
        displayDistributedQueryResult(data);
      } else {
        displayQueryResult(data);
      }
    })
    .catch(err => {
      console.error(chalk.red('查询失败:'), err.message);
    });
}

function displayQueryResult(result) {
  console.log();
  console.log(chalk.blue.bold('查询结果'));
  console.log(chalk.gray(`  共 ${result.total} 条记录`));
  console.log();

  if (result.rows && result.rows.length > 0) {
    console.log(chalk.gray('时间'.padEnd(20) + '来源'.padEnd(10) + '级别'.padEnd(8) + '消息'));
    console.log(chalk.gray('─'.repeat(100)));

    for (const row of result.rows.slice(0, 20)) {
      const time = new Date(row.timestamp).toLocaleString();
      const levelColor = getLevelColor(row.level);
      const level = levelColor(row.level.padEnd(6));
      const source = (row.source || '').padEnd(8);
      const message = (row.message || row.raw || '').slice(0, 60);

      console.log(`${time.padEnd(20)} ${source} ${level} ${message}`);
    }

    if (result.rows.length > 20) {
      console.log(chalk.gray(`... 还有 ${result.rows.length - 20} 条记录`));
    }
  } else {
    console.log(chalk.yellow('  没有找到匹配的日志'));
  }
  console.log();
}

function displayDistributedQueryResult(data) {
  console.log();
  console.log(chalk.blue.bold('分布式查询结果'));
  console.log(chalk.gray(`  节点数: ${data.summary.totalNodes}`));
  console.log(chalk.gray(`  命中节点: ${data.summary.hitCount}`));
  console.log(chalk.gray(`  总日志数: ${data.summary.totalLogs}`));
  console.log();

  const hitNodes = data.summary.hitNodes || [];
  if (hitNodes.length > 0) {
    console.log(chalk.yellow.bold('命中节点:'));
    for (const nodeId of hitNodes) {
      const nodeResult = data.results[nodeId];
      const name = nodeResult?.nodeName || nodeId.slice(0, 8);
      const count = nodeResult?.result?.total || 0;
      console.log(chalk.yellow(`  ● ${name} - ${count} 条`));
    }
    console.log();
  }

  let allLogs = [];
  for (const nodeId of Object.keys(data.results)) {
    const nodeResult = data.results[nodeId];
    if (nodeResult.result?.rows) {
      for (const row of nodeResult.result.rows) {
        allLogs.push({
          ...row,
          _nodeName: nodeResult.nodeName
        });
      }
    }
  }

  allLogs.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  allLogs = allLogs.slice(0, 30);

  if (allLogs.length > 0) {
    console.log(chalk.gray('时间'.padEnd(20) + '节点'.padEnd(15) + '级别'.padEnd(8) + '消息'));
    console.log(chalk.gray('─'.repeat(100)));

    for (const row of allLogs) {
      const time = new Date(row.timestamp).toLocaleString();
      const levelColor = getLevelColor(row.level);
      const level = levelColor((row.level || 'info').padEnd(6));
      const node = (row._nodeName || '').slice(0, 12).padEnd(14);
      const message = (row.message || row.raw || '').slice(0, 50);

      console.log(`${time.padEnd(20)} ${node} ${level} ${message}`);
    }
  }
  console.log();
}

function getLevelColor(level) {
  switch (level) {
    case 'error': return chalk.red;
    case 'warn': return chalk.yellow;
    case 'info': return chalk.blue;
    case 'debug': return chalk.gray;
    default: return chalk.white;
  }
}

function showStatus(options) {
  const url = options.url.replace(/\/$/, '');

  fetch(`${url}/api/status`)
    .then(r => r.json())
    .then(status => {
      console.log();
      console.log(chalk.blue.bold('节点状态'));
      console.log();
      console.log(`  节点名称: ${chalk.green(status.nodeName)}`);
      console.log(`  节点ID: ${chalk.gray(status.nodeId)}`);
      console.log();

      console.log(chalk.yellow.bold('  系统资源'));
      console.log(`    CPU: ${chalk.cyan(status.system.cpu + '%')}`);
      console.log(`    内存: ${chalk.cyan(status.system.memory.usagePercent + '%')} (${formatBytes(status.system.memory.used)}/${formatBytes(status.system.memory.total)})`);
      console.log(`    运行时间: ${chalk.cyan(formatUptime(status.system.uptime))}`);
      console.log();

      console.log(chalk.yellow.bold('  日志统计'));
      console.log(`    总日志数: ${chalk.cyan(formatNumber(status.logs.totalLogs))}`);
      console.log(`    今日日志: ${chalk.cyan(formatNumber(status.logs.logsToday))}`);
      console.log(`    日志/秒: ${chalk.cyan(status.logs.logsPerSecond.toFixed(1))}`);

      if (status.logs.byLevel) {
        console.log(`    按级别:`);
        for (const [level, count] of Object.entries(status.logs.byLevel)) {
          const color = getLevelColor(level);
          console.log(`      ${color(level.padEnd(8))}: ${formatNumber(count)}`);
        }
      }
      console.log();

      console.log(chalk.yellow.bold('  P2P 网络'));
      console.log(`    连接状态: ${status.p2p.connected ? chalk.green('已连接') : chalk.red('未连接')}`);
      console.log(`    节点数: ${chalk.cyan(status.p2p.peerCount)}`);
      console.log(`    已连接: ${chalk.cyan(status.p2p.connectedPeers)}`);
      console.log();
    })
    .catch(err => {
      console.error(chalk.red('获取状态失败:'), err.message);
    });
}

function showPeers(options) {
  const url = options.url.replace(/\/$/, '');

  fetch(`${url}/api/peers`)
    .then(r => r.json())
    .then(data => {
      console.log();
      console.log(chalk.blue.bold(`P2P 节点列表 (${data.count.connected}/${data.count.total} 已连接)`));
      console.log();

      if (data.peers.length === 0) {
        console.log(chalk.yellow('  暂无连接的节点'));
      } else {
        console.log(chalk.gray('状态'.padEnd(8) + '节点名'.padEnd(20) + '节点ID'));
        console.log(chalk.gray('─'.repeat(60)));

        for (const peer of data.peers) {
          const status = peer.connected ? chalk.green('在线'.padEnd(6)) : chalk.red('离线'.padEnd(6));
          const name = (peer.nodeName || '').slice(0, 18).padEnd(18);
          console.log(`  ${status}  ${name}  ${chalk.gray(peer.id)}`);
        }
      }
      console.log();
    })
    .catch(err => {
      console.error(chalk.red('获取节点列表失败:'), err.message);
    });
}

function showTopology(options) {
  const url = options.url.replace(/\/$/, '');

  fetch(`${url}/api/topology`)
    .then(r => r.json())
    .then(topology => {
      console.log();
      console.log(chalk.blue.bold('网络拓扑'));
      console.log();
      console.log(chalk.yellow.bold('  节点:'));
      for (const node of topology.nodes) {
        const name = node.label || node.nodeName || node.id.slice(0, 8);
        const marker = node.isLocal ? chalk.green('●') : chalk.gray('○');
        const status = node.connected !== false ? chalk.green('在线') : chalk.red('离线');
        console.log(`    ${marker} ${name} [${status}]`);
      }
      console.log();

      console.log(chalk.yellow.bold('  连接:'));
      for (const edge of topology.edges) {
        const from = edge.from.slice(0, 8);
        const to = edge.to.slice(0, 8);
        console.log(`    ${chalk.cyan(from)} ↔ ${chalk.cyan(to)}`);
      }
      console.log();
    })
    .catch(err => {
      console.error(chalk.red('获取拓扑失败:'), err.message);
    });
}

function startDemo(options) {
  const numNodes = parseInt(options.nodes, 10);
  const basePort = parseInt(options.basePort, 10);
  const signalingPort = parseInt(options.signalingPort, 10);

  console.log(chalk.blue.bold('🚀 启动演示环境'));
  console.log(chalk.gray(`  节点数量: ${numNodes}`));
  console.log(chalk.gray(`  起始端口: ${basePort}`));
  console.log(chalk.gray(`  信令端口: ${signalingPort}`));
  console.log();

  const signalingPath = path.join(__dirname, '..', 'signaling-server', 'index.js');
  const agentPath = path.join(__dirname, '..', 'agent', 'index.js');

  const signalingProc = exec(`node "${signalingPath}"`, {
    env: { ...process.env, PORT: signalingPort },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  signalingProc.stdout.on('data', (data) => {
    process.stdout.write(chalk.green('[Signaling] ') + data.toString());
  });
  signalingProc.stderr.on('data', (data) => {
    process.stderr.write(chalk.red('[Signaling] ') + data.toString());
  });

  setTimeout(() => {
    for (let i = 0; i < numNodes; i++) {
      const port = basePort + i;
      const nodeName = `demo-node-${i + 1}`;

      const config = {
        nodeId: `demo-node-${i + 1}`,
        nodeName: nodeName,
        signalingServer: `ws://localhost:${signalingPort}`,
        webPort: port,
        logSources: [],
        storage: {
          path: `./data/demo-${i + 1}.db`,
          maxSizeMB: 100
        }
      };

      const configPath = path.join(os.tmpdir(), `p2p-demo-config-${i}.json`);
      fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

      const agentProc = exec(`node "${agentPath}" "${configPath}"`, {
        env: {
          ...process.env,
          NODE_NAME: nodeName,
          WEB_PORT: port,
          SIGNALING_SERVER: `ws://localhost:${signalingPort}`
        },
        stdio: ['pipe', 'pipe', 'pipe']
      });

      const color = i % 2 === 0 ? chalk.cyan : chalk.magenta;
      agentProc.stdout.on('data', (data) => {
        process.stdout.write(color(`[${nodeName}] `) + data.toString());
      });
      agentProc.stderr.on('data', (data) => {
        process.stderr.write(chalk.red(`[${nodeName}] `) + data.toString());
      });
    }

    setTimeout(() => {
      console.log();
      console.log(chalk.green.bold('✅ 演示环境已启动'));
      console.log();
      console.log(chalk.yellow('  Web 管理界面:'));
      console.log(`    - 节点 1: http://localhost:${basePort}`);
      console.log(`    - 节点 2: http://localhost:${basePort + 1}`);
      console.log(`    - ... 以此类推`);
      console.log();
      console.log(chalk.yellow('  信令服务器: ws://localhost:' + signalingPort));
      console.log();
      console.log(chalk.gray('  按 Ctrl+C 停止所有服务'));
      console.log();

      injectDemoLogs(numNodes, basePort);
    }, 2000);
  }, 1000);

  process.on('SIGINT', () => {
    console.log(chalk.yellow('\n正在停止演示环境...'));
    process.exit(0);
  });
}

function injectDemoLogs(numNodes, basePort) {
  const levels = ['info', 'info', 'info', 'warn', 'error', 'debug'];
  const sources = ['nginx', 'syslog', 'json', 'api'];
  const messages = [
    'User login successful',
    'Page view: /home',
    'Database query completed in 45ms',
    'Cache hit for key: user:123',
    'Rate limit exceeded for IP 192.168.1.100',
    'Connection timeout to backend service',
    'Configuration reloaded',
    'Scheduled task executed',
    'Memory usage high: 85%',
    'Disk space warning: /var/log'
  ];

  setInterval(() => {
    for (let i = 0; i < numNodes; i++) {
      if (Math.random() > 0.3) continue;

      const port = basePort + i;
      const level = levels[Math.floor(Math.random() * levels.length)];
      const source = sources[Math.floor(Math.random() * sources.length)];
      const message = messages[Math.floor(Math.random() * messages.length)];

      fetch(`http://localhost:${port}/api/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          level,
          source,
          message,
          timestamp: Date.now()
        })
      }).catch(() => {});
    }
  }, 2000);
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
}

function formatNumber(n) {
  if (n < 1000) return n.toString();
  if (n < 1000000) return (n / 1000).toFixed(1) + 'K';
  return (n / 1000000).toFixed(1) + 'M';
}

function formatUptime(seconds) {
  if (seconds < 60) return Math.floor(seconds) + ' 秒';
  if (seconds < 3600) return Math.floor(seconds / 60) + ' 分钟';
  if (seconds < 86400) return Math.floor(seconds / 3600) + ' 小时';
  return Math.floor(seconds / 86400) + ' 天 ' + Math.floor((seconds % 86400) / 3600) + ' 小时';
}

program.parse(process.argv);
