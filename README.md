# Rendu

任督二脉。把一个宗旨拆成可拖拽的目标树，状态和进度从叶子汇总到主节点。交给 Agent 的对话会留在节点上，一个节点可以关联多段会话。

英文名是 **Rendu**，不直译穴位。中文界面标题是「任督二脉」。

## 数据

运行时数据在 SQLite，不进这个仓库：

`~/.dsh/rendu/rendu.sqlite`

## 开发

```bash
npm install
npm run build
```

Harness 加载编译后的 `lib/rendu.js` 和 `client.js`。改 TypeScript 之后要重新 build，再通过 Plugin Manager 应用这个目录。`npm run check` 运行模型回归及 OIDC 签名、角色和并发测试。

## OIDC 部署

任督使用 TodoLedger 同一个 Rauthy 身份站，拥有独立客户端 `rendu`。这是 DSH 单所有者实例上的共享愿景图，不会迁移数据或按 Auth 账号创建新图。先通过现有 DSH 认证，再由任督服务端校验签名 ID token 的 `roles` 字符串数组是否包含精确小写的 `rendu`。Rauthy 的 Group Login Prefix 不等价于角色，留空。

1. 在 [Rauthy 管理台](https://auth.stephenyang.site/auth/v1/admin) 创建角色 `rendu`，只给获准的账号添加该角色，保留其原有角色。
2. 创建并启用客户端 `rendu`，名称 `任督二脉`。关闭 Confidential，只启用 `authorization_code` 和 S256，允许和默认 scope 均只选 `openid`。不用 secret、refresh token、额外受众或 CORS。回调登记以下完整地址：
   - `https://dsh.stephenyang.site/api/rendu/oidc/callback`
   - `http://127.0.0.1:19003/api/rendu/oidc/callback`
3. 将 `deploy/nginx-rendu-oidc.limits.inc` 加载到 Nginx `http`，`deploy/nginx-rendu-oidc.server.inc` 和 `deploy/nginx-rendu-oidc.http.inc` 分别加载到 `dsh.stephenyang.site` 的 HTTPS 和 HTTP vhost。先 `nginx -t` 再 reload；不要在通用代理添加专用转发头，也不要在代理日志记录授权码、state 或 Referrer。线上固定由 `127.0.0.2` 代理至 `127.0.0.1:19003`，其他公网 Host 不接受。Rauthy 全局 RFC 8252 允许回环回调端口变化；任督自身只接受当前 19003 监听。
4. 要使用和 TodoLedger 相同的普通用户登录页，在 AuthService 的 Rauthy 配置中把 `rendu` 同时加入 `AUTH_CONSENT_CLIENTS` 和 `AUTH_CONSENT_PORTAL_CLIENTS`，保留已有客户端。任督仍从 OIDC 授权端点发起；身份站先验证请求，再跳转至 `/login` 并保留原授权事务，不直接链接裸 `/login` 或管理后台。
5. 应用插件后刷新原 DSH 页面，打开「任督二脉 → 用 Auth 账号登录」。验证有角色的账号可进入、无角色的账号看不到数据且不能执行命令；验证「退出任督」后再次请求状态或提交命令会被拒绝。现有 DSH 登录和 TodoLedger 不受影响。

任督的授权仅保存在当前 Host 内存中，最长 15 分钟且不超过签名令牌到期时间，无自动续期；身份站移除角色对已签发授权最迟在该期限后生效。退出任督会立即撤销本浏览器授权及相关 Agent 委派；只有由已授权用户在节点内派发的会话可使用 `rendu` 工具，授权不会流入其他会话。Host 重启后需要重新登录。部署为单 Host，不在多个进程间共享尝试或授权；并发 HTTP 请求使用有上限的内存状态，回调同步认领后才换码，同一尝试不重试。常规读写不会请求身份站。
