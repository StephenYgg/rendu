# Rendu

任督二脉。把一个宗旨拆成可拖拽的目标树，状态和进度从叶子汇总到主节点。交给 Agent 的对话会留在节点上，一个节点可以关联多段会话。

英文名是 **Rendu**，不直译穴位。中文界面标题是「任督二脉」。

## 数据

- **本地（默认）**：直接读写 DSH Host 上的 `~/.dsh/rendu/rendu.sqlite`，不需要 Auth 登录。已有愿景图、会话关联、Agent 派发和文件产出仍在本地。
- **SaaS**：在任督顶部切换后，使用具备 `rendu` 角色的 Auth 账号登录。愿景图由 [Rust 后端](https://github.com/StephenYgg/rendu-service)存入 PostgreSQL，按账号隔离。两种模式不会自动迁移、双写或互相回退。SaaS 只管理愿景图，不读取 DSH 本地会话、工作区或产出。

本地模式不取代 DSH 本身的登录和访问控制。

Desktop 在 SaaS 模式点「用 Auth 账号登录」，再点「在系统浏览器打开授权」。授权后返回任督，面板自动检查登录状态。Desktop 使用当前宿主的 `127.0.0.1` 回调端口；不把云端凭据交给系统浏览器。

## Agent 工具

`rendu` 工具默认 `mode: "local"`。在启用安全凭据存储的 macOS Desktop 中，明确指定 `mode: "saas"` 可使用已登录的云端账号，自动恢复授权并按需续期，不必打开任督面板。Web 宿主不共享浏览器的 SaaS 凭据给 Agent。

- `list`（返回项目和根节点 ID）、`brief`（按节点 ID 查询宗旨及链路）；
- `create_project`、`create_node`、`update_project`、`update_node`、`set_status`、`evaluate`、`delete_project`、`delete_node`。

Agent 仅在用户明确要求时创建或删除项目/节点，更新进度到 100 表示完成待确认。SaaS 不支持本地会话、产出或派发功能；未登录、授权变化、网络故障、版本冲突均不回退本地或自动重放写入。

例如 `{"action":"list","mode":"saas"}`，再按返回的节点 ID 执行 `{"action":"brief","mode":"saas","nodeId":"…"}`。

## 开发

```bash
npm install
npm run build
```

Harness 加载编译后的 `lib/rendu.js` 和 `client.js`。改 TypeScript 之后要重新 build，再通过 Plugin Manager 应用这个目录。`npm run check` 运行模型回归及 OIDC 签名、角色和并发测试。
在 Desktop 会话终端可额外运行 `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/check-desktop.mjs`，用当前安装的宿主组件、隔离的 SQLite 和合成凭据验证 HTTP 入口，不访问线上身份站或云端数据。

## OIDC 部署

SaaS 使用和 TodoLedger 相同的 Rauthy 身份站，以及独立客户端 `rendu`。插件先通过现有 DSH 认证，再验证 ID token 的 `rendu` 角色，并用 access token 向 `https://apis.stephenyang.site/rendu/api/v1/me` 确认同一个 `sub`。后端对每个数据请求独立验签和授权，不接受调用方提供的用户 ID。Rauthy 的 Group Login Prefix 不等价于角色，留空。

1. 在 [Rauthy 管理台](https://auth.stephenyang.site/auth/v1/admin) 创建角色 `rendu`，只给获准的账号添加该角色，保留其原有角色。
2. 创建并启用客户端 `rendu`，名称 `任督二脉`。关闭 Confidential，启用 `authorization_code`，使用 S256，允许和默认 scope 均只选 `openid`。不用 secret、额外受众或 CORS。回调登记以下完整地址：
   - `https://dsh.stephenyang.site/api/rendu/oidc/callback`
   - `http://127.0.0.1:19003/api/rendu/oidc/callback`
3. 需要免重复登录时，在 `rendu` 客户端额外启用 `refresh_token` 流程，保持原有客户端类型、回调、S256 和 `openid` 设置不变。启用后重新登录一次，验收授权码响应确实签发 refresh token、过期前后的授权业务请求能续期且仍属于同一账号。不要关闭 Rauthy 的 refresh token `nbf` 保护。
4. 将 `deploy/nginx-rendu-oidc.limits.inc` 加载到 Nginx `http`，`deploy/nginx-rendu-oidc.server.inc` 和 `deploy/nginx-rendu-oidc.http.inc` 分别加载到 `dsh.stephenyang.site` 的 HTTPS 和 HTTP vhost。先 `nginx -t` 再 reload；不要在通用代理添加专用转发头，也不要在代理日志记录授权码、state 或 Referrer。公网代理仍固定从 `127.0.0.2` 连到 `127.0.0.1:19003`。只有经过 Desktop 认证的本机应用可以用当前实际绑定的 IPv4 回环端口发起授权；这依赖 Rauthy 的 RFC 8252 动态回环端口支持。
5. 要使用和 TodoLedger 相同的普通用户登录页，在 AuthService 的 Rauthy 配置中把 `rendu` 同时加入 `AUTH_CONSENT_CLIENTS` 和 `AUTH_CONSENT_PORTAL_CLIENTS`，保留已有客户端。任督仍从 OIDC 授权端点发起；身份站先验证请求，再跳转至 `/login` 并保留原授权事务，不直接链接裸 `/login` 或管理后台。
6. 应用插件后刷新原 DSH 页面。默认本地模式应直接打开现有愿景图；切换到 SaaS，点「用 Auth 账号登录」。确认两个 Auth 账号看到各自的数据；退出 SaaS 后，仍可切回本地。现有 DSH 登录和 TodoLedger 不受影响。

SaaS 凭据不交给浏览器。在 macOS Desktop 且 DSH Credentials 服务可用时，带 refresh token 的授权以 AES-256-GCM 加密存入凭据记录，密钥由 macOS Keychain 保存；重启后首次打开任督 SaaS 面板自动恢复，并在有效原生认证期间主动续期。令牌轮换前持久化消耗标记，成功后原子保存替换凭据；不重放结果未知的刷新请求。退出登录清除保存的授权；Keychain 不可用时不降级为明文。其他环境仍使用 Host 内存；Web 按需续期最长 12 小时。实际有效期受身份站策略约束；状态查询不换码。未签发 refresh token 时仍沿用最长 15 分钟。凭据加密保护静态文件，不是隔离同一 OS 用户进程的安全边界。本地与 SaaS 使用独立并发额度，云端故障不会占用本地处理槽；云端写入按 PostgreSQL 版本比较，冲突提示刷新，不自动重放。
