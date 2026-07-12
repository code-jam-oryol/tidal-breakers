'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const WebSocket = require('ws');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const MESSAGE_TIMEOUT_MS = 4_000;
const SERVER_TIMEOUT_MS = 8_000;

class RawWsClient {
  constructor(ws, label) {
    this.ws = ws;
    this.label = label;
    this.messages = [];
    this.waiters = [];
    this.closed = false;
    this.closeInfo = null;
    this.lastError = null;

    this.closedPromise = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });

    ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        this.deliver({ type: '__binary-message__' });
        return;
      }

      let message;
      try {
        message = JSON.parse(raw.toString('utf8'));
      } catch {
        message = { type: '__invalid-json__', raw: raw.toString('utf8') };
      }
      this.deliver(message);
    });

    ws.on('error', (error) => {
      this.lastError = error;
    });

    ws.on('close', (code, reason) => {
      this.closed = true;
      this.closeInfo = { code, reason: reason.toString('utf8') };
      this.resolveClosed(this.closeInfo);

      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(
          `${this.label} closed (${code}: ${this.closeInfo.reason || 'no reason'}) while waiting for ${waiter.description}`
        ));
      }
    });
  }

  static async connect(url, label) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        ws.terminate();
        reject(new Error(`${label} did not open within ${MESSAGE_TIMEOUT_MS}ms`));
      }, MESSAGE_TIMEOUT_MS);

      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = (error) => {
        cleanup();
        reject(new Error(`${label} failed to connect: ${error.message}`));
      };
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeListener('open', onOpen);
        ws.removeListener('error', onError);
      };

      ws.once('open', onOpen);
      ws.once('error', onError);
    });
    return new RawWsClient(ws, label);
  }

  send(message) {
    assert.equal(this.ws.readyState, WebSocket.OPEN, `${this.label} must be open before sending`);
    this.ws.send(JSON.stringify(message));
  }

  deliver(message) {
    const waiterIndex = this.waiters.findIndex((waiter) => {
      try {
        return waiter.predicate(message);
      } catch (error) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
        return true;
      }
    });

    if (waiterIndex === -1) {
      this.messages.push(message);
      return;
    }

    const [waiter] = this.waiters.splice(waiterIndex, 1);
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  }

  waitFor(predicate, description, timeoutMs = MESSAGE_TIMEOUT_MS) {
    const messageIndex = this.messages.findIndex((message) => predicate(message));
    if (messageIndex !== -1) {
      const [message] = this.messages.splice(messageIndex, 1);
      return Promise.resolve(message);
    }

    if (this.closed) {
      return Promise.reject(new Error(
        `${this.label} is already closed while waiting for ${description}`
      ));
    }

    return new Promise((resolve, reject) => {
      const waiter = { predicate, description, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        const observed = this.messages.slice(-8).map((message) => message.type).join(', ') || 'none';
        reject(new Error(
          `${this.label} timed out waiting for ${description}; recent queued types: ${observed}`
        ));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  waitForType(type, predicate = () => true, timeoutMs = MESSAGE_TIMEOUT_MS) {
    return this.waitFor(
      (message) => message.type === type && predicate(message),
      `${type} message`,
      timeoutMs
    );
  }

  async waitForClose(timeoutMs = MESSAGE_TIMEOUT_MS) {
    if (this.closed) return this.closeInfo;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`${this.label} did not close within ${timeoutMs}ms`));
      }, timeoutMs);
      this.closedPromise.then((closeInfo) => {
        clearTimeout(timer);
        resolve(closeInfo);
      });
    });
  }

  async close() {
    if (this.closed) return this.closeInfo;
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.close(1000, 'smoke-complete');
    } else if (this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.terminate();
    }

    try {
      return await this.waitForClose();
    } catch (error) {
      this.ws.terminate();
      await this.closedPromise;
      throw error;
    }
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function reservePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const address = probe.address();
  const port = address && typeof address === 'object' ? address.port : null;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  assert.ok(port, 'an ephemeral port must be reserved for the smoke server');
  return port;
}

function requestJson(url, timeoutMs = 750) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { timeout: timeoutMs }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        if (response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(`GET ${url} returned ${response.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          reject(new Error(`GET ${url} returned invalid JSON: ${error.message}`));
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error(`GET ${url} timed out`)));
    request.on('error', reject);
  });
}

async function waitForServer(port, child) {
  const deadline = Date.now() + SERVER_TIMEOUT_MS;
  let lastError = null;

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`server exited before becoming ready (code ${child.exitCode})`);
    }

    try {
      const info = await requestJson(`http://127.0.0.1:${port}/api/info`);
      assert.equal(info.port, port, 'server must use the dedicated smoke-test port');
      return info;
    } catch (error) {
      lastError = error;
      await delay(75);
    }
  }

  throw new Error(`server was not ready within ${SERVER_TIMEOUT_MS}ms: ${lastError?.message || 'unknown error'}`);
}

async function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;

  child.kill('SIGTERM');
  const exited = await new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(false);
    }, 2_000);
    child.once('exit', onExit);
  });

  if (!exited && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
  }
}

async function connectAndRegister(url, role, label, extra = {}) {
  const client = await RawWsClient.connect(url, label);
  client.send({ type: 'hello', role, ...extra });
  const welcome = await client.waitForType('welcome', (message) => message.role === role);
  assert.equal(welcome.role, role);
  return client;
}

function expectedScaling(playerCount) {
  const perPlayerCapacity = 3 + Math.ceil(playerCount / 2);
  return {
    playerCount,
    difficultyMultiplier: Number((1 + (playerCount - 1) * 0.35).toFixed(2)),
    barrierBlockTarget: 14 + 6 * playerCount,
    activeBallLimit: playerCount,
    ballReserve: playerCount * perPlayerCapacity,
    perPlayerCapacity,
    suppliesMultiplier: playerCount
  };
}

function assertScaling(actual, playerCount, previous) {
  const expected = expectedScaling(playerCount);
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(actual[key], value, `${playerCount}-player ${key} must match the game rules`);
  }

  if (previous) {
    for (const key of [
      'difficultyMultiplier',
      'barrierBlockTarget',
      'activeBallLimit',
      'ballReserve',
      'suppliesMultiplier'
    ]) {
      assert.ok(actual[key] > previous[key], `${key} must increase with player count`);
    }
  }
}

async function main() {
  const port = await reservePort();
  const serverOutput = [];
  const openClients = new Set();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  child.stdout.on('data', (chunk) => serverOutput.push(chunk.toString('utf8')));
  child.stderr.on('data', (chunk) => serverOutput.push(chunk.toString('utf8')));

  let host = null;
  let previousScaling = null;

  try {
    const info = await waitForServer(port, child);
    const wsUrl = `ws://127.0.0.1:${port}/ws`;
    console.log(`[smoke] server ready on ${info.localOrigin}`);

    host = await connectAndRegister(wsUrl, 'host', 'host');
    openClients.add(host);
    const emptyLobby = await host.waitForType(
      'lobby',
      (message) => message.phase === 'lobby' && message.playerCount === 0
    );
    assert.equal(emptyLobby.canStart, false);

    for (let playerCount = 1; playerCount <= 4; playerCount += 1) {
      const controllers = [];

      for (let index = 0; index < playerCount; index += 1) {
        const controller = await connectAndRegister(
          wsUrl,
          'controller',
          `controller-${playerCount}-${index + 1}`,
          { name: `Smoke ${index + 1}` }
        );
        openClients.add(controller);
        controllers.push(controller);

        const assigned = await controller.waitForType('assigned');
        assert.equal(assigned.slot, index + 1, 'controllers must be assigned to the first free slot');
        assert.equal(assigned.playerId, `P${index + 1}`);
        assert.ok(assigned.resumeToken, 'phone slots must receive a resume token');
      }

      const fullRosterLobby = await host.waitForType(
        'lobby',
        (message) => message.phase === 'lobby' && message.playerCount === playerCount
      );
      assert.equal(fullRosterLobby.playerCount, playerCount);
      assert.equal(
        fullRosterLobby.players.filter((player) => player.occupied).length,
        playerCount,
        'lobby roster must contain the connected players'
      );
      assert.equal(fullRosterLobby.canStart, true);

      if (playerCount === 4) {
        const fifth = await connectAndRegister(wsUrl, 'controller', 'controller-5-rejected', { name: 'Overflow' });
        openClients.add(fifth);
        const rejected = await fifth.waitForType('rejected');
        assert.equal(rejected.reason, 'lobby-full');
        const closeInfo = await fifth.waitForClose();
        assert.equal(closeInfo.code, 4004);
        openClients.delete(fifth);
      }

      host.send({ type: 'start-game' });
      const [hostStart, ...controllerStarts] = await Promise.all([
        host.waitForType('gameStart', (message) => message.playerCount === playerCount),
        ...controllers.map((controller) => controller.waitForType(
          'gameStart',
          (message) => message.playerCount === playerCount
        ))
      ]);
      assert.equal(controllerStarts.length, playerCount, 'every controller must receive game start');
      assert.equal(hostStart.roster.filter((player) => player.occupied).length, playerCount);
      assertScaling(hostStart.scaling, playerCount, previousScaling);
      previousScaling = hostStart.scaling;

      const inputSeq = 1_000 + playerCount;
      controllers[0].send({
        type: 'input',
        seq: inputSeq,
        input: { move: { x: 0.5, y: -0.25 }, action: 'reflect' }
      });
      const [relayedInput, inputAck] = await Promise.all([
        host.waitForType('controller-input', (message) => message.seq === inputSeq),
        controllers[0].waitForType('input-ack', (message) => message.seq === inputSeq)
      ]);
      assert.equal(relayedInput.slot, 1);
      assert.deepEqual(relayedInput.input.move, { x: 0.5, y: -0.25 });
      assert.equal(relayedInput.input.action, 'reflect');
      assert.equal(inputAck.seq, inputSeq);

      const nextChaosIn = 30 - playerCount;
      host.send({
        type: 'game-state',
        players: [{ slot: 1, ammo: playerCount * 4 }],
        timeLeft: 120,
        chaos: 'smoke-vortex',
        nextChaosIn,
        barrierLeft: hostStart.scaling.barrierBlockTarget,
        barrierTotal: hostStart.scaling.barrierBlockTarget,
        status: 'playing'
      });
      const controllerState = await controllers[0].waitForType(
        'game-state',
        (message) => message.nextChaosIn === nextChaosIn
      );
      assert.equal(controllerState.nextChaosIn, nextChaosIn);
      assert.equal(controllerState.chaos, 'smoke-vortex');
      assert.equal(controllerState.status, 'playing');

      host.send({ type: 'reset-lobby' });
      const resetMessages = await Promise.all([
        host.waitForType('reset', (message) => message.status === 'lobby'),
        ...controllers.map((controller) => controller.waitForType(
          'reset',
          (message) => message.status === 'lobby'
        ))
      ]);
      assert.equal(resetMessages[0].lobby.playerCount, playerCount);

      const closeResults = await Promise.all(controllers.map((controller) => controller.close()));
      for (const result of closeResults) assert.equal(result.code, 1000, 'controllers must disconnect cleanly');
      for (const controller of controllers) openClients.delete(controller);

      const clearedLobby = await host.waitForType(
        'lobby',
        (message) => message.phase === 'lobby' && message.playerCount === 0
      );
      assert.equal(clearedLobby.canStart, false);
      assert.ok(clearedLobby.players.every((player) => !player.occupied));

      console.log(`[smoke] ${playerCount}-player lobby, match, relay, reset, and disconnect passed`);
    }

    const hostClose = await host.close();
    assert.equal(hostClose.code, 1000, 'host must disconnect cleanly');
    openClients.delete(host);
    console.log('[smoke] all integration checks passed');
  } catch (error) {
    if (serverOutput.length) {
      console.error('[smoke] server output:\n' + serverOutput.join('').trim());
    }
    throw error;
  } finally {
    await Promise.allSettled(Array.from(openClients, (client) => client.close()));
    await terminateChild(child);
  }
}

main().catch((error) => {
  console.error('[smoke] failed:', error.stack || error.message);
  process.exitCode = 1;
});
