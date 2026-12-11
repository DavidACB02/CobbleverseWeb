'use strict';
/**
 * BattleRoom: un combate entre dos jugadores sobre el simulador de Pokémon Showdown.
 *
 * - El servidor es la única autoridad: los clientes solo envían elecciones ("move 1", "switch 3").
 * - Cada jugador recibe solo su vista (las líneas privadas |split| se filtran por jugador).
 * - Turnos simultáneos: Showdown espera a que ambos elijan y entonces resuelve el turno.
 * - Temporizador opcional por elección: si se agota, se elige "default" (Showdown escoge por el jugador).
 */
const {EventEmitter} = require('events');
const {BattleStream, getPlayerStreams, Teams} = require('pokemon-showdown');
const items = require('./items');

const DEFAULT_FORMAT = 'gen9customgame';
/** Modos de combate -> formato de Showdown y número de plazas por bando. */
const MODES = {
	singles: {formatid: 'gen9customgame', slots: ['p1', 'p2'], label: 'Individual'},
	doubles: {formatid: 'gen9doublescustomgame', slots: ['p1', 'p2'], label: 'Dobles'},
	// "multi": 4 plazas; p1+p3 contra p2+p4, cada plaza con su equipo y un Pokémon en el campo.
	// Se usa el formato multi de Showdown con nuestros propios equipos (no se generan al azar si se dan equipos).
	multi: {formatid: 'gen9multirandombattle', slots: ['p1', 'p2', 'p3', 'p4'], label: 'Parejas 2 vs 2'},
};
const sideOf = slot => (slot === 'p1' || slot === 'p3') ? 1 : 2;

class BattleRoom extends EventEmitter {
	/**
	 * @param {object} opts
	 * @param {string} opts.id
	 * @param {Object<string, {name: string, team: object[]}>} [opts.players] plazas p1..p4
	 * @param {{name: string, team: object[]}} [opts.p1]  (compatibilidad: 1 vs 1)
	 * @param {{name: string, team: object[]}} [opts.p2]
	 * @param {string} [opts.mode] singles | doubles | multi
	 * @param {number} [opts.turnTimeoutMs] 0 = sin temporizador
	 * @param {number[]} [opts.seed]
	 */
	constructor(opts) {
		super();
		this.id = opts.id;
		this.mode = MODES[opts.mode] ? opts.mode : 'singles';
		this.formatid = opts.formatid || MODES[this.mode].formatid;
		this.turnTimeoutMs = opts.turnTimeoutMs ?? 0;
		const players = opts.players || {p1: opts.p1, p2: opts.p2};
		this.slots = MODES[this.mode].slots;
		for (const s of this.slots) if (!players[s]) throw new Error(`falta la plaza ${s}`);
		this.players = Object.fromEntries(this.slots.map(s => [s, players[s].name]));
		this.requests = Object.fromEntries(this.slots.map(s => [s, null]));
		this.timers = Object.fromEntries(this.slots.map(s => [s, null]));
		this.ended = false;
		this.winner = null;
		this.log = [];

		const stream = new BattleStream();
		this.stream = stream;
		/** Plazas que están esperando a que el juego confirme el gasto de un objeto (no pueden elegir otra cosa). */
		this.itemBusy = {};
		this.reqSeq = {};
		this.streams = getPlayerStreams(stream);
		this._pump('omniscient');
		this._pump('spectator');
		for (const s of this.slots) this._pump(s);

		const start = {formatid: this.formatid};
		if (opts.seed) start.seed = opts.seed;
		this.streams.omniscient.write(
			`>start ${JSON.stringify(start)}\n` +
			this.slots.map(s => `>player ${s} ${JSON.stringify({name: players[s].name, team: Teams.pack(players[s].team)})}`).join('\n')
		);
	}

	/** Nombre con el que Showdown anuncia la victoria de un bando ("A" o "A & B" en parejas). */
	sideName(side) {
		return this.slots.filter(s => sideOf(s) === side).map(s => this.players[s]).join(' & ');
	}

	async _pump(who) {
		for await (const chunk of this.streams[who]) {
			if (who === 'omniscient') {
				this.log.push(chunk);
				const end = /\|win\|(.*)/.exec(chunk);
				if (end) this._finish(end[1]);
				else if (/\|tie\b/.test(chunk)) this._finish(null);
				continue;
			}
			if (who === 'spectator') {
				this.emit('spectator', chunk);
				continue;
			}
			// Mensajes de jugador: pueden traer |request| (qué puede elegir) y el registro visible para él.
			for (const line of chunk.split('\n')) {
				if (line.startsWith('|request|')) {
					const req = JSON.parse(line.slice(9));
					this.requests[who] = req;
					// Número de petición propio (esta versión de Showdown no manda rqid).
					this.reqSeq[who] = (this.reqSeq[who] || 0) + 1;
					this._armTimer(who, req);
					this.emit('request', who, req);
				} else if (line.startsWith('|error|')) {
					this.emit('choiceError', who, line.slice(7));
				}
			}
			const visible = chunk.split('\n').filter(l => !l.startsWith('|request|')).join('\n');
			if (visible.trim()) this.emit('update', who, visible);
		}
	}

	_armTimer(who, req) {
		clearTimeout(this.timers[who]);
		if (!this.turnTimeoutMs || req.wait || this.ended || this.itemBusy[who]) return;
		this.timers[who] = setTimeout(() => {
			this.emit('timeout', who);
			this.choose(who, 'default');
		}, this.turnTimeoutMs);
	}

	/** Envía la elección de un jugador, p. ej. "move 1", "switch 2", "move 1 terastallize", "team 213". */
	choose(who, choice) {
		if (this.ended || !this.slots.includes(who)) return false;
		if (this.itemBusy[who]) { this.emit('choiceError', who, '[Invalid choice] espera: se está usando un objeto'); return false; }
		// "undo" deja rehacer la elección; con objetos permitiría usar el objeto y además atacar.
		if (/^\s*undo\s*$/i.test(choice)) return false;
		// La elección viene del navegador: solo se permiten caracteres de la sintaxis de Showdown
		// (el signo menos es para elegir como objetivo a un aliado en dobles).
		if (!/^[a-z0-9 ,-]{1,160}$/i.test(choice)) {
			this.emit('choiceError', who, `[Invalid choice] ${choice}`);
			return false;
		}
		clearTimeout(this.timers[who]);
		this.streams[who].write(choice);
		return true;
	}

	/** Bando de Showdown de una plaza (o null si el combate aún no existe/terminó). */
	side(who) {
		const b = this.stream.battle;
		return b && !this.ended ? b.getSide(who) : null;
	}

	/**
	 * Comprueba si ahora se puede usar el objeto. choice = elección completa con la palabra "item"
	 * en la posición del Pokémon que gasta su turno (p. ej. "item" o "item, move 1 1").
	 * Devuelve {pos, target, choice} listo para useItem, o lanza un Error con el motivo.
	 */
	prepareItem(who, choice, item, target) {
		const side = this.side(who);
		const req = this.requests[who];
		if (!side || !req || req.wait || req.forceSwitch || req.teamPreview || !req.active) throw new Error('ahora no puedes usar objetos');
		const parts = String(choice).split(',').map(x => x.trim());
		const pos = parts.indexOf('item');
		if (pos < 0 || parts.lastIndexOf('item') !== pos || parts.length !== side.active.length) throw new Error('elección inválida');
		const rest = parts.map((p, i) => i === pos ? 'pass' : p);
		if (!rest.every(p => /^[a-z0-9 -]{1,60}$/i.test(p))) throw new Error('elección inválida');
		const t = Number(target) - 1;
		const why = items.checkItem(side, pos, item, t);
		if (why) throw new Error(why);
		return {pos, target: t, item, choice: rest.join(', '), seq: this.reqSeq[who]};
	}

	/** Pausa el temporizador mientras el juego confirma el gasto del objeto. */
	holdForItem(who) { this.itemBusy[who] = true; clearTimeout(this.timers[who]); }
	releaseItem(who) {
		this.itemBusy[who] = false;
		if (this.requests[who] && !this.ended) this._armTimer(who, this.requests[who]);
	}

	/**
	 * Aplica el objeto (ya gastado en el juego) y manda la elección. Devuelve 'ok' o el motivo del rechazo.
	 * Si no devuelve 'ok', el objeto NO se ha aplicado y hay que devolvérselo al jugador.
	 */
	async useItem(who, prep, playerName) {
		this.itemBusy[who] = false;
		const side = this.side(who);
		if (!side || this.requests[who]?.wait || this.reqSeq[who] !== prep.seq) return 'el combate ya no espera tu elección';
		const pend = {pos: prep.pos, item: prep.item, target: prep.target, playerName, result: null};
		side.cwItem = pend;
		clearTimeout(this.timers[who]);
		this.streams[who].write(prep.choice);
		// La escritura se procesa al momento; por si acaso, se espera un instante si aún no hay resultado.
		for (let i = 0; i < 20 && pend.result == null; i++) await new Promise(r => setImmediate(r));
		if (side.cwItem === pend) side.cwItem = null;
		if (pend.result !== 'ok' && this.requests[who] && !this.ended) this._armTimer(who, this.requests[who]);
		return pend.result || 'no se pudo aplicar';
	}

	forfeit(who) {
		if (this.ended || !this.slots.includes(who)) return;
		this.streams.omniscient.write(`>forcelose ${who}`);
	}

	_finish(rawWinner) {
		if (this.ended) return;
		this.ended = true;
		// En parejas Showdown anuncia "A & B" (en cualquier orden): se normaliza al nombre del bando.
		const key = n => String(n || '').split(' & ').sort().join(' & ');
		this.winnerSide = rawWinner == null ? null : [1, 2].find(sd => key(this.sideName(sd)) === key(rawWinner)) || null;
		const winnerName = this.winnerSide ? this.sideName(this.winnerSide) : rawWinner;
		this.winner = winnerName;
		for (const s of this.slots) clearTimeout(this.timers[s]);
		// Se espera un momento para que los jugadores reciban antes las últimas líneas del registro.
		setTimeout(() => this.emit('end', winnerName), 300);
	}
}

module.exports = {BattleRoom, DEFAULT_FORMAT, MODES, sideOf};
