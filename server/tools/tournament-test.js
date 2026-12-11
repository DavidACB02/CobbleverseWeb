'use strict';
/**
 * Prueba de torneos sin Minecraft: inscripción, cancelación por falta de gente, liga de 5 (con descansos),
 * no presentado, abandono, reinicio de la web a mitad y premios (cada premio se da UNA sola vez, también
 * si el mod falla la primera vez).
 *   node tools/tournament-test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const {createServer} = require('../src/server');
const {bridgePost} = require('./fake-bridge');
const {roundRobin, standings} = require('../src/tournament');

const SECRET = 'test-secret-0123456789';
const load = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', f), 'utf8'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('tiempo agotado: ' + fn); await sleep(20); } };

// ---- calendario ----
for (const n of [4, 5, 6, 7, 8]) {
	const ps = Array.from({length: n}, (_, i) => 'p' + i);
	const rounds = roundRobin(ps);
	const pairs = rounds.flat().map(m => [m.a, m.b].sort().join('-'));
	assert.strictEqual(new Set(pairs).size, n * (n - 1) / 2, `todos contra todos una vez (${n})`);
	assert.strictEqual(pairs.length, n * (n - 1) / 2);
	for (const r of rounds) { const seen = rounds && r.flatMap(m => [m.a, m.b]); assert.strictEqual(new Set(seen).size, seen.length, 'nadie juega dos veces en una ronda'); }
}
{
	const done = (a, b, winner) => ({a, b, winner, state: 'done'});
	const t = standings(['a', 'b', 'c'], [done('a', 'b', 'b'), done('b', 'c', 'c'), done('c', 'a', 'a')]);
	assert.deepStrictEqual(t.map(r => r.points), [3, 3, 3]);
	const t2 = standings(['a', 'b', 'c', 'd'], [done('a', 'b', 'a'), done('c', 'd', 'draw'), done('a', 'c', 'c'), done('b', 'd', null)]);
	assert.strictEqual(t2[0].uuid, 'c'); assert.strictEqual(t2[0].points, 4);
	assert.strictEqual(t2.find(r => r.uuid === 'd').points, 1);
	console.log('  calendario y clasificación: OK');
}

// ---- "juego" simulado: solo premios ----
const rewards = []; const executed = new Map(); let failRewardOnce = new Set();
function exec(op) {
	if (executed.has(op.id)) return executed.get(op.id);
	let r;
	if (op.kind === 'status') return {id: op.id, ok: true, data: {online: false, money: '0', items: {}, shop: [], healPrice: 100}};
	if (op.kind === 'reward') {
		if (failRewardOnce.has(op.uuid)) { failRewardOnce.delete(op.uuid); r = {ok: false, error: 'no se pudo leer tu dinero'}; }
		else { rewards.push({uuid: op.uuid, money: Number(op.money), opId: op.id}); r = {ok: true, data: {given: op.money}}; }
	} else r = {ok: false, error: '?'};
	r.id = op.id; executed.set(op.id, r); return r;
}
let bridgeOn = true;
const CFG = {signupMs: 1200, noShowMs: 1500, tickMs: 100, retryMs: 300};
async function startWeb(dataFile) {
	const {server, econ, store, tournaments} = createServer({bridgeSecret: SECRET, dataFile, turnTimeoutMs: 0, tournament: CFG});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${server.address().port}`;
	let on = true;
	(async () => {
		while (on) {
			if (bridgeOn) {
				const res = await bridgePost(base, SECRET, '/bridge/ops', {}).catch(() => null);
				const ops = res?.body?.ops || [];
				if (ops.length) await bridgePost(base, SECRET, '/bridge/ops/result', {results: ops.map(exec)}).catch(() => {});
			}
			await sleep(40);
		}
	})();
	return {server, econ, store, tournaments, base, stop: () => { on = false; econ.stop(); tournaments.stop(); server.close(); }};
}

async function main() {
	const dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-')), 'store.json');
	let web = await startWeb(dataFile);
	const teams = ['team-a.json', 'team-b.json'];
	async function linkPlayer(base, i) {
		const t = load(teams[i % 2]);
		const uuid = `00000000-0000-0000-0000-${String(i + 1).padStart(12, '0')}`;
		const r = await fetch(base + '/api/link/start', {method: 'POST'});
		const cookie = r.headers.get('set-cookie').split(';')[0];
		const {code} = await r.json();
		await bridgePost(base, SECRET, '/bridge/link', {uuid, name: 'J' + (i + 1), code});
		const pokemon = t.team.map((p, k) => ({...p, loc: {type: 'party', slot: k}, pokeball: 'poke_ball',
			uuid: `00000000-0000-0000-${String(1000 + i)}-` + String(k + 1).padStart(12, '0')}));
		await bridgePost(base, SECRET, '/bridge/snapshot', {uuid, name: 'J' + (i + 1), pokemon, storageHash: 'h', pcBoxes: 1});
		return {uuid, cookie, name: 'J' + (i + 1)};
	}
	function client(base, p) {
		const ws = new WebSocket(base.replace('http', 'ws') + '/ws', {headers: {cookie: p.cookie}});
		ws.msgs = [];
		ws.on('message', raw => {
			const m = JSON.parse(raw);
			ws.msgs.push(m);
			if (m.type === 'request' && !m.request.wait) {
				const q = m.request;
				let choice = 'move 1';
				if (q.teamPreview) choice = 'team 123';
				else if (q.forceSwitch) { const i = q.side.pokemon.findIndex(x => !x.active && !x.condition.endsWith(' fnt')); choice = i >= 0 ? `switch ${i + 1}` : 'pass'; }
				ws.send(JSON.stringify({type: 'choose', battleId: m.battleId, choice}));
			}
		});
		ws.j = o => ws.send(JSON.stringify(o));
		ws.last = type => [...ws.msgs].reverse().find(m => m.type === type);
		return new Promise(r => ws.on('open', () => r(ws)));
	}
	const P = []; for (let i = 0; i < 5; i++) P.push(await linkPlayer(web.base, i));
	let W = []; for (const p of P) W.push(await client(web.base, p));
	const tv = () => web.tournaments.view();

	// 1) Con menos de 4 se cancela.
	W[0].j({type: 'tourOpen'});
	await until(() => tv()?.state === 'signup');
	W[1].j({type: 'tourOpen'});
	await until(() => W[1].msgs.some(m => m.type === 'notice' && /Ya hay un torneo/.test(m.text)));
	W[1].j({type: 'tourJoin'});
	await until(() => tv().players.length === 2);
	await until(() => tv()?.state === 'cancelled');
	await until(() => W[1].msgs.some(m => m.type === 'notice' && /cancelado/.test(m.text)));
	console.log('  inscripción con menos de 4: se cancela: OK');

	// 2) Torneo de 5: J5 se apunta, se borra y se vuelve a apuntar; luego se va de la web (no presentado).
	W[0].j({type: 'tourOpen'});
	await until(() => tv()?.state === 'signup');
	for (const w of W.slice(1)) w.j({type: 'tourJoin'});
	await until(() => tv().players.length === 5);
	W[4].j({type: 'tourLeave'}); await until(() => tv().players.length === 4);
	W[4].j({type: 'tourJoin'}); await until(() => tv().players.length === 5);
	await until(() => tv().state === 'running');
	W[4].close();
	assert.strictEqual(tv().rounds.length, 5);
	assert.strictEqual(tv().rounds.flat().length, 10);

	// Reinicio de la web en cuanto haya un combate en juego: ese combate se repite.
	await until(() => tv().rounds.flat().some(m => m.state === 'playing'));
	for (const w of W.slice(0, 4)) w.close();
	web.store.flush(); web.stop(); await sleep(300);
	web = await startWeb(dataFile);
	assert.strictEqual(tv().state, 'running');
	assert.ok(!tv().rounds.flat().some(m => m.state === 'playing'), 'los combates cortados vuelven a pendientes');
	W = []; for (const p of P.slice(0, 4)) W.push(await client(web.base, p));
	console.log('  reinicio de la web a mitad: el torneo sigue: OK');

	// J4 abandona tras la ronda 2.
	await until(() => tv().round >= 2, 60000);
	W[3].j({type: 'tourLeave'});
	await until(() => tv().state !== 'running', 90000);
	const all = tv().rounds.flat();
	assert.ok(all.every(m => m.state === 'done'));
	const j5 = P[4].uuid, j4 = P[3].uuid;
	const j5w = all.filter(m => (m.a === j5 || m.b === j5) && m.walkover);
	assert.ok(j5w.length >= 3 && j5w.every(m => m.winner !== j5), 'J5 pierde por no presentarse');
	assert.ok(all.filter(m => (m.a === j4 || m.b === j4) && m.walkover && ![m.a, m.b].includes(j5)).every(m => m.winner !== j4), 'J4 pierde lo que le quedaba');
	assert.ok(all.filter(m => [m.a, m.b].includes(j4) && [m.a, m.b].includes(j5)).every(m => m.winner !== j5), 'J5 ausente no gana a J4');
	console.log('  no presentado y abandono: OK');
	console.log('  clasificación:', tv().table.map(r => `${r.place}º ${r.name} ${r.points}pts`).join(', '));

	// 3) Premios: uno falla la primera vez; luego todos cobran una sola vez.
	// (el fallo se prepara antes del primer reparto si aún no se ha pagado a nadie)
	await until(() => tv().state === 'done', 20000);
	const table = tv().table;
	const expected = Object.fromEntries(table.filter(r => r.uuid !== j5).map(r => [r.uuid, r.place === 1 ? 5000 : r.place === 2 ? 3000 : r.place === 3 ? 2000 : 500]));
	const got = {}; for (const r of rewards) got[r.uuid] = (got[r.uuid] || 0) + r.money;
	assert.deepStrictEqual(got, expected, 'cada uno cobra su premio una vez');
	assert.strictEqual(rewards.length, 4, 'J5 no jugó ningún combate: sin premio');
	console.log('  premios entregados una vez:', table.map(r => `${r.name} ${got[r.uuid]}`).join(', '));

	// 4) Premio que falla y con el Minecraft apagado: se espera, se reintenta y no se duplica.
	rewards.length = 0; failRewardOnce = new Set([P[0].uuid]);
	bridgeOn = false;
	W[0].j({type: 'tourOpen'});
	await until(() => tv()?.state === 'signup');
	for (const w of W.slice(1)) w.j({type: 'tourJoin'});
	await until(() => tv().state === 'running');
	await until(() => tv().round >= 1, 60000);
	W[3].j({type: 'tourLeave'});
	await until(() => tv().state === 'paying', 90000);
	await sleep(1500);
	assert.strictEqual(rewards.length, 0, 'con el juego apagado no se entrega nada');
	const opsBefore = web.store.allOps().filter(o => o.kind === 'reward' && o.state === 'pending').length;
	const nPrized = tv().payouts.filter(p => p.money > 0).length;
	assert.strictEqual(opsBefore, nPrized, 'una sola petición por jugador mientras espera');
	bridgeOn = true;
	await until(() => tv().state === 'done', 20000);
	assert.strictEqual(rewards.length, nPrized);
	assert.strictEqual(new Set(rewards.map(r => r.uuid)).size, nPrized, 'nadie cobra dos veces');
	assert.ok(rewards.some(r => r.uuid === P[0].uuid), 'el que falló cobra al reintentar');
	assert.ok(!failRewardOnce.size, 'el primer intento falló');
	console.log('  premio con fallo y juego apagado: se entrega una vez al volver: OK');

	console.log('Torneos: OK');
	for (const w of W) w.close();
	web.stop();
	setTimeout(() => process.exit(0), 100);
}
main().catch(e => { console.error(e); process.exit(1); });
