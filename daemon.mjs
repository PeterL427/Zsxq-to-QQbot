#!/usr/bin/env node
/**
 * 知识星球 → QQ 群 / 飞书群 消息转发 守护进程
 *
 * 定时拉取星球新主题，推送到 QQ 群和/或飞书群。适合服务器长期运行。
 *
 * 用法:
 *   node daemon.mjs                             # 默认 2 分钟一次，每次查 5 条
 *   node daemon.mjs --interval 10               # 10 分钟一次
 *   node daemon.mjs --log-dir ./logs            # 自定义日志目录
 *
 * 特性:
 *   - QQ / 飞书 任一可选，至少启用一个
 *   - lock 文件防并发（同一时刻只跑一个实例）
 *   - 优雅退出（SIGINT / SIGTERM）
 *   - 自动日志滚动（按天分文件）
 *   - 崩溃自动恢复
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, unlinkSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { getTopics, getTopicsAll, getTopicsWithRetry, downloadImage } from './lib/zsxq.mjs';
import { getToken, sendWithRetry, getBotInfo, uploadMedia, sendMediaMessage } from './lib/qqbot.mjs';
import { getTenantToken, sendTextWithRetry, sendImageWithRetry, uploadImageWithRetry } from './lib/feishu.mjs';
import { runMemberCheck, getChatInfo } from './lib/member-monitor.mjs';

// Playwright 备选通道（启动时懒加载）
let getTopicsPW = null;

// ── 路径 ──────────────────────────────────────────────────────────────────────

const ROOT = import.meta.dirname;
const CONFIG_PATH = join(ROOT, 'config.json');
const PUSHED_PATH = join(ROOT, 'pushed.json');
const LOCK_PATH = join(ROOT, '.daemon.lock');

// ── 参数 ──────────────────────────────────────────────────────────────────────

function parseArgs() {
  const a = process.argv.slice(2);
  const args = { interval: null, logDir: join(ROOT, 'logs') };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--interval') args.interval = parseInt(a[++i], 10);
    if (a[i] === '--log-dir')  args.logDir = a[++i];
    if (a[i] === '--help' || a[i] === '-h') {
      console.log(`守护进程 - 知识星球 → QQ 群 / 飞书群 消息转发

用法:
  node daemon.mjs                    2 分钟轮询（每次 5 条）
  node daemon.mjs --interval 10      10 分钟轮询
  node daemon.mjs --log-dir ./logs   自定义日志目录

停止: 直接 Ctrl+C 或 kill <pid>`);
      process.exit(0);
    }
  }
  return args;
}

const args = parseArgs();
const C = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
const { zsxq, qq, feishu, push: pushCfg, memberExpiry: memberCfg } = C;
const INTERVAL_MS = (args.interval || pushCfg.intervalMinutes || 2) * 60 * 1000;

// 飞书端启用判断（chatId 配了就算启用意图）
const feishuEnabled = !!(feishu && feishu.chatId);
// QQ 端启用判断（三要素齐全才启用，可全空=只用飞书）
const qqEnabled = !!(qq && qq.appid && qq.secret && qq.groupOpenid && qq.groupOpenid.length >= 10);
// 成员到期监控（仅飞书端启用 + 配置了 memberExpiry 才开）
const memberMonitorEnabled = feishuEnabled && memberCfg && memberCfg.enabled !== false;

// ── 日志 ──────────────────────────────────────────────────────────────────────

mkdirSync(args.logDir, { recursive: true });

// 北京时间
function bjISO() {
  const d = new Date(new Date().getTime() + 8 * 3600000);
  return d.toISOString().replace('Z', '+08:00');
}
function bjDate() {
  const d = new Date(new Date().getTime() + 8 * 3600000);
  return d.toISOString().slice(0, 10);
}

function log(level, msg) {
  const line = `[${bjISO()}] [${level}] ${msg}`;
  console.log(line);
  const file = join(args.logDir, `daemon-${bjDate()}.log`);
  try { appendFileSync(file, line + '\n'); } catch { /* 忽略写日志失败 */ }
}

// ── Lock 机制 ─────────────────────────────────────────────────────────────────

function acquireLock() {
  if (existsSync(LOCK_PATH)) {
    const ts = readFileSync(LOCK_PATH, 'utf-8').trim();
    const age = Date.now() - new Date(ts).getTime();
    if (age > 10 * 60 * 1000) {
      log('WARN', `检测到过期锁 (${ts}, ${(age / 60000).toFixed(0)}分钟前)，自动清除`);
      releaseLock();
    } else {
      log('WARN', `上一轮未释放 lock (${ts})，跳过本次轮询`);
      return false;
    }
  }
  writeFileSync(LOCK_PATH, bjISO());
  return true;
}

function releaseLock() {
  try { unlinkSync(LOCK_PATH); } catch { /* 可能已被删除 */ }
}

// ── 持久化（原子写入）────────────────────────────────────────────────────────

const PUSHED_TMP = PUSHED_PATH + '.tmp';

function savePushed(data) {
  writeFileSync(PUSHED_TMP, JSON.stringify(data, null, 2));
  renameSync(PUSHED_TMP, PUSHED_PATH);
}

// ── 日志清理（保留 30 天）──────────────────────────────────────────────────

function cleanOldLogs() {
  const files = readdirSync(args.logDir);
  const now = Date.now();
  const maxAge = 30 * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const f of files) {
    if (!f.startsWith('daemon-') || !f.endsWith('.log')) continue;
    const dateStr = f.slice(7, 17); // daemon-YYYY-MM-DD.log
    const ts = new Date(dateStr).getTime();
    if (!isNaN(ts) && now - ts > maxAge) {
      try {
        unlinkSync(join(args.logDir, f));
        removed++;
      } catch { /* 删除失败忽略 */ }
    }
  }
  if (removed > 0) log('INFO', `已清理 ${removed} 个旧日志文件`);
}

// ── 单次轮询 ──────────────────────────────────────────────────────────────────

async function poll() {
  log('INFO', `--- 开始轮询 ---`);

  // 1. Token（QQ 可选）
  let token = null;
  if (qqEnabled) {
    try {
      token = await getToken(qq.appid, qq.secret);
    } catch (e) {
      log('ERROR', `QQ Token 获取失败（QQ端将跳过）: ${e.message}`);
    }
  }

  // 1b. 飞书 token（应用机器人发消息必需，失败仅告警不阻塞）
  let feishuToken = null;
  if (feishuEnabled) {
    try {
      feishuToken = await getTenantToken(feishu.appId, feishu.appSecret);
    } catch (e) {
      log('WARN', `飞书 tenant_token 获取失败（飞书端将无法发送）: ${e.message}`);
    }
  }

  // 2. 拉取主题（checkLimit > 20 时翻页，知识星球 API count 上限 20）
  const checkLimit = pushCfg.checkLimit || 5;
  let topics;
  try {
    if (checkLimit > 20) {
      topics = await getTopicsAll(zsxq.groupId, zsxq.cookie, 20, checkLimit);
    } else {
      topics = await getTopicsWithRetry(zsxq.groupId, zsxq.cookie, checkLimit);
    }
    log('INFO', `拉取到 ${topics.length} 条主题 (API)`);
  } catch (e) {
    log('WARN', `API 拉取失败: ${e.message}`);
    if (getTopicsPW) {
      log('INFO', '🔄 切换到 Playwright 备选通道...');
      try {
        // Playwright 通道单页上限 20
        topics = await getTopicsPW(zsxq.groupId, zsxq.cookie, Math.min(checkLimit, 20));
        log('INFO', `Playwright 获取到 ${topics.length} 条主题`);
      } catch (pwErr) {
        log('ERROR', `Playwright 也失败: ${pwErr.message}`);
        return;
      }
    } else {
      log('ERROR', '无 Playwright 备选通道可用');
      return;
    }
  }

  if (!topics.length) return;

  // 3. 去重
  let pushed = {};
  try { pushed = JSON.parse(readFileSync(PUSHED_PATH, 'utf-8')); } catch { /* 新文件 */ }
  const pushedSet = new Set(Object.keys(pushed));
  // API 返回从新到旧，反转后按原始发布时间正序推送（先发的先推）
  const newTopics = topics.filter(t => !pushedSet.has(String(t.topic_id))).reverse();

  if (!newTopics.length) {
    log('INFO', '无新主题，跳过');
    return;
  }

  log('INFO', `发现 ${newTopics.length} 条新主题，开始推送`);

  // 4. 推送
  const now = bjISO();
  let ok = 0, fail = 0;

  for (let i = 0; i < newTopics.length; i++) {
    const t = newTopics[i];
    const tid = String(t.topic_id);

    const text = t.talk?.text || t.content || '';
    const clean = text.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').trim().replace(/\n{3,}/g, '\n\n');
    const msg = clean.length > 1800 ? clean.slice(0, 1800) + '...' : clean || '(无内容)';

    log('INFO', `📤 [${i + 1}/${newTopics.length}] ${tid}`);

    let qqTextOk = false;
    let anyOk = false;

    // QQ 文字（可选）
    if (qqEnabled && token) {
      const result = await sendWithRetry(token, qq.groupOpenid, msg, { maxRetries: 3, baseDelay: 3000 });
      if (result.ok) {
        log('OK', `  QQ 文字: ✅ msg_id: ${result.msgId}`);
        qqTextOk = true;
        anyOk = true;
      } else {
        log('FAIL', `  QQ 文字: ❌ ${result.error}`);
      }
    }

    // 飞书文字（独立）
    if (feishuEnabled && feishuToken) {
      const fsResult = await sendTextWithRetry(feishuToken, feishu.chatId, msg, { maxRetries: 3, baseDelay: 3000 });
      log(fsResult.ok ? 'OK' : 'FAIL', `  飞书文字: ${fsResult.ok ? '✅' : '⚠️ ' + fsResult.error}`);
      if (fsResult.ok) anyOk = true;
    }

    // 图片（QQ + 飞书，复用 imgData）
    const images = t.talk?.images || [];
    if (images.length > 0) {
      for (let j = 0; j < images.length; j++) {
        const img = images[j];
        const imgUrl = img.original?.url || img.large?.url || img.url;
        if (!imgUrl) continue;
        try {
          const imgData = await downloadImage(imgUrl, zsxq.cookie);

          // QQ 图片
          if (qqEnabled && qqTextOk) {
            const upResult = await uploadMedia(token, qq.groupOpenid, imgData, `img_${Date.now()}.png`);
            if (upResult.ok) {
              const sendResult = await sendMediaMessage(token, qq.groupOpenid, upResult.file_info);
              log(sendResult.ok ? 'OK' : 'FAIL', `  🖼️ [${j + 1}/${images.length}] QQ: ${sendResult.ok ? '✅' : '⚠️ ' + sendResult.error}`);
            } else {
              log('FAIL', `  🖼️ [${j + 1}/${images.length}] QQ: ⚠️ ${upResult.error}`);
            }
          }

          // 飞书图片
          if (feishuEnabled && feishuToken) {
            const fsUp = await uploadImageWithRetry(feishuToken, imgData, `img_${Date.now()}.png`);
            const fsSend = await sendImageWithRetry(feishuToken, feishu.chatId, fsUp.imageKey, { maxRetries: 3, baseDelay: 3000 });
            log(fsSend.ok ? 'OK' : 'FAIL', `  🖼️ [${j + 1}/${images.length}] 飞书: ${fsSend.ok ? '✅' : '⚠️ ' + fsSend.error}`);
          }
        } catch (e) {
          log('FAIL', `  🖼️ [${j + 1}/${images.length}] ⚠️ 图片异常: ${e.message}`);
        }
        if (j < images.length - 1) await new Promise(r => setTimeout(r, 2000));
      }
    }

    if (anyOk) {
      pushed[tid] = { time: now, msgId: 'ok' };
      ok++;
    } else {
      fail++;
    }

    // 每条处理完立刻存盘，避免重启丢记录
    savePushed(pushed);

    if (i < newTopics.length - 1) {
      await new Promise(r => setTimeout(r, pushCfg.sendDelayMs || 3500));
    }
  }

  log('INFO', `轮询完成 — 成功: ${ok}, 失败: ${fail}, 累计: ${Object.keys(pushed).length}`);
}

// ── 主循环 ────────────────────────────────────────────────────────────────────

async function run() {
  // 清理旧日志
  cleanOldLogs();

  // 启动时先验证凭证
  log('INFO', `守护进程启动 | 间隔: ${(INTERVAL_MS / 60000).toFixed(0)} 分钟 | 星球: ${zsxq.groupId}`);
  if (feishuEnabled) {
    log('INFO', `飞书端: 已启用(应用机器人)`);
  }
  if (qqEnabled) {
    try {
      const token = await getToken(qq.appid, qq.secret);
      const info = await getBotInfo(token);
      log('INFO', `QQ Bot: ${info.username} (${info.id}) ✅`);
    } catch (e) {
      log('WARN', `QQ Bot 凭证验证失败（QQ端将跳过）: ${e.message}`);
    }
  } else {
    log('INFO', `QQ 端未启用（只用飞书）`);
  }
  // 飞书 token 预检（失败仅告警不退出）
  if (feishuEnabled) {
    try {
      await getTenantToken(feishu.appId, feishu.appSecret);
      log('INFO', `飞书 tenant_token 预检 ✅`);
    } catch (e) {
      log('WARN', `飞书 tenant_token 预检失败（飞书端将无法发送）: ${e.message}`);
    }
  }

  // 加载 Playwright 备选通道
  try {
    const pwMod = await import('./lib/zsxq-pw.mjs');
    getTopicsPW = pwMod.getTopicsPW;
    log('INFO', 'Playwright 备选通道已就绪');
  } catch {
    // playwright 未安装，不影响主流程
  }

  // 定时循环（等上一轮跑完再开始计时，避免重叠）
  let running = true;

  async function loop() {
    while (running) {
      if (acquireLock()) {
        try { await poll(); } catch (e) { log('ERROR', `轮询异常: ${e.message}`); }
        releaseLock();
      }
      if (!running) break;
      await new Promise(r => setTimeout(r, INTERVAL_MS));
    }
  }

  // 启动后立即执行一次，然后进入循环
  loop();

  // ── 成员到期监控（独立循环） ──────────────────────────────────────────
  if (memberMonitorEnabled) {
    log('INFO', `成员到期监控: 已启用 (${memberCfg.expireDays || 30}天到期, 提前${(memberCfg.remindDaysBefore || [3,0]).join('/')}天提醒)`);
    if (memberCfg.autoRemove !== false) {
      log('INFO', `到期自动移出: 已启用 (每天 ${memberCfg.removeHour || 20}:00 执行，需权限 im:chat.member:delete)`);
    }

    let lastExpiryCheck = 0;
    let lastRemovalDate = '';

    // 构建排除列表：群主 + 手动配置的 excludeOpenIds
    let skipOpenIds = new Set();
    try {
      const msToken = await getTenantToken(feishu.appId, feishu.appSecret);
      const chatInfo = await getChatInfo(msToken, feishu.chatId);
      if (chatInfo.ownerId) {
        skipOpenIds.add(chatInfo.ownerId);
        log('INFO', `群主已排除: ${chatInfo.ownerId} (群「${chatInfo.name}」共 ${chatInfo.userCount} 人)`);
      }
      if (memberCfg.excludeOpenIds && Array.isArray(memberCfg.excludeOpenIds)) {
        for (const id of memberCfg.excludeOpenIds) {
          if (id) skipOpenIds.add(id);
        }
        log('INFO', `手动排除: ${memberCfg.excludeOpenIds.length} 人`);
      }
    } catch (e) {
      log('WARN', `获取群主信息失败: ${e.message}`);
    }

    async function memberLoop() {
      // 启动时立即同步 + 检查到期
      try {
        const msToken = await getTenantToken(feishu.appId, feishu.appSecret);
        const result = await runMemberCheck(msToken, feishu.chatId, {
          expireDays: memberCfg.expireDays || 30,
          remindDaysBefore: memberCfg.remindDaysBefore || [3, 0],
          skipOpenIds,
        }, (msg) => log('INFO', msg));
        lastExpiryCheck = Date.now();
        log('INFO', `成员监控初始化完成 (${result.synced.added}新 + ${result.synced.removed}退 + ${result.reminded}提醒)`);
      } catch (e) {
        log('WARN', `成员监控初始化失败: ${e.message}`);
      }

      while (running) {
        // 每 30 分钟同步成员，每 24h 检查到期（分小段 sleep，方便优雅退出）
        for (let tick = 0; tick < 30 && running; tick++) {
          await new Promise(r => setTimeout(r, 60 * 1000));
        }
        if (!running) break;

        try {
          const msToken = await getTenantToken(feishu.appId, feishu.appSecret);
          const hrsSince = (Date.now() - lastExpiryCheck) / (3600 * 1000);
          const doExpiry = hrsSince >= 23;

          // 到期提醒
          await runMemberCheck(msToken, feishu.chatId, {
            expireDays: memberCfg.expireDays || 30,
            remindDaysBefore: doExpiry ? (memberCfg.remindDaysBefore || [3, 0]) : [],
            skipOpenIds,
          }, (msg) => log('INFO', msg));

          if (doExpiry) lastExpiryCheck = Date.now();

          // 到期移出（每天 20:00 执行一次）
          if (memberCfg.autoRemove !== false) {
            const nowBJ = new Date(Date.now() + 8 * 3600000);
            const todayStr = nowBJ.toISOString().slice(0, 10);
            const currentHour = nowBJ.getHours();
            const removeHour = memberCfg.removeHour || 20;

            if (currentHour === removeHour && todayStr !== lastRemovalDate) {
              log('INFO', `⏰ ${removeHour}:00 到期移出检查...`);
              const rmResult = await runMemberCheck(msToken, feishu.chatId, {
                expireDays: memberCfg.expireDays || 30,
                remindDaysBefore: [],
                autoRemove: true,
                skipOpenIds,
              }, (msg) => log('INFO', msg));
              lastRemovalDate = todayStr;
              log('INFO', `到期移出完成 (${rmResult.synced.added}新 + ${rmResult.synced.removed}退 + ${rmResult.reminded}移出)`);
            }
          }
        } catch (e) {
          log('WARN', `成员监控异常: ${e.message}`);
        }
      }
    }

    memberLoop();
  }

  // 优雅退出
  const shutdown = (sig) => {
    log('INFO', `收到 ${sig}，正在关闭...`);
    running = false;
    releaseLock();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  log('INFO', '守护进程就绪，等待下一次轮询...');
}

run().catch(e => {
  log('FATAL', e.message);
  process.exit(1);
});
