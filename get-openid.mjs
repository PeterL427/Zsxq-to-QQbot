#!/usr/bin/env node
/**
 * 获取 QQ 群的 group_openid
 *
 * QQ Bot v2 API 需要 group_openid（非数字群号）才能发消息到群。
 * REST API 无法直接查询，只能通过 WebSocket 事件获取。
 *
 * 用法:
 *   node get-openid.mjs
 *
 * 步骤:
 *   1. 运行此脚本 → 启动 WebSocket 连接
 *   2. 在目标 QQ 群里 @机器人 随便发一条消息
 *   3. 脚本自动捕获 group_openid，写入 config.json
 *   4. 自动发送一条测试消息验证
 *
 * 依赖: npm install ws
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getToken, sendMessage } from './lib/qqbot.mjs';

const ROOT = import.meta.dirname;
const CONFIG_PATH = join(ROOT, 'config.json');
const C = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
const { qq } = C;

// 动态 import ws
let WebSocket;
try {
  WebSocket = (await import('ws')).WebSocket;
} catch {
  console.error('❌ 缺少 ws 依赖，请运行: npm install');
  process.exit(1);
}

async function main() {
  console.log('🔑 获取 access_token...');
  const token = await getToken(qq.appid, qq.secret);
  console.log('  ✅ Token 就绪\n');

  console.log('🔌 连接 WebSocket 网关...');
  console.log('   📌 请在目标 QQ 群里 @机器人 发一条消息\n');

  let resolved = false;

  const ws = new WebSocket('wss://api.sgroup.qq.com/websocket', {
    headers: { 'Authorization': `QQBot ${token}` },
  });

  ws.on('open', () => {
    console.log('  ✅ WebSocket 已连接，等待群消息事件...\n');
  });

  ws.on('message', async (raw) => {
    try {
      const payload = JSON.parse(raw.toString());

      // OP 10 = Hello（发送 Identify 认证）
      if (payload.op === 10) {
        ws.send(JSON.stringify({
          op: 2,
          d: {
            token: `QQBot ${token}`,
            intents: (1 << 0) | (1 << 1) | (1 << 9) | (1 << 10) | (1 << 12) | (1 << 25) | (1 << 26) | (1 << 27),
            shard: [0, 1],
            properties: {},
          },
        }));
        return;
      }

      // OP 11 = Heartbeat ACK
      if (payload.op === 11) return;

      // OP 0 = Dispatch 事件
      if (payload.op === 0 && payload.t) {
        const event = payload.t;
        const data = payload.d || {};

        // GROUP_AT_MESSAGE_CREATE / GROUP_MESSAGE_CREATE / C2C_MESSAGE_CREATE
        if (event === 'GROUP_AT_MESSAGE_CREATE' || event === 'GROUP_MESSAGE_CREATE') {
          if (resolved) return;
          resolved = true;

          const groupOpenid = data.group_openid || data.group_id;
          console.log(`🎯 捕获到 group_openid: ${groupOpenid}`);
          console.log(`   来源事件: ${event}`);
          console.log(`   消息内容: ${(data.content || '').slice(0, 50)}`);

          // 写入 config.json
          C.qq.groupOpenid = groupOpenid;
          writeFileSync(CONFIG_PATH, JSON.stringify(C, null, 2));
          console.log('   ✅ 已写入 config.json');

          // 发送测试消息
          console.log('\n📤 发送测试消息...');
          const result = await sendMessage(token, groupOpenid, '🤖 QQ Bot 连接成功！消息转发服务已就绪。');
          if (result.ok) {
            console.log(`   ✅ 测试消息发送成功！msg_id: ${result.msgId}`);
          } else {
            console.log(`   ❌ 测试消息发送失败: ${result.error}`);
            console.log('   请检查:');
            console.log('     1. 机器人是否已加入该群');
            console.log('     2. 群设置 → 群机器人 → 允许主动推送');
          }

          ws.close();
          process.exit(0);
        }
      }
    } catch (e) {
      // 忽略非 JSON 消息
    }
  });

  ws.on('error', (e) => {
    console.error(`  ❌ WebSocket 错误: ${e.message}`);
    process.exit(1);
  });

  ws.on('close', (code) => {
    if (!resolved) {
      console.log(`\n  ⚠️ WebSocket 已关闭 (code: ${code})`);
      console.log('  没有捕获到群消息事件，请重试。');
      process.exit(1);
    }
  });

  // 超时退出（5 分钟）
  setTimeout(() => {
    if (!resolved) {
      console.log('\n  ⏰ 超时 (5 分钟)，未收到群消息。');
      console.log('  请确认:');
      console.log('    - 机器人已加入目标 QQ 群');
      console.log('    - 在群里 @机器人 发送了消息');
      ws.close();
      process.exit(1);
    }
  }, 5 * 60 * 1000);
}

main().catch(e => {
  console.error(`❌ ${e.message}`);
  process.exit(1);
});
