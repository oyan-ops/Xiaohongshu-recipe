// 用 `node --import` 预加载到被测后端进程：替换全局 fetch，小红书和图片 CDN 全部是假的。
// 只有发往 127.0.0.1 的请求（假 Supabase、假 Claude）走真正的 fetch，其他一律不出网。
//
// 链接约定（路径最后一段决定行为）：
//   /o/<id> 或 /a/<id>（xhslink 短链） → 302 到 www.xiaohongshu.com/discovery/item/<笔记 id>
//   短链 id 形如 same-XXX-N             → 笔记 id 为 noteXXX（不同短链指向同一帖子）
//   笔记 id 里带 gone / captcha / expired / busy / slowfail / slow 时模拟对应情况
const real = globalThis.fetch;
const log = (line) => process.stderr.write(`[fake-xhs] ${line}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const redirect = (to) => new Response(null, { status: 302, headers: { location: to } });
const slowed = new Set();

globalThis.fetch = async (input, opts = {}) => {
  const u = new URL(String(input?.url ?? input));
  if (u.hostname === '127.0.0.1') return real(input, opts);

  if (u.hostname === 'img.fake.invalid') {
    log(`IMAGE ${u.href}`);
    return new Response(new Uint8Array(800).fill(7), { headers: { 'content-type': 'image/jpeg' } });
  }

  if (!/(^|\.)(xiaohongshu\.com|xhslink\.com|xhslink\.cn)$/.test(u.hostname)) {
    log(`BLOCK ${u.href}`);
    throw new Error(`fake-xhs: blocked ${u.host}`);
  }

  log(`FETCH cookie=${opts.headers?.Cookie} ${u.href}`);
  const last = u.pathname.split('/').filter(Boolean).pop() || '';
  if (/xhslink/.test(u.hostname)) {
    const same = last.match(/^same-(\w+)-\d+$/);
    return redirect(`https://www.xiaohongshu.com/discovery/item/${same ? `note${same[1]}` : last}`);
  }
  if (u.pathname === '/404') return new Response('<html></html>');
  if (/captcha-page|login-page/.test(u.pathname)) return new Response('<html></html>');
  if (last.includes('gone')) return redirect('https://www.xiaohongshu.com/404');
  if (last.includes('captcha')) return redirect('https://www.xiaohongshu.com/captcha-page');
  if (last.includes('expired')) return redirect('https://www.xiaohongshu.com/login-page');
  if (last.includes('busy')) return new Response('', { status: 500 });
  if (last.includes('slowfail')) {
    await sleep(27_000);
    return redirect('https://www.xiaohongshu.com/404');
  }
  // 每个链接只慢第一次，之后再发能立刻看到查重结果。
  if (last.includes('slow') && !slowed.has(u.href)) {
    slowed.add(u.href);
    await sleep(28_000);
  }

  const note = {
    title: `帖子 ${last}`, desc: '正文', type: 'normal', user: { nickname: '作者' },
    imageList: [{ urlDefault: 'https://img.fake.invalid/cover.jpg' }],
  };
  const state = { note: { noteDetailMap: { [last]: { note } } } };
  return new Response(`<script>window.__INITIAL_STATE__=${JSON.stringify(state)}</script>`);
};
