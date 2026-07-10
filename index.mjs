#!/usr/bin/env node
/**
 * 知识星球 → QQ 群 / 飞书群 消息转发
 *
 * 拉取星球最新主题，去重后推送到 QQ 群和/或飞书群。
 * QQ 和飞书均为可选发送端，至少启用一个。
 *
 * 用法:
 *   node index.mjs                          # 增量推送（跳过已推送的）
 *   node index.mjs --dry-run                # 预览，不实际发送
 *   node index.mjs --init                   # 首次初始化（推送最近 N 条，不检查去重）
 *   node index.mjs --init --limit 100       # 初始化，限制 100 条
 *   node index.mjs --once <topicId>         # 推送指定单条主题
 *
 * 前置条件:
 *   1. 配置好 config.json 中的 zsxq.cookie / zsxq.groupId
 *   2. 至少配置一个发送端：qq（appid/secret/groupOpenid）或 feishu（appId/appSecret/chatId）
 */

import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { getTopics, getTopicsAll, getTopicsWithRetry, toPlainText, fmtTime, sleep, downloadImage } from './lib/zsxq.mjs';
import { getToken, sendWithRetry, getBotInfo, uploadMedia, sendMediaMessage } from './lib/qqbot.mjs';
import { getTenantToken, sendTextWithRetry, sendImageWithRetry, uploadImageWithRetry } from './lib/feishu.mjs';

// ── 路径 ──────────────────────────────────────────────────────────────────────

const ROOT = import.meta.dirname;
const CONFIG_PATH = join(ROOT, 'config.json');
const PUSHED_PATH = join(ROOT, 'pushed.json');

// ── 配置 ──────────────────────────────────────────────────────────────────────

function loadConfig() {
  const raw = readFileSync(CONFIG_PATH, 'utf-8');
  return JSON.parse(raw);
}

function loadPushed() {
  try { return JSON.parse(readFileSync(PUSHED_PATH, 'utf-8')); }
  catch { return {}; }
}

function savePushed(record) {
  const tmp = PUSHED_PATH + '.tmp';
  writeFileSync(tmp, JSON.stringify(record, null, 2));
  renameSync(tmp, PUSHED_PATH);
}

const C = loadConfig();
const { zsxq, qq, feishu, push: pushCfg } = C;

// 飞书端启用判断（chatId 配了就算启用意图，三要素齐全由 validate 校验）
const feishuEnabled = !!(feishu && feishu.chatId);
// QQ 端启用判断（appid/secret/groupOpenid 三要素齐全才启用，可全空=只用飞书）
const qqEnabled = !!(qq && qq.appid && qq.secret && qq.groupOpenid && qq.groupOpenid.length >= 10);

// ── 参数 ──────────────────────────────────────────────────────────────────────

function parseArgs() {
  const a = process.argv.slice(2);
  const args = { init: false, dryRun: false, limit: pushCfg.checkLimit || 30, once: null };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--init')    args.init = true;
    if (a[i] === '--dry-run') args.dryRun = true;
    if (a[i] === '--limit')   args.limit = parseInt(a[++i], 10);
    if (a[i] === '--once')    args.once = a[++i];
    if (a[i] === '--help' || a[i] === '-h') {
      console.log(`知识星球 → QQ 群 / 飞书群 消息转发

用法:
  node index.mjs                    增量推送
  node index.mjs --dry-run          预览模式
  node index.mjs --init             首次初始化（最近 20 条）
  node index.mjs --init --limit 5   初始化，限制 5 条
  node index.mjs --once <topicId>   推送指定主题

配置: 编辑 config.json
  QQ 端: node get-openid.mjs 获取 groupOpenid
  飞书端: 配置 feishu.appId/appSecret/chatId（应用机器人）`);
      process.exit(0);
    }
  }
  return args;
}

const args = parseArgs();

// ── 校验 ──────────────────────────────────────────────────────────────────────

function validate() {
  const errors = [];
  if (!zsxq?.cookie || zsxq.cookie.length < 20) errors.push('config.json → zsxq.cookie 无效');
  if (!zsxq?.groupId || zsxq.groupId.length < 6) errors.push('config.json → zsxq.groupId 无效');
  // QQ 端可选：appid/secret/groupOpenid 要么全配、要么全空（留空=只用飞书）
  const hasQqAppid = !!(qq?.appid && qq.appid !== '你的appid');
  const hasQqSecret = !!(qq?.secret && qq.secret !== '你的secret');
  const hasQqGroup = !!(qq?.groupOpenid && qq.groupOpenid.length >= 10);
  const qqCount = [hasQqAppid, hasQqSecret, hasQqGroup].filter(Boolean).length;
  if (qqCount > 0 && qqCount < 3) {
    errors.push('config.json → qq 三要素（appid/secret/groupOpenid）必须同时配置或同时留空');
  }
  if (!feishuEnabled && qqCount === 0) {
    errors.push('config.json → QQ 和飞书均未启用，至少配置一个发送端');
  }
  // 飞书端校验（仅启用时）
  if (feishuEnabled) {
    if (!feishu.chatId.startsWith('oc_')) {
      errors.push('config.json → feishu.chatId 无效（应以 oc_ 开头）');
    }
    if (!feishu.appId) errors.push('config.json → feishu.appId 必填（应用机器人发消息必需）');
    if (!feishu.appSecret) errors.push('config.json → feishu.appSecret 必填（应用机器人发消息必需）');
  }
  if (errors.length) {
    console.error('❌ 配置错误:\n  ' + errors.join('\n  '));
    process.exit(1);
  }
}

validate();

// ── 消息格式化 ───────────────────────────────────────────────────────────────

function formatMessage(topic) {
  return toPlainText(topic.talk?.text || topic.content || '', 1800) || '(无内容)';
}

// ── 主流程 ────────────────────────────────────────────────────────────────────

async function main() {
  const isDryRun = args.dryRun;
  const isInit = args.init;

  console.log(`${'─'.repeat(50)}`);
  console.log(`${isDryRun ? '🔍 干跑模式' : '📤 推送模式'} | 星球: ${zsxq.groupId}`);
  if (qqEnabled) console.log(`  + QQ群: ${qq.groupOpenid.slice(0, 12)}...`);
  if (feishuEnabled) console.log(`  + 飞书群(应用机器人)`);
  console.log(`${isInit ? '🆕 首次初始化' : '🔄 增量推送'} | 检查最近 ${args.limit} 条`);
  console.log(`${'─'.repeat(50)}\n`);

  // 1. QQ Bot 认证（可选）
  let token = null;
  if (qqEnabled) {
    console.log('🔑 [1/4] QQ Bot 认证...');
    try {
      token = await getToken(qq.appid, qq.secret);
      const info = await getBotInfo(token);
      console.log(`  ✅ Bot: ${info.username} (${info.id})`);
    } catch (e) {
      console.error(`  ⚠️  QQ 认证失败（QQ端将跳过）: ${e.message}`);
    }
  } else {
    console.log('ℹ️  QQ 端未启用（跳过认证）');
  }

  // 1b. 飞书认证（应用机器人发消息需要 tenant_token）
  let feishuToken = null;
  if (feishuEnabled) {
    try {
      feishuToken = await getTenantToken(feishu.appId, feishu.appSecret);
      console.log('  ✅ 飞书 tenant_token 就绪');
    } catch (e) {
      console.error(`  ⚠️  飞书 tenant_token 获取失败（飞书端将无法发送）: ${e.message}`);
    }
  }

  // 2. 处理 --once 单条推送
  if (args.once) {
    console.log(`\n📋 [2/4] 推送指定主题: ${args.once}`);
    const msg = `📄 手动推送\n\n🔗 https://wx.zsxq.com/dweb2/index/topic/${args.once}`;
    if (isDryRun) {
      console.log(`  🔍 预览:\n  ${msg}\n`);
      return;
    }
    if (qqEnabled && token) {
      const r = await sendWithRetry(token, qq.groupOpenid, msg);
      console.log(r.ok ? `  ✅ QQ msg_id: ${r.msgId}` : `  ❌ QQ: ${r.error}`);
    }
    if (feishuEnabled && feishuToken) {
      const fr = await sendTextWithRetry(feishuToken, feishu.chatId, msg, { maxRetries: 3, baseDelay: 3000 });
      console.log(fr.ok ? `  ✅ 飞书文字` : `  ❌ 飞书: ${fr.error}`);
    }
    return;
  }

  // 3. 加载 Playwright 备选通道（可选，不阻塞启动）
  let getTopicsPW = null;
  try {
    const pwMod = await import('./lib/zsxq-pw.mjs');
    getTopicsPW = pwMod.getTopicsPW;
    console.log('  ℹ️  Playwright 备选通道已就绪');
  } catch {
    // playwright 未安装或不可用，不影响主流程
  }

  // 4. 拉取主题
  console.log('\n📋 [2/4] 拉取主题列表...');
  let topics;
  let usedFallback = false;
  try {
    if (args.limit > 20) {
      console.log(`  limit=${args.limit} > 20，使用翻页拉取（每页20条，拉够即停）...`);
      topics = await getTopicsAll(zsxq.groupId, zsxq.cookie, 20, args.limit);
    } else {
      topics = await getTopicsWithRetry(zsxq.groupId, zsxq.cookie, args.limit);
    }
    console.log(`  获取到 ${topics.length} 条主题 (API)`);
  } catch (e) {
    console.error(`  ⚠️  API 拉取失败: ${e.message}`);
    if (getTopicsPW) {
      console.log(`  🔄 切换到 Playwright 备选通道...`);
      try {
        // Playwright 通道单页上限 20，limit>20 时只拉前 20 条
        topics = await getTopicsPW(zsxq.groupId, zsxq.cookie, Math.min(args.limit, 20));
        usedFallback = true;
        console.log(`  ✅ Playwright 获取到 ${topics.length} 条主题${args.limit > 20 ? '（Playwright 单页上限20，建议修复 API 通道）' : ''}`);
      } catch (pwErr) {
        console.error(`  ❌ Playwright 也失败了: ${pwErr.message}`);
        console.error(`  cookie 可能过期，请从浏览器重新获取或运行: node scripts/publish-pw.mjs --login`);
        process.exit(1);
      }
    } else {
      console.error(`  ❌ 无 Playwright 备选通道（npm install playwright && npx playwright install chromium）`);
      console.error(`  cookie 可能过期，请从浏览器重新获取`);
      process.exit(1);
    }
  }

  if (!topics.length) {
    console.log('  没有主题，退出。');
    return;
  }

  // 4. 去重
  console.log('\n📋 [3/4] 去重过滤...');
  const pushed = loadPushed();
  const pushedSet = new Set(Object.keys(pushed));
  // API 返回从新到旧，反转后按原始发布时间正序推送（先发的先推）
  const newTopics = (isInit
    ? topics.slice(0, args.limit)
    : topics.filter(t => !pushedSet.has(String(t.topic_id)))).reverse();

  if (!newTopics.length) {
    console.log('  ✅ 全部已推送，无需操作。');
    return;
  }
  console.log(`  待推送: ${newTopics.length} 条（已推送: ${pushedSet.size} 条）`);

  // 5. 推送
  console.log(`\n📤 [4/4] 推送中...\n`);

  let success = 0, fail = 0;
  const now = new Date(new Date().getTime() + 8 * 3600000).toISOString().replace('Z', '+08:00');

  for (let i = 0; i < newTopics.length; i++) {
    const t = newTopics[i];
    const tid = String(t.topic_id);
    const msg = formatMessage(t);

    if (isDryRun) {
      console.log(`  [${i + 1}/${newTopics.length}] 🔍 ${tid}${qqEnabled ? ' (QQ预览)' : ''}${feishuEnabled ? ' (飞书预览)' : ''}`);
      const preview = msg.length > 150 ? msg.slice(0, 150) + '...' : msg;
      console.log(`  ${preview}\n`);
      success++;
      continue;
    }

    console.log(`  [${i + 1}/${newTopics.length}] 📤 ${tid}`);

    let qqTextOk = false;
    let anyOk = false;

    // QQ 文字（可选）
    if (qqEnabled && token) {
      const result = await sendWithRetry(token, qq.groupOpenid, msg, { maxRetries: 3, baseDelay: 3000 });
      console.log(`    QQ 文字: ${result.ok ? '✅ msg_id: ' + result.msgId : '❌ ' + result.error}`);
      if (result.ok) { qqTextOk = true; anyOk = true; }
    }

    // 飞书文字（独立，不依赖 QQ）
    if (feishuEnabled && feishuToken) {
      const fsResult = await sendTextWithRetry(feishuToken, feishu.chatId, msg, { maxRetries: 3, baseDelay: 3000 });
      console.log(`    飞书文字: ${fsResult.ok ? '✅' : '⚠️ ' + fsResult.error}`);
      if (fsResult.ok) anyOk = true;
    }

    // 图片（QQ + 飞书，复用同一份 imgData）
    const images = t.talk?.images || [];
    if (images.length > 0) {
      for (let j = 0; j < images.length; j++) {
        const img = images[j];
        const imgUrl = img.original?.url || img.large?.url || img.url;
        if (!imgUrl) continue;

        try {
          const imgData = await downloadImage(imgUrl, zsxq.cookie);

          // QQ 图片（需 QQ 文字成功）
          if (qqEnabled && qqTextOk) {
            const upResult = await uploadMedia(token, qq.groupOpenid, imgData, `img_${Date.now()}.png`);
            if (upResult.ok) {
              const sendResult = await sendMediaMessage(token, qq.groupOpenid, upResult.file_info);
              console.log(`    🖼️ [${j + 1}/${images.length}] QQ: ${sendResult.ok ? '✅' : '⚠️ ' + sendResult.error}`);
            } else {
              console.log(`    🖼️ [${j + 1}/${images.length}] QQ: ⚠️ ${upResult.error}`);
            }
          }

          // 飞书图片
          if (feishuEnabled && feishuToken) {
            const fsUp = await uploadImageWithRetry(feishuToken, imgData, `img_${Date.now()}.png`);
            const fsSend = await sendImageWithRetry(feishuToken, feishu.chatId, fsUp.imageKey, { maxRetries: 3, baseDelay: 3000 });
            console.log(`    🖼️ [${j + 1}/${images.length}] 飞书: ${fsSend.ok ? '✅' : '⚠️ ' + fsSend.error}`);
          }
        } catch (e) {
          console.log(`    🖼️ [${j + 1}/${images.length}] ⚠️ 图片异常: ${e.message}`);
        }

        if (j < images.length - 1) await sleep(2000);
      }
    }

    if (anyOk) {
      pushed[tid] = { time: now, msgId: 'ok' };
      success++;
    } else {
      fail++;
    }

    // 每条处理完立刻存盘，避免中断丢记录
    if (!isDryRun) savePushed(pushed);

    // 间隔控制
    if (i < newTopics.length - 1) {
      await sleep(pushCfg.sendDelayMs || 3500);
    }
  }

  // 6. 汇总
  console.log(`\n${'─'.repeat(40)}`);
  console.log(`📊 成功: ${success}  |  失败: ${fail}  |  累计: ${Object.keys(pushed).length}`);
  if (isDryRun) console.log('⚠️  干跑模式，未实际发送');
  console.log('');
}

main().catch(e => {
  console.error(`\n❌ 致命错误: ${e.message}`);
  process.exit(1);
});
