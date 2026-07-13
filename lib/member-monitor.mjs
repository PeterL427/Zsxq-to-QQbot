/**
 * 飞书群成员到期监控
 *
 * - 定期拉取群成员列表，自动发现新成员并记录加入时间
 * - 已退出成员自动清理记录
 * - 到期前（第 27 天）和到期当天（第 30 天）@提醒
 * - 到期当天 20:00 自动移出群聊
 * - 数据持久化到 members.json
 *
 * 纯 Node.js 内置模块，零外部依赖。
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const MEMBERS_PATH = join(ROOT, 'members.json');

// ── 获取群信息 ──────────────────────────────────────────────────────────────

/**
 * 获取群信息（含群主 open_id）
 * GET /open-apis/im/v1/chats/{chat_id}
 */
export async function getChatInfo(tenantToken, chatId) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  let resp;
  try {
    resp = await fetch(`https://open.feishu.cn/open-apis/im/v1/chats/${chatId}`, {
      headers: { 'Authorization': `Bearer ${tenantToken}` },
      signal: ctrl.signal,
    });
  } finally { clearTimeout(t); }

  const data = await resp.json();
  if (data.code !== 0) {
    throw new Error(`获取群信息失败: ${data.msg || JSON.stringify(data)}`);
  }
  return {
    ownerId: data.data?.owner_id || null,
    name: data.data?.name || '',
    userCount: data.data?.user_count || '0',
  };
}

// ── 获取群成员列表（分页拉全） ────────────────────────────────────────────────

/**
 * 获取群内所有成员（自动翻页）
 * @param {string} tenantToken
 * @param {string} chatId
 * @returns {Promise<Array<{openId:string, name:string}>>}
 */
export async function getAllMembers(tenantToken, chatId) {
  const members = [];
  let pageToken = null;

  while (true) {
    const url = new URL(`https://open.feishu.cn/open-apis/im/v1/chats/${chatId}/members`);
    url.searchParams.set('member_id_type', 'open_id');
    url.searchParams.set('page_size', '100');
    if (pageToken) url.searchParams.set('page_token', pageToken);

    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 20000);
    let resp;
    try {
      resp = await fetch(url.toString(), {
        headers: { 'Authorization': `Bearer ${tenantToken}` },
        signal: ctrl.signal,
      });
    } finally { clearTimeout(t); }

    const data = await resp.json();

    if (data.code !== 0) {
      throw new Error(`获取群成员失败: ${data.msg || JSON.stringify(data)}`);
    }

    const items = data.data?.items || [];
    for (const item of items) {
      if (item.member_id_type === 'open_id' && item.member_id) {
        members.push({
          openId: item.member_id,
          name: item.name || item.member_id,
        });
      }
    }

    if (!data.data?.has_more) break;
    pageToken = data.data?.page_token;
  }

  return members;
}

// ── 持久化 ─────────────────────────────────────────────────────────────────

export function loadMembers() {
  try { return JSON.parse(readFileSync(MEMBERS_PATH, 'utf-8')); }
  catch { return {}; }
}

export function saveMembers(data) {
  writeFileSync(MEMBERS_PATH, JSON.stringify(data, null, 2));
}

export function getMembersPath() {
  return MEMBERS_PATH;
}

// ── 同步成员（新成员记录 / 退出成员清理 / 名字更新）───────────────────────

/**
 * 对比 API 当前成员与本地记录：
 *   - 新成员 → 记录加入时间
 *   - 退出成员 → 从记录中删除
 *   - 已有成员 → 更新群昵称（如有变化）
 *   - skipOpenIds 内的成员不记录、不移除、不更新（群主/管理员等）
 *
 * @param {Array} current 当前 API 返回的成员列表 [{openId, name}]
 * @param {object} existing 本地记录 {openId: {name, joinTime, reminded[]}}
 * @param {Set<string>} skipOpenIds 跳过成员 open_id 集合
 * @returns {{ records, added, removed, updated }}
 */
export function syncMembers(current, existing, skipOpenIds = new Set()) {
  const now = new Date(new Date().getTime() + 8 * 3600000).toISOString().replace('Z', '+08:00');
  const records = { ...existing };
  let added = 0, removed = 0, nameUpdated = 0;

  const currentSet = new Set(current.map(m => m.openId));

  // 1. 清理已退出成员（不在排除列表中的才清理）
  for (const openId of Object.keys(records)) {
    if (!currentSet.has(openId) && !skipOpenIds.has(openId)) {
      delete records[openId];
      removed++;
    }
  }

  // 2. 添加新成员 / 更新名字（跳过排除列表中的）
  for (const m of current) {
    if (skipOpenIds.has(m.openId)) continue;
    if (!records[m.openId]) {
      records[m.openId] = {
        name: m.name,
        joinTime: now,
        reminded: [],
      };
      added++;
    } else if (records[m.openId].name !== m.name) {
      records[m.openId].name = m.name;
      nameUpdated++;
    }
  }

  return { records, added, removed, nameUpdated };
}

// ── 到期检查 ──────────────────────────────────────────────────────────────

/**
 * 找出当前需要提醒的到期成员
 *
 * @param {object} records 本地成员记录
 * @param {number} expireDays 到期天数（默认 30）
 * @param {number[]} remindDaysBefore 提前多少天提醒（默认 [3, 0] = 到期前3天 + 到期当天）
 * @param {Set<string>} skipOpenIds 跳过成员 open_id 集合
 * @returns {Array<{openId, name, joinTime, daysLeft}>}
 */
export function getExpiringMembers(records, expireDays = 30, remindDaysBefore = [3, 0], skipOpenIds = new Set()) {
  const now = Date.now();
  const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
  const result = [];

  for (const [openId, info] of Object.entries(records)) {
    if (skipOpenIds.has(openId)) continue;
    const joinTime = new Date(info.joinTime).getTime();
    const daysPassed = (now - joinTime) / (24 * 3600 * 1000);

    for (const daysBefore of remindDaysBefore) {
      const targetDay = expireDays - daysBefore;
      // 在第 targetDay 到 targetDay+1 天之间触发
      if (daysPassed >= targetDay && daysPassed < targetDay + 1) {
        // 今天还没提醒过才加入
        if (!info.reminded || !info.reminded.includes(today)) {
          result.push({ openId, name: info.name, joinTime: info.joinTime, daysLeft: daysBefore });
        }
      }
    }
  }

  return result;
}

/**
 * 标记某人今日已提醒
 */
export function markReminded(records, openId) {
  if (!records[openId]) return;
  const today = new Date(new Date().getTime() + 8 * 3600000).toISOString().slice(0, 10);
  if (!records[openId].reminded) records[openId].reminded = [];
  if (!records[openId].reminded.includes(today)) {
    records[openId].reminded.push(today);
  }
}

// ── 发送 @消息 ─────────────────────────────────────────────────────────────

/**
 * 发送带 @mention 的文本消息
 *
 * 飞书 @语法: content.text = '<at user_id="ou_xxx">@名字</at> 正文'
 */
export async function sendAtMessage(tenantToken, chatId, openId, name, text) {
  const atContent = `<at user_id="${openId}">@${name}</at>`;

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
        msg_type: 'text',
        content: JSON.stringify({ text: `${atContent} ${text}` }),
      }),
      signal: ctrl.signal,
    });

    const data = await resp.json();
    return { ok: data.code === 0, msgId: data.data?.message_id, error: data.msg };
  } finally {
    clearTimeout(t);
  }
}

// ── 移出群聊 ─────────────────────────────────────────────────────────────

/**
 * 移出群成员
 * DELETE /open-apis/im/v1/chats/{chat_id}/members
 * 需要应用权限: im:chat.member:delete
 *
 * @returns {{ ok: boolean, error?: string }}
 */
export async function removeMember(tenantToken, chatId, openId) {
  const url = `https://open.feishu.cn/open-apis/im/v1/chats/${chatId}/members?member_id_type=open_id&member_id=${encodeURIComponent(openId)}`;

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const resp = await fetch(url, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${tenantToken}` },
      signal: ctrl.signal,
    });
    const data = await resp.json();
    return { ok: data.code === 0, error: data.msg };
  } finally {
    clearTimeout(t);
  }
}

/**
 * 找出到期当天需要移出的成员（daysPassed >= expireDays && < expireDays+1，且未被移出过）
 *
 * @param {object} records 本地成员记录
 * @param {number} expireDays 到期天数（默认 30）
 * @param {Set<string>} skipOpenIds 跳过成员 open_id 集合
 * @returns {Array<{openId, name, joinTime, daysPassed}>}
 */
export function getMembersToRemove(records, expireDays = 30, skipOpenIds = new Set()) {
  const now = Date.now();
  const result = [];

  for (const [openId, info] of Object.entries(records)) {
    if (skipOpenIds.has(openId)) continue;
    if (info.removed) continue; // 已移出过的不再处理

    const joinTime = new Date(info.joinTime).getTime();
    const daysPassed = (now - joinTime) / (24 * 3600 * 1000);

    if (daysPassed >= expireDays && daysPassed < expireDays + 1) {
      result.push({ openId, name: info.name, joinTime: info.joinTime, daysPassed });
    }
  }

  return result;
}

/**
 * 标记某人已被移出
 */
export function markRemoved(records, openId) {
  if (!records[openId]) return;
  records[openId].removed = true;
}

// ── 每日到期检查（供 daemon 调用）────────────────────────────────────────

/**
 * 执行一次完整的成员同步 + 到期检查
 *
 * @param {string} tenantToken
 * @param {string} chatId
 * @param {object} cfg 配置 { expireDays, remindDaysBefore, autoRemove, skipOpenIds }
 * @param {Function} logFn 日志函数
 * @returns {{ synced: {added, removed, nameUpdated}, reminded: number }}
 */
export async function runMemberCheck(tenantToken, chatId, cfg = {}, logFn = console.log) {
  const { expireDays = 30, remindDaysBefore = [3, 0], autoRemove = false, skipOpenIds = new Set() } = cfg;
  const log = (msg) => logFn(`[成员监控] ${msg}`);

  let records = loadMembers();
  let synced = { added: 0, removed: 0, nameUpdated: 0 };
  let reminded = 0;

  // 1. 获取当前成员 + 同步
  try {
    const current = await getAllMembers(tenantToken, chatId);
    const result = syncMembers(current, records, skipOpenIds);
    records = result.records;
    synced = { added: result.added, removed: result.removed, nameUpdated: result.nameUpdated };

    if (synced.added > 0 || synced.removed > 0 || synced.nameUpdated > 0) {
      const parts = [];
      if (synced.added > 0) parts.push(`+${synced.added} 新成员`);
      if (synced.removed > 0) parts.push(`-${synced.removed} 退出`);
      if (synced.nameUpdated > 0) parts.push(`${synced.nameUpdated} 改名`);
      log(`同步完成: ${parts.join(', ')}，当前 ${Object.keys(records).length} 人`);
    }

    // 2. 检查到期（提醒 + 移出）
    if (!autoRemove) {
      // 普通模式：只要有 remindDaysBefore 就发提醒
      const expiring = getExpiringMembers(records, expireDays, remindDaysBefore, skipOpenIds);
      for (const member of expiring) {
        const msg = member.daysLeft > 0
          ? `你的会员还有 ${member.daysLeft} 天到期，请及时续费～`
          : `你的会员今天到期，如需继续请及时续费～`;

        try {
          const r = await sendAtMessage(tenantToken, chatId, member.openId, member.name, msg);
          if (r.ok) {
            markReminded(records, member.openId);
            reminded++;
            log(`  🔔 @${member.name} 提醒成功（剩余 ${member.daysLeft} 天）`);
          } else {
            log(`  ⚠️ @${member.name} 提醒失败: ${r.error}`);
          }
        } catch (e) {
          log(`  ⚠️ @${member.name} 异常: ${e.message}`);
        }

        // 间隔防频控
        if (expiring.length > 1) {
          await new Promise(r => setTimeout(r, 2000));
        }
      }

      if (expiring.length > 0) {
        log(`到期提醒: ${reminded}/${expiring.length} 发送成功`);
      }
    }

    // 3. 到期移出（仅 autoRemove 模式，由 daemon 在 20:00 触发）
    if (autoRemove) {
      let removedCount = 0;
      const toRemove = getMembersToRemove(records, expireDays, skipOpenIds);

      for (const member of toRemove) {
        try {
          const r = await removeMember(tenantToken, chatId, member.openId);
          if (r.ok) {
            markRemoved(records, member.openId);
            removedCount++;
            log(`  🚪 @${member.name} 到期已移出群聊`);
          } else {
            log(`  ⚠️ @${member.name} 移出失败: ${r.error}`);
          }
        } catch (e) {
          log(`  ⚠️ @${member.name} 移出异常: ${e.message}`);
        }

        if (toRemove.length > 1) {
          await new Promise(r => setTimeout(r, 2000));
        }
      }

      if (toRemove.length > 0) {
        log(`到期移出: ${removedCount}/${toRemove.length} 成功`);
      }
    }
  } catch (e) {
    log(`执行失败: ${e.message}`);
  }

  // 4. 存盘（即使失败了也保存已处理的）
  saveMembers(records);

  return { synced, reminded };
}
