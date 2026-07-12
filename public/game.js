(() => {
  'use strict';

  const $ = (selector) => document.querySelector(selector);
  const canvas = $('#game');
  const ctx = canvas.getContext('2d');

  const ui = {
    lobby: $('#lobbyPanel'),
    slotGrid: $('#slotGrid'),
    keyboardButton: $('#keyboardButton'),
    startButton: $('#startButton'),
    startCount: $('#startCount'),
    crewScale: $('#crewScale'),
    barrierScale: $('#barrierScale'),
    ammoScale: $('#ammoScale'),
    qr: $('#qrImage'),
    joinUrl: $('#joinUrl'),
    networkDot: $('#networkDot'),
    networkText: $('#networkText'),
    missionHud: $('#missionHud'),
    barrierReadout: $('#barrierReadout'),
    chaosLabel: $('#chaosLabel'),
    chaosTimer: $('#chaosTimer'),
    matchTimer: $('#matchTimer'),
    gameUi: $('#gameUi'),
    objectiveTitle: $('#objectiveTitle'),
    objectiveCopy: $('#objectiveCopy'),
    bossPanel: $('#bossPanel'),
    bossState: $('#bossState'),
    bossHpText: $('#bossHpText'),
    bossHealthFill: $('#bossHealthFill'),
    artifactState: $('#artifactState'),
    playerCards: $('#playerCards'),
    keyboardHelp: $('#keyboardHelp'),
    chaosBanner: $('#chaosBanner'),
    chaosBannerTitle: $('#chaosBannerTitle'),
    chaosBannerCopy: $('#chaosBannerCopy'),
    result: $('#resultPanel'),
    resultEmblem: $('#resultEmblem'),
    resultTitle: $('#resultTitle'),
    resultCopy: $('#resultCopy'),
    resultStats: $('#resultStats'),
    rematch: $('#rematchButton'),
    sound: $('#soundButton'),
    toast: $('#toast'),
  };

  const COLORS = ['#51f2d3', '#ffdc69', '#ff6f76', '#9c8cff'];
  const RGB = ['81,242,211', '255,220,105', '255,111,118', '156,140,255'];
  const PILOT_NAMES = ['МАНТА', 'КОЛИБРИ', 'МАРЛИН', 'ГЕККОН'];
  const BASE_ANGLE = Math.PI / 2;
  const MATCH_SECONDS = 180;
  const CHAOS_INTERVAL = 30;
  const TAU = Math.PI * 2;
  const QA_MODE = new URLSearchParams(location.search).has('qa');

  const CHAOS = [
    { id: 'tide', name: 'ЛУННЫЙ ПРИЛИВ', copy: 'Шары тянет к сердцу острова', force: 'in' },
    { id: 'ebb', name: 'ОБРАТНЫЙ ОТЛИВ', copy: 'Всё выталкивает в открытый океан', force: 'out' },
    { id: 'wind', name: 'ШКВАЛЬНЫЙ ПАССАТ', copy: 'Сильный ветер сносит траектории', force: 'wind' },
    { id: 'vortex', name: 'БИРЮЗОВЫЙ ВОДОВОРОТ', copy: 'Поток закручивает каждый шар', force: 'spin' },
    { id: 'dense', name: 'ГУСТОЙ ВОЗДУХ', copy: 'Шары замедляются, но лучше слушаются', force: 'drag' },
  ];

  const state = {
    socket: null,
    connected: false,
    lobbyPlayers: [],
    status: 'lobby',
    maxPlayers: 4,
    match: null,
    inputs: new Map(),
    keys: { left: false, right: false, up: false, down: false },
    localSlot: null,
    sound: true,
    audio: null,
    previewBlocks: [],
    particles: [],
    rings: [],
    lastFrame: performance.now(),
    backgroundTime: 0,
    lastStateSend: 0,
    bannerTimer: 0,
    toastTimer: 0,
    viewport: null,
  };

  function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function angleDiff(a, b) { return Math.atan2(Math.sin(a - b), Math.cos(a - b)); }
  function fmtTime(seconds) {
    const safe = Math.max(0, Math.ceil(seconds));
    return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`;
  }

  function scalingFor(count) {
    const n = clamp(count || 1, 1, 4);
    const blocks = 14 + n * 6;
    const capacity = 3 + Math.ceil(n / 2);
    let durability = 0;
    for (let i = 0; i < blocks; i += 1) durability += blockHealth(i, n);
    return {
      players: n,
      blocks,
      durability,
      capacity,
      totalAmmo: capacity * n,
      speed: 1 + (n - 1) * 0.045,
      chaos: 1 + (n - 1) * 0.1,
    };
  }

  function blockHealth(index, count) {
    let hp = 1;
    if (count > 1 && ((index * 5 + 3) % 7) < count - 1) hp += 1;
    if (count === 4 && index % 13 === 0) hp += 1;
    return hp;
  }

  function normalizePlayer(raw, index = 0) {
    const slotValue = raw?.slot ?? raw?.playerId ?? index + 1;
    const slot = Number(String(slotValue).replace(/\D/g, '')) || index + 1;
    const kindRaw = raw?.kind ?? raw?.role ?? raw?.type ?? (raw?.local ? 'local' : 'controller');
    const kind = String(kindRaw).toLowerCase().includes('local') || String(kindRaw).toLowerCase().includes('keyboard')
      ? 'local' : 'controller';
    return {
      ...raw,
      slot,
      playerId: raw?.playerId ?? slot,
      kind,
      color: raw?.color || COLORS[(slot - 1) % COLORS.length],
      connected: raw?.connected !== false,
      name: raw?.name || PILOT_NAMES[(slot - 1) % PILOT_NAMES.length],
    };
  }

  function occupiedPlayers(payload = state.lobbyPlayers) {
    return (Array.isArray(payload) ? payload : [])
      .filter((player) => player && (player.occupied !== false) && (player.connected !== false || player.kind === 'local' || player.local))
      .map(normalizePlayer)
      .sort((a, b) => a.slot - b.slot);
  }

  function send(message) {
    if (state.socket?.readyState === WebSocket.OPEN) state.socket.send(JSON.stringify(message));
  }

  function connectSocket() {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${protocol}//${location.host}/ws`);
    state.socket = socket;

    socket.addEventListener('open', () => {
      state.connected = true;
      ui.networkDot.classList.add('online');
      ui.networkText.textContent = 'СЕРВЕР В СЕТИ · ЛОББИ ОТКРЫТО';
      send({ type: 'hello', role: 'host' });
    });

    socket.addEventListener('close', () => {
      state.connected = false;
      ui.networkDot.classList.remove('online');
      ui.networkText.textContent = 'ПОВТОРНОЕ ПОДКЛЮЧЕНИЕ…';
      setTimeout(connectSocket, 1100);
    });

    socket.addEventListener('error', () => socket.close());
    socket.addEventListener('message', (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      handleServer(message);
    });
  }

  function handleServer(message) {
    const type = message.type;
    if (type === 'welcome') {
      state.maxPlayers = message.maxPlayers || 4;
      return;
    }

    if (type === 'lobby' || type === 'lobby-state') {
      const source = message.players || message.slots || message.roster || [];
      if (state.match) {
        source.forEach((entry, index) => {
          if (entry?.occupied && entry.connected === false) {
            const player = normalizePlayer(entry, index);
            state.inputs.set(player.slot, { move: 0, action: false });
          }
        });
      }
      state.lobbyPlayers = source.filter((entry) => entry && (entry.occupied !== false) && (entry.kind || entry.role || entry.connected || entry.local || entry.playerId || entry.slot));
      const serverStatus = message.status || message.phase;
      // On a fresh host refresh the server sends the locked lobby before the
      // active match payload. Keep the view startable until that payload arrives.
      if (state.match || serverStatus === 'lobby') state.status = serverStatus || state.status;
      updateLobby();
      return;
    }

    if (type === 'controller-input') {
      const slot = Number(message.slot ?? message.playerId ?? message.controller?.slot);
      const input = message.input || message.payload || message;
      if (slot) applyInput(slot, input);
      return;
    }

    if (type === 'gameStart' || type === 'game-started') {
      if (state.match && state.status === 'playing') return;
      const roster = occupiedPlayers(message.players || message.roster || state.lobbyPlayers);
      if (roster.length) startMatch(roster, message.scaling);
      return;
    }

    if (type === 'reset' || type === 'lobby-reset') {
      resetView();
      return;
    }

    if (type === 'error' || type === 'rejected') showToast(message.message || message.reason || 'Команда отклонена');
  }

  async function loadJoinInfo() {
    try {
      const response = await fetch('/api/info');
      const info = await response.json();
      const controllerUrl = info.controllerUrl || `${location.origin}/controller.html`;
      ui.joinUrl.textContent = controllerUrl.replace(/^https?:\/\//, '');
      ui.qr.src = `/api/qr?url=${encodeURIComponent(controllerUrl)}`;
    } catch {
      const fallback = `${location.origin}/controller.html`;
      ui.joinUrl.textContent = fallback.replace(/^https?:\/\//, '');
      ui.qr.src = `/api/qr?url=${encodeURIComponent(fallback)}`;
    }
  }

  function updateLobby() {
    const players = occupiedPlayers();
    const local = players.find((player) => player.kind === 'local');
    state.localSlot = local?.slot || null;

    ui.slotGrid.innerHTML = '';
    for (let slot = 1; slot <= 4; slot += 1) {
      const player = players.find((entry) => entry.slot === slot);
      const card = document.createElement('article');
      card.className = `player-slot${player ? ' occupied' : ''}`;
      card.style.setProperty('--player', COLORS[slot - 1]);
      card.dataset.slot = String(slot);
      card.innerHTML = `
        <div class="slot-top"><span class="slot-number">P${slot}</span><i class="slot-signal"></i></div>
        <b class="slot-name">${player ? player.name : 'СВОБОДЕН'}</b>
        <span class="slot-type">${player ? (player.kind === 'local' ? 'КЛАВИАТУРА ХОСТА' : 'ТЕЛЕФОН ПОДКЛЮЧЁН') : 'СКАНИРУЙТЕ QR'}</span>`;
      ui.slotGrid.append(card);
    }

    const count = players.length;
    const scale = scalingFor(Math.max(1, count));
    ui.crewScale.textContent = `${count} / 4`;
    ui.barrierScale.textContent = count ? `${scale.blocks} ${pluralBlocks(scale.blocks)} · ${scale.durability} HP` : '—';
    ui.ammoScale.textContent = count ? `${scale.totalAmmo} ${pluralBalls(scale.totalAmmo)}` : '—';
    ui.startButton.disabled = !count || !state.connected || state.status === 'playing';
    ui.startCount.textContent = count ? `${count} ${pluralPlayers(count)} · ${scale.totalAmmo} ${pluralBalls(scale.totalAmmo)}` : 'НУЖЕН 1 ИГРОК';
    ui.keyboardButton.querySelector('b').textContent = local ? 'Убрать клавиатуру' : 'Добавить клавиатуру';
  }

  function pluralPlayers(count) {
    if (count === 1) return 'ИГРОК';
    return count < 5 ? 'ИГРОКА' : 'ИГРОКОВ';
  }

  function pluralBalls(count) {
    const tens = count % 100;
    const units = count % 10;
    if (tens >= 11 && tens <= 14) return 'ШАРОВ';
    if (units === 1) return 'ШАР';
    if (units >= 2 && units <= 4) return 'ШАРА';
    return 'ШАРОВ';
  }

  function pluralBlocks(count) {
    const tens = count % 100;
    const units = count % 10;
    if (tens >= 11 && tens <= 14) return 'БЛОКОВ';
    if (units === 1) return 'БЛОК';
    if (units >= 2 && units <= 4) return 'БЛОКА';
    return 'БЛОКОВ';
  }

  function toggleKeyboard() {
    if (!state.connected || state.status !== 'lobby') return;
    send({ type: state.localSlot ? 'release-local' : 'claim-local', slot: state.localSlot || undefined });
  }

  function requestStart() {
    const players = occupiedPlayers();
    if (!players.length || state.status !== 'lobby') return;
    state.status = 'starting';
    ui.startButton.disabled = true;
    ui.startCount.textContent = 'СИНХРОНИЗАЦИЯ…';
    send({ type: 'start-game' });
  }

  function createBlocks(count) {
    const scale = scalingFor(count);
    const layers = count >= 3 ? 3 : 2;
    const blocks = [];
    let cursor = 0;
    for (let layer = 0; layer < layers; layer += 1) {
      const remainingLayers = layers - layer;
      const layerCount = layer === layers - 1 ? scale.blocks - cursor : Math.round(scale.blocks / layers);
      for (let i = 0; i < layerCount; i += 1) {
        const hp = blockHealth(cursor, count);
        blocks.push({
          id: cursor,
          layer,
          layerCount,
          angle: (i / layerCount) * TAU + (layer % 2 ? Math.PI / layerCount : 0),
          hp,
          maxHp: hp,
          alive: true,
          pulse: Math.random() * TAU,
        });
        cursor += 1;
      }
    }
    return blocks;
  }

  function startMatch(roster, serverScale) {
    const arena = metrics();
    const players = roster.map((raw, index) => {
      const base = normalizePlayer(raw, index);
      const spawnAngle = -Math.PI / 2 + (index / roster.length) * TAU;
      const spawnRadius = arena.radius * (0.9 - (index % 2) * 0.035);
      return {
        ...base,
        angle: spawnAngle,
        x: arena.cx + Math.cos(spawnAngle) * spawnRadius,
        y: arena.cy + Math.sin(spawnAngle) * spawnRadius,
        vx: 0,
        vy: 0,
        inputX: 0,
        inputY: 0,
        actionDown: false,
        mode: 'shield',
        modeCooldown: 0,
        fireCooldown: 0,
        stun: 0,
        hasArtifact: false,
        shots: 0,
        stuns: 0,
        ammo: 0,
        capacity: 0,
        resupply: 0,
        score: 0,
        catches: 0,
        lost: 0,
        flash: 0,
      };
    });
    const scale = { ...scalingFor(players.length), ...(serverScale || {}) };
    // Gameplay values stay deterministic even if the server only sends display scaling.
    scale.blocks = scalingFor(players.length).blocks;
    scale.capacity = scalingFor(players.length).capacity;
    scale.totalAmmo = scale.capacity * players.length;
    players.forEach((player) => { player.capacity = scale.capacity; player.ammo = scale.capacity; });
    let blocks = createBlocks(players.length);
    if (QA_MODE) {
      const testBlock = [...blocks].sort((a, b) => Math.abs(angleDiff(a.angle, -Math.PI / 2)) - Math.abs(angleDiff(b.angle, -Math.PI / 2)))[0];
      blocks = [{ ...testBlock, hp: 1, maxHp: 1, alive: true }];
    }
    const durability = blocks.reduce((sum, block) => sum + block.hp, 0);
    const bossMaxHp = QA_MODE ? 2 : 18 + players.length * 8;

    state.match = {
      players,
      scale,
      blocks,
      balls: [],
      bullets: [],
      helpers: [],
      totalDurability: durability,
      boss: { hp: bossMaxHp, maxHp: bossMaxHp, alive: true, hitFlash: 0 },
      artifact: null,
      helperTimer: 4.5,
      maxHelpers: QA_MODE ? 0 : Math.min(5, 1 + players.length),
      winner: null,
      timeLeft: MATCH_SECONDS,
      elapsed: 0,
      chaosIndex: 0,
      chaos: null,
      nextChaos: CHAOS_INTERVAL,
      hits: 0,
      launched: 0,
      result: null,
      stateTick: 0,
    };
    state.status = 'playing';
    state.inputs.clear();
    state.particles.length = 0;
    state.rings.length = 0;
    ui.lobby.hidden = true;
    ui.result.hidden = true;
    ui.gameUi.hidden = false;
    ui.missionHud.hidden = false;
    ui.keyboardHelp.hidden = !players.some((player) => player.kind === 'local');
    createPlayerCards();
    activateChaos(0);
    updateGameHud();
    tone(420, 0.12, 'sine', 0.04);
  }

  function createPlayerCards() {
    ui.playerCards.innerHTML = '';
    state.match.players.forEach((player) => {
      const card = document.createElement('article');
      card.className = 'player-card';
      card.dataset.slot = String(player.slot);
      card.style.setProperty('--player', player.color);
      card.innerHTML = `
        <header><b>P${player.slot} · ${player.name}</b><span class="player-state">ЩИТ</span></header>
        <div class="ammo-row"><div class="ammo-dots"></div><span class="score-label">0 HIT</span></div>
        <div class="resupply"><i></i></div>`;
      ui.playerCards.append(card);
    });
    updatePlayerCards();
  }

  function updatePlayerCards() {
    if (!state.match) return;
    state.match.players.forEach((player) => {
      const card = ui.playerCards.querySelector(`[data-slot="${player.slot}"]`);
      if (!card) return;
      const dots = card.querySelector('.ammo-dots');
      dots.style.display = 'contents';
      dots.innerHTML = Array.from({ length: player.capacity }, (_, index) => `<i class="ammo-dot${index < player.ammo ? ' loaded' : ''}"></i>`).join('');
      card.querySelector('.score-label').textContent = `${player.score} HIT · ${player.stuns} STUN`;
      card.querySelector('.player-state').textContent = player.stun > 0
        ? `ОГЛУШЕН ${player.stun.toFixed(1)}`
        : player.hasArtifact ? 'АРТЕФАКТ' : player.mode === 'weapon' ? 'ПУШКА' : 'ЩИТ';
      card.querySelector('.resupply i').style.width = `${clamp(player.resupply / 1.35, 0, 1) * 100}%`;
      card.classList.toggle('need-ammo', player.ammo === 0 && countLaunchedBalls(player.slot) === 0);
      card.classList.toggle('weapon', player.mode === 'weapon');
      card.classList.toggle('stunned', player.stun > 0);
      card.classList.toggle('carrier', player.hasArtifact);
    });
  }

  function applyInput(slot, input) {
    const previous = state.inputs.get(slot) || { x: 0, y: 0, action: false, switchMode: false };
    const move = input.move && typeof input.move === 'object' ? input.move : input;
    let nextX = clamp(Number(move.x ?? move.moveX ?? (typeof input.move === 'number' ? input.move : previous.x)) || 0, -1, 1);
    let nextY = clamp(Number(move.y ?? move.moveY ?? previous.y) || 0, -1, 1);
    const magnitude = Math.hypot(nextX, nextY);
    if (magnitude > 1) { nextX /= magnitude; nextY /= magnitude; }
    const nextAction = Boolean(input.action ?? input.launch ?? input.down ?? false);
    const nextSwitch = Boolean(input.switchMode ?? input.modeToggle ?? false);
    state.inputs.set(slot, { x: nextX, y: nextY, action: nextAction, switchMode: nextSwitch });
    if (state.status === 'playing' && nextSwitch && !previous.switchMode) togglePlayerMode(slot);
    if (state.status === 'playing' && nextAction && !previous.action) performAction(slot);
  }

  function localPlayer() {
    return state.match?.players.find((player) => player.kind === 'local') || null;
  }

  function togglePlayerMode(slot) {
    const player = state.match?.players.find((entry) => entry.slot === Number(slot));
    if (!player || player.stun > 0 || player.modeCooldown > 0) return;
    player.mode = player.mode === 'shield' ? 'weapon' : 'shield';
    player.modeCooldown = 0.22;
    player.flash = 1;
    showToast(`P${player.slot}: ${player.mode === 'weapon' ? 'ПУШКА ВКЛЮЧЕНА' : 'ЩИТ ВКЛЮЧЕН'}`);
    send({ type: 'feedback', slot: player.slot, event: player.mode === 'weapon' ? 'weapon' : 'shield' });
    tone(player.mode === 'weapon' ? 350 : 590, 0.08, 'square', 0.025);
    updatePlayerCards();
  }

  function performAction(slot) {
    const player = state.match?.players.find((entry) => entry.slot === Number(slot));
    if (!player || player.stun > 0) return;
    if (player.mode === 'weapon') fireBullet(player);
    else launchBall(slot);
  }

  function fireBullet(player) {
    const match = state.match;
    if (!match || player.fireCooldown > 0) return;
    const m = metrics();
    const shield = shieldGeometry(player, m);
    const inputLength = Math.hypot(player.inputX, player.inputY);
    let dx = shield.nx;
    let dy = shield.ny;
    if (inputLength > 0.24) {
      dx = player.inputX / inputLength;
      dy = player.inputY / inputLength;
    }
    const speed = m.radius * 1.28;
    match.bullets.push({
      owner: player.slot,
      x: player.x + dx * 19,
      y: player.y + dy * 19,
      vx: dx * speed,
      vy: dy * speed,
      radius: 4,
      life: 1.7,
      color: player.color,
    });
    player.fireCooldown = 0.2;
    player.shots += 1;
    spawnBurst(player.x + dx * 19, player.y + dy * 19, '#ffb15b', 5, 0.35);
    tone(170 + player.slot * 28, 0.045, 'square', 0.018);
    send({ type: 'feedback', slot: player.slot, event: 'fire' });
  }

  function launchBall(slot) {
    const match = state.match;
    if (!match || state.status !== 'playing') return;
    const player = match.players.find((entry) => entry.slot === Number(slot));
    if (!player) return;

    const existingBall = match.balls.find((ball) => ball.launcher === player.slot);
    if (existingBall) {
      redirectFromDrone(existingBall, player);
      return;
    }

    if (player.ammo <= 0) {
      showToast(`P${player.slot}: НЕТ ШАРОВ · ВЕРНИТЕСЬ НА БАЗУ`);
      send({ type: 'feedback', slot: player.slot, event: 'empty' });
      return;
    }
    const m = metrics();
    const shield = shieldGeometry(player, m);
    const speed = m.radius * 0.61 * match.scale.speed;
    const sidewaysInput = player.inputX * shield.tx + player.inputY * shield.ty;
    const curve = sidewaysInput * 0.18 + (player.slot % 2 ? 0.055 : -0.055);
    const spawnX = shield.x + shield.nx * 17;
    const spawnY = shield.y + shield.ny * 17;
    match.balls.push({
      id: `${slot}-${performance.now()}-${Math.random()}`,
      launcher: player.slot,
      owner: player.slot,
      color: player.color,
      x: spawnX,
      y: spawnY,
      vx: shield.nx * speed + shield.tx * speed * curve,
      vy: shield.ny * speed + shield.ty * speed * curve,
      radius: clamp(m.radius * 0.016, 6, 10),
      trail: [],
      paddleLock: 0,
      sinceHit: 0,
      redirects: 0,
    });
    player.ammo -= 1;
    match.launched += 1;
    spawnBurst(spawnX, spawnY, player.color, 8, 0.55);
    ringPulse(spawnX, spawnY, player.color, 18);
    tone(520 + player.slot * 55, 0.065, 'triangle', 0.035);
    send({ type: 'feedback', slot: player.slot, event: 'launch' });
    updatePlayerCards();
  }

  function redirectFromDrone(ball, player) {
    const m = metrics();
    const shield = shieldGeometry(player, m);
    const speed = m.radius * 0.61 * state.match.scale.speed;
    const sidewaysInput = player.inputX * shield.tx + player.inputY * shield.ty;
    const curve = sidewaysInput * 0.18 + (player.slot % 2 ? 0.055 : -0.055);
    ball.x = shield.x + shield.nx * 17;
    ball.y = shield.y + shield.ny * 17;
    ball.vx = shield.nx * speed + shield.tx * speed * curve;
    ball.vy = shield.ny * speed + shield.ty * speed * curve;
    ball.owner = player.slot;
    ball.color = player.color;
    ball.trail.length = 0;
    ball.paddleLock = 0.2;
    ball.sinceHit = 0;
    ball.redirects += 1;
    spawnBurst(ball.x, ball.y, player.color, 10, 0.65);
    ringPulse(ball.x, ball.y, player.color, 24);
    showToast(`P${player.slot}: НОВАЯ ТРАЕКТОРИЯ`);
    tone(650 + player.slot * 45, 0.07, 'triangle', 0.03);
    send({ type: 'feedback', slot: player.slot, event: 'redirect' });
  }

  function countLaunchedBalls(slot) {
    return state.match?.balls.filter((ball) => ball.launcher === slot).length || 0;
  }

  function metrics() {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const radius = Math.min(width, height) * (width < 700 ? 0.39 : 0.385);
    return {
      width,
      height,
      cx: width * 0.5,
      cy: height * (width < 700 ? 0.51 : 0.515),
      radius,
      orbit: radius * 0.91,
      outer: radius * 1.13,
      island: radius * 0.28,
      barrierBase: radius * 0.47,
      flightMin: radius * 0.735,
      flightMax: radius * 1.025,
    };
  }

  function resize() {
    const previous = state.viewport;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(innerWidth * dpr);
    canvas.height = Math.round(innerHeight * dpr);
    canvas.style.width = `${innerWidth}px`;
    canvas.style.height = `${innerHeight}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const next = metrics();
    if (previous && state.match) {
      const scale = next.radius / Math.max(1, previous.radius);
      for (const player of state.match.players) {
        player.x = next.cx + (player.x - previous.cx) * scale;
        player.y = next.cy + (player.y - previous.cy) * scale;
        player.vx *= scale;
        player.vy *= scale;
        clampPlayerToFlightZone(player, next);
      }
      for (const ball of state.match.balls) {
        ball.x = next.cx + (ball.x - previous.cx) * scale;
        ball.y = next.cy + (ball.y - previous.cy) * scale;
        ball.vx *= scale;
        ball.vy *= scale;
        ball.radius = clamp(next.radius * 0.016, 6, 10);
        ball.trail = ball.trail.map((point) => ({
          x: next.cx + (point.x - previous.cx) * scale,
          y: next.cy + (point.y - previous.cy) * scale,
        }));
      }
      for (const bullet of state.match.bullets || []) {
        bullet.x = next.cx + (bullet.x - previous.cx) * scale;
        bullet.y = next.cy + (bullet.y - previous.cy) * scale;
        bullet.vx *= scale;
        bullet.vy *= scale;
      }
      for (const helper of state.match.helpers || []) {
        helper.x = next.cx + (helper.x - previous.cx) * scale;
        helper.y = next.cy + (helper.y - previous.cy) * scale;
        helper.radius = clamp(next.radius * 0.027, 8, 12);
      }
      if (state.match.artifact) {
        state.match.artifact.x = next.cx + (state.match.artifact.x - previous.cx) * scale;
        state.match.artifact.y = next.cy + (state.match.artifact.y - previous.cy) * scale;
      }
      state.particles.length = 0;
      state.rings.length = 0;
    }
    state.viewport = next;
  }

  function update(dt) {
    state.backgroundTime += dt;
    state.bannerTimer = Math.max(0, state.bannerTimer - dt);
    if (state.bannerTimer === 0) ui.chaosBanner.classList.remove('show');
    state.toastTimer = Math.max(0, state.toastTimer - dt);
    if (state.toastTimer === 0) ui.toast.classList.remove('show');
    updateParticles(dt);
    updateRings(dt);
    if (state.status !== 'playing' || !state.match) return;

    const match = state.match;
    match.elapsed += dt;
    match.timeLeft -= dt;
    const chaosStep = Math.floor(match.elapsed / CHAOS_INTERVAL);
    if (chaosStep > match.chaosIndex) {
      match.chaosIndex = chaosStep;
      if (chaosStep > 0) activateChaos(chaosStep);
    }
    match.nextChaos = CHAOS_INTERVAL - (match.elapsed % CHAOS_INTERVAL);

    const arena = metrics();
    const local = localPlayer();
    if (local) {
      local.inputX = (state.keys.right ? 1 : 0) - (state.keys.left ? 1 : 0);
      local.inputY = (state.keys.down ? 1 : 0) - (state.keys.up ? 1 : 0);
      const length = Math.hypot(local.inputX, local.inputY);
      if (length > 1) { local.inputX /= length; local.inputY /= length; }
    }
    match.players.forEach((player) => {
      const remoteInput = state.inputs.get(player.slot);
      if (player.kind !== 'local') {
        player.inputX = remoteInput?.x || 0;
        player.inputY = remoteInput?.y || 0;
      }
      player.stun = Math.max(0, player.stun - dt);
      player.modeCooldown = Math.max(0, player.modeCooldown - dt);
      player.fireCooldown = Math.max(0, player.fireCooldown - dt);
      const speedPenalty = player.hasArtifact ? 0.82 : 1;
      const maxSpeed = arena.radius * 0.78 * speedPenalty;
      if (player.stun > 0) {
        player.vx = 0;
        player.vy = 0;
      } else {
        // Input maps directly to velocity: no acceleration curve or residual inertia.
        player.vx = player.inputX * maxSpeed;
        player.vy = player.inputY * maxSpeed;
      }
      player.x += player.vx * dt;
      player.y += player.vy * dt;
      clampPlayerToFlightZone(player, arena);
      player.angle = Math.atan2(player.y - arena.cy, player.x - arena.cx);
      player.flash = Math.max(0, player.flash - dt * 3);
      updateResupply(player, dt, arena);
    });

    updateBossAndHelpers(dt, arena);
    for (let i = match.balls.length - 1; i >= 0; i -= 1) updateBall(match.balls[i], i, dt);
    for (let i = match.bullets.length - 1; i >= 0; i -= 1) updateBullet(match.bullets[i], i, dt, arena);
    updateArtifact(dt, arena);
    match.boss.hitFlash = Math.max(0, match.boss.hitFlash - dt * 4);
    updatePlayerCards();
    updateGameHud();

    if (match.timeLeft <= 0) endMatch(false);

    state.lastStateSend += dt;
    if (state.lastStateSend > 0.25) {
      state.lastStateSend = 0;
      sendGameState();
    }
  }

  function clampPlayerToFlightZone(player, arena) {
    const dx = player.x - arena.cx;
    const dy = player.y - arena.cy;
    const distance = Math.hypot(dx, dy) || 1;
    const ux = dx / distance;
    const uy = dy / distance;
    const innerLimit = state.match?.boss?.alive === false ? arena.island * 1.34 : arena.flightMin;
    const boundary = clamp(distance, innerLimit, arena.flightMax);
    if (boundary !== distance) {
      player.x = arena.cx + ux * boundary;
      player.y = arena.cy + uy * boundary;
      const radialVelocity = player.vx * ux + player.vy * uy;
      if ((distance < innerLimit && radialVelocity < 0) || (distance > arena.flightMax && radialVelocity > 0)) {
        player.vx -= radialVelocity * ux;
        player.vy -= radialVelocity * uy;
      }
    }
  }

  function updateResupply(player, dt, arena) {
    if (player.ammo >= player.capacity) { player.resupply = 0; return; }
    if (countLaunchedBalls(player.slot) > 0) { player.resupply = 0; return; }
    const baseX = arena.cx + Math.cos(BASE_ANGLE) * arena.orbit;
    const baseY = arena.cy + Math.sin(BASE_ANGLE) * arena.orbit;
    const atBase = Math.hypot(player.x - baseX, player.y - baseY) < arena.radius * 0.135
      && Math.hypot(player.vx, player.vy) < arena.radius * 0.2;
    if (!atBase) { player.resupply = Math.max(0, player.resupply - dt * 0.7); return; }
    player.resupply += dt;
    if (player.resupply >= 1.35) {
      player.resupply = 0;
      player.ammo += 1;
      const x = baseX;
      const y = baseY;
      spawnBurst(x, y, '#ffdc69', 11, 0.65);
      ringPulse(x, y, '#ffdc69', 28);
      tone(720, 0.08, 'sine', 0.025);
      send({ type: 'feedback', slot: player.slot, event: 'resupply', ammo: player.ammo });
    }
  }

  function updateBossAndHelpers(dt, arena) {
    const match = state.match;
    if (!match.boss.alive) return;
    match.helperTimer -= dt;
    if (match.helperTimer <= 0) {
      match.helperTimer = Math.max(5.2, 8.2 - match.players.length * 0.55);
      if (match.helpers.length < match.maxHelpers) spawnHelper(arena);
    }

    for (const helper of match.helpers) {
      if (helper.hitFlash > 0) helper.hitFlash = Math.max(0, helper.hitFlash - dt * 5);
      let target = match.blocks.find((block) => block.id === helper.targetBlockId);
      if (!target || (target.alive && target.hp >= target.maxHp)) {
        target = chooseRepairTarget(helper.id);
        helper.targetBlockId = target?.id ?? null;
        helper.repairProgress = 0;
      }

      if (!target) {
        helper.orbitAngle += dt * (0.42 + helper.id * 0.025);
        const idleRadius = arena.radius * 0.67;
        helper.x = arena.cx + Math.cos(helper.orbitAngle) * idleRadius;
        helper.y = arena.cy + Math.sin(helper.orbitAngle) * idleRadius;
        continue;
      }

      const geometry = blockGeometry(target, arena);
      const ux = Math.cos(target.angle);
      const uy = Math.sin(target.angle);
      const targetX = geometry.x + ux * arena.radius * 0.075;
      const targetY = geometry.y + uy * arena.radius * 0.075;
      const dx = targetX - helper.x;
      const dy = targetY - helper.y;
      const distance = Math.hypot(dx, dy) || 1;
      if (distance > 7) {
        const step = Math.min(distance, arena.radius * 0.22 * dt);
        helper.x += dx / distance * step;
        helper.y += dy / distance * step;
        helper.repairProgress = 0;
      } else {
        helper.repairProgress += dt;
        if (helper.repairProgress >= 2.25) {
          helper.repairProgress = 0;
          if (!target.alive) {
            target.alive = true;
            target.hp = 1;
          } else {
            target.hp = Math.min(target.maxHp, target.hp + 1);
          }
          helper.targetBlockId = null;
          spawnBurst(geometry.x, geometry.y, '#ffdc69', 18, 0.8);
          ringPulse(geometry.x, geometry.y, '#ffdc69', 30);
          showToast('РЕМОНТНИК ВОССТАНОВИЛ БЛОК');
          tone(260, 0.12, 'square', 0.022);
        }
      }
    }
  }

  function chooseRepairTarget(seed = 0) {
    const damaged = state.match.blocks.filter((block) => !block.alive || block.hp < block.maxHp);
    if (!damaged.length) return null;
    damaged.sort((a, b) => Number(a.alive) - Number(b.alive) || a.hp - b.hp || a.id - b.id);
    return damaged[seed % Math.min(damaged.length, 4)];
  }

  function spawnHelper(arena) {
    const match = state.match;
    const id = (match.helperSequence || 0) + 1;
    match.helperSequence = id;
    const angle = (id * 2.17 + match.elapsed * 0.2) % TAU;
    const target = chooseRepairTarget(id);
    match.helpers.push({
      id,
      x: arena.cx + Math.cos(angle) * arena.island * 0.7,
      y: arena.cy + Math.sin(angle) * arena.island * 0.7,
      orbitAngle: angle,
      targetBlockId: target?.id ?? null,
      repairProgress: 0,
      hp: 3,
      maxHp: 3,
      radius: clamp(arena.radius * 0.027, 8, 12),
      hitFlash: 0,
    });
    showToast('БОСС ВЫПУСТИЛ РЕМОНТНИКА');
    spawnBurst(arena.cx, arena.cy, '#ff8a4c', 15, 0.65);
    tone(115, 0.16, 'sawtooth', 0.025);
  }

  function updateBullet(bullet, index, dt, arena) {
    const match = state.match;
    bullet.life -= dt;
    bullet.x += bullet.vx * dt;
    bullet.y += bullet.vy * dt;
    if (bullet.life <= 0 || Math.hypot(bullet.x - arena.cx, bullet.y - arena.cy) > arena.outer * 1.08) {
      match.bullets.splice(index, 1);
      return;
    }

    for (let helperIndex = match.helpers.length - 1; helperIndex >= 0; helperIndex -= 1) {
      const helper = match.helpers[helperIndex];
      if (Math.hypot(bullet.x - helper.x, bullet.y - helper.y) > helper.radius + bullet.radius) continue;
      helper.hp -= 1;
      helper.hitFlash = 1;
      spawnBurst(bullet.x, bullet.y, '#ffb15b', 8, 0.5);
      match.bullets.splice(index, 1);
      if (helper.hp <= 0) {
        match.helpers.splice(helperIndex, 1);
        const owner = match.players.find((player) => player.slot === bullet.owner);
        if (owner) owner.score += 2;
        spawnBurst(helper.x, helper.y, '#ff6f76', 20, 0.95);
        showToast(`P${bullet.owner}: РЕМОНТНИК УНИЧТОЖЕН`);
      }
      return;
    }

    for (const player of match.players) {
      if (player.slot === bullet.owner || player.stun > 0.25) continue;
      if (Math.hypot(bullet.x - player.x, bullet.y - player.y) > 17 + bullet.radius) continue;
      match.bullets.splice(index, 1);
      stunPlayer(player, bullet.owner);
      return;
    }

    for (const block of match.blocks) {
      if (!block.alive) continue;
      const geometry = blockGeometry(block, arena);
      const ux = Math.cos(block.angle);
      const uy = Math.sin(block.angle);
      const tx = -uy;
      const ty = ux;
      const dx = bullet.x - geometry.x;
      const dy = bullet.y - geometry.y;
      if (Math.abs(dx * ux + dy * uy) <= geometry.radialHalf + bullet.radius
        && Math.abs(dx * tx + dy * ty) <= geometry.tangentialHalf + bullet.radius) {
        match.bullets.splice(index, 1);
        spawnBurst(bullet.x, bullet.y, '#8fffe6', 5, 0.35);
        return;
      }
    }

    const bossDistance = Math.hypot(bullet.x - arena.cx, bullet.y - arena.cy);
    if (match.boss.alive && bossDistance < arena.island * 0.23) {
      match.bullets.splice(index, 1);
      if (barrierDurability() > 0) {
        ringPulse(bullet.x, bullet.y, '#51f2d3', 20);
        tone(95, 0.06, 'square', 0.015);
        return;
      }
      match.boss.hp = Math.max(0, match.boss.hp - 1);
      match.boss.hitFlash = 1;
      const owner = match.players.find((player) => player.slot === bullet.owner);
      if (owner) owner.score += 1;
      spawnBurst(bullet.x, bullet.y, '#ff6f76', 11, 0.65);
      tone(140, 0.07, 'sawtooth', 0.022);
      if (match.boss.hp <= 0) defeatBoss(bullet.owner, arena);
    }
  }

  function stunPlayer(player, attackerSlot) {
    const match = state.match;
    player.stun = 1.45;
    player.vx = 0;
    player.vy = 0;
    const attacker = match.players.find((entry) => entry.slot === attackerSlot);
    if (attacker) attacker.stuns += 1;
    if (player.hasArtifact) dropArtifact(player);
    spawnBurst(player.x, player.y, '#ffffff', 16, 0.75);
    ringPulse(player.x, player.y, '#ffffff', 35);
    showToast(`P${player.slot} ОГЛУШЁН ИГРОКОМ P${attackerSlot}`);
    send({ type: 'feedback', slot: player.slot, event: 'stunned' });
    tone(80, 0.18, 'square', 0.028);
  }

  function defeatBoss(ownerSlot, arena) {
    const match = state.match;
    if (!match.boss.alive) return;
    match.boss.alive = false;
    match.boss.hp = 0;
    match.timeLeft = Math.max(match.timeLeft, 55);
    const artifactAngle = -Math.PI / 2;
    match.artifact = {
      x: arena.cx + Math.cos(artifactAngle) * arena.island * 1.42,
      y: arena.cy + Math.sin(artifactAngle) * arena.island * 1.42,
      carrier: null,
      pickupLock: 0.7,
      pulse: 0,
    };
    for (const helper of match.helpers) spawnBurst(helper.x, helper.y, '#ff8a4c', 14, 0.8);
    match.helpers.length = 0;
    showChaosBanner('АРТЕФАКТ ОСВОБОЖДЁН', 'Заберите его и первым доставьте на базу');
    showToast(`P${ownerSlot}: БОСС УНИЧТОЖЕН`);
    ringPulse(arena.cx, arena.cy, '#ffdc69', arena.island * 1.7);
    tone(420, 0.28, 'sawtooth', 0.04);
    setTimeout(() => tone(760, 0.32, 'triangle', 0.035), 170);
  }

  function updateArtifact(dt, arena) {
    const artifact = state.match.artifact;
    if (!artifact) return;
    artifact.pulse += dt;
    artifact.pickupLock = Math.max(0, artifact.pickupLock - dt);
    if (artifact.carrier) {
      const carrier = state.match.players.find((player) => player.slot === artifact.carrier);
      if (!carrier) return;
      artifact.x = carrier.x;
      artifact.y = carrier.y - 22;
      const baseX = arena.cx + Math.cos(BASE_ANGLE) * arena.orbit;
      const baseY = arena.cy + Math.sin(BASE_ANGLE) * arena.orbit;
      if (Math.hypot(carrier.x - baseX, carrier.y - baseY) < arena.radius * 0.14) endMatch(true, carrier);
      return;
    }
    if (artifact.pickupLock > 0) return;
    for (const player of state.match.players) {
      if (player.stun > 0 || Math.hypot(player.x - artifact.x, player.y - artifact.y) > 25) continue;
      artifact.carrier = player.slot;
      player.hasArtifact = true;
      showToast(`P${player.slot} ЗАБРАЛ АРТЕФАКТ — НА БАЗУ!`);
      send({ type: 'feedback', slot: player.slot, event: 'artifact' });
      tone(880, 0.16, 'sine', 0.035);
      break;
    }
  }

  function dropArtifact(player) {
    const artifact = state.match.artifact;
    if (!artifact || artifact.carrier !== player.slot) return;
    artifact.carrier = null;
    artifact.x = player.x;
    artifact.y = player.y;
    artifact.pickupLock = 0.85;
    player.hasArtifact = false;
    showToast(`P${player.slot} ПОТЕРЯЛ АРТЕФАКТ`);
  }

  function updateBall(ball, index, dt) {
    const match = state.match;
    const m = metrics();
    const dx0 = ball.x - m.cx;
    const dy0 = ball.y - m.cy;
    const dist0 = Math.hypot(dx0, dy0) || 1;
    const ux0 = dx0 / dist0;
    const uy0 = dy0 / dist0;
    const chaos = match.chaos;
    const force = m.radius * 0.23 * match.scale.chaos;
    ball.sinceHit += dt;

    if (chaos?.force === 'in') { ball.vx -= ux0 * force * dt; ball.vy -= uy0 * force * dt; }
    if (chaos?.force === 'out') { ball.vx += ux0 * force * dt; ball.vy += uy0 * force * dt; }
    if (chaos?.force === 'wind') {
      const windAngle = Math.sin(match.elapsed * 0.31) * 0.55 - 0.35;
      ball.vx += Math.cos(windAngle) * force * 0.95 * dt;
      ball.vy += Math.sin(windAngle) * force * 0.95 * dt;
    }
    if (chaos?.force === 'spin') { ball.vx += -uy0 * force * 0.88 * dt; ball.vy += ux0 * force * 0.88 * dt; }
    if (chaos?.force === 'drag') {
      const damping = Math.pow(0.988, dt * 60);
      ball.vx *= damping; ball.vy *= damping;
      const minSpeed = m.radius * 0.38;
      const speed = Math.hypot(ball.vx, ball.vy);
      if (speed < minSpeed) { ball.vx *= minSpeed / Math.max(1, speed); ball.vy *= minSpeed / Math.max(1, speed); }
    }

    const maxSpeed = m.radius * 0.9;
    const speed = Math.hypot(ball.vx, ball.vy);
    if (speed > maxSpeed) { ball.vx *= maxSpeed / speed; ball.vy *= maxSpeed / speed; }
    ball.trail.unshift({ x: ball.x, y: ball.y });
    if (ball.trail.length > 8) ball.trail.pop();
    ball.x += ball.vx * dt;
    ball.y += ball.vy * dt;
    ball.paddleLock = Math.max(0, ball.paddleLock - dt);

    collideIsland(ball, m);
    collideBlocks(ball, m);
    collidePaddles(ball, m);

    const distance = Math.hypot(ball.x - m.cx, ball.y - m.cy);
    if (ball.sinceHit > 10 && distance < m.outer * 0.98) redirectStalledBall(ball, m);
    if (distance > m.outer) loseBall(ball, index);
  }

  function collideIsland(ball, m) {
    const dx = ball.x - m.cx;
    const dy = ball.y - m.cy;
    const distance = Math.hypot(dx, dy) || 1;
    if (distance >= m.island + ball.radius) return;
    const ux = dx / distance;
    const uy = dy / distance;
    const radialVelocity = ball.vx * ux + ball.vy * uy;
    if (radialVelocity < 0) {
      ball.vx -= 2 * radialVelocity * ux;
      ball.vy -= 2 * radialVelocity * uy;
    }
    // The temple acts as a subtle spinner, preventing a perfectly radial ball
    // from travelling through the same cleared lane forever.
    const speed = Math.hypot(ball.vx, ball.vy);
    const tangentX = -uy;
    const tangentY = ux;
    const spinDirection = ball.launcher % 2 ? 1 : -1;
    const scatter = speed * (0.065 + Math.sin(state.match.elapsed * 1.7 + ball.launcher) * 0.025) * spinDirection;
    ball.vx += tangentX * scatter;
    ball.vy += tangentY * scatter;
    ball.x = m.cx + ux * (m.island + ball.radius + 1);
    ball.y = m.cy + uy * (m.island + ball.radius + 1);
    ringPulse(ball.x, ball.y, ball.color, 16);
    tone(210, 0.04, 'triangle', 0.015);
  }

  function blockGeometry(block, m) {
    const layerRadius = m.barrierBase + block.layer * m.radius * 0.075;
    const gapAngle = TAU / block.layerCount;
    return {
      r: layerRadius,
      radialHalf: m.radius * 0.027,
      tangentialHalf: layerRadius * gapAngle * 0.39,
      x: m.cx + Math.cos(block.angle) * layerRadius,
      y: m.cy + Math.sin(block.angle) * layerRadius,
    };
  }

  function collideBlocks(ball, m) {
    for (const block of state.match.blocks) {
      if (!block.alive) continue;
      const g = blockGeometry(block, m);
      const ux = Math.cos(block.angle);
      const uy = Math.sin(block.angle);
      const tx = -uy;
      const ty = ux;
      const dx = ball.x - g.x;
      const dy = ball.y - g.y;
      const radial = dx * ux + dy * uy;
      const tangent = dx * tx + dy * ty;
      const radialOverlap = g.radialHalf + ball.radius - Math.abs(radial);
      const tangentOverlap = g.tangentialHalf + ball.radius - Math.abs(tangent);
      if (radialOverlap <= 0 || tangentOverlap <= 0) continue;

      if (radialOverlap < tangentOverlap) {
        const normal = radial >= 0 ? 1 : -1;
        const velocity = ball.vx * ux + ball.vy * uy;
        if (velocity * normal < 0) { ball.vx -= 2 * velocity * ux; ball.vy -= 2 * velocity * uy; }
        ball.x += ux * normal * (radialOverlap + 1);
        ball.y += uy * normal * (radialOverlap + 1);
      } else {
        const normal = tangent >= 0 ? 1 : -1;
        const velocity = ball.vx * tx + ball.vy * ty;
        if (velocity * normal < 0) { ball.vx -= 2 * velocity * tx; ball.vy -= 2 * velocity * ty; }
        ball.x += tx * normal * (tangentOverlap + 1);
        ball.y += ty * normal * (tangentOverlap + 1);
      }

      block.hp -= 1;
      ball.sinceHit = 0;
      block.pulse = 0;
      const owner = state.match.players.find((player) => player.slot === ball.owner);
      if (owner) { owner.score += 1; owner.flash = 1; }
      state.match.hits += 1;
      if (block.hp <= 0) block.alive = false;
      spawnBurst(g.x, g.y, block.alive ? '#fce599' : ball.color, block.alive ? 7 : 18, block.alive ? 0.45 : 0.9);
      ringPulse(g.x, g.y, ball.color, block.alive ? 13 : 30);
      tone(block.alive ? 280 : 360, 0.055, block.alive ? 'square' : 'triangle', 0.02);
      send({ type: 'feedback', slot: ball.owner, event: 'hit', destroyed: !block.alive });
      break;
    }
  }

  function redirectStalledBall(ball, m) {
    const liveBlocks = state.match.blocks.filter((block) => block.alive);
    if (!liveBlocks.length) return;
    const ballAngle = Math.atan2(ball.y - m.cy, ball.x - m.cx);
    const target = liveBlocks.reduce((best, block) => {
      const score = Math.abs(angleDiff(block.angle, ballAngle)) + block.layer * 0.035;
      return !best || score < best.score ? { block, score } : best;
    }, null).block;
    const geometry = blockGeometry(target, m);
    const dx = geometry.x - ball.x;
    const dy = geometry.y - ball.y;
    const distance = Math.hypot(dx, dy) || 1;
    const speed = Math.max(m.radius * 0.44, Math.hypot(ball.vx, ball.vy));
    const desiredX = dx / distance;
    const desiredY = dy / distance;
    const currentSpeed = Math.hypot(ball.vx, ball.vy) || 1;
    let mixedX = (ball.vx / currentSpeed) * 0.22 + desiredX * 0.78;
    let mixedY = (ball.vy / currentSpeed) * 0.22 + desiredY * 0.78;
    const mixedLength = Math.hypot(mixedX, mixedY) || 1;
    mixedX /= mixedLength;
    mixedY /= mixedLength;
    ball.vx = mixedX * speed;
    ball.vy = mixedY * speed;
    ball.sinceHit = 0;
    ball.redirects += 1;
    ringPulse(ball.x, ball.y, ball.color, 20);
    spawnBurst(ball.x, ball.y, ball.color, 6, 0.4);
  }

  function shieldGeometry(player, m) {
    const dx = m.cx - player.x;
    const dy = m.cy - player.y;
    const distance = Math.hypot(dx, dy) || 1;
    const nx = dx / distance;
    const ny = dy / distance;
    const tx = -ny;
    const ty = nx;
    const offset = clamp(m.radius * 0.058, 15, 22);
    return {
      nx, ny, tx, ty,
      x: player.x + nx * offset,
      y: player.y + ny * offset,
      halfLength: clamp(m.radius * 0.13, 29, 48),
      thickness: clamp(m.radius * 0.018, 5, 8),
      angle: Math.atan2(ny, nx),
    };
  }

  function collidePaddles(ball, m) {
    if (ball.paddleLock > 0) return;
    for (const player of state.match.players) {
      if (player.mode !== 'shield' || player.stun > 0) continue;
      const shield = shieldGeometry(player, m);
      const dx = ball.x - shield.x;
      const dy = ball.y - shield.y;
      const normalDistance = dx * shield.nx + dy * shield.ny;
      const tangentDistance = dx * shield.tx + dy * shield.ty;
      const normalVelocity = ball.vx * shield.nx + ball.vy * shield.ny;
      if (normalVelocity >= 0) continue;
      if (Math.abs(normalDistance) > shield.thickness + ball.radius) continue;
      if (Math.abs(tangentDistance) > shield.halfLength + ball.radius * 0.55) continue;

      ball.vx -= 2 * normalVelocity * shield.nx;
      ball.vy -= 2 * normalVelocity * shield.ny;
      const speed = Math.hypot(ball.vx, ball.vy);
      const contactOffset = clamp(tangentDistance / shield.halfLength, -1, 1);
      const maxDroneSpeed = m.radius * 0.78;
      const lateralDroneSpeed = (player.vx * shield.tx + player.vy * shield.ty) / maxDroneSpeed;
      const aim = contactOffset * 0.28
        + lateralDroneSpeed * 0.22
        + (player.slot % 2 ? 0.03 : -0.03);
      ball.vx += shield.tx * speed * aim;
      ball.vy += shield.ty * speed * aim;
      const safeTangent = clamp(tangentDistance, -shield.halfLength, shield.halfLength);
      ball.x = shield.x + shield.nx * (shield.thickness + ball.radius + 2) + shield.tx * safeTangent;
      ball.y = shield.y + shield.ny * (shield.thickness + ball.radius + 2) + shield.ty * safeTangent;
      ball.owner = player.slot;
      ball.color = player.color;
      ball.paddleLock = 0.22;
      player.catches += 1;
      player.flash = 1;
      spawnBurst(ball.x, ball.y, player.color, 13, 0.72);
      ringPulse(ball.x, ball.y, player.color, 34);
      tone(610 + player.slot * 45, 0.06, 'sine', 0.025);
      send({ type: 'feedback', slot: player.slot, event: 'catch' });
      return;
    }
  }

  function loseBall(ball, index) {
    const launcher = state.match.players.find((player) => player.slot === ball.launcher);
    if (launcher) launcher.lost += 1;
    spawnBurst(ball.x, ball.y, ball.color, 12, 0.9);
    state.match.balls.splice(index, 1);
    tone(100, 0.12, 'sawtooth', 0.025);
    if (launcher && launcher.ammo === 0 && countLaunchedBalls(launcher.slot) === 0) {
      showToast(`P${launcher.slot}: ЗАПАС ПУСТ · БАЗА НА ЮГЕ ↓`);
      send({ type: 'feedback', slot: launcher.slot, event: 'empty' });
    }
  }

  function barrierDurability() {
    return state.match?.blocks.reduce((sum, block) => sum + Math.max(0, block.hp), 0) || 0;
  }

  function activateChaos(step) {
    const match = state.match;
    const available = CHAOS.filter((item) => item.id !== match.chaos?.id);
    match.chaos = available[(step * 3 + match.scale.players) % available.length];
    showChaosBanner(match.chaos.name, match.chaos.copy);
    showToast(`АНОМАЛИЯ: ${match.chaos.name}`);
    const m = metrics();
    ringPulse(m.cx, m.cy, '#ffdc69', m.radius * 0.72);
    spawnBurst(m.cx, m.cy, '#ffdc69', 26, 1.4);
    tone(160, 0.18, 'sawtooth', 0.035);
    setTimeout(() => tone(240, 0.22, 'triangle', 0.03), 120);
  }

  function showChaosBanner(title, copy) {
    ui.chaosBannerTitle.textContent = title;
    ui.chaosBannerCopy.textContent = copy;
    ui.chaosBanner.classList.add('show');
    state.bannerTimer = 3.5;
  }

  function showToast(text) {
    ui.toast.textContent = text;
    ui.toast.classList.add('show');
    state.toastTimer = 2.4;
  }

  function updateGameHud() {
    const match = state.match;
    if (!match) return;
    const barrier = barrierDurability();
    ui.barrierReadout.textContent = `${barrier} / ${match.totalDurability}`;
    ui.matchTimer.textContent = fmtTime(match.timeLeft);
    ui.chaosTimer.textContent = fmtTime(match.nextChaos);
    ui.chaosLabel.textContent = match.chaos?.name || 'СПОКОЙНАЯ ВОДА';
    const bossRatio = match.boss.hp / match.boss.maxHp;
    ui.bossHealthFill.style.width = `${bossRatio * 100}%`;
    ui.bossHpText.textContent = match.boss.alive ? `BOSS · ${Math.ceil(bossRatio * 100)}%` : 'BOSS · УНИЧТОЖЕН';
    ui.bossPanel.classList.toggle('artifact', !match.boss.alive);

    if (match.boss.alive && barrier > 0) {
      ui.objectiveTitle.textContent = 'Разбейте барьер · убивайте ремонтников';
      ui.objectiveCopy.textContent = 'Щит отражает шары. Пушка уничтожает помощников и оглушает соперников.';
      ui.bossState.textContent = 'ЯДРО ЗАЩИЩЕНО';
      ui.artifactState.textContent = `${match.helpers.length} ремонтников · следующий через ${Math.ceil(match.helperTimer)} сек`;
    } else if (match.boss.alive) {
      ui.objectiveTitle.textContent = 'Барьер открыт · стреляйте в босса';
      ui.objectiveCopy.textContent = 'Если ремонтник восстановит блок, ядро снова станет неуязвимым.';
      ui.bossState.textContent = 'ЯДРО УЯЗВИМО';
      ui.artifactState.textContent = `${match.helpers.length} ремонтников пытаются вернуть защиту`;
    } else {
      const carrier = match.artifact?.carrier;
      ui.objectiveTitle.textContent = carrier ? `P${carrier} несёт артефакт` : 'Заберите артефакт';
      ui.objectiveCopy.textContent = carrier ? 'Оглушите носителя или первым доберитесь до базы.' : 'Подберите артефакт у острова и доставьте в жёлтый сектор базы.';
      ui.bossState.textContent = carrier ? `АРТЕФАКТ У P${carrier}` : 'АРТЕФАКТ СВОБОДЕН';
      ui.artifactState.textContent = 'Побеждает первый доставивший артефакт на базу';
    }
  }

  function sendGameState() {
    const match = state.match;
    if (!match) return;
    send({
      type: 'game-state',
      timeLeft: Math.max(0, match.timeLeft),
      barrierLeft: barrierDurability(),
      barrierTotal: match.totalDurability,
      bossHp: match.boss.hp,
      bossMaxHp: match.boss.maxHp,
      bossAlive: match.boss.alive,
      helpers: match.helpers.length,
      artifactCarrier: match.artifact?.carrier ?? null,
      chaos: match.chaos?.name || 'СПОКОЙНАЯ ВОДА',
      nextChaos: match.nextChaos,
      nextChaosIn: match.nextChaos,
      players: match.players.map((player) => ({
        slot: player.slot,
        ammo: player.ammo,
        capacity: player.capacity,
        score: player.score,
        mode: player.mode,
        stunned: player.stun > 0,
        stun: player.stun,
        hasArtifact: player.hasArtifact,
      })),
    });
  }

  function endMatch(victory, winner = null) {
    if (state.status !== 'playing') return;
    state.status = 'result';
    const match = state.match;
    match.winner = winner?.slot ?? null;
    match.result = victory ? 'victory' : 'timeout';
    ui.gameUi.hidden = true;
    ui.missionHud.hidden = true;
    ui.result.hidden = false;
    ui.resultEmblem.textContent = victory ? '✦' : '⌛';
    ui.resultTitle.textContent = victory ? `P${winner.slot} доставил артефакт` : 'Шторм закрыл остров';
    ui.resultCopy.textContent = victory
      ? `${winner.name} первым вернул трофей на базу и победил в гонке за остров.`
      : match.boss.alive ? `Босс выжил с ${match.boss.hp} HP.` : 'Артефакт остался за пределами базы.';
    const best = [...match.players].sort((a, b) => b.score - a.score)[0];
    ui.resultStats.innerHTML = `
      <div><span>ВРЕМЯ</span><b>${fmtTime(Math.min(MATCH_SECONDS, match.elapsed))}</b></div>
      <div><span>ПОПАДАНИЯ</span><b>${match.hits}</b></div>
      <div><span>${victory ? 'ПОБЕДИТЕЛЬ' : 'ЛУЧШИЙ ПИЛОТ'}</span><b>P${victory ? winner.slot : best.slot} · ${victory ? 'АРТЕФАКТ' : best.score}</b></div>`;
    send({ type: 'game-state', status: 'result', victory, winner: winner?.slot ?? null, barrierLeft: barrierDurability(), players: match.players });
    tone(victory ? 520 : 120, 0.3, victory ? 'sine' : 'sawtooth', 0.04);
    if (victory) setTimeout(() => tone(780, 0.35, 'triangle', 0.035), 180);
  }

  function resetView() {
    state.status = 'lobby';
    state.match = null;
    state.inputs.clear();
    state.localSlot = null;
    ui.result.hidden = true;
    ui.gameUi.hidden = true;
    ui.missionHud.hidden = true;
    ui.lobby.hidden = false;
    updateLobby();
  }

  function spawnBurst(x, y, color, count = 10, power = 1) {
    for (let i = 0; i < count; i += 1) {
      const angle = Math.random() * TAU;
      const speed = (25 + Math.random() * 105) * power;
      state.particles.push({
        x, y, color,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        size: 1 + Math.random() * 3.5,
        life: 0.35 + Math.random() * 0.65,
        maxLife: 1,
      });
    }
    if (state.particles.length > 320) state.particles.splice(0, state.particles.length - 320);
  }

  function ringPulse(x, y, color, size) {
    state.rings.push({ x, y, color, size, radius: size * 0.2, life: 1 });
  }

  function updateParticles(dt) {
    for (let i = state.particles.length - 1; i >= 0; i -= 1) {
      const particle = state.particles[i];
      particle.x += particle.vx * dt;
      particle.y += particle.vy * dt;
      particle.vx *= Math.pow(0.95, dt * 60);
      particle.vy *= Math.pow(0.95, dt * 60);
      particle.life -= dt * 1.35;
      if (particle.life <= 0) state.particles.splice(i, 1);
    }
  }

  function updateRings(dt) {
    for (let i = state.rings.length - 1; i >= 0; i -= 1) {
      const ring = state.rings[i];
      ring.radius = lerp(ring.radius, ring.size, 1 - Math.exp(-dt * 5));
      ring.life -= dt * 1.7;
      if (ring.life <= 0) state.rings.splice(i, 1);
    }
  }

  function draw() {
    const m = metrics();
    drawWater(m);
    drawArena(m);
    const blocks = state.match?.blocks || state.previewBlocks;
    drawBarrier(m, blocks);
    drawIsland(m);
    if (state.match) drawBoss(m);
    if (state.match) drawHelpers(m);
    drawParticles();
    if (state.match) {
      drawBalls();
      drawBullets();
      drawArtifact(m);
      drawDrones(m);
    }
    drawRings();
  }

  function drawWater(m) {
    const gradient = ctx.createRadialGradient(m.cx, m.cy, 20, m.cx, m.cy, Math.max(m.width, m.height) * 0.72);
    gradient.addColorStop(0, '#167f88');
    gradient.addColorStop(0.35, '#0b6077');
    gradient.addColorStop(0.7, '#06354b');
    gradient.addColorStop(1, '#02131f');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, m.width, m.height);

    ctx.save();
    ctx.globalAlpha = 0.22;
    ctx.strokeStyle = '#83fff0';
    ctx.lineWidth = 1;
    for (let ring = 0; ring < 9; ring += 1) {
      const radius = m.radius * (0.38 + ring * 0.115) + Math.sin(state.backgroundTime * 0.8 + ring) * 4;
      ctx.setLineDash([4 + ring * 1.5, 12 + ring * 3]);
      ctx.lineDashOffset = state.backgroundTime * (7 + ring * 2) * (ring % 2 ? 1 : -1);
      ctx.beginPath();
      ctx.arc(m.cx, m.cy, radius, 0, TAU);
      ctx.stroke();
    }
    ctx.restore();

    ctx.save();
    ctx.globalAlpha = 0.06;
    ctx.strokeStyle = '#b6fff5';
    for (let y = 40; y < m.height; y += 46) {
      ctx.beginPath();
      for (let x = 0; x <= m.width; x += 15) {
        const wave = y + Math.sin(x * 0.021 + state.backgroundTime * 0.6 + y) * 5;
        if (x === 0) ctx.moveTo(x, wave); else ctx.lineTo(x, wave);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawArena(m) {
    ctx.save();
    const storm = ctx.createRadialGradient(m.cx, m.cy, m.orbit, m.cx, m.cy, m.outer * 1.45);
    storm.addColorStop(0, 'rgba(0,0,0,0)');
    storm.addColorStop(0.35, 'rgba(1,13,25,.16)');
    storm.addColorStop(1, 'rgba(1,5,15,.77)');
    ctx.fillStyle = storm;
    ctx.fillRect(0, 0, m.width, m.height);

    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(123,255,231,.08)';
    ctx.setLineDash([2, 9]);
    ctx.beginPath(); ctx.arc(m.cx, m.cy, m.flightMin, 0, TAU); ctx.stroke();
    ctx.beginPath(); ctx.arc(m.cx, m.cy, m.flightMax, 0, TAU); ctx.stroke();
    ctx.strokeStyle = 'rgba(255,126,99,.18)';
    ctx.beginPath(); ctx.arc(m.cx, m.cy, m.outer, 0, TAU); ctx.stroke();
    ctx.restore();
    drawBase(m);
  }

  function drawBase(m) {
    const x = m.cx + Math.cos(BASE_ANGLE) * m.orbit;
    const y = m.cy + Math.sin(BASE_ANGLE) * m.orbit;
    ctx.save();
    ctx.strokeStyle = '#ffdc69';
    ctx.shadowColor = '#ffdc69';
    ctx.shadowBlur = 13;
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.arc(m.cx, m.cy, m.orbit, BASE_ANGLE - 0.24, BASE_ANGLE + 0.24);
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.fillStyle = 'rgba(255,220,105,.12)';
    ctx.beginPath();
    ctx.arc(x, y, 31, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,220,105,.72)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 4]);
    ctx.beginPath(); ctx.arc(x, y, 25 + Math.sin(state.backgroundTime * 3) * 2, 0, TAU); ctx.stroke();
    ctx.font = "700 9px 'Space Mono', monospace";
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffedaa';
    ctx.fillText('БАЗА', x, y + 3);
    ctx.restore();
  }

  function drawIsland(m) {
    ctx.save();
    const sand = ctx.createRadialGradient(m.cx - m.island * .25, m.cy - m.island * .28, 5, m.cx, m.cy, m.island);
    sand.addColorStop(0, '#ffe28d');
    sand.addColorStop(.62, '#cda657');
    sand.addColorStop(.78, '#42965e');
    sand.addColorStop(1, '#11605a');
    ctx.fillStyle = sand;
    // Keep the island fill deterministic across GPU-backed Canvas renderers;
    // large animated shadows can intermittently composite as a black disc.
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.beginPath();
    for (let i = 0; i <= 64; i += 1) {
      const angle = (i / 64) * TAU;
      const wobble = 1 + Math.sin(angle * 5 + 1.2) * .045 + Math.sin(angle * 9) * .025;
      const r = m.island * wobble;
      const x = m.cx + Math.cos(angle) * r;
      const y = m.cy + Math.sin(angle) * r;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath(); ctx.fill();
    ctx.shadowBlur = 0;

    // Palm canopy and the dormant enemy signal.
    for (let i = 0; i < 12; i += 1) {
      const angle = i * 2.21;
      const r = m.island * (0.38 + (i % 3) * .13);
      const x = m.cx + Math.cos(angle) * r;
      const y = m.cy + Math.sin(angle) * r;
      ctx.fillStyle = i % 2 ? '#0b684a' : '#14835b';
      ctx.beginPath(); ctx.arc(x, y, m.island * (.09 + (i % 3) * .012), 0, TAU); ctx.fill();
    }
    ctx.fillStyle = '#082b31';
    ctx.beginPath(); ctx.arc(m.cx, m.cy, m.island * .22, 0, TAU); ctx.fill();
    ctx.strokeStyle = '#ff6f76';
    ctx.shadowColor = '#ff6f76'; ctx.shadowBlur = 12;
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(m.cx, m.cy, m.island * .12, 0, TAU); ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#ff6f76';
    ctx.beginPath(); ctx.arc(m.cx, m.cy, 3 + Math.sin(state.backgroundTime * 3) * 1.2, 0, TAU); ctx.fill();
    ctx.restore();
  }

  function drawBoss(m) {
    const boss = state.match.boss;
    if (!boss.alive) return;
    const shielded = barrierDurability() > 0;
    const radius = m.island * 0.22;
    ctx.save();
    ctx.translate(m.cx, m.cy);
    ctx.rotate(Math.sin(state.backgroundTime * 0.65) * 0.16);
    ctx.shadowColor = boss.hitFlash > 0 ? '#ffffff' : '#ff5c73';
    ctx.shadowBlur = 16 + boss.hitFlash * 18;
    ctx.fillStyle = boss.hitFlash > 0 ? '#fff4f5' : '#2a0c21';
    ctx.strokeStyle = shielded ? '#51f2d3' : '#ff5c73';
    ctx.lineWidth = 3;
    ctx.beginPath();
    for (let i = 0; i < 10; i += 1) {
      const angle = i / 10 * TAU;
      const r = radius * (i % 2 ? 0.78 : 1.08);
      const x = Math.cos(angle) * r;
      const y = Math.sin(angle) * r;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.fillStyle = shielded ? '#51f2d3' : '#ff5c73';
    ctx.beginPath(); ctx.ellipse(0, 0, radius * .42, radius * .25, 0, 0, TAU); ctx.fill();
    ctx.fillStyle = '#06141c';
    ctx.beginPath(); ctx.arc(radius * .12, 0, radius * .11, 0, TAU); ctx.fill();
    ctx.restore();
  }

  function drawHelpers(m) {
    for (const helper of state.match.helpers) {
      ctx.save();
      ctx.translate(helper.x, helper.y);
      const target = state.match.blocks.find((block) => block.id === helper.targetBlockId);
      const facing = target ? Math.atan2(blockGeometry(target, m).y - helper.y, blockGeometry(target, m).x - helper.x) : helper.orbitAngle;
      ctx.rotate(facing);
      ctx.shadowColor = '#ff8a4c';
      ctx.shadowBlur = 9;
      ctx.fillStyle = helper.hitFlash > 0 ? '#ffffff' : '#5a241d';
      ctx.strokeStyle = '#ffb15b';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(0, 0, helper.radius, 0, TAU); ctx.fill(); ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-helper.radius, -3); ctx.lineTo(-helper.radius * 1.65, -helper.radius);
      ctx.moveTo(-helper.radius, 3); ctx.lineTo(-helper.radius * 1.65, helper.radius);
      ctx.moveTo(helper.radius, -3); ctx.lineTo(helper.radius * 1.65, -helper.radius);
      ctx.moveTo(helper.radius, 3); ctx.lineTo(helper.radius * 1.65, helper.radius);
      ctx.stroke();
      ctx.fillStyle = '#ffdc69';
      ctx.fillRect(helper.radius * .1, -2, helper.radius * .8, 4);
      ctx.restore();

      if (target && helper.repairProgress > 0) {
        const geometry = blockGeometry(target, m);
        ctx.save();
        ctx.strokeStyle = `rgba(255,220,105,${.25 + helper.repairProgress / 3})`;
        ctx.setLineDash([3, 4]);
        ctx.beginPath(); ctx.moveTo(helper.x, helper.y); ctx.lineTo(geometry.x, geometry.y); ctx.stroke();
        ctx.restore();
      }
    }
  }

  function drawBullets() {
    for (const bullet of state.match.bullets) {
      ctx.save();
      ctx.strokeStyle = bullet.color;
      ctx.globalAlpha = .45;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(bullet.x, bullet.y);
      ctx.lineTo(bullet.x - bullet.vx * .035, bullet.y - bullet.vy * .035);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#fff4c9';
      ctx.shadowColor = '#ff8a4c'; ctx.shadowBlur = 10;
      ctx.beginPath(); ctx.arc(bullet.x, bullet.y, bullet.radius, 0, TAU); ctx.fill();
      ctx.restore();
    }
  }

  function drawArtifact(m) {
    const artifact = state.match.artifact;
    if (!artifact) return;
    ctx.save();
    ctx.translate(artifact.x, artifact.y);
    ctx.rotate(state.backgroundTime * 1.7);
    const size = 11 + Math.sin(artifact.pulse * 4) * 2;
    ctx.shadowColor = '#ffdc69'; ctx.shadowBlur = 24;
    ctx.fillStyle = '#ffed9e';
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, -size); ctx.lineTo(size * .72, 0); ctx.lineTo(0, size); ctx.lineTo(-size * .72, 0); ctx.closePath();
    ctx.fill(); ctx.stroke();
    ctx.restore();
    if (!artifact.carrier) {
      ctx.save();
      ctx.strokeStyle = 'rgba(255,220,105,.45)';
      ctx.setLineDash([3, 5]);
      ctx.beginPath(); ctx.arc(artifact.x, artifact.y, 25 + Math.sin(artifact.pulse * 3) * 4, 0, TAU); ctx.stroke();
      ctx.restore();
    }
  }

  function drawBarrier(m, blocks) {
    if (!blocks?.length) return;
    ctx.save();
    for (const block of blocks) {
      if (!block.alive) continue;
      const g = blockGeometry(block, m);
      const hpRatio = block.hp / block.maxHp;
      const glow = 0.35 + Math.sin(state.backgroundTime * 2.2 + block.pulse) * 0.1;
      ctx.save();
      ctx.translate(g.x, g.y);
      ctx.rotate(block.angle + Math.PI / 2);
      const gradient = ctx.createLinearGradient(-g.tangentialHalf, 0, g.tangentialHalf, 0);
      gradient.addColorStop(0, `rgba(66,207,203,${.25 + glow})`);
      gradient.addColorStop(.5, hpRatio > .5 ? '#8fffe6' : '#ffdc69');
      gradient.addColorStop(1, `rgba(59,126,166,${.35 + glow})`);
      ctx.fillStyle = gradient;
      ctx.strokeStyle = hpRatio > .5 ? 'rgba(191,255,240,.76)' : 'rgba(255,220,105,.9)';
      ctx.shadowColor = hpRatio > .5 ? '#51f2d3' : '#ffdc69';
      ctx.shadowBlur = 9;
      const width = g.tangentialHalf * 2;
      const height = g.radialHalf * 2;
      roundedRect(ctx, -width / 2, -height / 2, width, height, 3);
      ctx.fill(); ctx.stroke();
      ctx.shadowBlur = 0;
      if (block.maxHp > 1) {
        ctx.fillStyle = 'rgba(2,29,39,.72)';
        ctx.fillRect(-width * .22, -1, width * .44, 2);
        ctx.fillStyle = hpRatio > .5 ? '#eafff7' : '#ffdc69';
        ctx.fillRect(-width * .22, -1, width * .44 * hpRatio, 2);
      }
      ctx.restore();
    }
    ctx.restore();
  }

  function roundedRect(context, x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2);
    context.beginPath();
    context.moveTo(x + r, y);
    context.arcTo(x + width, y, x + width, y + height, r);
    context.arcTo(x + width, y + height, x, y + height, r);
    context.arcTo(x, y + height, x, y, r);
    context.arcTo(x, y, x + width, y, r);
    context.closePath();
  }

  function drawBalls() {
    for (const ball of state.match.balls) {
      ctx.save();
      ball.trail.forEach((point, index) => {
        ctx.globalAlpha = (1 - index / ball.trail.length) * .2;
        ctx.fillStyle = ball.color;
        ctx.beginPath(); ctx.arc(point.x, point.y, ball.radius * (1 - index / ball.trail.length * .6), 0, TAU); ctx.fill();
      });
      ctx.globalAlpha = 1;
      ctx.shadowColor = ball.color; ctx.shadowBlur = 18;
      const gradient = ctx.createRadialGradient(ball.x - ball.radius * .35, ball.y - ball.radius * .35, 1, ball.x, ball.y, ball.radius);
      gradient.addColorStop(0, '#ffffff'); gradient.addColorStop(.28, ball.color); gradient.addColorStop(1, '#08767c');
      ctx.fillStyle = gradient;
      ctx.beginPath(); ctx.arc(ball.x, ball.y, ball.radius, 0, TAU); ctx.fill();
      ctx.restore();
    }
  }

  function drawDrones(m) {
    for (const player of state.match.players) {
      const shield = shieldGeometry(player, m);
      const x = player.x;
      const y = player.y;
      ctx.save();
      const speed = Math.hypot(player.vx, player.vy);
      if (speed > 8) {
        const wakeLength = clamp(speed / (m.radius * 0.78), 0, 1) * 28;
        ctx.strokeStyle = `rgba(${RGB[player.slot - 1]},.32)`;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x - (player.vx / speed) * wakeLength, y - (player.vy / speed) * wakeLength);
        ctx.stroke();
      }

      if (player.mode === 'shield' && player.stun <= 0) {
        ctx.strokeStyle = player.color;
        ctx.globalAlpha = .66 + player.flash * .3;
        ctx.shadowColor = player.color;
        ctx.shadowBlur = 10 + player.flash * 16;
        ctx.lineWidth = 5.5;
        ctx.beginPath();
        ctx.moveTo(shield.x - shield.tx * shield.halfLength, shield.y - shield.ty * shield.halfLength);
        ctx.quadraticCurveTo(
          shield.x + shield.nx * 8,
          shield.y + shield.ny * 8,
          shield.x + shield.tx * shield.halfLength,
          shield.y + shield.ty * shield.halfLength,
        );
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.translate(x, y);
      ctx.rotate(shield.angle);
      ctx.fillStyle = '#062a36';
      ctx.strokeStyle = player.color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(17, 0); ctx.lineTo(-11, 12); ctx.lineTo(-6, 0); ctx.lineTo(-11, -12); ctx.closePath();
      ctx.fill(); ctx.stroke();
      ctx.fillStyle = player.color;
      ctx.beginPath(); ctx.arc(1, 0, 4 + player.flash * 2, 0, TAU); ctx.fill();
      ctx.strokeStyle = `rgba(${RGB[player.slot - 1]},.5)`;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(-15, -15); ctx.lineTo(-7, -6); ctx.moveTo(-15, 15); ctx.lineTo(-7, 6); ctx.stroke();
      ctx.restore();

      if (player.mode === 'weapon') {
        const inputLength = Math.hypot(player.inputX, player.inputY);
        const aimX = inputLength > .24 ? player.inputX / inputLength : shield.nx;
        const aimY = inputLength > .24 ? player.inputY / inputLength : shield.ny;
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(Math.atan2(aimY, aimX));
        ctx.strokeStyle = '#ffb15b';
        ctx.shadowColor = '#ff6f76'; ctx.shadowBlur = 8;
        ctx.lineWidth = 4;
        ctx.beginPath(); ctx.moveTo(4, 0); ctx.lineTo(24, 0); ctx.stroke();
        ctx.restore();
      }

      if (player.stun > 0) {
        ctx.save();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.setLineDash([3, 3]);
        ctx.beginPath(); ctx.arc(x, y, 22 + Math.sin(state.backgroundTime * 12) * 3, 0, TAU); ctx.stroke();
        ctx.restore();
      }

      if (player.hasArtifact) {
        ctx.save();
        ctx.strokeStyle = '#ffdc69';
        ctx.shadowColor = '#ffdc69'; ctx.shadowBlur = 14;
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(x, y, 27 + Math.sin(state.backgroundTime * 5) * 2, 0, TAU); ctx.stroke();
        ctx.restore();
      }
      ctx.save();
      ctx.font = "700 9px 'Space Mono', monospace";
      ctx.fillStyle = player.color;
      ctx.textAlign = 'center';
      ctx.fillText(`P${player.slot}`, x, y - 25);
      ctx.restore();
    }
  }

  function drawParticles() {
    ctx.save();
    for (const particle of state.particles) {
      ctx.globalAlpha = clamp(particle.life, 0, 1);
      ctx.fillStyle = particle.color;
      ctx.shadowColor = particle.color; ctx.shadowBlur = 6;
      ctx.fillRect(particle.x - particle.size / 2, particle.y - particle.size / 2, particle.size, particle.size);
    }
    ctx.restore();
  }

  function drawRings() {
    ctx.save();
    for (const ring of state.rings) {
      ctx.globalAlpha = clamp(ring.life, 0, 1) * .75;
      ctx.strokeStyle = ring.color;
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(ring.x, ring.y, ring.radius, 0, TAU); ctx.stroke();
    }
    ctx.restore();
  }

  function tone(frequency, duration, type = 'sine', volume = 0.025) {
    if (!state.sound) return;
    try {
      state.audio ||= new (window.AudioContext || window.webkitAudioContext)();
      const oscillator = state.audio.createOscillator();
      const gain = state.audio.createGain();
      oscillator.type = type;
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(volume, state.audio.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, state.audio.currentTime + duration);
      oscillator.connect(gain).connect(state.audio.destination);
      oscillator.start();
      oscillator.stop(state.audio.currentTime + duration);
    } catch { /* Audio is cosmetic. */ }
  }

  function frame(now) {
    const dt = Math.min((now - state.lastFrame) / 1000, 0.033);
    state.lastFrame = now;
    update(dt);
    draw();
    requestAnimationFrame(frame);
  }

  function keyDirection(event, down) {
    if (['ArrowLeft', 'a', 'A'].includes(event.key)) { state.keys.left = down; event.preventDefault(); }
    if (['ArrowRight', 'd', 'D'].includes(event.key)) { state.keys.right = down; event.preventDefault(); }
    if (['ArrowUp', 'w', 'W'].includes(event.key)) { state.keys.up = down; event.preventDefault(); }
    if (['ArrowDown', 's', 'S'].includes(event.key)) { state.keys.down = down; event.preventDefault(); }
    if (['e', 'E'].includes(event.key) && down && !event.repeat) {
      const player = localPlayer();
      if (player) togglePlayerMode(player.slot);
      event.preventDefault();
    }
    if ((event.code === 'Space' || event.key === ' ') && down && !event.repeat) {
      const player = localPlayer();
      if (player) performAction(player.slot);
      event.preventDefault();
    }
  }

  ui.keyboardButton.addEventListener('click', toggleKeyboard);
  ui.startButton.addEventListener('click', requestStart);
  ui.rematch.addEventListener('click', () => send({ type: 'reset-lobby' }));
  ui.sound.addEventListener('click', () => {
    state.sound = !state.sound;
    ui.sound.textContent = state.sound ? '♪' : '×';
    ui.sound.setAttribute('aria-label', state.sound ? 'Выключить звук' : 'Включить звук');
    if (state.sound) tone(480, .06);
  });
  window.addEventListener('keydown', (event) => keyDirection(event, true));
  window.addEventListener('keyup', (event) => keyDirection(event, false));
  window.addEventListener('resize', resize);

  resize();
  state.previewBlocks = createBlocks(2);
  updateLobby();
  loadJoinInfo();
  connectSocket();
  requestAnimationFrame(frame);
})();
