import fs from 'fs';
import path from 'path';

const COOKIES_PATH = path.join(process.cwd(), 'cookies.txt');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const loadCookies = () => {
  if (process.env.XHS_COOKIES) return process.env.XHS_COOKIES.trim();
  if (fs.existsSync(COOKIES_PATH)) return fs.readFileSync(COOKIES_PATH, 'utf-8').trim();
  throw new Error('未找到小红书 cookies。本地需保存到 backend/cookies.txt；部署环境请设置 XHS_COOKIES 环境变量');
};

// 抓取失败的原因：retryable 表示可能是小红书对服务器 IP 的临时风控，值得再试一次
export class XhsFetchError extends Error {
  constructor(message, { retryable = true } = {}) {
    super(message);
    this.retryable = retryable;
  }
}

const MAX_ATTEMPTS = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function fetchXhsPost(url) {
  const cookieStr = loadCookies();
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await fetchOnce(url, cookieStr);
    } catch (e) {
      lastErr = e;
      console.warn(`[XHS] 第 ${attempt}/${MAX_ATTEMPTS} 次抓取失败：${e.message}`);
      if (!(e instanceof XhsFetchError) || !e.retryable || attempt === MAX_ATTEMPTS) break;
      await sleep(1500 * attempt);
    }
  }
  throw lastErr;
}

// 拿不到帖子时，根据小红书把请求带到了哪里，给出能照着处理的说明
function describeMissingNote(finalUrl, data) {
  const where = new URL(finalUrl).pathname;
  if (/captcha|verify/i.test(where)) {
    return new XhsFetchError('小红书要求人机验证（风控），请过几分钟再试');
  }
  if (/login/i.test(where)) {
    return new XhsFetchError('小红书 cookies 已过期（被跳到登录页），请重新导出', { retryable: false });
  }
  // 404 页上 user.loggedIn 总是 false，不能据此判断 cookies，所以先判断 404
  if (where === '/404') {
    return new XhsFetchError('小红书返回 404：这条帖子可能已删除或设为仅自己可见', { retryable: false });
  }
  if (data?.user?.loggedIn === false) {
    return new XhsFetchError('小红书 cookies 已过期（没有登录态），请重新导出', { retryable: false });
  }
  return new XhsFetchError(`小红书没有返回帖子内容（落到了 ${where}），请稍后再试`);
}

// 手动跟随跳转：Node 的 fetch 跨域名跳转（如 xiaohongshu.com → rednote.com）时会丢掉 Cookie，
// 海外机房 IP 常被导到 rednote.com，丢了 cookie 就只能落到登录页。这里每一跳都带上 cookie 并记录路径。
const MAX_REDIRECTS = 8;
// 只允许请求小红书自己的域名（含跳转经过的每一跳），cookies 不会被带去别的网站
const XHS_HOST_RE = /(^|\.)(xiaohongshu\.com|xhslink\.com|xhslink\.cn|rednote\.com)$/i;
function assertXhsUrl(href) {
  let u;
  try { u = new URL(href); } catch { throw new XhsFetchError('链接格式不对', { retryable: false }); }
  if (!/^https?:$/.test(u.protocol) || !XHS_HOST_RE.test(u.hostname)) {
    throw new XhsFetchError('只支持小红书链接', { retryable: false });
  }
}

async function fetchFollowingRedirects(url, cookieStr) {
  let current = url;
  const hops = [];
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    assertXhsUrl(current);
    const resp = await fetch(current, {
      headers: {
        'Cookie': cookieStr,
        'User-Agent': UA,
        'Referer': 'https://www.xiaohongshu.com/',
      },
      redirect: 'manual',
    });
    const u = new URL(current);
    hops.push(`${resp.status} ${u.host}${u.pathname}`);
    const loc = resp.headers.get('location');
    if (resp.status >= 300 && resp.status < 400 && loc) {
      current = new URL(loc, current).href;
      continue;
    }
    console.log('[XHS] Redirect chain:', hops.join(' -> '));
    // 让调用方能拿到最终网址
    Object.defineProperty(resp, 'url', { value: current });
    return resp;
  }
  throw new XhsFetchError('小红书跳转次数过多：' + hops.join(' -> '));
}

async function fetchOnce(url, cookieStr) {
  console.log('[XHS] Fetching:', url);

  const resp = await fetchFollowingRedirects(url, cookieStr);

  if (!resp.ok) throw new XhsFetchError(`抓取失败：小红书返回 HTTP ${resp.status}`, { retryable: resp.status >= 429 });
  const html = await resp.text();
  const finalUrl = new URL(resp.url);
  console.log('[XHS] Final page:', finalUrl.origin + finalUrl.pathname, 'error_code:', finalUrl.searchParams.get('error_code'), 'HTML length:', html.length);

  const m = html.match(/window\.__INITIAL_STATE__\s*=\s*(\{.+?\})\s*<\/script>/s);
  if (!m) {
    console.log('[XHS] __INITIAL_STATE__ 未找到，页面开头：', html.substring(0, 300));
    throw describeMissingNote(resp.url, null);
  }

  let data;
  try {
    // 小红书页面的 state 不是纯 JSON：会有 undefined，最近还出现了 new Set([...]) / new Map([...])
    const jsonish = m[1]
      .replace(/new\s+(?:Set|Map)\(\s*(\[[\s\S]*?\])?\s*\)/g, (_, arr) => arr || '[]')
      .replace(/undefined/g, 'null');
    data = JSON.parse(jsonish);
  } catch (e) {
    throw new XhsFetchError('解析小红书页面数据失败：' + e.message, { retryable: false });
  }

  const noteMap = data?.note?.noteDetailMap;
  if (!noteMap) {
    console.log('[XHS] noteDetailMap 不存在。state keys:', Object.keys(data), 'loggedIn:', data?.user?.loggedIn);
    throw describeMissingNote(resp.url, data);
  }
  // 优先取链接里那条笔记；否则取第一个有内容的
  const idFromUrl = new URL(resp.url).pathname.split('/').pop();
  const noteId = noteMap[idFromUrl]?.note ? idFromUrl
    : Object.keys(noteMap).find((k) => k !== 'null' && noteMap[k]?.note && Object.keys(noteMap[k].note).length > 0);
  const note = noteId ? noteMap[noteId].note : null;
  // 帖子被删、链接失效或没有登录态时，state 里只剩一个 key 为 "null" 的空 note
  if (!note || Object.keys(note).length === 0) {
    console.log('[XHS] 笔记为空。noteDetailMap keys:', Object.keys(noteMap), 'loggedIn:', data?.user?.loggedIn);
    throw describeMissingNote(resp.url, data);
  }

  const images = (note.imageList || [])
    .map((i) => i.urlDefault || i.url)
    .filter(Boolean);

  let videoUrl = null;
  if (note.type === 'video' && note.video?.media?.stream) {
    const stream = note.video.media.stream;
    const v = stream.h264?.[0] || stream.h265?.[0] || stream.av1?.[0];
    videoUrl = v?.masterUrl || null;
  }

  return {
    noteId,
    title: note.title || '',
    desc: note.desc || '',
    type: note.type,
    author: note.user?.nickname || '',
    images,
    coverImage: images[0] || null,
    videoUrl,
    sourceUrl: url,
  };
}
