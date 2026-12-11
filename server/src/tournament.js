'use strict';
/**
 * Torneos "todos contra todos" (liga a una vuelta, combates individuales).
 *
 * Flujo:
 *  1. Cualquiera abre la inscripción (solo hay un torneo a la vez). Los demás se apuntan o se borran.
 *  2. La inscripción dura signupMs (2 minutos); al acabar empieza sola si hay MIN_PLAYERS o más, si no se cancela.
 *  3. Se juegan rondas (método del círculo): en cada ronda cada jugador tiene como mucho un combate, y
 *     los combates de la ronda se juegan a la vez. Un combate empieza en cuanto los dos están en la web y libres.
 *     Si al pasar NO_SHOW_MS desde que empezó la ronda alguien no está en la web, pierde ese combate.
 *  4. Clasificación: victoria 3 puntos, empate 1. Desempate: puntos entre los empatados, victorias, orden de inscripción.
 *  5. Premios: dinero nuevo del servidor (operación "reward" del mod, con tope en el mod). Cada premio se pide
 *     UNA vez y se espera a su resultado aunque tarde (si el Minecraft está apagado, se entrega al volver).
 *     Solo se repite si el mod dijo claramente que no lo dio.
 *
 * Todo se guarda en el almacén: si la web se reinicia, los combates a medias se vuelven a jugar.
 */
const crypto = require('crypto');

const DEFAULTS = {
	minPlayers: 4,
	maxPlayers: 16,
	signupMs: 2 * 60_000,
	noShowMs: 5 * 60_000,
	prizes: [5000, 3000, 2000],
	restPrize: 500,
	retryMs: 10 * 60_000,
	tickMs: 3000,
};

function userErr(text) { const e = new Error(text); e.userFacing = true; throw e; }

/** Rondas por el método del círculo. Con número impar, cada ronda alguien descansa. */
function roundRobin(players) {
	const list = [...players];
	if (list.length % 2) list.push(null);
	const n = list.length, rounds = [];
	for (let r = 0; r < n - 1; r++) {
		const matches = [];
		for (let i = 0; i < n / 2; i++) {
			const a = list[i], b = list[n - 1 - i];
			if (a && b) matches.push({a, b});
		}
		rounds.push(matches);
		list.splice(1, 0, list.pop());
	}
	return rounds;
}

/** Tabla ordenada. results = lista de partidos terminados {a, b, winner: uuid | 'draw' | null(los dos pierden)}. */
function standings(players, matches) {
	const row = Object.fromEntries(players.map((u, i) => [u, {uuid: u, order: i, played: 0, won: 0, drawn: 0, lost: 0, points: 0}]));
	for (const m of matches) {
		if (m.state !== 'done') continue;
		for (const u of [m.a, m.b]) row[u].played++;
		if (m.winner === 'draw') { row[m.a].drawn++; row[m.b].drawn++; row[m.a].points++; row[m.b].points++; }
		else if (m.winner) { row[m.winner].won++; row[m.winner].points += 3; row[m.winner === m.a ? m.b : m.a].lost++; }
		else { row[m.a].lost++; row[m.b].lost++; }
	}
	const h2h = (group) => {
		const set = new Set(group), pts = Object.fromEntries(group.map(u => [u, 0]));
		for (const m of matches) {
			if (m.state !== 'done' || !set.has(m.a) || !set.has(m.b)) continue;
			if (m.winner === 'draw') { pts[m.a]++; pts[m.b]++; } else if (m.winner) pts[m.winner] += 3;
		}
		return pts;
	};
	const rows = Object.values(row);
	const byPoints = new Map();
	for (const r of rows) byPoints.set(r.points, [...(byPoints.get(r.points) || []), r.uuid]);
	for (const group of byPoints.values()) { const p = h2h(group); for (const u of group) row[u].h2h = group.length > 1 ? p[u] : 0; }
	rows.sort((x, y) => y.points - x.points || y.h2h - x.h2h || y.won - x.won || x.order - y.order);
	rows.forEach((r, i) => { r.place = i + 1; });
	return rows;
}

function createTournaments({store, econ, sendTo, broadcast, isOnline, isBusy, canFight, startMatch, nameOf, config = {}, log = console}) {
	const C = {...DEFAULTS, ...config};
	store.data.tournaments = store.data.tournaments || {};
	const all = () => Object.values(store.data.tournaments);
	const save = t => { store.data.tournaments[t.id] = t; store._save(); };
	const current = () => all().filter(t => ['signup', 'running', 'paying'].includes(t.state)).sort((a, b) => b.createdAt - a.createdAt)[0] || null;
	const lastDone = () => all().filter(t => t.state === 'done').sort((a, b) => b.endedAt - a.endedAt)[0] || null;
	const name = u => nameOf(u) || '?';

	function prizeFor(place) { return place <= C.prizes.length ? C.prizes[place - 1] : C.restPrize; }

	// ---------- vista para la web ----------
	function view(t) {
		if (!t) return null;
		const matches = (t.rounds || []).flat();
		const paid = Object.fromEntries((t.payouts || []).map(p => [p.uuid, p.money]));
		const table = t.state === 'signup' ? null : standings(t.players, matches).map(r => ({...r, name: name(r.uuid), prize: r.uuid in paid ? paid[r.uuid] : prizeFor(r.place)}));
		return {
			id: t.id, state: t.state, creator: t.creator, creatorName: name(t.creator),
			players: t.players.map(u => ({uuid: u, name: name(u), online: isOnline(u)})),
			minPlayers: C.minPlayers, maxPlayers: C.maxPlayers, signupEndsAt: t.signupEndsAt, noShowMs: C.noShowMs,
			prizes: C.prizes, restPrize: C.restPrize,
			round: t.round, rounds: (t.rounds || []).map(r => r.map(m => ({a: m.a, b: m.b, aName: name(m.a), bName: name(m.b), state: m.state,
				winner: m.winner, walkover: !!m.walkover}))),
			roundStartedAt: t.roundStartedAt, table,
			payouts: (t.payouts || []).map(p => ({uuid: p.uuid, name: name(p.uuid), place: p.place, money: p.money, state: p.state})),
			endedAt: t.endedAt || null, reason: t.reason || null,
		};
	}
	const viewNow = () => view(current() || recentDone());
	function recentDone() { const t = lastDone() || all().filter(x => x.state === 'cancelled').sort((a, b) => b.endedAt - a.endedAt)[0]; return t && Date.now() - t.endedAt < 6 * 3600_000 ? t : null; }
	const push = () => broadcast({type: 'tournament', tournament: viewNow()});
	const tell = (uuids, text) => { for (const u of uuids) sendTo(u, {type: 'notice', text}); };

	// ---------- acciones de los jugadores ----------
	function open(uuid) {
		if (current()) userErr('Ya hay un torneo en marcha. Apúntate a ese.');
		if (isBusy(uuid)) userErr('Termina tu combate primero.');
		const t = {id: crypto.randomBytes(6).toString('hex'), state: 'signup', creator: uuid, players: [uuid], createdAt: Date.now(),
			signupEndsAt: Date.now() + C.signupMs};
		save(t);
		broadcast({type: 'notice', text: `🏆 ${name(uuid)} ha abierto un torneo todos contra todos. ¡Apúntate en la pestaña Torneo!`});
		push();
	}
	function join(uuid) {
		const t = current();
		if (!t || t.state !== 'signup') userErr('No hay ninguna inscripción abierta.');
		if (t.players.includes(uuid)) return;
		if (t.players.length >= C.maxPlayers) userErr(`El torneo está lleno (${C.maxPlayers} jugadores).`);
		const why = canFight(uuid); if (why) userErr(why);
		t.players.push(uuid); save(t);
		tell(t.players.filter(u => u !== uuid), `${name(uuid)} se ha apuntado al torneo (${t.players.length}).`);
		push();
	}
	function leave(uuid) {
		const t = current();
		if (!t || !t.players.includes(uuid)) return;
		if (t.state === 'signup') {
			t.players = t.players.filter(u => u !== uuid);
			if (!t.players.length) { finishCancelled(t, 'todos se borraron'); return; }
			if (t.creator === uuid) t.creator = t.players[0];
			save(t); push();
			return;
		}
		if (t.state !== 'running') userErr('El torneo ya ha terminado.');
		// Abandonar: pierde todo lo que le quede por jugar (sigue en la clasificación y cobra su puesto).
		// (Sus combates se resuelven en tick(): el rival gana si se presenta.)
		t.left = [...new Set([...(t.left || []), uuid])];
		save(t);
		tell(t.players, `${name(uuid)} abandona el torneo: pierde los combates que le quedaban.`);
		tick(); push();
	}
	function begin(t) {
		t.state = 'running';
		// Orden aleatorio de emparejamientos.
		const order = [...t.players].sort(() => Math.random() - 0.5);
		t.rounds = roundRobin(order).map(r => r.map(m => ({...m, id: crypto.randomBytes(4).toString('hex'), state: 'pending', winner: undefined})));
		t.round = 0; t.roundStartedAt = Date.now(); t.startedAt = Date.now();
		save(t);
		tell(t.players, `🏆 ¡Empieza el torneo! ${t.players.length} jugadores, ${t.rounds.length} rondas. Los combates empiezan solos cuando los dos estáis en la web. Si no estás en ${Math.round(C.noShowMs / 60000)} minutos, pierdes ese combate.`);
		push();
		tick();
	}

	function finishCancelled(t, reason) {
		t.state = 'cancelled'; t.reason = reason; t.endedAt = Date.now(); save(t);
		tell(t.players, `Torneo cancelado: ${reason}.`);
		push();
	}

	// ---------- desarrollo ----------
	function walkover(t, m, loser) {
		m.state = 'done'; m.walkover = true;
		m.winner = loser === 'both' ? null : (loser === m.a ? m.b : m.a);
	}

	/** Lo llama el servidor cuando acaba un combate del torneo. winner = uuid, 'draw' o null si se perdió (reinicio). */
	function onMatchEnd(tid, mid, winner) {
		const t = store.data.tournaments[tid];
		const m = t?.rounds?.flat().find(x => x.id === mid);
		if (!m || m.state !== 'playing' || t.state !== 'running') return;
		m.state = 'done'; m.winner = winner || 'draw'; m.battleId = null;
		save(t);
		const res = m.winner === 'draw' ? 'empate' : `gana ${name(m.winner)}`;
		tell(t.players, `Torneo: ${name(m.a)} vs ${name(m.b)}: ${res}.`);
		advance(t); push();
	}

	function advance(t) {
		if (t.state !== 'running') return;
		while (t.round < t.rounds.length && t.rounds[t.round].every(m => m.state === 'done')) {
			t.round++; t.roundStartedAt = Date.now();
			if (t.round < t.rounds.length) tell(t.players, `Torneo: empieza la ronda ${t.round + 1} de ${t.rounds.length}.`);
		}
		save(t);
		if (t.round >= t.rounds.length) finish(t);
	}

	function finish(t) {
		const table = standings(t.players, t.rounds.flat());
		t.state = 'paying'; t.endedAt = Date.now();
		// Solo cobra quien jugó al menos un combate de verdad (no por no presentados): evita torneos "fantasma" para farmear.
		const fought = new Set(t.rounds.flat().filter(m => m.state === 'done' && !m.walkover).flatMap(m => [m.a, m.b]));
		t.payouts = table.map(r => ({uuid: r.uuid, place: r.place, money: fought.has(r.uuid) ? prizeFor(r.place) : 0, opId: null,
			state: fought.has(r.uuid) ? 'pending' : 'none', tries: 0}));
		save(t);
		const podium = table.slice(0, 3).map(r => `${r.place}º ${name(r.uuid)}`).join(', ');
		broadcast({type: 'notice', text: `🏆 ¡Torneo terminado! ${podium}. Los premios se están entregando en el juego.`});
		pay(t); push();
	}

	function pay(t) {
		let changed = false;
		for (const p of t.payouts) {
			if (p.state === 'paid' || p.state === 'review' || !(p.money > 0)) continue;
			const op = p.opId ? store.getOp(p.opId) : null;
			if (op && op.state === 'pending') continue; // esperando al mod (puede tardar si el Minecraft está apagado)
			if (op && op.state === 'done') {
				if (op.result?.ok) {
					p.state = 'paid'; changed = true;
					sendTo(p.uuid, {type: 'notice', text: `🏆 Has quedado ${p.place}º en el torneo: ${p.money.toLocaleString('es-ES')} ₽ ya están en tu cuenta del juego.`});
					continue;
				}
				if (op.result?.uncertain) { p.state = 'review'; changed = true; log.error(`CobbleWeb: premio de torneo DUDOSO ${t.id} ${p.uuid} (op ${op.id}); revisar a mano`); continue; }
				p.lastError = op.result?.error; p.failedAt = p.failedAt || op.doneAt || Date.now();
				if (Date.now() - p.failedAt < C.retryMs) continue; // se reintenta a los 10 minutos
				p.failedAt = null;
			}
			if (op && op.state === 'cancelled') { /* nunca llegó al mod: se puede pedir otra vez */ }
			const o = econ.enqueue('reward', p.uuid, {money: String(p.money), reason: `${p.place}º puesto en el torneo`}, {tournamentId: t.id});
			p.opId = o.id; p.tries++; p.state = 'sending'; changed = true;
		}
		if (t.payouts.every(p => p.state === 'paid' || !(p.money > 0) || p.state === 'review')) { t.state = 'done'; changed = true; }
		if (changed) { save(t); push(); }
	}

	function tick() {
		const t = current();
		if (!t) return;
		const now = Date.now();
		if (t.state === 'signup') {
			if (now < t.signupEndsAt) return;
			if (t.players.length >= C.minPlayers) return begin(t);
			return finishCancelled(t, `no se apuntaron ${C.minPlayers} jugadores a tiempo`);
		}
		if (t.state === 'paying') return pay(t);
		if (t.state !== 'running') return;
		let changed = false;
		for (const m of t.rounds[t.round] || []) {
			if (m.state !== 'pending') continue;
			const left = t.left || [];
			const gone = u => left.includes(u);
			if (gone(m.a) && gone(m.b)) { walkover(t, m, 'both'); changed = true; continue; }
			// Contra alguien que abandonó: gana el otro si está en la web (o pierden los dos si tampoco aparece).
			if (gone(m.a) || gone(m.b)) {
				const quitter = gone(m.a) ? m.a : m.b, other = quitter === m.a ? m.b : m.a;
				if (isOnline(other)) { walkover(t, m, quitter); changed = true; }
				else if (now - t.roundStartedAt >= C.noShowMs) { walkover(t, m, 'both'); changed = true; }
				continue;
			}
			const ready = u => isOnline(u) && !isBusy(u);
			if (ready(m.a) && ready(m.b)) {
				const noTeam = [m.a, m.b].filter(u => canFight(u));
				if (noTeam.length) { walkover(t, m, noTeam.length === 2 ? 'both' : noTeam[0]); changed = true; tell([m.a, m.b], `Torneo: ${noTeam.map(name).join(' y ')} no tiene equipo para combatir; pierde el combate.`); continue; }
				m.state = 'playing'; m.battleId = startMatch(m.a, m.b, w => onMatchEnd(t.id, m.id, w), `Torneo · ronda ${t.round + 1}/${t.rounds.length}`);
				changed = true;
				continue;
			}
			if (now - t.roundStartedAt >= C.noShowMs) {
				const away = [m.a, m.b].filter(u => !isOnline(u));
				if (away.length) {
					walkover(t, m, away.length === 2 ? 'both' : away[0]); changed = true;
					tell(t.players, `Torneo: ${away.map(name).join(' y ')} no se presentó; pierde el combate contra ${name(away.length === 2 ? m.a : (away[0] === m.a ? m.b : m.a))}.`);
				}
			}
		}
		if (changed) { save(t); advance(t); push(); }
	}

	/** Al arrancar la web: los combates que se estaban jugando se perdieron; se vuelven a jugar. */
	function recover() {
		for (const t of all()) {
			if (t.state !== 'running') continue;
			for (const m of t.rounds.flat()) if (m.state === 'playing') { m.state = 'pending'; m.battleId = null; }
			t.roundStartedAt = Date.now();
			save(t);
		}
	}

	const timer = setInterval(() => { try { tick(); } catch (e) { log.error(e); } }, C.tickMs);
	timer.unref?.();
	const stop = () => clearInterval(timer);

	return {open, join, leave, tick, view: viewNow, recover, stop, config: C, _current: current};
}

module.exports = {createTournaments, roundRobin, standings};
