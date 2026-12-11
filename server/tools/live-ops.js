'use strict';
/**
 * Prueba de las operaciones del mod con un servidor de Minecraft de verdad (el de pruebas).
 * Hace de web solo para /bridge/ops: manda una lista de operaciones y escribe lo que contesta el mod.
 *
 *   BRIDGE_SECRET=... PORT=8091 node tools/live-ops.js '[["status","<uuid>"],["consume","<uuid>",{"item":"cobblemon:potion","count":1}]]'
 *
 * Cada paso espera a la respuesta del anterior. Las demás rutas /bridge/* contestan {ok:true} sin hacer nada.
 */
const http = require('http');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const {Store} = require('../src/store');
const {createEcon} = require('../src/econ');

const secret = process.env.BRIDGE_SECRET;
const port = Number(process.env.PORT || 8091);
const steps = JSON.parse(process.argv[2] || '[]');
if (!secret || !steps.length) { console.error('falta BRIDGE_SECRET o la lista de pasos'); process.exit(2); }

const store = new Store(path.join(os.tmpdir(), `live-ops-${process.pid}.json`));
const econ = createEcon({store, sendTo: () => {}, log: {warn: m => console.log('aviso:', m), error: console.error, log: () => {}}});

function verify(req, body) {
	const ts = Number(req.headers['x-cw-timestamp']);
	const sig = String(req.headers['x-cw-signature'] || '');
	if (!ts || Math.abs(Date.now() / 1000 - ts) > 60) return false;
	const exp = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
	return sig.length === exp.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp));
}

const server = http.createServer((req, res) => {
	let body = '';
	req.on('data', c => body += c);
	req.on('end', () => {
		const send = (code, obj) => { res.writeHead(code, {'content-type': 'application/json'}); res.end(JSON.stringify(obj)); };
		if (!verify(req, body)) return send(401, {error: 'firma'});
		const p = new URL(req.url, 'http://x').pathname;
		if (p === '/bridge/ops') return send(200, {ok: true, ops: econ.pendingForBridge()});
		if (p === '/bridge/ops/result') { econ.onResults(JSON.parse(body || '{}').results); return send(200, {ok: true}); }
		return send(200, {ok: true});
	});
});

server.listen(port, '127.0.0.1', async () => {
	console.log(`esperando al mod en ${port}...`);
	const results = [];
	for (const [kind, uuid, args = {}] of steps) {
		const r = await econ.request(kind, uuid, args);
		const show = {...r};
		for (const k of Object.keys(show)) if (typeof show[k] === 'bigint') show[k] = String(show[k]);
		console.log(`${kind}:`, JSON.stringify(show, (k, v) => typeof v === 'bigint' ? String(v) : v));
		results.push(show);
	}
	econ.stop();
	server.close();
	setTimeout(() => process.exit(0), 200);
});
