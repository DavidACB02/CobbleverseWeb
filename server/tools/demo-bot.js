'use strict';
/** Rival automático para la demo: se vincula con team-b, acepta desafíos y elige movimientos al azar. PORT=8090 */
const WebSocket = require('ws');
const fs = require('fs'), path = require('path');
const {bridgePost} = require('./fake-bridge');
const SECRET = 'demo-secret-0123456789';
const base = `http://127.0.0.1:${process.env.PORT || 8090}`;
const t = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'team-b.json'), 'utf8'));
(async () => {
	const r = await fetch(base + '/api/link/start', {method: 'POST'});
	const cookie = r.headers.get('set-cookie').split(';')[0];
	const {code} = await r.json();
	await bridgePost(base, SECRET, '/bridge/link', {uuid: t.uuid, name: t.player, code});
	await bridgePost(base, SECRET, '/bridge/snapshot', {uuid: t.uuid, name: t.player, party: t.team});
	const ws = new WebSocket(base.replace('http', 'ws') + '/ws', {headers: {cookie}});
	ws.on('message', raw => {
		const m = JSON.parse(raw);
		if (m.type === 'challenged') ws.send(JSON.stringify({type: 'accept', challengeId: m.challengeId}));
		if (m.type === 'request' && !m.request.wait) {
			const q = m.request;
			let choice = 'default';
			if (q.teamPreview) choice = 'team 123';
			else if (q.forceSwitch) { const i = q.side.pokemon.findIndex(x => !x.active && !x.condition.endsWith(' fnt')); choice = i >= 0 ? `switch ${i + 1}` : 'pass'; }
			else choice = 'move 1';
			setTimeout(() => ws.send(JSON.stringify({type: 'choose', battleId: m.battleId, choice})), 500);
		}
	});
	console.log('bot listo');
})();
