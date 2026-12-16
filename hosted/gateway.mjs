import http from 'node:http';
import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
export async function bounded(stream, max) {
  let n = 0,
    out = [];
  for await (const c of stream) {
    n += c.length;
    if (n > max) throw Error('size');
    out.push(c);
  }
  return Buffer.concat(out);
}
// SyncRequest protobuf: messages=1 is always forbidden, including empty envelopes.
// Fail closed on unknown fields, duplicates, non-length-delimited values and malformed wire data.
// SDK downloads can replay historical CRDT envelopes. Drop those locally; the
// separate egress gateway still independently rejects every write-bearing request.
export function readOnlySync(b) {
  let i = 0,
    out = [],
    seen = new Set();
  const vint = () => {
    let n = 0,
      s = 0;
    for (let j = 0; j < 5; j++) {
      if (i >= b.length) throw Error('proto');
      const x = b[i++];
      n += (x & 127) * 2 ** s;
      if (!(x & 128)) return n;
      s += 7;
    }
    throw Error('proto');
  };
  if (b.length > 4194304) throw Error('size');
  while (i < b.length) {
    const start = i,
      tag = vint(),
      f = tag >>> 3;
    if ((tag & 7) !== 2 || ![1, 2, 3, 5, 6].includes(f) || (f !== 1 && seen.has(f))) throw Error('proto');
    seen.add(f);
    const n = vint();
    if (n > 4194304 || i + n > b.length || (f !== 1 && n > 256)) throw Error('proto');
    i += n;
    if (f !== 1) out.push(b.subarray(start, i));
  }
  return Buffer.concat(out);
}
export function readSync(b, cfg, fileId) {
  let i = 0,
    m = {};
  const vint = () => {
    let n = 0,
      s = 0;
    for (let j = 0; j < 5; j++) {
      if (i >= b.length) throw Error('proto');
      const x = b[i++];
      n += (x & 127) * 2 ** s;
      if (!(x & 128)) return n;
      s += 7;
    }
    throw Error('proto');
  };
  while (i < b.length) {
    const tag = vint(),
      f = tag >>> 3;
    if ((tag & 7) !== 2 || ![2, 3, 5, 6].includes(f) || f in m) throw Error('write');
    const n = vint();
    if (n > 256 || i + n > b.length) throw Error('proto');
    m[f] = b.subarray(i, i + n).toString('utf8');
    i += n;
  }
  if (!fileId || m[2] !== fileId || m[3] !== cfg.syncId || !m[6]) throw Error('scope');
  return m;
}
export function createGateway(cfg, upstream = fetch) {
  let fileId = cfg.fileId || null;
  // The reader calls back through this gateway for each snapshot and sync.
  // Queued MCP requests must leave room for those calls to finish.
  const active = { mcp: 0, actual: 0 };
  const stats = {
    allowed: 0,
    blocked: 0,
    sync_pulls: 0,
    mutating_sync_forwarded: 0,
    routes: {},
    outcomes: {}
  };
  const server = http.createServer({ maxHeaderSize: 8192, requestTimeout: 20000 }, async (req, res) => {
    let slot;
    function reserve(route) {
      if (active[route] >= 4) return false;
      active[route]++;
      slot = route;
      return true;
    }
    const send = (s, v) => {
      const tail = req.url.split('/').pop();
      const label = [
        'sync',
        'info',
        'needs-bootstrap',
        'login',
        'validate',
        'list-user-files',
        'download-user-file',
        'get-user-file-info',
        'user-get-key',
        '_health'
      ].includes(tail)
        ? tail
        : 'unknown';
      stats.outcomes[label + ':' + s] = (stats.outcomes[label + ':' + s] || 0) + 1;
      res.writeHead(s, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(v));
    };
    try {
      if (req.url === '/mcp') {
        const expected = Buffer.from('Bearer ' + cfg.mcpToken),
          auth = Buffer.from(req.headers.authorization || '');
        if (auth.length !== expected.length || !timingSafeEqual(auth, expected))
          return send(401, { error: 'unauthorized' });
        if (req.method !== 'POST') return send(405, { error: 'method' });
        if (!reserve('mcp')) return send(503, { error: 'busy' });
        const body = await bounded(req, 16384);
        const r = await upstream(cfg.mcpService + '/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.mcpToken },
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(20000)
        });
        if (r.status >= 300 && r.status < 400) return send(502, { error: 'redirect' });
        const data = await bounded(r.body, 2097152);
        res.writeHead(r.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(data);
        return;
      }
      if (!req.url.startsWith('/' + cfg.pathToken + '/')) return send(401, { error: 'unauthorized' });
      const path = req.url.slice(cfg.pathToken.length + 1);
      if (req.method === 'GET' && path === '/_health') return send(200, stats);
      const allowedGet = [
        '/info',
        '/account/needs-bootstrap',
        '/account/login-methods',
        '/account/validate',
        '/sync/list-user-files',
        '/sync/download-user-file',
        '/sync/get-user-file-info'
      ];
      if (
        !(
          (req.method === 'GET' && allowedGet.includes(path)) ||
          (req.method === 'POST' && ['/account/login', '/sync/sync', '/sync/user-get-key'].includes(path))
        )
      ) {
        stats.blocked++;
        return send(403, { error: 'read_only' });
      }
      if (!reserve('actual')) return send(503, { error: 'busy' });
      let body = await bounded(req, path === '/sync/sync' ? 4194304 : 16384);
      if (path === '/sync/sync') {
        try {
          readSync(body, cfg, fileId);
        } catch {
          stats.blocked++;
          return send(403, { error: 'read_only_sync' });
        }
        stats.sync_pulls++;
      }
      if (path === '/account/login') {
        const j = JSON.parse(body);
        if (
          j.password !== cfg.password ||
          j.loginMethod !== 'password' ||
          Object.keys(j).some((k) => !['password', 'loginMethod'].includes(k))
        )
          return send(403, { error: 'login_scope' });
      }
      if (
        ['/sync/download-user-file', '/sync/get-user-file-info'].includes(path) &&
        (!fileId || req.headers['x-actual-file-id'] !== fileId)
      )
        return send(403, { error: 'file_scope' });
      if (path === '/sync/user-get-key') {
        const j = JSON.parse(body);
        if (!fileId || j.fileId !== fileId || Object.keys(j).some((k) => !['fileId', 'token'].includes(k)))
          return send(403, { error: 'file_scope' });
      }
      const headers = {};
      for (const k of ['content-type', 'x-actual-token', 'x-actual-file-id'])
        if (req.headers[k]) headers[k] = req.headers[k];
      const r = await upstream(cfg.upstream + path, {
        method: req.method,
        headers,
        body: req.method === 'POST' ? body : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(20000)
      });
      if (r.status >= 300 && r.status < 400) return send(502, { error: 'redirect' });
      let data = await bounded(r.body, path === '/sync/download-user-file' ? 67108864 : 4194304);
      if (path === '/sync/list-user-files' && r.ok) {
        const j = JSON.parse(data);
        if (!Array.isArray(j.data)) throw Error('shape');
        j.data = j.data.filter((f) => f.groupId === cfg.syncId);
        if (j.data.length !== 1) throw Error('budget_scope');
        fileId = j.data[0].fileId;
        data = Buffer.from(JSON.stringify(j));
      }
      stats.allowed++;
      stats.routes[path] = (stats.routes[path] || 0) + 1;
      res.writeHead(r.status, {
        'content-type': r.headers.get('content-type') || 'application/octet-stream',
        'cache-control': 'no-store'
      });
      res.end(data);
    } catch (e) {
      stats.last_error = { name: e.name, request_bytes: Number(req.headers['content-length'] || 0) };
      if (!res.headersSent) send(502, { error: 'upstream_failed' });
      else res.destroy();
    } finally {
      if (slot) active[slot]--;
    }
  });
  server.keepAliveTimeout = 3000;
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cfg = JSON.parse(readFileSync('/config/gateway.json'));
  createGateway(cfg).listen(8798, '0.0.0.0');
  console.log('actual read-only route gateway ready');
}
