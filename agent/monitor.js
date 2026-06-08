const os = require('os');
const si = require('systeminformation');

class SystemMonitor {
  constructor(options = {}) {
    this.updateInterval = options.updateInterval || 5000;
    this._interval = null;
    this._stats = {
      cpu: 0,
      memory: {
        total: os.totalmem(),
        free: os.freemem(),
        used: 0,
        usagePercent: 0
      },
      loadAvg: os.loadavg(),
      uptime: os.uptime(),
      network: {
        bytesIn: 0,
        bytesOut: 0
      },
      process: {
        pid: process.pid,
        memory: process.memoryUsage(),
        uptime: process.uptime()
      },
      logStats: {
        totalLogs: 0,
        logsToday: 0,
        logsPerSecond: 0,
        bySource: {},
        byLevel: {}
      }
    };
    this._logCounter = 0;
    this._lastLogCount = 0;
    this._prevNetStats = null;
  }

  start() {
    this._update();
    this._interval = setInterval(() => this._update(), this.updateInterval);
  }

  stop() {
    if (this._interval) {
      clearInterval(this._interval);
      this._interval = null;
    }
  }

  getStats() {
    return {
      ...this._stats,
      timestamp: Date.now()
    };
  }

  incrementLogCount(source, level) {
    this._logCounter++;
    const s = this._stats.logStats;
    s.bySource[source] = (s.bySource[source] || 0) + 1;
    s.byLevel[level] = (s.byLevel[level] || 0) + 1;
    s.totalLogs++;
    s.logsToday++;
  }

  setLogStats(stats) {
    this._stats.logStats.totalLogs = stats.totalLogs || 0;
    this._stats.logStats.logsToday = stats.logsToday || 0;
    this._stats.logStats.bySource = stats.bySource || {};
    this._stats.logStats.byLevel = stats.byLevel || {};
  }

  async _update() {
    try {
      const cpuData = await si.currentLoad();
      this._stats.cpu = Math.round(cpuData.currentLoad * 10) / 10;

      const memData = await si.mem();
      this._stats.memory = {
        total: memData.total,
        free: memData.free,
        used: memData.used,
        usagePercent: Math.round((memData.used / memData.total) * 1000) / 10
      };

      this._stats.loadAvg = os.loadavg();
      this._stats.uptime = os.uptime();

      const netData = await si.networkStats();
      if (netData && netData.length > 0) {
        const totalIn = netData.reduce((sum, n) => sum + (n.rx_sec || 0), 0);
        const totalOut = netData.reduce((sum, n) => sum + (n.tx_sec || 0), 0);
        this._stats.network = {
          bytesIn: Math.round(totalIn),
          bytesOut: Math.round(totalOut)
        };
      }

      this._stats.process = {
        pid: process.pid,
        memory: process.memoryUsage(),
        uptime: process.uptime()
      };

      const elapsed = this.updateInterval / 1000;
      const logDiff = this._logCounter - this._lastLogCount;
      this._stats.logStats.logsPerSecond = Math.round(logDiff / elapsed * 10) / 10;
      this._lastLogCount = this._logCounter;

    } catch (e) {
      this._stats.cpu = 0;
      this._stats.memory.usagePercent = Math.round(
        ((os.totalmem() - os.freemem()) / os.totalmem()) * 1000
      ) / 10;
      this._stats.memory.used = os.totalmem() - os.freemem();
    }
  }
}

module.exports = SystemMonitor;
