'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { createServer, validateConfig } = require('../src/server');

function testConfig(overrides = {}) {
  return {
    smtp: {
      host: 'smtp.example.com',
      port: 587,
      secure: false,
      auth: { user: 'user', pass: 'pass' },
      from: 'Pebble <pebble@example.com>',
    },
    deploy: {
      secret: 'test-secret',
      requireSecret: true,
      emailTo: 'ops@example.com',
      subject: 'Event {{payload.event}}',
      body: '<p>{{payload.message}}</p>',
      contentType: 'html',
      maxBodyBytes: 64,
    },
    ...overrides,
  };
}

async function withServer(options, run) {
  const server = createServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test('rejects a request without the required secret', async () => {
  let sends = 0;
  await withServer(
    { config: testConfig(), sendMail: async () => { sends += 1; }, logger: { error() {} } },
    async (url) => {
      const response = await fetch(`${url}/webhooks/deploy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ event: 'published' }),
      });

      assert.equal(response.status, 401);
      assert.equal(sends, 0);
    },
  );
});

test('sends an HTML email with rendered, escaped webhook data', async () => {
  let sentMessage;
  await withServer(
    { config: testConfig(), sendMail: async (message) => { sentMessage = message; }, logger: { error() {} } },
    async (url) => {
      const response = await fetch(`${url}/webhooks/deploy`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-webhook-secret': 'test-secret',
        },
        body: JSON.stringify({ event: 'published', message: '<script>bad()</script>' }),
      });

      assert.equal(response.status, 202);
      assert.equal(sentMessage.to, 'ops@example.com');
      assert.equal(sentMessage.subject, 'Event published');
      assert.equal(sentMessage.html, '<p>&lt;script&gt;bad()&lt;/script&gt;</p>');
    },
  );
});

test('rejects request bodies larger than the configured limit', async () => {
  await withServer(
    { config: testConfig(), sendMail: async () => {}, logger: { error() {} } },
    async (url) => {
      const response = await fetch(`${url}/webhooks/deploy`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-webhook-secret': 'test-secret',
        },
        body: JSON.stringify({ message: 'x'.repeat(100) }),
      });

      assert.equal(response.status, 413);
    },
  );
});

test('answers health checks without sending email', async () => {
  await withServer(
    { config: testConfig(), sendMail: async () => assert.fail('Unexpected email'), logger: { error() {} } },
    async (url) => {
      const response = await fetch(`${url}/healthz`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { status: 'ok' });
    },
  );
});

test('rejects empty credentials and a required empty webhook secret', () => {
  const config = testConfig();
  config.deploy.secret = '';
  assert.throws(() => validateConfig(config), /non-empty secret/);

  config.deploy.secret = 'test-secret';
  config.smtp.auth.pass = '';
  assert.throws(() => validateConfig(config), /non-empty string user and pass/);
});
