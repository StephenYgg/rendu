# Rendu

任督二脉。把一个宗旨拆成可拖拽的目标树，状态和进度从叶子汇总到主节点。交给 Agent 的对话会留在节点上，一个节点可以关联多段会话。

英文名是 **Rendu**，不直译穴位。中文界面标题是「任督二脉」。

## 数据

- **本地（默认）**：直接读写 DSH Host 上的 `~/.dsh/rendu/rendu.sqlite`，不需要 Auth 登录。已有愿景图、会话关联、Agent 派发和文件产出仍在本地。
- **SaaS**：在任督顶部切换后，使用具备 `rendu` 角色的 Auth 账号登录。愿景图由 [Rust 后端](https://github.com/StephenYgg/rendu-service)存入 PostgreSQL，按账号隔离。两种模式不会自动迁移、双写或互相回退。SaaS 只管理愿景图，不读取 DSH 本地会话、工作区或产出；`rendu` Agent 工具始终操作本地 SQLite。

本地模式不取代 DSH 本身的登录和访问控制。

## 开发

```bash
npm install
npm run build
```

Harness 加载编译后的 `lib/rendu.js` 和 `client.js`。改 TypeScript 之后要重新 build，再通过 Plugin Manager 应用这个目录。`npm run check` 运行模型回归及 OIDC 签名、角色和并发测试。

## OIDC 部署

SaaS 使用和 TodoLedger 相同的 Rauthy 身份站，以及独立客户端 `rendu`。插件先通过现有 DSH 认证，再验证 ID token 的 `rendu` 角色，并用 access token 向 `https://apis.stephenyang.site/rendu/api/v1/me` 确认同一个 `sub`。后端对每个数据请求独立验签和授权，不接受调用方提供的用户 ID。Rauthy 的 Group Login Prefix 不等价于角色，留空。

1. 在 [Rauthy 管理台](https://auth.stephenyang.site/auth/v1/admin) 创建角色 `rendu`，只给获准的账号添加该角色，保留其原有角色。
2. 创建并启用客户端 `rendu`，名称 `任督二脉`。关闭 Confidential，只启用 `authorization_code` 和 S256，允许和默认 scope 均只选 `openid`。不用 secret、refresh token、额外受众或 CORS。回调登记以下完整地址：
   - `https://dsh.stephenyang.site/api/rendu/oidc/callback`
   - `http://127.0.0.1:19003/api/rendu/oidc/callback`
3. 将 `deploy/nginx-rendu-oidc.limits.inc` 加载到 Nginx `http`，`deploy/nginx-rendu-oidc.server.inc` 和 `deploy/nginx-rendu-oidc.http.inc` 分别加载到 `dsh.stephenyang.site` 的 HTTPS 和 HTTP vhost。先 `nginx -t` 再 reload；不要在通用代理添加专用转发头，也不要在代理日志记录授权码、state 或 Referrer。线上固定由 `127.0.0.2` 代理至 `127.0.0.1:19003`，其他公网 Host 不接受。Rauthy 全局 RFC 8252 允许回环回调端口变化；任督自身只接受当前 19003 监听。
4. 要使用和 TodoLedger 相同的普通用户登录页，在 AuthService 的 Rauthy 配置中把 `rendu` 同时加入 `AUTH_CONSENT_CLIENTS` 和 `AUTH_CONSENT_PORTAL_CLIENTS`，保留已有客户端。任督仍从 OIDC 授权端点发起；身份站先验证请求，再跳转至 `/login` 并保留原授权事务，不直接链接裸 `/login` 或管理后台。
5. 应用插件后刷新原 DSH 页面。默认本地模式应直接打开现有愿景图；切换到 SaaS，点「用 Auth 账号登录」。确认两个 Auth 账号看到各自的数据；退出 SaaS 后，仍可切回本地。现有 DSH 登录和 TodoLedger 不受影响。

SaaS 授权只保存在当前 Host 内存中，最长 15 分钟，不超过 access token 和 ID token 的有效期；退出或 Host 重启后需重新登录。本地与 SaaS 使用独立的并发额度，云端故障不会占用本地处理槽。SaaS 写入按 PostgreSQL 版本比较，冲突提示刷新，不自动重放。
