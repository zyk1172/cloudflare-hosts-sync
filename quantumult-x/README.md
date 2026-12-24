# Quantumult X 客户端（CFHost 优选映射）

把 [`hosts-map.tsv`](../hosts-map.tsv) 里的「域名 → Cloudflare 优选 IP」自动注入 Quantumult X 的隧道 DNS 缓存，效果等同 `/etc/hosts` 映射，但数据随 NAS 发布自动更新，不需要本地文件，也不需要越狱。

## 订阅方式

在 QX 配置的 `[task_local]` 段加入两行（配置文件 → 编辑 → 粘贴 → 保存）：

```ini
[task_local]
event-network https://raw.githubusercontent.com/zyk1172/cloudflare-hosts-sync/main/quantumult-x/cfhost-qx.js, tag=CFHost-优选(网络变化), enabled=true
0 */6 * * * https://raw.githubusercontent.com/zyk1172/cloudflare-hosts-sync/main/quantumult-x/cfhost-qx.js, tag=CFHost-优选(定时), enabled=true
```

- 第一行：每次切换网络/重连时执行，及时把映射重新写入（QX 隧道 DNS 缓存重启后可能丢失）。
- 第二行：每 6 小时拉取最新脚本并重新比对 `hosts-map.tsv`。
- 脚本地址本身就是「订阅」：改 GitHub 上的 `hosts-map.tsv` 即可生效，无需改动 QX 配置。
- 打开 QX 任务页可手动点一次运行，日志关键字：`[CFHost-QX] applied=… removed=… ttl=…`；失败会弹通知「CFHost 优选同步失败」。

### 可选参数（写在脚本地址 `#` 之后，不会发送给服务器）

| 参数 | 默认 | 说明 |
|---|---|---|
| `ttl` | `86400` | 写入 QX DNS 缓存的 TTL（秒） |
| `branch` | `main` | 数据源分支 |
| `repo` | `zyk1172/cloudflare-hosts-sync` | 数据源仓库 |
| `notify` | `true` | 设为 `false` 关闭失败通知 |

示例：`https://raw.githubusercontent.com/zyk1172/cloudflare-hosts-sync/main/quantumult-x/cfhost-qx.js#ttl=21600&notify=false, tag=CFHost-优选(定时), enabled=true`

### 拉取顺序与回退

`raw.githubusercontent.com` → `fastly.jsdelivr.net` → `cdn.jsdelivr.net`。主源不可用时自动回退镜像（jsDelivr 可能有缓存延迟）。

## 数据语义（与仓库 schema 3/4 对齐）

| 组 | 状态 | 处理 |
|---|---|---|
| `latency` / `bandwidth` | `VERIFIED` / `RETAINED` | 采用自身 IP |
| `normal` | `SELECTED` | 采用自身 IP（CFST 直选，不再做 HTTPS 校验） |
| `follow` | `FOLLOWED` | 采用 `follow_target` 域名的 IP；目标未被采用时跳过该条 |
| 其它任何记录 | — | 整份中止，不改动 DNS |

同一域名重复出现时只取第一条（与 `mac-sync-hosts.sh` 一致）。

## 安全保护

- 网络失败、`hosts-map.tsv` 含非法记录、写入失败 → 通知失败，**不改动现有映射、不改写状态**。
- 映射为空且 `status.json` 未显式声明 `schema >= 2` 且 `domain_count = 0` → 中止并保留旧映射。
- `status.json` 显式声明空映射 → 清空由本脚本写入的全部映射。
- 正常更新时，只对「上次有、这次没有」的域名定向清理（`dns_update_cache` + `ttl=-1`）；定向清理失败才 `dns_clear_cache` 后重建。
- 状态保存在 QX `$prefs` 的 `cfhost_qx_state_v1`（仅域名→IP 映射，无凭据）。

## 生效前提

- 这些域名在 QX 分流里必须走 `direct`（`network-rules` 的 `private-tracker` / `personal-overlay` 已把 `m-team`、`hdtime`、`ptcafe`、`pttime`、`xingyungept`、`ptzone` 等指向 `direct`）。
- 流量若被代理策略接管，或 App 自带 DoH/私密中继绕过 QX DNS，则映射不生效。
- 脚本以 `$configuration.sendMessage` 的 `dns_update_cache` 写入 QX 隧道 DNS 的 A 记录；TLS SNI 仍是原域名，连接直连到优选 IP。

## 测试

```sh
node quantumult-x/test/run-tests.mjs
```

用 `vm` 沙箱模拟 QX 的 `$task.fetch` / `$configuration.sendMessage` / `$prefs` / `$notify` / `$done`，覆盖：真实夹具全量写入、`follow` 解析、增量清理、显式空映射、空表保护、坏记录中止、`normal + SELECTED`、镜像回退、全源失败、定向清理失败回退全清、写入部分失败、`ttl` 参数覆盖。

**验证边界**：以上为本地 Node 22 模拟测试（11/11 通过）；未在真实 Quantumult X 客户端上执行，`event-network` 携带远程脚本地址的写法以官方 `sample.conf` 的任务行为为准，首次使用请到 QX 任务页手动运行确认日志与通知。
