const CHUNK_SIZE = 64 * 1024;
const HIGH_WATER_MARK = 1024 * 1024;
const CHECKPOINT_SIZE = 4 * 1024 * 1024;
const PROGRESS_UPDATE_BYTES = 1024 * 1024;
const ICE_GATHERING_TIMEOUT = 60_000;
const FORCE_RELAY = new URLSearchParams(window.location.search).get("ice") === "relay";
const DIRECT_CONNECTION_FAILURE = "A peer connection could not be established. Check both devices and try another network if available. TURN relay may help with restrictive networks when enabled, but relayed transfers use server bandwidth.";
const DIRECT_CONNECTION_TIMEOUT = "Connection setup timed out. Check both devices and try another network if available. TURN relay may help with restrictive networks when enabled, but relayed transfers use server bandwidth.";
const RESUME_DATABASE = "zaptransfer-resume";
const RESUME_STORE = "transfers";
const SENDER_RESUME_KEY = "zaptransfer-sender-resume";
const ZIP_ARCHIVE_TYPE = "application/zip";

const $ = (id) => document.getElementById(id);
const elements = {
  sendTab: $("send-tab"), receiveTab: $("receive-tab"), sendPanel: $("send-panel"), receivePanel: $("receive-panel"),
  fileInput: $("file-input"), folderInput: $("folder-input"), browseFiles: $("browse-files"), chooseFolder: $("choose-folder"), dropZone: $("drop-zone"), filePrompt: $("file-prompt"), fileDetail: $("file-detail"), filePickerDialog: $("file-picker-dialog"), closeFilePicker: $("close-file-picker"),
  fileSummary: $("file-summary"), fileName: $("file-name"), fileSize: $("file-size"), removeFile: $("remove-file"),
  createOffer: $("create-offer"), sendState: $("send-state"), offerStep: $("offer-step"), offerOutput: $("offer-output"),
  copyOffer: $("copy-offer"), peerWaiting: $("peer-waiting"),
  incomingOffer: $("incoming-offer"), createAnswer: $("create-answer"), receiveState: $("receive-state"),
  receiverUsername: $("receiver-username"), requestDialog: $("peer-request-dialog"), requestingUsername: $("requesting-username"),
  approveTransfer: $("approve-transfer"), rejectPeer: $("reject-peer"),
  incomingFile: $("incoming-file"), incomingName: $("incoming-name"), incomingDetail: $("incoming-detail"),
  acceptFile: $("accept-file"), sendProgress: $("send-progress"), receiveProgress: $("receive-progress"), notice: $("notice"),
};

let peer;
let channel;
let selectedFiles = [];
let sendZipPlan;
let incomingMetadata;
let writable;
let receivedBytes = 0;
let receiveQueue = Promise.resolve();
let receiveStartedAt = 0;
let sendStartedAt = 0;
let sendTransferId;
let resumeHandle;
let lastCheckpointBytes = 0;
let receiveStartOffset = 0;
let lastProgressUpdateBytes = 0;
let lastReceiverProgressBytes = 0;
let senderResumeMatched = false;
let resumeDatabasePromise;
let sendInProgress = false;
let usedSeedToken = "";
let connectionWasOpen = false;
let seedSessionId;
let senderEventCursor = 0;
let senderPolling = false;
let currentPeerRequest;
let receiverRequest;
let receiverPolling = false;

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function setState(element, message, state = "") {
  element.className = `connection-state ${state}`.trim();
  element.lastElementChild.textContent = message;
}

function notify(message, type = "") {
  elements.notice.textContent = message;
  elements.notice.className = `notice ${type}`.trim();
  elements.notice.hidden = false;
}

function clearNotice() { elements.notice.hidden = true; }

function newTransferId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function newSessionToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function apiRequest(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...options.headers },
    cache: "no-store",
  });
  if (response.status === 501) {
    throw new Error("This host does not implement ZapTransfer signaling (HTTP 501). Run the Node server and route /api/ requests to it; static hosting cannot create transfers.");
  }
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    if (response.status === 404) {
      throw new Error("The signaling API is not connected to this website. The site owner must route /api/ to ZapTransfer's Node server.");
    }
    throw new Error(`The signaling service returned an unexpected response (HTTP ${response.status}). The site owner may need to check the /api/ server route.`);
  }
  let result = {};
  try { result = await response.json(); } catch {}
  if (!response.ok) {
    const error = new Error(result.error || `Signaling request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return result;
}

async function getIceServers() {
  const result = await apiRequest("/api/ice-servers", { method: "POST", body: "{}" });
  const usableIceServers = Array.isArray(result.iceServers)
    ? result.iceServers.filter((server) => {
      const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
      if (!urls.length || !urls.every((url) => typeof url === "string" && /^(stun|stuns|turn|turns):/i.test(url.trim()))) return false;
      const hasTurnUrl = urls.some((url) => /^(turn|turns):/i.test(url.trim()));
      return !hasTurnUrl || (typeof server.username === "string" && server.username.length > 0
        && typeof server.credential === "string" && server.credential.length > 0);
    })
    : [];
  if (usableIceServers.length === 0) {
    throw new Error("The signaling server did not provide network connection settings. Check the server deployment and try again.");
  }
  return usableIceServers;
}

function jsonBody(value) { return JSON.stringify(value); }

function setRequestState(message, state = "") {
  setState(elements.receiveState, message, state);
}

async function pollSenderEvents(sessionId) {
  if (senderPolling) return;
  senderPolling = true;
  while (seedSessionId === sessionId && senderPolling) {
    try {
      const { events = [], cursor = senderEventCursor } = await apiRequest(`/api/sessions/${sessionId}/events?after=${senderEventCursor}`);
      for (const event of events) {
        if (seedSessionId !== sessionId || !senderPolling) break;
        senderEventCursor = Math.max(senderEventCursor, event.sequence || 0);
        if (event.kind === "peer-request") {
          currentPeerRequest = event.request;
          elements.requestingUsername.textContent = currentPeerRequest.username;
          if (!elements.requestDialog.open) elements.requestDialog.showModal();
        } else if (event.kind === "peer-answer") {
          if (peer && peer.signalingState === "have-local-offer") {
            await peer.setRemoteDescription(event.answer);
            setState(elements.sendState, "Establishing secure data route…");
          }
        } else if (event.kind === "peer-rejected" || event.kind === "peer-cancelled" || event.kind === "peer-expired") {
          if (currentPeerRequest?.id === event.requestId) {
            elements.requestDialog.close();
            currentPeerRequest = null;
            setState(elements.sendState, event.kind === "peer-rejected" ? "Request rejected" : "Receiver request ended");
            if (event.kind === "peer-rejected") notify("The receiver request was rejected.");
          }
        } else if (event.kind === "peer-complete") {
          markSenderDownloaded();
        }
      }
      senderEventCursor = Math.max(senderEventCursor, cursor);
    } catch (error) {
      if (seedSessionId === sessionId && senderPolling) notify(error.message || "Could not reach the signaling service.", "error");
      await new Promise((resolve) => setTimeout(resolve, 1800));
    }
    if (seedSessionId === sessionId && senderPolling) await new Promise((resolve) => setTimeout(resolve, 700));
  }
}

async function stopReceiverRequest(completed = false, keepalive = false) {
  const activeRequest = receiverRequest;
  if (!activeRequest) {
    if (completed) throw new Error("Could not confirm the one-time download with the signaling service.");
    return false;
  }
  if (!completed) {
    receiverRequest = null;
    receiverPolling = false;
  }
  try {
    const response = await fetch(`/api/sessions/${activeRequest.sessionId}/requests/${activeRequest.requestId}${completed ? "/complete" : ""}`, {
      method: completed ? "POST" : "DELETE",
      headers: { "Content-Type": "application/json" },
      body: completed ? "{}" : undefined,
      keepalive,
      cache: "no-store",
    });
    if (!response.ok && completed) {
      const result = await response.json().catch(() => ({}));
      throw new Error(result.error || `Could not confirm the one-time download (HTTP ${response.status}).`);
    }
    if (completed) {
      receiverRequest = null;
      receiverPolling = false;
    }
    return response.ok;
  } catch (error) {
    if (completed) throw error;
    return false;
  }
}

async function createApprovedAnswer(offer, sessionId, requestId) {
  try {
    const connection = makePeer("receive", await getIceServers());
    await connection.setRemoteDescription(offer);
    await connection.setLocalDescription(await connection.createAnswer());
    setRequestState("Preparing secure network route…");
    await waitForIceGathering(connection);
    await apiRequest(`/api/sessions/${sessionId}/requests/${requestId}/answer`, {
      method: "POST", body: jsonBody({ answer: { type: connection.localDescription.type, sdp: connection.localDescription.sdp } }),
    });
    setRequestState("Approved — connecting securely…", "connected");
  } catch (error) {
    await stopReceiverRequest(false);
    setRequestState("Could not create connection", "error");
    notify(error.message || "Could not create the connection.", "error");
    elements.createAnswer.disabled = false;
  }
}

async function pollReceiverRequest(sessionId, requestId) {
  if (receiverPolling) return;
  receiverPolling = true;
  while (receiverRequest?.sessionId === sessionId && receiverRequest?.requestId === requestId && receiverPolling) {
    try {
      const result = await apiRequest(`/api/sessions/${sessionId}/requests/${requestId}`);
      if (result.status === "approved") {
        receiverPolling = false;
        await createApprovedAnswer(result.offer, sessionId, requestId);
        return;
      }
      if (result.status === "rejected" || result.status === "expired" || result.status === "cancelled" || result.status === "completed") {
        receiverRequest = null;
        receiverPolling = false;
        elements.createAnswer.disabled = false;
        setRequestState(result.status === "rejected" ? "Request rejected by sender" : "Request ended — you can try again");
        return;
      }
    } catch (error) {
      await stopReceiverRequest(false);
      receiverPolling = false;
      elements.createAnswer.disabled = false;
      setRequestState("Request could not continue", "error");
      notify(error.message || "Could not reach the signaling service.", "error");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 900));
  }
}

function openResumeDatabase() {
  if (!window.indexedDB) return Promise.reject(new Error("This browser cannot save resume information."));
  if (!resumeDatabasePromise) {
    resumeDatabasePromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(RESUME_DATABASE, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(RESUME_STORE, { keyPath: "transferId" });
      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => database.close();
        resolve(database);
      };
      request.onerror = () => reject(request.error || new Error("Could not open resume storage."));
    });
  }
  return resumeDatabasePromise;
}

async function getResumeRecord(id) {
  const database = await openResumeDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(RESUME_STORE, "readonly");
    const request = transaction.objectStore(RESUME_STORE).get(id);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error("Could not read resume information."));
    transaction.onabort = () => reject(transaction.error || new Error("Could not read resume information."));
  });
}

async function saveResumeRecord(record) {
  const database = await openResumeDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(RESUME_STORE, "readwrite");
    transaction.objectStore(RESUME_STORE).put(record);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("Could not save resume information."));
    transaction.onabort = () => reject(transaction.error || new Error("Could not save resume information."));
  });
}

async function deleteResumeRecord(id) {
  const database = await openResumeDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(RESUME_STORE, "readwrite");
    transaction.objectStore(RESUME_STORE).delete(id);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("Could not clear resume information."));
    transaction.onabort = () => reject(transaction.error || new Error("Could not clear resume information."));
  });
}

function readSenderResume() {
  try { return JSON.parse(localStorage.getItem(SENDER_RESUME_KEY) || "null"); }
  catch { return null; }
}

function persistSenderResume() {
  try {
    localStorage.setItem(SENDER_RESUME_KEY, JSON.stringify({
      transferId: sendTransferId,
      selectionSignature: fileSelectionSignature(selectedFiles),
      contentSignature: zipContentSignature(sendZipPlan),
      name: sendZipPlan.name,
      size: sendZipPlan.size,
    }));
  } catch {
    notify("The transfer can continue, but this browser could not store sender resume information. Keep this tab open to reconnect.", "error");
  }
}

function clearSenderResume(id) {
  const saved = readSenderResume();
  if (saved?.transferId === id) localStorage.removeItem(SENDER_RESUME_KEY);
}

function setButtonLabel(button, label) {
  if (button.firstChild?.nodeType === Node.TEXT_NODE) button.firstChild.textContent = `${label} `;
}

function markSenderDownloaded() {
  senderPolling = false;
  clearSenderResume(sendTransferId);
  senderResumeMatched = false;
  lastReceiverProgressBytes = sendZipPlan?.size || 0;
  setButtonLabel(elements.createOffer, "Downloaded");
  elements.createOffer.disabled = true;
  setSelectionEnabled(true);
  setState(elements.sendState, "Downloaded — this Seed Token can only be used once", "connected");
}

function markReceiverDownloaded(showArchive = false) {
  usedSeedToken = elements.incomingOffer.value.trim();
  setButtonLabel(elements.createAnswer, "Downloaded");
  elements.createAnswer.disabled = true;
  if (showArchive && incomingMetadata) {
    elements.incomingFile.hidden = false;
    setButtonLabel(elements.acceptFile, "Downloaded");
    elements.acceptFile.disabled = true;
  }
}

function fileSelectionSignature(files) {
  return JSON.stringify(files.map(({ file, path }) => [path, file.size, file.lastModified || 0]).sort((left, right) => {
    const first = JSON.stringify(left);
    const second = JSON.stringify(right);
    return first < second ? -1 : first > second ? 1 : 0;
  }));
}

function zipContentSignature(plan) {
  return JSON.stringify(plan.entries.map((entry) => [entry.name, entry.size.toString(), entry.modified, entry.crc32]).sort((left, right) => {
    const first = JSON.stringify(left);
    const second = JSON.stringify(right);
    return first < second ? -1 : first > second ? 1 : 0;
  }));
}

function updateSelectedFiles(files) {
  const incomingFiles = Array.from(files, (item) => item.file ? item : { file: item, path: item.webkitRelativePath || item.name });
  if (!incomingFiles.length) return;
  selectedFiles = [...selectedFiles, ...incomingFiles];
  elements.createOffer.disabled = false;
  const saved = readSenderResume();
  const signature = fileSelectionSignature(selectedFiles);
  const savedSelectionSignature = saved?.selectionSignature || saved?.signature;
  senderResumeMatched = Boolean(saved && saved.contentSignature && savedSelectionSignature === signature);
  sendTransferId = senderResumeMatched ? saved.transferId : newTransferId();
  sendZipPlan = null;
  elements.fileInput.value = "";
  elements.folderInput.value = "";
  const itemCount = selectedFiles.length;
  const rawSize = selectedFiles.reduce((sum, item) => sum + item.file.size, 0);
  elements.filePrompt.textContent = itemCount === 1 ? "1 item ready to send" : `${itemCount} items ready to send`;
  elements.fileDetail.setAttribute("aria-label", `${formatBytes(rawSize)} selected; delivered as a ZIP`);
  elements.fileSummary.hidden = false;
  elements.fileName.textContent = itemCount === 1 ? selectedFiles[0].path : `${itemCount} files and folders`;
  elements.fileSize.textContent = `${formatBytes(rawSize)} source`;
  elements.createOffer.disabled = false;
  if (senderResumeMatched) {
    setState(elements.sendState, "Previous transfer found — create a new connection to resume");
    setButtonLabel(elements.createOffer, "Reconnect to resume");
  } else {
    setState(elements.sendState, "File ready to send");
    setButtonLabel(elements.createOffer, "Create connection");
  }
}

function setSelectionEnabled(enabled) {
  elements.removeFile.disabled = !enabled;
  elements.fileInput.disabled = !enabled;
  elements.folderInput.disabled = !enabled;
  elements.browseFiles.disabled = !enabled;
  elements.chooseFolder.disabled = !enabled;
}

function resetPeer() {
  if (channel) channel.close();
  if (peer) peer.close();
  channel = null;
  peer = null;
  receiveQueue = Promise.resolve();
  receivedBytes = 0;
  resumeHandle = null;
  lastCheckpointBytes = 0;
}

function scheduleIncomingCheckpoint() {
  receiveQueue = receiveQueue.then(() => checkpointIncomingFile(false)).catch(() => {});
}

function makePeer(role, iceServers) {
  if (!window.isSecureContext) throw new Error("Serve this app over HTTPS or open it on localhost to use peer-to-peer connections.");
  if (!window.RTCPeerConnection) throw new Error("This browser does not support WebRTC peer-to-peer connections.");
  resetPeer();
  connectionWasOpen = false;
  clearNotice();
  const rtcConfig = { iceServers, iceCandidatePoolSize: 4 };
  if (FORCE_RELAY) rtcConfig.iceTransportPolicy = "relay";
  const connection = new RTCPeerConnection(rtcConfig);
  peer = connection;
  if (FORCE_RELAY) notify("TURN-only diagnostic is active. File traffic will pass through the relay and use server bandwidth.");
  connection.onconnectionstatechange = () => {
    if (connection.connectionState === "failed") {
      const state = role === "send" ? elements.sendState : elements.receiveState;
      const stateMessage = connectionWasOpen
        ? "Connection interrupted — reconnect to resume"
        : "Could not establish a network connection";
      const noticeMessage = connectionWasOpen
        ? "The encrypted connection was interrupted. Reconnect with the same files to resume."
        : DIRECT_CONNECTION_FAILURE;
      setState(state, stateMessage, "error");
      notify(noticeMessage, "error");
      if (role === "send" && selectedFiles.length) {
        senderResumeMatched = true;
        setSelectionEnabled(true);
        elements.createOffer.disabled = false;
        setButtonLabel(elements.createOffer, "Reconnect to resume");
      }
      if (role === "receive") {
        scheduleIncomingCheckpoint();
        stopReceiverRequest(false);
        elements.createAnswer.disabled = false;
      }
    }
  };
  if (role === "receive") {
    connection.ondatachannel = (event) => attachChannel(event.channel, "receive");
  }
  return connection;
}

function waitForIceGathering(connection) {
  if (connection.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timeout);
      connection.removeEventListener("icegatheringstatechange", onGatheringStateChange);
      if (error) reject(error);
      else resolve();
    };
    const onGatheringStateChange = () => {
      if (connection.iceGatheringState === "complete") {
        finish();
      }
    };
    const timeout = setTimeout(() => finish(new Error(DIRECT_CONNECTION_TIMEOUT)), ICE_GATHERING_TIMEOUT);
    connection.addEventListener("icegatheringstatechange", onGatheringStateChange);
    onGatheringStateChange();
  });
}

function attachChannel(dataChannel, role) {
  channel = dataChannel;
  channel.binaryType = "arraybuffer";
  channel.bufferedAmountLowThreshold = HIGH_WATER_MARK / 2;
  channel.onopen = () => {
    if (channel !== dataChannel) return;
    connectionWasOpen = true;
    const state = role === "send" ? elements.sendState : elements.receiveState;
    setState(state, "Secure data route ready", "connected");
    if (role === "send") sendFileMetadata();
  };
  channel.onclose = () => {
    if (channel !== dataChannel) return;
    const state = role === "send" ? elements.sendState : elements.receiveState;
    if (role === "receive" && !elements.receiveProgress.hidden && $("receive-progress-label").textContent !== "Transfer complete") {
      scheduleIncomingCheckpoint();
      stopReceiverRequest(false);
      elements.createAnswer.disabled = false;
      setState(state, connectionWasOpen ? "Connection interrupted — reconnect to resume" : "Could not establish a network connection", "error");
      notify(connectionWasOpen
        ? "The connection closed. Create a fresh connection with the same sender selection, then choose Resume transfer."
        : DIRECT_CONNECTION_FAILURE, "error");
    } else if (role === "send" && $("send-progress-label").textContent !== "Transfer complete") {
      senderResumeMatched = connectionWasOpen;
      setSelectionEnabled(true);
      setState(state, connectionWasOpen ? "Connection interrupted — reconnect to resume" : "Could not establish a network connection", "error");
      elements.createOffer.disabled = false;
      setButtonLabel(elements.createOffer, connectionWasOpen ? "Reconnect to resume" : "Try connection again");
      notify(connectionWasOpen
        ? "The connection closed. Re-select the same files and folders to resume."
        : DIRECT_CONNECTION_FAILURE, "error");
    } else if (role === "receive" && elements.receiveProgress.hidden) {
      stopReceiverRequest(false);
      elements.createAnswer.disabled = false;
      setState(state, "Connection closed");
    } else if (elements.sendProgress.hidden && elements.receiveProgress.hidden) {
      setState(state, "Connection closed");
    }
  };
  channel.onerror = () => notify("The data connection encountered an error. Please reconnect.", "error");
  if (role === "receive") channel.onmessage = handleIncomingMessage;
  if (role === "send") channel.onmessage = (event) => {
    if (typeof event.data !== "string") return;
    try {
      const message = JSON.parse(event.data);
      if (message.kind === "ready") {
        if (!sendZipPlan || !Number.isSafeInteger(message.offset) || message.offset < 0 || message.offset > sendZipPlan.size) {
          throw new Error("The receiver returned an invalid resume position. Reconnect and try again.");
        }
        if (!sendInProgress) streamZip(message.offset);
      }
      if (message.kind === "saved") {
        if (dataChannel.readyState === "open") dataChannel.send(JSON.stringify({ kind: "acknowledged" }));
        $("send-progress-label").textContent = "Transfer complete";
        $("send-progress-value").textContent = "100%";
        $("send-progress-bar").style.width = "100%";
        markSenderDownloaded();
      }
      if (message.kind === "progress") {
        if (message.transferId !== sendTransferId || !Number.isSafeInteger(message.receivedBytes)
          || message.receivedBytes < lastReceiverProgressBytes || message.receivedBytes > (sendZipPlan?.size || 0)) return;
        lastReceiverProgressBytes = message.receivedBytes;
        const total = sendZipPlan?.size || 0;
        const percent = total ? Math.min(100, Math.floor(lastReceiverProgressBytes / total * 100)) : 100;
        $("send-progress-label").textContent = "Receiver download progress";
        $("send-progress-value").textContent = `${percent}%`;
        $("send-progress-bar").style.width = `${percent}%`;
        $("send-progress-sent").textContent = `${formatBytes(lastReceiverProgressBytes)} of ${formatBytes(total)} received`;
      }
      if (message.kind === "error") notify(message.message || "Receiver reported a save error.", "error");
    } catch {
      notify("Received an invalid transfer message.", "error");
    }
  };
}

async function createOffer() {
  if (!selectedFiles.length) return;
  const sourceSelection = selectedFiles;
  let sessionStarted = false;
  try {
    senderPolling = false;
    if (elements.requestDialog.open) elements.requestDialog.close();
    currentPeerRequest = null;
    if (!sendTransferId) sendTransferId = newTransferId();
    elements.createOffer.disabled = true;
    setSelectionEnabled(false);
    elements.sendProgress.hidden = false;
    $("send-progress-label").textContent = "Preparing ZIP archive…";
    $("send-progress-value").textContent = "0%";
    $("send-progress-bar").style.width = "0%";
    $("send-progress-sent").textContent = "0 B checked";
    $("send-progress-speed").textContent = "";
    setButtonLabel(elements.createOffer, "Preparing ZIP");
    setState(elements.sendState, "Preparing ZIP archive locally…");
    sendZipPlan = await ZipArchive.buildPlan(sourceSelection, (inspected, total) => {
      const percent = total ? Math.floor(inspected / total * 100) : 100;
      $("send-progress-label").textContent = "Checking files for ZIP…";
      $("send-progress-value").textContent = `${percent}%`;
      $("send-progress-bar").style.width = `${percent}%`;
      $("send-progress-sent").textContent = `${formatBytes(inspected)} of ${formatBytes(total)} checked`;
    });
    if (selectedFiles !== sourceSelection) throw new Error("The selection changed while the ZIP archive was being prepared. Try again.");
    const savedResume = readSenderResume();
    const resumeStillMatches = senderResumeMatched
      && savedResume?.transferId === sendTransferId
      && (savedResume.selectionSignature || savedResume.signature) === fileSelectionSignature(sourceSelection)
      && savedResume.contentSignature === zipContentSignature(sendZipPlan);
    if (senderResumeMatched && !resumeStillMatches) {
      sendTransferId = newTransferId();
      senderResumeMatched = false;
      setButtonLabel(elements.createOffer, "Create connection");
      setState(elements.sendState, "Files differ from the interrupted transfer — starting fresh");
      notify("The selected file contents do not match the previous transfer. This transfer will start from the beginning.", "error");
    }
    persistSenderResume();
    setButtonLabel(elements.createOffer, "Preparing connection");
    setState(elements.sendState, "Preparing secure connection…");
    const connection = makePeer("send", await getIceServers());
    attachChannel(connection.createDataChannel("zaptransfer", { ordered: true }), "send");
    await connection.setLocalDescription(await connection.createOffer());
    await waitForIceGathering(connection);
    seedSessionId = newSessionToken();
    senderEventCursor = 0;
    await apiRequest("/api/sessions", {
      method: "POST",
      body: jsonBody({ sessionId: seedSessionId, offer: { type: connection.localDescription.type, sdp: connection.localDescription.sdp } }),
    });
    sessionStarted = true;
    elements.offerOutput.value = seedSessionId;
    elements.offerStep.hidden = false;
    elements.peerWaiting.hidden = false;
    setButtonLabel(elements.createOffer, "Create connection");
    setState(elements.sendState, senderResumeMatched ? "New connection ready — receiver can resume if a saved partial file exists" : "Connection ready — share the Seed Token");
    pollSenderEvents(seedSessionId);
  } catch (error) {
    setState(elements.sendState, "Could not create connection", "error");
    notify(error.message || "Could not create the connection.", "error");
    elements.createOffer.disabled = false;
    setButtonLabel(elements.createOffer, senderResumeMatched ? "Reconnect to resume" : "Create connection");
  } finally {
    if (!sessionStarted) setSelectionEnabled(true);
  }
}

async function requestConnection() {
  const username = elements.receiverUsername.value.trim();
  const sessionId = elements.incomingOffer.value.trim();
  try {
    if (!username || username.length > 32) throw new Error("Enter a temporary username (1–32 characters).");
    if (!/^[a-f0-9]{48}$/.test(sessionId)) throw new Error("Paste the complete Seed Token first.");
    if (receiverRequest) throw new Error("A connection request is already active. Wait for a response or refresh to cancel it.");
    elements.createAnswer.disabled = true;
    setRequestState("Sending request for sender approval…");
    const result = await apiRequest(`/api/sessions/${sessionId}/requests`, {
      method: "POST", body: jsonBody({ username }),
    });
    receiverRequest = { sessionId, requestId: result.requestId };
    setRequestState("Request sent — waiting for sender approval");
    pollReceiverRequest(sessionId, result.requestId);
  } catch (error) {
    if (error.status === 410) {
      markReceiverDownloaded();
      setRequestState("This Seed Token has already been downloaded", "connected");
      notify(error.message, "error");
    } else {
      setState(elements.receiveState, "Could not create connection", "error");
      notify(error.message || "Could not create the connection.", "error");
      elements.createAnswer.disabled = false;
    }
  }
}

function sendFileMetadata() {
  if (!sendZipPlan || !channel || channel.readyState !== "open") return;
  channel.send(JSON.stringify({
    kind: "file", format: "zip", transferId: sendTransferId,
    name: sendZipPlan.name, size: sendZipPlan.size, itemCount: sendZipPlan.itemCount, type: ZIP_ARCHIVE_TYPE,
  }));
  setState(elements.sendState, "Waiting for receiver to choose a save location…", "connected");
}

function handleIncomingMessage(event) {
  receiveQueue = receiveQueue.then(async () => {
    if (typeof event.data === "string") {
      const message = JSON.parse(event.data);
      if (message.kind === "file") {
        if (message.format !== "zip" || typeof message.transferId !== "string" || typeof message.name !== "string" || !Number.isSafeInteger(message.size) || message.size < 98 || !Number.isSafeInteger(message.itemCount) || message.itemCount < 1) {
          throw new Error("The sender provided invalid ZIP details. Disconnect and try again.");
        }
        incomingMetadata = message;
        receivedBytes = 0;
        receiveStartOffset = 0;
        lastProgressUpdateBytes = 0;
        elements.incomingName.textContent = message.name;
        elements.incomingDetail.textContent = `${message.itemCount} item${message.itemCount === 1 ? "" : "s"} · ${formatBytes(message.size)} ZIP archive`;
        elements.incomingFile.hidden = false;
        elements.acceptFile.disabled = false;
        let resumeRecord;
        try { resumeRecord = await getResumeRecord(message.transferId); }
        catch { resumeRecord = null; }
        const canResume = resumeRecord?.name === message.name && resumeRecord?.size === message.size && resumeRecord?.handle;
        setButtonLabel(elements.acceptFile, canResume ? "Resume transfer" : "Choose save location");
        setState(elements.receiveState, canResume ? "Interrupted transfer found — resume from saved file" : "File ready — choose where to save", "connected");
      } else if (message.kind === "complete") {
        if (!incomingMetadata || receivedBytes !== incomingMetadata.size) {
          throw new Error("The received ZIP size does not match the sender's details. The archive was not saved as complete.");
        }
        if (writable) {
          await writable.close();
          writable = null;
        }
        await stopReceiverRequest(true);
        if (channel?.readyState === "open") channel.send(JSON.stringify({ kind: "saved" }));
        $("receive-progress-label").textContent = "Transfer complete";
        $("receive-progress-value").textContent = "100%";
        $("receive-progress-bar").style.width = "100%";
        setState(elements.receiveState, "File saved successfully", "connected");
        markReceiverDownloaded(true);
      } else if (message.kind === "acknowledged") {
        if (incomingMetadata) await deleteResumeRecord(incomingMetadata.transferId);
        resumeHandle = null;
        elements.incomingOffer.value = "";
      } else if (message.kind === "error") {
        notify(message.message || "The sender could not complete the transfer.", "error");
      }
      return;
    }
    if (!writable || !incomingMetadata) throw new Error("Choose a save location before receiving the ZIP archive.");
    if (receivedBytes + event.data.byteLength > incomingMetadata.size) {
      throw new Error("The sender sent more data than the ZIP details indicated. The transfer was stopped.");
    }
    await writable.write(event.data);
    receivedBytes += event.data.byteLength;
    const total = incomingMetadata?.size || 0;
    const percent = total ? Math.min(100, Math.floor(receivedBytes / total * 100)) : 0;
    $("receive-progress-label").textContent = "Receiving ZIP archive…";
    $("receive-progress-value").textContent = `${percent}%`;
    $("receive-progress-bar").style.width = `${percent}%`;
    $("receive-progress-received").textContent = `${formatBytes(receivedBytes)} received`;
    $("receive-progress-speed").textContent = transferRate(receivedBytes - receiveStartOffset, receiveStartedAt);
    const progressThreshold = Math.min(PROGRESS_UPDATE_BYTES, Math.max(CHUNK_SIZE, Math.floor(total / 100)));
    if (channel?.readyState === "open"
      && (receivedBytes - lastProgressUpdateBytes >= progressThreshold || receivedBytes === total)) {
      channel.send(JSON.stringify({ kind: "progress", transferId: incomingMetadata.transferId, receivedBytes }));
      lastProgressUpdateBytes = receivedBytes;
    }
    if (receivedBytes - lastCheckpointBytes >= CHECKPOINT_SIZE) await checkpointIncomingFile(true);
  }).catch(async (error) => {
    notify(error.message || "Could not save the received ZIP archive.", "error");
    if (channel?.readyState === "open") channel.send(JSON.stringify({ kind: "error", message: "Receiver could not save the ZIP archive." }));
    try { await checkpointIncomingFile(false); } catch {}
    if (channel?.readyState === "open") channel.close();
  });
}

async function checkpointIncomingFile(reopenWriter) {
  if (!writable) return;
  const activeWriter = writable;
  writable = null;
  await activeWriter.close();
  lastCheckpointBytes = receivedBytes;
  if (reopenWriter && resumeHandle && channel?.readyState === "open" && peer?.connectionState === "connected") {
    writable = await resumeHandle.createWritable({ keepExistingData: true });
    await writable.seek(receivedBytes);
  }
}

function transferRate(bytes, startedAt) {
  if (!startedAt) return "";
  const seconds = Math.max((Date.now() - startedAt) / 1000, 0.1);
  return `${formatBytes(bytes / seconds)}/s`;
}

async function acceptIncomingFile() {
  try {
    if (!incomingMetadata) throw new Error("No incoming file is ready yet.");
    if (!window.showSaveFilePicker) throw new Error("Saving large files directly to disk requires a Chromium-based browser (Chrome or Edge) on HTTPS or localhost.");
    let record;
    try { record = await getResumeRecord(incomingMetadata.transferId); }
    catch { record = null; }
    const canResume = record?.name === incomingMetadata.name && record?.size === incomingMetadata.size && record?.handle;
    let handle;
    let resumed = false;
    if (canResume) {
      handle = record.handle;
      let permission = await handle.queryPermission({ mode: "readwrite" });
      if (permission !== "granted") permission = await handle.requestPermission({ mode: "readwrite" });
      if (permission === "granted") {
        receiveStartOffset = (await handle.getFile()).size;
        if (receiveStartOffset <= incomingMetadata.size) {
          writable = await handle.createWritable({ keepExistingData: true });
          await writable.seek(receiveStartOffset);
          resumed = true;
        } else {
          notify("The saved partial file does not match this transfer. Choose a new save location to start over.", "error");
        }
      }
    }
    if (!resumed) {
      handle = await window.showSaveFilePicker({ suggestedName: incomingMetadata.name });
      writable = await handle.createWritable();
      receiveStartOffset = 0;
      try {
        await saveResumeRecord({ transferId: incomingMetadata.transferId, name: incomingMetadata.name, size: incomingMetadata.size, handle });
      } catch {
        notify("This browser could not save resume information. The transfer can proceed, but may not be resumable.", "error");
      }
    }
    resumeHandle = handle;
    receivedBytes = receiveStartOffset;
    lastCheckpointBytes = receiveStartOffset;
    lastProgressUpdateBytes = receiveStartOffset;
    elements.incomingFile.hidden = true;
    elements.receiveProgress.hidden = false;
    receiveStartedAt = Date.now();
    const percent = incomingMetadata.size ? Math.floor(receiveStartOffset / incomingMetadata.size * 100) : 0;
    $("receive-progress-label").textContent = receiveStartOffset ? "Resuming ZIP archive…" : "Receiving ZIP archive…";
    $("receive-progress-value").textContent = percent + "%";
    $("receive-progress-bar").style.width = percent + "%";
    $("receive-progress-received").textContent = formatBytes(receiveStartOffset) + " received";
    channel.send(JSON.stringify({ kind: "ready", offset: receiveStartOffset }));
    setState(elements.receiveState, receiveStartOffset ? "Resuming directly to disk…" : "Receiving directly to disk…", "connected");
  } catch (error) {
    if (error.name === "AbortError") return;
    notify(error.message || "Could not open a save location.", "error");
  }
}

async function waitForBufferSpace(dataChannel = channel) {
  if (dataChannel.bufferedAmount <= HIGH_WATER_MARK || dataChannel.readyState !== "open") return;
  await new Promise((resolve) => {
    const finish = () => {
      dataChannel.removeEventListener("bufferedamountlow", finish);
      dataChannel.removeEventListener("close", finish);
      resolve();
    };
    dataChannel.addEventListener("bufferedamountlow", finish, { once: true });
    dataChannel.addEventListener("close", finish, { once: true });
  });
}

async function streamZip(startOffset = 0) {
  if (!sendZipPlan || !channel || channel.readyState !== "open" || sendInProgress) return;
  const dataChannel = channel;
  sendInProgress = true;
  elements.sendProgress.hidden = false;
  sendStartedAt = Date.now();
  let sentThisAttempt = 0;
  const startingPercent = sendZipPlan.size ? Math.floor(startOffset / sendZipPlan.size * 100) : 0;
  $("send-progress-label").textContent = startOffset ? "Resuming ZIP archive…" : "Sending ZIP archive…";
  $("send-progress-value").textContent = `${startingPercent}%`;
  $("send-progress-bar").style.width = `${startingPercent}%`;
  lastReceiverProgressBytes = startOffset;
  $("send-progress-sent").textContent = `${formatBytes(startOffset)} of ${formatBytes(sendZipPlan.size)} received by receiver`;
  $("send-progress-speed").textContent = "";
  try {
    for await (const data of ZipArchive.streamChunks(sendZipPlan, startOffset)) {
      if (dataChannel.readyState !== "open") throw new Error("The connection closed before the ZIP archive finished sending.");
      await waitForBufferSpace(dataChannel);
      if (dataChannel.readyState !== "open") throw new Error("The connection closed before the ZIP archive finished sending.");
      dataChannel.send(data);
      sentThisAttempt += data.byteLength;
      const sent = startOffset + sentThisAttempt;
      $("send-progress-label").textContent = "Sending ZIP archive…";
      $("send-progress-sent").textContent = `${formatBytes(lastReceiverProgressBytes)} of ${formatBytes(sendZipPlan.size)} received by receiver · ${formatBytes(sent)} sent`;
      $("send-progress-speed").textContent = transferRate(sentThisAttempt, sendStartedAt);
    }
    await waitForBufferSpace(dataChannel);
    if (dataChannel.readyState !== "open") throw new Error("The connection closed before the ZIP archive finished sending.");
    dataChannel.send(JSON.stringify({ kind: "complete" }));
    $("send-progress-label").textContent = "Transfer sent — confirming save…";
    setState(elements.sendState, "Waiting for receiver to confirm save…", "connected");
  } catch (error) {
    notify(error.message || "The ZIP archive could not be sent.", "error");
    senderResumeMatched = true;
    setSelectionEnabled(true);
    elements.createOffer.disabled = false;
    setButtonLabel(elements.createOffer, "Reconnect to resume");
    setState(elements.sendState, "Transfer interrupted", "error");
  } finally {
    sendInProgress = false;
  }
}

function switchTab(mode) {
  const sending = mode === "send";
  elements.sendTab.classList.toggle("active", sending);
  elements.receiveTab.classList.toggle("active", !sending);
  elements.sendTab.setAttribute("aria-selected", String(sending));
  elements.receiveTab.setAttribute("aria-selected", String(!sending));
  elements.sendPanel.hidden = !sending;
  elements.receivePanel.hidden = sending;
  clearNotice();
}

function readDirectoryEntries(reader) {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

function readDroppedEntry(entry, prefix = "") {
  const path = `${prefix}${entry.name}`;
  if (entry.isFile) {
    return new Promise((resolve, reject) => entry.file((file) => resolve([{ file, path }]), reject));
  }
  if (!entry.isDirectory) return Promise.resolve([]);
  const reader = entry.createReader();
  return (async () => {
    const children = [];
    while (true) {
      const batch = await readDirectoryEntries(reader);
      if (!batch.length) break;
      children.push(...batch);
    }
    const nestedFiles = [];
    for (const child of children) nestedFiles.push(...await readDroppedEntry(child, `${path}/`));
    return nestedFiles;
  })();
}

async function getDroppedFiles(dataTransfer) {
  const items = Array.from(dataTransfer.items || []).filter((item) => item.kind === "file");
  const entries = items.map((item) => item.webkitGetAsEntry?.()).filter(Boolean);
  if (entries.length) {
    const grouped = await Promise.all(entries.map((entry) => readDroppedEntry(entry)));
    return grouped.flat();
  }
  return Array.from(dataTransfer.files || [], (file) => ({ file, path: file.webkitRelativePath || file.name }));
}

elements.sendTab.addEventListener("click", () => switchTab("send"));
elements.receiveTab.addEventListener("click", () => switchTab("receive"));
elements.dropZone.addEventListener("click", () => {
  if (!elements.fileInput.disabled && !elements.filePickerDialog.open) elements.filePickerDialog.showModal();
});
elements.dropZone.addEventListener("keydown", (event) => {
  if ((event.key === "Enter" || event.key === " ") && !elements.fileInput.disabled && !elements.filePickerDialog.open) {
    event.preventDefault();
    elements.filePickerDialog.showModal();
  }
});
elements.browseFiles.addEventListener("click", () => elements.fileInput.click());
elements.chooseFolder.addEventListener("click", () => elements.folderInput.click());
elements.closeFilePicker.addEventListener("click", () => elements.filePickerDialog.close());
elements.filePickerDialog.addEventListener("click", (event) => {
  if (event.target === elements.filePickerDialog) elements.filePickerDialog.close();
});
elements.fileInput.addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  if (files.length) {
    updateSelectedFiles(files);
    elements.filePickerDialog.close();
  }
});
elements.folderInput.addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  if (files.length) {
    updateSelectedFiles(files);
    elements.filePickerDialog.close();
  }
});
elements.removeFile.addEventListener("click", () => {
  selectedFiles = [];
  sendZipPlan = null;
  sendTransferId = null;
  senderResumeMatched = false;
  elements.fileInput.value = "";
  elements.folderInput.value = "";
  elements.fileSummary.hidden = true;
  elements.filePrompt.textContent = "Choose files or a folder";
  elements.fileDetail.removeAttribute("aria-label");
  elements.createOffer.disabled = true;
  setButtonLabel(elements.createOffer, "Create connection");
  setState(elements.sendState, "Waiting for files");
  elements.sendProgress.hidden = true;
});
elements.dropZone.addEventListener("dragover", (event) => { event.preventDefault(); elements.dropZone.classList.add("dragging"); });
elements.dropZone.addEventListener("dragleave", () => elements.dropZone.classList.remove("dragging"));
elements.dropZone.addEventListener("drop", async (event) => {
  event.preventDefault();
  elements.dropZone.classList.remove("dragging");
  if (elements.fileInput.disabled) return;
  try {
    const droppedFiles = await getDroppedFiles(event.dataTransfer);
    if (droppedFiles.length) updateSelectedFiles(droppedFiles);
    else notify("This folder did not contain any files to send.", "error");
  } catch (error) {
    notify(error.message || "Could not read the dropped files or folder.", "error");
  }
});
elements.createOffer.addEventListener("click", createOffer);
elements.createAnswer.addEventListener("click", requestConnection);
elements.acceptFile.addEventListener("click", acceptIncomingFile);
elements.incomingOffer.addEventListener("input", () => {
  if (elements.incomingOffer.value.trim() === usedSeedToken) return;
  usedSeedToken = "";
  setButtonLabel(elements.createAnswer, "Request connection");
  elements.createAnswer.disabled = Boolean(receiverRequest);
  clearNotice();
});
elements.copyOffer.addEventListener("click", async () => { await navigator.clipboard.writeText(elements.offerOutput.value); elements.copyOffer.innerHTML = "Seed Token copied <span>✓</span>"; });
elements.requestDialog.addEventListener("cancel", (event) => event.preventDefault());
elements.approveTransfer.addEventListener("click", async () => {
  if (!seedSessionId || !currentPeerRequest) return;
  const request = currentPeerRequest;
  elements.approveTransfer.disabled = true;
  elements.rejectPeer.disabled = true;
  try {
    await apiRequest(`/api/sessions/${seedSessionId}/requests/${request.id}/decision`, {
      method: "POST", body: jsonBody({ decision: "approve" }),
    });
    elements.requestDialog.close();
    currentPeerRequest = null;
    setState(elements.sendState, "Receiver approved — connecting securely…");
  } catch (error) {
    notify(error.message || "Could not approve this request.", "error");
  } finally {
    elements.approveTransfer.disabled = false;
    elements.rejectPeer.disabled = false;
  }
});
elements.rejectPeer.addEventListener("click", async () => {
  if (!seedSessionId || !currentPeerRequest) return;
  const request = currentPeerRequest;
  elements.approveTransfer.disabled = true;
  elements.rejectPeer.disabled = true;
  try {
    await apiRequest(`/api/sessions/${seedSessionId}/requests/${request.id}/decision`, {
      method: "POST", body: jsonBody({ decision: "reject" }),
    });
    elements.requestDialog.close();
    currentPeerRequest = null;
    setState(elements.sendState, "Request rejected");
  } catch (error) {
    notify(error.message || "Could not reject this request.", "error");
  } finally {
    elements.approveTransfer.disabled = false;
    elements.rejectPeer.disabled = false;
  }
});

window.addEventListener("beforeunload", () => {
  senderPolling = false;
  stopReceiverRequest(false, true);
  if (writable) {
    const activeWriter = writable;
    writable = null;
    activeWriter.close().catch(() => {});
  }
  if (channel) channel.close();
  if (peer) peer.close();
});
