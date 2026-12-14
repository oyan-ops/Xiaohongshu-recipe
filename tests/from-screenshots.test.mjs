// POST /api/recipe/from-screenshots 的接口测试。Supabase 和 Claude 都是本地桩。
// 运行：node --test --test-reporter=spec tests/from-screenshots.test.mjs
//
// 隔离措施：
//  - 后端进程的环境变量从零构造，不继承当前 shell；地址和密钥全是假值。
//  - cwd 是空的临时目录，dotenv 读不到 backend/.env。
//  - tests/helpers/net-guard.mjs 拦掉一切非回环连接，并记录每次连接目标。
//
// 标了 todo 的用例是已确认的缺陷：断言写的是期望行为，目前会失败，但不让整套变红。
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_JS = fileURLToPath(new URL('../backend/server.js', import.meta.url));
const GUARD = new URL('./helpers/net-guard.mjs', import.meta.url).href;
const STARTUP_TIMEOUT_MS = 8 * 60 * 1000;

const USER_ID = '00000000-0000-4000-8000-000000000001';
const FOLDER_ID = '00000000-0000-4000-8000-0000000000f1';
const TOKEN = 'fake-user-token';

// 两张内容和类型都不同的小图，用来区分封面取的是哪一张。
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpQwwAAAABJRU5ErkJggg==';
const JPG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.from('second-screenshot'), 0xff, 0xd9]).toString('base64');
const TWO_IMAGES = [
  { mediaType: 'image/png', data: PNG_B64 },
  { mediaType: 'image/jpeg', data: JPG_B64 },
];
const sha16 = (buf) => createHash('sha1').update(buf).digest('hex').slice(0, 16);

// ─── 桩 ──────────────────────────────────────────────────────────────────────
const stub = {
  supabase: [], claude: [],        // 每个测试开始前清空
  modelText: '', claudeStatus: 200,
  failUpload: false, failInsertNumber: 0,
};
const totals = { supabase: 0, claude: 0 };
const rows = [];

const readBody = (req) => new Promise((resolve) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks)));
});
const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
};

async function supabaseHandler(req, res) {
  const body = await readBody(req);
  const { pathname } = new URL(req.url, 'http://stub');
  stub.supabase.push({ method: req.method, path: pathname, headers: req.headers, body });
  totals.supabase++;

  if (pathname === '/auth/v1/user') {
    return req.headers.authorization === `Bearer ${TOKEN}`
      ? send(res, 200, { id: USER_ID, email: 'tester@example.test', aud: 'authenticated' })
      : send(res, 401, { code: 401, msg: 'invalid JWT' });
  }
  if (pathname === '/rest/v1/folders' && req.method === 'GET') {
    return send(res, 200, [{ id: FOLDER_ID, name: '我的食谱', owner_id: USER_ID, position: 0 }]);
  }
  if (pathname === '/rest/v1/folder_members') return send(res, 200, []);
  if (pathname === '/rest/v1/recipes' && req.method === 'PATCH') return send(res, 204);
  if (pathname === '/rest/v1/recipes' && req.method === 'POST') {
    const inserts = stub.supabase.filter((c) => c.method === 'POST' && c.path === '/rest/v1/recipes').length;
    if (inserts === stub.failInsertNumber) return send(res, 500, { message: 'stub insert failure' });
    const row = { ...JSON.parse(body), id: `recipe-${rows.length + 1}` };
    rows.push(row);
    return send(res, 201, row);
  }
  if (pathname.startsWith('/storage/v1/object/recipe-covers/')) {
    return stub.failUpload
      ? send(res, 500, { statusCode: '500', error: 'Internal', message: 'stub upload failure' })
      : send(res, 200, { Key: pathname.slice('/storage/v1/object/'.length) });
  }
  return send(res, 404, { message: `stub: unhandled ${req.method} ${pathname}` });
}

async function claudeHandler(req, res) {
  const body = await readBody(req);
  stub.claude.push({ method: req.method, path: req.url, headers: req.headers, body: JSON.parse(body || '{}') });
  totals.claude++;
  if (stub.claudeStatus !== 200) {
    res.setHeader('x-should-retry', 'false');
    return send(res, stub.claudeStatus, { type: 'error', error: { type: 'api_error', message: 'stub claude failure' } });
  }
  return send(res, 200, {
    id: 'msg_stub', type: 'message', role: 'assistant', model: 'stub', stop_reason: 'end_turn',
    content: [{ type: 'text', text: stub.modelText }],
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

// ─── 启停 ────────────────────────────────────────────────────────────────────
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const supabaseStub = createServer(supabaseHandler);
const claudeStub = createServer(claudeHandler);
let server, output = '', base, supabaseUrl, stubPorts, workDir;

before(async () => {
  const supabasePort = await listen(supabaseStub);
  const claudePort = await listen(claudeStub);
  stubPorts = { supabasePort, claudePort };
  supabaseUrl = `http://127.0.0.1:${supabasePort}`;
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  base = `http://127.0.0.1:${port}`;
  workDir = mkdtempSync(join(tmpdir(), 'from-screenshots-'));

  const env = {
    PATH: process.env.PATH,
    HOME: workDir,
    DOTENV_CONFIG_PATH: join(workDir, 'no-such-env'),
    SUPABASE_URL: supabaseUrl,
    SUPABASE_SECRET_KEY: 'fake-service-key',
    ANTHROPIC_API_KEY: 'fake-anthropic-key',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${claudePort}`,
    XHS_COOKIES: 'fake=1',
    PORT: String(port),
  };
  console.log('backend env:', JSON.stringify({ ...env, PATH: '(inherited)' }));
  server = spawn(process.execPath, ['--import', GUARD, SERVER_JS], { cwd: workDir, env });
  console.log(`server pid ${server.pid}`);

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`启动超时：\n${output}`)), STARTUP_TIMEOUT_MS);
    const onData = (chunk) => {
      output += chunk;
      if (output.includes('Recipe API running')) { clearTimeout(timer); resolve(); }
    };
    server.stdout.on('data', onData);
    server.stderr.on('data', onData);
    server.once('exit', (code) => { clearTimeout(timer); reject(new Error(`服务提前退出 ${code}：\n${output}`)); });
  });
}, { timeout: STARTUP_TIMEOUT_MS + 10_000 });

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

beforeEach(() => {
  Object.assign(stub, { supabase: [], claude: [], modelText: '', claudeStatus: 200, failUpload: false, failInsertNumber: 0 });
  rows.length = 0;
});

// ─── 工具 ────────────────────────────────────────────────────────────────────
async function post(payload, { token = TOKEN, raw } = {}) {
  const res = await fetch(`${base}/api/recipe/from-screenshots`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: raw ?? JSON.stringify(payload),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

const uploads = () => stub.supabase.filter((c) => c.path.startsWith('/storage/'));
const inserts = () => stub.supabase.filter((c) => c.method === 'POST' && c.path === '/rest/v1/recipes');
const recipe = (title, extra = {}) => ({ title, ingredients: [{ name: '鸡蛋', amount: '2个' }], steps: [{ step: 1, description: '打散' }], ...extra });
const modelReturns = (...recipes) => { stub.modelText = JSON.stringify({ recipes }); };

function report(name, expected, r) {
  const actual = JSON.stringify(r.body);
  console.log(`\n【${name}】\n  期望: ${expected}\n  实际: ${r.status} ${actual.length > 700 ? actual.slice(0, 700) + '…' : actual}`
    + `\n  桩调用: claude=${stub.claude.length} upload=${uploads().length} insert=${inserts().length}`);
}

async function rejects(name, payload, status, error, opts) {
  const r = await post(payload, opts);
  report(name, `${status} {"error":"${error}"}`, r);
  assert.equal(r.status, status);
  assert.deepEqual(r.body, { error });
  assert.equal(stub.claude.length, 0, '不应调用 Claude');
  assert.equal(uploads().length + inserts().length, 0, '不应写入');
}

// ─── 隔离自检 ────────────────────────────────────────────────────────────────
test('net-guard 会拦截非回环连接（阴性对照）', () => {
  // 192.0.2.0/24 是文档保留地址段，即使没拦住也到不了任何真实服务。
  const code = `try { await fetch('http://192.0.2.1/', { signal: AbortSignal.timeout(3000) }); console.log('REACHED'); }
    catch (e) { console.log('BLOCKED', e.cause?.message || e.message); }`;
  const r = spawnSync(process.execPath, ['--import', GUARD, '--input-type=module', '-e', code], { encoding: 'utf8', env: {} });
  console.log(`  ${r.stdout.trim()}`);
  assert.match(r.stdout, /BLOCKED net-guard/);
});

// ─── 指定场景 ────────────────────────────────────────────────────────────────
test('未登录（无 Authorization）→ 401', async () => {
  await rejects('未登录', { images: TWO_IMAGES }, 401, '未登录', { token: null });
  assert.equal(stub.supabase.length, 0);
});

test('无效 token → 401', async () => {
  await rejects('无效 token', { images: TWO_IMAGES }, 401, '登录已过期，请重新登录', { token: 'wrong' });
  assert.deepEqual(stub.supabase.map((c) => c.path), ['/auth/v1/user']);
});

test('0 张 → 400', async () => {
  await rejects('0 张', { images: [] }, 400, '请至少上传一张截图');
});

test('缺少 images 字段 → 400', async () => {
  await rejects('缺少 images', {}, 400, '请至少上传一张截图');
});

test('10 张 → 400', async () => {
  await rejects('10 张', { images: Array(10).fill(TWO_IMAGES[0]) }, 400, '最多上传 9 张截图');
});

test('9 张（上限）→ 200', async () => {
  modelReturns(recipe('蛋羹'));
  const r = await post({ images: Array(9).fill(TWO_IMAGES[0]) });
  report('9 张', '200，Claude 收到 9 个图片块', r);
  assert.equal(r.status, 200);
  assert.equal(stub.claude[0].body.messages[0].content.filter((b) => b.type === 'image').length, 9);
});

test('非法类型 image/gif → 400', async () => {
  await rejects('image/gif', { images: [{ mediaType: 'image/gif', data: PNG_B64 }] }, 400, '只支持 JPG、PNG、WebP 图片');
});

test('data 带 data: 前缀 → 400', async () => {
  await rejects('data: 前缀', { images: [{ mediaType: 'image/png', data: `data:image/png;base64,${PNG_B64}` }] }, 400, '图片数据缺失或格式错误');
});

test('folderId 不是字符串 → 400', async () => {
  await rejects('folderId=123', { images: TWO_IMAGES, folderId: 123 }, 400, '文件夹参数错误');
});

test('超大请求体（>10MB）→ 413 JSON', async () => {
  await rejects('超大请求体', { images: [{ mediaType: 'image/png', data: 'A'.repeat(11 * 1024 * 1024) }] },
    413, '上传内容太大，请压缩图片或减少张数');
  assert.equal(stub.supabase.length, 0);
});

test('损坏的 JSON → 400 JSON', async () => {
  await rejects('损坏 JSON', null, 400, '请求格式错误', { raw: '{"images":[' });
});

test('正常 2 张，imageIndex=1 → 封面用第 2 张', async () => {
  modelReturns(recipe('番茄炒蛋', { imageIndex: 1, difficulty: 2, effortMinutes: 15 }));
  const r = await post({ images: TWO_IMAGES });
  const key = `${sha16(Buffer.from(JPG_B64, 'base64'))}.jpg`;
  const cover = `${supabaseUrl}/storage/v1/object/public/recipe-covers/${key}`;
  report('正常 2 张 imageIndex=1', `200，count=1，coverImage=${cover}`, r);
  assert.equal(r.status, 200);
  assert.equal(r.body.success, true);
  assert.equal(r.body.count, 1);
  assert.equal(r.body.recipes[0].coverImage, cover);
  assert.equal(r.body.recipes[0].folderId, FOLDER_ID);
  assert.equal(r.body.recipes[0].sourceUrl, null);
  assert.equal(r.body.recipes[0].userId, USER_ID);

  assert.equal(uploads().length, 1);
  assert.equal(uploads()[0].path, `/storage/v1/object/recipe-covers/${key}`);
  assert.equal(uploads()[0].headers['content-type'], 'image/jpeg');
  assert.ok(uploads()[0].body.includes(Buffer.from(JPG_B64, 'base64')), '上传内容应是第 2 张');
  assert.ok(!uploads()[0].body.includes(Buffer.from(PNG_B64, 'base64')), '上传内容不应含第 1 张');

  assert.equal(stub.claude.length, 1);
  const call = stub.claude[0];
  assert.equal(call.path, '/v1/messages');
  assert.equal(call.headers['x-api-key'], 'fake-anthropic-key');
  assert.deepEqual(call.body.messages[0].content.slice(0, 2).map((b) => [b.source.media_type, b.source.data]),
    TWO_IMAGES.map((i) => [i.mediaType, i.data]));
  console.log(`  Claude 请求: ${call.method} ${call.path} model=${call.body.model} x-api-key=${call.headers['x-api-key']}`);
  console.log(`  Supabase 请求: ${stub.supabase.map((c) => `${c.method} ${c.path}`).join(' | ')}`);
});

test('imageIndex 越界 → 封面回退到第 1 张', async () => {
  modelReturns(recipe('蛋羹', { imageIndex: 5 }));
  const r = await post({ images: TWO_IMAGES });
  report('imageIndex=5', '200，封面用第 1 张（.png）', r);
  assert.equal(r.status, 200);
  assert.ok(r.body.recipes[0].coverImage.endsWith(`${sha16(Buffer.from(PNG_B64, 'base64'))}.png`));
});

test('模型返回空 recipes → 422', async () => {
  stub.modelText = '{"recipes": []}';
  const r = await post({ images: TWO_IMAGES });
  report('空 recipes', '422 {"error":"没有从截图中识别出菜谱"}', r);
  assert.equal(r.status, 422);
  assert.deepEqual(r.body, { error: '没有从截图中识别出菜谱' });
  assert.equal(stub.claude.length, 1);
  assert.equal(uploads().length + inserts().length, 0);
});

test('封面上传失败 → 200，coverImage=null，菜谱照常保存', async () => {
  stub.failUpload = true;
  modelReturns(recipe('番茄炒蛋', { imageIndex: 1 }));
  const r = await post({ images: TWO_IMAGES });
  report('封面上传失败', '200，coverImage=null，insert=1', r);
  assert.equal(r.status, 200);
  assert.equal(r.body.recipes[0].coverImage, null);
  assert.equal(uploads().length, 1);
  assert.equal(inserts().length, 1);
  assert.equal(JSON.parse(inserts()[0].body).cover_image, null);
});

test('Claude 报错 → 500 通用文案，不泄露内部信息', async () => {
  stub.claudeStatus = 500;
  const r = await post({ images: TWO_IMAGES });
  report('Claude 500', '500 {"error":"识别失败，请稍后重试"}', r);
  assert.equal(r.status, 500);
  assert.deepEqual(r.body, { error: '识别失败，请稍后重试' });
  assert.equal(inserts().length, 0);
});

test('模型返回 ```json 代码块 → 仍能解析', async () => {
  stub.modelText = '```json\n' + JSON.stringify({ recipes: [recipe('蛋羹')] }) + '\n```';
  const r = await post({ images: TWO_IMAGES });
  report('代码块包裹', '200', r);
  assert.equal(r.status, 200);
});

// ─── 已确认缺陷（todo）──────────────────────────────────────────────────────
test('缺陷：第 2 道菜入库失败时，不应留下半套数据却报失败', { todo: 'server.js:242-260' }, async () => {
  stub.failInsertNumber = 2;
  modelReturns(recipe('菜一'), recipe('菜二'));
  const r = await post({ images: TWO_IMAGES });
  report('部分入库失败', '要么全部不保存，要么响应告知已保存的部分', r);
  console.log(`  已入库: ${JSON.stringify(rows.map((x) => x.title))}`);
  assert.ok(rows.length === 0 || r.body.recipes?.length === rows.length,
    `响应 ${r.status} 报失败，但库里已有 ${rows.length} 条`);
});

test('缺陷：模型用纯文字回复“没有菜谱”时应返回 422', { todo: 'server.js:229-236' }, async () => {
  stub.modelText = '这些截图里没有菜谱。';
  const r = await post({ images: TWO_IMAGES });
  report('纯文字回复', '422', r);
  assert.equal(r.status, 422);
});

test('缺陷：模型按提示词第 38 行直接返回两道菜的数组时应能保存', { todo: 'server.js:38 / 66-69' }, async () => {
  stub.modelText = JSON.stringify([recipe('菜一'), recipe('菜二')]);
  const r = await post({ images: TWO_IMAGES });
  report('顶层数组', '200，count=2', r);
  assert.equal(r.status, 200);
  assert.equal(r.body.count, 2);
});

// ─── 汇总证明（放最后）──────────────────────────────────────────────────────
test('整个测试期间后端的出站连接只指向本地桩', () => {
  const lines = output.match(/\[net-guard\] .*/g) || [];
  const count = {};
  for (const l of lines) count[l] = (count[l] || 0) + 1;
  console.log('\n出站连接汇总:', count);
  console.log('桩端口:', stubPorts, '桩累计请求数:', totals);
  const allowed = [`127.0.0.1:${stubPorts.supabasePort}`, `127.0.0.1:${stubPorts.claudePort}`];
  assert.ok(lines.length > 0, 'net-guard 应记录到连接');
  for (const l of lines) assert.ok(allowed.some((a) => l === `[net-guard] ALLOW ${a}`), l);
  assert.ok(totals.supabase > 0 && totals.claude > 0);
});
