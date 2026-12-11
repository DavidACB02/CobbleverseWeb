'use strict';
/**
 * Simula el mod puente para probar sin servidor de Minecraft.
 *
 *   node tools/fake-bridge.js snapshot samples/team-a.json
 *   node tools/fake-bridge.js link samples/team-a.json ABCD23
 *
 * Usa BRIDGE_URL (por defecto http://localhost:8080) y BRIDGE_SECRET.
 */
const fs = require('fs');
const crypto = require('crypto');

async function bridgePost(baseUrl, secret, path, payload) {
	const body = JSON.stringify(payload);
	const ts = Math.floor(Date.now() / 1000);
	const sig = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
	const res = await fetch(baseUrl + path, {
		method: 'POST',
		headers: {'content-type': 'application/json', 'x-cw-timestamp': String(ts), 'x-cw-signature': sig},
		body,
	});
	return {status: res.status, body: await res.json()};
}

if (require.main === module) {
	const [cmd, file, code] = process.argv.slice(2);
	const base = process.env.BRIDGE_URL || 'http://localhost:8080';
	const secret = process.env.BRIDGE_SECRET;
	if (!secret || !file) { console.error('Uso: BRIDGE_SECRET=... node tools/fake-bridge.js snapshot|link <equipo.json> [codigo]'); process.exit(1); }
	const t = JSON.parse(fs.readFileSync(file, 'utf8'));
	const payload = cmd === 'link'
		? {uuid: t.uuid, name: t.player, code}
		: {uuid: t.uuid, name: t.player, party: t.team};
	bridgePost(base, secret, `/bridge/${cmd}`, payload).then(r => console.log(r.status, JSON.stringify(r.body)));
}

module.exports = {bridgePost};
