'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('loading the tracer leaves process-wide TLS verification unchanged', () => {
  const environment = {};
  const fakeModule = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'tracer.js'), 'utf8'), {
    require: () => ({}),
    process: { env: environment },
    module: fakeModule,
  });
  assert.equal(environment.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
  assert.equal(typeof fakeModule.exports, 'function');
});

test('example trusts only its local certificate and verifies the hostname', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otel-https-test-'));
  let server;
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-keyout', path.join(dir, 'localhost-key.pem'),
      '-out', path.join(dir, 'localhost-cert.pem'),
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    ], { stdio: 'ignore' });

    const tracer = {
      startSpan: () => ({ end() {}, addEvent() {}, spanContext: () => ({ traceId: 'test' }) }),
    };
    const api = {
      context: { active: () => ({}), with: (_context, fn) => fn() },
      trace: { getSpan: () => tracer.startSpan(), setSpan: () => ({}) },
    };
    const source = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
    let response;
    let rejectResponse;
    const received = new Promise((resolve, reject) => {
      response = resolve;
      rejectResponse = reject;
    });
    const mockConsole = { log: value => { if (value === 'Hello World!') response(value); } };
    const requireFor = overrides => name => {
      if (Object.prototype.hasOwnProperty.call(overrides, name)) return overrides[name];
      return require(name);
    };
    const serverHttps = {
      createServer: (...args) => {
        server = https.createServer(...args);
        const listen = server.listen.bind(server);
        server.listen = (_port, callback) => listen(0, '127.0.0.1', callback);
        return server;
      },
    };
    vm.runInNewContext(source('server.js'), {
      require: requireFor({ '@opentelemetry/api': api, './tracer': () => tracer, https: serverHttps }),
      __dirname: dir,
      console: mockConsole,
      setTimeout: fn => fn(),
    });
    await new Promise(resolve => server.once('listening', resolve));
    const port = server.address().port;
    const clientHttps = {
      get: (options, callback) => https.get({ ...options, host: '127.0.0.1', servername: 'localhost', port }, callback)
        .on('error', rejectResponse),
    };
    vm.runInNewContext(source('client.js'), {
      require: requireFor({ '@opentelemetry/api': api, './tracer': () => tracer, https: clientHttps }),
      __dirname: dir,
      console: mockConsole,
      setTimeout: () => {},
    });
    assert.equal(await received, 'Hello World!');

    const cert = fs.readFileSync(path.join(dir, 'localhost-cert.pem'));
    await assert.rejects(new Promise((resolve, reject) => {
      https.get({ host: '127.0.0.1', port, ca: cert, servername: 'wrong.example' }, resolve).on('error', reject);
    }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    await assert.rejects(new Promise((resolve, reject) => {
      https.get({ host: '127.0.0.1', port, servername: 'localhost' }, resolve).on('error', reject);
    }), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  } finally {
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
