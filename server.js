'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { URL } = require('url');
const QRCode = require('qrcode');
const { WebSocketServer, WebSocket } = require('ws');

const HOST = '0.0.0.0';
const DEFAULT_PORT = 4173;
const MAX_PORT_ATTEMPTS = 20;
const MAX_PLAYERS = 4;
const PUBLIC_DIR = path.join(__dirname, 'public');
const requestedPort = parsePort(process.env.PORT) || DEFAULT_PORT;

const PLAYER_COLORS = ['#33e6ff', '#ffcf4a', '#ff5d8f', '#8cff66'];
const MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

let actualPort = requestedPort;
let phase = 'lobby';
let revision = 0;
let matchSequence = 0;
let activeMatch = null;

const slots = Array.from({ length: MAX_PLAYERS }, (_, index) => ({
  slot: index + 1,
  kind: null,
  name: null,
  connectionId: null,
  resumeToken: null,
  connected: false,
  joinedAt: null
}));

const clients = new Map();

const server = http.createServer(async (request, response) => {
  try {
    const requestUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);

    if (requestUrl.pathname === '/api/info') {
      const info = getServerInfo();
      sendJson(response, 200, {
        name: 'TIDAL BREAKERS',
        ...info,
        wsUrl: info.origin.replace(/^http/, 'ws') + '/ws',
        maxPlayers: MAX_PLAYERS,
        lobby: lobbySnapshot()
      });
      return;
    }

    if (requestUrl.pathname === '/api/qr') {
      const controllerUrl = getServerInfo().controllerUrl;
      const png = await QRCode.toBuffer(controllerUrl, {
        type: 'png',
        errorCorrectionLevel: 'M',
        margin: 2,
        width: 512,
        color: { dark: '#06272bff', light: '#ffffffff' }
      });
      response.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': png.length,
        'Cache-Control': 'no-store'
      });
      response.end(png);
      return;
    }

    serveStatic(requestUrl.pathname, request, response);
  } catch (error) {
    console.error('[http]', error);
    if (!response.headersSent) {
      sendJson(response, 500, { error: 'internal-server-error' });
    } else {
      response.end();
    }
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

server.on('upgrade', (request, socket, head) => {
  let pathname;
  try {
    pathname = new URL(request.url, `http://${request.headers.host || 'localhost'}`).pathname;
  } catch {
    socket.destroy();
    return;
  }

  if (pathname !== '/ws') {
    socket.destroy();
    return;
  }

  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit('connection', ws, request);
  });
});

wss.on('connection', (ws, request) => {
  const client = {
    id: crypto.randomUUID(),
    role: 'unknown',
    slot: null,
    alive: true,
    helloTimer: null,
    remoteAddress: request.socket.remoteAddress
  };
  clients.set(ws, client);

  client.helloTimer = setTimeout(() => {
    if (client.role === 'unknown' && ws.readyState === WebSocket.OPEN) {
      sendError(ws, 'hello-timeout', 'Send a hello message with role host or controller.');
      ws.close(4000, 'hello-timeout');
    }
  }, 10_000);
  client.helloTimer.unref?.();

  ws.on('pong', () => {
    client.alive = true;
  });

  ws.on('message', (raw, isBinary) => {
    if (isBinary) {
      sendError(ws, 'binary-not-supported', 'Only JSON text messages are accepted.');
      return;
    }

    let message;
    try {
      message = JSON.parse(raw.toString('utf8'));
    } catch {
      sendError(ws, 'invalid-json', 'Message must be valid JSON.');
      return;
    }

    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      sendError(ws, 'invalid-message', 'Message must be a JSON object.');
      return;
    }

    handleMessage(ws, client, message);
  });

  ws.on('close', () => {
    clearTimeout(client.helloTimer);
    clients.delete(ws);
    handleDisconnect(client);
  });

  ws.on('error', (error) => {
    console.warn(`[ws:${client.id.slice(0, 8)}] ${error.message}`);
  });
});

const heartbeat = setInterval(() => {
  for (const [ws, client] of clients) {
    if (!client.alive) {
      ws.terminate();
      continue;
    }
    client.alive = false;
    ws.ping();
  }
}, 25_000);
heartbeat.unref?.();

function handleMessage(ws, client, message) {
  const type = typeof message.type === 'string' ? message.type : '';

  if (client.role === 'unknown') {
    if (type === 'hello' || type === 'join' || type === 'register') {
      registerClient(ws, client, message);
    } else {
      sendError(ws, 'hello-required', 'First send {"type":"hello","role":"host|controller"}.');
    }
    return;
  }

  if (type === 'hello' || type === 'join' || type === 'register') {
    send(ws, {
      type: 'welcome',
      role: client.role,
      connectionId: client.id,
      slot: client.slot,
      phase,
      maxPlayers: MAX_PLAYERS,
      serverTime: Date.now()
    });
    sendLobby(ws);
    return;
  }

  if (client.role === 'host') {
    handleHostMessage(ws, message);
    return;
  }

  if (client.role === 'controller') {
    handleControllerMessage(ws, client, message);
  }
}

function registerClient(ws, client, message) {
  const role = message.role === 'controller' ? 'controller' : message.role === 'host' ? 'host' : null;
  if (!role) {
    sendError(ws, 'invalid-role', 'Role must be host or controller.');
    return;
  }

  clearTimeout(client.helloTimer);
  client.role = role;
  send(ws, {
    type: 'welcome',
    role,
    connectionId: client.id,
    phase,
    maxPlayers: MAX_PLAYERS,
    serverTime: Date.now()
  });

  if (role === 'host') {
    sendLobby(ws);
    if (activeMatch) {
      sendGameStart(ws, activeMatch);
    }
    return;
  }

  assignController(ws, client, message);
}

function assignController(ws, client, message) {
  const requestedToken = typeof message.resumeToken === 'string' ? message.resumeToken : null;
  let slot = requestedToken
    ? slots.find((candidate) => candidate.kind === 'phone' && candidate.resumeToken === requestedToken)
    : null;

  if (slot && slot.connected) {
    const oldSocket = findControllerSocket(slot.slot, ws);
    if (oldSocket) {
      oldSocket.close(4001, 'controller-reconnected');
    }
  }

  if (!slot && phase !== 'lobby') {
    rejectController(ws, 'roster-locked', 'The match has already started. Reconnect with the original resume token.');
    return;
  }

  if (!slot) {
    slot = slots.find((candidate) => candidate.kind === null);
  }

  if (!slot) {
    rejectController(ws, 'lobby-full', 'All four player slots are occupied.');
    return;
  }

  if (slot.kind === null) {
    slot.kind = 'phone';
    slot.name = cleanName(message.name, `Игрок ${slot.slot}`);
    slot.resumeToken = crypto.randomBytes(18).toString('base64url');
    slot.joinedAt = Date.now();
  } else if (message.name) {
    slot.name = cleanName(message.name, slot.name);
  }

  slot.connected = true;
  slot.connectionId = client.id;
  client.slot = slot.slot;
  revision += 1;

  send(ws, {
    type: 'assigned',
    slot: slot.slot,
    playerId: `P${slot.slot}`,
    color: PLAYER_COLORS[slot.slot - 1],
    name: slot.name,
    resumeToken: slot.resumeToken,
    phase
  });
  broadcastLobby();
}

function rejectController(ws, reason, message) {
  send(ws, { type: 'rejected', reason, message, phase });
  setTimeout(() => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.close(4004, reason);
    }
  }, 50).unref?.();
}

function handleHostMessage(ws, message) {
  switch (message.type) {
    case 'claim-local':
    case 'claimLocal':
      claimLocalSlot(ws, message);
      break;
    case 'release-local':
    case 'releaseLocal':
      releaseLocalSlot(ws, message);
      break;
    case 'start-game':
    case 'startGame':
      startGame(ws);
      break;
    case 'reset-lobby':
    case 'resetLobby':
    case 'reset-game':
      resetLobby();
      break;
    case 'game-state':
    case 'gameState':
      relayGameState(message);
      break;
    case 'feedback':
      relayFeedback(ws, message);
      break;
    case 'get-lobby':
    case 'getLobby':
      sendLobby(ws);
      break;
    default:
      sendError(ws, 'unknown-host-message', `Unknown host message: ${String(message.type)}`);
  }
}

function relayGameState(message) {
  const payload = {
    players: Array.isArray(message.players) ? message.players.slice(0, MAX_PLAYERS) : [],
    timeLeft: Number.isFinite(message.timeLeft) ? message.timeLeft : null,
    chaos: message.chaos ?? null,
    nextChaosIn: Number.isFinite(message.nextChaosIn) ? message.nextChaosIn : null,
    barrierLeft: Number.isFinite(message.barrierLeft) ? message.barrierLeft : null,
    barrierTotal: Number.isFinite(message.barrierTotal) ? message.barrierTotal : null,
    status: typeof message.status === 'string' ? message.status.slice(0, 24) : phase,
    victory: typeof message.victory === 'boolean' ? message.victory : null,
    serverTime: Date.now()
  };
  broadcastToRole('controller', { type: 'game-state', ...payload });
  broadcastToRole('controller', { type: 'gameState', ...payload });
}

function relayFeedback(ws, message) {
  const slotNumber = normalizeSlot(message.slot);
  if (!slotNumber) {
    sendError(ws, 'invalid-slot', 'feedback requires slot 1-4.');
    return;
  }

  const event = typeof message.event === 'string' ? message.event.slice(0, 48) : message.event ?? null;
  sendToControllerSlot(slotNumber, {
    type: 'feedback',
    slot: slotNumber,
    event,
    serverTime: Date.now()
  });
}

function claimLocalSlot(ws, message) {
  if (phase !== 'lobby') {
    sendError(ws, 'roster-locked', 'Local slots cannot change during a match.');
    return;
  }

  const requestedSlot = normalizeSlot(message.slot);
  const slot = requestedSlot
    ? slots[requestedSlot - 1]
    : slots.find((candidate) => candidate.kind === null);

  if (!slot) {
    sendError(ws, 'lobby-full', 'No free player slot is available.');
    return;
  }
  if (slot.kind !== null) {
    sendError(ws, 'slot-occupied', `Player slot ${slot.slot} is already occupied.`);
    return;
  }

  slot.kind = 'local';
  slot.name = cleanName(message.name, `Локальный ${slot.slot}`);
  slot.connectionId = null;
  slot.resumeToken = null;
  slot.connected = true;
  slot.joinedAt = Date.now();
  revision += 1;
  broadcastLobby();
}

function releaseLocalSlot(ws, message) {
  if (phase !== 'lobby') {
    sendError(ws, 'roster-locked', 'Local slots cannot change during a match.');
    return;
  }

  const requestedSlot = normalizeSlot(message.slot);
  if (!requestedSlot) {
    sendError(ws, 'invalid-slot', 'release-local requires slot 1-4.');
    return;
  }

  const slot = slots[requestedSlot - 1];
  if (slot.kind !== 'local') {
    sendError(ws, 'not-local', `Player slot ${requestedSlot} is not a local keyboard slot.`);
    return;
  }

  clearSlot(slot);
  revision += 1;
  broadcastLobby();
}

function startGame(ws) {
  if (phase !== 'lobby') {
    sendError(ws, 'already-started', 'A match is already running.');
    return;
  }

  const playerCount = occupiedSlots().length;
  if (playerCount < 1) {
    sendError(ws, 'no-players', 'Claim a local slot or connect at least one phone before starting.');
    return;
  }

  phase = 'playing';
  revision += 1;
  matchSequence += 1;
  activeMatch = {
    matchId: `${Date.now().toString(36)}-${matchSequence}`,
    startedAt: Date.now(),
    playerCount,
    roster: publicPlayers(),
    scaling: matchScaling(playerCount)
  };

  broadcastGameStart(activeMatch);
  broadcastLobby();
}

function resetLobby() {
  phase = 'lobby';
  activeMatch = null;

  for (const slot of slots) {
    if (slot.kind === 'phone' && !slot.connected) {
      clearSlot(slot);
    }
  }

  revision += 1;
  const payload = { type: 'reset', status: phase, lobby: lobbySnapshot(), serverTime: Date.now() };
  broadcast(payload);
  broadcast({ ...payload, type: 'lobby-reset' });
  broadcastLobby();
}

function handleControllerMessage(ws, client, message) {
  if (!client.slot) {
    sendError(ws, 'not-assigned', 'Controller does not have a player slot.');
    return;
  }

  if (message.type === 'input' || message.type === 'control' || message.type === 'move' || message.type === 'action') {
    const input = normalizeControllerInput(message);
    const event = {
      type: 'controller-input',
      slot: client.slot,
      playerId: `P${client.slot}`,
      color: PLAYER_COLORS[client.slot - 1],
      seq: Number.isSafeInteger(message.seq) ? message.seq : null,
      input,
      move: input.move ?? null,
      action: input.action ?? null,
      serverTime: Date.now()
    };
    broadcastToRole('host', event);
    send(ws, { type: 'input-ack', seq: event.seq, serverTime: event.serverTime });
    return;
  }

  if (message.type === 'ping') {
    send(ws, { type: 'pong', clientTime: message.clientTime ?? null, serverTime: Date.now() });
    return;
  }

  sendError(ws, 'unknown-controller-message', `Unknown controller message: ${String(message.type)}`);
}

function normalizeControllerInput(message) {
  const nested = message.input && typeof message.input === 'object' && !Array.isArray(message.input)
    ? message.input
    : null;
  const source = nested || message;
  const input = {};

  for (const key of ['x', 'y', 'moveX', 'moveY', 'aimX', 'aimY']) {
    if (Number.isFinite(source[key])) {
      input[key] = clamp(source[key], -1, 1);
    }
  }

  if (source.move !== undefined) {
    input.move = normalizeMove(source.move);
  }
  if (message.move !== undefined && input.move === undefined) {
    input.move = normalizeMove(message.move);
  }

  for (const key of ['action', 'pressed', 'reflect', 'fire', 'switchMode', 'boost']) {
    if (source[key] !== undefined) {
      input[key] = typeof source[key] === 'string' ? source[key].slice(0, 32) : Boolean(source[key]);
    }
  }
  if (message.action !== undefined && input.action === undefined) {
    input.action = typeof message.action === 'string' ? message.action.slice(0, 32) : Boolean(message.action);
  }

  if (typeof source.mode === 'string') {
    input.mode = source.mode.slice(0, 24);
  }

  return input;
}

function normalizeMove(value) {
  if (Number.isFinite(value)) {
    return clamp(value, -1, 1);
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const move = {};
    if (Number.isFinite(value.x)) move.x = clamp(value.x, -1, 1);
    if (Number.isFinite(value.y)) move.y = clamp(value.y, -1, 1);
    return move;
  }
  if (typeof value === 'string') {
    return value.slice(0, 24);
  }
  return Boolean(value);
}

function handleDisconnect(client) {
  if (client.role !== 'controller' || !client.slot) {
    return;
  }

  const slot = slots[client.slot - 1];
  if (slot.connectionId !== client.id) {
    return;
  }

  if (phase === 'lobby') {
    clearSlot(slot);
  } else {
    slot.connected = false;
    slot.connectionId = null;
  }
  revision += 1;
  broadcastLobby();
}

function lobbySnapshot() {
  const players = publicPlayers();
  const playerCount = players.filter((player) => player.occupied).length;
  return {
    status: phase,
    phase,
    locked: phase !== 'lobby',
    revision,
    maxPlayers: MAX_PLAYERS,
    playerCount,
    canStart: phase === 'lobby' && playerCount > 0,
    players,
    slots: players,
    match: activeMatch
      ? {
          matchId: activeMatch.matchId,
          startedAt: activeMatch.startedAt,
          playerCount: activeMatch.playerCount,
          scaling: activeMatch.scaling
        }
      : null
  };
}

function publicPlayers() {
  return slots.map((slot) => ({
    slot: slot.slot,
    playerId: `P${slot.slot}`,
    color: PLAYER_COLORS[slot.slot - 1],
    occupied: slot.kind !== null,
    kind: slot.kind,
    source: slot.kind,
    name: slot.name,
    connected: slot.kind === 'local' ? true : slot.connected,
    joinedAt: slot.joinedAt
  }));
}

function matchScaling(playerCount) {
  const perPlayerCapacity = 3 + Math.ceil(playerCount / 2);
  return {
    playerCount,
    difficultyMultiplier: Number((1 + (playerCount - 1) * 0.35).toFixed(2)),
    barrierBlockTarget: 14 + playerCount * 6,
    activeBallLimit: playerCount,
    ballReserve: playerCount * perPlayerCapacity,
    perPlayerCapacity,
    suppliesMultiplier: playerCount
  };
}

function sendLobby(ws) {
  const snapshot = lobbySnapshot();
  send(ws, { type: 'lobby', ...snapshot, lobby: snapshot });
  send(ws, { type: 'lobby-state', ...snapshot, lobby: snapshot });
}

function broadcastLobby() {
  const snapshot = lobbySnapshot();
  broadcast({ type: 'lobby', ...snapshot, lobby: snapshot });
  broadcast({ type: 'lobby-state', ...snapshot, lobby: snapshot });
}

function sendGameStart(ws, match) {
  const payload = {
    matchId: match.matchId,
    startedAt: match.startedAt,
    playerCount: match.playerCount,
    players: match.roster,
    roster: match.roster,
    scaling: match.scaling
  };
  send(ws, { type: 'gameStart', ...payload });
  send(ws, { type: 'game-started', ...payload });
}

function broadcastGameStart(match) {
  const payload = {
    matchId: match.matchId,
    startedAt: match.startedAt,
    playerCount: match.playerCount,
    players: match.roster,
    roster: match.roster,
    scaling: match.scaling
  };
  broadcast({ type: 'gameStart', ...payload });
  broadcast({ type: 'game-started', ...payload });
}

function broadcast(message) {
  for (const ws of clients.keys()) {
    send(ws, message);
  }
}

function broadcastToRole(role, message) {
  for (const [ws, client] of clients) {
    if (client.role === role) {
      send(ws, message);
    }
  }
}

function sendToControllerSlot(slotNumber, message) {
  for (const [ws, client] of clients) {
    if (client.role === 'controller' && client.slot === slotNumber) {
      send(ws, message);
    }
  }
}

function send(ws, message) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function sendError(ws, code, message) {
  send(ws, { type: 'error', code, message, phase, serverTime: Date.now() });
}

function findControllerSocket(slotNumber, except) {
  for (const [ws, client] of clients) {
    if (ws !== except && client.role === 'controller' && client.slot === slotNumber) {
      return ws;
    }
  }
  return null;
}

function occupiedSlots() {
  return slots.filter((slot) => slot.kind !== null);
}

function clearSlot(slot) {
  slot.kind = null;
  slot.name = null;
  slot.connectionId = null;
  slot.resumeToken = null;
  slot.connected = false;
  slot.joinedAt = null;
}

function normalizeSlot(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= MAX_PLAYERS ? number : null;
}

function cleanName(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const name = value.trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 24);
  return name || fallback;
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function getServerInfo() {
  const lanAddress = getLanAddress();
  const origin = `http://${lanAddress}:${actualPort}`;
  return {
    origin,
    hostUrl: `${origin}/`,
    controllerUrl: `${origin}/controller.html`,
    localOrigin: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    lanAddress
  };
}

function getLanAddress() {
  const candidates = [];
  for (const [interfaceName, addresses] of Object.entries(os.networkInterfaces())) {
    for (const address of addresses || []) {
      const isIPv4 = address.family === 'IPv4' || address.family === 4;
      if (!isIPv4 || address.internal) continue;
      const privateAddress = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address.address);
      const preferredInterface = /^(en\d+|eth\d+|wlan\d+|wi-?fi)$/i.test(interfaceName);
      const virtualInterface = /^(utun|docker|vbox|vmnet|bridge|awdl|llw)/i.test(interfaceName);
      candidates.push({
        address: address.address,
        score: (privateAddress ? 4 : 0) + (preferredInterface ? 2 : 0) - (virtualInterface ? 3 : 0)
      });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.address || '127.0.0.1';
}

function serveStatic(pathname, request, response) {
  const aliases = {
    '/': '/index.html',
    '/host': '/index.html',
    '/controller': '/controller.html'
  };

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(aliases[pathname] || pathname);
  } catch {
    sendJson(response, 400, { error: 'bad-path' });
    return;
  }

  const relativePath = decodedPath.replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIR, relativePath);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    sendJson(response, 403, { error: 'forbidden' });
    return;
  }

  fs.stat(filePath, (statError, stats) => {
    if (statError || !stats.isFile()) {
      sendJson(response, 404, { error: 'not-found' });
      return;
    }

    const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    response.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stats.size,
      'Cache-Control': 'no-cache'
    });

    if (request.method === 'HEAD') {
      response.end();
      return;
    }

    const stream = fs.createReadStream(filePath);
    stream.on('error', () => response.destroy());
    stream.pipe(response);
  });
}

function sendJson(response, statusCode, value) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  response.end(body);
}

function parsePort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

function listen(port, attempt = 0) {
  const onListening = () => {
    server.removeListener('error', onError);
    actualPort = port;
    const info = getServerInfo();
    console.log(`[server] Host:       ${info.localOrigin}`);
    console.log(`[server] LAN host:   ${info.origin}`);
    console.log(`[server] Controller: ${info.controllerUrl}`);
  };

  const onError = (error) => {
    server.removeListener('listening', onListening);
    if (error.code === 'EADDRINUSE' && attempt < MAX_PORT_ATTEMPTS) {
      const nextPort = port + 1;
      console.warn(`[server] Port ${port} is busy; trying ${nextPort}.`);
      listen(nextPort, attempt + 1);
      return;
    }
    console.error('[server] Failed to start:', error);
    process.exitCode = 1;
  };

  server.once('error', onError);
  server.once('listening', onListening);
  server.listen(port, HOST);
}

listen(requestedPort);
