# 专属消息 Bot

Slack、Discord、Telegram 和 Microsoft Teams 共用 NestOS 的消息网关、会话和 Agent 授权。每个安装只归一个 NestOS 用户。四个平台接收单人文本私聊。平台审批、Bot 安装和凭据更新由用户或其平台管理员处理。

## 宿主配置

启用多用户 HTTP 宿主并在模块权限中为需要接入的用户授予 `channel.use`。在 `nestos.json` 中配置要启用的平台。以下示例沿用既有微信和用户目录配置。

```json
{
  "http": {
    "usersDir": "/srv/nestos/users",
    "channel": {
      "wechat": true,
      "slack": true,
      "discord": true,
      "telegram": true,
      "teams": {
        "port": 4187,
        "origin": "https://bots.example.org",
        "allowedTenants": ["00000000-0000-0000-0000-000000000001"]
      }
    }
  }
}
```

Teams 配置对象启用公共云回调，设为 `false` 可停用。由公共 HTTPS 反向代理仅转发 `POST /api/channel/teams/<Entra-Application-ID>` 到 `127.0.0.1:4187`，保留原始路径、Authorization 和 Content-Type，限制请求正文为 128 KiB。域名须有平台信任的服务端证书。Teams 回调和需要客户端证书的工作台使用独立入口。Teams SDK 验证 Connector JWT 的签名、签发方、受众、有效期和服务 URL。回调还核对允许的 Entra 租户、Bot 接收者和个人会话类型。

各用户凭据、绑定、游标和回复上下文保存在 `<usersDir>/<userId>/.nestos/private/channel/state-<platform>/channel.sqlite` 的加密字段中，配套 `state-<platform>.key` 为 0600。全局 Bot 归属存于 `<rootDir>/_meta/channel-bots.sqlite`。迁移时先停止 httpd，将用户私有目录和宿主归属库纳入同一次备份或恢复，保留目录权限和密钥。停用和权限撤销停止收发，解绑删除该平台凭据并释放 Bot 归属。

构建前按根仓锁定的提交初始化 `channel/`。在统一 HTTP release 构建中，`channel/host.mjs` 和 `channel/build.json` 与服务器、界面一起进入 release，文件摘要在 `release.json` 中核验。核对 `build.json` 的 `hostRevision` 与 `channelRevision` 分别对应根仓提交及其 Channel gitlink。协调发布按宿主管理流程保留构建、部署和启动回执，并以 mTLS 请求 `GET /api/health` 核对正在运行的 release ID。源码开发可以运行 `npm --prefix channel ci` 和 `npm --prefix channel run build`，将 `channel/dist/{host.mjs,build.json}` 安装到开发数据根的 `bin/channel/current/`。

## 用户配置和手工验证

打开 **设置 → 消息通道** 并选择平台，选定项目与 Agent，填写凭据后提交。连接就绪后，生成验证码，将命令发到自己的 Bot 单人私聊。Telegram 也可使用设置页的深链。五分钟内回到已认证的 NestOS 页面，核对外部账号并确认。输入新凭据可以更新原 Bot。更换 Bot 或切换同一个 Bot 绑定的账号时先解绑。

验证后发送 `/help` 查看回复，再发一条常规文本，核对 NestOS 会话与最终回复；从同平台另一个外部账号发消息时应无回复。可用两套获授权账号和 Bot 对照检查会话、设置、连接恢复、凭据更新与解绑后的隔离。失效排查时在设置页查看错误分类，在宿主运行日志按对应时间及操作 ID 查找 `credentials`、`connection`、`verification`、`inbound` 或 `deliver` 阶段。

### Slack

在 Slack 创建专属 App，启用 Bot 用户、App Home 的 Messages 能力及 Socket Mode。订阅 Bot 事件 `message.im`，授予 Bot `im:history`、`chat:write` 及核对 Bot 所属 App 所需的 `users:read`。创建具备 `connections:write` 的 App-Level Token。安装到授权的单一工作区后，将 `xapp-` 和 `xoxb-` 两个令牌分别填入对应字段。Slack 按 App 分配 Socket Mode 事件，每个专属 Bot 使用独立 App。需更新权限时重新安装并更新令牌。收到 `SLACK_APP_MISMATCH` 时核对两个令牌所属 App，连接断开时核对 Socket Mode 与宿主到 Slack 的 WSS 连通性。

恢复时建立新的 Socket Mode 连接，重投事件沿用原事件 ID 去重。用工作区中的自有 Slack 账号打开 App 的 Messages 私聊并提交验证命令。在获授权的测试工作区断开接收端网络再恢复，确认新私聊可继续收发。[Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/) · [bots.info 权限](https://docs.slack.dev/reference/methods/bots.info/)

### Discord

在 Developer Portal 创建 Application 和 Bot，填入其 Bot Token。用安装链接将 Bot 加入获授权的服务器，测试用户需与 Bot 同处服务器并允许私聊。Gateway 只启用 `DIRECT_MESSAGES`，可关闭特权 Message Content Intent。无需授予服务器频道发帖或管理员权限。Gateway 有可恢复会话时由 Discord SDK 恢复，私聊回复通过 Discord 消息 API 发送。凭据被拒绝时在 Developer Portal 更新 Bot Token，发送被拒绝时核对用户私聊隐私设置和共同服务器。

宿主重启后重新建立 Gateway 会话。用测试账号从 Bot 资料页打开私聊，分别验证文本接收、回复和网络恢复后的新私聊。[Gateway Intents](https://docs.discord.com/developers/events/gateway) · [Discord 应用设置](https://docs.discord.com/developers/quick-start/getting-started)

### Telegram

向 BotFather 使用 `/newbot` 创建 Bot，填入 BotFather Token。关闭旧轮询服务并删除该 Bot 的既有 Webhook。平台凭据校验调用 `getMe`，长轮询接收 `message` 并保存已处理的游标。遇到 `BOT_RECEIVER_CONFLICT` 时检查竞争轮询或 Webhook，凭据被拒绝时在 BotFather 更新令牌。

从设置页打开 `https://t.me/<bot>?start=<code>` 并点 Start，或在 Bot 私聊发送验证命令，再回到 NestOS 确认。用测试 Bot 在暂时断开轮询后继续发送私聊，确认从保存游标恢复且重复事件没有重复执行。[Telegram Bot API](https://core.telegram.org/bots/api) · [Bot 深链](https://core.telegram.org/bots/features#deep-linking)

### Microsoft Teams

在获授权的 Entra 租户注册单租户应用、创建客户端密钥，并以同一 Application ID 和 Tenant ID 注册 Azure Bot，启用 Microsoft Teams 通道。将 Tenant ID、Application ID 和客户端密钥填入设置。将页面显示的 HTTPS 地址填入 Azure Bot 的 Messaging endpoint。Teams 应用清单的 Bot ID 使用相同的 Application ID，Bot scopes 设为 `personal`。经租户的 Teams 应用审批后为授权用户安装。普通一对一 Bot 消息不需要 Graph 用户权限。

在同租户的 Teams 账号打开 App 个人聊天，发送验证命令，回到 NestOS 确认后测试文本双向流转。检查 Azure Bot 的通道诊断与 NestOS 的 `teams.callback`。401 表示 Connector 鉴权失败，404 可检查回调路径、Bot 启用状态和接收端注册。配置凭据被拒绝时核对单租户应用、客户端密钥和宿主租户名单。回调故障恢复后发送一条新的测试消息。[Teams SDK 入站鉴权](https://learn.microsoft.com/en-us/microsoftteams/platform/agents-in-teams/incoming-request-authentication) · [Bot Connector 鉴权](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-authentication)
