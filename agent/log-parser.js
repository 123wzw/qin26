class LogParser {
  constructor(type, options = {}) {
    this.type = type;
    this.options = options;
    this.parser = this._createParser(type, options);
  }

  _createParser(type, options) {
    switch (type) {
      case 'nginx':
        return new NginxParser(options);
      case 'syslog':
        return new SyslogParser(options);
      case 'json':
        return new JsonParser(options);
      default:
        throw new Error(`Unsupported log type: ${type}`);
    }
  }

  parse(line) {
    if (!line || line.trim() === '') return null;
    try {
      return this.parser.parse(line);
    } catch (e) {
      return {
        raw: line,
        timestamp: Date.now(),
        level: 'unknown',
        source: this.type,
        _parseError: e.message
      };
    }
  }

  parseBatch(lines) {
    return lines
      .map(line => this.parse(line))
      .filter(log => log !== null);
  }
}

class NginxParser {
  constructor(options = {}) {
    this.format = options.format || 'combined';
    this.regex = this._getRegex(this.format);
  }

  _getRegex(format) {
    if (format === 'combined') {
      return /^(\S+) - (\S+) \[([^\]]+)\] "(\S+) (\S+) (\S+)" (\d+) (\d+) "([^"]*)" "([^"]*)"$/;
    }
    if (format === 'common') {
      return /^(\S+) - (\S+) \[([^\]]+)\] "(\S+) (\S+) (\S+)" (\d+) (\d+)$/;
    }
    if (typeof format === 'string' && format.startsWith('$')) {
      return this._buildRegexFromFormat(format);
    }
    return /^(\S+) - (\S+) \[([^\]]+)\] "(\S+) (\S+) (\S+)" (\d+) (\d+) "([^"]*)" "([^"]*)"$/;
  }

  _buildRegexFromFormat(format) {
    const mappings = {
      '$remote_addr': '(\\S+)',
      '$remote_user': '(\\S+)',
      '$time_local': '\\[([^\\]]+)\\]',
      '$request': '"([^"]*)"',
      '$status': '(\\d+)',
      '$body_bytes_sent': '(\\d+)',
      '$http_referer': '"([^"]*)"',
      '$http_user_agent': '"([^"]*)"'
    };
    let regexStr = '^' + format + '$';
    for (const [key, value] of Object.entries(mappings)) {
      regexStr = regexStr.replace(new RegExp(key.replace(/\$/g, '\\$'), 'g'), value);
    }
    return new RegExp(regexStr);
  }

  parse(line) {
    const match = line.match(this.regex);
    if (!match) return { raw: line, timestamp: Date.now(), source: 'nginx', level: 'info' };

    const [ , ip, user, timeStr, method, path, protocol, status, bytes, referer, userAgent ] = match;

    const timestamp = this._parseTime(timeStr);
    const statusCode = parseInt(status, 10);

    return {
      timestamp,
      source: 'nginx',
      level: statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info',
      ip,
      user: user === '-' ? null : user,
      method,
      path,
      protocol,
      status: statusCode,
      bytes: parseInt(bytes, 10),
      referer: referer === '-' ? null : referer,
      userAgent: userAgent === '-' ? null : userAgent,
      raw: line
    };
  }

  _parseTime(timeStr) {
    try {
      const match = timeStr.match(/^(\d{2})\/(\w{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2}) ([-+]\d{4})$/);
      if (match) {
        const months = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
        const [ , day, mon, year, hour, min, sec, tz ] = match;
        const date = new Date(Date.UTC(
          parseInt(year, 10),
          months[mon] || 0,
          parseInt(day, 10),
          parseInt(hour, 10),
          parseInt(min, 10),
          parseInt(sec, 10)
        ));
        const tzOffset = parseInt(tz.slice(0, 3), 10) * 60 + parseInt(tz.slice(3), 10);
        date.setTime(date.getTime() - tzOffset * 60 * 1000);
        return date.getTime();
      }
    } catch (e) {
    }
    return Date.now();
  }
}

class SyslogParser {
  constructor(options = {}) {
    this.format = options.format || 'rfc3164';
  }

  parse(line) {
    const result = {
      raw: line,
      source: 'syslog',
      timestamp: Date.now(),
      level: 'info',
      facility: null,
      host: null,
      process: null,
      pid: null,
      message: line
    };

    const rfc3164Match = line.match(/^<(\d+)>([A-Z][a-z]{2}\s+\d{1,2} \d{2}:\d{2}:\d{2}) (\S+) (\S+?)(?:\[(\d+)\])?: (.*)$/);
    if (rfc3164Match) {
      const [ , pri, timeStr, host, process, pid, message ] = rfc3164Match;
      const priority = parseInt(pri, 10);
      const facility = Math.floor(priority / 8);
      const severity = priority % 8;

      result.facility = this._getFacilityName(facility);
      result.level = this._getLevelFromSeverity(severity);
      result.timestamp = this._parseRfc3164Time(timeStr);
      result.host = host;
      result.process = process;
      result.pid = pid ? parseInt(pid, 10) : null;
      result.message = message;
      return result;
    }

    const rfc5424Match = line.match(/^<(\d+)>(\d) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[^ ]*) (\S+) (\S+) (\S+) (\S+) (.*)$/);
    if (rfc5424Match) {
      const [ , pri, version, timeStr, host, appName, procId, msgId, message ] = rfc5424Match;
      const priority = parseInt(pri, 10);
      const facility = Math.floor(priority / 8);
      const severity = priority % 8;

      result.facility = this._getFacilityName(facility);
      result.level = this._getLevelFromSeverity(severity);
      result.timestamp = new Date(timeStr).getTime();
      result.host = host;
      result.process = appName;
      result.pid = procId && procId !== '-' ? parseInt(procId, 10) : null;
      result.message = message;
      return result;
    }

    return result;
  }

  _getFacilityName(facility) {
    const facilities = [
      'kern', 'user', 'mail', 'daemon', 'auth', 'syslog', 'lpr', 'news',
      'uucp', 'cron', 'authpriv', 'ftp', 'ntp', 'security', 'console', 'solaris-cron',
      'local0', 'local1', 'local2', 'local3', 'local4', 'local5', 'local6', 'local7'
    ];
    return facilities[facility] || `facility-${facility}`;
  }

  _getLevelFromSeverity(severity) {
    const levels = ['emerg', 'alert', 'crit', 'error', 'warn', 'notice', 'info', 'debug'];
    const map = { emerg: 'error', alert: 'error', crit: 'error', error: 'error', warn: 'warn', notice: 'info', info: 'info', debug: 'debug' };
    return map[levels[severity]] || 'info';
  }

  _parseRfc3164Time(timeStr) {
    try {
      const now = new Date();
      const parsed = new Date(`${timeStr} ${now.getFullYear()}`);
      if (isNaN(parsed.getTime())) return Date.now();
      if (parsed > now) {
        parsed.setFullYear(now.getFullYear() - 1);
      }
      return parsed.getTime();
    } catch (e) {
      return Date.now();
    }
  }
}

class JsonParser {
  constructor(options = {}) {
    this.timestampField = options.timestampField || 'timestamp';
    this.levelField = options.levelField || 'level';
    this.messageField = options.messageField || 'message';
  }

  parse(line) {
    try {
      const obj = JSON.parse(line);

      const timestamp = this._extractTimestamp(obj);
      const level = this._extractLevel(obj);
      const message = this._extractMessage(obj);

      return {
        ...obj,
        timestamp,
        level,
        message: message || JSON.stringify(obj),
        source: 'json',
        raw: line
      };
    } catch (e) {
      return {
        raw: line,
        timestamp: Date.now(),
        level: 'unknown',
        source: 'json',
        message: line
      };
    }
  }

  _extractTimestamp(obj) {
    const ts = obj[this.timestampField] || obj.time || obj.ts || obj['@timestamp'];
    if (!ts) return Date.now();
    if (typeof ts === 'number') return ts;
    if (typeof ts === 'string') {
      const parsed = Date.parse(ts);
      if (!isNaN(parsed)) return parsed;
    }
    return Date.now();
  }

  _extractLevel(obj) {
    const level = obj[this.levelField] || obj.severity || obj.log_level;
    if (!level) return 'info';
    const levelStr = String(level).toLowerCase();
    const validLevels = ['error', 'warn', 'warning', 'info', 'debug', 'trace', 'fatal', 'critical'];
    if (validLevels.includes(levelStr)) {
      if (levelStr === 'warning') return 'warn';
      if (levelStr === 'fatal' || levelStr === 'critical') return 'error';
      return levelStr;
    }
    return 'info';
  }

  _extractMessage(obj) {
    return obj[this.messageField] || obj.msg || obj.content || obj.body || null;
  }
}

module.exports = LogParser;
module.exports.LogParser = LogParser;
module.exports.NginxParser = NginxParser;
module.exports.SyslogParser = SyslogParser;
module.exports.JsonParser = JsonParser;
