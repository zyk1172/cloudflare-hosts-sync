/**
 * cfhost-qx.js — Quantumult X 任务脚本（订阅制自动更新）
 *
 * 读取 https://github.com/zyk1172/cloudflare-hosts-sync 发布的 hosts-map.tsv，
 * 把「域名 -> Cloudflare 优选 IP」写入 Quantumult X 隧道 DNS 缓存，
 * 等价于 /etc/hosts 映射，但由 QX 自己拉取并随 hosts-map.tsv 自动更新。
 *
 * 支持的 hosts-map 记录（与仓库 schema 3/4 语义对齐）：
 *   latency / bandwidth + VERIFIED | RETAINED  -> 采用自身 IP
 *   normal + SELECTED                          -> 采用自身 IP（CFST 直选，不再做 HTTPS 校验）
 *   follow + FOLLOWED                          -> 采用 follow_target 的 IP；目标未被采用则跳过该条
 * 其它任何行、坏域名、坏 IP、重复域名（保留首条）之外的非法记录 -> 整份中止，不改动 DNS。
 *
 * 安全语义（与 mac-sync-hosts.sh 一致）：
 *   - 空映射且 status.json 未显式声明 schema>=2 + domain_count=0 -> 中止，保留现有映射
 *   - status.json 显式声明空映射 -> 清空由本脚本写入的映射
 *   - 网络/解析/写入失败 -> 通知但不破坏现有映射
 *
 * 可选 URL 片段参数（写在 task_local 的脚本地址 # 之后）：
 *   #ttl=86400&branch=main&repo=zyk1172/cloudflare-hosts-sync
 */

(function () {
  'use strict';

  var DEFAULTS = {
    repo: 'zyk1172/cloudflare-hosts-sync',
    branch: 'main',
    ttl: 86400,
    stateKey: 'cfhost_qx_state_v1',
    notifyOnError: true,
    tag: '[CFHost-QX]',
    userAgent: 'cfhost-qx/1.0 (Quantumult X task)'
  };

  var RE_DOMAIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
  var RE_IPV4 = /^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$/;
  var RE_IPV6 = /^[0-9A-Fa-f:]+$/;

  function log(msg) {
    console.log(DEFAULTS.tag + ' ' + msg);
  }

  function has(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function isValidDomain(v) {
    return typeof v === 'string' && RE_DOMAIN.test(v);
  }

  function isValidIp(v) {
    if (typeof v !== 'string') return false;
    var m = RE_IPV4.exec(v);
    if (m) {
      for (var i = 1; i <= 4; i++) {
        if (parseInt(m[i], 10) > 255) return false;
      }
      return true;
    }
    return RE_IPV6.test(v) && v.indexOf(':') >= 0;
  }

  function readParams() {
    var out = {};
    try {
      var sp = (typeof $environment !== 'undefined' && $environment && $environment.sourcePath) || '';
      var idx = sp.indexOf('#');
      if (idx < 0) return out;
      sp.slice(idx + 1).split('&').forEach(function (kv) {
        if (!kv) return;
        var eq = kv.indexOf('=');
        var k = eq < 0 ? kv : kv.slice(0, eq);
        var v = eq < 0 ? '' : kv.slice(eq + 1);
        try {
          out[decodeURIComponent(k)] = decodeURIComponent(v);
        } catch (e) {
          out[k] = v;
        }
      });
    } catch (e) { /* ignore */ }
    return out;
  }

  function loadConfig() {
    var p = readParams();
    var cfg = {
      repo: DEFAULTS.repo,
      branch: DEFAULTS.branch,
      ttl: DEFAULTS.ttl,
      stateKey: DEFAULTS.stateKey,
      notifyOnError: DEFAULTS.notifyOnError
    };
    if (p.repo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(p.repo)) cfg.repo = p.repo;
    if (p.branch && /^[A-Za-z0-9_.\/-]+$/.test(p.branch)) cfg.branch = p.branch;
    if (p.ttl && /^[0-9]+$/.test(p.ttl)) {
      var ttl = parseInt(p.ttl, 10);
      if (ttl > 0) cfg.ttl = ttl;
    }
    if (p.notify === 'false' || p.notify === '0') cfg.notifyOnError = false;
    cfg.bases = [
      'https://raw.githubusercontent.com/' + cfg.repo + '/' + cfg.branch + '/',
      'https://fastly.jsdelivr.net/gh/' + cfg.repo + '@' + cfg.branch + '/',
      'https://cdn.jsdelivr.net/gh/' + cfg.repo + '@' + cfg.branch + '/'
    ];
    return cfg;
  }

  // ---------- fetch ----------

  function fetchOnce(url) {
    return new Promise(function (resolve, reject) {
      var req;
      try {
        req = $task.fetch({
          url: url,
          headers: {
            'User-Agent': DEFAULTS.userAgent,
            'Accept': 'text/plain, application/json, */*'
          }
        });
      } catch (e) {
        reject(new Error('请求异常 ' + url + ': ' + (e && e.message ? e.message : e)));
        return;
      }
      req.then(function (res) {
        if (!res || res.statusCode !== 200 || typeof res.body !== 'string' || res.body.length === 0) {
          reject(new Error('HTTP ' + (res && res.statusCode) + ' ' + url));
          return;
        }
        resolve(res.body);
      }, function (reason) {
        var detail = reason && (reason.error || reason.message) ? (reason.error || reason.message) : reason;
        reject(new Error('请求失败 ' + url + ': ' + detail));
      });
    });
  }

  // 按镜像顺序逐个尝试；全部失败才抛错。
  async function fetchFirst(bases, path, optional) {
    var errs = [];
    for (var i = 0; i < bases.length; i++) {
      try {
        var body = await fetchOnce(bases[i] + path);
        if (i > 0) log('主源不可用，已回退到镜像 ' + bases[i] + path);
        return body;
      } catch (e) {
        errs.push(e.message);
      }
    }
    if (optional) return null;
    throw new Error('无法获取 ' + path + '（' + errs.join(' | ') + '）');
  }

  // ---------- parse ----------

  /**
   * 严格解析 hosts-map.tsv。任何不受支持/非法的记录都会抛错（整份不采用）。
   * 返回 { accepted: {domain: ip}, followSkipped: [domain], followCount: n }
   */
  function parseHostsMap(text) {
    var lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
    var issues = [];
    var rows = [];
    var seen = {};
    var followSkipped = [];

    for (var i = 0; i < lines.length; i++) {
      var raw = lines[i];
      if (/^[ \t]*$/.test(raw) || /^[ \t]*#/.test(raw)) continue;
      var cols = raw.split('\t');
      var lineNo = i + 1;
      var domain = cols[0];
      var ip = cols[1];
      var group = cols[2];
      var status = cols.length > 9 ? cols[9] : '';
      var followTarget = cols.length > 10 ? cols[10] : '';

      if (cols.length < 10 || !isValidDomain(domain) || !isValidIp(ip)) {
        issues.push('第' + lineNo + '行 域名/IP/列数非法');
        continue;
      }
      if (group === 'normal') {
        if (status !== 'SELECTED') {
          issues.push('第' + lineNo + '行 normal 组状态应为 SELECTED，实际 ' + (status || '(空)'));
          continue;
        }
      } else if (group === 'latency' || group === 'bandwidth') {
        if (status !== 'VERIFIED' && status !== 'RETAINED') {
          issues.push('第' + lineNo + '行 ' + group + ' 组状态应为 VERIFIED/RETAINED，实际 ' + (status || '(空)'));
          continue;
        }
      } else if (group === 'follow') {
        if (status !== 'FOLLOWED' || !isValidDomain(followTarget)) {
          issues.push('第' + lineNo + '行 follow 组需要状态 FOLLOWED 与合法 follow_target，实际 ' + (status || '(空)') + ' / ' + (followTarget || '(空)'));
          continue;
        }
      } else {
        issues.push('第' + lineNo + '行 未知策略组 ' + (group || '(空)'));
        continue;
      }

      if (has(seen, domain)) continue; // 同一域名只取第一条
      seen[domain] = true;
      rows.push({ domain: domain, ip: ip, group: group, status: status, followTarget: followTarget, lineNo: lineNo });
    }

    if (issues.length) {
      throw new Error('hosts-map.tsv 含无效记录（共 ' + issues.length + ' 条）: ' + issues.slice(0, 5).join('；'));
    }

    // 先收非 follow 的可用映射
    var direct = {};
    rows.forEach(function (r) {
      if (r.group !== 'follow') direct[r.domain] = r.ip;
    });

    // follow 行跟随目标域名的 IP；目标未被采用则跳过（不阻断整份）
    var accepted = {};
    rows.forEach(function (r) {
      if (r.group === 'follow') {
        if (has(direct, r.followTarget)) {
          accepted[r.domain] = direct[r.followTarget];
        } else {
          followSkipped.push(r.domain + '->' + r.followTarget);
        }
      } else {
        accepted[r.domain] = r.ip;
      }
    });

    return { accepted: accepted, followSkipped: followSkipped };
  }

  function declaresExplicitEmpty(statusText) {
    if (!statusText) return false;
    var s;
    try {
      s = JSON.parse(statusText);
    } catch (e) {
      return false;
    }
    return !!s && typeof s.schema === 'number' && s.schema >= 2 && s.domain_count === 0;
  }

  // ---------- QX state / DNS ----------

  function readState(cfg) {
    try {
      var raw = $prefs.valueForKey(cfg.stateKey);
      if (!raw) return { map: {} };
      var s = JSON.parse(raw);
      if (!s || typeof s !== 'object' || !s.map || typeof s.map !== 'object') return { map: {} };
      return s;
    } catch (e) {
      return { map: {} };
    }
  }

  function writeState(cfg, state) {
    try {
      $prefs.setValueForKey(JSON.stringify(state), cfg.stateKey);
    } catch (e) {
      log('保存状态失败（不影响本次映射）: ' + (e && e.message ? e.message : e));
    }
  }

  function sendDns(message) {
    return new Promise(function (resolve, reject) {
      try {
        $configuration.sendMessage(message).then(function (resp) {
          if (resp && resp.error) {
            reject(new Error(String(resp.error)));
          } else {
            resolve(resp ? resp.ret : undefined);
          }
        }, function (err) {
          reject(new Error(String(err && err.message ? err.message : err)));
        });
      } catch (e) {
        reject(new Error(String(e && e.message ? e.message : e)));
      }
    });
  }

  function updateDnsRecord(host, ip, ttl) {
    return sendDns({
      action: 'dns_update_cache',
      content: { host: host, ips: [ip], ttl: ttl }
    });
  }

  function notifyFailure(message) {
    log('失败: ' + message);
    try {
      if (typeof $notify === 'function') $notify('CFHost 优选同步失败', 'Quantumult X DNS 映射未更新', message);
    } catch (e) { /* ignore */ }
  }

  // ---------- main ----------

  async function run() {
    var cfg = loadConfig();
    var mapText = await fetchFirst(cfg.bases, 'hosts-map.tsv', false);
    var statusText = await fetchFirst(cfg.bases, 'status.json', true);

    var parsed = parseHostsMap(mapText);
    var map = parsed.accepted;
    var domains = Object.keys(map);
    var explicitEmpty = declaresExplicitEmpty(statusText);

    if (domains.length === 0 && !explicitEmpty) {
      throw new Error('hosts-map.tsv 无可用映射，且 status.json 未声明 schema>=2 的显式空映射；保留现有 DNS 映射');
    }

    var prev = readState(cfg);
    var prevMap = prev.map || {};
    var removed = Object.keys(prevMap).filter(function (d) { return !has(map, d); });

    // 1) 清理已下线的旧映射；定向清理失败则整体清空后重建
    var clearFailed = false;
    for (var i = 0; i < removed.length; i++) {
      var d = removed[i];
      try {
        await updateDnsRecord(d, prevMap[d], -1);
      } catch (e) {
        clearFailed = true;
        log('清理旧映射失败 ' + d + ': ' + (e && e.message ? e.message : e));
        break;
      }
    }
    if (clearFailed) {
      try {
        await sendDns({ action: 'dns_clear_cache' });
      } catch (e) {
        throw new Error('旧映射清理失败且 dns_clear_cache 失败: ' + (e && e.message ? e.message : e));
      }
    }

    // 2) 写入当前映射
    var failed = [];
    for (var j = 0; j < domains.length; j++) {
      var host = domains[j];
      try {
        await updateDnsRecord(host, map[host], cfg.ttl);
      } catch (e) {
        failed.push(host + '(' + (e && e.message ? e.message : e) + ')');
      }
    }
    if (failed.length) {
      throw new Error('写入 DNS 缓存失败 ' + failed.length + ' 条: ' + failed.slice(0, 5).join('；'));
    }

    writeState(cfg, { map: map, updatedAt: new Date().toISOString(), ttl: cfg.ttl });

    var parts = ['applied=' + domains.length, 'removed=' + (clearFailed ? Object.keys(prevMap).length : removed.length)];
    if (parsed.followSkipped.length) parts.push('follow_skipped=' + parsed.followSkipped.length + '(' + parsed.followSkipped.slice(0, 3).join(',') + ')');
    if (explicitEmpty && domains.length === 0) parts.push('explicit_empty=true');
    parts.push('ttl=' + cfg.ttl);
    log(parts.join(' '));
  }

  run().then(function () {
    $done();
  }, function (err) {
    notifyFailure(err && err.message ? err.message : String(err));
    $done();
  });
})();
