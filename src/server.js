'use strict';

const http = require('node:http');
const { timingSafeEqual } = require('node:crypto');
const nodemailer = require('nodemailer');

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const WEBHOOK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function validateConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Config must be a JSON object.');
  }

  const { smtp } = config;
  if (!smtp || typeof smtp !== 'object' || Array.isArray(smtp)) {
    throw new Error('Config must include an smtp object.');
  }
  if (typeof smtp.host !== 'string' || smtp.host.trim() === '') {
    throw new Error('smtp.host must be a non-empty string.');
  }
  if (!Number.isInteger(smtp.port) || smtp.port < 1 || smtp.port > 65535) {
    throw new Error('smtp.port must be an integer between 1 and 65535.');
  }
  if (typeof smtp.secure !== 'boolean') {
    throw new Error('smtp.secure must be a boolean.');
  }
  if (!smtp.auth || typeof smtp.auth.user !== 'string' || smtp.auth.user.trim() === ''
    || typeof smtp.auth.pass !== 'string' || smtp.auth.pass === '') {
    throw new Error('smtp.auth must include non-empty string user and pass values.');
  }
  if (typeof smtp.from !== 'string' || smtp.from.trim() === '') {
    throw new Error('smtp.from must be a non-empty string.');
  }
  const webhookNames = Object.keys(config).filter((key) => key !== 'smtp');
  if (webhookNames.length === 0) {
    throw new Error('Config must include at least one webhook.');
  }

  for (const name of webhookNames) {
    const webhook = config[name];
    if (!WEBHOOK_NAME_PATTERN.test(name)) {
      throw new Error(`Invalid webhook name "${name}".`);
    }
    if (!webhook || typeof webhook !== 'object' || Array.isArray(webhook)) {
      throw new Error(`Webhook "${name}" must be an object.`);
    }
    if (typeof webhook.secret !== 'string') {
      throw new Error(`Webhook "${name}" must include a string secret.`);
    }
    if (typeof webhook.requireSecret !== 'boolean') {
      throw new Error(`Webhook "${name}" must include a boolean requireSecret.`);
    }
    if (webhook.requireSecret && webhook.secret.length === 0) {
      throw new Error(`Webhook "${name}" must have a non-empty secret when requireSecret is true.`);
    }
    if (webhook.maxBodyBytes !== undefined
      && (!Number.isSafeInteger(webhook.maxBodyBytes) || webhook.maxBodyBytes < 1)) {
      throw new Error(`Webhook "${name}" maxBodyBytes must be a positive safe integer.`);
    }
    const recipients = Array.isArray(webhook.emailTo) ? webhook.emailTo : [webhook.emailTo];
    if (recipients.length === 0 || recipients.some((recipient) => typeof recipient !== 'string' || recipient.trim() === '')) {
      throw new Error(`Webhook "${name}" must include at least one non-empty emailTo address.`);
    }
    if (typeof webhook.subject !== 'string' || typeof webhook.body !== 'string') {
      throw new Error(`Webhook "${name}" must include string subject and body values.`);
    }
    if (webhook.contentType !== undefined && !['text', 'html'].includes(webhook.contentType)) {
      throw new Error(`Webhook "${name}" contentType must be "text" or "html".`);
    }
  }

}

function readConfig(configPath) {
  let contents;
  try {
    contents = require('node:fs').readFileSync(configPath, 'utf8');
  } catch (error) {
    throw new Error(`Unable to read config at "${configPath}": ${error.message}`);
  }

  let config;
  try {
    config = JSON.parse(contents);
  } catch (error) {
    throw new Error(`Invalid JSON in "${configPath}": ${error.message}`);
  }

  validateConfig(config);
  return config;
}

function escapeHtml(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function templateValue(data, path) {
  let value = data;
  for (const part of path.split('.')) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, part)) {
      return '';
    }
    value = value[part];
  }

  if (value === null || value === undefined) {
    return '';
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function renderTemplate(template, data, isHtml = false) {
  return template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_match, path) => {
    const value = templateValue(data, path);
    return isHtml ? escapeHtml(value) : value;
  });
}

function secretsMatch(expected, received) {
  if (typeof received !== 'string') {
    return false;
  }
  const expectedBuffer = Buffer.from(expected);
  const receivedBuffer = Buffer.from(received);
  return expectedBuffer.length === receivedBuffer.length && timingSafeEqual(expectedBuffer, receivedBuffer);
}

async function readRequestBody(request, maxBodyBytes) {
  const chunks = [];
  let length = 0;
  let tooLarge = false;

  for await (const chunk of request) {
    length += chunk.length;
    if (length > maxBodyBytes) {
      tooLarge = true;
      chunks.length = 0;
    } else if (!tooLarge) {
      chunks.push(chunk);
    }
  }

  if (tooLarge) {
    throw new HttpError(413, 'Request body is too large.');
  }

  const rawBody = Buffer.concat(chunks).toString('utf8');
  if (rawBody === '') {
    return null;
  }

  const contentType = request.headers['content-type'] || '';
  if (contentType.includes('application/json') || contentType.includes('+json')) {
    try {
      return JSON.parse(rawBody);
    } catch {
      throw new HttpError(400, 'Request body contains invalid JSON.');
    }
  }
  return rawBody;
}

function sendJson(response, statusCode, data) {
  const body = JSON.stringify(data);
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'x-content-type-options': 'nosniff',
  });
  response.end(body);
}

function createServer({ config, sendMail, logger = console }) {
  validateConfig(config);

  return http.createServer(async (request, response) => {
    let pathname;
    try {
      pathname = new URL(request.url, 'http://localhost').pathname;
    } catch {
      sendJson(response, 400, { error: 'Invalid request URL.' });
      return;
    }

    if (pathname === '/healthz' && request.method === 'GET') {
      sendJson(response, 200, { status: 'ok' });
      return;
    }

    const match = pathname.match(/^\/webhooks\/([^/]+)$/);
    if (!match) {
      sendJson(response, 404, { error: 'Not found.' });
      return;
    }

    let webhookName;
    try {
      webhookName = decodeURIComponent(match[1]);
    } catch {
      sendJson(response, 404, { error: 'Not found.' });
      return;
    }
    const webhook = config[webhookName];
    if (!webhook || !WEBHOOK_NAME_PATTERN.test(webhookName)) {
      sendJson(response, 404, { error: 'Not found.' });
      return;
    }
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST');
      sendJson(response, 405, { error: 'Method not allowed.' });
      return;
    }

    if (webhook.requireSecret && !secretsMatch(webhook.secret, request.headers['x-webhook-secret'])) {
      sendJson(response, 401, { error: 'Invalid or missing webhook secret.' });
      return;
    }

    let payload;
    try {
      payload = await readRequestBody(request, webhook.maxBodyBytes || DEFAULT_MAX_BODY_BYTES);
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(response, error.statusCode, { error: error.message });
        return;
      }
      logger.error('Failed to read webhook request body.', error);
      sendJson(response, 400, { error: 'Unable to read request body.' });
      return;
    }

    const receivedAt = new Date().toISOString();
    const templateData = { webhookName, receivedAt, payload };
    const isHtml = webhook.contentType === 'html';
    const message = {
      from: config.smtp.from,
      to: webhook.emailTo,
      subject: renderTemplate(webhook.subject, templateData),
      ...(isHtml
        ? { html: renderTemplate(webhook.body, templateData, true) }
        : { text: renderTemplate(webhook.body, templateData) }),
    };

    try {
      await sendMail(message);
    } catch (error) {
      logger.error(`Failed to send email for webhook "${webhookName}".`, error);
      sendJson(response, 502, { error: 'Email delivery failed.' });
      return;
    }

    sendJson(response, 202, { status: 'accepted' });
  });
}

function main() {
  const configPath = process.env.CONFIG_PATH || './config.json';
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('PORT must be an integer between 1 and 65535.');
    process.exitCode = 1;
    return;
  }

  let config;
  try {
    config = readConfig(configPath);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }

  const transporter = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: { user: config.smtp.auth.user, pass: config.smtp.auth.pass },
  });
  const server = createServer({
    config,
    sendMail: (message) => transporter.sendMail(message),
  });

  server.on('error', (error) => {
    console.error('HTTP server error:', error);
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    console.log(`Pebble listening on ${host}:${port}`);
  });

  const shutdown = () => {
    server.close(() => {
      transporter.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main();
}

module.exports = {
  createServer,
  readConfig,
  renderTemplate,
  validateConfig,
};
