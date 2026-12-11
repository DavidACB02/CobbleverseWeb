'use strict';
/**
 * Demo local de la mochila/tienda con un mod simulado (sin Minecraft).
 *   PORT=8090 node tools/demo-shop.js
 * Vincula con: node tools/demo-shop.js link CODIGO   (en otra terminal, mismo PORT)
 */
const fs = require('fs'), os = require('os'), path = require('path');
const {createServer} = require('../src/server');
const {bridgePost} = require('./fake-bridge');
const SECRET = 'demo-secret-0123456789';
const PORT = Number(process.env.PORT || 8090);
const base = `http://127.0.0.1:${PORT}`;
const load = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', f), 'utf8'));

if (process.argv[2] === 'link') {
	const t = load(process.argv[4] || 'team-a.json');
	(async () => {
		console.log(await bridgePost(base, SECRET, '/bridge/link', {uuid: t.uuid, name: t.player, code: process.argv[3]}));
		console.log(await bridgePost(base, SECRET, '/bridge/snapshot', {uuid: t.uuid, name: t.player, party: t.team}));
	})();
} else {
	const dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-demo-')), 'store.json');
	const {server} = createServer({bridgeSecret: SECRET, dataFile, turnTimeoutMs: 0});
	server.listen(PORT, '0.0.0.0', () => console.log('demo en', PORT));
	const game = {money: 12450n, items: {'cobblemon:potion': 3, 'cobblemon:super_potion': 1, 'cobblemon:full_heal': 2, 'cobblemon:x_attack': 1, 'cobblemon:oran_berry': 5}};
	const shop = [['potion', 500], ['super_potion', 800], ['hyper_potion', 1400], ['max_potion', 3000], ['revive', 2500], ['antidote', 300], ['paralyze_heal', 300],
		['awakening', 300], ['burn_heal', 300], ['ice_heal', 300], ['full_heal', 900], ['x_attack', 1000], ['x_defence', 1000], ['x_speed', 1000],
		['x_accuracy', 1000], ['dire_hit', 2500], ['guard_spec', 1500], ['x_special_attack', 2000], ['x_special_defence', 2000]].map(([i, p]) => ({item: 'cobblemon:' + i, price: p}));
	setInterval(async () => {
		const r = await bridgePost(base, SECRET, '/bridge/ops', {}).catch(() => null);
		const ops = r?.body?.ops || [];
		if (!ops.length) return;
		const results = ops.map(op => {
			if (op.kind === 'status') return {id: op.id, ok: true, data: {online: false, money: String(game.money), items: game.items, shop, healPrice: 100}};
			if (op.kind === 'buy') { const e = shop.find(x => x.item === op.item); const t = BigInt(e.price * op.count); if (game.money < t) return {id: op.id, ok: false, error: 'no tienes dinero suficiente'}; game.money -= t; game.items[op.item] = (game.items[op.item] || 0) + op.count; return {id: op.id, ok: true, data: {spent: String(t), money: String(game.money)}}; }
			if (op.kind === 'heal') { game.money -= 100n; return {id: op.id, ok: true, data: {spent: '100', money: String(game.money)}}; }
			if (op.kind === 'consume') { if (!game.items[op.item]) return {id: op.id, ok: false, error: 'no tienes'}; game.items[op.item]--; return {id: op.id, ok: true, data: {}}; }
			if (op.kind === 'refund') { game.items[op.item] = (game.items[op.item] || 0) + 1; return {id: op.id, ok: true, data: {}}; }
			if (op.kind === 'escrow_take' || op.kind === 'escrow_release') return {id: op.id, ok: true, data: {}};
			return {id: op.id, ok: false, error: '?'};
		});
		await bridgePost(base, SECRET, '/bridge/ops/result', {results});
	}, 300);
}
