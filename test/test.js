const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const http2 = require('node:http2');
const https = require('node:https');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const gracefulShutdown = require('../lib/index.js');

function get(port) {
  return new Promise((resolve, reject) => {
    http
      .get({ port, agent: new http.Agent({ keepAlive: true }) }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ body, headers: res.headers }));
      })
      .on('error', reject);
  });
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, () => resolve(server.address().port)));
}

test('waits for in-flight request, runs hooks in order, accepts nothing afterwards', async () => {
  const events = [];
  const server = http.createServer((req, res) => {
    setTimeout(() => res.end('ok'), 300);
  });
  const port = await listen(server);

  const shutdown = gracefulShutdown(server, {
    forceExit: false,
    preShutdown: async () => { events.push('preShutdown'); },
    onShutdown: async () => { events.push('onShutdown'); },
    finally: (signal) => events.push('finally:' + signal),
  });

  const resPromise = get(port);
  await new Promise((r) => setTimeout(r, 50));
  const shutdownDone = shutdown();

  const res = await resPromise;
  assert.equal(res.body, 'ok');
  assert.equal(res.headers.connection, 'close');

  await shutdownDone;
  assert.deepEqual(events, ['preShutdown', 'onShutdown', 'finally:manual']);
  await assert.rejects(get(port));
});

test('force-kills hanging connections after timeout', async () => {
  const server = http.createServer(() => { /* never responds */ });
  const port = await listen(server);

  const shutdown = gracefulShutdown(server, { forceExit: false, timeout: 500 });

  const resPromise = get(port);
  await new Promise((r) => setTimeout(r, 50));

  await shutdown();
  await assert.rejects(resPromise);
});

test('runs finally and rejects with original error when onShutdown fails', async () => {
  const server = http.createServer((req, res) => res.end('ok'));
  await listen(server);

  const boom = new Error('boom');
  let finallySignal = null;
  const shutdown = gracefulShutdown(server, {
    forceExit: false,
    onShutdown: async () => { throw boom; },
    finally: (signal) => { finallySignal = signal; },
  });

  const err = await shutdown().catch((e) => e);
  assert.equal(err, boom);
  assert.equal(finallySignal, 'manual');
});

test('concurrent shutdown calls share one run', async () => {
  const server = http.createServer((req, res) => res.end('ok'));
  await listen(server);

  let preShutdownCalls = 0;
  const shutdown = gracefulShutdown(server, {
    forceExit: false,
    preShutdown: async () => {
      preShutdownCalls++;
      await new Promise((r) => setTimeout(r, 100));
    },
  });

  await Promise.all([shutdown(), shutdown()]);
  assert.equal(preShutdownCalls, 1);
});

test('rejects signals that cannot be intercepted', () => {
  const server = http.createServer();
  assert.throws(() => gracefulShutdown(server, { signals: 'SIGKILL' }));
  assert.throws(() => gracefulShutdown(server, { signals: 'SIGSTOP' }));
});

test('destroys idle keep-alive sockets immediately, shutdown resolves quickly', async () => {
  const server = http.createServer((req, res) => res.end('ok'));
  const port = await listen(server);

  const shutdown = gracefulShutdown(server, { forceExit: false, timeout: 5000 });

  await get(port);
  const start = Date.now();
  await shutdown();
  assert.ok(Date.now() - start < 2000, 'shutdown did not wait for idle socket');
  await assert.rejects(get(port));
});

test('rejected preShutdown allows retry and skips finally', async () => {
  const server = http.createServer((req, res) => res.end('ok'));
  const port = await listen(server);

  let calls = 0;
  let finallyCalled = false;
  const shutdown = gracefulShutdown(server, {
    forceExit: false,
    preShutdown: async () => {
      calls++;
      if (calls === 1) { throw new Error('flush failed'); }
    },
    finally: () => { finallyCalled = true; },
  });

  await assert.rejects(shutdown(), /flush failed/);
  assert.equal(finallyCalled, false);
  assert.equal((await get(port)).body, 'ok');

  await shutdown();
  assert.equal(calls, 2);
  assert.equal(finallyCalled, true);
});

test('undefined options keep defaults and sync hooks are allowed', async () => {
  const server = http.createServer((req, res) => {
    setTimeout(() => res.end('ok'), 300);
  });
  const port = await listen(server);

  const shutdown = gracefulShutdown(server, {
    forceExit: false,
    timeout: undefined,
    signals: undefined,
    preShutdown: () => {},
    onShutdown: () => {},
  });

  const resPromise = get(port);
  await new Promise((r) => setTimeout(r, 50));
  await shutdown();
  assert.equal((await resPromise).body, 'ok');
});

test('small timeout still waits for in-flight request', async () => {
  const server = http.createServer((req, res) => {
    setTimeout(() => res.end('ok'), 50);
  });
  const port = await listen(server);

  const shutdown = gracefulShutdown(server, { forceExit: false, timeout: 100 });

  const resPromise = get(port);
  await new Promise((r) => setTimeout(r, 20));
  await shutdown();
  assert.equal((await resPromise).body, 'ok');
});

test('forced shutdown does not hang on untracked connections', async () => {
  const server = http.createServer(() => { /* never responds */ });
  const port = await listen(server);

  const resPromise = get(port).catch(() => {});
  await new Promise((r) => setTimeout(r, 50));

  // attached after the connection exists, so it is not tracked
  const shutdown = gracefulShutdown(server, { forceExit: false, timeout: 300 });
  await shutdown();
  await resPromise;
});

test('https: in-flight request completes during shutdown', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hgs-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'key.pem',
      '-out', 'cert.pem', '-days', '1', '-subj', '/CN=localhost'], { cwd: tmp, stdio: 'ignore' });
  } catch {
    t.skip('openssl not available');
    return;
  }

  const server = https.createServer({
    key: fs.readFileSync(path.join(tmp, 'key.pem')),
    cert: fs.readFileSync(path.join(tmp, 'cert.pem')),
  }, (req, res) => {
    setTimeout(() => res.end('ok'), 300);
  });
  const port = await listen(server);

  const shutdown = gracefulShutdown(server, { forceExit: false });

  const resPromise = new Promise((resolve, reject) => {
    https.get({ port, rejectUnauthorized: false }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve(body));
    }).on('error', reject);
  });
  await new Promise((r) => setTimeout(r, 100));
  await shutdown();
  assert.equal(await resPromise, 'ok');
});

test('signal after failed preShutdown retries the shutdown (forceExit false)', async (t) => {
  const script = `
    const http = require('node:http');
    const gs = require(${JSON.stringify(require.resolve('../lib/index.js'))});
    const server = http.createServer();
    let calls = 0;
    gs(server, {
      forceExit: false,
      preShutdown: () => { if (++calls === 1) { throw new Error('flush failed'); } },
      finally: () => process.send('finally'),
    });
    server.listen(0, () => process.send('ready'));
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((r) => child.once('message', r));
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 200));
  child.kill('SIGTERM');
  const msg = await new Promise((r) => child.once('message', r));
  assert.equal(msg, 'finally');
  await new Promise((r) => child.once('exit', r));
});

test('signal arriving twice in quick succession does not force exit', async () => {
  const script = `
    const http = require('node:http');
    const gs = require(${JSON.stringify(require.resolve('../lib/index.js'))});
    const server = http.createServer();
    gs(server, { preShutdown: () => new Promise((r) => setTimeout(r, 300)) });
    server.listen(0, () => process.send('ready'));
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  await new Promise((r) => child.once('message', r));
  child.kill('SIGINT');
  setTimeout(() => child.kill('SIGINT'), 50);
  const code = await new Promise((r) => child.once('exit', r));
  assert.equal(code, 0);
});

function spawnServer(t, opts, onListen = '') {
  const script = `
    const http = require('node:http');
    const gs = require(${JSON.stringify(require.resolve('../lib/index.js'))});
    const server = http.createServer();
    const shutdown = gs(server, ${opts});
    server.listen(0, () => { ${onListen}; process.send('ready'); });
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  const exited = new Promise((r) => child.once('exit', r));
  return new Promise((r) => child.once('message', r)).then(() => ({ child, exited }));
}

test('second signal after one second forces exit with code 1', async (t) => {
  const { child, exited } = await spawnServer(t, '{ preShutdown: () => new Promise((r) => setTimeout(r, 5000)) }');
  child.kill('SIGINT');
  setTimeout(() => child.kill('SIGINT'), 1200);
  assert.equal(await exited, 1);
});

test('failing onShutdown exits with code 1', async (t) => {
  const { child, exited } = await spawnServer(t, '{ onShutdown: () => { throw new Error("boom"); } }');
  child.kill('SIGTERM');
  assert.equal(await exited, 1);
});

test('signal during manual shutdown waits for it instead of forcing exit', async (t) => {
  const { child, exited } = await spawnServer(t,
    '{ preShutdown: () => new Promise((r) => setTimeout(r, 500)) }', 'shutdown()');
  child.kill('SIGTERM');
  assert.equal(await exited, 0);
});

test('removes signal listeners after shutdown when forceExit is false', async () => {
  const before = process.listenerCount('SIGTERM');
  const server = http.createServer();
  await listen(server);
  const shutdown = gracefulShutdown(server, { forceExit: false });
  assert.equal(process.listenerCount('SIGTERM'), before + 1);
  await shutdown();
  assert.equal(process.listenerCount('SIGTERM'), before);
});

test('hanging onShutdown times out, runs finally and rejects', async () => {
  const server = http.createServer();
  await listen(server);
  let finallyCalled = false;
  const shutdown = gracefulShutdown(server, {
    forceExit: false,
    timeout: 200,
    onShutdown: () => new Promise(() => {}),
    finally: () => { finallyCalled = true; },
  });
  await assert.rejects(shutdown(), /onShutdown timed out/);
  assert.equal(finallyCalled, true);
});

test('hanging preShutdown times out and allows retry', async () => {
  const server = http.createServer();
  await listen(server);
  let calls = 0;
  const shutdown = gracefulShutdown(server, {
    forceExit: false,
    timeout: 200,
    preShutdown: () => (++calls === 1 ? new Promise(() => {}) : undefined),
  });
  await assert.rejects(shutdown(), /preShutdown timed out/);
  assert.equal(server.listening, true);
  await shutdown();
  assert.equal(server.listening, false);
});

test('process exits only after the last server is done', async (t) => {
  const { child, exited } = await spawnServer(t,
    '{ onShutdown: () => new Promise((_, reject) => setTimeout(reject, 300)) }', 'gs(http.createServer().listen(0))');
  child.kill('SIGTERM');
  assert.equal(await exited, 1);
});

test('failed preShutdown on signal still shuts down gracefully with code 1', async (t) => {
  const { child, exited } = await spawnServer(t,
    '{ preShutdown: () => { throw new Error("boom"); }, onShutdown: () => process.send("onShutdown") }');
  const message = new Promise((r) => child.once('message', r));
  child.kill('SIGTERM');
  assert.equal(await exited, 1);
  assert.equal(await message, 'onShutdown');
});

test('runs onShutdown when the server is not listening', async () => {
  let called = false;
  await gracefulShutdown(http.createServer(), { forceExit: false, onShutdown: () => { called = true; } })();
  assert.equal(called, true);
});

test('timeout 0 and Infinity do not cut off hooks', async () => {
  for (const timeout of [0, Infinity]) {
    const server = http.createServer();
    await listen(server);
    await gracefulShutdown(server, {
      forceExit: false,
      timeout,
      onShutdown: () => new Promise((r) => setTimeout(r, 50)),
    })();
  }
});

test('http2: finishes open streams and closes idle sessions', async (t) => {
  const server = http2.createServer((req, res) => setTimeout(() => res.end('ok'), 200));
  const port = await listen(server);
  const shutdown = gracefulShutdown(server, { forceExit: false, timeout: 3000 });
  const request = (client) => new Promise((resolve, reject) => {
    let body = '';
    client.request().on('data', (chunk) => (body += chunk)).on('end', () => resolve(body)).on('error', reject);
  });
  const [idle, active] = [0, 1].map(() => http2.connect(`http://localhost:${port}`).on('error', () => {}));
  t.after(() => [idle, active].forEach((client) => client.destroy()));

  await request(idle);
  const response = request(active);
  await new Promise((r) => setTimeout(r, 50));
  const start = Date.now();
  await shutdown();
  assert.ok(Date.now() - start < 2000, 'shutdown did not wait for idle session');
  assert.equal(await response, 'ok');
});

test('answers all pipelined requests', async () => {
  const server = http.createServer((req, res) => {
    res.write('x');
    setTimeout(() => res.end(), req.url === '/a' ? 100 : 300);
  });
  const port = await listen(server);
  const shutdown = gracefulShutdown(server, { forceExit: false });
  let data = '';
  const client = net.connect(port).on('data', (chunk) => (data += chunk));
  const closed = new Promise((r) => client.once('close', r));
  client.write('GET /a HTTP/1.1\r\nHost: x\r\n\r\nGET /b HTTP/1.1\r\nHost: x\r\n\r\n');
  await new Promise((r) => setTimeout(r, 50));
  await shutdown();
  await closed;
  assert.equal(data.match(/HTTP\/1.1 200/g).length, 2);
});
