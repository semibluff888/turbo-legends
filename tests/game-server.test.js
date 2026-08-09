import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';

import { createGameServer, DEFAULT_USER_SESSION_CLEANUP_INTERVAL_MS } from '../server.mjs';
import {
  ROOM_PRESENCE_HEARTBEAT_INTERVAL_MS,
  SLOW_CLIENT_BACKPRESSURE_BYTES,
  clientAddress,
  outgoingMessageAction,
  snapshotBackpressureThreshold,
} from '../server/websocket-game-server.js';
import { CLIENT_UPDATE_CLOSE_CODE, PROTOCOL_VERSION } from '../src/net/protocol.js';
import { decodeSnapshotPacket, encodeInputPacket } from '../src/net/binary-race-codec.js';

const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const wsModule = await import('ws').catch(() => null);

test('client addresses ignore forwarded headers unless proxy trust is enabled', () => {
  const requestLike = {
    headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.2' },
    socket: { remoteAddress: '127.0.0.1' },
  };
  assert.equal(clientAddress(requestLike), '127.0.0.1');
  assert.equal(clientAddress(requestLike, true), '203.0.113.7');
});

function readJson(port, path) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, agent: false }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        statusCode: res.statusCode,
        headers: res.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function connectClient(WebSocket, url, origin, options = {}) {
  const {
    guestDisplayName = 'Test Driver',
    headers: optionHeaders = {},
    ...webSocketOptions
  } = options;
  const cookie = optionHeaders.Cookie || await createGuestCookie(origin, guestDisplayName);
  const socket = new WebSocket(url, {
    ...webSocketOptions,
    headers: { ...optionHeaders, Origin: origin, Cookie: cookie },
  });
  const messages = [];
  const waiters = [];
  const raceIds = new Map();
  socket.on('message', (data, isBinary) => {
    const message = isBinary
      ? decodeSnapshotPacket(data)
      : JSON.parse(data.toString('utf8'));
    if (message.type === 'prepare_race' && message.wireRaceId) {
      raceIds.set(message.wireRaceId, message.raceId);
    } else if (message.type === 'snapshot') {
      message.raceId = raceIds.get(message.wireRaceId) ?? null;
    }
    messages.push(message);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (!waiters[i].predicate(message)) continue;
      const [waiter] = waiters.splice(i, 1);
      waiter.resolve(message);
    }
  });
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return {
    socket,
    cookie,
    next(predicate, after = 0) {
      const existing = messages.slice(after).find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for WebSocket message')), 2000);
        waiters.push({
          predicate,
          resolve(message) { clearTimeout(timer); resolve(message); },
        });
      });
    },
    mark() { return messages.length; },
    messagesAfter(mark = 0) { return messages.slice(mark); },
    send(message) { socket.send(JSON.stringify({ v: PROTOCOL_VERSION, ...message })); },
    close() {
      if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
      return new Promise(resolve => {
        socket.once('close', resolve);
        socket.close(1000, 'test complete');
      });
    },
  };
}

function createGuestCookie(origin, displayName = 'Test Driver') {
  const url = new URL('/api/user/session', origin);
  const body = JSON.stringify({ displayName });
  return new Promise((resolve, reject) => {
    const req = request({
      host: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      agent: false,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, res => {
      res.resume();
      res.on('end', () => {
        const setCookie = res.headers['set-cookie']?.[0];
        if (!setCookie) reject(new Error('Guest session did not return a cookie.'));
        else resolve(setCookie.split(';')[0]);
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('Room presence heartbeat is shorter than the reconnect window', () => {
  assert.equal(ROOM_PRESENCE_HEARTBEAT_INTERVAL_MS, 3_000);
});

test('expired user-session cleanup defaults to ten minutes instead of the room maintenance cadence', () => {
  assert.equal(DEFAULT_USER_SESSION_CLEANUP_INTERVAL_MS, 600_000);
});

test('snapshot backpressure skips only stale snapshots and closes at the total output cap', () => {
  assert.equal(snapshotBackpressureThreshold(4 * 1024), 16 * 1024);
  assert.equal(snapshotBackpressureThreshold(20 * 1024), 40 * 1024);
  assert.equal(outgoingMessageAction({
    bufferedAmount: 17 * 1024,
    messageType: 'snapshot',
    serializedBytes: 4 * 1024,
  }), 'skip');
  assert.equal(outgoingMessageAction({
    bufferedAmount: 8 * 1024,
    messageType: 'snapshot',
    serializedBytes: 4 * 1024,
  }), 'send');
  for (const messageType of ['race_events', 'race_results', 'room_state']) {
    assert.equal(outgoingMessageAction({
      bufferedAmount: 256 * 1024,
      messageType,
      serializedBytes: 2 * 1024,
    }), 'send');
  }
  assert.equal(outgoingMessageAction({
    bufferedAmount: SLOW_CLIENT_BACKPRESSURE_BYTES + 1,
    messageType: 'room_state',
    serializedBytes: 2 * 1024,
  }), 'close');
});

test('WebSocket upgrades require a valid guest session cookie', {
  skip: wsModule ? false : 'ws dependency is not installed in this workspace',
}, async () => {
  const { WebSocket } = wsModule;
  const server = await createGameServer({
    root: PROJECT_ROOT,
    logger: { info() {}, warn() {}, error() {} },
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { Origin: origin },
  });
  try {
    const statusCode = await new Promise((resolve, reject) => {
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        resolve(response.statusCode);
      });
      socket.once('open', () => reject(new Error('Unauthenticated WebSocket unexpectedly opened.')));
      socket.once('error', reject);
    });
    assert.equal(statusCode, 401);
  } finally {
    socket.terminate();
    await server.shutdown();
  }
});

test('default multiplayer startup exposes a joinable Bot room with compatible Bot fields', {
  skip: wsModule ? false : 'ws dependency is not installed in this workspace',
}, async () => {
  const { WebSocket } = wsModule;
  const logger = { info() {}, warn() {}, error() {} };
  const server = await createGameServer({ root: PROJECT_ROOT, logger, botRoomEnabled: true });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const client = await connectClient(WebSocket, `ws://127.0.0.1:${port}/ws`, origin, {
    guestDisplayName: 'Bot Guest',
  });
  try {
    client.send({ type: 'enter_lobby' });
    const lobby = await client.next((message) => message.type === 'lobby_state');
    assert.equal(lobby.rooms.length, 1);
    assert.equal(lobby.rooms[0].botManaged, true);
    assert.equal(lobby.rooms[0].joinable, true);
    assert.equal(lobby.rooms[0].hostDisplayName, '赛博房主');

    const mark = client.mark();
    client.send({ type: 'join_room', roomCode: lobby.rooms[0].roomCode });
    const state = await client.next(
      (message) => message.type === 'room_state' && message.botManaged,
      mark,
    );
    assert.equal(state.members.find((member) => member.isBot).displayName, '赛博房主');
    assert.equal(state.members.find((member) => member.isBot).ready, true);
    const welcome = await client.next(
      (message) => message.type === 'room_chat' && message.isBot,
      mark,
    );
    assert.equal(welcome.botMessageKey, 'welcome');
    assert.match(welcome.content, /\/h/u);
  } finally {
    await client.close();
    await server.shutdown();
  }
});

test('a Bot-room ready timeout sends a reasoned kick and returns the blocker to the Lobby', {
  skip: wsModule ? false : 'ws dependency is not installed in this workspace',
}, async () => {
  const { WebSocket } = wsModule;
  const logger = { info() {}, warn() {}, error() {} };
  const server = await createGameServer({
    root: PROJECT_ROOT,
    logger,
    botRoomEnabled: true,
    maintenanceIntervalMs: 60_000,
  });
  let now = 0;
  server.roomManager.now = () => now;
  server.roomManager.setBotReadyTimeoutMs(1_000);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const url = `ws://127.0.0.1:${port}/ws`;
  let readyPlayer;
  let blocker;
  try {
    readyPlayer = await connectClient(WebSocket, url, origin, { guestDisplayName: 'Ready' });
    readyPlayer.send({ type: 'enter_lobby' });
    const lobby = await readyPlayer.next((message) => message.type === 'lobby_state');
    const roomCode = lobby.rooms.find((room) => room.botManaged).roomCode;
    readyPlayer.send({ type: 'join_room', roomCode });
    const readyWelcome = await readyPlayer.next(
      (message) => message.type === 'welcome' && message.session?.roomCode === roomCode,
    );
    await readyPlayer.next(
      (message) => message.type === 'room_state'
        && message.members.some((member) => member.participantId === readyWelcome.participantId),
    );

    blocker = await connectClient(WebSocket, url, origin, { guestDisplayName: 'Blocker' });
    blocker.send({ type: 'join_room', roomCode });
    const blockerWelcome = await blocker.next(
      (message) => message.type === 'welcome' && message.session?.roomCode === roomCode,
    );
    await blocker.next(
      (message) => message.type === 'room_state'
        && message.members.some((member) => member.participantId === blockerWelcome.participantId),
    );
    await readyPlayer.next(
      (message) => message.type === 'room_state'
        && message.members.some((member) => member.participantId === blockerWelcome.participantId),
    );

    readyPlayer.send({ type: 'set_ready', ready: true });
    await readyPlayer.next((message) => message.type === 'room_state'
      && message.members.find((member) => member.participantId === readyWelcome.participantId)?.ready);
    const readyMark = readyPlayer.mark();
    const blockerMark = blocker.mark();

    now = 1_000;
    server.roomManager.maintenance(now);
    assert.equal(server.roomManager.rooms.get(roomCode).members.has(blockerWelcome.participantId), true);

    now = 1_001;
    server.roomManager.maintenance(now);
    const kicked = await blocker.next((message) => message.type === 'kicked', blockerMark);
    const returnedLobby = await blocker.next((message) => message.type === 'lobby_state', blockerMark);
    const kickNotice = await readyPlayer.next((message) => (
      message.type === 'room_chat'
      && message.botMessageKey === 'readyTimeoutKicked'
    ), readyMark);
    const remainingRoom = await readyPlayer.next((message) => (
      message.type === 'room_state'
      && !message.members.some((member) => member.participantId === blockerWelcome.participantId)
    ), readyMark);
    assert.equal(kicked.reason, 'ready_timeout');
    assert.equal(kicked.timeoutSeconds, 1);
    assert.match(kicked.message, /unready for more than 1 seconds/u);
    assert.equal(returnedLobby.rooms.some((room) => room.roomCode === roomCode), true);
    assert.equal(kickNotice.isBot, true);
    assert.deepEqual(kickNotice.botMessageArgs, {
      displayName: 'Blocker',
      timeoutSeconds: 1,
    });
    assert.equal(blocker.messagesAfter(blockerMark).some((message) => (
      message.type === 'room_chat'
      && message.botMessageKey === 'readyTimeoutKicked'
    )), false);
    assert.equal(remainingRoom.members.some(
      (member) => member.participantId === blockerWelcome.participantId,
    ), false);
  } finally {
    await blocker?.close();
    await readyPlayer?.close();
    await server.shutdown();
  }
});

test('a silent Room connection is broadcast as reconnecting before it resumes', {
  skip: wsModule ? false : 'ws dependency is not installed in this workspace',
}, async () => {
  const { WebSocket } = wsModule;
  const logger = { info() {}, warn() {}, error() {} };
  const server = await createGameServer({
    root: PROJECT_ROOT,
    logger,
    webSocketOptions: { heartbeatIntervalMs: 20 },
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const url = `ws://127.0.0.1:${port}/ws`;
  let host;
  let guest;
  let resumedGuest;
  try {
    host = await connectClient(WebSocket, url, origin, { guestDisplayName: 'Host' });
    host.send({
      type: 'create_room',
      displayName: 'Host',
      roomName: 'Presence Test',
      roomType: 'public',
      maxPlayers: 4,
      trackId: 'harbor-loop',
      characterId: 'pip',
    });
    const hostWelcome = await host.next(message => message.type === 'welcome' && message.session);
    await host.next(message => message.type === 'room_state' && message.members.length === 1);

    guest = await connectClient(WebSocket, url, origin, { autoPong: false, guestDisplayName: 'Guest' });
    guest.send({
      type: 'join_room',
      roomCode: hostWelcome.roomCode,
      displayName: 'Guest',
      characterId: 'nova',
    });
    const guestWelcome = await guest.next(message => message.type === 'welcome' && message.session);
    await host.next(message => message.type === 'room_state' && message.members.length === 2);

    const disconnectMark = host.mark();
    const disconnectedRoom = await host.next(message => (
      message.type === 'room_state'
      && message.members.some(member => (
        member.participantId === guestWelcome.participantId && !member.connected
      ))
    ), disconnectMark);
    assert.equal(disconnectedRoom.members.length, 2);
    assert.equal(
      disconnectedRoom.members.find(member => member.participantId === guestWelcome.participantId)
        .presenceState,
      'reconnecting',
    );

    const resumeMark = host.mark();
    resumedGuest = await connectClient(WebSocket, url, origin, { headers: { Cookie: guest.cookie } });
    resumedGuest.send({
      type: 'resume',
      roomCode: hostWelcome.roomCode,
      participantId: guestWelcome.participantId,
      resumeToken: guestWelcome.resumeToken,
    });
    await resumedGuest.next(message => message.type === 'welcome' && message.session?.resumed);
    const reconnectedRoom = await host.next(message => (
      message.type === 'room_state'
      && message.members.some(member => (
        member.participantId === guestWelcome.participantId && member.connected
      ))
    ), resumeMark);
    assert.equal(reconnectedRoom.members.length, 2);
    assert.equal(
      reconnectedRoom.members.find(member => member.participantId === guestWelcome.participantId)
        .presenceState,
      'connected',
    );
  } finally {
    await resumedGuest?.close();
    await guest?.close();
    await host?.close();
    await server.shutdown();
  }
});

test('Room chat broadcasts authoritative identity and rejects server-side spam', {
  skip: wsModule ? false : 'ws dependency is not installed in this workspace',
}, async () => {
  const { WebSocket } = wsModule;
  const server = await createGameServer({
    root: PROJECT_ROOT,
    logger: { info() {}, warn() {}, error() {} },
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const url = `ws://127.0.0.1:${port}/ws`;
  let host;
  let guest;
  try {
    host = await connectClient(WebSocket, url, origin, { guestDisplayName: 'Trusted Host' });
    host.send({
      type: 'create_room',
      roomName: 'Chat Test',
      roomType: 'public',
      maxPlayers: 4,
      trackId: 'harbor-loop',
      characterId: 'pip',
    });
    const hostWelcome = await host.next(message => message.type === 'welcome' && message.session);
    await host.next(message => message.type === 'room_state' && message.members.length === 1);

    guest = await connectClient(WebSocket, url, origin, { guestDisplayName: 'Guest' });
    guest.send({
      type: 'join_room',
      roomCode: hostWelcome.roomCode,
      characterId: 'nova',
    });
    await guest.next(message => message.type === 'room_state' && message.members.length === 2);
    await host.next(message => message.type === 'room_state' && message.members.length === 2);

    const hostMark = host.mark();
    const guestMark = guest.mark();
    host.send({ type: 'send_chat', content: '  Hello racers!  ', displayName: 'Spoofed' });
    const hostChat = await host.next(message => message.type === 'room_chat', hostMark);
    const guestChat = await guest.next(message => message.type === 'room_chat', guestMark);
    assert.equal(hostChat.displayName, 'Trusted Host');
    assert.equal(hostChat.content, 'Hello racers!');
    assert.equal(typeof hostChat.sentAt, 'number');
    assert.deepEqual(guestChat, hostChat);

    const spamMark = host.mark();
    host.send({ type: 'send_chat', content: 'Too soon' });
    const error = await host.next(message => (
      message.type === 'error' && message.code === 'chat_rate_limited'
    ), spamMark);
    assert.equal(error.message, 'Chat messages must be at least 3 seconds apart.');
    assert.equal(
      host.messagesAfter(spamMark).some(message => (
        message.type === 'room_chat' && message.content === 'Too soon'
      )),
      false,
    );
  } finally {
    await guest?.close();
    await host?.close();
    await server.shutdown();
  }
});

class QuickRaceSimulation {
  constructor({ roster, laps }) {
    this.roster = roster;
    this.laps = laps;
    this.state = 'countdown';
    this.countdown = 0.02;
    this.elapsed = 0;
    this.updateCount = 0;
    this.controllers = roster.map(entry => entry.controllerKind);
    this.karts = roster.map((entry, index) => ({
      index,
      id: `kart${index}`,
      name: entry.displayName,
      character: { id: entry.characterId },
      controls: { throttle: 0, brake: 0, steer: 0, drift: false, lookBack: false },
      x: index,
      y: 0,
      z: 0,
      yaw: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      speed: 0,
      lap: 1,
      rank: index + 1,
      finished: false,
      finishTime: 0,
      bestLap: Infinity,
      lapTimes: [],
      events: [],
      clearEvents() { this.events.length = 0; },
    }));
    this.standings = this.karts.slice();
    this.track = { itemBoxes: [] };
    this.items = { projectiles: [], hazards: [], drainVfx: () => [] };
  }

  setController(index, kind) {
    this.controllers[index] = kind;
  }

  update(dt) {
    this.updateCount++;
    this.elapsed += dt;
    this.countdown = Math.max(0, this.countdown - dt);
    if (this.updateCount >= 2) this.state = 'racing';
    if (this.updateCount < 8) return;
    this.state = 'results';
    for (let index = 0; index < this.karts.length; index++) {
      const kart = this.karts[index];
      kart.finished = true;
      kart.rank = index + 1;
      kart.finishTime = 10 + index;
      kart.bestLap = 3 + index / 10;
      kart.lapTimes = [kart.bestLap];
    }
  }
}

test('game server subscribes to Lobby, creates and joins a room, and reports aggregate health', {
  skip: wsModule ? false : 'ws dependency is not installed in this workspace',
}, async () => {
  const { WebSocket } = wsModule;
  const logger = { info() {}, warn() {}, error() {} };
  const server = await createGameServer({ root: PROJECT_ROOT, logger, botRoomEnabled: false });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const url = `ws://127.0.0.1:${port}/ws`;
  let host;
  let guest;
  let resumedGuest;
  try {
    const packageMetadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    const metadata = await readJson(port, '/api/meta');
    assert.equal(metadata.statusCode, 200);
    assert.equal(metadata.headers['cache-control'], 'no-store');
    assert.deepEqual(metadata.body, { version: packageMetadata.version });

    host = await connectClient(WebSocket, url, origin, { guestDisplayName: 'Host' });
    assert.equal((await host.next(message => message.type === 'welcome')).session, null);
    host.send({ type: 'enter_lobby' });
    assert.deepEqual((await host.next(message => message.type === 'lobby_state')).rooms, []);
    host.send({
      type: 'create_room',
      displayName: 'Host',
      roomName: 'Host Raceway',
      roomType: 'public',
      botManaged: false,
      maxPlayers: 4,
      trackId: 'harbor-loop',
      characterId: 'pip',
    });
    const hostWelcome = await host.next(message => message.type === 'welcome' && message.session);
    const hostRoom = await host.next(message => message.type === 'room_state' && message.members.length === 1);
    assert.equal(hostRoom.self.participantId, hostWelcome.participantId);
    assert.equal(hostRoom.self.isHost, true);
    assert.equal(hostRoom.state, 'waiting');
    assert.equal(hostRoom.roomName, 'Host Raceway');
    assert.equal(hostRoom.roomType, 'public');
    assert.equal(hostRoom.maxPlayers, 4);
    assert.equal(hostRoom.settings.trackId, 'harbor-loop');

    const twoClientMark = host.mark();
    guest = await connectClient(WebSocket, url, origin, { guestDisplayName: 'Guest' });
    const twoClientStats = await host.next(
      message => message.type === 'server_stats' && message.onlineCount === 2,
      twoClientMark,
    );
    assert.equal(twoClientStats.onlineCount, 2);
    guest.send({ type: 'enter_lobby' });
    const guestLobby = await guest.next(message => message.type === 'lobby_state');
    assert.deepEqual(guestLobby.rooms[0], {
      roomCode: hostWelcome.roomCode,
      roomName: 'Host Raceway',
      roomType: 'public',
      botManaged: false,
      requiresPassword: false,
      playerCount: 1,
      maxPlayers: 4,
      hostDisplayName: 'Host',
      trackId: 'harbor-loop',
      status: 'waiting',
      joinable: true,
    });
    guest.send({
      type: 'join_room',
      roomCode: hostWelcome.roomCode,
      displayName: 'Guest',
      characterId: 'nova',
    });
    const guestWelcome = await guest.next(message => message.type === 'welcome' && message.session);
    const guestRoom = await guest.next(message => message.type === 'room_state' && message.members.length === 2);
    const updatedHostRoom = await host.next(message => message.type === 'room_state' && message.members.length === 2);
    assert.equal(guestWelcome.roomCode, hostWelcome.roomCode);
    assert.equal(guestRoom.self.isHost, false);
    assert.equal(updatedHostRoom.self.isHost, true);

    const oneClientMark = host.mark();
    const guestClosed = new Promise(resolve => guest.socket.once('close', resolve));
    guest.socket.terminate();
    await guestClosed;
    const disconnectedRoom = await host.next(message => (
      message.type === 'room_state'
      && message.members.some(member => member.participantId === guestWelcome.participantId && !member.connected)
    ));
    assert.equal(disconnectedRoom.members.length, 2);
    const oneClientStats = await host.next(
      message => message.type === 'server_stats' && message.onlineCount === 1,
      oneClientMark,
    );
    assert.equal(oneClientStats.onlineCount, 1);

    const resumeMark = host.mark();
    resumedGuest = await connectClient(WebSocket, url, origin, { headers: { Cookie: guest.cookie } });
    resumedGuest.send({
      type: 'resume',
      code: guestWelcome.roomCode,
      participantId: guestWelcome.participantId,
      resumeToken: guestWelcome.resumeToken,
    });
    const resumedWelcome = await resumedGuest.next(message => message.type === 'welcome' && message.session);
    const resumedRoom = await resumedGuest.next(message => message.type === 'room_state' && message.self);
    assert.equal(resumedWelcome.resumed, true);
    assert.equal(resumedRoom.self.participantId, guestWelcome.participantId);
    assert.equal(resumedRoom.self.connected, true);
    const reconnectedRoom = await host.next(message => (
      message.type === 'room_state'
      && message.members.some(member => (
        member.participantId === guestWelcome.participantId && member.connected
      ))
    ), resumeMark);
    assert.equal(reconnectedRoom.members.length, 2);

    const leaveMark = resumedGuest.mark();
    resumedGuest.send({ type: 'leave_room' });
    const lobbyAfterLeave = await resumedGuest.next(
      message => message.type === 'lobby_state', leaveMark,
    );
    assert.equal(lobbyAfterLeave.rooms[0].playerCount, 1);
    assert.equal(resumedGuest.messagesAfter(leaveMark)[0].type, 'lobby_state');
    assert.equal(
      resumedGuest.messagesAfter(leaveMark).some(message => message.type === 'room_state'),
      false,
    );

    const health = await readJson(port, '/healthz');
    assert.equal(health.statusCode, 200);
    assert.equal(health.body.rooms, 1);
    assert.equal(health.body.connections, 2);
    assert.equal(Object.hasOwn(health.body, 'roomCode'), false);
  } finally {
    await resumedGuest?.close();
    await guest?.close();
    await host?.close();
    await server.shutdown();
  }
});

test('a host can kick a guest back to the Lobby with an explicit notification', {
  skip: wsModule ? false : 'ws dependency is not installed in this workspace',
}, async () => {
  const { WebSocket } = wsModule;
  const logger = { info() {}, warn() {}, error() {} };
  const server = await createGameServer({ root: PROJECT_ROOT, logger, botRoomEnabled: false });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const url = `ws://127.0.0.1:${port}/ws`;
  let host;
  let guest;
  try {
    host = await connectClient(WebSocket, url, origin, { guestDisplayName: 'Host' });
    host.send({
      type: 'create_room', displayName: 'Host', characterId: 'pip',
      roomName: 'Kick Test', roomType: 'public', maxPlayers: 4,
    });
    const hostWelcome = await host.next(message => message.type === 'welcome' && message.session);
    await host.next(message => message.type === 'room_state' && message.members.length === 1);

    guest = await connectClient(WebSocket, url, origin, { guestDisplayName: 'Guest' });
    guest.send({
      type: 'join_room', roomCode: hostWelcome.roomCode,
      displayName: 'Guest', characterId: 'nova',
    });
    const guestWelcome = await guest.next(message => message.type === 'welcome' && message.session);
    await guest.next(message => message.type === 'room_state' && message.members.length === 2);
    await host.next(message => message.type === 'room_state' && message.members.length === 2);

    const hostMark = host.mark();
    const guestMark = guest.mark();
    host.send({ type: 'kick_player', participantId: guestWelcome.participantId });

    const kicked = await guest.next(message => message.type === 'kicked', guestMark);
    const lobby = await guest.next(message => message.type === 'lobby_state', guestMark);
    const kickNotice = await host.next(message => (
      message.type === 'room_chat'
      && message.systemMessageKey === 'playerKickedByHost'
    ), hostMark);
    const hostRoom = await host.next(message => (
      message.type === 'room_state' && message.members.length === 1
    ), hostMark);
    assert.equal(kicked.roomCode, hostWelcome.roomCode);
    assert.equal(kicked.reason, 'host');
    assert.equal(kicked.message, 'You were removed from the room by the host.');
    assert.equal(guest.messagesAfter(guestMark)[0].type, 'kicked');
    assert.equal(kickNotice.system, true);
    assert.deepEqual(kickNotice.systemMessageArgs, { displayName: 'Guest' });
    assert.equal(guest.messagesAfter(guestMark).some(message => (
      message.type === 'room_chat'
      && message.systemMessageKey === 'playerKickedByHost'
    )), false);
    assert.equal(lobby.rooms[0].playerCount, 1);
    assert.deepEqual(hostRoom.members.map(member => member.participantId), [hostWelcome.participantId]);
  } finally {
    await guest?.close();
    await host?.close();
    await server.shutdown();
  }
});

test('quick match stays subscribed after no-match and can join a later public room with a duplicate name', {
  skip: wsModule ? false : 'ws dependency is not installed in this workspace',
}, async () => {
  const { WebSocket } = wsModule;
  const logger = { info() {}, warn() {}, error() {} };
  const server = await createGameServer({ root: PROJECT_ROOT, logger, botRoomEnabled: false });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const url = `ws://127.0.0.1:${port}/ws`;
  let browser;
  let host;
  try {
    browser = await connectClient(WebSocket, url, origin, { guestDisplayName: 'Same Name' });
    browser.send({ type: 'enter_lobby' });
    await browser.next(message => message.type === 'lobby_state');
    browser.send({ type: 'quick_match', displayName: 'Same Name' });
    const noMatch = await browser.next(message => message.type === 'error');
    assert.equal(noMatch.code, 'no_matching_room');

    host = await connectClient(WebSocket, url, origin, { guestDisplayName: 'Same Name' });
    host.send({
      type: 'create_room', displayName: 'Same Name', roomName: 'Open Sprint',
      roomType: 'public', maxPlayers: 2, characterId: 'pip',
    });
    const hostWelcome = await host.next(message => message.type === 'welcome' && message.session);
    const listed = await browser.next(message => (
      message.type === 'lobby_state'
      && message.rooms.some(room => room.roomCode === hostWelcome.roomCode)
    ));
    assert.equal(listed.rooms[0].joinable, true);

    browser.send({ type: 'quick_match', displayName: 'Same Name' });
    const matchedWelcome = await browser.next(message => message.type === 'welcome' && message.session);
    const matchedRoom = await browser.next(message => (
      message.type === 'room_state' && message.members.length === 2
    ));
    assert.equal(matchedWelcome.roomCode, hostWelcome.roomCode);
    assert.deepEqual(matchedRoom.members.map(member => member.displayName), ['Same Name', 'Same Name']);
    assert.equal(new Set(matchedRoom.members.map(member => member.participantId)).size, 2);
  } finally {
    await browser?.close();
    await host?.close();
    await server.shutdown();
  }
});

test('WebSocket message limiting allows its burst budget and closes sustained excess traffic', {
  skip: wsModule ? false : 'ws dependency is not installed in this workspace',
}, async () => {
  const { WebSocket } = wsModule;
  const logger = { info() {}, warn() {}, error() {} };
  const server = await createGameServer({
    root: PROJECT_ROOT,
    logger,
    webSocketOptions: { messageRatePerSecond: 0, messageBurst: 5 },
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const url = `ws://127.0.0.1:${port}/ws`;
  let client;
  try {
    client = await connectClient(WebSocket, url, origin);
    for (let index = 0; index < 5; index++) client.send({ type: 'ping', clientTime: index });
    const fifthPong = await client.next(message => message.type === 'pong' && message.clientTime === 4);
    assert.equal(fifthPong.clientTime, 4);

    const closed = new Promise(resolve => client.socket.once('close', (code, reason) => resolve({
      code,
      reason: reason.toString(),
    })));
    client.send({ type: 'ping', clientTime: 5 });
    const error = await client.next(message => message.type === 'error' && message.code === 'rate_limited');
    assert.equal(error.message, 'Message rate limit exceeded.');
    assert.deepEqual(await closed, { code: 1008, reason: 'Rate limit exceeded' });
  } finally {
    await client?.close();
    await server.shutdown();
  }
});

test('race inputs use a separate burst budget from Lobby and Room commands', {
  skip: wsModule ? false : 'ws dependency is not installed in this workspace',
}, async () => {
  const { WebSocket } = wsModule;
  const server = await createGameServer({
    root: PROJECT_ROOT,
    logger: { info() {}, warn() {}, error() {} },
    webSocketOptions: {
      messageRatePerSecond: 0,
      messageBurst: 1,
      inputRatePerSecond: 0,
      inputBurst: 3,
    },
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const url = `ws://127.0.0.1:${port}/ws`;
  let client;
  try {
    client = await connectClient(WebSocket, url, origin);
    for (let seq = 1; seq <= 3; seq++) {
      client.socket.send(encodeInputPacket({
        wireRaceId: 1,
        seq,
        useItemSeq: 0,
        throttle: 1,
        brake: 0,
        steer: 0,
        drift: false,
        lookBack: false,
      }));
    }
    client.send({ type: 'ping', clientTime: 7 });
    const pong = await client.next(message => message.type === 'pong' && message.clientTime === 7);
    assert.equal(pong.clientTime, 7);

    const mark = client.mark();
    const closed = new Promise(resolve => client.socket.once('close', (code, reason) => resolve({
      code,
      reason: reason.toString(),
    })));
    client.socket.send(encodeInputPacket({
      wireRaceId: 1,
      seq: 4,
      useItemSeq: 0,
      throttle: 1,
      brake: 0,
      steer: 0,
      drift: false,
      lookBack: false,
    }));
    const error = await client.next(
      message => message.type === 'error' && message.code === 'rate_limited',
      mark,
    );
    assert.equal(error.message, 'Message rate limit exceeded.');
    assert.deepEqual(await closed, { code: 1008, reason: 'Rate limit exceeded' });
    assert.equal(server.runtimeMetrics.snapshot().websocket.inputRateLimited, 1);
    assert.equal(server.runtimeMetrics.snapshot().websocket.messageRateLimited, 0);
  } finally {
    await client?.close();
    await server.shutdown();
  }
});

test('a protocol v3 client receives a terminal update error and closes with 4006', {
  skip: wsModule ? false : 'ws dependency is not installed in this workspace',
}, async () => {
  const { WebSocket } = wsModule;
  const server = await createGameServer({
    root: PROJECT_ROOT,
    logger: { info() {}, warn() {}, error() {} },
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const cookie = await createGuestCookie(origin, 'Legacy Driver');
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { Origin: origin, Cookie: cookie },
  });
  try {
    const terminal = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for v3 rejection')), 2_000);
      socket.on('message', (data, isBinary) => {
        if (isBinary) return;
        const message = JSON.parse(data.toString('utf8'));
        if (message.code !== 'client_update_required') return;
        clearTimeout(timer);
        resolve(message);
      });
    });
    const closed = new Promise(resolve => socket.once('close', (code, reason) => resolve({
      code,
      reason: reason.toString(),
    })));
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    socket.send(JSON.stringify({ v: 3, type: 'enter_lobby' }));
    assert.deepEqual(await terminal, {
      v: 3,
      type: 'error',
      code: 'client_update_required',
      message: 'The game was updated. Refresh the page to continue.',
    });
    assert.deepEqual(await closed, {
      code: CLIENT_UPDATE_CLOSE_CODE,
      reason: 'Client update required',
    });
    assert.equal(server.runtimeMetrics.snapshot().codec.v3Rejected, 1);
  } finally {
    if (socket.readyState !== WebSocket.CLOSED) socket.close();
    await server.shutdown();
  }
});

test('two WebSocket clients can share a Racer with distinct loadouts through results', {
  skip: wsModule ? false : 'ws dependency is not installed in this workspace',
}, async () => {
  const { WebSocket } = wsModule;
  const logger = { info() {}, warn() {}, error() {} };
  let snapshotStringifies = 0;
  const server = await createGameServer({
    root: PROJECT_ROOT,
    logger,
    roomManagerOptions: {
      raceFactory: async args => new QuickRaceSimulation(args),
    },
    webSocketOptions: {
      stringify(value) {
        if (value?.type === 'snapshot') snapshotStringifies++;
        return JSON.stringify(value);
      },
    },
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const url = `ws://127.0.0.1:${port}/ws`;
  let host;
  let guest;
  try {
    host = await connectClient(WebSocket, url, origin, { guestDisplayName: 'Host' });
    host.send({
      type: 'create_room', displayName: 'Host', characterId: 'kit',
      paintId: 'turbo-blue', avatarId: 'cat',
      roomName: 'Race Night', roomType: 'public', maxPlayers: 8,
    });
    const hostWelcome = await host.next(message => message.type === 'welcome' && message.session);

    guest = await connectClient(WebSocket, url, origin, { guestDisplayName: 'Guest' });
    guest.send({
      type: 'join_room',
      roomCode: hostWelcome.roomCode,
      displayName: 'Guest',
      characterId: 'kit',
      paintId: 'sunset-pop',
      avatarId: 'fox',
    });
    const guestWelcome = await guest.next(message => message.type === 'welcome' && message.session);

    const hostLoadoutMark = host.mark();
    const guestLoadoutMark = guest.mark();
    host.send({
      type: 'set_loadout',
      characterId: 'kit',
      paintId: 'pearl-flash',
      avatarId: 'panda',
    });
    const hostLoadoutRoom = await host.next(message => (
      message.type === 'room_state'
      && message.members.some(member => member.participantId === hostWelcome.participantId
        && member.paintId === 'pearl-flash'
        && member.avatarId === 'panda')
    ), hostLoadoutMark);
    const guestLoadoutRoom = await guest.next(message => (
      message.type === 'room_state'
      && message.members.some(member => member.participantId === hostWelcome.participantId
        && member.paintId === 'pearl-flash'
        && member.avatarId === 'panda')
    ), guestLoadoutMark);
    assert.deepEqual(
      {
        characterId: hostLoadoutRoom.self.characterId,
        paintId: hostLoadoutRoom.self.paintId,
        avatarId: hostLoadoutRoom.self.avatarId,
      },
      { characterId: 'kit', paintId: 'pearl-flash', avatarId: 'panda' },
    );
    assert.equal(
      guestLoadoutRoom.members.find(member => member.participantId === guestWelcome.participantId)
        ?.paintId,
      'sunset-pop',
    );

    host.send({ type: 'set_room', autoFillAi: true });
    await host.next(message => message.type === 'room_state' && message.settings.autoFillAi === true);

    host.send({ type: 'set_ready', ready: true });
    await host.next(message => (
      message.type === 'room_state'
      && message.members.find(member => member.participantId === hostWelcome.participantId)?.ready
    ));
    guest.send({ type: 'set_ready', ready: true });
    await host.next(message => message.type === 'room_state' && message.canStart === true);

    host.send({ type: 'start_race' });
    const hostPrepare = await host.next(message => message.type === 'prepare_race');
    const guestPrepare = await guest.next(message => message.type === 'prepare_race');
    assert.equal(hostPrepare.raceId, guestPrepare.raceId);
    assert.equal(hostPrepare.wireRaceId, guestPrepare.wireRaceId);
    assert.equal(hostPrepare.wireRaceId > 0, true);
    assert.equal(hostPrepare.roster.length, 8);
    const humanRoster = hostPrepare.roster.filter(entry => entry.controllerKind === 'human');
    const aiRoster = hostPrepare.roster
      .filter(entry => entry.controllerKind === 'ai')
      .sort((a, b) => a.aiPlayerNumber - b.aiPlayerNumber);
    assert.deepEqual(
      aiRoster.map(({ displayName, aiPlayerNumber }) => ({ displayName, aiPlayerNumber })),
      Array.from({ length: 6 }, (_, index) => ({
        displayName: `AI player ${index + 1}`,
        aiPlayerNumber: index + 1,
      })),
    );
    assert.deepEqual(humanRoster.map(entry => entry.characterId), ['kit', 'kit']);
    assert.deepEqual(
      humanRoster.map(({ participantId, paintId, avatarId }) => ({
        participantId, paintId, avatarId,
      })).sort((a, b) => a.participantId.localeCompare(b.participantId)),
      [
        { participantId: hostWelcome.participantId, paintId: 'pearl-flash', avatarId: 'panda' },
        { participantId: guestWelcome.participantId, paintId: 'sunset-pop', avatarId: 'fox' },
      ].sort((a, b) => a.participantId.localeCompare(b.participantId)),
    );

    host.send({ type: 'race_loaded', raceId: hostPrepare.raceId });
    guest.send({ type: 'race_loaded', raceId: guestPrepare.raceId });
    const hostLoadedAck = await host.next(message => message.type === 'race_loaded_ack');
    const guestLoadedAck = await guest.next(message => message.type === 'race_loaded_ack');
    assert.equal(hostLoadedAck.raceId, hostPrepare.raceId);
    assert.equal(guestLoadedAck.raceId, guestPrepare.raceId);
    assert.equal(hostLoadedAck.late, false);
    const hostSnapshot = await host.next(message => message.type === 'snapshot');
    const guestSnapshot = await guest.next(message => message.type === 'snapshot');
    assert.equal(hostSnapshot.raceId, hostPrepare.raceId);
    assert.equal(hostSnapshot.tick, guestSnapshot.tick);
    assert.equal(hostSnapshot.karts.length, 8);
    assert.equal(Array.isArray(hostSnapshot.karts[0]), false);
    assert.equal(Array.isArray(hostSnapshot.acks), true);
    assert.equal(hostSnapshot.acks.length, 2);
    assert.equal(Object.hasOwn(hostSnapshot, 'standings'), false);
    assert.equal(hostSnapshot.state, 'racing');

    const hostResults = await host.next(message => message.type === 'race_results');
    const guestResults = await guest.next(message => message.type === 'race_results');
    assert.equal(hostResults.raceId, hostPrepare.raceId);
    assert.deepEqual(hostResults.results, guestResults.results);
    assert.equal(hostResults.results.length, 8);
    const snapshotTicks = new Set([
      ...host.messagesAfter().filter(message => message.type === 'snapshot'),
      ...guest.messagesAfter().filter(message => message.type === 'snapshot'),
    ].map(message => message.tick));
    assert.equal(snapshotStringifies, 0);
    assert.equal(server.runtimeMetrics.snapshot().codec.snapshotEncoded, snapshotTicks.size);
    assert.deepEqual(
      hostResults.results
        .filter(result => result.participantId === hostWelcome.participantId
          || result.participantId === guestWelcome.participantId)
        .map(({ participantId, characterId, paintId, avatarId }) => ({
          participantId, characterId, paintId, avatarId,
        }))
        .sort((a, b) => a.participantId.localeCompare(b.participantId)),
      [
        {
          participantId: hostWelcome.participantId,
          characterId: 'kit',
          paintId: 'pearl-flash',
          avatarId: 'panda',
        },
        {
          participantId: guestWelcome.participantId,
          characterId: 'kit',
          paintId: 'sunset-pop',
          avatarId: 'fox',
        },
      ].sort((a, b) => a.participantId.localeCompare(b.participantId)),
    );

    const hostMark = host.mark();
    const guestMark = guest.mark();
    host.send({ type: 'return_room' });
    const hostWaiting = await host.next(message => (
      message.type === 'room_state'
      && message.state === 'results'
      && message.members.find(member => member.participantId === hostWelcome.participantId)?.postRaceState === 'room'
    ), hostMark);
    const guestWaiting = await guest.next(message => (
      message.type === 'room_state'
      && message.state === 'results'
      && message.members.find(member => member.participantId === hostWelcome.participantId)?.postRaceState === 'room'
    ), guestMark);
    assert.equal(
      hostWaiting.members.find(member => member.participantId === guestWelcome.participantId)?.activityState,
      'in_game',
    );
    assert.equal(guestWaiting.state, 'results');

    const finalHostMark = host.mark();
    const finalGuestMark = guest.mark();
    guest.send({ type: 'return_room' });
    const hostLobby = await host.next(message => (
      message.type === 'room_state' && message.state === 'waiting' && message.raceId === null
    ), finalHostMark);
    const guestLobby = await guest.next(message => (
      message.type === 'room_state' && message.state === 'waiting' && message.raceId === null
    ), finalGuestMark);
    assert.equal(hostLobby.members.every(member => member.ready === false), true);
    assert.equal(guestLobby.members.length, 2);
  } finally {
    await guest?.close();
    await host?.close();
    await server.shutdown();
  }
});
