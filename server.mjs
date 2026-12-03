import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac, randomBytes } from "node:crypto";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)));
const host = process.env.HOST || "0.0.0.0";
const port = Number(process.env.PORT || 8000);
const sessions = new Map();
const sessionLifetime = 30 * 60 * 1000;
const pendingLifetime = 5 * 60 * 1000;
const activeRequestLifetime = 30 * 60 * 1000;
const maxSessions = 500;
const maxRequestsPerSession = 100;
const terminalRequestLifetime = 60 * 1000;
const iceCredentialRequestLimit = 60;
const iceCredentialWindowLifetime = 60 * 1000;
const iceCredentialRequests = new Map();
const tokenPattern = /^[a-f0-9]{48}$/;
const stunServers = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];
const turnSecret = (process.env.TURN_SHARED_SECRET || "").trim();
const turnUrls = (process.env.TURN_URLS || "")
  .split(/[\s,]+/)
  .map((url) => url.trim())
  .filter((url) => /^turns?:/i.test(url));
const configuredTurnTtl = Number.parseInt(process.env.TURN_TTL_SECONDS || "3600", 10);
const turnTtlSeconds = Number.isFinite(configuredTurnTtl)
  ? Math.max(60, Math.min(configuredTurnTtl, 86_400))
  : 3600;
const turnConfigured = Boolean(turnSecret && turnUrls.length);
const publicFiles = new Set([
  "index.html", "styles.css", "theme.css", "theme.js", "zip.js", "app.js",
  "alignment.css", "file-picker.css",
  "404.css",
  "HOW_TO_USE.html", "about-us.html", "disclaimer.html", "privacy-policy.html", "terms-of-service.html",
  "info.css", "assets/zaptransfer-logo.png", "assets/favicon.ico",
]);
const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/vnd.microsoft.icon",
};

function sendJson(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(value));
}

function sendError(response, status, message) {
  sendJson(response, status, { error: message });
}

function allowIceCredentialRequest(request) {
  const forwardedAddress = request.headers["x-real-ip"];
  const clientAddress = typeof forwardedAddress === "string" && forwardedAddress.trim()
    ? forwardedAddress.trim()
    : request.socket.remoteAddress || "unknown";
  const now = Date.now();
  const existing = iceCredentialRequests.get(clientAddress);
  if (!existing || now - existing.startedAt >= iceCredentialWindowLifetime) {
    iceCredentialRequests.set(clientAddress, { startedAt: now, count: 1 });
  } else if (existing.count >= iceCredentialRequestLimit) {
    return false;
  } else {
    existing.count += 1;
  }
  if (iceCredentialRequests.size > 1000) {
    for (const [address, entry] of iceCredentialRequests) {
      if (now - entry.startedAt >= iceCredentialWindowLifetime) iceCredentialRequests.delete(address);
    }
  }
  return true;
}

function issueIceServers(request, response) {
  if (!allowIceCredentialRequest(request)) {
    sendError(response, 429, "Too many connection-setting requests. Try again shortly.");
    return;
  }
  const iceServers = [...stunServers];
  if (turnConfigured) {
    const username = `${Math.floor(Date.now() / 1000) + turnTtlSeconds}:${randomBytes(12).toString("hex")}`;
    const credential = createHmac("sha1", turnSecret).update(username).digest("base64");
    iceServers.push({ urls: turnUrls, username, credential });
  }
  sendJson(response, 200, {
    iceServers,
    turnConfigured,
    transferMode: turnConfigured ? "direct-with-turn-fallback" : "direct-only",
  });
}

async function sendNotFound(request, response) {
  try {
    const page = await readFile(resolve(root, "404.html"));
    response.writeHead(404, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    response.end(request.method === "HEAD" ? undefined : page);
  } catch {
    sendError(response, 404, "File not found.");
  }
}

async function readJson(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 64 * 1024) throw Object.assign(new Error("Request body is too large."), { status: 413 });
  }
  try { return JSON.parse(body || "{}"); }
  catch { throw Object.assign(new Error("Request body must be valid JSON."), { status: 400 }); }
}

function isValidDescription(value, type) {
  return value && value.type === type && typeof value.sdp === "string" && value.sdp.length > 0 && value.sdp.length <= 50_000;
}

function addEvent(session, kind, details = {}) {
  session.sequence += 1;
  session.events.push({ sequence: session.sequence, kind, ...details });
  if (session.events.length > 100) session.events.splice(0, session.events.length - 100);
}

function clearPeerUsername(session, requestId) {
  const peerRequest = session.requests.get(requestId);
  if (peerRequest) peerRequest.username = null;
  for (const event of session.events) {
    if (event.kind === "peer-request" && event.request.id === requestId) event.request.username = null;
  }
}

function expireOldEntries() {
  const now = Date.now();
  for (const [sessionId, session] of sessions) {
    for (const [requestId, request] of session.requests) {
      const lifetime = ["rejected", "expired", "cancelled", "completed"].includes(request.status)
        ? terminalRequestLifetime
        : request.status === "pending" ? pendingLifetime : activeRequestLifetime;
      if (now - request.updatedAt > lifetime) {
        if (request.status === "pending") {
          request.status = "expired";
          clearPeerUsername(session, requestId);
          request.updatedAt = now;
          addEvent(session, "peer-expired", { requestId });
        } else if (now - request.updatedAt > lifetime + terminalRequestLifetime) {
          session.requests.delete(requestId);
        }
      }
    }
    if (now - (session.lastActivityAt || session.createdAt) > sessionLifetime) sessions.delete(sessionId);
  }
}

function getSession(response, sessionId) {
  const session = sessions.get(sessionId);
  if (!session) {
    sendError(response, 404, "This Seed Token has expired or is no longer available. Ask the sender for a fresh one.");
    return null;
  }
  const now = Date.now();
  session.lastActivityAt = now;
  for (const peerRequest of session.requests.values()) {
    if (["approved", "connecting"].includes(peerRequest.status)) peerRequest.updatedAt = now;
  }
  return session;
}

function getRequest(response, session, requestId) {
  const request = session.requests.get(requestId);
  if (!request) {
    sendError(response, 404, "This receiver request is no longer available.");
    return null;
  }
  return request;
}

async function handleApi(request, response, url) {
  const origin = request.headers.origin;
  if (origin && new URL(origin).host !== request.headers.host) {
    sendError(response, 403, "Cross-origin signaling requests are not allowed.");
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/health") {
    sendJson(response, 200, {
      ok: true,
      service: "zaptransfer-signaling",
      turnConfigured,
      transferMode: turnConfigured ? "direct-with-turn-fallback" : "direct-only",
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/ice-servers") {
    issueIceServers(request, response);
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/sessions") {
    const body = await readJson(request);
    if (!tokenPattern.test(body.sessionId || "") || !isValidDescription(body.offer, "offer")) {
      sendError(response, 400, "A valid Seed Token and WebRTC offer are required.");
      return;
    }
    if (sessions.has(body.sessionId)) {
      sendError(response, 409, "Could not create a unique session. Try again.");
      return;
    }
    if (sessions.size >= maxSessions) {
      sendError(response, 503, "The signaling service is busy. Try again later.");
      return;
    }
    sessions.set(body.sessionId, {
      offer: body.offer,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      completed: false,
      sequence: 0,
      events: [],
      requests: new Map(),
    });
    sendJson(response, 201, { created: true });
    return;
  }

  const eventsMatch = url.pathname.match(/^\/api\/sessions\/([a-f0-9]{48})\/events$/);
  if (request.method === "GET" && eventsMatch) {
    const session = getSession(response, eventsMatch[1]);
    if (!session) return;
    const after = Math.max(0, Number.parseInt(url.searchParams.get("after") || "0", 10) || 0);
    sendJson(response, 200, { events: session.events.filter((event) => event.sequence > after), cursor: session.sequence });
    return;
  }

  const collectionMatch = url.pathname.match(/^\/api\/sessions\/([a-f0-9]{48})\/requests$/);
  if (collectionMatch && request.method === "POST") {
    const session = getSession(response, collectionMatch[1]);
    if (!session) return;
    if (session.completed) {
      sendError(response, 410, "This Seed Token has already been downloaded. Ask the sender for a new one.");
      return;
    }
    const body = await readJson(request);
    const username = typeof body.username === "string" ? body.username.trim() : "";
    if (!username || username.length > 32 || /[\u0000-\u001f\u007f]/.test(username)) {
      sendError(response, 400, "Enter a temporary username from 1 to 32 characters.");
      return;
    }
    const hasActivePeer = [...session.requests.values()].some((entry) => ["pending", "approved", "connecting"].includes(entry.status));
    if (hasActivePeer) {
      sendError(response, 409, "The sender already has an active receiver request. Try again shortly.");
      return;
    }
    if (session.requests.size >= maxRequestsPerSession) {
      for (const [oldRequestId, oldRequest] of session.requests) {
        if (["rejected", "expired", "cancelled", "completed"].includes(oldRequest.status)
          && Date.now() - oldRequest.updatedAt > terminalRequestLifetime) session.requests.delete(oldRequestId);
      }
      if (session.requests.size >= maxRequestsPerSession) {
        sendError(response, 429, "This Seed Token has received too many requests. Ask the sender to create a fresh one.");
        return;
      }
    }
    const requestId = randomBytes(24).toString("hex");
    const peerRequest = { username, status: "pending", createdAt: Date.now(), updatedAt: Date.now() };
    session.requests.set(requestId, peerRequest);
    addEvent(session, "peer-request", { request: { id: requestId, username } });
    sendJson(response, 201, { requestId });
    return;
  }

  const requestMatch = url.pathname.match(/^\/api\/sessions\/([a-f0-9]{48})\/requests\/([a-f0-9]{48})(?:\/(decision|answer|complete))?$/);
  if (requestMatch) {
    const [, sessionId, requestId, action] = requestMatch;
    const session = getSession(response, sessionId);
    if (!session) return;
    const peerRequest = getRequest(response, session, requestId);
    if (!peerRequest) return;

    if (request.method === "GET" && !action) {
      sendJson(response, 200, {
        status: peerRequest.status,
        ...(peerRequest.status === "approved" ? { offer: session.offer } : {}),
      });
      return;
    }

    if (request.method === "POST" && action === "decision") {
      const body = await readJson(request);
      if (peerRequest.status !== "pending" || !["approve", "reject"].includes(body.decision)) {
        sendError(response, 409, "This receiver request is no longer pending.");
        return;
      }
      peerRequest.status = body.decision === "approve" ? "approved" : "rejected";
      peerRequest.updatedAt = Date.now();
      if (body.decision === "reject") {
        clearPeerUsername(session, requestId);
        addEvent(session, "peer-rejected", { requestId });
      }
      sendJson(response, 200, { status: peerRequest.status });
      return;
    }

    if (request.method === "POST" && action === "answer") {
      const body = await readJson(request);
      if (peerRequest.status !== "approved" || !isValidDescription(body.answer, "answer")) {
        sendError(response, 409, "The request must be approved and include a valid WebRTC answer.");
        return;
      }
      peerRequest.status = "connecting";
      peerRequest.updatedAt = Date.now();
      addEvent(session, "peer-answer", { answer: body.answer });
      sendJson(response, 200, { submitted: true });
      return;
    }

    if (request.method === "POST" && action === "complete") {
      if (session.completed) {
        sendJson(response, 200, { status: "completed" });
        return;
      }
      if (peerRequest.status !== "connecting") {
        sendError(response, 409, "This transfer cannot be marked complete in its current state.");
        return;
      }
      session.completed = true;
      peerRequest.status = "completed";
      clearPeerUsername(session, requestId);
      peerRequest.updatedAt = Date.now();
      addEvent(session, "peer-complete", { requestId });
      sendJson(response, 200, { status: "completed" });
      return;
    }

    if (request.method === "DELETE" && !action) {
      peerRequest.status = "cancelled";
      clearPeerUsername(session, requestId);
      peerRequest.updatedAt = Date.now();
      addEvent(session, "peer-cancelled", { requestId });
      sendJson(response, 200, { status: "cancelled" });
      return;
    }
  }

  sendError(response, 404, "Signaling endpoint not found.");
}

async function serveFile(request, response, url) {
  const pathname = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
  const file = resolve(root, `.${pathname}`);
  if (file !== root && !file.startsWith(`${root}${sep}`)) {
    sendError(response, 403, "Path is not available.");
    return;
  }
  if (!publicFiles.has(file.slice(root.length + 1))) {
    await sendNotFound(request, response);
    return;
  }
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("Not a file");
    const content = await readFile(file);
    response.writeHead(200, {
      "Content-Type": mimeTypes[extname(file)] || "application/octet-stream",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    response.end(request.method === "HEAD" ? undefined : content);
  } catch {
    await sendNotFound(request, response);
  }
}

const server = createServer(async (request, response) => {
  try {
    expireOldEntries();
    const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) await handleApi(request, response, url);
    else if (request.method === "GET" || request.method === "HEAD") await serveFile(request, response, url);
    else sendError(response, 405, "Method not allowed.");
  } catch (error) {
    sendError(response, error.status || 500, error.status ? error.message : "Signaling service error.");
  }
});

setInterval(expireOldEntries, 60_000).unref();
console.warn(turnConfigured
  ? "TURN fallback is enabled. Relayed transfers use TURN server bandwidth."
  : "Direct-only mode is enabled. Set TURN_URLS and TURN_SHARED_SECRET to enable TURN fallback.");
server.listen(port, host, () => console.log(`ZapTransfer is listening on http://${host}:${port}`));
