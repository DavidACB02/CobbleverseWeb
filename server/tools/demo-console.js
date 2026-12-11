'use strict';
// Demo: combate completo por consola entre dos equipos exportados (como los enviaría el mod puente).
// Ambos jugadores eligen al azar entre sus opciones legales. Uso: node demo-console.js [semilla]
const fs = require('fs');
const path = require('path');
const {BattleRoom} = require('../src/battle-room');

const load = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', f), 'utf8'));
const a = load('team-a.json'), b = load('team-b.json');
const seedArg = Number(process.argv[2]) || 1;

const room = new BattleRoom({
	id: 'demo',
	p1: {name: a.player, team: a.team},
	p2: {name: b.player, team: b.team},
	seed: [seedArg, 2, 3, 4],
});

function randomChoice(req) {
	if (req.wait) return null;
	if (req.teamPreview) return 'default';
	if (req.forceSwitch) {
		const opts = req.side.pokemon.map((p, i) => ({p, i})).filter(({p}) => !p.active && !p.condition.endsWith(' fnt'));
		return opts.length ? `switch ${opts[Math.floor(Math.random() * opts.length)].i + 1}` : 'pass';
	}
	const moves = req.active[0].moves.map((m, i) => ({m, i})).filter(({m}) => !m.disabled);
	if (!moves.length) return 'default';
	return `move ${moves[Math.floor(Math.random() * moves.length)].i + 1}`;
}

room.on('request', (who, req) => {
	const c = randomChoice(req);
	if (c) setImmediate(() => room.choose(who, c));
});
room.on('spectator', chunk => {
	for (const line of chunk.split('\n')) {
		if (/^\|(move|switch|-damage|faint|turn|-supereffective|-crit|win|-terastallize)\|/.test(line)) console.log(line);
	}
});
room.on('choiceError', (who, e) => console.error('error de eleccion', who, e));
room.on('end', w => { console.log(`\nGanador: ${w}`); process.exit(0); });
setTimeout(() => { console.error('Timeout: el combate no termino'); process.exit(1); }, 15000);
