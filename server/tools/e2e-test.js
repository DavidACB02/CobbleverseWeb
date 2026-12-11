'use strict';
/**
 * Prueba de extremo a extremo sin Minecraft:
 * dos navegadores simulados se vinculan con el mod puente simulado, se desafían y juegan hasta el final.
 *   node tools/e2e-test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const {createServer} = require('../src/server');
const {bridgePost} = require('./fake-bridge');

const SECRET = 'test-secret-0123456789';
const load = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', f), 'utf8'));

async function main() {
	const dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-')), 'store.json');
	const {server} = createServer({bridgeSecret: SECRET, dataFile, turnTimeoutMs: 0});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${server.address().port}`;

	// Firma incorrecta -> 401
	const bad = await bridgePost(base, 'wrong-secret-0123456789', '/bridge/snapshot', {uuid: '00000000-0000-0000-0000-00000000000a', party: []});
	assert.strictEqual(bad.status, 401);

	async function linkPlayer(teamFile) {
		const t = load(teamFile);
		const r = await fetch(base + '/api/link/start', {method: 'POST'});
		const cookie = r.headers.get('set-cookie').split(';')[0];
		const {code} = await r.json();
		const l = await bridgePost(base, SECRET, '/bridge/link', {uuid: t.uuid, name: t.player, code});
		assert.strictEqual(l.status, 200, JSON.stringify(l.body));
		const s = await bridgePost(base, SECRET, '/bridge/snapshot', {uuid: t.uuid, name: t.player, party: t.team});
		assert.strictEqual(s.body.accepted, t.team.length, JSON.stringify(s.body));
		const me = await fetch(base + '/api/me', {headers: {cookie}}).then(r => r.json());
		assert.ok(me.linked);
		return {t, cookie};
	}
	const A = await linkPlayer('team-a.json');
	const B = await linkPlayer('team-b.json');

	// Un código reutilizado debe fallar
	const reuse = await bridgePost(base, SECRET, '/bridge/link', {uuid: A.t.uuid, name: 'x', code: 'AAAAAA'});
	assert.strictEqual(reuse.status, 404);

	const ended = [];
	let turns = 0;
	function client(p) {
		const ws = new WebSocket(base.replace('http', 'ws') + '/ws', {headers: {cookie: p.cookie}});
		ws.msgs = [];
		ws.on('message', raw => {
			const m = JSON.parse(raw);
			ws.msgs.push(m);
			if (m.type === 'challenged') ws.send(JSON.stringify({type: 'accept', challengeId: m.challengeId}));
			if (m.type === 'log' && /\|turn\|/.test(m.text)) turns++;
			if (m.type === 'request' && !m.request.wait) {
				const req = m.request;
				let choice = 'default';
				if (req.forceSwitch) {
					const i = req.side.pokemon.findIndex(x => !x.active && !x.condition.endsWith(' fnt'));
					choice = i >= 0 ? `switch ${i + 1}` : 'pass';
				} else if (req.active) {
					const i = req.active[0].moves.findIndex(x => !x.disabled);
					choice = `move ${i + 1}`;
				}
				ws.send(JSON.stringify({type: 'choose', battleId: m.battleId, choice}));
			}
			if (m.type === 'battleEnd') ended.push(m.winner);
		});
		return new Promise(r => ws.on('open', () => r(ws)));
	}
	const wsA = await client(A);
	const wsB = await client(B);
	await new Promise(r => setTimeout(r, 200));
	wsA.send(JSON.stringify({type: 'challenge', to: B.t.uuid}));

	const t0 = Date.now();
	while (ended.length < 2 && Date.now() - t0 < 20000) await new Promise(r => setTimeout(r, 100));
	assert.strictEqual(ended.length, 2, 'el combate no terminó');
	assert.strictEqual(ended[0], ended[1]);

	// Ninguno debe haber visto los movimientos del rival en su |request|
	const leaked = wsA.msgs.some(m => m.type === 'request' && JSON.stringify(m.request).includes('Torch Song'));
	assert.ok(!leaked, 'fuga de información del rival');

	const me = await fetch(base + '/api/me', {headers: {cookie: A.cookie}}).then(r => r.json());
	assert.strictEqual(me.history.length, 1);

	console.log(`OK: combate terminado en ${turns / 2} turnos, ganador ${ended[0]}`);
	wsA.close(); wsB.close(); server.close();
	process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
