// 用 `node --import` 预加载到被测后端进程：记录每一次出站 TCP 连接，
// 非本机回环地址一律拒绝。这样即使某个地址漏配假值，请求也发不出去。
import net from 'node:net';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const realConnect = net.Socket.prototype.connect;

net.Socket.prototype.connect = function guardedConnect(...args) {
  // net.connect() 传进来的是已归一化的数组 [options, cb]。
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const opts = typeof first === 'object' && first !== null
    ? first
    : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
  if (!opts.path) {
    const host = opts.host || 'localhost';
    const allowed = LOOPBACK.has(host);
    process.stderr.write(`[net-guard] ${allowed ? 'ALLOW' : 'BLOCK'} ${host}:${opts.port}\n`);
    if (!allowed) throw new Error(`net-guard: blocked outbound connection to ${host}:${opts.port}`);
  }
  return realConnect.apply(this, args);
};
