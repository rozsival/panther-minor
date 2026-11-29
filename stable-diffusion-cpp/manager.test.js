import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import test from 'node:test';

import {
  beginTrackedRequest,
  endTrackedRequest,
  getActiveProxyRequests,
  isActive,
  recordActivity,
  resetActivityTracking,
} from './manager.js';

async function withEnv(name, value, callback) {
  const previous = process.env[name];
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }

  const restore = () => {
    if (previous === undefined) {
      delete process.env[name];
      return;
    }
    process.env[name] = previous;
  };

  try {
    return await callback();
  } finally {
    restore();
  }
}

test('isActive returns true when SD_CPP_SLEEP_IDLE_SECONDS is 0 (disabled)', async () => {
  await withEnv('SD_CPP_SLEEP_IDLE_SECONDS', '0', () => {
    resetActivityTracking();
    assert.ok(isActive());
  });
});

test('recordActivity marks the server as active in idle mode', async () => {
  await withEnv('SD_CPP_SLEEP_IDLE_SECONDS', '1', () => {
    resetActivityTracking();
    recordActivity();
    assert.ok(isActive());
  });
});

test('tracked proxy requests keep the manager active until the response closes', async () => {
  await withEnv('SD_CPP_SLEEP_IDLE_SECONDS', '1', () => {
    resetActivityTracking();
    beginTrackedRequest();
    assert.equal(getActiveProxyRequests(), 1);
    assert.ok(isActive());

    endTrackedRequest();
    assert.equal(getActiveProxyRequests(), 0);
    assert.equal(isActive(), false);
  });
});

test('endTrackedRequest never drops the in-flight counter below zero', () => {
  resetActivityTracking();
  endTrackedRequest();
  assert.equal(getActiveProxyRequests(), 0);
});

// -- Client hang-ups and upstream deaths, end to end -------------------------
// The manager reads SD_SERVER_URL/PORT at module load, so these cases spawn a
// real `node manager.js` against a fake sd-server on an ephemeral port. A
// request that is never released keeps /status reporting active forever.

// Fake sd-server driven per image request by `onImage(req, res)`. Records each
// image request and whether its response was closed before it finished.
function startScriptedUpstream({ onImage }) {
  const sockets = new Set();
  const images = [];
  const server = createHttpServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const entry = { closedEarly: false };
      images.push(entry);
      res.on('close', () => {
        entry.closedEarly = !res.writableFinished;
      });
      onImage(req, res);
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        close: () => {
          for (const socket of sockets) {
            socket.destroy();
          }
          return new Promise((done) => server.close(done));
        },
        images,
        url: `http://127.0.0.1:${server.address().port}`,
      });
    });
  });
}

async function reserveFreePort() {
  const probe = createTcpServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startManagerAgainst(upstream, env = {}) {
  const port = await reserveFreePort();
  const child = spawn(process.execPath, ['manager.js'], {
    cwd: new URL('.', import.meta.url).pathname,
    env: {
      ...process.env,
      LOG_LEVEL: 'debug',
      PORT: String(port),
      PROXY_TIMEOUT_SECONDS: '30',
      SD_CPP_SLEEP_IDLE_SECONDS: '0',
      SD_SERVER_URL: upstream.url,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let buffer = '';
  const append = (chunk) => {
    buffer += chunk.toString();
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);

  const started = await waitFor(() => buffer.includes('server_started'), 10_000);
  if (!started) {
    child.kill('SIGKILL');
    throw new Error(`sd-manager never became ready: ${buffer}`);
  }
  return { child, log: () => buffer, port };
}

async function activeProxyRequests(port) {
  return (await (await fetch(`http://127.0.0.1:${port}/status`)).json()).activeProxyRequests;
}

function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  const poll = async () => {
    if (await predicate()) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    return poll();
  };
  return poll();
}

function postImage(port, { signal } = {}) {
  return fetch(`http://127.0.0.1:${port}/v1/images/generations`, {
    body: JSON.stringify({ prompt: 'a panther' }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
    signal,
  });
}

test('a finished image request is proxied and released', async () => {
  const upstream = await startScriptedUpstream({
    onImage: (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"data":[]}');
    },
  });
  const { child, port } = await startManagerAgainst(upstream);

  try {
    const response = await postImage(port);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { data: [] });
    assert.ok(await waitFor(async () => (await activeProxyRequests(port)) === 0));
  } finally {
    child.kill('SIGKILL');
    await upstream.close();
  }
});

test('a client hanging up mid-generation is released and the upstream request closed', async () => {
  const upstream = await startScriptedUpstream({
    onImage: () => {
      // Still generating.
    },
  });
  const { child, port, log } = await startManagerAgainst(upstream);

  try {
    await assert.rejects(postImage(port, { signal: AbortSignal.timeout(300) }));

    assert.ok(
      await waitFor(async () => (await activeProxyRequests(port)) === 0),
      'the request must stop counting as active as soon as the client hangs up'
    );
    assert.ok(
      await waitFor(() => upstream.images[0]?.closedEarly),
      'the upstream request must be closed, nobody will read the image'
    );
    assert.match(log(), /client_closed_before_response/u);
  } finally {
    child.kill('SIGKILL');
    await upstream.close();
  }
});

test('a client that hangs up before a late, two-part upstream answer is still released', async () => {
  // The client leaves first, then sd-server sends its headers and, in a later
  // write, the body. Before the fix no release event fired at all.
  const upstream = await startScriptedUpstream({
    onImage: (_req, res) => {
      setTimeout(() => {
        if (res.destroyed) {
          return;
        }
        res.writeHead(200, { 'content-length': '2', 'content-type': 'application/json' });
        res.flushHeaders();
        setTimeout(() => res.end('{}'), 100);
      }, 400);
    },
  });
  const { child, port } = await startManagerAgainst(upstream);

  try {
    await assert.rejects(postImage(port, { signal: AbortSignal.timeout(200) }));
    // Past the point where the upstream would have answered.
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.equal(await activeProxyRequests(port), 0);
  } finally {
    child.kill('SIGKILL');
    await upstream.close();
  }
});

test('sd-server dying mid-response ends the client response and releases the request', async () => {
  const upstream = await startScriptedUpstream({
    onImage: (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"data":[');
      setTimeout(() => res.socket.destroy(), 100);
    },
  });
  const { child, port, log } = await startManagerAgainst(upstream);

  try {
    const response = await postImage(port, { signal: AbortSignal.timeout(5000) });
    const startedAt = Date.now();
    await assert.rejects(response.text(), (error) => error.name !== 'TimeoutError');
    assert.ok(Date.now() - startedAt < 2000, 'the client must see the response break, not wait for its own timeout');

    assert.match(log(), /proxy_upstream_closed_mid_response/u);
    assert.equal(await activeProxyRequests(port), 0);
  } finally {
    child.kill('SIGKILL');
    await upstream.close();
  }
});

test('a wedged sd-server is cut off by PROXY_TIMEOUT_SECONDS with 502', async () => {
  const upstream = await startScriptedUpstream({
    onImage: () => {
      // Never answers.
    },
  });
  const { child, port, log } = await startManagerAgainst(upstream, { PROXY_TIMEOUT_SECONDS: '1' });

  try {
    const startedAt = Date.now();
    const response = await postImage(port, { signal: AbortSignal.timeout(15_000) });
    assert.equal(response.status, 502);
    assert.ok(Date.now() - startedAt < 10_000);
    assert.match(log(), /proxy_upstream_timeout/u);
    assert.equal(await activeProxyRequests(port), 0);
  } finally {
    child.kill('SIGKILL');
    await upstream.close();
  }
});
