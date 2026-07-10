# qq-bot-forward

**知识星球 → QQ 群 / 飞书群 消息转发**

自动拉取知识星球最新主题，推送到 QQ 群和/或飞书群，支持文字 + 图片。内置双通道拉取（Cookie API / Playwright 浏览器自动化）自动降级，适合服务器长期运行。飞书端为可选发送端，不配置则只走 QQ。

---

## 项目结构

```
qq-bot-forward/
├── lib/
│   ├── zsxq.mjs          # 知识星球 Cookie API — 主拉取通道
│   ├── zsxq-pw.mjs       # 知识星球 Playwright — 备选拉取通道
│   ├── qqbot.mjs          # QQ Bot API 封装（token 管理、消息/图片发送）
│   └── feishu.mjs         # 飞书自定义机器人封装（webhook/签名/图片上传）
│
├── index.mjs              # 主程序 — 单次推送执行
├── daemon.mjs             # 守护进程 — 定时轮询、日志记录
├── get-openid.mjs         # 工具 — 获取 QQ 群的 groupOpenid
│
├── config.json            # 全局配置（星球/QQ/推送参数）
├── package.json           # 项目元信息 + npm scripts
│
├── pushed.json                # 已推送记录（运行时自动生成）
├── .qq-token-cache.json       # QQ Bot access_token 缓存（运行时自动生成）
└── .feishu-token-cache.json   # 飞书 tenant_access_token 缓存（运行时自动生成，仅图文模式）
```

## 核心功能

| 功能 | 说明 |
|------|------|
| 双通道拉取 | Cookie API 为主，Playwright 浏览器自动化为备，API 故障时自动切换 |
| 多发送端 | 默认推送到 QQ 群；可选启用飞书群发送端（图文混排或纯文本） |
| 文字 + 图片 | 自动提取纯文本 + 下载/上传图片到 QQ 群 / 飞书群 |
| 去重推送 | `pushed.json` 记录已推送 topic_id，增量模式不会重复 |
| 时间正序 | 同一轮抓取的多条消息按原始发布时间从早到晚推送 |
| 频控重试 | 遇到 429 限流自动指数退避重试（最多 3 次） |
| 消息格式化 | HTML → 纯文本，超长自动截断，图片穿插发送 |
| Token 缓存 | `access_token` 文件缓存，过期自动续期 |

### 两种运行模式

| 模式 | 文件 | 说明 |
|------|------|------|
| 单次推送 | `index.mjs` | 运行一次即退出，适合手动/定时任务 |
| 守护进程 | `daemon.mjs` | 长期运行，定时轮询 + 日志滚动 + 防并发 |

## 快速开始

### 1. 安装依赖

```bash
cd qq-bot-forward
npm install
```

### 2. 配置 config.json

```json
{
  "zsxq": {
    "cookie": "zsxq_access_token=你的token; 其他cookie...",
    "groupId": "你的星球ID"
  },
  "qq": {
    "appid": "你的QQ机器人appid",
    "secret": "你的QQ机器人secret",
    "groupOpenid": "稍后通过get-openid.mjs获取"
  },
  "feishu": {
    "_comment": "可选 — 不配则不启用飞书端。chatId 必填(oc_开头)；appId/appSecret 必填",
    "appId": "你的飞书应用AppID",
    "appSecret": "你的飞书应用AppSecret",
    "chatId": "目标群的群会话ID(oc_开头)"
  },
  "push": {
    "intervalMinutes": 2,
    "initLimit": 20,
    "checkLimit": 5,
    "sendDelayMs": 3500
  }
}
```

- **zsxq.cookie**：浏览器打开 `zsxq.com` → F12 → Application → Cookies → 复制所有 cookie
- **zsxq.groupId**：进入星球页面，URL 中的数字
- **qq.appid / secret**：在 [QQ 开放平台](https://q.qq.com) 创建机器人后获得

### 3. 获取群 groupOpenid

```bash
node get-openid.mjs
```

在目标 QQ 群里 @机器人 发一条消息，脚本自动捕获 `groupOpenid` 并写入 `config.json`。

> 注意：机器人需先加入目标群，并在群设置中开启"允许机器人主动推送消息"。

### 4. 运行

```bash
# 首次初始化 — 推送最近 20 条（不检查去重）
node index.mjs --init

# 或限制条数
node index.mjs --init --limit 5

# 增量推送 — 只推送 pused.json 里没有的新主题
node index.mjs

# 干跑预览 — 不实际发送
node index.mjs --dry-run

# 指定单条
node index.mjs --once <topicId>

# 守护进程 — 每 2 分钟自动轮询（每次查 5 条）
node daemon.mjs

# 守护进程 — 自定义间隔
node daemon.mjs --interval 10 --log-dir ./logs
```

## 拉取降级链

```
拉取主题:
  Cookie API (zsxq.mjs)          ← 主通道（快，轻量）
  └─ 失败                        ← 自动切换
     Playwright 浏览器 (zsxq-pw.mjs) ← 备选通道
     └─ 也失败                   ← 报错退出/记录日志
```

安装 Playwright 备选通道（可选但建议）：

```bash
npm install playwright
npx playwright install chromium
```

## npm scripts

| 命令 | 作用 |
|------|------|
| `npm start` | `node index.mjs` 增量推送 |
| `npm run daemon` | `node daemon.mjs` 启动守护进程 |
| `npm run dry-run` | `node index.mjs --dry-run` 预览模式 |
| `npm run init` | `node index.mjs --init` 首次初始化 |
| `npm run get-openid` | `node get-openid.mjs` 获取群 openId |

## 配置参数说明

### `zsxq`
| 字段 | 说明 |
|------|------|
| `cookie` | 浏览器抓取的完整 cookie 字符串（最少需要 `zsxq_access_token`） |
| `groupId` | 知识星球群组 ID，从星球 URL 中获取 |

### `qq`
| 字段 | 说明 |
|------|------|
| `appid` | QQ 机器人 AppID |
| `secret` | QQ 机器人 ClientSecret |
| `groupOpenid` | 目标 QQ 群的 openId（运行 `get-openid.mjs` 获取） |

### `feishu`（可选）
| 字段 | 说明 |
|------|------|
| `appId` | 飞书企业自建应用 App ID |
| `appSecret` | 飞书企业自建应用 App Secret |
| `chatId` | 目标群会话 ID（`oc_` 开头）。配了才启用飞书端 |

> 需在[飞书开放平台](https://open.feishu.cn)创建企业自建应用并开通「机器人」能力 + 权限 `im:message:send_as_bot`、`im:resource`，然后把应用加入目标群。

### `push`
| 字段 | 默认值 | 说明 |
|------|--------|------|
| `intervalMinutes` | 2 | 守护进程轮询间隔（分钟） |
| `initLimit` | 20 | 首次初始化时获取最近多少条 |
| `checkLimit` | 5 | 增量模式每次检查最近多少条 |
| `sendDelayMs` | 3500 | 消息发送间隔（QQ 单群频控 ~20 qpm） |

## 数据文件说明

| 文件 | 用途 | 管理方式 |
|------|------|----------|
| `pushed.json` | 记录已推送的 topic_id 和时间 | 自动生成，运行时写入，关键文件需备份 |
| `.qq-token-cache.json` | QQ Bot access_token 缓存 | 自动管理，可随时删除 |
| `.feishu-token-cache.json` | 飞书 tenant_access_token 缓存（仅图文模式） | 自动管理，可随时删除 |

## 注意事项

- Cookie 有效期有限（取决于知识星球策略），过期后需重新获取
- 如果 Cookie 频繁过期，建议安装 Playwright 备选通道保底
- QQ 群消息有频控限制（约 20 条/分钟），`sendDelayMs` 不建议设太低
- `daemon.mjs` 有多实例防并发锁（`.daemon.lock`），同一时刻只会运行一个轮询
