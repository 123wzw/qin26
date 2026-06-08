# P2P 分布式日志收集系统

一个基于 P2P 架构的分布式日志收集系统，采用 WebRTC 数据通道构建 Mesh 网络，实现去中心化的日志采集、传播和查询。

## 🌟 特性

- **去中心化架构**：没有中心节点，每个 Agent 都是对等节点，形成 Mesh 网络
- **WebRTC 数据通道**：基于 WebRTC Data Channel 实现节点间通信（当前版本使用信令服务器中继，可无缝切换到 WebRTC 直连）
- **Gossip 协议传播**：日志通过 Gossip 协议在网络中泛洪传播
- **本地结构化解析**：支持 Nginx access log、Syslog、JSON 应用日志的本地解析
- **SQLite 本地存储**：每个节点使用 SQLite 本地存储日志，支持 SQL 查询
- **分布式查询**：查询指令下发到所有节点，并行执行，结果汇聚
- **Web 管理界面**：可视化网络拓扑图，实时监控节点状态，高亮显示查询命中节点
- **命令行工具**：一键部署、证书交换、状态查询、日志查询
- **系统资源监控**：CPU、内存、网络、进程状态实时监控

## 🏗️ 架构设计

```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│   Node A    │     │   Node B    │     │   Node C    │
│  ┌───────┐  │     │  ┌───────┐  │     │  ┌───────┐  │
│  │ Agent │  │◄───►│  │ Agent │  │◄───►│  │ Agent │  │
│  └───────┘  │     │  └───────┘  │     │  └───────┘  │
│  SQLite DB │     │  SQLite DB │     │  SQLite DB │
│  Log Parser│     │  Log Parser│     │  Log Parser│
│  Monitor   │     │  Monitor   │     │  Monitor   │
│  Web UI    │     │  Web UI    │     │  Web UI    │
└─────────────┘     └─────────────┘     └─────────────┘
       │                   │                   │
       └───────────────────┼───────────────────┘
                           ▼
                    ┌─────────────┐
                    │  Signaling  │
                    │   Server    │
                    └─────────────┘
```

## 📁 项目结构

```
p2p-log-collector/
├── agent/                  # Agent 核心模块
│   ├── index.js           # Agent 主入口
│   ├── log-parser.js      # 日志解析器（Nginx/Syslog/JSON）
│   ├── log-collector.js   # 日志采集器
│   ├── storage.js         # SQLite 存储模块
│   ├── p2p.js             # P2P 网络层
│   └── monitor.js         # 系统监控模块
├── signaling-server/       # 信令服务器
│   └── index.js           # 信令服务入口
├── web/                    # Web 管理界面
│   ├── index.html         # 主页面
│   ├── css/style.css      # 样式
│   └── js/                # 前端脚本
│       ├── app.js         # 主应用
│       ├── topology.js    # 拓扑图
│       └── query.js       # 查询功能
├── cli/                    # 命令行工具
│   └── index.js           # CLI 入口
├── config.example.json    # 配置示例
├── package.json           # 项目依赖
└── README.md              # 项目文档
```

## 🚀 快速开始

### 安装依赖

```bash
npm install
```

### 启动演示环境

一键启动信令服务器和多个 Agent 节点，自动生成演示日志：

```bash
node cli/index.js demo --nodes 3
```

或者使用 npm script：

```bash
npm run demo
```

### 手动启动

#### 1. 启动信令服务器

```bash
node signaling-server/index.js
# 或
npm run signaling
```

#### 2. 启动 Agent 节点

```bash
# 节点 1
NODE_NAME=node-1 WEB_PORT=3001 node agent/index.js

# 节点 2
NODE_NAME=node-2 WEB_PORT=3002 node agent/index.js
```

#### 3. 访问 Web 界面

打开浏览器访问 `http://localhost:3001`

## 📖 使用说明

### 命令行工具

#### 查看节点状态

```bash
node cli/index.js status -u http://localhost:3001
```

#### 查看 P2P 节点列表

```bash
node cli/index.js peers -u http://localhost:3001
```

#### 查看网络拓扑

```bash
node cli/index.js topology -u http://localhost:3001
```

#### 查询日志

```bash
# 关键词搜索
node cli/index.js query -u http://localhost:3001 -q "error"

# 按级别过滤
node cli/index.js query -u http://localhost:3001 --level error

# SQL 查询
node cli/index.js query -u http://localhost:3001 --sql "SELECT * FROM logs WHERE level='error' LIMIT 10"

# 分布式查询所有节点
node cli/index.js query -u http://localhost:3001 -q "login" --all
```

#### 部署到远程服务器

```bash
node cli/index.js deploy user@192.168.1.100 \
  --name prod-node-1 \
  --signaling ws://signaling.example.com:8080 \
  --install-dir /opt/p2p-log-collector
```

#### 证书管理

```bash
# 生成证书
node cli/index.js cert generate -o ./certs

# 与远程节点交换证书
node cli/index.js cert exchange user@192.168.1.100
```

### 配置文件

复制 `config.example.json` 为 `config.json` 并根据需要修改：

```json
{
  "nodeId": "node-1",
  "nodeName": "生产节点1",
  "signalingServer": "ws://localhost:8080",
  "webPort": 3000,
  "logSources": [
    {
      "type": "nginx",
      "path": "/var/log/nginx/access.log",
      "format": "combined"
    },
    {
      "type": "syslog",
      "path": "/var/log/syslog"
    },
    {
      "type": "json",
      "path": "/var/log/app/app.log"
    }
  ],
  "storage": {
    "path": "./data/logs.db",
    "maxSizeMB": 1024
  },
  "p2p": {
    "iceServers": [
      { "urls": "stun:stun.l.google.com:19302" }
    ]
  }
}
```

### API 接口

#### 获取节点状态

```
GET /api/status
```

#### 获取网络拓扑

```
GET /api/topology
```

#### 查询本地日志

```
GET /api/logs?source=nginx&level=error&q=keyword&limit=50
```

#### 提交日志

```
POST /api/logs
Content-Type: application/json

{
  "level": "info",
  "source": "api",
  "message": "User login",
  "timestamp": 1234567890000
}
```

#### SQL 查询

```
POST /api/query
Content-Type: application/json

{
  "sql": "SELECT * FROM logs WHERE level='error' LIMIT 100"
}
```

#### 分布式查询所有节点

```
POST /api/query-all
Content-Type: application/json

{
  "type": "search",
  "keyword": "error",
  "level": "error"
}
```

#### 获取 P2P 节点列表

```
GET /api/peers
```

## 🔧 日志解析器

### Nginx Access Log

支持 combined 和 common 格式，也支持自定义格式。

解析后字段：
- `ip` - 客户端 IP
- `method` - HTTP 方法
- `path` - 请求路径
- `status` - 状态码
- `bytes` - 响应字节数
- `referer` - 来源页
- `userAgent` - 用户代理

### Syslog

支持 RFC3164 和 RFC5424 格式。

解析后字段：
- `facility` - 设施类型
- `severity` - 严重级别
- `host` - 主机名
- `process` - 进程名
- `pid` - 进程 ID
- `message` - 消息内容

### JSON 日志

支持任意 JSON 格式的应用日志。

自动识别字段：
- `timestamp` / `time` / `ts` - 时间戳
- `level` / `severity` / `log_level` - 日志级别
- `message` / `msg` / `content` - 消息内容

## 🌐 Web 管理界面

### 功能特性

1. **网络拓扑图**
   - 可视化显示所有节点和连接
   - 节点显示 CPU、内存、日志数量等信息
   - 支持拖拽、缩放、自适应视图

2. **节点监控**
   - 实时 CPU/内存使用率
   - 日志采集速率
   - 按来源和级别分类统计

3. **分布式查询**
   - 关键词搜索和 SQL 查询两种模式
   - 查询结果高亮显示命中节点
   - 拓扑图上高亮命中节点
   - 结果表格展示详细日志

4. **实时日志流**
   - 底部实时显示最新日志
   - 不同级别用不同颜色标识

## 🔒 安全特性

- 证书生成和交换机制
- 节点身份验证
- SQL 注入防护（仅允许 SELECT 查询）
- 支持配置 STUN/TURN 服务器进行 NAT 穿透

## 📊 性能特点

- Gossip 协议确保日志高效传播
- 每个节点本地存储，查询性能与节点数量线性相关
- 去重机制避免重复处理相同日志
- WAL 模式提升写入性能
- 定期持久化到磁盘

## 🔄 未来规划

- [ ] 完整 WebRTC Data Channel 直连支持
- [ ] 日志压缩和增量同步
- [ ] 更多日志格式支持（Apache、Log4j 等）
- [ ] 告警规则引擎
- [ ] 日志聚合和分析仪表盘
- [ ] 插件系统
- [ ] Docker 部署支持
- [ ] Kubernetes Operator

## 📝 注意事项

1. 当前版本使用信令服务器中继消息，后续版本将支持 WebRTC 直连
2. SQLite 适合中小规模日志量，超大规模建议配置外部存储
3. 建议在生产环境中使用 HTTPS 和加密的信令服务器
4. Gossip 协议会产生一定的网络开销，可根据实际情况调整 fanout 参数

## 📄 License

MIT
