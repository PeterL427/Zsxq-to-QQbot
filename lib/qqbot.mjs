/**
 * QQ Bot API 封装
 *
 * - access_token 文件缓存，过期自动续期
 * - 群消息发送 + 指数退避重试
 * - 频控 429 自动等待
 *
 * 纯 Node.js 内置模块，零外部依赖。
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CACHE_FILE = join(import.meta.dirname, '..', '.qq-token-cache.json');

// ── Token 管理 ────────────────────────────────────────────────────────────────

/**
 * 获取 access_token（带文件缓存，过期自动续期）
 */
export async function getToken(appid, secret) {
  // 1. 读缓存
  let cache = {};
  try { cache = JSON.parse(readFileSync(CACHE_FILE, 'utf-8')); } catch { /* 无缓存 */ }

  // 2. 缓存有效（提前 5 分钟续期）
  if (cache.token && cache.expiresAt && Date.now() < cache.expiresAt - 5 * 60 * 1000) {
    return cache.token;
  }

  // 3. 向 QQ 开放平台获取新 token
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  let resp;
  try {
    resp = await fetch('https://bots.qq.com/app/getAppAccessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: appid, clientSecret: secret }),
      signal: ctrl.signal,
    });
  } finally { clearTimeout(t); }
  const data = await resp.json();

  if (!data.access_token) {
    throw new Error(`获取 access_token 失败: ${JSON.stringify(data)}`);
  }

  // 4. 写缓存（QQ token 有效期约 2 小时）
  const token = data.access_token;
  const ttl = (data.expires_in || 7200) * 1000;
  writeFileSync(CACHE_FILE, JSON.stringify({
    token,
    expiresAt: Date.now() + ttl,
    updated: new Date().toISOString(),
  }, null, 2));

  return token;
}

// ── 消息发送 ──────────────────────────────────────────────────────────────────

/**
 * 向群聊发送文本消息
 *
 * 注意：groupOpenid ≠ 数字群号！
 * 通过 WebSocket 事件获取，或运行 get-openid.mjs。
 */
export async function sendMessage(accessToken, groupOpenid, content) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const resp = await fetch(`https://api.sgroup.qq.com/v2/groups/${groupOpenid}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `QQBot ${accessToken}`,
      },
      body: JSON.stringify({ content, msg_type: 0 }),
      signal: ctrl.signal,
    });

    const data = await resp.json();

    if (resp.status === 200 && data.id) {
      return { ok: true, msgId: data.id };
    }

    return {
      ok: false,
      error: data.message || data.msg || JSON.stringify(data),
      code: data.code || resp.status,
    };
  } finally {
    clearTimeout(t);
  }
}

/**
 * 带重试的发送（指数退避 + 频控识别）
 */
export async function sendWithRetry(accessToken, groupOpenid, content, opts = {}) {
  const { maxRetries = 3, baseDelay = 3000 } = opts;

  for (let i = 0; i <= maxRetries; i++) {
    const result = await sendMessage(accessToken, groupOpenid, content);

    if (result.ok) return result;

    // 判断是否可重试的错误
    const retryable = result.code === 429
      || result.code === 11255
      || String(result.error).includes('频控')
      || String(result.error).includes('22009');

    if (retryable && i < maxRetries) {
      const wait = baseDelay * Math.pow(2, i);
      console.log(`  ⏳ 频控/限流，${(wait / 1000).toFixed(0)}s 后重试 (${i + 1}/${maxRetries})...`);
      await new Promise(r => setTimeout(r, wait));
      continue;
    }

    return result; // 不可重试或重试耗尽
  }
}

// ── 辅助 ──────────────────────────────────────────────────────────────────────

/**
 * 获取 Bot 自身信息（验证凭证是否有效）
 */
export async function getBotInfo(accessToken) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10000);
  try {
    const resp = await fetch('https://api.sgroup.qq.com/users/@me', {
      headers: { 'Authorization': `QQBot ${accessToken}` },
      signal: ctrl.signal,
    });
    return resp.json();
  } finally {
    clearTimeout(t);
  }
}

// ── 图片上传 + 富媒体发送 ─────────────────────────────────────────────────────

/**
 * 上传文件到 QQ 群（图片等）
 * 使用 JSON base64 方式，更可靠
 * 返回 { ok, file_uuid, file_info } 或 { ok: false, error }
 */
export async function uploadMedia(accessToken, groupOpenid, fileData, fileName) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const resp = await fetch(`https://api.sgroup.qq.com/v2/groups/${groupOpenid}/files`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `QQBot ${accessToken}`,
      },
      body: JSON.stringify({
        file_type: 1,
        file_data: fileData.toString('base64'),
        srv_send_msg: false,
      }),
      signal: controller.signal,
    });

    const data = await resp.json();

    if (resp.ok && data.file_uuid) {
      return { ok: true, file_uuid: data.file_uuid, file_info: data.file_info };
    }
    return { ok: false, error: data.message || data.msg || JSON.stringify(data) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 发送富媒体消息（msg_type: 7，图片/视频等）
 */
export async function sendMediaMessage(accessToken, groupOpenid, fileInfo) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const resp = await fetch(`https://api.sgroup.qq.com/v2/groups/${groupOpenid}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `QQBot ${accessToken}`,
      },
      body: JSON.stringify({
        msg_type: 7,
        media: { file_info: fileInfo },
        msg_seq: 1,
      }),
      signal: controller.signal,
    });

    const data = await resp.json();

    if (resp.ok && data.id) {
      return { ok: true, msgId: data.id };
    }
    return {
      ok: false,
      error: data.message || data.msg || JSON.stringify(data),
      code: data.code,
    };
  } finally {
    clearTimeout(timer);
  }
}
