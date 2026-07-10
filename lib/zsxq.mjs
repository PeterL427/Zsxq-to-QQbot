/**
 * 知识星球 API — Cookie 认证方式
 *
 * 纯 Node.js 内置模块，零外部依赖。
 * 复用自原 Zsxq-migrate 项目，独立拷贝不引用 scripts/lib/。
 */

import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';

// ── 工具函数 ──────────────────────────────────────────────────────────────────

/**
 * 通用 HTTP GET（自动跟随重定向）
 */
function request(url, cookieStr) {
  return new Promise((resolve, reject) => {
    const getFn = url.startsWith('https') ? httpsGet : httpGet;
    getFn(url, {
      headers: {
        ...(cookieStr ? { 'Cookie': cookieStr } : {}),
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) qq-bot-forward/1.0',
      },
      timeout: 30000,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return request(res.headers.location, cookieStr).then(resolve).catch(reject);
      }
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(body) }); }
        catch { resolve({ status: res.statusCode, data: body }); }
      });
    }).on('error', reject)
      .on('timeout', () => reject(new Error('HTTP 请求超时 (30s)')));
  });
}

/**
 * 调用 zsxq API
 */
async function api(path, cookie) {
  const { status, data } = await request(`https://api.zsxq.com/v2${path}`, cookie);
  if (status !== 200) {
    throw new Error(`zsxq HTTP ${status}: ${JSON.stringify(data).slice(0, 300)}`);
  }
  const payload = data.resp_data || data;
  if (data.succeeded === false) throw new Error(data.error || 'API 返回失败');
  return payload;
}

// ── 对外接口 ──────────────────────────────────────────────────────────────────

/**
 * 获取星球主题列表（最近 N 条）
 */
export async function getTopics(groupId, cookie, limit = 20) {
  const { topics } = await api(`/groups/${groupId}/topics?count=${limit}`, cookie);
  return topics || [];
}

/**
 * 带重试的 getTopics（API 偶发"内部错误"时自动重试）
 */
export async function getTopicsWithRetry(groupId, cookie, limit = 20, maxRetries = 3) {
  let lastErr;
  for (let i = 0; i <= maxRetries; i++) {
    try {
      return await getTopics(groupId, cookie, limit);
    } catch (e) {
      lastErr = e;
      if (i < maxRetries) await sleep(2000);
    }
  }
  throw lastErr;
}

/**
 * 将 create_time 转为翻页用的 end_time（毫秒减1 + URL 编码）
 * create_time 格式: "2026-07-06T13:46:48.480+0800"
 * 知识星球翻页要求 end_time = 上一页最后一条 create_time 的毫秒减1，避免重复
 */
function toEndTime(createTime) {
  const m = String(createTime).match(/^(.*\.)(\d{1,3})([^.]*)$/);
  if (m) {
    const ms = Math.max(parseInt(m[2], 10) - 1, 0);
    const msStr = String(ms).padStart(3, '0');
    return encodeURIComponent(`${m[1]}${msStr}${m[3]}`);
  }
  return encodeURIComponent(String(createTime));
}

/**
 * 翻页获取主题（每页 20 条，用 end_time 翻页，带单页重试）
 * @param {number} limit 每页条数（上限20）
 * @param {number} maxCount 目标总数，拉够即停（默认无限）
 */
export async function getTopicsAll(groupId, cookie, limit = 20, maxCount = Infinity) {
  const all = [];
  let endTime = '';
  let page = 0;

  while (page < 50) { // 安全上限
    page++;
    let url = `/groups/${groupId}/topics?count=${Math.min(limit, 20)}`;
    if (endTime) url += `&end_time=${endTime}`;

    // 单页重试（API 偶发"内部错误"）
    let topics = null;
    let lastErr;
    for (let r = 0; r < 3; r++) {
      try {
        const res = await api(url, cookie);
        topics = res.topics || [];
        break;
      } catch (e) {
        lastErr = e;
        await sleep(2000);
      }
    }
    if (!topics) throw lastErr;
    if (!topics.length) break;

    all.push(...topics);
    if (all.length >= maxCount) break; // 拉够即停

    endTime = toEndTime(topics[topics.length - 1].create_time);

    await sleep(1000);
  }
  return all;
}

/**
 * 获取单条主题详情
 */
export async function getTopicDetail(topicId, cookie) {
  const data = await api(`/topics/${topicId}`, cookie);
  return data.topic || data;
}

/**
 * 提取纯文本（去 HTML 标签、解码实体）
 */
export function toPlainText(content, maxLen = 2000) {
  if (!content) return '(无内容)';
  let text = content
    .replace(/<e\s+type="hashtag"[^>]*\/>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"');
  text = text.trim().replace(/\n{3,}/g, '\n\n');
  if (text.length > maxLen) text = text.slice(0, maxLen) + '...';
  return text;
}

/**
 * 格式化时间戳
 */
export function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(typeof ts === 'string' ? ts : ts * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 下载图片，返回 Buffer
 */
export async function downloadImage(url, cookie = '', retries = 1) {
  return new Promise((resolve, reject) => {
    const getFn = url.startsWith('https') ? httpsGet : httpGet;
    const req = getFn(url, {
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) qq-bot-forward/1.0',
      },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return downloadImage(res.headers.location, cookie, retries).then(resolve).catch(reject);
      }
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.setTimeout(30000, () => {
      req.destroy(new Error(`下载图片超时 (${url.slice(0,60)}...)`));
    });
  });
}

export function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}
