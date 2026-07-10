# 上线部署配置指南

本文档介绍如何在新服务器上部署知识星球 → QQ 群消息转发服务。

---

## 系统要求

| 项目 | 最低要求 |
|------|----------|
| Node.js | >= 18（推荐 20.x） |
| 操作系统 | Linux / macOS |
| 内存 | >= 512MB（含 Playwright 则需要 1GB+） |
| 磁盘 | >= 500MB（含 Playwright + Chromium 则需要 2GB+） |
| 网络 | 可访问 `api.zsxq.com`、`api.sgroup.qq.com`、`bots.qq.com`（启用飞书时还需 `open.feishu.cn`） |

---

## 第一步：获取凭证

### 1.1 知识星球 Cookie

1. 浏览器打开 [知识星球](https://wx.zsxq.com/dweb2/index/) 并扫码登录
2. F12 打开开发者工具 → **Application** → **Cookies** → 选择 `zsxq.com`
3. 找到关键 cookie：
   - `zsxq_access_token`（必需）
   - `_c_WBKFRo`（可选但建议带上）
4. 复制完整 cookie 字符串，格式如：
   ```
   _c_WBKFRo=xxx; zsxq_access_token=AE47BDE5-xxx; abtest_env=product
   ```
5. 获取星球 `groupId`：进入星球页面，URL 中的数字部分，如 `https://wx.zsxq.com/dweb2/index/group/28851484412181`

### 1.2 QQ 机器人凭证

1. 访问 [QQ 开放平台](https://q.qq.com) → 创建机器人应用
2. 在应用管理中获得：
   - **AppID**（机器人 ID）
   - **ClientSecret**（机器人密钥）
3. **将机器人加入目标 QQ 群**
4. 群设置 → 群机器人 → 找到你的机器人 → 开启"允许机器人主动推送消息"

### 1.3 获取群 groupOpenid

部署到服务器后，运行：

```bash
node get-openid.mjs
```

在目标 QQ 群里 @机器人 发任意消息，脚本自动捕获 `groupOpenid` 写入配置。

> 注意：这一步需要机器能连上 QQ WebSocket，如果服务器网络特殊可能需要本地先跑好再同步配置。

### 1.4 飞书应用机器人（可选）

如需同步推送到飞书群：

1. 在 [飞书开放平台](https://open.feishu.cn) 创建企业自建应用，拿到 `App ID` / `App Secret`
2. 应用开通「机器人」能力 + 权限：
   - `im:message:send_as_bot`（以应用身份发消息）
   - `im:resource`（上传图片）
3. 发布应用版本
4. 获取目标群的群会话 ID（`chat_id`，`oc_` 开头）：
   - 把应用/机器人加入目标群
   - 调用 `GET /open-apis/im/v1/chats` 列出机器人所在群，拿到 `chat_id`
5. 把 `appId` / `appSecret` / `chatId` 填入 `config.json` 的 `feishu` 块

> 应用机器人方式不需 webhook、不需签名，统一用 `tenant_access_token` 发消息。

---

## 第二步：部署

### 方式 A：直接运行（适合开发/测试）

```bash
# 1. 安装 Node.js 20
# macOS: brew install node@20
# Ubuntu: curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs

# 2. 上传项目并安装依赖
cd /path/to/qq-bot-forward
npm install

# 3. 安装 Playwright 备选通道（可选但建议）
npm install playwright
npx playwright install --with-deps chromium

# 4. 编辑 config.json，填入上一步获取的凭证

# 5. 测试运行
node index.mjs --dry-run

# 6. 首次初始化
node index.mjs --init --limit 5

# 7. 启动守护进程
node daemon.mjs --log-dir ./logs
```

### 方式 B：PM2 托管（推荐生产环境）

```bash
# 安装 PM2
npm install -g pm2

# 启动守护进程
pm2 start daemon.mjs --name "qq-bot-forward"

# 设置开机自启
pm2 save
pm2 startup

# 查看状态
pm2 status
pm2 logs qq-bot-forward
```

### 方式 C：systemd 服务（Linux 推荐）

```ini
# /etc/systemd/system/qq-bot-forward.service
[Unit]
Description=知识星球 → QQ群 消息转发
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=youruser
WorkingDirectory=/home/youruser/qq-bot-forward
ExecStart=/usr/bin/node /home/youruser/qq-bot-forward/daemon.mjs --log-dir ./logs
Restart=always
RestartSec=10
StandardOutput=append:/home/youruser/qq-bot-forward/logs/stdout.log
StandardError=append:/home/youruser/qq-bot-forward/logs/stderr.log

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable qq-bot-forward
sudo systemctl start qq-bot-forward
sudo systemctl status qq-bot-forward
```

---

## 第三步：验证部署

```bash
# 1. 检查进程
ps aux | grep daemon.mjs

# 2. 检查日志
tail -f logs/daemon-$(date +%Y-%m-%d).log

# 3. 检查 pushed.json 是否正确记录
cat pushed.json | python3 -m json.tool
```

预期日志输出示例：

```
[2026-07-01T11:00:00.000Z] [INFO] 守护进程启动 | 间隔: 2 分钟 | 星球: 28851484412181
[2026-07-01T11:00:00.000Z] [INFO] QQ Bot: 机器人名称 (1904910789) ✅
[2026-07-01T11:00:00.000Z] [INFO] Playwright 备选通道已就绪
[2026-07-01T11:00:01.000Z] [INFO] --- 开始轮询 ---
[2026-07-01T11:00:02.000Z] [INFO] 拉取到 5 条主题 (API)
[2026-07-01T11:00:02.000Z] [INFO] 无新主题，跳过
[2026-07-01T11:00:02.000Z] [INFO] 守护进程就绪，等待下一次轮询...
```

---

## 配置参数速查

### config.json 完整字段

```json
{
  "zsxq": {
    "cookie": "知识星球cookie字符串",
    "groupId": "星球群组ID"
  },
  "qq": {
    "appid": "QQ机器人AppID",
    "secret": "QQ机器人ClientSecret",
    "groupOpenid": "目标群的openId"
  },
  "feishu": {
    "_comment": "可选 — 不配则不启用飞书端",
    "appId": "飞书应用AppID",
    "appSecret": "飞书应用AppSecret",
    "chatId": "目标群会话ID(oc_开头)"
  },
  "push": {
    "intervalMinutes": 2,
    "initLimit": 20,
    "checkLimit": 5,
    "sendDelayMs": 3500
  }
}
```

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `zsxq.cookie` | string | - | 浏览器抓取，最少包含 `zsxq_access_token` |
| `zsxq.groupId` | string | - | 目标星球 ID，从 URL 获取 |
| `qq.appid` | string | - | QQ 机器人 AppID |
| `qq.secret` | string | - | QQ 机器人 ClientSecret |
| `qq.groupOpenid` | string | - | 目标群 openId，运行 `get-openid.mjs` 获取 |
| `feishu.appId` | string | - | 飞书企业自建应用 App ID |
| `feishu.appSecret` | string | - | 飞书企业自建应用 App Secret |
| `feishu.chatId` | string | - | 目标群会话 ID（oc_ 开头），配了才启用飞书端 |
| `push.intervalMinutes` | number | 2 | 轮询间隔（分钟） |
| `push.initLimit` | number | 20 | 首次初始化最近 N 条 |
| `push.checkLimit` | number | 5 | 每次轮询检查最近 N 条 |
| `push.sendDelayMs` | number | 3500 | 消息发送间隔（毫秒），建议 ≥ 3000 |

### daemon.mjs 运行时参数

| 参数 | 说明 |
|------|------|
| `--interval 10` | 轮询间隔 10 分钟（会覆盖 config 中设置） |
| `--log-dir ./logs` | 自定义日志目录 |
| `-h` / `--help` | 查看帮助 |

---

## 常见问题

### Q: Cookie 多久过期？过期后怎么办？

知识星球 cookie 有效期不定（可能几天到几周）。过期后：
1. 如果安装了 Playwright 备选通道 → 会自动切换到 Playwright，服务不中断
2. 如果没装 Playwright → 日志会报错，需要重新从浏览器抓取 cookie

建议：**生产环境务必安装 Playwright 备选通道**。

### Q: 消息发不出去？

常见原因：
1. `groupOpenid` 不正确 → 重新运行 `node get-openid.mjs`
2. 机器人未开启"主动推送" → 群设置中开启
3. QQ 频控 → 调大 `sendDelayMs`，或等待自动恢复
4. Token 过期 → 删除 `.qq-token-cache.json` 重新获取

### Q: 如何备份？需要备份哪些文件？

只需要备份 `pushed.json`。其他文件都可以重新生成或从配置恢复。

```bash
# 定期备份
cp pushed.json ~/backups/pushed-$(date +%Y%m%d).json
```

### Q: 多个群怎么配置？

当前版本一个实例对应一个群。多群场景：
1. 复制多份项目目录
2. 每个目录配置不同的 `config.json`（不同的 `groupOpenid`）
3. 分别启动守护进程

### Q: 飞书端发不出消息？

常见原因：
1. `feishu.chatId` 配错 → 确认是 `oc_` 开头的群会话 ID
2. `feishu.appId`/`appSecret` 配错 → 在飞书开放平台核对应用凭证
3. 应用未开通权限 → 确认勾选 `im:message:send_as_bot` 和 `im:resource`
4. 应用未加入目标群 → 把机器人加入群聊
5. 飞书频控（应用维度） → 调大 `push.sendDelayMs`，或等待自动重试

> 飞书端失败不会影响 QQ 端推送，日志中 `🔵 飞书` 行可查看失败原因。

### Q: 频繁提示"Playwright 也失败"？

可能原因：
- cookie 过期且 Playwright profile 也不可用
- 服务器资源不足（Chromium 需额外内存）
- 网络限制（部分服务器禁止 headless 浏览器）

解决：更新 `config.json` 中的 cookie，或运行 `npx playwright install chromium` 重新安装。

---

## 更新日志

### v1.0.0
- Cookie API 主通道拉取
- Playwright 备选通道自动降级
- 文字 + 图片推送
- 去重 + 时间正序
- 守护进程模式（日志滚动、防并发锁）
- QQ Bot token 缓存
