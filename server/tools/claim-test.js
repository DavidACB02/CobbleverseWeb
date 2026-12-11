'use strict';
/**
 * Prueba de la recompensa periódica sin Minecraft: se cobra una sola vez por turno (también con varias
 * pestañas pulsando a la vez), la espera es por jugador, sobrevive a un reinicio de la web, y si el juego
 * falla o está apagado se devuelve el turno.
 *   node tools/claim-test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const {createServer} = require('../src/server');
const {bridgePost} = require('./fake-bridge');

const SECRET = 'test-secret-0123456789';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('tiempo agotado: ' + fn); await sleep(20); } };

const paid = []; const executed = new Map(); let failNext = false; let bridgeOn = true;
function exec(op) {
	if (executed.has(op.id)) return executed.get(op.id);
	if (op.kind === 'status') return {id: op.id, ok: true, data: {online: false, money: '0', items: {}, shop: [], healPrice: 100}};
	let r;
	if (op.kind === 'reward' && failNext) { failNext = false; r = {ok: false, error: 'no se pudo leer tu dinero'}; }
	else if (op.kind === 'reward') { paid.push({uuid: op.uuid, money: Number(op.money)}); r = {ok: true, data: {given: op.money}}; }
	else r = {ok: false, error: '?'};
	r.id = op.id; executed.set(op.id, r); return r;
}
const CFG = {amount: 500, everyMs: 1500, giveUpMs: 400, tickMs: 50};

async function startWeb(dataFile) {
	const web = createServer({bridgeSecret: SECRET, dataFile, turnTimeoutMs: 0, claim: CFG, recoverBets: false});
	await new Promise(r => web.server.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${web.server.address().port}`;
	let on = true;
	(async () => {
		while (on) {
			if (bridgeOn) {
				const res = await bridgePost(base, SECRET, '/bridge/ops', {}).catch(() => null);
				const ops = res?.body?.ops || [];
				if (ops.length) await bridgePost(base, SECRET, '/bridge/ops/result', {results: ops.map(exec)}).catch(() => {});
			}
			await sleep(30);
		}
	})();
	return {...web, base, stop: () => { on = false; web.econ.stop(); web.tournaments.stop(); web.claims.stop(); web.store.flush(); web.server.close(); }};
}

async function main() {
	const dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-')), 'store.json');
	let web = await startWeb(dataFile);
	async function link(base, i) {
		const uuid = `00000000-0000-0000-0000-${String(i + 1).padStart(12, '0')}`;
		const r = await fetch(base + '/api/link/start', {method: 'POST'});
		const cookie = r.headers.get('set-cookie').split(';')[0];
		const {code} = await r.json();
		await bridgePost(base, SECRET, '/bridge/link', {uuid, name: 'J' + (i + 1), code});
		return {uuid, cookie};
	}
	function client(base, p) {
		const ws = new WebSocket(base.replace('http', 'ws') + '/ws', {headers: {cookie: p.cookie}});
		ws.msgs = [];
		ws.on('message', raw => ws.msgs.push(JSON.parse(raw)));
		ws.j = o => ws.send(JSON.stringify(o));
		ws.last = type => [...ws.msgs].reverse().find(m => m.type === type);
		ws.notice = re => ws.msgs.some(m => m.type === 'notice' && re.test(m.text));
		return new Promise(r => ws.on('open', () => r(ws)));
	}
	const A = await link(web.base, 0), B = await link(web.base, 1);
	const a1 = await client(web.base, A), a2 = await client(web.base, A); let b = await client(web.base, B);
	await until(() => a1.last('claim'));
	assert.strictEqual(a1.last('claim').claim.waitMs, 0, 'al principio se puede reclamar');

	// 1) Dos pestañas del mismo jugador pulsan a la vez muchas veces: un solo pago.
	for (let i = 0; i < 5; i++) { a1.j({type: 'claimReward'}); a2.j({type: 'claimReward'}); }
	await until(() => paid.length === 1);
	await until(() => a1.notice(/Has recibido/));
	await sleep(300);
	assert.strictEqual(paid.length, 1, 'solo un pago');
	assert.ok(a2.last('claim').claim.waitMs > 0, 'la otra pestaña también ve la espera');
	assert.ok(a1.notice(/Aún no|ya se está entregando/), 'las pulsaciones de más se rechazan');
	console.log('  un solo pago con varias pestañas: OK');

	// 2) La espera es por jugador: B puede reclamar aunque A acabe de hacerlo.
	b.j({type: 'claimReward'});
	await until(() => paid.length === 2);
	assert.strictEqual(paid[1].uuid, B.uuid);
	console.log('  espera por jugador: OK');

	// 3) Reinicio de la web: la espera se mantiene.
	web.stop(); a1.close(); a2.close(); b.close();
	await sleep(100);
	web = await startWeb(dataFile);
	let a = await client(web.base, A);
	await until(() => a.last('claim'));
	assert.ok(a.last('claim').claim.waitMs > 0, 'tras reiniciar sigue esperando');
	a.j({type: 'claimReward'});
	await until(() => a.notice(/Aún no/));
	assert.strictEqual(paid.length, 2);
	console.log('  la espera sobrevive a un reinicio: OK');

	// 4) Pasado el tiempo, otra vez. Si el juego falla, se devuelve el turno y se puede reintentar.
	await until(() => web.claims.view(A.uuid).waitMs === 0, 3000);
	failNext = true;
	a.j({type: 'claimReward'});
	await until(() => a.notice(/No se pudo dar la recompensa: no se pudo leer/));
	assert.strictEqual(web.claims.view(A.uuid).waitMs, 0, 'turno devuelto tras fallo');
	a.j({type: 'claimReward'});
	await until(() => paid.length === 3);
	console.log('  fallo del juego: se devuelve el turno: OK');

	// 5) Minecraft apagado (nadie recoge la operación): se cancela y se devuelve el turno; nunca se paga después.
	await until(() => web.claims.view(B.uuid).waitMs === 0, 3000);
	b = await client(web.base, B);
	bridgeOn = false;
	b.j({type: 'claimReward'});
	await until(() => b.notice(/no responde/));
	assert.strictEqual(web.claims.view(B.uuid).waitMs, 0);
	bridgeOn = true;
	await sleep(300);
	assert.strictEqual(paid.length, 3, 'la cancelada no se paga al volver el juego');
	b.j({type: 'claimReward'});
	await until(() => paid.length === 4);
	console.log('  Minecraft apagado: se cancela sin pagar: OK');

	assert.deepStrictEqual(paid.map(p => p.money), [500, 500, 500, 500]);
	web.stop(); a.close(); b.close();
	console.log('claim-test: TODO OK');
	process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
