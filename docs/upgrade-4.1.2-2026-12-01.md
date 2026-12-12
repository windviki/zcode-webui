# ZCode 4.1.2 适配与升级（2026-12-01）

## 结论

ZCode 4.1.2 仍使用 3.16 起的 bundled-host 布局，现有 host16 transport、数据库启动握手和
credential-cipher 桥均无需新增通道。渲染层从 4.0.0 到 4.1.2 新增 5 个 `window.zcode.*`，
已在 `web/zcode-bridge.js` 补齐显式返回形状；三个 3.16+ 运行时补丁的锚点全部命中并已应用。

- 官方包：`https://cdn-zcode.z.ai/zcode/electron/releases/4.1.2/linux-x64/ZCode-4.1.2-linux-x64.deb`
- 大小：211,897,564 B
- SHA-512（base64）：`N7vbD4HidomwcZ7BEFFbJ72JlPfl8Hp9K2R6pyibr3wDzomTv8rhjQe7b+97eU67S8Rvhd2dlAiG9GogAeMGFw==`
- build-meta：commit `1452eca4`，buildTime `2026-11-30T13:09:19.229Z`
- 运行时：`scripts/install-316.sh <deb> --dest ~/.zcode/server-4.1 --force`
- 渲染层暂存：`~/.zcode/renderer-4.1.2`

本机代理下载只有约 20 KB/s，直连官方 CDN 正常；本次在确认同一 URL、大小和 SHA-512 后使用
`curl --noproxy '*' -C -` 断点续传，没有更换包来源。

## 4.1 渲染层 API 差异

`window.zcode.*` 引用数从 146 增至 151，无删除项。新增：

- `getChromeExtensionBridgeStatus`：返回 `{listening:false,browsers:[],extensionDirectory:''}`，
  设置页会读取这些字段；
- `onChromeExtensionBridgeStatusChanged`：返回退订函数；
- `openChromeExtensionDirectory`：返回 `{success:false,error}`；
- `openBrowserExtensionsPage`：返回 `{result:'failed',error}`；
- `resolveBrowserPreviewSource`：返回 `null`。

Chrome/Edge 扩展管理依赖桌面浏览器桥，WebUI 明确报告不可用，避免通用 Proxy 的 `undefined`
被设置页解引用。沙箱页面内逐项调用断言通过，无页面错误。

## 沙箱与离线验证

沙箱使用隔离端口 3199、`~/.zcode/sandbox-4.1` 和 4.1.2 运行时/渲染层软链接；复用此前已经
隔离的 4.0 测试数据，没有复制生产凭据。生产 3102 在沙箱验证期间保持 4.0.0。

| 检查 | 结果 |
| --- | --- |
| 三个运行时补丁 dry-run / 应用 / 幂等复跑 | 全部通过 |
| `scripts/smoke-test.mjs` | SMOKE OK，hostVersion 4.1.2 |
| `scripts/ui-boot-check.mjs` | PASS：3.6s、root 303,048B、composer=1、无页面错误 |
| `scripts/dev/settings-usage-test.mjs` | PASS |
| 新增 5 个桥 API 的真实页面调用 | PASS |
| repo-snapshot / api-cache / quota-reset preload | 均 armed |
| 4.1.2 bundle 的仓库快照采集代码 | `repoSnapshot` / `captureBeforePrompt` / 快照密文名均不存在；仅反馈附件使用同名 upload-credential 路径 |
| 离线回归 | 发布前语法检查及 credential / repo-snapshot / api-cache / pin / mode-boost / login-env / memory / proc-reaper / quota-reset 全部通过 |

沙箱旧测试账号有既存的 OAuth 关联资料警告，不影响启动；生产账号的真实回合另行验证如下。

## 生产切换与结果

切换时间：`2026-12-01 16:11:38 UTC`。切换前 `activity-check` 返回 `active:false`，当前 Kimi
会话不在 zcode-webui 进程树内，直接执行标准 `./zcode-service.sh restart`，无需延迟自我点火。

- 渲染层备份：`vendor/renderer.bak-4.0.0-20261201-161138`
- 运行时回滚点：`~/.zcode/server-4.0`
- 当前运行时：`~/.zcode/server -> ~/.zcode/server-4.1`
- 当前渲染层：`vendor/renderer/.version = 4.1.2`
- `/api/health`：`hostVersion 4.1.2`、`runtimeKind host16`、`login.loggedIn true`

生产验证：

- `smoke-test`：SMOKE OK，WS 与 HTTP 长轮询均完成真实 RPC 往返；
- `ui-boot-check`：PASS，5.7s、root 291,720B、composer=1、无页面错误；
- `settings-usage-test`：PASS；
- `repo-snapshot-guard-status`：全部 OK，宿主已加载 preload，无守卫武装后的快照产物；
- 真实 GLM-5.4 回合：任务 `sess_4f2fd821-3ba8-40f9-b9c2-553dc4dc42bf`，
  `sendConversationCommandV4 OK (198.8ms)`，随后 `turn-ended outcome=completed`，约 7 秒完成。

按「当前版 + 最近一个旧版」策略，已清理 3.17.2 的渲染层备份与 `~/.zcode/server-3.17`，保留当前
4.1.2 和上一版 4.0.0。

2026-12-02 按用户要求继续清理旧文件：删除 `server-3.18`、`renderer-3.18.2`、两个
`vendor/renderer.replaced-*` 以及重复的 `~/.zcode/renderer-4.0.0` 暂存目录，共释放约 880MB。
现在唯一旧版回滚点是 `~/.zcode/server-4.0` 与
`vendor/renderer.bak-4.0.0-20261201-161138`。

## 回滚

```bash
ln -sfn /home/coder/.zcode/server-4.0 /home/coder/.zcode/server
mv vendor/renderer vendor/renderer.failed-4.1.2-$(date +%s)
mv vendor/renderer.bak-4.0.0-20261201-161138 vendor/renderer
./zcode-service.sh restart
```

组件式升级器的 `PINNED_VERSION` / `SHIM_MAX_SUPPORTED` 继续保持 3.15.3；3.16+（含 4.1.2）
必须走 `scripts/install-316.sh` 整包路径。
