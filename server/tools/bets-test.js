'use strict';
/**
 * Prueba de apuestas sin Minecraft: oferta, contraoferta, depósito, reparto al ganador, empate/cancelación,
 * fallo de un depósito y reinicio de la web a mitad. Comprueba que el total de dinero y Pokémon nunca cambia.
 *   node tools/bets-test.js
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
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('tiempo agotado: ' + fn); await sleep(20); } };

const A_UUID = load('team-a.json').uuid, B_UUID = load('team-b.json').uuid;
// ---- "juego" simulado ----
const game = {[A_UUID]: {money: 5000n, mons: new Set()}, [B_UUID]: {money: 3000n, mons: new Set()}};
const escrowBox = {}; // betId -> owner -> {money, mons, state}
const executed = new Map();
let failTakeFor = null;
function exec(op) {
	if (executed.has(op.id)) return executed.get(op.id);
	const g = game[op.uuid];
	let r;
	switch (op.kind) {
	case 'status': return {id: op.id, ok: true, data: {online: false, money: String(g.money), items: {}, shop: [], healPrice: 100}};
	case 'escrow_take': {
		const box = escrowBox[op.betId] = escrowBox[op.betId] || {};
		const m = BigInt(op.money);
		if (failTakeFor === op.uuid) r = {ok: false, error: 'Pikachu está fuera de la Poké Ball; guárdalo'};
		else if (box[op.uuid]) r = {ok: false, error: 'ya'};
		else if (g.money < m) r = {ok: false, error: 'sin dinero'};
		else if (!op.pokemon.every(u => g.mons.has(u))) r = {ok: false, error: 'no está'};
		else {
			g.money -= m; for (const u of op.pokemon) g.mons.delete(u);
			box[op.uuid] = {money: m, mons: [...op.pokemon], state: 'held'};
			r = {ok: true, data: {}};
		}
		break;
	}
	case 'escrow_release': {
		const box = escrowBox[op.betId] || {};
		for (const [owner, d] of Object.entries(box)) {
			if (d.state !== 'held') continue;
			const to = op.to === 'owners' ? owner : op.to;
			game[to].money += d.money; for (const u of d.mons) game[to].mons.add(u);
			d.state = 'released';
		}
		r = {ok: true, data: {}};
		break;
	}
	default: r = {ok: false, error: '?'};
	}
	r.id = op.id; executed.set(op.id, r); return r;
}
const totals = () => ({money: game[A_UUID].money + game[B_UUID].money + Object.values(escrowBox).flatMap(b => Object.values(b)).filter(d => d.state === 'held').reduce((s, d) => s + d.money, 0n),
	mons: game[A_UUID].mons.size + game[B_UUID].mons.size + Object.values(escrowBox).flatMap(b => Object.values(b)).filter(d => d.state === 'held').reduce((s, d) => s + d.mons.length, 0)});

async function startWeb(dataFile) {
	const {server, econ, store} = createServer({bridgeSecret: SECRET, dataFile, turnTimeoutMs: 0});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${server.address().port}`;
	let on = true;
	(async () => {
		while (on) {
			const res = await bridgePost(base, SECRET, '/bridge/ops', {}).catch(() => null);
			const ops = res?.body?.ops || [];
			if (ops.length) await bridgePost(base, SECRET, '/bridge/ops/result', {results: ops.map(exec)}).catch(() => {});
			await sleep(40);
		}
	})();
	return {server, econ, store, base, stop: () => { on = false; econ.stop(); server.close(); }};
}

async function main() {
	const dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-')), 'store.json');
	let web = await startWeb(dataFile);

	async function linkPlayer(base, teamFile) {
		const t = load(teamFile);
		const r = await fetch(base + '/api/link/start', {method: 'POST'});
		const cookie = r.headers.get('set-cookie').split(';')[0];
		const {code} = await r.json();
		await bridgePost(base, SECRET, '/bridge/link', {uuid: t.uuid, name: t.player, code});
		// Colección con uuids fijos (formato nuevo del mod).
		const pokemon = t.team.map((p, i) => ({...p, loc: {type: 'party', slot: i}, pokeball: 'poke_ball'}));
		const tag = t.uuid.endsWith('a') ? 'aaaa' : 'bbbb';
		for (const m of pokemon) m.uuid = `00000000-0000-0000-${tag}-` + String(pokemon.indexOf(m) + 1).padStart(12, '0');
		await bridgePost(base, SECRET, '/bridge/snapshot', {uuid: t.uuid, name: t.player, pokemon, storageHash: 'h', pcBoxes: 1});
		for (const m of pokemon) game[t.uuid].mons.add(m.uuid);
		return {t, cookie, mons: pokemon.map(m => m.uuid)};
	}
	const A = await linkPlayer(web.base, 'team-a.json');
	const B = await linkPlayer(web.base, 'team-b.json');
	const T0 = totals();

	function client(base, p, auto = true) {
		const ws = new WebSocket(base.replace('http', 'ws') + '/ws', {headers: {cookie: p.cookie}});
		ws.msgs = [];
		ws.on('message', raw => {
			const m = JSON.parse(raw);
			ws.msgs.push(m);
			if (m.type === 'request' && !m.request.wait && auto) {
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
	let wa = await client(web.base, A), wb = await client(web.base, B);
	await until(() => web.econ.getStatus(A_UUID) && web.econ.getStatus(B_UUID));

	// 1) Oferta de A: pone 1000 + su Pokémon 1, pide 500 a B.
	wa.j({type: 'challenge', mode: 'singles', foes: [B_UUID], bet: {mine: {money: 1000, pokemon: [A.mons[0]]}, theirs: {money: 500}}});
	await until(() => wb.last('challenged'));
	let ch = wb.last('challenged');
	assert.strictEqual(ch.bet.a.money, 1000);
	assert.strictEqual(ch.bet.a.pokemon[0].species, 'Meowscarada');
	assert.strictEqual(ch.bet.b.money, 500);
	// A no puede aceptar su propia oferta.
	wa.j({type: 'accept', challengeId: ch.challengeId});
	await until(() => wa.msgs.some(m => m.type === 'notice' && /ya no es válido/.test(m.text)));
	// B contraoferta: pone su Pokémon 2 y 0 ₽, y pide a A 2000.
	wb.j({type: 'counterBet', challengeId: ch.challengeId, bet: {mine: {money: 0, pokemon: [B.mons[1]]}, theirs: {money: 2000}}});
	await until(() => wa.last('challenged')?.counter);
	ch = wa.last('challenged');
	assert.strictEqual(ch.bet.a.money, 2000);
	assert.strictEqual(ch.bet.a.pokemon.length, 1, 'los Pokémon de A los decide A');
	assert.strictEqual(ch.bet.b.pokemon[0].species, 'Corviknight');
	// B no puede apostar un Pokémon de A.
	wb.j({type: 'counterBet', challengeId: ch.challengeId, bet: {mine: {money: 0, pokemon: [A.mons[1]]}, theirs: {money: 1}}});
	await until(() => wb.msgs.some(m => m.type === 'notice' && /ya no es válido|colección/.test(m.text)));
	// A acepta -> depósito -> combate -> reparto.
	wa.j({type: 'accept', challengeId: ch.challengeId});
	await until(() => wa.last('battleStart') && wb.last('battleStart'));
	assert.ok(wa.last('battleStart').bet);
	assert.strictEqual(game[A_UUID].money, 3000n, 'A deposita 2000');
	assert.ok(!game[A_UUID].mons.has(A.mons[0]) && !game[B_UUID].mons.has(B.mons[1]), 'Pokémon en depósito');
	assert.deepStrictEqual(totals(), T0);
	await until(() => wa.last('battleEnd') && wb.last('battleEnd'), 20000);
	const winner = wa.last('battleEnd').youWon ? A_UUID : wb.last('battleEnd').youWon ? B_UUID : null;
	await until(() => Object.values(escrowBox).every(b => Object.values(b).every(d => d.state === 'released')));
	assert.deepStrictEqual(totals(), T0, 'nada se crea ni se pierde');
	if (winner) {
		assert.ok(game[winner].mons.has(A.mons[0]) && game[winner].mons.has(B.mons[1]), 'el ganador recibe los dos Pokémon');
		console.log(`  combate con apuesta: gana ${winner === A_UUID ? 'A' : 'B'} y recibe todo: OK`);
	} else console.log('  combate con apuesta: empate, cada uno recupera lo suyo: OK');
	await until(() => wa.msgs.some(m => m.type === 'notice' && /apuesta/.test(m.text)));

	// 2) Un depósito falla -> se devuelve el otro y no hay combate.
	const nBattles = wa.msgs.filter(m => m.type === 'battleStart').length;
	failTakeFor = B_UUID;
	const aMoney = game[A_UUID].money;
	const aMon = [...game[A_UUID].mons][0];
	const nCh = wb.msgs.filter(m => m.type === 'challenged').length;
	wa.j({type: 'challenge', mode: 'singles', foes: [B_UUID], bet: {mine: {money: 100, pokemon: [aMon]}, theirs: {money: 50}}});
	await until(() => wb.msgs.filter(m => m.type === 'challenged').length > nCh);
	wb.j({type: 'accept', challengeId: wb.last('challenged').challengeId});
	await until(() => wa.msgs.some(m => m.type === 'notice' && /No se pudo hacer la apuesta/.test(m.text)));
	await until(() => game[A_UUID].money === aMoney && game[A_UUID].mons.has(aMon));
	assert.strictEqual(wa.msgs.filter(m => m.type === 'battleStart').length, nBattles, 'sin combate');
	assert.deepStrictEqual(totals(), T0);
	failTakeFor = null;
	console.log('  depósito fallido: se devuelve lo del otro y no hay combate: OK');

	// 3) La web se reinicia a mitad de un combate con apuesta -> cada uno recupera lo suyo.
	wa.close(); wb.close(); await sleep(100);
	wa = await client(web.base, A, false); wb = await client(web.base, B, false);
	const bMon = [...game[B_UUID].mons][0];
	wa.j({type: 'challenge', mode: 'singles', foes: [B_UUID], bet: {mine: {money: 300}, theirs: {money: 0}}});
	await until(() => wb.last('challenged'));
	wb.j({type: 'counterBet', challengeId: wb.last('challenged').challengeId, bet: {mine: {money: 0, pokemon: [bMon]}, theirs: {money: 300}}});
	await until(() => wa.last('challenged')?.counter);
	wa.j({type: 'accept', challengeId: wa.last('challenged').challengeId});
	await until(() => wa.last('battleStart'));
	assert.ok(!game[B_UUID].mons.has(bMon));
	wa.close(); wb.close();
	web.store.flush();
	web.stop();
	await sleep(300);
	web = await startWeb(dataFile); // misma base de datos
	await until(() => game[B_UUID].mons.has(bMon), 8000);
	assert.deepStrictEqual(totals(), T0);
	console.log('  reinicio de la web a mitad: apuesta devuelta: OK');

	console.log('Apuestas: OK', {A: {money: game[A_UUID].money, mons: game[A_UUID].mons.size}, B: {money: game[B_UUID].money, mons: game[B_UUID].mons.size}});
	web.stop();
	setTimeout(() => process.exit(0), 100);
}
main().catch(e => { console.error(e); process.exit(1); });
