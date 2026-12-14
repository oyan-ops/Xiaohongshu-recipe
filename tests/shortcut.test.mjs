// 苹果快捷指令接口（/api/shortcut/*）的接口测试。Supabase、Claude、小红书全部是本地桩。
// 运行：node --test --test-reporter=spec tests/shortcut.test.mjs（慢场景要等约 30 秒）
//
// 隔离措施：
//  - 后端进程的环境变量从零构造；cwd 是空的临时目录，读不到 backend/.env 和 cookies.txt。
//  - tests/helpers/fake-xhs.mjs 替换 fetch，非 127.0.0.1 的请求一律不出网。
//  - tests/helpers/net-guard.mjs 在 TCP 层再拦一道，并记录每次连接目标。
//
// 标了 todo 的用例是已确认的缺陷：断言写的是期望行为，目前会失败，但不让整套变红。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_JS = fileURLToPath(new URL('../backend/server.js', import.meta.url));
const GUARD = new URL('./helpers/net-guard.mjs', import.meta.url).href;
const FAKE_XHS = new URL('./helpers/fake-xhs.mjs', import.meta.url).href;
const SERVICE_KEY = 'fake-service-key';
const SAVE = '/api/shortcut/save';
const TOKEN_API = '/api/shortcut/token';

// ─── 假 Supabase ─────────────────────────────────────────────────────────────
const db = { api_tokens: [], folders: [], folder_members: [], recipes: [] };
const log = [];                       // 除 auth 以外的全部请求
const faults = { table: null, folderDelayMs: 0, failInsertTitle: null };
let seq = 0;

const readBody = (req) => new Promise((resolve) => {
  let s = '';
  req.setEncoding('utf8');
  req.on('data', (d) => { s += d; });
  req.on('end', () => resolve(s));
});
const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
};

const matches = (row, key, cond) => {
  const dot = cond.indexOf('.');
  const [op, val] = [cond.slice(0, dot), cond.slice(dot + 1)];
  if (op === 'eq') return String(row[key]) === val;
  if (op === 'is' && val === 'null') return row[key] == null;
  if (op === 'ilike') {
    const re = val.split('%').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return new RegExp(`^${re}$`, 'i').test(row[key] || '');
  }
  throw new Error(`假 Supabase 不支持的过滤条件 ${key}=${cond}`);
};

const supabaseStub = createServer(async (req, res) => {
  const raw = await readBody(req);
  const url = new URL(req.url, 'http://stub');
  const auth = (req.headers.authorization || '').replace(/^Bearer /, '');

  if (url.pathname === '/auth/v1/user') {
    const m = auth.match(/^jwt-(\w+)$/);
    return m ? send(res, 200, { id: `user-${m[1]}`, email: `${m[1]}@example.test` }) : send(res, 401, { msg: 'invalid JWT' });
  }

  const query = Object.fromEntries(url.searchParams);
  const body = raw && req.headers['content-type']?.includes('json') ? JSON.parse(raw) : null;
  log.push({ method: req.method, path: url.pathname, query, body, auth: auth === SERVICE_KEY ? 'service' : auth, prefer: req.headers.prefer });
  if (url.pathname.startsWith('/storage/v1/object/recipe-covers/')) return send(res, 200, { Key: 'x' });

  const table = url.pathname.replace('/rest/v1/', '');
  if (!db[table]) return send(res, 404, { message: `stub: unhandled ${req.method} ${url.pathname}` });
  if (faults.table === table) return send(res, 404, { code: 'PGRST205', message: `Could not find the table 'public.${table}'` });

  const filters = Object.entries(query).filter(([k]) => !['select', 'order', 'limit', 'on_conflict', 'columns'].includes(k));
  let rows = db[table].filter((r) => filters.every(([k, c]) => matches(r, k, c)));
  const single = req.headers.accept?.includes('vnd.pgrst.object');

  if (req.method === 'GET') {
    if (table === 'folders' && faults.folderDelayMs) await new Promise((r) => setTimeout(r, faults.folderDelayMs));
    for (const part of (query.order || '').split(',').filter(Boolean).reverse()) {
      const [col, dir] = part.split('.');
      rows.sort((a, b) => (a[col] > b[col] ? 1 : a[col] < b[col] ? -1 : 0) * (dir === 'desc' ? -1 : 1));
    }
    if (query.limit) rows = rows.slice(0, Number(query.limit));
    return send(res, 200, single ? rows[0] : rows);
  }
  if (req.method === 'POST') {
    if (table === 'recipes' && faults.failInsertTitle && faults.failInsertTitle === body.title) return send(res, 500, { message: 'stub insert failure' });
    if (table === 'api_tokens' && req.headers.prefer?.includes('merge-duplicates')) {
      db.api_tokens = db.api_tokens.filter((r) => r.user_id !== body.user_id);
    }
    const now = new Date(Date.now() + seq).toISOString();
    const row = { id: `${table}-${++seq}`, position: 0, created_at: now, extracted_at: now, ...body };
    db[table].push(row);
    return send(res, 201, single ? row : [row]);
  }
  if (req.method === 'PATCH') { rows.forEach((r) => Object.assign(r, body)); return send(res, 204); }
  if (req.method === 'DELETE') { db[table] = db[table].filter((r) => !rows.includes(r)); return send(res, 204); }
  return send(res, 405, { message: 'stub: method' });
});

// ─── 假 Claude ───────────────────────────────────────────────────────────────
const claudeCalls = [];
const claudeStub = createServer(async (req, res) => {
  const body = JSON.parse(await readBody(req));
  const title = body.messages[0].content.at(-1).text.match(/帖子标题：帖子 (\S+)/)?.[1] || '';
  claudeCalls.push(title);
  await new Promise((r) => setTimeout(r, 200));
  if (title.includes('claude500')) {
    res.setHeader('x-should-retry', 'false');
    return send(res, 500, { type: 'error', error: { type: 'api_error', message: 'stub claude secret detail' } });
  }
  let text = JSON.stringify({ recipes: [{ title: `菜-${title}` }] });
  if (title.includes('multi')) text = JSON.stringify({ recipes: [{ title: `菜一-${title}` }, { title: `菜二-${title}` }] });
  if (title.includes('norecipe')) text = '{"recipes": []}';
  if (title.includes('prose')) text = '这个帖子里没有菜谱。';
  if (title.includes('badjson')) text = '{"recipes": [ {"title": "截断的';
  if (title.includes('badjson')) text += '} ,, }';
  return send(res, 200, {
    id: 'msg_stub', type: 'message', role: 'assistant', model: 'stub', stop_reason: 'end_turn',
    content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 },
  });
});

// ─── 启停 ────────────────────────────────────────────────────────────────────
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
let server, output = '', base, workDir, stubPorts;

before(async () => {
  stubPorts = { supabase: await listen(supabaseStub), claude: await listen(claudeStub) };
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  base = `http://127.0.0.1:${port}`;
  workDir = mkdtempSync(join(tmpdir(), 'shortcut-'));
  const env = {
    PATH: process.env.PATH,
    HOME: workDir,
    DOTENV_CONFIG_PATH: join(workDir, 'no-such-env'),
    SUPABASE_URL: `http://127.0.0.1:${stubPorts.supabase}`,
    SUPABASE_SECRET_KEY: SERVICE_KEY,
    ANTHROPIC_API_KEY: 'fake-anthropic-key',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${stubPorts.claude}`,
    XHS_COOKIES: 'dummy',
    PORT: String(port),
  };
  console.log('backend env:', JSON.stringify({ ...env, PATH: '(inherited)' }));
  server = spawn(process.execPath, ['--import', GUARD, '--import', FAKE_XHS, SERVER_JS], { cwd: workDir, env });
  console.log(`server pid ${server.pid}`);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`启动超时：\n${output}`)), 8 * 60 * 1000);
    const onData = (chunk) => {
      output += chunk;
      if (output.includes('Recipe API running')) { clearTimeout(timer); resolve(); }
    };
    server.stdout.on('data', onData);
    server.stderr.on('data', onData);
    server.once('exit', (code) => { clearTimeout(timer); reject(new Error(`服务提前退出 ${code}：\n${output}`)); });
  });
}, { timeout: 9 * 60 * 1000 });

after(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((r) => server.once('exit', r));
    server.kill('SIGTERM');
    await exited;
  }
  console.log(`server stopped: exitCode=${server?.exitCode} signal=${server?.signalCode}`);
  for (const s of [supabaseStub, claudeStub]) { s.closeAllConnections(); s.close(); }
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

// ─── 工具 ────────────────────────────────────────────────────────────────────
async function call(method, path, { token, payload, raw, auth } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(auth ? { authorization: auth } : {}),
    },
    body: raw ?? (payload === undefined ? undefined : JSON.stringify(payload)),
    signal: AbortSignal.timeout(90_000),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}
const save = (token, url) => call('POST', SAVE, { token, payload: { url } });
const newToken = async (name) => (await call('POST', TOKEN_API, { token: `jwt-${name}` })).body.token;
const recipesOf = (name) => db.recipes.filter((r) => r.user_id === `user-${name}`);

const mask = (s) => String(s).replace(/mrr_[\w-]{10,}/g, (t) => `${t.slice(0, 8)}…`);
const check = (label, expected, r) => console.log(`  [${label}] 期望: ${expected} | 实际: ${r.status} ${mask(JSON.stringify(r.body))}`);
const expectReply = (label, r, status, message) => {
  check(label, `${status} ${message}`, r);
  assert.equal(r.status, status);
  assert.deepEqual(r.body, { success: status < 300, message });
};

const describe = (e) => {
  const q = Object.entries(e.query).map(([k, v]) => `${k}=${v}`).join('&');
  const b = e.body ? ` body=${JSON.stringify(Object.fromEntries(Object.entries(e.body).filter(([k]) => ['user_id', 'owner_id', 'token', 'folder_id', 'title', 'name', 'source_url'].includes(k))))}` : '';
  return mask(`${e.method} ${e.path}${q ? `?${q}` : ''}${b} [key=${e.auth}]`);
};

// service key 绕过 RLS，所以它发出的每个表查询都必须限定到 userId。返回违规条目。
function unscoped(entries, userId) {
  return entries.filter((e) => {
    if (e.auth !== 'service' || !e.path.startsWith('/rest/v1/')) return false;
    const table = e.path.slice('/rest/v1/'.length);
    const col = table === 'folders' ? 'owner_id' : 'user_id';
    if (!['api_tokens', 'folders', 'recipes'].includes(table)) return true;
    if (e.method === 'POST') return e.body?.[col] !== userId;
    if (e.method !== 'GET') return true;
    if (table === 'api_tokens' && e.query.token) {
      const owner = db.api_tokens.find((r) => `eq.${r.token}` === e.query.token)?.user_id;
      return owner !== undefined && owner !== userId;
    }
    return e.query[col] !== `eq.${userId}`;
  });
}

// ─── 1. 鉴权 ─────────────────────────────────────────────────────────────────
test('无令牌 / 错令牌 → 401，且不抓帖、不调模型、不写库', async () => {
  const mark = log.length;
  const claudeBefore = claudeCalls.length;
  const msg = '令牌无效，请到网页重新生成';
  const payload = { url: 'http://xhslink.com/a/auth1' };
  expectReply('无 Authorization', await call('POST', SAVE, { payload }), 401, msg);
  expectReply('错的 mrr_ 令牌', await save('mrr_wrong', payload.url), 401, msg);
  expectReply('网页登录 JWT', await save('jwt-a', payload.url), 401, msg);
  expectReply('Basic 认证', await call('POST', SAVE, { auth: 'Basic abc', payload }), 401, msg);
  expectReply('只有前缀 mrr_', await save('mrr_', payload.url), 401, msg);
  for (const method of ['GET', 'POST']) {
    const r = await call(method, TOKEN_API);
    check(`${method} ${TOKEN_API} 无登录`, '401 未登录', r);
    assert.deepEqual([r.status, r.body], [401, { error: '未登录' }]);
    assert.equal((await call(method, TOKEN_API, { token: 'bad' })).status, 401);
  }
  assert.deepEqual(log.slice(mark).filter((e) => e.method !== 'GET' || e.path !== '/rest/v1/api_tokens'), []);
  assert.equal(claudeCalls.length, claudeBefore);
  assert.ok(!output.includes('auth1'), '401 请求不应抓帖');
});

// ─── 2/3. 令牌生命周期 ───────────────────────────────────────────────────────
test('生成 → 可用 → 重置 → 旧令牌失效', async () => {
  const get = () => call('GET', TOKEN_API, { token: 'jwt-life' });
  let r = await get();
  check('生成前 GET', '200 token=null', r);
  assert.deepEqual(r.body, { token: null });

  const old = await newToken('life');
  assert.match(old, /^mrr_[\w-]{43}$/);
  assert.equal((await get()).body.token, old);
  expectReply('新令牌保存', await save(old, 'http://xhslink.com/a/life1'), 200, '已保存「菜-life1」');

  const mark = log.length;
  const fresh = await newToken('life');
  const upsert = log.slice(mark).find((e) => e.method === 'POST');
  assert.equal(upsert.query.on_conflict, 'user_id');
  assert.match(upsert.prefer, /resolution=merge-duplicates/);
  assert.notEqual(fresh, old);
  assert.equal((await get()).body.token, fresh);
  assert.equal(db.api_tokens.filter((t) => t.user_id === 'user-life').length, 1);

  expectReply('重置后旧令牌', await save(old, 'http://xhslink.com/a/life2'), 401, '令牌无效，请到网页重新生成');
  expectReply('重置后新令牌', await save(fresh, 'http://xhslink.com/a/life2'), 200, '已保存「菜-life2」');
  assert.equal(recipesOf('life').length, 2);
});

test('个人令牌访问需要网页登录的接口 → 401', async () => {
  const token = await newToken('scope');
  const mark = log.length;
  for (const [method, path] of [
    ['GET', '/api/recipes'], ['GET', '/api/me'], ['GET', '/api/folders'], ['GET', TOKEN_API], ['POST', TOKEN_API],
    ['DELETE', '/api/recipes/recipes-1'], ['POST', '/api/recipe/from-link'],
  ]) {
    const r = await call(method, path, { token });
    check(`${method} ${path}`, '401', r);
    assert.equal(r.status, 401);
  }
  assert.deepEqual(log.slice(mark), [], '不应发出任何表查询');
});

// ─── 4/5. 链接提取 ───────────────────────────────────────────────────────────
test('分享文字里提取链接', async () => {
  const token = await newToken('text');
  const cases = [
    ['短链 + 前后中文', '72 【番茄炒蛋 - 某某 | 小红书】 😆 http://xhslink.com/a/t1 复制后打开查看', 'http://xhslink.com/a/t1'],
    ['链接后紧跟中文逗号', '看看 http://xhslink.com/o/t2，复制本条信息', 'http://xhslink.com/o/t2'],
    ['xhslink.cn', 'https://xhslink.cn/a/t3', 'https://xhslink.cn/a/t3'],
    ['长链带查询参数、换行', '标题\nhttps://www.xiaohongshu.com/discovery/item/t4?source=webshare&xsec_token=AB_c=\n来自小红书', 'https://www.xiaohongshu.com/discovery/item/t4?source=webshare&xsec_token=AB_c='],
    ['多个链接取第一个小红书链接', 'https://example.com/x http://xhslink.com/a/t5 http://xhslink.com/a/t5b', 'http://xhslink.com/a/t5'],
  ];
  for (const [label, text, url] of cases) {
    const r = await save(token, text);
    check(label, `200，抓取 ${url}`, r);
    assert.equal(r.status, 200);
    assert.equal(recipesOf('text').at(-1).source_url, url);
    assert.ok(output.includes(`[fake-xhs] FETCH cookie=dummy ${url}\n`), `应抓取 ${url}`);
  }
});

test('没有小红书链接 → 400', async () => {
  const token = await newToken('nolink');
  const mark = log.length;
  const msg = '没有找到小红书链接';
  for (const [label, payload] of [
    ['空对象', {}], ['空字符串', { url: '' }], ['纯文字', { url: '今天吃什么' }], ['url 是数字', { url: 5 }],
    ['url 是数组', { url: ['http://xhslink.com/a/n1'] }], ['别的网站', { url: 'https://example.com/a' }],
    ['域名在路径里', { url: 'https://evil.example/xiaohongshu.com/a' }],
    ['相似域名', { url: 'https://xiaohongshu.com.evil.example/a' }],
    ['前缀拼接域名', { url: 'https://evilxiaohongshu.com/a' }],
  ]) {
    expectReply(label, await call('POST', SAVE, { token, payload }), 400, msg);
  }
  expectReply('损坏的 JSON', await call('POST', SAVE, { token, raw: '{"url":' }), 400, '请求格式错误');
  expectReply('超过 10MB', await call('POST', SAVE, { token, raw: JSON.stringify({ url: 'a'.repeat(11 << 20) }) }), 413, '分享内容太长');
  assert.ok(log.slice(mark).every((e) => e.path === '/rest/v1/api_tokens'), '不应读写菜谱');
});

// ─── 6. 快速失败 ─────────────────────────────────────────────────────────────
test('快速失败返回可读原因，内部错误只回通用文案', async () => {
  const token = await newToken('fail');
  const generic = '保存失败，请稍后重试';
  for (const [label, id, message] of [
    ['帖子已删除', 'gone1', '小红书返回 404：这条帖子可能已删除或设为仅自己可见'],
    ['人机验证', 'captcha1', '小红书要求人机验证（风控），请过几分钟再试'],
    ['cookies 过期', 'expired1', '小红书 cookies 已过期（被跳到登录页），请重新导出'],
    ['小红书 500（重试 3 次）', 'busy1', '抓取失败：小红书返回 HTTP 500'],
    ['模型只回文字', 'prose1', '无法解析模型返回内容'],
    ['模型 JSON 损坏', 'badjson1', generic],
    ['模型接口 500', 'claude500a', generic],
  ]) {
    const t0 = Date.now();
    expectReply(label, await save(token, `http://xhslink.com/a/${id}`), 500, message);
    assert.ok(Date.now() - t0 < 25_000);
  }
  assert.equal(recipesOf('fail').length, 0);

  faults.failInsertTitle = '菜-dbfail';
  expectReply('入库失败', await save(token, 'http://xhslink.com/a/dbfail'), 500, generic);
  faults.failInsertTitle = null;
  expectReply('失败后重试可以成功', await save(token, 'http://xhslink.com/a/dbfail'), 200, '已保存「菜-dbfail」');
});

test('api_tokens 表不存在（005 迁移没执行）→ 500 通用文案', async () => {
  faults.table = 'api_tokens';
  try {
    expectReply('save', await save('mrr_x', 'http://xhslink.com/a/m1'), 500, '保存失败，请稍后重试');
    const r = await call('POST', TOKEN_API, { token: 'jwt-mig' });
    check('生成令牌', '500 生成令牌失败', r);
    assert.deepEqual([r.status, r.body], [500, { error: '生成令牌失败' }]);
  } finally {
    faults.table = null;
  }
});

// ─── 7. 慢处理 ───────────────────────────────────────────────────────────────
test('慢处理 → 25 秒回 202，之后落库；处理中重复请求不重复落库', async () => {
  const token = await newToken('slow');
  const claudeBefore = claudeCalls.length;
  const url = 'http://xhslink.com/a/slow1';
  const t0 = Date.now();
  const timed = async (u) => ({ ...(await save(token, u)), ms: Date.now() - t0 });
  const [first, second, bad] = await Promise.all([timed(url), timed(url), timed('http://xhslink.com/a/slowfail1')]);
  for (const [label, r] of [['慢请求', first], ['同链接并发', second], ['慢且最终失败', bad]]) {
    expectReply(`${label} (${r.ms}ms)`, r, 202, '已收到，稍后在网页查看');
    assert.ok(r.ms >= 24_900 && r.ms < 27_000);
  }
  assert.equal(recipesOf('slow').length, 0, '回 202 时还没落库');
  console.log(`  202 时库里菜谱数: ${recipesOf('slow').length}`);

  await new Promise((r) => setTimeout(r, 6_000));
  console.log(`  ${Date.now() - t0}ms 后库里: ${JSON.stringify(recipesOf('slow').map((x) => [x.title, x.user_id, x.source_url]))}`);
  assert.equal(recipesOf('slow').length, 1);
  assert.equal(claudeCalls.length - claudeBefore, 1);
  expectReply('落库后再发一次', await save(token, url), 200, '这篇之前已经保存过了');
  assert.equal(recipesOf('slow').length, 1);
  assert.match(output, /\[shortcut\] 提取失败 user-slow http:\/\/xhslink\.com\/a\/slowfail1/);
  assert.equal((await call('GET', '/api/health')).status, 200);
});

// ─── 8. 重复请求 ─────────────────────────────────────────────────────────────
test('重复请求不重复落库（并发 5 个 + 之后再发）', async () => {
  const token = await newToken('dup');
  const claudeBefore = claudeCalls.length;
  const url = 'http://xhslink.com/a/dup1';
  const results = await Promise.all(Array.from({ length: 5 }, () => save(token, url)));
  results.forEach((r, i) => expectReply(`并发 #${i + 1}`, r, 200, '已保存「菜-dup1」'));
  expectReply('之后再发', await save(token, url), 200, '这篇之前已经保存过了');
  expectReply('换分享文字、同一链接', await save(token, `再看 ${url} 吧`), 200, '这篇之前已经保存过了');
  assert.equal(recipesOf('dup').length, 1);
  assert.equal(claudeCalls.length - claudeBefore, 1);
});

test('同一帖子：先长链后短链 → 识别为重复', async () => {
  const token = await newToken('order');
  await save(token, 'https://www.xiaohongshu.com/discovery/item/noteL?xsec_token=1');
  expectReply('换 xsec_token', await save(token, 'https://www.xiaohongshu.com/discovery/item/noteL?xsec_token=2'), 200, '这篇之前已经保存过了');
  expectReply('换短链', await save(token, 'http://xhslink.com/a/same-L-1'), 200, '这篇之前已经保存过了');
  assert.equal(recipesOf('order').length, 1);
});

// ─── 9. 按用户过滤 ───────────────────────────────────────────────────────────
test('service key 发出的每个查询都限定本人，没有全表回填', async () => {
  // 别人的数据：同一链接的菜谱、无文件夹菜谱、自己的文件夹。
  const url = 'http://xhslink.com/a/iso1';
  db.folders.push({ id: 'folder-other', owner_id: 'user-other', name: '别人的', position: -1, created_at: '2000-01-01' });
  db.recipes.push(
    { id: 'other-same', user_id: 'user-other', source_url: url, folder_id: 'folder-other' },
    { id: 'other-orphan', user_id: 'user-other', source_url: null, folder_id: null },
    { id: 'iso-orphan', user_id: 'user-iso', source_url: null, folder_id: null },
  );
  const token = await newToken('iso');
  const mark = log.length;
  expectReply('别人存过同链接', await save(token, url), 200, '已保存「菜-iso1」');
  expectReply('自己再发', await save(token, url), 200, '这篇之前已经保存过了');
  await call('GET', TOKEN_API, { token: 'jwt-iso' });
  await call('POST', TOKEN_API, { token: 'jwt-iso' });
  const entries = log.slice(mark);
  console.log(`\n  假 Supabase 收到的请求（用户 user-iso，共 ${entries.length} 条）:`);
  entries.forEach((e, i) => console.log(`    ${String(i + 1).padStart(2)}. ${describe(e)}`));
  assert.deepEqual(unscoped(entries, 'user-iso'), []);
  assert.equal(entries.filter((e) => e.method === 'PATCH').length, 0, '不应回填');
  assert.equal(db.recipes.find((r) => r.id === 'other-orphan').folder_id, null);
  assert.equal(db.recipes.find((r) => r.id === 'iso-orphan').folder_id, null);
  const saved = recipesOf('iso').find((r) => r.source_url === url);
  assert.equal(db.folders.find((f) => f.id === saved.folder_id).owner_id, 'user-iso');
});

test('检查器阴性对照：不带用户过滤的查询会被判违规', () => {
  const bad = [
    { auth: 'service', method: 'GET', path: '/rest/v1/recipes', query: { source_url: 'eq.x' } },
    { auth: 'service', method: 'PATCH', path: '/rest/v1/recipes', query: { folder_id: 'is.null' } },
    { auth: 'service', method: 'GET', path: '/rest/v1/folders', query: { owner_id: 'eq.someone-else' } },
  ];
  assert.equal(unscoped(bad, 'user-x').length, 3);
});

// ─── 已确认缺陷（todo）──────────────────────────────────────────────────────
test('缺陷：同一帖子用两个不同短链分享，不应重复落库', { todo: 'db.js:388-401 / xhs.js:153' }, async () => {
  const token = await newToken('short');
  const a = await save(token, 'http://xhslink.com/a/same-S-1');
  const b = await save(token, 'http://xhslink.com/a/same-S-2');
  check('短链 1', '200 已保存', a);
  check('短链 2', '200 这篇之前已经保存过了', b);
  const c = await save(token, 'https://www.xiaohongshu.com/discovery/item/noteS');
  check('同帖长链', '200 这篇之前已经保存过了', c);
  console.log(`  库里: ${JSON.stringify(recipesOf('short').map((r) => r.source_url))}`);
  assert.equal(recipesOf('short').length, 1);
});

test('缺陷：模型返回空 recipes（帖子不是菜谱）不应保存空菜谱', { todo: 'server.js:163-165' }, async () => {
  const token = await newToken('empty');
  const r = await save(token, 'http://xhslink.com/a/norecipe1');
  check('空 recipes', '失败提示，不落库', r);
  console.log(`  库里: ${JSON.stringify(recipesOf('empty').map((x) => ({ title: x.title, ingredients: x.ingredients, steps: x.steps })))}`);
  assert.equal(recipesOf('empty').length, 0);
});

test('缺陷：多道菜部分入库失败后，重试应能补齐', { todo: 'server.js:168-181 / 119-121' }, async () => {
  const token = await newToken('part');
  const url = 'http://xhslink.com/a/multi1';
  faults.failInsertTitle = '菜二-multi1';
  const a = await save(token, url);
  faults.failInsertTitle = null;
  check('第一次（第 2 道入库失败）', '500', a);
  const b = await save(token, url);
  check('重试', '补齐 2 道菜', b);
  console.log(`  库里: ${JSON.stringify(recipesOf('part').map((r) => r.title))}`);
  assert.equal(recipesOf('part').length, 2);
});

test('缺陷：链接后直接跟中文（无空格）时不应把中文并进链接', { todo: 'server.js:774 / App.jsx:65' }, async () => {
  const token = await newToken('glue');
  const r = await save(token, 'http://xhslink.com/a/glue1复制后打开小红书');
  check('链接粘中文', '抓取 http://xhslink.com/a/glue1', r);
  console.log(`  落库 source_url: ${recipesOf('glue')[0]?.source_url}`);
  assert.equal(recipesOf('glue')[0]?.source_url, 'http://xhslink.com/a/glue1');
});

test('缺陷：新用户并发分享两个链接，只应建一个默认文件夹', { todo: 'server.js:802 / db.js:521-531' }, async () => {
  const token = await newToken('race');
  faults.folderDelayMs = 100;
  try {
    await Promise.all([save(token, 'http://xhslink.com/a/race1'), save(token, 'http://xhslink.com/a/race2')]);
  } finally {
    faults.folderDelayMs = 0;
  }
  const folders = db.folders.filter((f) => f.owner_id === 'user-race');
  console.log(`  文件夹: ${JSON.stringify(folders.map((f) => [f.id, f.name]))}，菜谱分到: ${JSON.stringify(recipesOf('race').map((r) => r.folder_id))}`);
  assert.equal(folders.length, 1);
});

// ─── 汇总证明（放最后）──────────────────────────────────────────────────────
test('整个测试期间没有访问真实外部服务，日志里没有令牌', () => {
  const count = {};
  for (const l of output.match(/\[net-guard\] .*/g) || []) count[l] = (count[l] || 0) + 1;
  const hosts = {};
  for (const m of output.matchAll(/\[fake-xhs\] (FETCH|IMAGE|BLOCK)(?: cookie=(\S+))? (\S+)/g)) {
    const key = `${m[1]} ${new URL(m[3]).host}${m[2] ? ` cookie=${m[2]}` : ''}`;
    hosts[key] = (hosts[key] || 0) + 1;
  }
  console.log('  TCP 出站汇总:', count);
  console.log('  假 fetch 拦下并伪造的请求:', hosts);
  console.log('  桩端口:', stubPorts, '假 Supabase 请求数:', log.length, '假 Claude 请求数:', claudeCalls.length);
  const allowed = [`[net-guard] ALLOW 127.0.0.1:${stubPorts.supabase}`, `[net-guard] ALLOW 127.0.0.1:${stubPorts.claude}`];
  assert.ok(Object.keys(count).length > 0);
  for (const l of Object.keys(count)) assert.ok(allowed.includes(l), l);
  assert.ok(Object.keys(hosts).every((k) => !k.startsWith('BLOCK')));
  for (const { token } of db.api_tokens) assert.ok(!output.includes(token), '日志不应含令牌');
});
