import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { loadConfig } from '../dist/services/config.js';
import { ActualEngine } from '../dist/services/engine.js';
import { registerTools } from '../dist/tools/index.js';

async function parseRequest(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 262144) throw new Error('Request is too large');
    chunks.push(chunk);
  }
  const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw new Error('Expected one JSON-RPC message');
  }
  const stack = [[message, 0]];
  let values = 0;
  while (stack.length) {
    const [value, depth] = stack.pop();
    if (++values > 12000 || depth > 16) throw new Error('Request is too complex');
    if (value && typeof value === 'object') {
      for (const child of Object.values(value)) stack.push([child, depth + 1]);
    }
  }
  return message;
}

function writerTools(engine, config) {
  const standard = new Set();
  registerTools({ registerTool: name => standard.add(name) }, engine, { ...config, enableWrite: false });
  const tools = new Map();
  registerTools({
    registerTool(name, definition, handler) {
      if (!standard.has(name) || name === 'actual_sync_now') {
        tools.set(name, { definition, handler });
      }
    },
  }, engine, config);
  if (tools.size !== 36 || !tools.has('actual_run_bank_sync') || !tools.has('actual_sync_now')) {
    throw new Error('Unexpected writer tool catalog');
  }
  return tools;
}

async function main() {
  process.umask(0o077);
  const settings = JSON.parse(await readFile('/config/writer.json', 'utf8'));
  if (!/^[a-f0-9]{64}$/.test(settings.token)) throw new Error('Invalid writer bearer');
  const expectedAuth = Buffer.from(`Bearer ${settings.token}`);
  Object.assign(process.env, {
    ACTUAL_SERVER_URL: settings.serverUrl,
    ACTUAL_PASSWORD: settings.password,
    ACTUAL_BUDGET_SYNC_ID: settings.syncId,
    ACTUAL_DATA_DIR: '/state/cache',
    ACTUAL_ENABLE_WRITE: 'true',
  });
  const config = loadConfig();
  const engine = new ActualEngine(config);
  const tools = writerTools(engine, config);
  await engine.start();

  let active = 0;
  let tail = Promise.resolve();
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 30000 }, async (req, res) => {
    const authorization = Buffer.from(req.headers.authorization ?? '');
    if (authorization.length !== expectedAuth.length || !timingSafeEqual(authorization, expectedAuth)) {
      res.writeHead(401).end();
      return;
    }
    if (req.url !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    if (active >= 4) {
      res.writeHead(503).end();
      return;
    }
    active++;
    try {
      const message = await parseRequest(req);
      await handleMessage(req, res, message);
    } catch {
      if (!res.headersSent) res.writeHead(400).end();
      else res.destroy();
    } finally {
      active--;
    }
  });

  async function handleMessage(req, res, message) {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const mcp = new McpServer({ name: 'actual-budget-aperture-writer', version: '1.0.0' });
    for (const [name, { definition, handler }] of tools) {
      mcp.registerTool(name, definition, (...args) => {
        const result = tail.then(() => {
          if (res.destroyed) throw new Error('Request closed before operation started');
          return handler(...args);
        });
        tail = result.catch(() => {});
        return result;
      });
    }
    res.once('close', () => { void mcp.close().catch(() => {}); });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, message);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
      else res.destroy();
    }
  }

  const shutdown = () => {
    server.close();
    void tail.then(() => engine.stop()).then(() => process.exit(0), () => process.exit(1));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  server.listen(8799, '0.0.0.0', () => console.log(`Actual Budget writer ready with ${tools.size} tools`));
}

main().catch(() => {
  console.error('Actual Budget writer failed to initialize');
  process.exit(1);
});
