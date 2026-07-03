#!/usr/bin/env node
/**
 * 知识星球 Playwright 备选拉取通道
 *
 * 当 Cookie API 方式（zsxq.mjs）失败时，通过浏览器自动化抓取主题列表。
 *
 * 认证方式（按优先级）:
 *   1. Persistent Profile — 复用父项目 .playwright-profile/ 的登录状态
 *   2. Cookie 字符串 — 通过 config.json 传入（parseCookies 注入）
 *
 * 核心思路:
 *   导航到星球页面后，通过 page.evaluate() 在浏览器上下文中直接调用
 *   fetch('api.zsxq.com/v2/groups/{id}/topics')，自动带上浏览器 cookie。
 *   返回的数据结构与 API 版 getTopics() 完全一致，可直接替换。
 *
 * 用法:
 *   import { getTopicsPW } from './lib/zsxq-pw.mjs';
 *   const topics = await getTopicsPW(groupId, cookie, 30);
 *
 * 前置条件:
 *   npm install playwright && npx playwright install chromium
 */

import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// ── 路径 ──────────────────────────────────────────────────────────────────────

// 共享父级项目的 Playwright profile
const PARENT_ROOT = join(import.meta.dirname, '..', '..');
const PROFILE_DIR = join(PARENT_ROOT, '.playwright-profile');

// ── 工具函数 ──────────────────────────────────────────────────────────────────

/**
 * 解析 cookie 字符串为 Playwright cookie 数组
 * 格式: "key1=val1; key2=val2; ..."
 */
function parseCookies(cookieStr, domain = '.zsxq.com') {
  if (!cookieStr) return [];
  return cookieStr.split(';').map(c => {
    const idx = c.indexOf('=');
    if (idx === -1) return null;
    return {
      name: c.substring(0, idx).trim(),
      value: c.substring(idx + 1).trim(),
      domain,
      path: '/',
      httpOnly: false,
      secure: true,
      sameSite: 'Lax',
    };
  }).filter(Boolean);
}

// ── 核心函数 ──────────────────────────────────────────────────────────────────

/**
 * 通过 Playwright 浏览器自动化获取星球主题列表
 *
 * 与 zsxq.mjs 的 getTopics() 接口完全一致：
 * - 参数: (groupId, cookie, limit)
 * - 返回: topics[] 数组，结构同 API 返回
 *
 * @param {string} groupId - 星球 ID
 * @param {string} cookie  - Cookie 字符串（profile 不存在时使用）
 * @param {number} limit   - 拉取条数
 * @returns {Promise<Array>} 主题列表
 */
export async function getTopicsPW(groupId, cookie, limit = 20) {
  let closeBrowser = async () => {};

  try {
    // ── 1. 打开浏览器 ──
    let context, page;

    if (existsSync(PROFILE_DIR)) {
      // 方式 A：复用 persistent profile（cookie 自动加载，无需手动注入）
      context = await chromium.launchPersistentContext(PROFILE_DIR, {
        headless: true,
        viewport: { width: 1280, height: 900 },
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-sandbox',
          '--disable-dev-shm-usage',
        ],
      });
      closeBrowser = async () => await context.close();
      page = context.pages()[0] || await context.newPage();
    } else {
      // 方式 B：cookie 字符串注入
      const browser = await chromium.launch({
        headless: true,
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-sandbox',
          '--disable-dev-shm-usage',
        ],
      });
      closeBrowser = async () => await browser.close();
      context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
      });

      if (cookie) {
        const cookies = parseCookies(cookie);
        if (cookies.length > 0) await context.addCookies(cookies);
      }

      page = await context.newPage();
    }

    // ── 2. 导航到星球页面（验证登录状态） ──
    const groupUrl = `https://wx.zsxq.com/dweb2/index/group/${groupId}`;
    await page.goto(groupUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(2000);

    // 检测是否跳转到登录页
    if (page.url().includes('/login')) {
      throw new Error(
        existsSync(PROFILE_DIR)
          ? 'Profile cookie 已过期，请在父项目运行: node scripts/publish-pw.mjs --login'
          : 'Cookie 无效或已过期，请更新 config.json 或在父项目登录'
      );
    }

    // ── 3. 在浏览器上下文中直接调用 API（自动带 cookie） ──
    const topics = await page.evaluate(async (opts) => {
      const { gid, count } = opts;
      const resp = await fetch(
        `https://api.zsxq.com/v2/groups/${gid}/topics?count=${count}`,
        {
          headers: {
            'Accept': 'application/json, text/plain, */*',
            'User-Agent': navigator.userAgent,
          },
          credentials: 'include',
        }
      );

      if (!resp.ok) {
        throw new Error(`API 返回 ${resp.status}: ${await resp.text().catch(() => '')}`);
      }

      const data = await resp.json();

      if (data.succeeded === false) {
        throw new Error(data.error || 'API 返回失败');
      }

      return (data.resp_data?.topics || data.topics || []);
    }, { gid: groupId, count: limit });

    return topics;

  } finally {
    await closeBrowser().catch(() => {});
  }
}
