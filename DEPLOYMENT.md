# ZapTransfer deployment

ZapTransfer needs its Node server for both the website and same-origin `/api/` signaling endpoints. A static-only deployment will load the page but cannot create transfer sessions.

## Hostinger managed Node.js Web App

Hostinger supports Node.js Web Apps on its web and cloud hosting plans. Uploading the website files into `public_html` is a static deployment and does not start the signaling server. To run transfers on Hostinger, deploy the complete project as a **Web App**, not as a static website:

1. Back up the current `public_html` files before changing the domain's hosting target.
2. In hPanel, open **Websites → Create site → Web App**, choose the hosting plan and domain, then upload a ZIP of the project root (including `package.json`, `server.mjs`, `index.html`, assets, and the other site files). Do not upload `.git` or the `deploy/` VPS configuration folder.
3. If asked to select a framework, choose **Other**. The project starts with `npm start`; `package.json` provides that command, and the server listens on Hostinger's `PORT` environment variable.
4. Review the build/start settings and deploy. If the domain is already attached to the static website, follow hPanel's domain reassignment flow and confirm the backup before switching it to the Web App.
5. After deployment, verify `https://barefox.cloud/api/health` returns JSON like `{"ok":true,"service":"zaptransfer-signaling"}`. A branded HTML 404 means the request is still reaching the static site rather than the Node app.

The app serves both the website and `/api/` from one origin, so do not configure a separate API subdomain or proxy. The in-memory signaling sessions are temporary and will be lost on app restarts; use one app instance for active transfers. Hostinger plan limits still apply.

## Optional TURN fallback

ZapTransfer uses public STUN servers and attempts a direct WebRTC connection. To enable TURN fallback, configure these **server-side** environment variables for the Node signaling process:

- `TURN_URLS`: comma- or whitespace-separated TURN URLs from your provider, for example `turn:turn.example.net:3478?transport=udp,turn:turn.example.net:3478?transport=tcp`.
- `TURN_SHARED_SECRET`: the coturn REST authentication secret. Keep this secret out of frontend files, public repositories, and chat.
- `TURN_TTL_SECONDS`: optional credential lifetime in seconds (defaults to 3600; capped at 86400).

Restart the Node app after setting variables. `GET /api/health` should report `"turnConfigured":true` and `"transferMode":"direct-with-turn-fallback"`; `POST /api/ice-servers` should include TURN URLs with temporary credentials. If either the URLs or secret is missing, the app stays direct-only. Never share the response from `/api/ice-servers`, because it contains temporary credentials.

TURN is not bandwidth-free: when ICE uses a relay, encrypted file data travels through the TURN VPS and consumes its network traffic. Keep UDP/TCP 3478 and the configured UDP relay port range open in both the VPS and provider firewalls. Monitor bandwidth and coturn usage; temporary credentials reduce credential lifetime but do not prevent public visitors from requesting them. No network route or transfer speed is guaranteed.

See Hostinger's current guide: [How to add a Node.js web app in Hostinger](https://www.hostinger.com/support/how-to-deploy-a-nodejs-website-in-hostinger/).

## Branded 404 on Hostinger shared hosting

If the files are currently in Hostinger's `public_html`, the branded page itself is served from `/404.html`. For Hostinger to use it for missing URLs, make sure the hidden `.htaccess` file is also present at `/public_html/.htaccess`, next to `404.html`, with this directive:

```apache
ErrorDocument 404 /404.html
```

In Hostinger File Manager, enable showing hidden files (dotfiles) before checking. If `public_html/.htaccess` already exists, preserve its current rules and add this directive on a separate line rather than replacing the file. The 404 page also needs `404.css`, `styles.css`, `theme.css`, `info.css`, `theme.js`, and the files under `assets/` in the same document root. Purge Hostinger's CDN/cache after upload if the old error page remains visible.

Verify that an arbitrary missing URL now shows the ZapTransfer page and still responds with HTTP 404:

```sh
curl -sS -o /tmp/zaptransfer-404.html -w 'HTTP %{http_code}\n' https://barefox.cloud/this-page-should-not-exist/
grep -i 'This page missed its connection' /tmp/zaptransfer-404.html
```

If the response remains Hostinger's generic page, confirm the `.htaccess` location and spelling, then use Hostinger's custom error-page setting (if enabled for the plan) to select `/404.html`, or ask Hostinger support whether per-directory `ErrorDocument` overrides are enabled. The `/404.html` page must remain accessible as a normal file.

This only customizes static-site 404s; it does not run `server.mjs` or make `/api/` work. Uploading and extracting the website ZIP into `public_html` cannot start the Node signaling server. Deploy the site as a Hostinger managed Node.js Web App or use the VPS setup below, ensuring both the site and `/api/` reach the same Node server.

## DNS records (apply after preparing the VPS)

Do not change DNS until the Node service and Nginx are configured and the local health check below succeeds; this avoids taking the current site offline before the VPS is ready. Then, in the DNS zone for `barefox.cloud`, point the root (`@`) A record to your VPS public IPv4 address. Point `www` to the root domain with a CNAME, or add an A record to the same IP. Remove old A records that point to the static hosting provider. Remove AAAA records unless IPv6 is configured on the VPS; an old AAAA record can send some visitors to the wrong host. If a CDN or proxy is enabled, configure its origin as the VPS or turn it off for this deployment.

Keep the current authoritative nameservers; update the records in the DNS control panel that manages them. Allow DNS changes to propagate before requesting an HTTPS certificate.

## Install on Ubuntu 24.04

Upload the project files to `/opt/zaptransfer` on the VPS, excluding `.git`. For example, from the project directory on your computer:

```sh
rsync -av --exclude='.git' ./ YOUR_SSH_USER@YOUR_VPS_HOST:/opt/zaptransfer/
```

Then run on the VPS:

```sh
sudo apt update
sudo apt install -y nodejs nginx certbot python3-certbot-nginx
sudo useradd --system --home /opt/zaptransfer --shell /usr/sbin/nologin zaptransfer
sudo chown -R root:zaptransfer /opt/zaptransfer
sudo find /opt/zaptransfer -type d -exec chmod 750 {} \;
sudo find /opt/zaptransfer -type f -exec chmod 640 {} \;
sudo cp /opt/zaptransfer/deploy/systemd/zaptransfer.service /etc/systemd/system/zaptransfer.service
sudo cp /opt/zaptransfer/deploy/nginx/barefox.cloud.conf /etc/nginx/sites-available/zaptransfer
sudo ln -sfn /etc/nginx/sites-available/zaptransfer /etc/nginx/sites-enabled/zaptransfer
sudo systemctl daemon-reload
sudo systemctl enable --now zaptransfer
sudo nginx -t
sudo systemctl reload nginx
```

If the `zaptransfer` account already exists, skip `useradd`. Ensure the VPS firewall allows inbound ports 80 and 443. Do not expose port 8000 publicly; Nginx proxies to the Node process on localhost.

Check on the VPS that the service is running and the local API responds before changing DNS:

```sh
sudo systemctl status zaptransfer --no-pager
curl -i http://127.0.0.1:8000/api/health
```

The health check should return `200` and JSON containing `"ok":true`. Now apply the DNS changes above, wait for them to propagate, and enable HTTPS:

```sh
sudo certbot --nginx -d barefox.cloud -d www.barefox.cloud
```

## Verify the signaling route

Then check the public HTTPS address:

```sh
curl -i https://barefox.cloud/api/health
curl -i -X POST -H 'Content-Type: application/json' -d '{}' https://barefox.cloud/api/sessions
```

The health check should return `200` and JSON containing `"ok":true`. The deliberately invalid session request should return `400` JSON from ZapTransfer, proving that `POST /api/` reaches the Node app. If either response is HTML, `404`, or `501`, DNS or the proxy is still sending `/api/` to static hosting or another server. The app and `/api/` must use the same origin. Session state is held in Node process memory, so run one service instance and avoid restarting it during active transfers.
