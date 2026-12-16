import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGateway, readSync, readOnlySync } from './gateway.mjs';
const cfg = {
  upstream: 'https://fixture.invalid',
  pathToken: 'fixture-private-path',
  password: 'fixture-password',
  syncId: 'fixture-group'
};
const field = (n, s) => Buffer.concat([Buffer.from([n * 8 + 2, Buffer.byteLength(s)]), Buffer.from(s)]);
const valid = Buffer.concat([field(2, 'fixture-file'), field(3, cfg.syncId), field(6, 'fixture-timestamp')]);

for (const busyRoute of ['mcp', 'info']) {
  test(`four pending ${busyRoute} requests leave capacity for the other route`, async () => {
    const config = { ...cfg, mcpService: 'http://reader.invalid', mcpToken: 'fixture-token' };
    let release, signalFull;
    const hold = new Promise((resolve) => {
      release = resolve;
    });
    const full = new Promise((resolve) => {
      signalFull = resolve;
    });
    let active = 0;
    const server = createGateway(config, async (url) => {
      if (url.endsWith('/' + busyRoute) && ++active <= 4) {
        if (active === 4) signalFull();
        await hold;
      }
      return Response.json({ status: 'ok' });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const request = async (route) => {
      const response =
        route === 'mcp'
          ? await fetch(base + '/mcp', {
              method: 'POST',
              headers: { authorization: `Bearer ${config.mcpToken}` },
              body: '{}'
            })
          : await fetch(`${base}/${config.pathToken}/info`);
      await response.text();
      return response.status;
    };
    const pending = Array.from({ length: 4 }, () => request(busyRoute));
    try {
      // All four slots must be held before we check either limit.
      assert.equal(await Promise.race([full, ...pending]), undefined);
      assert.equal(await request(busyRoute), 503);
      assert.equal(await request(busyRoute === 'mcp' ? 'info' : 'mcp'), 200);
      release();
      assert.deepEqual(await Promise.all(pending), [200, 200, 200, 200]);
      assert.equal(await request(busyRoute), 200);
    } finally {
      release();
      await Promise.allSettled(pending);
      await new Promise((resolve) => server.close(resolve));
    }
  });
}

test('protobuf denies every message/unknown/duplicate/malformed/cross-account field', () => {
  assert.equal(readSync(valid, cfg, 'fixture-file')[3], cfg.syncId);
  for (const b of [
    Buffer.concat([Buffer.from([10, 0]), valid]),
    Buffer.concat([valid, field(7, 'x')]),
    Buffer.concat([valid, field(2, 'fixture-file')]),
    Buffer.from([255]),
    valid.subarray(0, valid.length - 1),
    Buffer.concat([field(2, 'wrong'), field(3, cfg.syncId), field(6, 'x')])
  ])
    assert.throws(() => readSync(b, cfg, 'fixture-file'));
});
test('route gateway read allowlist, auth, mutation denial, limits and redirect blocking', async () => {
  let calls = 0;
  const server = createGateway(cfg, async (url) => {
    calls++;
    if (url.endsWith('/list-user-files'))
      return Response.json({
        status: 'ok',
        data: [
          { groupId: cfg.syncId, fileId: 'fixture-file' },
          { groupId: 'other', fileId: 'other' }
        ]
      });
    if (url.endsWith('/info')) return Response.json({ build: { version: 'fixture' } });
    return Response.json({ status: 'ok' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = (path, method = 'GET', body) => fetch(base + '/' + cfg.pathToken + path, { method, body });
  try {
    assert.equal((await fetch(base + '/info')).status, 401);
    assert.equal((await request('/info')).status, 200);
    const files = await (await request('/sync/list-user-files')).json();
    assert.equal(files.data.length, 1);
    assert.equal((await request('/sync/sync', 'POST', valid)).status, 200);
    for (const path of [
      '/sync/upload-user-file',
      '/sync/reset-user-file',
      '/sync/delete-user-file',
      '/sync/user-create-key',
      '/account/bootstrap',
      '/account/change-password',
      '/simplefin/sync',
      '/sync/sync?bypass=1'
    ]) {
      const n = calls;
      assert.equal((await request(path, 'POST', '{}')).status, 403);
      assert.equal(calls, n);
    }
    let n = calls;
    assert.equal(
      (await request('/sync/sync', 'POST', Buffer.concat([Buffer.from([10, 0]), valid]))).status,
      403
    );
    assert.equal(calls, n);
    assert.equal((await request('/sync/sync', 'POST', 'x'.repeat(4194305))).status, 502);
    assert.equal(calls, n);
    assert.equal((await request('/sync/download-user-file')).status, 403);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
test('upstream oversized replies and redirects fail closed', async () => {
  for (const r of [
    new Response('x', { status: 302, headers: { location: 'https://wrong.invalid' } }),
    new Response('x'.repeat(4194305))
  ]) {
    const server = createGateway(cfg, async () => r);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      assert.equal(
        (await fetch('http://127.0.0.1:' + server.address().port + '/' + cfg.pathToken + '/info')).status,
        502
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test('SDK pull transformation removes historical messages and remains valid at independent gate', () => {
  const replay = Buffer.concat([field(1, 'historical-message'), valid]);
  assert.throws(() => readSync(replay, cfg, 'fixture-file'));
  assert.deepEqual(readOnlySync(replay), valid);
  assert.equal(readSync(readOnlySync(replay), cfg, 'fixture-file')[3], cfg.syncId);
  assert.throws(() => readOnlySync(Buffer.concat([replay, field(9, 'unknown')])));
});
