# Pebble

Pebble receives authenticated HTTP webhooks and sends an email through an SMTP server. It runs in Docker and listens on one shared port; each configured webhook has its own path.

## Configure

1. Copy `config.example.json` to `config.json`.
2. Set the SMTP host, port, TLS mode, username, password, and sender address.
3. Configure each webhook as a top-level object after `smtp`. Its object must contain:
   - `secret`: shared secret (use a long, unique value).
   - `requireSecret`: set to `true` to require the `X-Webhook-Secret` request header.
   - `emailTo`: recipient address, or an array of addresses.
   - `subject` and `body`: email subject and content templates.
   - `contentType`: optional; `text` (default) or `html`.
4. Add more webhook objects as needed. Webhook names may contain letters, numbers, `_` and `-`; they become URL path segments.

Optional per-webhook `maxBodyBytes` limits the incoming request body size. It defaults to 1 MiB. JSON request bodies are parsed as JSON; other content types are made available as text.

Templates support `{{webhookName}}`, `{{receivedAt}}`, `{{payload}}`, and dotted payload paths such as `{{payload.event.name}}`. Values inserted into HTML bodies are HTML-escaped. The secret header is never exposed to templates.

## Run

Create the private runtime configuration, then build and start:

```powershell
Copy-Item config.example.json config.json
docker compose -f compose.yml up --build -d
```

By default, Compose publishes Pebble only on `127.0.0.1:3000`, suitable for a reverse proxy running on the Docker host. Configure that proxy to provide HTTPS and forward requests to `http://127.0.0.1:3000`. To change the host port, set `PORT` in a `.env` file; the container continues listening on port `3000`.

Webhook URLs have the form `https://your-domain/webhooks/deploy`. Send a `POST` request with a JSON body and the configured header:

```text
X-Webhook-Secret: replace-with-a-long-random-secret
```

Pebble returns `202 Accepted` when SMTP accepts the email, `401` for a missing or invalid required secret, `404` for an unknown webhook, and `502` if email delivery fails. `GET /healthz` is available for container health checks.

The config file is excluded from Git. Keep real SMTP credentials and webhook secrets in `config.json` or another secret store, never in the tracked example file.

## Development

Requires Node.js 22 or newer.

```powershell
npm ci
npm test
npm start
```
