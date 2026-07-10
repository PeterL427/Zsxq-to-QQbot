/**
 * 飞书应用机器人 API 封装
 *
 * - 企业自建应用 + 机器人能力，通过 chat_id 向指定群发送消息
 * - tenant_access_token 文件缓存，过期自动续期
 * - 文本 / 图片消息发送 + 指数退避重试
 * - 图片上传 multipart 手动构造，零外部依赖
 *
 * 纯 Node.js 内置模块，零外部依赖。
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CACHE_FILE = join(import.meta.dirname, '..', '.feishu-token-cache.json');

// ── tenant_access_token 管理 ──────────────────────────────────────────────────

/**
 * 获取 tenant_access_token（带文件缓存，提前 5 分钟续期）
 *
 * 飞书应用机器人所有接口（发消息、上传图片）都用它认证。
 */
export async function getTenantToken(appId, appSecret) {
  // 1. 读缓存（校验 appId 一致，换应用则缓存失效）
  let cache = {};
  try { cache = JSON.parse(readFileSync(CACHE_FILE, 'utf-8')); } catch { /* 无缓存 */ }

  // 2. 缓存有效（提前 5 分钟续期，且 appId 必须一致）
  if (cache.appId === appId && cache.token && cache.expiresAt && Date.now() < cache.expiresAt - 5 * 60 * 1000) {
    return cache.token;
  }

  // 3. 申请新 token
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  let resp;
  try {
    resp = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      signal: ctrl.signal,
    });
  } finally { clearTimeout(t); }

  const data = await resp.json();

  if (data.code !== 0 || !data.tenant_access_token) {
    throw new Error(`获取 tenant_access_token 失败: ${JSON.stringify(data)}`);
  }

  const token = data.tenant_access_token;
  const ttl = (data.expire || 7200) * 1000;
  writeFileSync(CACHE_FILE, JSON.stringify({
    appId,
    token,
    expiresAt: Date.now() + ttl,
    updated: new Date().toISOString(),
  }, null, 2));

  return token;
}

// ── 图片上传 ──────────────────────────────────────────────────────────────────

/**
 * 上传图片到飞书开放平台，换取 image_key
 *
 * 使用飞书 im/v1/images 接口，multipart/form-data 手动构造（避免引入 form-data 依赖）。
 *
 * @param {string} tenantToken 企业自建应用 tenant_access_token
 * @param {Buffer} imgBuffer 图片二进制
 * @param {string} fileName 文件名（仅用于 multipart 字段，无实际意义）
 * @returns {Promise<{ok:true,imageKey:string} | {ok:false,error:string}>}
 */
export async function uploadImage(tenantToken, imgBuffer, fileName = 'img.png') {
  const boundary = '----qqbotforward' + Math.random().toString(16).slice(2);

  const parts = [];
  // image_type=message
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="image_type"\r\n\r\nmessage\r\n`
  ));
  // image file
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`
  ));
  parts.push(imgBuffer);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  const body = Buffer.concat(parts);

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 60000);
  try {
    const resp = await fetch('https://open.feishu.cn/open-apis/im/v1/images', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${tenantToken}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      body,
      signal: ctrl.signal,
    });

    const data = await resp.json();

    if (data.code === 0 && data.data?.image_key) {
      return { ok: true, imageKey: data.data.image_key };
    }
    return { ok: false, error: data.msg || JSON.stringify(data), code: data.code };
  } finally {
    clearTimeout(t);
  }
}

// ── 消息发送（应用机器人 /im/v1/messages）─────────────────────────────────────

/**
 * 通用消息发送
 *
 * POST /open-apis/im/v1/messages?receive_id_type=chat_id
 * 成功: { code: 0, msg: "success", data: { message_id: "om_xxx" } }
 *
 * @param {string} tenantToken tenant_access_token
 * @param {string} chatId 群会话 ID（oc_ 开头）
 * @param {string} msgType text / image / post 等
 * @param {object} contentObj 消息内容对象（会被 JSON.stringify 转成字符串放进 content）
 */
async function postMessage(tenantToken, chatId, msgType, contentObj) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const resp = await fetch('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${tenantToken}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        receive_id: chatId,
        msg_type: msgType,
        // 飞书要求 content 是 JSON 字符串，不是对象
        content: JSON.stringify(contentObj),
      }),
      signal: ctrl.signal,
    });

    const data = await resp.json();

    if (data.code === 0) {
      return { ok: true, msgId: data.data?.message_id };
    }
    return {
      ok: false,
      error: data.msg || JSON.stringify(data),
      code: data.code,
    };
  } finally {
    clearTimeout(t);
  }
}

/**
 * 发送纯文本消息
 */
export async function sendText(tenantToken, chatId, text) {
  return postMessage(tenantToken, chatId, 'text', { text });
}

/**
 * 发送图片消息（需先 uploadImage 拿到 imageKey）
 */
export async function sendImage(tenantToken, chatId, imageKey) {
  return postMessage(tenantToken, chatId, 'image', { image_key: imageKey });
}

// ── 带重试的发送 ──────────────────────────────────────────────────────────────

/** 判断是否可重试（频控/网络类错误）*/
function isRetryable(result) {
  if (!result) return false;
  // 飞书应用机器人频控错误码：11233/11234 等，或文本提示
  return result.code === 429
    || result.code === 11233
    || result.code === 11234
    || String(result.error).includes('频控')
    || String(result.error).includes('频率')
    || String(result.error).includes('rate');
}

/**
 * 通用重试包装（指数退避）
 */
async function withRetry(fn, opts = {}) {
  const { maxRetries = 3, baseDelay = 3000 } = opts;
  for (let i = 0; i <= maxRetries; i++) {
    const result = await fn();
    if (result.ok) return result;
    if (isRetryable(result) && i < maxRetries) {
      const wait = baseDelay * Math.pow(2, i);
      console.log(`  ⏳ 飞书限流，${(wait / 1000).toFixed(0)}s 后重试 (${i + 1}/${maxRetries})...`);
      await new Promise(r => setTimeout(r, wait));
      continue;
    }
    return result;
  }
}

/** 发送文本（带重试）*/
export async function sendTextWithRetry(tenantToken, chatId, text, opts) {
  return withRetry(() => sendText(tenantToken, chatId, text), opts);
}

/** 发送图片（带重试）*/
export async function sendImageWithRetry(tenantToken, chatId, imageKey, opts) {
  return withRetry(() => sendImage(tenantToken, chatId, imageKey), opts);
}

/**
 * 上传图片（带重试，仅对网络类错误重试，业务错误码不重试）
 * 失败抛异常，由上层 catch 记日志。
 */
export async function uploadImageWithRetry(tenantToken, imgBuffer, fileName, opts = {}) {
  const { maxRetries = 2, baseDelay = 3000 } = opts;
  let lastErr;
  for (let i = 0; i <= maxRetries; i++) {
    try {
      const r = await uploadImage(tenantToken, imgBuffer, fileName);
      if (r.ok) return r;
      // 业务错误码（如权限不足、图片格式错误）不重试
      lastErr = new Error(r.error);
      if (!isRetryable(r)) break;
    } catch (e) {
      lastErr = e;
    }
    if (i < maxRetries) {
      const wait = baseDelay * Math.pow(2, i);
      await new Promise(r => setTimeout(r, wait));
    }
  }
  throw lastErr;
}
