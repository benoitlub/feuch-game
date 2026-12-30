import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

// Run the real Durable Object message handler without Cloudflare or Octopus.
const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
const code = stripTypeScriptTypes(source
  .replace("import { DurableObject } from 'cloudflare:workers';", '')
  .replace("import { Hono } from 'hono';", '')
  .replace('export default app;', '')
  .replace('export class GameRoom', 'class GameRoom'));
class DurableObject { constructor(ctx) { this.ctx = ctx; } }
class Hono { get() {} post() {} }
const GameRoom = new Function('DurableObject', 'Hono', code + '\nreturn GameRoom;')(DurableObject, Hono);

async function fixture() {
  const values = new Map();
  let ready;
  const room = new GameRoom({
    storage: {
      get: async key => values.get(key),
      put: async (key, value) => values.set(key, structuredClone(value))
    },
    blockConcurrencyWhile(fn) { ready = fn(); },
    getWebSockets: () => []
  }, {});
  await ready;
  const join = async name => {
    const ws = {
      messages: [],
      send(raw) { this.messages.push(JSON.parse(raw)); },
      serializeAttachment(id) { this.id = id; }
    };
    await room.webSocketMessage(ws, JSON.stringify({ type: 'join', name }));
    return ws;
  };
  const msg = (ws, type) => room.webSocketMessage(ws, JSON.stringify({ type }));
  const state = () => values.get('game');
  return { room, join, msg, state };
}

test('the sixth player cannot block a ready five-player lobby', async () => {
  const f = await fixture();
  const players = [];
  for (let i = 1; i <= 5; i++) players.push(await f.join('P' + i));
  const sixth = await f.join('P6');
  assert.equal(sixth.id, undefined);
  assert.equal(sixth.messages.at(-1).type, 'error');
  assert.equal(f.state().players.length, 5);
  for (const ws of players) await f.msg(ws, 'ready');
  await f.msg(players[0], 'start');
  assert.equal(f.state().phase, 'night');
});

test('a disconnected lobby player frees a seat; host is reassigned', async () => {
  const f = await fixture();
  const host = await f.join('H');
  const next = await f.join('P2');
  await f.join('P3');
  await f.room.webSocketClose(host);
  assert.equal(f.state().players.length, 2);
  assert.equal(f.state().hostId, next.id);
  assert.equal(next.messages.at(-1).hostId, next.id);
  await f.room.webSocketError(next);
  assert.equal(f.state().players.length, 1);
  assert.equal(f.state().hostId, f.state().players[0].id);
  const replacement = await f.join('Nouveau');
  assert(replacement.id);
  assert.equal(f.state().players.length, 2);
});

test('disconnecting after roles are assigned preserves the game state', async () => {
  const f = await fixture();
  const players = [];
  for (let i = 1; i <= 3; i++) players.push(await f.join('P' + i));
  for (const ws of players) await f.msg(ws, 'ready');
  await f.msg(players[0], 'start');
  const snapshot = structuredClone(f.state());
  await f.room.webSocketClose(players[1]);
  assert.deepEqual(f.state(), snapshot);
});
