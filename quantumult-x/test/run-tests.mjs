/**
 * 本地 Node 测试：用 vm 沙箱模拟 Quantumult X 任务脚本运行环境，
 * 验证 cfhost-qx.js 的解析、写入、清理、回退与失败保护逻辑。
 *
 * 运行：node quantumult-x/test/run-tests.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.resolve(here, '..', 'cfhost-qx.js');
const scriptCode = fs.readFileSync(scriptPath, 'utf8');
const fixtureMap = fs.readFileSync(path.join(here, 'fixtures', 'hosts-map.tsv'), 'utf8');
const fixtureStatus = fs.readFileSync(path.join(here, 'fixtures', 'status.json'), 'utf8');

const RAW = 'https://raw.githubusercontent.com/zyk1172/cloudflare-hosts-sync/main/';
const FASTLY = 'https://fastly.jsdelivr.net/gh/zyk1172/cloudflare-hosts-sync@main/';
const CDNJS = 'https://cdn.jsdelivr.net/gh/zyk1172/cloudflare-hosts-sync@main/';

function createHarness(options = {}) {
  const files = options.files || { [RAW + 'hosts-map.tsv']: fixtureMap, [RAW + 'status.json']: fixtureStatus };
  const dns = new Map(Object.entries(options.initialDns || {}));
  const prefs = new Map(Object.entries(options.initialPrefs || {}));
  const calls = { fetched: [], dnsOps: [], notified: [], logs: [] };
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });

  const sandbox = {
    console: { log: (...a) => calls.logs.push(a.join(' ')) },
    $environment: { sourcePath: options.sourcePath || RAW + 'cfhost-qx.js' },
    $prefs: {
      valueForKey: (k) => (prefs.has(k) ? prefs.get(k) : null),
      setValueForKey: (v, k) => { prefs.set(k, v); return true; }
    },
    $notify: (title, subtitle, body) => { calls.notified.push({ title, subtitle, body }); },
    $done: () => resolveDone(),
    $task: {
      fetch: (req) => {
        const url = typeof req === 'string' ? req : req.url;
        calls.fetched.push(url);
        return new Promise((resolve, reject) => {
          setTimeout(() => {
            if (options.networkError) return reject({ error: options.networkError });
            const body = files[url];
            if (body === undefined) return resolve({ statusCode: 404, body: 'Not Found', headers: {} });
            resolve({ statusCode: 200, body, headers: {} });
          }, 0);
        });
      }
    },
    $configuration: {
      sendMessage: (message) => {
        const action = message && message.action;
        const content = message && message.content;
        calls.dnsOps.push(message);
        if (options.dnsFailure && options.dnsFailure(action, content)) {
          return Promise.resolve({ error: 'simulated dns failure' });
        }
        if (action === 'dns_update_cache') {
          if (content.ttl < 0) dns.delete(content.host);
          else dns.set(content.host, Array.from(content.ips));
          return Promise.resolve({ ret: true });
        }
        if (action === 'dns_clear_cache') {
          dns.clear();
          return Promise.resolve({ ret: true });
        }
        return Promise.resolve({ ret: true });
      }
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(scriptCode, sandbox, { filename: 'cfhost-qx.js' });
  return done.then(() => ({ dns, prefs, calls }));
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('基线：真实夹具全部写入，follow 行解析到目标 IP', async () => {
  const { dns, prefs, calls } = await createHarness();
  assert.equal(dns.size, 16);
  assert.deepEqual(dns.get('api.m-team.cc'), ['172.67.148.84']);
  assert.deepEqual(dns.get('h5.m-team.cc'), ['172.67.148.84']);   // follow kp.m-team.cc
  assert.deepEqual(dns.get('tracker.m-team.io'), ['172.67.148.84']); // follow kp.m-team.cc
  assert.deepEqual(dns.get('ptzone.xyz'), ['104.18.32.96']);
  assert.deepEqual(dns.get('www.pttime.org'), ['162.159.26.104']);
  assert.deepEqual(dns.get('tracker.ptcafe.club'), ['104.18.41.251']);
  const updates = calls.dnsOps.filter((m) => m.action === 'dns_update_cache');
  assert.equal(updates.length, 16);
  assert.ok(updates.every((m) => m.content.ttl === 86400));
  assert.equal(calls.notified.length, 0);
  assert.ok(calls.logs.some((l) => l.includes('applied=16') && l.includes('removed=0')));
  const state = JSON.parse(prefs.get('cfhost_qx_state_v1'));
  assert.equal(Object.keys(state.map).length, 16);
});

test('增量：下线域名被定向清理（ttl=-1），其余保持', async () => {
  const first = await createHarness();
  const prefsObj = Object.fromEntries(first.prefs);
  const initialDns = Object.fromEntries([...first.dns.entries()]);
  const trimmed = fixtureMap.split('\n').filter((l) => !l.startsWith('ptzone.xyz\t') && !l.startsWith('h5.m-team.cc\t')).join('\n');
  const { dns, prefs, calls } = await createHarness({
    initialDns,
    initialPrefs: prefsObj,
    files: { [RAW + 'hosts-map.tsv']: trimmed, [RAW + 'status.json']: fixtureStatus }
  });
  assert.equal(dns.has('ptzone.xyz'), false);
  assert.equal(dns.has('h5.m-team.cc'), false); // follow 行被删，也应清理
  assert.equal(dns.size, 14);
  const clears = calls.dnsOps.filter((m) => m.action === 'dns_update_cache' && m.content.ttl < 0);
  assert.deepEqual(clears.map((m) => m.content.host).sort(), ['h5.m-team.cc', 'ptzone.xyz']);
  assert.ok(calls.logs.some((l) => l.includes('applied=14') && l.includes('removed=2')));
  assert.equal(JSON.parse(prefs.get('cfhost_qx_state_v1')).map['ptzone.xyz'], undefined);
});

test('显式空映射（schema>=2 且 domain_count=0）：清空全部旧映射', async () => {
  const first = await createHarness();
  const { dns, prefs, calls } = await createHarness({
    initialDns: Object.fromEntries(first.dns.entries()),
    initialPrefs: Object.fromEntries(first.prefs),
    files: {
      [RAW + 'hosts-map.tsv']: '# domain\tip\tgroup\tdelay_ms\tspeed_mb_s\tloss_percent\tcolo\tverified_at\thttp_code\tstatus\n',
      [RAW + 'status.json']: JSON.stringify({ schema: 3, domain_count: 0 })
    }
  });
  assert.equal(dns.size, 0);
  assert.equal(Object.keys(JSON.parse(prefs.get('cfhost_qx_state_v1')).map).length, 0);
  assert.ok(calls.logs.some((l) => l.includes('explicit_empty=true')));
  assert.equal(calls.notified.length, 0);
});

test('空表但未显式声明：报错且保留现有映射', async () => {
  const first = await createHarness();
  const before = Object.fromEntries(first.dns.entries());
  const { dns, calls } = await createHarness({
    initialDns: before,
    initialPrefs: Object.fromEntries(first.prefs),
    files: {
      [RAW + 'hosts-map.tsv']: '# only header\n',
      [RAW + 'status.json']: fixtureStatus
    }
  });
  assert.deepEqual(Object.fromEntries(dns.entries()), before);
  assert.equal(calls.notified.length, 1);
  assert.ok(calls.notified[0].body.includes('显式空映射'));
  assert.equal(calls.dnsOps.length, 0);
});

test('坏记录（非法 IP / 未知组 / 缺列）：整份中止，不改动现有映射', async () => {
  const first = await createHarness();
  const before = Object.fromEntries(first.dns.entries());
  const badLines = [
    'badip.example.com\t999.1.1.1\tlatency\t-\t-\t-\t-\t-\t200\tVERIFIED',
    'badgroup.example.com\t1.2.3.4\tfoobar\t-\t-\t-\t-\t-\t200\tVERIFIED',
    'shortline.example.com\t1.2.3.4\tlatency'
  ];
  for (const bad of badLines) {
    const { dns, calls } = await createHarness({
      initialDns: before,
      initialPrefs: Object.fromEntries(first.prefs),
      files: {
        [RAW + 'hosts-map.tsv']: fixtureMap + '\n' + bad + '\n',
        [RAW + 'status.json']: fixtureStatus
      }
    });
    assert.deepEqual(Object.fromEntries(dns.entries()), before, bad);
    assert.equal(calls.notified.length, 1, bad);
    assert.equal(calls.dnsOps.length, 0, bad);
  }
});

test('normal + SELECTED 可用；follow 指向未采用目标时跳过且不阻断', async () => {
  const tsv = [
    '# header',
    'plain.example.com\t104.16.0.9\tnormal\t11\t6\t0.1\tHKG\t2026-09-22T01:00:00+08:00\t-\tSELECTED',
    'kept.example.com\t172.67.1.1\tlatency\t1\t1\t0\tSIN\t2026-09-22T01:00:00+08:00\t200\tRETAINED',
    'orphan.example.com\t172.67.1.2\tfollow\t-\t-\t-\t-\t-\t-\tFOLLOWED\tmissing.example.com',
    'child.example.com\t172.67.1.1\tfollow\t-\t-\t-\t-\t-\t-\tFOLLOWED\tkept.example.com'
  ].join('\n');
  const { dns, calls } = await createHarness({
    files: {
      [RAW + 'hosts-map.tsv']: tsv,
      [RAW + 'status.json']: JSON.stringify({ schema: 4, domain_count: 4 })
    }
  });
  assert.deepEqual(dns.get('plain.example.com'), ['104.16.0.9']);
  assert.deepEqual(dns.get('kept.example.com'), ['172.67.1.1']);
  assert.deepEqual(dns.get('child.example.com'), ['172.67.1.1']);
  assert.equal(dns.has('orphan.example.com'), false);
  assert.ok(calls.logs.some((l) => l.includes('applied=3') && l.includes('follow_skipped=1')));
  assert.equal(calls.notified.length, 0);
});

test('主源失败自动回退 jsDelivr 镜像', async () => {
  const { dns, calls } = await createHarness({
    files: { [FASTLY + 'hosts-map.tsv']: fixtureMap, [FASTLY + 'status.json']: fixtureStatus }
  });
  assert.equal(dns.size, 16);
  assert.ok(calls.fetched[0].startsWith(RAW));
  assert.ok(calls.fetched.some((u) => u.startsWith(FASTLY)));
  assert.ok(calls.logs.some((l) => l.includes('镜像')));
});

test('全部源不可用：通知失败，不动 DNS，不写状态', async () => {
  const { dns, prefs, calls } = await createHarness({ networkError: 'offline' });
  assert.equal(dns.size, 0);
  assert.equal(prefs.size, 0);
  assert.equal(calls.notified.length, 1);
  assert.ok(calls.notified[0].body.includes('无法获取'));
});

test('定向清理失败时回退 dns_clear_cache 并重建全部映射', async () => {
  const first = await createHarness();
  const before = Object.fromEntries(first.dns.entries());
  const trimmed = fixtureMap.split('\n').filter((l) => !l.startsWith('ptzone.xyz\t')).join('\n');
  const { dns, calls } = await createHarness({
    initialDns: before,
    initialPrefs: Object.fromEntries(first.prefs),
    files: { [RAW + 'hosts-map.tsv']: trimmed, [RAW + 'status.json']: fixtureStatus },
    dnsFailure: (action, content) => action === 'dns_update_cache' && content.ttl < 0
  });
  assert.equal(calls.dnsOps.filter((m) => m.action === 'dns_clear_cache').length, 1);
  assert.equal(dns.size, 15);
  assert.equal(dns.has('ptzone.xyz'), false);
  assert.equal(calls.notified.length, 0);
});

test('写入部分失败：通知失败，不改写状态', async () => {
  const { dns, prefs, calls } = await createHarness({
    dnsFailure: (action, content) => action === 'dns_update_cache' && content.host === 'ptzone.xyz'
  });
  assert.equal(calls.notified.length, 1);
  assert.ok(calls.notified[0].body.includes('写入 DNS 缓存失败 1 条'));
  assert.equal(prefs.has('cfhost_qx_state_v1'), false);
});

test('URL 片段参数覆盖 ttl', async () => {
  const { calls } = await createHarness({ sourcePath: RAW + 'cfhost-qx.js#ttl=3600&notify=false' });
  const updates = calls.dnsOps.filter((m) => m.action === 'dns_update_cache');
  assert.ok(updates.length > 0 && updates.every((m) => m.content.ttl === 3600));
});

let passed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed++;
    console.log('PASS  ' + name);
  } catch (err) {
    console.error('FAIL  ' + name);
    console.error('      ' + (err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n      ') : err));
    process.exitCode = 1;
  }
}
console.log(`\n${passed}/${tests.length} passed`);
