'use strict';
/** Prueba de los modos de combate: individual, dobles, parejas 2 vs 2 y 2 vs 1 (con el solitario en dos plazas). */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const {createServer} = require('../src/server');
const {bridgePost} = require('./fake-bridge');

const SECRET = 'test-secret-0123456789';
const load = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', f), 'utf8')).team;
const teams = [load('team-a.json'), load('team-b.json')];
const wait = ms => new Promise(r => setTimeout(r, ms));
const U = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function main() {
	const dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-')), 'store.json');
	const {server} = createServer({bridgeSecret: SECRET, dataFile, turnTimeoutMs: 0});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${server.address().port}`;

	const people = [];
	for (let i = 0; i < 4; i++) {
		const r = await fetch(base + '/api/link/start', {method: 'POST'});
		const cookie = r.headers.get('set-cookie').split(';')[0];
		const {code} = await r.json();
		const name = ['Ana', 'Bea', 'Carlos', 'Dani'][i];
		await bridgePost(base, SECRET, '/bridge/link', {uuid: U(i + 1), name, code});
		await bridgePost(base, SECRET, '/bridge/snapshot', {uuid: U(i + 1), name, party: teams[i % 2]});
		const ws = new WebSocket(base.replace('http', 'ws') + '/ws', {headers: {cookie}});
		const p = {uuid: U(i + 1), name, ws, msgs: [], ends: [], starts: [], forfeitNext: false};
		ws.on('message', raw => {
			const m = JSON.parse(raw);
			p.msgs.push(m);
			if (m.type === 'challenged' && !p.decline) ws.send(JSON.stringify({type: 'accept', challengeId: m.challengeId}));
			if (m.type === 'challenged' && p.decline) ws.send(JSON.stringify({type: 'decline', challengeId: m.challengeId}));
			if (m.type === 'battleStart') p.starts.push(m);
			if (m.type === 'request' && !m.request.wait) {
				if (p.forfeitNext) { p.forfeitNext = false; ws.send(JSON.stringify({type: 'forfeit', battleId: m.battleId})); return; }
				ws.send(JSON.stringify({type: 'choose', battleId: m.battleId, slot: m.slot, choice: 'default'}));
			}
			if (m.type === 'battleEnd') p.ends.push(m.winner);
		});
		await new Promise(r => ws.on('open', r));
		people.push(p);
	}
	const [A, B, C, D] = people;
	const until = async (cond, ms = 30000) => { const t = Date.now(); while (!cond() && Date.now() - t < ms) await wait(50); assert.ok(cond(), 'tiempo agotado'); };
	const challenge = (who, m) => who.ws.send(JSON.stringify({type: 'challenge', ...m}));
	const notices = p => p.msgs.filter(m => m.type === 'notice').map(m => m.text).join(' | ');

	// Validaciones.
	challenge(A, {mode: 'multi', allies: [B.uuid], foes: [C.uuid]});
	await wait(150);
	assert.match(notices(A), /Elige bien/);
	challenge(A, {mode: '2v1', allies: [], foes: [B.uuid, B.uuid]});
	await wait(150);
	assert.match(notices(A), /dos veces/);

	// Rechazo en grupo: se cancela para todos.
	D.decline = true;
	challenge(A, {mode: 'multi', allies: [B.uuid], foes: [C.uuid, D.uuid]});
	await wait(300);
	assert.match(notices(A), /rechazó/);
	assert.strictEqual(A.starts.length, 0);
	D.decline = false;

	// Individual (formato antiguo {to}) y dobles.
	challenge(A, {to: B.uuid});
	await until(() => A.ends.length === 1 && B.ends.length === 1);
	challenge(C, {mode: 'doubles', foes: [D.uuid]});
	await until(() => C.ends.length === 1 && D.ends.length === 1);
	assert.strictEqual(C.starts[0].mode, 'doubles');

	// Parejas 2 vs 2.
	challenge(A, {mode: 'multi', allies: [C.uuid], foes: [B.uuid, D.uuid]});
	await until(() => people.every(p => p.ends.length === 2 || (p === A || p === B ? p.ends.length === 2 : p.ends.length === 2)));
	const w = A.ends[1];
	assert.ok(['Ana & Carlos', 'Bea & Dani'].includes(w), 'ganador 2v2: ' + w);
	assert.deepStrictEqual(people.map(p => p.ends[1]), [w, w, w, w]);

	// 2 vs 1: Dani va solo y controla dos plazas.
	challenge(A, {mode: '2v1', allies: [B.uuid], foes: [D.uuid]});
	await until(() => [A, B, D].every(p => p.ends.length === 3));
	const ds = D.starts.at(-1);
	assert.strictEqual(ds.mySlots.length, 2);
	assert.deepStrictEqual(ds.mySlots, ['p2', 'p4']);
	const reqSlots = new Set(D.msgs.filter(m => m.type === 'request' && m.battleId === ds.battleId).map(m => m.slot));
	assert.ok(reqSlots.has('p2') && reqSlots.has('p4'), 'el solitario recibe peticiones de sus dos plazas');
	assert.ok(['Ana & Bea', 'Dani & Dani'].includes(A.ends[2]), 'ganador 2v1: ' + A.ends[2]);

	// Rendirse en parejas termina el combate para todos.
	B.forfeitNext = true;
	challenge(A, {mode: 'multi', allies: [C.uuid], foes: [B.uuid, D.uuid]});
	await until(() => people.every(p => p.ends.length === (p === C ? 3 : 4)) || people.every(p => p.ends.length >= 3 && A.ends.length === 4));
	assert.strictEqual(A.ends.at(-1), 'Ana & Carlos');

	for (const p of people) p.ws.close();
	server.close();
	console.log('OK modos: individual, dobles, parejas 2v2, 2v1 (solitario en dos plazas), rechazos y rendición');
	process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
