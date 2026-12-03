<div align="center">
  <img src="assets/zaptransfer-logo.png" alt="ZapTransfer" width="168" />
  <h1>ZapTransfer</h1>
  <p><strong>Send files directly between browsers — without cloud file storage.</strong></p>
  <p>
    <a href="https://barefox.cloud/">Live website</a> ·
    <a href="HOW_TO_USE.html">How to use</a> ·
    <a href="DEPLOYMENT.md">Deployment guide</a>
  </p>
  <p>
    <img alt="Node.js 18+" src="https://img.shields.io/badge/Node.js-18%2B-3C873A?logo=node.js&logoColor=white" />
    <img alt="WebRTC" src="https://img.shields.io/badge/Transfer-WebRTC-5B6EE1" />
    <img alt="No account required" src="https://img.shields.io/badge/Account-not%20required-4C9F70" />
  </p>
</div>

ZapTransfer is a browser-based file transfer tool. Two people exchange a temporary Seed Token, the sender approves the request, and their browsers attempt to transfer files over an encrypted WebRTC data channel. The signaling server coordinates the connection; it does not store or upload the selected files.

> Direct peer-to-peer transfer is preferred when the networks allow it. A configured TURN server can relay encrypted file traffic when a direct route cannot be established; relay traffic uses the TURN operator's bandwidth. Connectivity and speed depend on both devices, browsers, and networks.

## What it does

- Works without user accounts or an application installation.
- Lets a sender approve or reject an incoming connection request.
- Transfers selected files and folders between supported browsers.
- Shows transfer progress and supports resuming an interrupted transfer where the browser supports the required file APIs.
- Uses a small Node.js signaling service for temporary connection metadata and optional TURN credentials.
- Keeps signaling sessions in process memory; restarting the service clears active sessions.

## How it works

```mermaid
flowchart LR
  S[Sender browser] -->|temporary connection metadata| N[ZapTransfer Node.js signaling]
  R[Receiver browser] -->|request and connection metadata| N
  S <-->|encrypted WebRTC data channel| R
  S <-->|encrypted relay traffic when needed| T[Optional coturn TURN server]
  T <-->|encrypted relay traffic when needed| R
```

The signaling service exchanges connection setup information, not file contents. When TURN is used, file data is relayed by the separately configured TURN service. WebRTC encrypts data-channel traffic in transit; TURN relays encrypted traffic but still consume bandwidth.

## Run locally

### Requirements

- Node.js 18 or newer
- A current browser with WebRTC support

### Start the app

```sh
npm start
```

Open [http://localhost:8000](http://localhost:8000). The Node.js server serves both the website and its `/api/` signaling routes. A static server such as Python's `http.server` or VS Code Live Server can display the page, but cannot provide the signaling API.

For other devices or public use, serve the app over HTTPS and proxy the website and `/api/` requests to the same Node.js server. See [DEPLOYMENT.md](DEPLOYMENT.md). Browser file saving APIs generally require HTTPS or localhost.

## Send a file

1. The sender selects files or folders and creates a connection.
2. The sender shares the displayed Seed Token privately with the intended receiver.
3. The receiver enters a temporary username and submits the Seed Token.
4. The sender reviews the request and chooses **Approve Transfer** or **Reject Peer**.
5. Once connected, the receiver chooses where to save the incoming files.

The sender must remain online and keep the page open while hosting the transfer. Treat the Seed Token as a private bearer credential: anyone who obtains it may request access, although the sender must approve that request.

## Optional TURN configuration

Without TURN, the app attempts direct WebRTC connectivity; restrictive NATs, firewalls, VPNs, or carrier networks may prevent a connection. To enable a TURN fallback, configure these variables in the **server's environment**:

| Variable | Purpose |
| --- | --- |
| `TURN_URLS` | Comma- or whitespace-separated `turn:` or `turns:` URLs from your TURN provider. |
| `TURN_SHARED_SECRET` | Coturn REST shared secret. Keep this value private and server-side. |
| `TURN_TTL_SECONDS` | Optional lifetime for generated credentials; defaults to `3600`, capped at `86400`. |

Example command for a local test (replace both example values with your own service details):

```sh
TURN_URLS='turn:turn.example.net:3478?transport=udp,turn:turn.example.net:3478?transport=tcp' \
TURN_SHARED_SECRET='replace-with-your-server-secret' \
TURN_TTL_SECONDS=3600 \
npm start
```

For managed hosting, enter these as private server-side environment variables in the hosting dashboard. The included [.env.example](.env.example) is documentation only; the app does not load `.env` files automatically. Never commit a real `.env` file, embed the TURN secret in browser code, or share the response from `POST /api/ice-servers`, which contains temporary credentials.

For a one-off relay diagnostic, append `?ice=relay` to the site URL on **both** devices. This forces TURN-only connectivity and sends file data through the relay, using its bandwidth. Remove the query parameter to return to normal direct-first behavior.

## Privacy and security

- No account is needed. Connection sessions and temporary usernames are held in server memory and expire; the sender must approve a receiver's request.
- The signaling server does not receive selected file contents. The sender's browser must remain open and online during hosting.
- WebRTC data channels encrypt transfer traffic in transit. A TURN server can forward that encrypted traffic but cannot make the connection bandwidth-free.
- Seed Tokens grant request access: share them only with the intended recipient.
- Keep `TURN_SHARED_SECRET` out of source, deployment archives, frontend JavaScript, and issue reports. Use the hosting provider's secret/environment-variable facility.
- There is no guaranteed file-size limit or network route. Practical limits include browser support, available disk space, device sleep, and network quality. Large-file save and resume features require compatible browsers, generally Chrome or Edge on HTTPS or localhost.
- This project is not a substitute for a security audit. Test deployments with non-sensitive files before relying on them.

## Project credits

**Created by Samarth Mahobia** and developed for **BareFox Media Private Limited**. Learn more at [barefoxmedia.com](https://barefoxmedia.com).

GitHub displays the account or organization that creates the repository as its owner. This README and the package metadata identify Samarth Mahobia as the project author; to have the repository itself appear under Samarth's GitHub projects, create or transfer the GitHub repository from Samarth's account.

## License

No open-source license has been selected for this project. All rights are reserved unless the copyright holder grants permission separately. Add a license before accepting outside contributions or authorizing reuse.
