#!/usr/bin/env node
/**
 * 知识星球 → QQ 群 消息转发
 *
 * 拉取星球最新主题，去重后推送到 QQ 群。
 *
 * 用法:
 *   node index.mjs                          # 增量推送（跳过已推送的）
 *   node index.mjs --dry-run                # 预览，不实际发送
 *   node index.mjs --init                   # 首次初始化（推送最近 N 条，不检查去重）
 *   node index.mjs --limit 10 --init        # 首次初始化，限制 10 条
 *   node index.mjs --once <topicId>         # 推送指定单条主题
 *
 * 前置条件:
 *   1. 配置好 config.json 中的 zsxq.cookie / qq.appid / qq.secret
 *   2. 运行 node get-openid.mjs 获取 qq.groupOpenid 并填入 config.json
 *   3. QQ 群设置中开启「允许机器人主动推送消息」
 */

import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { getTopics, toPlainText, fmtTime, sleep, downloadImage } from './lib/zsxq.mjs';
import { getToken, sendWithRetry, getBotInfo, uploadMedia, sendMediaMessage } from './lib/qqbot.mjs';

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
const { zsxq, qq, push: pushCfg } = C;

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
      console.log(`知识星球 → QQ 群 消息转发

用法:
  node index.mjs                    增量推送
  node index.mjs --dry-run          预览模式
  node index.mjs --init             首次初始化（最近 20 条）
  node index.mjs --init --limit 5   初始化，限制 5 条
  node index.mjs --once <topicId>   推送指定主题

配置: 编辑 config.json
  前置: node get-openid.mjs 获取 groupOpenid`);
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
  if (!qq?.appid || qq.appid === '你的appid') errors.push('config.json → qq.appid 无效');
  if (!qq?.secret || qq.secret === '你的secret') errors.push('config.json → qq.secret 无效');
  if (!qq?.groupOpenid || qq.groupOpenid.length < 10) {
    errors.push('config.json → qq.groupOpenid 未设置，请先运行: node get-openid.mjs');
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
  console.log(`${isDryRun ? '🔍 干跑模式' : '📤 推送模式'} | 星球: ${zsxq.groupId} → QQ群: ${qq.groupOpenid.slice(0, 12)}...`);
  console.log(`${isInit ? '🆕 首次初始化' : '🔄 增量推送'} | 检查最近 ${args.limit} 条`);
  console.log(`${'─'.repeat(50)}\n`);

  // 1. QQ Bot 认证
  console.log('🔑 [1/4] QQ Bot 认证...');
  let token;
  try {
    token = await getToken(qq.appid, qq.secret);
    const info = await getBotInfo(token);
    console.log(`  ✅ Bot: ${info.username} (${info.id})`);
  } catch (e) {
    console.error(`  ❌ 认证失败: ${e.message}`);
    process.exit(1);
  }

  // 2. 处理 --once 单条推送
  if (args.once) {
    console.log(`\n📋 [2/4] 推送指定主题: ${args.once}`);
    const msg = `📄 手动推送\n\n🔗 https://wx.zsxq.com/dweb2/index/topic/${args.once}`;
    if (isDryRun) {
      console.log(`  🔍 预览:\n  ${msg}\n`);
      return;
    }
    const r = await sendWithRetry(token, qq.groupOpenid, msg);
    console.log(r.ok ? `  ✅ msg_id: ${r.msgId}` : `  ❌ ${r.error}`);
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
    topics = await getTopics(zsxq.groupId, zsxq.cookie, args.limit);
    console.log(`  获取到 ${topics.length} 条主题 (API)`);
  } catch (e) {
    console.error(`  ⚠️  API 拉取失败: ${e.message}`);
    if (getTopicsPW) {
      console.log(`  🔄 切换到 Playwright 备选通道...`);
      try {
        topics = await getTopicsPW(zsxq.groupId, zsxq.cookie, args.limit);
        usedFallback = true;
        console.log(`  ✅ Playwright 获取到 ${topics.length} 条主题`);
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
      console.log(`  [${i + 1}/${newTopics.length}] 🔍 ${tid}`);
      const preview = msg.length > 150 ? msg.slice(0, 150) + '...' : msg;
      console.log(`  ${preview}\n`);
      success++;
      continue;
    }

    process.stdout.write(`  [${i + 1}/${newTopics.length}] 📤 ${tid}... `);

    const result = await sendWithRetry(token, qq.groupOpenid, msg, {
      maxRetries: 3,
      baseDelay: 3000,
    });

    if (result.ok) {
      console.log(`✅ msg_id: ${result.msgId}`);
      pushed[tid] = { time: now, msgId: result.msgId };
      success++;

      // 发送图片
      const images = t.talk?.images || [];
      if (images.length > 0) {
        for (let j = 0; j < images.length; j++) {
          const img = images[j];
          const imgUrl = img.original?.url || img.large?.url || img.url;
          if (!imgUrl) continue;

          try {
            process.stdout.write(`    🖼️ 图片 ${j + 1}/${images.length}... `);
            const imgData = await downloadImage(imgUrl, zsxq.cookie);
            const upResult = await uploadMedia(token, qq.groupOpenid, imgData, `img_${Date.now()}.png`);
            if (upResult.ok) {
              const sendResult = await sendMediaMessage(token, qq.groupOpenid, upResult.file_info);
              if (sendResult.ok) {
                console.log(`✅ msg_id: ${sendResult.msgId}`);
              } else {
                console.log(`⚠️ 发送失败: ${sendResult.error}`);
              }
            } else {
              console.log(`⚠️ 上传失败: ${upResult.error}`);
            }
          } catch (e) {
            console.log(`⚠️ 图片异常: ${e.message}`);
          }

          if (j < images.length - 1) await sleep(2000);
        }
      }
    } else {
      console.log(`❌ ${result.error}`);
      fail++;
    }

    // 每条处理完立刻存盘，避免中断丢记录
    if (!isDryRun) savePushed(pushed);

    // 间隔控制（QQ 单群 ~20 qpm）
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
