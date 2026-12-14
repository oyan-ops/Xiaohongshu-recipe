// 后端冒烟测试：依赖升级后能启动、健康检查可用、受保护接口拒绝无令牌请求。
// 运行：node --test --test-reporter=spec tests/backend-smoke.test.mjs
// 只发这两个请求，不会触发 Claude 或 Supabase。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const STARTUP_TIMEOUT_MS = 8 * 60 * 1000;
const backendDir = fileURLToPath(new URL('../backend/', import.meta.url));

let server;
let output = '';

before(async () => {
  const startedAt = Date.now();
  // dotenv 不覆盖已存在的环境变量，所以这里的假值优先于任何 .env。
  server = spawn(process.execPath, ['server.js'], {
    cwd: backendDir,
    env: {
      ...process.env,
      SUPABASE_URL: 'http://127.0.0.1:1',
      SUPABASE_SECRET_KEY: 'dummy',
      ANTHROPIC_API_KEY: 'dummy',
      PORT: String(PORT),
    },
  });
  console.log(`server pid ${server.pid}`);

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`启动超时，输出：\n${output}`)), STARTUP_TIMEOUT_MS);
    const onData = (chunk) => {
      output += chunk;
      if (output.includes('Recipe API running')) {
        clearTimeout(timer);
        resolve();
      }
    };
    server.stdout.on('data', onData);
    server.stderr.on('data', onData);
    server.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`服务提前退出 code=${code} signal=${signal}，输出：\n${output}`));
    });
  });
  console.log(`startup took ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
}, { timeout: STARTUP_TIMEOUT_MS + 10_000 });

after(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill('SIGTERM');
    await exited;
  }
  console.log(`server output:\n${output.trim()}`);
  console.log(`server stopped, exitCode=${server?.exitCode} signal=${server?.signalCode}`);
});

test('启动时打印 Recipe API running', () => {
  assert.match(output, new RegExp(`Recipe API running on http://localhost:${PORT}`));
});

test('GET /api/health 返回 200 {"ok":true}', async () => {
  const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(10_000) });
  const body = await res.text();
  console.log(`GET /api/health -> ${res.status} ${body}`);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(body), { ok: true });
});

test('不带 Authorization 的 GET /api/recipes 返回 401', async () => {
  const res = await fetch(`${BASE}/api/recipes`, { signal: AbortSignal.timeout(10_000) });
  const body = await res.text();
  console.log(`GET /api/recipes -> ${res.status} ${body}`);
  assert.equal(res.status, 401);
  assert.deepEqual(JSON.parse(body), { error: '未登录' });
});
