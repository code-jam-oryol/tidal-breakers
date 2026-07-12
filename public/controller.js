(() => {
  "use strict";

  const PLAYER_COLORS = ["#55ffd2", "#ff716b", "#ffd166", "#8f82ff"];
  const RECONNECT_DELAYS = [500, 1000, 1800, 3000, 5000];
  const MOVE_HEARTBEAT_MS = 80;
  const ACTION_PULSE_MS = 90;

  const elements = {
    app: document.querySelector("#app"),
    connectionPill: document.querySelector("#connectionPill"),
    connectionText: document.querySelector("#connectionText"),
    identityKicker: document.querySelector("#identityKicker"),
    identityTitle: document.querySelector("#identityTitle"),
    identityMessage: document.querySelector("#identityMessage"),
    playerEmblem: document.querySelector("#playerEmblem"),
    playerLabel: document.querySelector("#playerLabel"),
    lobbyCount: document.querySelector("#lobbyCount"),
    lobbyNote: document.querySelector("#lobbyNote"),
    crewSlots: [...document.querySelectorAll(".crew-slot")],
    phaseReadout: document.querySelector("#phaseReadout"),
    chaosReadout: document.querySelector("#chaosReadout"),
    steeringPad: document.querySelector("#steeringPad"),
    modeButton: document.querySelector("#modeButton"),
    modeLabel: document.querySelector("#modeLabel"),
    modeCopy: document.querySelector("#modeCopy"),
    launchButton: document.querySelector("#launchButton"),
    actionLabel: document.querySelector("#actionLabel"),
    actionCopy: document.querySelector("#actionCopy"),
    linkCode: document.querySelector("#linkCode"),
    toast: document.querySelector("#toast"),
    blockingPanel: document.querySelector("#blockingPanel"),
    blockingTitle: document.querySelector("#blockingTitle"),
    blockingMessage: document.querySelector("#blockingMessage"),
    retryButton: document.querySelector("#retryButton")
  };

  const state = {
    socket: null,
    reconnectTimer: null,
    reconnectAttempt: 0,
    intentionallyClosed: false,
    assigned: false,
    running: false,
    slot: null,
    color: PLAYER_COLORS[0],
    playerId: null,
    lobbyPlayers: [],
    maxPlayers: 4,
    desiredMove: { x: 0, y: 0 },
    lastSentMove: null,
    pointerId: null,
    actionTimer: null,
    modeTimer: null,
    mode: "shield",
    toastTimer: null,
    lastStatusKey: "",
    heldKeys: new Set(),
    seq: 0
  };

  const clientId = getClientId();
  let resumeToken = readStoredValue("tidal-breakers-resume-token");

  function getClientId() {
    const storageKey = "tidal-breakers-controller-id";
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved) return saved;
      const generated = typeof crypto?.randomUUID === "function"
        ? crypto.randomUUID()
        : `controller-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      localStorage.setItem(storageKey, generated);
      return generated;
    } catch {
      return `controller-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }
  }

  function readStoredValue(key) {
    try {
      return localStorage.getItem(key) || null;
    } catch {
      return null;
    }
  }

  function writeStoredValue(key, value) {
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch {
      // Private browsing can make localStorage unavailable; reconnect still works in-session.
    }
  }

  function websocketUrl() {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    return `${protocol}//${location.host}/ws`;
  }

  function connect() {
    clearTimeout(state.reconnectTimer);
    state.intentionallyClosed = false;
    setConnection("connecting", state.reconnectAttempt ? "ПОВТОР…" : "СВЯЗЬ…");

    try {
      state.socket = new WebSocket(websocketUrl());
    } catch {
      scheduleReconnect();
      return;
    }

    state.socket.addEventListener("open", () => {
      state.reconnectAttempt = 0;
      setConnection("online", "В СЕТИ");
      send({
        type: "hello",
        role: "controller",
        name: `Pilot-${clientId.slice(-4).toUpperCase()}`,
        clientId,
        ...(resumeToken ? { resumeToken } : {})
      });
    });

    state.socket.addEventListener("message", event => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      handleMessage(message);
    });

    state.socket.addEventListener("close", () => {
      state.socket = null;
      state.lastSentMove = null;
      setConnection("offline", "НЕТ СВЯЗИ");
      if (!state.intentionallyClosed) scheduleReconnect();
    });

    state.socket.addEventListener("error", () => {
      setConnection("offline", "ОШИБКА");
    });
  }

  function scheduleReconnect() {
    clearTimeout(state.reconnectTimer);
    const delay = RECONNECT_DELAYS[Math.min(state.reconnectAttempt, RECONNECT_DELAYS.length - 1)];
    state.reconnectAttempt += 1;
    state.reconnectTimer = setTimeout(connect, delay);
  }

  function send(payload) {
    if (!state.socket || state.socket.readyState !== WebSocket.OPEN) return false;
    state.socket.send(JSON.stringify(payload));
    return true;
  }

  function handleMessage(message) {
    const type = String(message?.type || "").toLowerCase();

    switch (type) {
      case "assigned":
      case "player-assigned":
        applyAssignment(message);
        break;
      case "lobby":
      case "lobby-state":
      case "lobbystate":
        applyLobby(message);
        break;
      case "gamestart":
      case "game-start":
      case "game-started":
      case "start":
        startGame(message);
        break;
      case "gamestate":
      case "game-state":
      case "state":
        applyGameState(message.state || message.game || message);
        break;
      case "full":
      case "lobby-full":
        showBlocked("Арена заполнена", message.reason || message.message || "Все четыре слота уже заняты. Дождитесь освобождения места.");
        break;
      case "rejected":
      case "reject":
        showBlocked(
          message.reason === "lobby-full" ? "Арена заполнена" : "Подключение отклонено",
          message.message || message.reason || "Главный экран не принял этот контроллер."
        );
        break;
      case "reset":
      case "lobby-reset":
      case "reset-lobby":
      case "back-to-lobby":
        resetToLobby(message);
        break;
      case "status":
      case "event":
      case "feedback":
        handleStatus(message);
        break;
      case "error":
        showToast(message.message || message.code || "Ошибка связи");
        break;
      case "pong":
        break;
      default:
        if (message?.players || message?.lobby) applyLobby(message);
        if (message?.statusMessage) handleStatus(message);
    }
  }

  function applyAssignment(message) {
    const player = message.player || message.controller || message;
    const rawSlot = player.slot ?? player.playerSlot ?? player.playerIndex ?? message.slot;
    let slot = Number(rawSlot);

    if (!Number.isFinite(slot)) {
      const idText = String(player.id ?? player.playerId ?? "");
      const match = idText.match(/([1-4])$/);
      slot = match ? Number(match[1]) : 1;
    }
    if (slot === 0) slot = 1;
    slot = Math.max(1, Math.min(4, slot));

    state.assigned = true;
    state.slot = slot;
    state.playerId = player.id ?? player.playerId ?? message.playerId ?? null;
    state.color = normalizeColor(player.color ?? message.color, slot);
    resumeToken = player.resumeToken ?? message.resumeToken ?? resumeToken;
    writeStoredValue("tidal-breakers-resume-token", resumeToken);

    document.documentElement.style.setProperty("--player", state.color);
    elements.app.classList.add("is-assigned");
    elements.playerEmblem.hidden = false;
    elements.playerLabel.textContent = `P${slot}`;
    elements.identityKicker.textContent = "ДРОН СИНХРОНИЗИРОВАН";
    elements.identityTitle.textContent = `Вы — игрок P${slot}`;
    elements.identityMessage.textContent = "Слот закреплён. Ждите запуска матча на главном экране.";
    elements.linkCode.textContent = `P${slot} / LINKED`;
    elements.blockingPanel.hidden = true;

    if (!state.lobbyPlayers.some(item => getPlayerSlot(item) === slot)) {
      state.lobbyPlayers.push({ slot, color: state.color, id: state.playerId });
    }
    renderLobby();
    vibrate(35);
    showToast(`ДРОН P${slot} ПОДКЛЮЧЁН`);

    if (String(message.phase || "").toLowerCase() === "playing") {
      setRunningState();
    }
  }

  function applyLobby(message) {
    const lobby = message.lobby || message.state || message;
    const players = Array.isArray(lobby.players)
      ? lobby.players
      : Array.isArray(message.players) ? message.players : [];

    state.lobbyPlayers = players;
    const maxPlayers = Number(lobby.maxPlayers ?? message.maxPlayers ?? 4) || 4;
    state.maxPlayers = maxPlayers;

    if (["playing", "running", "game"].includes(String(lobby.phase ?? lobby.status ?? "").toLowerCase())) {
      setRunningState();
    }

    const lobbyStatus = lobby.statusText || message.statusText || lobby.message;
    if (typeof lobbyStatus === "string" && lobbyStatus.trim()) {
      elements.lobbyNote.textContent = lobbyStatus;
    } else if (state.running) {
      elements.lobbyNote.textContent = "Матч идёт — держите шар в игре!";
    } else {
      elements.lobbyNote.textContent = "Начать матч можно с 1–4 игроками на главном экране.";
    }

    renderLobby();
  }

  function renderLobby() {
    const players = state.lobbyPlayers;
    const occupiedSlots = new Set(players.filter(isPlayerOccupied).map(getPlayerSlot).filter(Boolean));
    if (state.assigned && state.slot) occupiedSlots.add(state.slot);
    elements.lobbyCount.textContent = `${occupiedSlots.size} / ${state.maxPlayers}`;

    for (const slotElement of elements.crewSlots) {
      const slot = Number(slotElement.dataset.slot);
      const player = players.find(item => getPlayerSlot(item) === slot);
      const filled = isPlayerOccupied(player) || (state.assigned && state.slot === slot);
      const color = player ? normalizeColor(player.color, slot) : normalizeColor(state.color, slot);

      slotElement.classList.toggle("is-filled", filled);
      slotElement.classList.toggle("is-self", state.assigned && state.slot === slot);
      slotElement.style.setProperty("--slot-color", color);
    }
  }

  function isPlayerOccupied(player) {
    if (!player) return false;
    if ("occupied" in player) return Boolean(player.occupied);
    if ("kind" in player) return Boolean(player.kind);
    if ("source" in player) return Boolean(player.source);
    return true;
  }

  function getPlayerSlot(player) {
    if (!player) return null;
    let slot = Number(player.slot ?? player.playerSlot ?? player.playerIndex);
    if (slot === 0) slot = 1;
    if (Number.isFinite(slot)) return slot;
    const match = String(player.id ?? player.playerId ?? "").match(/([1-4])$/);
    return match ? Number(match[1]) : null;
  }

  function startGame(message) {
    const wasRunning = state.running;
    setRunningState();
    if (!wasRunning) {
      showToast(message.message || "В БОЙ! БАРЬЕР АКТИВЕН");
      vibrate([45, 45, 90]);
    }
    if (message.state || message.game) applyGameState(message.state || message.game);
  }

  function setRunningState() {
    state.running = true;
    elements.app.classList.add("is-running");
    elements.phaseReadout.textContent = "БАРЬЕР";
    elements.identityKicker.textContent = "БОЕВАЯ СВЯЗЬ АКТИВНА";
    elements.identityMessage.textContent = "Отбивайте шары и пробивайте защиту острова.";
    elements.lobbyNote.textContent = "Матч идёт — держите шар в игре!";
  }

  function applyGameState(game) {
    if (!game || typeof game !== "object") return;

    if (game.status === "result") {
      state.running = false;
      elements.phaseReadout.textContent = "ФИНАЛ";
      elements.identityKicker.textContent = game.victory ? "БАРЬЕР УНИЧТОЖЕН" : "ОПЕРАЦИЯ ЗАВЕРШЕНА";
      elements.identityMessage.textContent = game.victory
        ? "Остров открыт. Отличная работа экипажа!"
        : "Шторм закрыл остров. Приготовьтесь к реваншу.";
      showToast(game.victory ? "ПОБЕДА" : "ВРЕМЯ ВЫШЛО");
      vibrate(game.victory ? [40, 35, 80, 35, 120] : [120, 60, 120]);
    }

    if (game.started === true || game.running === true || game.status === "playing") {
      state.running = true;
      elements.app.classList.add("is-running");
    }

    const phase = game.phaseLabel || game.phase || game.mode;
    if (typeof phase === "string") {
      elements.phaseReadout.textContent = localizePhase(phase);
    }

    const chaosSeconds = game.chaosRemaining
      ?? game.chaosTimer
      ?? game.timeToChaos
      ?? game.nextChaosIn
      ?? (typeof game.chaos === "number" ? game.chaos : null)
      ?? game.chaos?.remaining
      ?? game.chaos?.timeLeft
      ?? game.chaos?.nextIn;
    if (Number.isFinite(Number(chaosSeconds))) {
      elements.chaosReadout.textContent = formatTime(Number(chaosSeconds));
    }

    if (Array.isArray(game.players)) {
      state.lobbyPlayers = game.players;
      renderLobby();
      const self = game.players.find(player => getPlayerSlot(player) === state.slot);
      if (self?.mode) setControllerMode(self.mode);
      if (self?.stunned) {
        elements.phaseReadout.textContent = "ОГЛУШЕН";
      } else if (state.running) {
        elements.phaseReadout.textContent = state.mode === "weapon" ? "ПУШКА" : "ЩИТ";
      }
    }

    handleStatus(game);
  }

  function handleStatus(payload) {
    const event = Array.isArray(payload.events) ? payload.events.at(-1) : null;
    const status = payload.statusMessage
      || payload.notification
      || event?.message
      || (typeof payload.event === "string" ? payload.event : null)
      || (["status", "event", "feedback"].includes(payload.type) ? payload.message : null)
      || (payload.type === "feedback" ? payload.kind : null);

    if (typeof status !== "string" || !status.trim()) return;

    const key = String(payload.statusId ?? payload.eventId ?? event?.id ?? status);
    if (key === state.lastStatusKey) return;
    state.lastStatusKey = key;
    showToast(status);

    if (/hit|impact|block|break|удар|попад|разбит|launch|fire|запуск/i.test(`${payload.kind || ""} ${status}`)) {
      vibrate([22, 28, 32]);
    }
  }

  function resetToLobby(message = {}) {
    state.running = false;
    state.desiredMove = { x: 0, y: 0 };
    state.lastSentMove = null;
    elements.app.classList.remove("is-running");
    elements.phaseReadout.textContent = "ОЖИДАНИЕ";
    elements.chaosReadout.textContent = "00:30";
    setControllerMode("shield");
    updateMove(0, 0, true);

    if (message.releaseSlot === true || message.clearAssignment === true) {
      resumeToken = null;
      writeStoredValue("tidal-breakers-resume-token", null);
      clearAssignment();
    } else if (state.assigned) {
      elements.identityKicker.textContent = "ДРОН СИНХРОНИЗИРОВАН";
      elements.identityTitle.textContent = `Вы — игрок P${state.slot}`;
      elements.identityMessage.textContent = "Новый раунд готов. Ждите запуска на главном экране.";
    }

    elements.lobbyNote.textContent = message.message || "Новый раунд готов. Начните его на главном экране.";
    showToast(message.message || "ВОЗВРАТ В ЛОББИ");
  }

  function clearAssignment() {
    state.assigned = false;
    state.slot = null;
    state.playerId = null;
    state.lobbyPlayers = [];
    document.documentElement.style.setProperty("--player", PLAYER_COLORS[0]);
    elements.app.classList.remove("is-assigned");
    elements.playerEmblem.hidden = true;
    elements.identityKicker.textContent = "ПОДКЛЮЧЕНИЕ К АРЕНЕ";
    elements.identityTitle.textContent = "Ищем свободный дрон";
    elements.identityMessage.textContent = "Оставьте эту страницу открытой. Слот назначится автоматически.";
    elements.linkCode.textContent = "ONLINE";
    renderLobby();
  }

  function showBlocked(title, message) {
    state.intentionallyClosed = true;
    clearTimeout(state.reconnectTimer);
    if (state.socket) state.socket.close();
    elements.blockingTitle.textContent = title;
    elements.blockingMessage.textContent = message;
    elements.blockingPanel.hidden = false;
    setConnection("offline", "ОТКЛОНЕНО");
    vibrate([80, 50, 80]);
  }

  function setConnection(connectionState, text) {
    elements.connectionPill.dataset.state = connectionState;
    elements.connectionText.textContent = text;
    if (connectionState === "online" && !state.assigned) elements.linkCode.textContent = "ONLINE";
    if (connectionState === "offline") elements.linkCode.textContent = "OFFLINE";
  }

  function normalizeColor(value, slot = 1) {
    const fallback = PLAYER_COLORS[Math.max(0, Math.min(3, (slot || 1) - 1))];
    if (typeof value !== "string" || !value.trim()) return fallback;
    if (typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("color", value)) {
      return value;
    }
    const named = {
      aqua: PLAYER_COLORS[0], turquoise: PLAYER_COLORS[0],
      coral: PLAYER_COLORS[1], red: PLAYER_COLORS[1],
      yellow: PLAYER_COLORS[2], gold: PLAYER_COLORS[2],
      violet: PLAYER_COLORS[3], purple: PLAYER_COLORS[3]
    };
    return named[value.toLowerCase()] || fallback;
  }

  function localizePhase(phase) {
    const normalized = phase.toLowerCase();
    if (/lobby|wait/.test(normalized)) return "ОЖИДАНИЕ";
    if (/playing|running|game/.test(normalized)) return "БАРЬЕР";
    if (/barrier|shield|brick/.test(normalized)) return "БАРЬЕР";
    if (/boss|vulnerable|attack/.test(normalized)) return "АТАКА";
    if (/end|finish|victory|defeat/.test(normalized)) return "ФИНАЛ";
    return phase.toUpperCase().slice(0, 16);
  }

  function formatTime(seconds) {
    const safeSeconds = Math.max(0, Math.ceil(seconds));
    const minutes = Math.floor(safeSeconds / 60);
    const remainder = safeSeconds % 60;
    return `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
  }

  function setMoveFromPointer(clientX, clientY) {
    const rect = elements.steeringPad.getBoundingClientRect();
    const usableX = Math.max(1, rect.width / 2 - 38);
    const usableY = Math.max(1, rect.height / 2 - 34);
    let x = (clientX - (rect.left + rect.width / 2)) / usableX;
    let y = (clientY - (rect.top + rect.height / 2)) / usableY;
    const magnitude = Math.hypot(x, y);
    if (magnitude > 1) { x /= magnitude; y /= magnitude; }
    updateMove(x, y, true);
  }

  function updateMove(x, y, immediate = false) {
    let cleanX = Math.abs(x) < 0.035 ? 0 : Math.round(x * 100) / 100;
    let cleanY = Math.abs(y) < 0.035 ? 0 : Math.round(y * 100) / 100;
    const magnitude = Math.hypot(cleanX, cleanY);
    if (magnitude > 1) { cleanX /= magnitude; cleanY /= magnitude; }
    state.desiredMove = { x: cleanX, y: cleanY };
    const rect = elements.steeringPad.getBoundingClientRect();
    const knobX = cleanX * Math.max(1, rect.width / 2 - 38);
    const knobY = cleanY * Math.max(1, rect.height / 2 - 34);
    document.documentElement.style.setProperty("--axis-x", cleanX);
    document.documentElement.style.setProperty("--axis-y", cleanY);
    document.documentElement.style.setProperty("--axis-strength", Math.min(1, Math.hypot(cleanX, cleanY)));
    document.documentElement.style.setProperty("--knob-x", `${knobX}px`);
    document.documentElement.style.setProperty("--knob-y", `${knobY}px`);
    elements.steeringPad.setAttribute("aria-valuetext", `X ${cleanX.toFixed(2)}, Y ${cleanY.toFixed(2)}`);

    if (immediate && !sameMove(state.desiredMove, state.lastSentMove)) sendMove();
  }

  function sameMove(a, b) {
    return Boolean(a && b && a.x === b.x && a.y === b.y);
  }

  function sendMove() {
    if (!state.assigned) return;
    state.seq += 1;
    if (send({
      type: "input",
      move: { ...state.desiredMove },
      action: false,
      seq: state.seq
    })) {
      state.lastSentMove = { ...state.desiredMove };
    }
  }

  function fireAction() {
    if (!state.assigned) return;
    state.seq += 1;
    if (!send({
      type: "input",
      move: { ...state.desiredMove },
      action: true,
      seq: state.seq
    })) {
      showToast("НЕТ СВЯЗИ С АРЕНОЙ");
      return;
    }

    clearTimeout(state.actionTimer);
    elements.launchButton.classList.add("is-pressed");
    elements.launchButton.setAttribute("aria-pressed", "true");
    vibrate(24);

    state.actionTimer = setTimeout(() => {
      state.seq += 1;
      send({
        type: "input",
        move: { ...state.desiredMove },
        action: false,
        seq: state.seq
      });
      elements.launchButton.classList.remove("is-pressed");
      elements.launchButton.setAttribute("aria-pressed", "false");
    }, ACTION_PULSE_MS);
  }

  function setControllerMode(mode) {
    state.mode = mode === "weapon" ? "weapon" : "shield";
    const weapon = state.mode === "weapon";
    elements.modeButton.classList.toggle("weapon", weapon);
    elements.modeLabel.textContent = weapon ? "CANNON" : "SHIELD";
    elements.modeCopy.textContent = weapon ? "ОГЛУШЕНИЕ" : "ОТРАЖАТЕЛЬ";
    elements.actionLabel.textContent = weapon ? "FIRE" : "LAUNCH";
    elements.actionCopy.textContent = weapon ? "ВЫСТРЕЛ" : "ЗАПУСТИТЬ ШАР";
    elements.launchButton.setAttribute("aria-label", weapon ? "Выстрелить" : "Запустить шар");
    if (state.running) elements.phaseReadout.textContent = weapon ? "ПУШКА" : "ЩИТ";
  }

  function toggleMode() {
    if (!state.assigned) return;
    const nextMode = state.mode === "shield" ? "weapon" : "shield";
    setControllerMode(nextMode);
    state.seq += 1;
    send({
      type: "input",
      move: { ...state.desiredMove },
      switchMode: true,
      action: false,
      seq: state.seq
    });
    clearTimeout(state.modeTimer);
    state.modeTimer = setTimeout(() => {
      state.seq += 1;
      send({
        type: "input",
        move: { ...state.desiredMove },
        switchMode: false,
        action: false,
        seq: state.seq
      });
    }, ACTION_PULSE_MS);
    vibrate(32);
  }

  function showToast(message) {
    clearTimeout(state.toastTimer);
    elements.toast.textContent = String(message).toUpperCase();
    elements.toast.classList.add("is-visible");
    state.toastTimer = setTimeout(() => elements.toast.classList.remove("is-visible"), 1700);
  }

  function vibrate(pattern) {
    const activation = navigator.userActivation;
    if (activation && !activation.hasBeenActive) return;
    if (typeof navigator.vibrate === "function") navigator.vibrate(pattern);
  }

  elements.steeringPad.addEventListener("pointerdown", event => {
    if (!state.assigned) return;
    event.preventDefault();
    state.pointerId = event.pointerId;
    elements.steeringPad.setPointerCapture?.(event.pointerId);
    elements.steeringPad.classList.add("is-dragging");
    setMoveFromPointer(event.clientX, event.clientY);
  });

  elements.steeringPad.addEventListener("pointermove", event => {
    if (state.pointerId !== event.pointerId) return;
    event.preventDefault();
    setMoveFromPointer(event.clientX, event.clientY);
  });

  function releaseSteering(event) {
    if (state.pointerId !== event.pointerId) return;
    state.pointerId = null;
    elements.steeringPad.classList.remove("is-dragging");
    updateMove(0, 0, true);
  }

  elements.steeringPad.addEventListener("pointerup", releaseSteering);
  elements.steeringPad.addEventListener("pointercancel", releaseSteering);
  elements.steeringPad.addEventListener("lostpointercapture", event => {
    if (state.pointerId === event.pointerId) {
      state.pointerId = null;
      elements.steeringPad.classList.remove("is-dragging");
      updateMove(0, 0, true);
    }
  });

  elements.launchButton.addEventListener("pointerdown", event => {
    event.preventDefault();
    fireAction();
  });

  elements.modeButton.addEventListener("pointerdown", event => {
    event.preventDefault();
    toggleMode();
  });

  elements.launchButton.addEventListener("pointerup", () => {
    elements.launchButton.classList.remove("is-pressed");
  });

  elements.launchButton.addEventListener("pointercancel", () => {
    elements.launchButton.classList.remove("is-pressed");
  });

  elements.retryButton.addEventListener("click", () => {
    elements.blockingPanel.hidden = true;
    state.reconnectAttempt = 0;
    connect();
  });

  function normalizedControlKey(event) {
    return event.key.length === 1 ? event.key.toLowerCase() : event.key;
  }

  function updateMoveFromKeys() {
    let x = (state.heldKeys.has("ArrowRight") || state.heldKeys.has("d") ? 1 : 0)
      - (state.heldKeys.has("ArrowLeft") || state.heldKeys.has("a") ? 1 : 0);
    let y = (state.heldKeys.has("ArrowDown") || state.heldKeys.has("s") ? 1 : 0)
      - (state.heldKeys.has("ArrowUp") || state.heldKeys.has("w") ? 1 : 0);
    const magnitude = Math.hypot(x, y);
    if (magnitude > 1) { x /= magnitude; y /= magnitude; }
    updateMove(x, y, true);
  }

  window.addEventListener("keydown", event => {
    const key = normalizedControlKey(event);
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "w", "a", "s", "d", "e", " ", "Spacebar"].includes(key)) event.preventDefault();
    if (event.repeat && (event.key === " " || event.key === "Spacebar")) return;

    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "w", "a", "s", "d"].includes(key)) {
      state.heldKeys.add(key);
      updateMoveFromKeys();
    }

    if (key === "e" && !event.repeat) toggleMode();

    if (event.key === " " || event.key === "Spacebar") fireAction();
  }, { passive: false });

  window.addEventListener("keyup", event => {
    const key = normalizedControlKey(event);
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "w", "a", "s", "d"].includes(key)) return;
    event.preventDefault();
    state.heldKeys.delete(key);
    updateMoveFromKeys();
  }, { passive: false });

  window.addEventListener("blur", () => {
    state.heldKeys.clear();
    updateMove(0, 0, true);
  });

  document.addEventListener("touchmove", event => event.preventDefault(), { passive: false });
  document.addEventListener("contextmenu", event => event.preventDefault());

  setInterval(() => {
    if (!state.assigned) return;
    if (Math.hypot(state.desiredMove.x, state.desiredMove.y) > 0 || !sameMove(state.desiredMove, state.lastSentMove)) sendMove();
  }, MOVE_HEARTBEAT_MS);

  connect();
})();
