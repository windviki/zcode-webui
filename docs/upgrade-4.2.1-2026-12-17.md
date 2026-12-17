# ZCode 4.2.1 适配与升级（2026-12-17）

## 官方包与差异

- 官网与 CDN 最新版本：4.2.1；升级前本机为 4.2.0。
- 官方包：`https://cdn-zcode.z.ai/zcode/electron/releases/4.2.1/linux-x64/ZCode-4.2.1-linux-x64.deb`
- 大小：212,050,492 B
- SHA-512（hex）：`b3fb423a90ba4019dcfffe67ba0a2476ce184bcd5bc8cb3c87bf7694ea58c2687fd239a59c64ddfb2971fab180e1d3c31d994548d704449a2ed762c3c6ccf628`
- build-meta：commit `87f28184`，buildTime `2026-12-14T06:50:35.961Z`
- 运行时：`~/.zcode/server-4.2.1`；渲染层暂存：`~/.zcode/renderer-4.2.1`

4.2.1 仍是 bundled-host 布局，host16 transport、数据库启动握手和 credential-cipher 桥无需新增通道。
渲染层 `window.zcode.*` 引用数与 4.2.0 相同（154 个），无新增或删除，现有显式桩无需调整。
billing/balance 45 秒合并、browser ambient context 800ms 上限、provider registry refresh 1.5 秒上限
三个运行时补丁的锚点均唯一命中，应用及幂等复跑通过。

## 配额自动重置守卫适配

生产验证发现 4.x bundled host 的进程标题为 `zcode-host`，而守卫此前只把
`zcode-server.cjs` 或显式 role 识别为决策宿主，导致宿主只打印 `observer mode`，不会运行自动重置引擎。

`src/quota-reset-guard.cjs` 现在同时识别 bundled host 入口与 `process.title === 'zcode-host'`（preload
早于官方设置标题，入口识别是主路径）；`zcode-cli` 仍保持 observer，避免每个 Agent 子进程都启动决策引擎。
`scripts/dev/quota-reset-guard-test.mjs` 新增两项回归，
完整配额守卫测试通过。

## 验证记录

- 隔离沙箱：`smoke-test` 通过，WS 与 HTTP 长轮询均与 4.2.1 宿主完成真实 RPC 往返。
  沙箱既有凭据没有 active provider，页面停在登录页，因此未把沙箱登录页计作 UI 启动通过。
- 生产协议：`SMOKE OK`，`hostVersion=4.2.1`。
- 生产真实浏览器：3.9 秒进入 startup-ready，root 292,964B，composer=1，无页面错误。
- 设置 / 使用统计：`SETTINGS-USAGE OK`。
- 项目文件夹选择器：`PROJECT-PICKER OK`，无 `reading 'length'` 回归。
- 侧栏折叠与恢复：`SIDEBAR-TOGGLE OK`。
- 热重连：自带沙箱 `HOT-RECONNECT OK`，覆盖断线不重载、离线帧冲刷、通知关闭和横幅点击穿透。
- 快照守卫状态：4.2.1 已移除快照采集代码，preload 仍正常加载，无守卫武装后的快照产物。
- 离线回归：发布前语法检查、credential / repo-snapshot / api-cache / pin / mode-boost / login-env /
  memory / proc-reaper / quota-reset / http-hardening / ipc-hotpath / resume-replay / reaper-guard 全部通过。

真实模型回合已确认经过新版宿主：`host.cli_ack` 248ms，`sendConversationCommandV4 OK` 293ms，
browser context 1.7ms、provider sync 12.8ms；回合因账号周套餐额度耗尽而由上游失败，完整模型生成未计为通过项。

守卫修复后的生产宿主已明确打印 `quota-reset-guard: armed (on ← ui switch)`。首个 60 秒决策周期
正确读取周池 100%、5h 池 0%、两类重置机会均为 0，`mode=on`、`usesAttempted=0`，没有误发重置；
`/api/health` 已展示本次决策。账号自然重置前没有可用挽救机会，这是上游配额状态，不是运行时适配失败。

## 回滚

当前回滚点为 4.2.0：

- 运行时：`~/.zcode/server-4.2`
- 渲染层：`vendor/renderer.bak-4.2.0-20261217-071231`

```bash
ln -sfn /home/coder/.zcode/server-4.2 /home/coder/.zcode/server
mv vendor/renderer vendor/renderer.failed-4.2.1-$(date +%s)
mv vendor/renderer.bak-4.2.0-20261217-071231 vendor/renderer
./zcode-service.sh restart
```

组件式升级器的 `PINNED_VERSION` / `SHIM_MAX_SUPPORTED` 继续保持 3.15.3；3.16+（含 4.2.1）
必须走 `scripts/install-316.sh` 整包路径。
