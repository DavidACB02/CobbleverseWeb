'use strict';
/**
 * Prueba de objetos de combate, tienda y curación sin Minecraft: un mod puente simulado ejecuta las
 * operaciones sobre un inventario/dinero en memoria y se comprueba que nada se duplica ni se pierde.
 *   node tools/items-test.js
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

async function main() {
	const dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-')), 'store.json');
	const {server, econ} = createServer({bridgeSecret: SECRET, dataFile, turnTimeoutMs: 0});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${server.address().port}`;

	// ---- mod simulado ----
	const A_UUID = load('team-a.json').uuid, B_UUID = load('team-b.json').uuid;
	const game = {
		[A_UUID]: {online: false, money: 2000n, items: {'cobblemon:x_attack': 1, 'cobblemon:potion': 2, 'cobblemon:revive': 1}},
		[B_UUID]: {online: true, money: 50n, items: {}},
	};
	const shop = [{item: 'cobblemon:potion', price: 500}, {item: 'cobblemon:x_attack', price: 1000}];
	const executed = new Map();
	let modDelay = 0;
	function exec(op) {
		const g = game[op.uuid];
		if (executed.has(op.id)) return executed.get(op.id); // nunca dos veces
		let r;
		switch (op.kind) {
		case 'status': return {id: op.id, ok: true, data: {online: g.online, money: String(g.money), items: g.items, shop, healPrice: 100}};
		case 'consume':
			if ((g.items[op.item] || 0) < op.count) r = {ok: false, error: 'no tienes suficientes'};
			else { g.items[op.item] -= op.count; r = {ok: true, data: {}}; }
			break;
		case 'refund': {
			const c = executed.get(op.refundOf);
			if (!c?.ok || c.refunded) r = {ok: false, error: 'no'};
			else { c.refunded = true; g.items[op.item] = (g.items[op.item] || 0) + op.count; r = {ok: true, data: {}}; }
			break;
		}
		case 'buy': {
			const e = shop.find(x => x.item === op.item);
			const total = BigInt(e.price * op.count);
			if (g.money < total) r = {ok: false, error: 'sin dinero'};
			else { g.money -= total; g.items[op.item] = (g.items[op.item] || 0) + op.count; r = {ok: true, data: {spent: String(total), money: String(g.money)}}; }
			break;
		}
		case 'heal':
			if (g.online) r = {ok: false, error: 'conectado'};
			else if (g.money < 100n) r = {ok: false, error: 'sin dinero'};
			else { g.money -= 100n; g.healed = (g.healed || 0) + 1; r = {ok: true, data: {spent: '100', money: String(g.money)}}; }
			break;
		}
		r.id = op.id; executed.set(op.id, r); return r;
	}
	let modOn = true;
	(async () => {
		while (modOn) {
			const res = await bridgePost(base, SECRET, '/bridge/ops', {});
			const ops = res.body.ops || [];
			if (ops.length) {
				if (modDelay) await sleep(modDelay);
				// Se manda el resultado dos veces para comprobar que la web no lo procesa dos veces.
				const results = ops.map(exec);
				await bridgePost(base, SECRET, '/bridge/ops/result', {results});
				await bridgePost(base, SECRET, '/bridge/ops/result', {results});
			}
			await sleep(50);
		}
	})();

	async function linkPlayer(teamFile) {
		const t = load(teamFile);
		const r = await fetch(base + '/api/link/start', {method: 'POST'});
		const cookie = r.headers.get('set-cookie').split(';')[0];
		const {code} = await r.json();
		await bridgePost(base, SECRET, '/bridge/link', {uuid: t.uuid, name: t.player, code});
		await bridgePost(base, SECRET, '/bridge/snapshot', {uuid: t.uuid, name: t.player, party: t.team});
		return {t, cookie};
	}
	const A = await linkPlayer('team-a.json');
	const B = await linkPlayer('team-b.json');

	function client(p) {
		const ws = new WebSocket(base.replace('http', 'ws') + '/ws', {headers: {cookie: p.cookie}});
		ws.msgs = []; ws.log = '';
		ws.on('message', raw => {
			const m = JSON.parse(raw);
			ws.msgs.push(m);
			if (m.type === 'log') ws.log += m.text + '\n';
			if (m.type === 'request') ws.req = m;
			if (m.type === 'econ') ws.econ = m.econ;
			if (m.type === 'challenged') ws.send(JSON.stringify({type: 'accept', challengeId: m.challengeId}));
		});
		ws.j = o => ws.send(JSON.stringify(o));
		return new Promise(r => ws.on('open', () => r(ws)));
	}
	const wa = await client(A), wb = await client(B);
	const until = async (fn, ms = 5000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('tiempo agotado: ' + fn); await sleep(20); } };

	// Estado inicial (dinero/objetos) llega solo.
	await until(() => wa.econ?.known && wb.econ?.known);
	assert.strictEqual(wa.econ.money, '2000');
	assert.deepStrictEqual(wa.econ.items.map(i => i.id).sort(), ['cobblemon:potion', 'cobblemon:revive', 'cobblemon:x_attack']);

	// ---- tienda ----
	wb.j({type: 'buy', item: 'cobblemon:potion', count: 1});
	await until(() => wb.msgs.some(m => m.type === 'notice' && /dinero suficiente/.test(m.text)));
	assert.strictEqual(game[B_UUID].money, 50n, 'no debe cobrar sin dinero');
	wa.j({type: 'buy', item: 'cobblemon:potion', count: 2});
	await until(() => wa.msgs.some(m => m.type === 'notice' && /Compra hecha/.test(m.text)));
	assert.strictEqual(game[A_UUID].money, 1000n);
	assert.strictEqual(game[A_UUID].items['cobblemon:potion'], 4);
	wa.j({type: 'buy', item: 'minecraft:diamond', count: 1});
	await until(() => wa.msgs.some(m => m.type === 'notice' && /no está a la venta/.test(m.text)));

	// ---- curar: B está conectado (no puede), A no ----
	wb.j({type: 'heal'});
	await until(() => wb.msgs.some(m => m.type === 'notice' && /NO estás conectado/.test(m.text)));
	wa.j({type: 'heal'});
	await until(() => wa.msgs.some(m => m.type === 'notice' && /Equipo curado/.test(m.text)));
	assert.strictEqual(game[A_UUID].healed, 1);
	assert.strictEqual(game[A_UUID].money, 900n);

	// ---- combate con objetos ----
	await until(() => wa.econ?.items.find(i => i.id === 'cobblemon:potion')?.count === 4);
	wa.j({type: 'challenge', to: B_UUID});
	await until(() => wa.req?.request.teamPreview && wb.req?.request.teamPreview);
	const bid = wa.req.battleId;
	wa.j({type: 'choose', battleId: bid, choice: 'team 123'});
	wb.j({type: 'choose', battleId: bid, choice: 'team 123'});
	await until(() => wa.req.request.active && !wa.req.request.wait && wb.req.request.active && !wb.req.request.wait);

	// Poción con la vida llena: se rechaza sin gastar.
	wa.j({type: 'useItem', battleId: bid, choice: 'item', item: 'cobblemon:potion', target: 1});
	await until(() => wa.msgs.some(m => m.type === 'notice' && /vida al máximo/.test(m.text)));
	assert.strictEqual(game[A_UUID].items['cobblemon:potion'], 4);
	// Objeto que no tiene: rechazado.
	wa.j({type: 'useItem', battleId: bid, choice: 'item', item: 'cobblemon:full_heal', target: 1});
	await until(() => wa.msgs.some(m => m.type === 'notice' && /No tienes ese objeto/.test(m.text)));
	// "undo" no se acepta.
	wa.j({type: 'choose', battleId: bid, choice: 'undo'});

	// Ataque X: gasta 1, sube el ataque y gasta el turno.
	modDelay = 300; // el juego tarda: mientras tanto no se puede elegir otra cosa
	wa.j({type: 'useItem', battleId: bid, choice: 'item', item: 'cobblemon:x_attack', target: 1});
	await until(() => wa.msgs.some(m => m.type === 'itemPending'));
	wa.j({type: 'choose', battleId: bid, choice: 'move 1'});
	await until(() => wa.msgs.some(m => m.type === 'choiceError' && /se está usando un objeto/.test(m.error)));
	await until(() => wa.msgs.some(m => m.type === 'itemResult'));
	modDelay = 0;
	const ir = wa.msgs.find(m => m.type === 'itemResult');
	assert.ok(ir.ok, JSON.stringify(ir));
	assert.strictEqual(game[A_UUID].items['cobblemon:x_attack'], 0);
	wb.j({type: 'choose', battleId: bid, choice: 'move 1'});
	await until(() => /\|cwitem\|/.test(wa.log) && /\|-boost\|p1a: [^|]+\|atk\|2/.test(wa.log));
	assert.ok(/\|cwitem\|p1\|Steve\|Ataque X\|/.test(wb.log), 'el rival ve el objeto usado');
	// p1 no atacó ese turno (solo el rival usó un movimiento).
	const turn1 = wa.log.split('|turn|2')[0];
	assert.strictEqual((turn1.match(/\|move\|p1a/g) || []).length, 0, 'usar un objeto gasta el turno');

	// Gastado en el juego pero el combate termina antes de aplicarlo -> se devuelve.
	// Se juegan turnos hasta tener un Pokémon herido o debilitado (fuera del campo) al que aplicar algo.
	let use = null;
	for (let n = 0; n < 15 && !use; n++) {
		await until(() => wa.req.request.active || wa.req.request.forceSwitch);
		const req = wa.req.request;
		if (req.forceSwitch) {
			const i = req.side.pokemon.findIndex(x => !x.active && !x.condition.endsWith(' fnt'));
			wa.j({type: 'choose', battleId: bid, choice: `switch ${i + 1}`});
			await until(() => wa.req.request !== req);
			continue;
		}
		const team = req.side.pokemon;
		const fi = team.findIndex(x => !x.active && x.condition.endsWith(' fnt'));
		const hi = team.findIndex(x => !x.condition.endsWith(' fnt') && x.condition.split('/')[0] !== x.condition.split('/')[1].split(' ')[0]);
		if (fi >= 0) use = {item: 'cobblemon:revive', target: fi + 1};
		else if (hi >= 0) use = {item: 'cobblemon:potion', target: hi + 1};
		else {
			wa.j({type: 'choose', battleId: bid, choice: 'move 1'});
			if (!wb.req.request.wait) wb.j({type: 'choose', battleId: bid, choice: wb.req.request.forceSwitch ? 'switch 2' : 'move 1'});
			await until(() => wa.req.request !== req);
		}
	}
	assert.ok(use, 'no se consiguió un objetivo para la prueba');
	// Primero se usa de verdad: gasta 1 y cura / revive.
	{
		const n0 = game[A_UUID].items[use.item];
		const k = wa.msgs.length;
		wa.j({type: 'useItem', battleId: bid, choice: 'item', item: use.item, target: use.target});
		await until(() => wa.msgs.slice(k).some(m => m.type === 'itemResult'));
		assert.ok(wa.msgs.slice(k).find(m => m.type === 'itemResult').ok);
		assert.strictEqual(game[A_UUID].items[use.item], n0 - 1);
		if (!wb.req.request.wait) wb.j({type: 'choose', battleId: bid, choice: wb.req.request.forceSwitch ? 'switch 2' : 'move 1'});
		await until(() => /\|-heal\|p1[^|]*\|[^|]+\|\[from\] item: (Poción|Revivir)/.test(wa.log));
		console.log(`  ${use.item} usado en combate: OK`);
	}
	// Fin del combate 1 y combate 2 (turno 1 siempre con petición de movimiento).
	wb.j({type: 'forfeit', battleId: bid});
	await until(() => wa.msgs.filter(m => m.type === 'battleEnd').length === 1);
	await sleep(200);
	wa.req = wb.req = null;
	wa.j({type: 'challenge', to: B_UUID});
	await until(() => wa.req?.request.teamPreview && wb.req?.request.teamPreview && wa.req.battleId !== bid);
	const bid2 = wa.req.battleId;
	wa.j({type: 'choose', battleId: bid2, choice: 'team 123'});
	wb.j({type: 'choose', battleId: bid2, choice: 'team 123'});
	await until(() => wa.req.request.active && !wa.req.request.wait);

	// La web cree que le queda un Ataque X (dato viejo) pero el juego dice que no: no se aplica nada.
	game[A_UUID].items['cobblemon:x_attack'] = 0;
	econ.getStatus(A_UUID).items['cobblemon:x_attack'] = 1;
	let k = wa.msgs.length;
	const logLen = wa.log.length;
	wa.j({type: 'useItem', battleId: bid2, choice: 'item', item: 'cobblemon:x_attack', target: 1});
	await until(() => wa.msgs.slice(k).some(m => m.type === 'itemResult'));
	assert.ok(!wa.msgs.slice(k).find(m => m.type === 'itemResult').ok);
	await sleep(200);
	assert.ok(!/\|cwitem\|/.test(wa.log.slice(logLen)), 'no debe aplicarse');
	console.log('  objeto agotado en el juego: rechazado sin efecto: OK');

	// Gastado en el juego pero el combate termina antes de aplicarlo -> se devuelve.
	game[A_UUID].items['cobblemon:x_attack'] = 1;
	econ.getStatus(A_UUID).items['cobblemon:x_attack'] = 1;
	modDelay = 400;
	const had = 1;
	k = wa.msgs.length;
	wa.j({type: 'useItem', battleId: bid2, choice: 'item', item: 'cobblemon:x_attack', target: 1});
	await until(() => wa.msgs.slice(k).some(m => m.type === 'itemPending'));
	wb.j({type: 'forfeit', battleId: bid2});
	await until(() => wa.msgs.filter(m => m.type === 'battleEnd').length === 2);
	await until(() => wa.msgs.slice(k).some(m => m.type === 'itemResult' && !m.ok && /devolverá/.test(m.error)), 5000);
	await until(() => game[A_UUID].items['cobblemon:x_attack'] === had, 5000);
	const use2 = {item: 'cobblemon:x_attack'};
	console.log(`  ${use2.item} gastado y devuelto al terminar el combate: OK`);
	modDelay = 0;
	await sleep(300);

	console.log('Objetos, tienda y curación: OK', {A: game[A_UUID], B: game[B_UUID]});
	modOn = false;
	wa.close(); wb.close(); server.close(); econ.stop();
	setTimeout(() => process.exit(0), 100);
}
main().catch(e => { console.error(e); process.exit(1); });
