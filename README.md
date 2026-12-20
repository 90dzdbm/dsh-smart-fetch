# dsh-smart-fetch

> 原名 `dsh-smart-download`，因为 npm 的保留词过滤不接受包名里含 `download`，所以包名与仓库都改成了 `dsh-smart-fetch`。

为 [DeepSeek Harness](https://github.com/deepseek-ai) 的 agent 提供自适应多连接下载器：下载前先实测当前网络路径，再决定开几个连接——国内可直连的资源停在 8 个，GitHub Release 这类单连接被限速、即使走代理也跑不高的站点自动升到 32 或 64。

不是按域名硬编码猜线程数，而是每次下载都实测一次，再结合主机归属与真实路由做判断。

## 为什么需要它

固定线程数在两种场景下都不合适：

- 国内镜像与 CDN 通常单连接就能跑满带宽，多开只会增加失败面与重试噪音。
- GitHub Release、raw 资源等对单连接限速明显，多连接能成倍提速；被限速的连接需要更多并发才能把代理带宽吃满。

同一台机器、同一条链路上实测同一个 GitHub Release 资源（10.2 MB）：

| 方式 | 连接数 | 耗时 | 平均速率 |
| --- | --- | --- | --- |
| 单连接 | 1 | 未完成（取消时 8.2%） | 约 41 KB/s |
| 本插件 | 64 | 9 秒 | 1.15 MB/s |

约 28 倍。国内直连场景实测（`cdn.npmmirror.com` 上 5.56 MB 的包）：8 连接、19.2 MB/s、每块 728 KiB。

数字来自各自一次真实测量，用来说明量级；换运营商、时段或代理节点都会变。

## 工作方式

1. **探测**：用 `Range: bytes=0-524287` 取 512 KiB 样本，同时拿到总大小、是否支持分段、ETag / Last-Modified、文件名，并测一次单连接吞吐。
2. **分类**：结合主机归属（内置国内直连表与被限速表）、实际路由（直连 / CONNECT 隧道 / 绝对形式代理）与实测吞吐，判定为 `direct`、`proxied` 或 `severe`。**实测优先于主机名**——一条被限速的链路即使域名在内置直连表里也会降级为 `severe`。
3. **定线程与分块**：按类别取连接数，并用 `ceil(size / threads)` 反推块大小（受 `minChunkBytes` 与 `chunkBytes` 双向夹取），保证每个连接都分到实活。服务器不支持 `Range`、或文件小于 `multithreadThresholdBytes` 时退回单连接。
4. **传输**：各连接从共享游标领块，按偏移写入 `.part`；每块完成立即更新 `.part.json` 边车。吞吐掉到峰值的 `escalateRatio` 以下时自动追加连接，最多 `maxEscalations` 次。
5. **收尾**：校验落盘大小与探测大小一致，再把 `.part` 改名为最终文件并删除边车。不一致就报错，绝不交付半个文件。

## 安装

要求 DeepSeek Harness 0.2.0 或更高，任何版本线都可以（见 `engines.dsh`）。

从 npm 安装：

```
plugin_manager install_bundle  target: dsh-smart-fetch
```

也可以直接从仓库装：

```
plugin_manager install_bundle  target: github:90dzdbm/dsh-smart-fetch
```

本地开发用目录链接，改完文件后重新启用该行即可重载，无需重启：

```
plugin_manager install_bundle  target: link:D:\path\to\dsh-smart-download
```

装好后让 agent 调一次 `download_config` 自检：应看到 `threads: direct=8 proxied=32 severe=64`。

## 工具

| 工具 | 用途 |
| --- | --- |
| `download` | 下载 http(s) 资源。参数：`url`（必填）、`target`、`filename`、`headers`、`threads`（1–128 强制覆盖）、`multithread`、`singleThread`、`resume`、`wait`（默认 true）、`waitMs`。返回保存路径、实际连接数与选出该线程数的理由。 |
| `download_status` | 查看进度。给 `id` 看单个任务，不给则列出本次会话全部任务。 |
| `download_cancel` | 取消任务；`all: true` 取消全部未完成任务。 |
| `download_probe` | 只探测不下载：大小、分段支持、路由、代理、样本吞吐、网络类别、将采用的连接数与块数、判定理由。想知道"为什么是 8 个连接"就看它。 |
| `download_config` | 打印生效配置，只读。 |

`wait: false` 时立即返回任务 id，之后用 `download_status` 轮询；大文件建议这样用，避免占住一次工具调用。

## 配置

写在插件行的 `config` 里。未知键会报错并指出键名，不会被静默忽略。

```yaml
- insert:
    - id: dsh-smart-fetch
      name: dsh-smart-fetch
      config:
        threads: { severe: 96, max: 96 }
        hostClassOverrides: { "mirror.example.com": "severe" }
```

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `threads.direct` / `threads.proxied` / `threads.severe` | 8 / 32 / 64 | 各类别的连接数 |
| `threads.max` | 64 | 所有类别的上限，单项超过会被夹取 |
| `multithreadThresholdBytes` | 2097152 | 小于此值只用单连接 |
| `chunkBytes` / `minChunkBytes` | 8388608 / 131072 | 块大小上限与下限 |
| `probeBytes` | 524288 | 探测样本大小 |
| `proxy` | `auto` | `auto`（读 `HTTPS_PROXY` 等）、`direct`、或显式 `http(s)://host:port` |
| `hostClassOverrides` | `{}` | 按主机覆盖类别，优先于内置表 |
| `adaptive.enabled` / `intervalMs` / `escalateRatio` / `maxEscalations` | true / 2500 / 0.4 / 2 | 吞吐掉到峰值 40% 以下时加连接 |
| `maxConcurrentTasks` | 3 | 同时进行的下载数 |
| `connectTimeoutMs` / `idleTimeoutMs` | 15000 / 60000 | 建连与空闲超时 |
| `maxRetries` / `retryDelayMs` | 3 / 800 | 单个块的重试预算与退避基数 |
| `waitMs` | 60000 | `download` 默认等待上限 |
| `keepPartialOnCancel` | true | 取消时保留 `.part` 以便续传 |
| `allowOutsideWorkspace` | false | 允许写到会话工作区之外 |
| `insecureTls` | false | 跳过证书校验 |

代理只支持 HTTP / HTTPS（CONNECT 隧道或绝对形式请求），不支持 SOCKS。

## 限制

- 服务器不支持 `Range` 时只能单连接，且该次下载无法续传；返回值里会说明。
- 续传要求 URL、大小与 ETag / Last-Modified 一致，任一变化都会丢弃旧分片重新开始。这样做的代价是改版资源会重下，收益是不会把两个版本拼成一个坏文件。
- 取消或中断后 `.part` 因稀疏预分配会显示为完整大小，真实进度以 `.part.json` 为准。
- 只处理 `http` 与 `https`，其他协议直接拒绝。
- 默认把文件限制在调用方会话的工作区内，越界路径会被拒绝。
- 自动加连接有上限，不会无限增长。

## 开发

```bash
npm test
```

65 个用例，跑真实的本地 HTTP 源与 CONNECT 代理，不做网络 mock：覆盖分块偏移写入、5xx 重试、块卡死超时、取消、跨会话续传、ETag 变化拒绝、工作区越界拒绝，以及打包一致性（locale、图标、patch 行、`engines.dsh`）。

## 兼容性

- DSH `>=0.2.0`——含 0.2.x、0.3.x 及其预发布版本，以及后续任何版本线
- 纯 ESM，Node 内置模块实现，无第三方依赖
- 只注册 host 侧工具，不注入任何浏览器 UI

## License

MIT
