'use strict';
/** Prueba de la colección (equipo + PC), sets y cambios pendientes hacia el juego, sin Minecraft. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const {createServer} = require('../src/server');
const {bridgePost} = require('./fake-bridge');

const SECRET = 'test-secret-0123456789';
const U = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PLAYER = U(999);
const team = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'team-a.json'), 'utf8')).team;
const mons = [
	{...team[0], uuid: U(1), loc: {type: 'party', slot: 0}, learnable: ['flowertrick', 'knockoff', 'uturn', 'playrough', 'suckerpunch', 'quickattack']},
	{...team[1], uuid: U(2), loc: {type: 'party', slot: 1}, learnable: []},
	{...team[2], uuid: U(3), loc: {type: 'pc', box: 0, slot: 4}, learnable: []},
	{...team[0], uuid: U(4), loc: {type: 'pc', box: 2, slot: 0}, fainted: true, learnable: []},
];
const wait = ms => new Promise(r => setTimeout(r, ms));

async function main() {
	const dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-')), 'store.json');
	const {server} = createServer({bridgeSecret: SECRET, dataFile, turnTimeoutMs: 0});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${server.address().port}`;
	const r = await fetch(base + '/api/link/start', {method: 'POST'});
	const cookie = r.headers.get('set-cookie').split(';')[0];
	const {code} = await r.json();
	assert.strictEqual((await bridgePost(base, SECRET, '/bridge/link', {uuid: PLAYER, name: 'Steve', code})).status, 200);

	const snap = await bridgePost(base, SECRET, '/bridge/snapshot', {uuid: PLAYER, name: 'Steve', storageHash: 'h1', pokemon: mons});
	assert.strictEqual(snap.body.accepted, 2, JSON.stringify(snap.body));
	// Una instantánea vacía (p. ej. al desconectarse) no borra nada.
	const empty = await bridgePost(base, SECRET, '/bridge/snapshot', {uuid: PLAYER, name: 'Steve', storageHash: 'h0', pokemon: []});
	assert.ok(empty.body.ignored);
	let me = (await fetch(base + '/api/me', {headers: {cookie}}).then(r => r.json())).player;
	assert.strictEqual(me.pokemon.length, 4);
	assert.ok(me.canEdit);
	assert.strictEqual(me.moveNames.suckerpunch, 'Sucker Punch');

	const ws = new WebSocket(base.replace('http', 'ws') + '/ws', {headers: {cookie}});
	const msgs = [];
	ws.on('message', raw => msgs.push(JSON.parse(raw)));
	await new Promise(r => ws.on('open', r));
	const sendWait = async m => { msgs.length = 0; ws.send(JSON.stringify(m)); await wait(150); return msgs; };
	const notice = list => list.filter(m => m.type === 'notice').map(m => m.text).join(' | ');

	// Movimiento que no puede aprender -> rechazado.
	assert.match(notice(await sendWait({type: 'savePlan', party: [U(1)], moves: {[U(1)]: ['hyperbeam']}})), /no puede aprender/);
	// Pokémon que no es suyo -> rechazado.
	assert.match(notice(await sendWait({type: 'savePlan', party: [U(77)]})), /ya no está/);
	// Más de 6 -> rechazado.
	assert.match(notice(await sendWait({type: 'savePlan', party: [U(1), U(2), U(3), U(4), U(1), U(2), U(3)]})), /entre 1 y 6/);
	// Sin cambios -> rechazado.
	assert.match(notice(await sendWait({type: 'savePlan', party: [U(1), U(2)]})), /No hay cambios/);

	// Plan válido: U3 entra, U2 al PC, U1 cambia un movimiento.
	await sendWait({type: 'savePlan', party: [U(3), U(1)], moves: {[U(1)]: ['flowertrick', 'knockoff', 'uturn', 'suckerpunch']}});
	me = msgs.find(m => m.type === 'me').player;
	assert.ok(me.pending);
	assert.strictEqual(me.pending.baseHash, 'h1');
	assert.deepStrictEqual(me.pending.party, [U(3), U(1)]);
	const pend = await bridgePost(base, SECRET, '/bridge/pending', {uuids: [PLAYER, U(5)]});
	assert.strictEqual(pend.body.plans[PLAYER].id, me.pending.id);
	assert.ok(!pend.body.plans[U(5)]);

	// Sets.
	await sendWait({type: 'saveSet', name: 'Lluvia', members: [U(2), U(4)]});
	me = msgs.find(m => m.type === 'me').player;
	assert.strictEqual(me.sets.length, 1);
	assert.match(notice(await sendWait({type: 'saveSet', name: 'Malo', members: [U(88)]})), /ya no está/);
	await sendWait({type: 'deploySet', setId: me.sets[0].id});
	me = msgs.find(m => m.type === 'me').player;
	assert.deepStrictEqual(me.pending.party, [U(2), U(4)]);

	// Aviso de un plan viejo -> se ignora; el actual -> se limpia.
	assert.ok((await bridgePost(base, SECRET, '/bridge/applied', {uuid: PLAYER, planId: 'viejo', ok: true})).body.stale);
	msgs.length = 0;
	await bridgePost(base, SECRET, '/bridge/applied', {uuid: PLAYER, planId: me.pending.id, ok: false, error: 'tu colección cambió'});
	await wait(150);
	me = msgs.find(m => m.type === 'me').player;
	assert.strictEqual(me.pending, null);
	assert.strictEqual(me.lastResult.ok, false);
	assert.match(notice(msgs), /rechazó/);

	// --- Casos de carrera y de propiedad ---
	// Otro jugador con sus propios Pokémon: no se pueden usar los suyos.
	const OTHER = U(998);
	await bridgePost(base, SECRET, '/bridge/snapshot', {uuid: OTHER, name: 'Alex', storageHash: 'z1', pokemon: [{...team[0], uuid: U(50), loc: {type: 'party', slot: 0}}]});
	assert.match(notice(await sendWait({type: 'savePlan', party: [U(1), U(50)]})), /ya no está/);
	assert.match(notice(await sendWait({type: 'saveSet', name: 'Robado', members: [U(50)]})), /ya no está/);

	// Dos pestañas: la última que guarda manda, y las dos ven el mismo pendiente.
	const ws2 = new WebSocket(base.replace('http', 'ws') + '/ws', {headers: {cookie}});
	const msgs2 = [];
	ws2.on('message', raw => msgs2.push(JSON.parse(raw)));
	await new Promise(r => ws2.on('open', r));
	await sendWait({type: 'savePlan', party: [U(2), U(1)]});
	const firstId = msgs.find(m => m.type === 'me').player.pending.id;
	msgs2.length = 0;
	ws2.send(JSON.stringify({type: 'savePlan', party: [U(3)]}));
	await wait(150);
	const second = msgs2.find(m => m.type === 'me').player.pending;
	assert.notStrictEqual(second.id, firstId);
	assert.strictEqual(msgs.filter(m => m.type === 'me').at(-1).player.pending.id, second.id);
	// El mod informa del plan viejo: se ignora y el nuevo sigue pendiente.
	assert.ok((await bridgePost(base, SECRET, '/bridge/applied', {uuid: PLAYER, planId: firstId, ok: true})).body.stale);
	assert.strictEqual((await bridgePost(base, SECRET, '/bridge/pending', {uuids: [PLAYER]})).body.plans[PLAYER].id, second.id);

	// Ocupado (combate, intercambio, Pokémon fuera): sigue pendiente y la web lo muestra.
	msgs.length = 0;
	await bridgePost(base, SECRET, '/bridge/applied', {uuid: PLAYER, planId: second.id, busy: 'estás en un combate'});
	await wait(150);
	me = msgs.find(m => m.type === 'me').player;
	assert.strictEqual(me.pending.id, second.id);
	assert.strictEqual(me.pending.waiting, 'estás en un combate');

	// La colección cambia en el juego (captura/intercambio): el pendiente se anula solo.
	msgs.length = 0;
	await bridgePost(base, SECRET, '/bridge/snapshot', {uuid: PLAYER, name: 'Steve', storageHash: 'h2', pokemon: [...mons, {...team[1], uuid: U(5), loc: {type: 'pc', box: 0, slot: 0}}]});
	await wait(150);
	me = msgs.find(m => m.type === 'me').player;
	assert.strictEqual(me.pending, null);
	assert.match(me.lastResult.error, /cambió en el juego/);
	assert.strictEqual(me.pokemon.length, 5);
	// Una instantánea con la misma huella (solo cambió la vida, el nivel...) no anula un pendiente.
	await sendWait({type: 'savePlan', party: [U(5)]});
	const keep = msgs.find(m => m.type === 'me').player.pending;
	assert.strictEqual(keep.baseHash, 'h2');
	await bridgePost(base, SECRET, '/bridge/snapshot', {uuid: PLAYER, name: 'Steve', storageHash: 'h2', pokemon: mons.concat([{...team[1], uuid: U(5), level: 60, loc: {type: 'pc', box: 0, slot: 0}}])});
	assert.strictEqual((await bridgePost(base, SECRET, '/bridge/pending', {uuids: [PLAYER]})).body.plans[PLAYER].id, keep.id);
	// Uuids repetidos en una instantánea: se cuentan una sola vez.
	await bridgePost(base, SECRET, '/bridge/snapshot', {uuid: PLAYER, name: 'Steve', storageHash: 'h2', pokemon: mons.concat([mons[0]])});
	assert.strictEqual((await fetch(base + '/api/me', {headers: {cookie}}).then(r => r.json())).player.pokemon.length, 4);
	ws2.close();

	await sendWait({type: 'deleteSet', setId: me.sets[0].id});
	assert.strictEqual(msgs.find(m => m.type === 'me').player.sets.length, 0);

	ws.close(); server.close();
	console.log('OK colección: instantánea completa, vacía ignorada, validación de planes, sets y avisos del mod');
	process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
