'use strict';
/**
 * Apuestas en combates 1 contra 1 (individual o dobles): dinero del juego y/o Pokémon.
 *
 * Flujo: quien desafía propone {lo que pone él, lo que pide al rival}. El rival acepta, rechaza o hace una
 * contraoferta (cambia lo que pone él y las cantidades de dinero); así hasta que uno acepta la última oferta.
 * Al aceptar, el mod saca lo apostado de los dos jugadores y lo guarda en depósito (escrow_take). Solo si los
 * dos depósitos salen bien empieza el combate. Al terminar, todo va al ganador (escrow_release); si hay empate,
 * se cancela o la web se reinicia a mitad, cada uno recupera lo suyo.
 *
 * Las apuestas se guardan en el almacén para poder terminarlas aunque la web se reinicie.
 */
const crypto = require('crypto');

const MAX_MONEY = 10_000_000;
const MAX_MONS = 6;

function userErr(text) { const e = new Error(text); e.userFacing = true; throw e; }

function createBets({store, econ, sendTo, log = console}) {
	store.data.bets = store.data.bets || {};
	const save = bet => { store.data.bets[bet.id] = bet; store._save(); };

	/** Normaliza lo que pone un jugador. Sus Pokémon tienen que estar en su colección. */
	function cleanStake(owner, raw, {keepPokemon} = {}) {
		const money = Math.trunc(Number(raw?.money) || 0);
		if (!(money >= 0 && money <= MAX_MONEY)) userErr(`El dinero apostado debe estar entre 0 y ${MAX_MONEY.toLocaleString('es-ES')}.`);
		const p = store.getPlayer(owner);
		const owned = new Map((p?.pokemon || []).map(m => [m.uuid, m]));
		const list = keepPokemon ?? (Array.isArray(raw?.pokemon) ? raw.pokemon : []).map(u => String(u).toLowerCase());
		if (list.length > MAX_MONS) userErr(`Máximo ${MAX_MONS} Pokémon por apuesta.`);
		if (new Set(list).size !== list.length) userErr('Hay Pokémon repetidos en la apuesta.');
		for (const u of list) if (!owned.has(u)) userErr('Uno de los Pokémon apostados ya no está en la colección. Recarga la página.');
		const st = econ.getStatus(owner);
		if (money > 0 && st?.money != null && BigInt(st.money) < BigInt(money)) userErr(`${p?.name || 'Un jugador'} no tiene ${money.toLocaleString('es-ES')} ₽.`);
		return {money, pokemon: list};
	}

	/** Para mostrar en la web: nombre, especie, nivel, shiny de cada Pokémon apostado. */
	function describeStake(owner, stake) {
		const p = store.getPlayer(owner);
		const by = new Map((p?.pokemon || []).map(m => [m.uuid, m]));
		return {money: stake.money, pokemon: stake.pokemon.map(u => {
			const m = by.get(u);
			return m ? {uuid: u, species: m.species, name: m.name || m.species, level: m.level, shiny: !!m.shiny} : {uuid: u, species: '?', name: '(ya no está)', level: 0};
		})};
	}
	const isEmpty = s => !s.money && !s.pokemon.length;

	/** Oferta de una de las partes. a = quien desafió; b = el desafiado. */
	function makeOffer(ch, by, raw) {
		const [me, other] = by === ch.a ? ['a', 'b'] : ['b', 'a'];
		const mine = cleanStake(by, raw?.mine);
		// Del rival solo se puede cambiar cuánto dinero pone; sus Pokémon los elige él.
		const prevOther = ch.bet?.[other]?.pokemon || [];
		const theirs = cleanStake(ch[other], {money: raw?.theirs?.money}, {keepPokemon: prevOther});
		const bet = {[me]: mine, [other]: theirs, by};
		if (isEmpty(bet.a) && isEmpty(bet.b)) return null;
		return bet;
	}

	function describeOffer(ch) {
		if (!ch.bet) return null;
		return {a: describeStake(ch.a, ch.bet.a), b: describeStake(ch.b, ch.bet.b),
			aName: store.getPlayer(ch.a)?.name, bName: store.getPlayer(ch.b)?.name, by: store.getPlayer(ch.bet.by)?.name};
	}

	/**
	 * Saca lo apostado a los dos jugadores. Devuelve la apuesta (estado 'active') o lanza un error para el usuario.
	 * Si uno falla, se devuelve lo del otro.
	 */
	async function escrow(ch) {
		const bet = {id: crypto.randomBytes(8).toString('hex'), a: ch.a, b: ch.b, stakes: {a: ch.bet.a, b: ch.bet.b},
			state: 'escrowing', createdAt: Date.now(), mode: ch.mode};
		// Los nombres se guardan ahora: tras el depósito esos Pokémon ya no están en la colección.
		bet.labels = {a: stakeText(ch.a, ch.bet.a), b: stakeText(ch.b, ch.bet.b)};
		save(bet);
		const take = side => isEmpty(bet.stakes[side]) ? Promise.resolve({ok: true, skipped: true})
			: econ.request('escrow_take', bet[side], {betId: bet.id, money: String(bet.stakes[side].money), pokemon: bet.stakes[side].pokemon}, {betId: bet.id});
		const [ra, rb] = await Promise.all([take('a'), take('b')]);
		if (ra.ok && rb.ok) {
			bet.state = 'active'; save(bet);
			return bet;
		}
		const who = !ra.ok ? store.getPlayer(bet.a)?.name : store.getPlayer(bet.b)?.name;
		const why = (!ra.ok ? ra : rb).error;
		settle(bet, null, 'no se pudo depositar la apuesta');
		userErr(`No se pudo hacer la apuesta: ${who}: ${why}. No se ha apostado nada.`);
	}

	/** Reparte: winner = uuid del ganador, o null para devolver a cada uno lo suyo. */
	function settle(bet, winner, reason) {
		if (bet.state === 'settling' || bet.state === 'settled') return;
		bet.state = 'settling'; bet.winner = winner; bet.reason = reason; bet.settleAt = Date.now();
		save(bet);
		release(bet);
	}

	function release(bet) {
		econ.request('escrow_release', bet.winner || bet.a, {betId: bet.id, to: bet.winner || 'owners'}, {betId: bet.id}).then(r => {
			if (r.ok) {
				bet.state = 'settled'; bet.settledAt = Date.now(); save(bet);
				for (const u of [bet.a, bet.b]) {
					const d = describe(bet, u);
					sendTo(u, {type: 'notice', text: bet.winner
						? (u === bet.winner ? `¡Has ganado la apuesta! Recuperas lo tuyo (${d.mine}) y te llevas lo del rival (${d.theirs}). Ya está en tu juego.` : `Has perdido la apuesta: lo que apostaste (${d.mine}) pasa al rival.`)
						: `Apuesta cancelada (${bet.reason || 'sin ganador'}): cada uno recupera lo suyo.`});
				}
				return;
			}
			// Se reintenta (p. ej. PC lleno o el servidor de Minecraft apagado).
			bet.lastError = r.error; save(bet);
			log.warn?.(`CobbleWeb: no se pudo repartir la apuesta ${bet.id}: ${r.error}; se reintenta`);
			for (const u of [bet.a, bet.b]) sendTo(u, {type: 'notice', text: `La apuesta aún no se ha podido repartir (${r.error}). Se reintentará sola.`});
			setTimeout(() => release(bet), r.timeout ? 30_000 : 5 * 60_000).unref?.();
		});
	}

	/** Texto de lo que puso un jugador: "1.000 ₽, Rocky (Garchomp)". */
	const stakeText = (owner, stake) => {
		const d = describeStake(owner, stake);
		const p = [];
		if (d.money) p.push(`${d.money.toLocaleString('es-ES')} ₽`);
		for (const m of d.pokemon) p.push(m.name && m.name !== m.species ? `${m.name} (${m.species})` : m.species);
		return p.join(', ') || 'nada';
	};
	const describe = (bet, u) => {
		const [me, other] = u === bet.a ? ['a', 'b'] : ['b', 'a'];
		const label = side => bet.labels?.[side] || stakeText(bet[side], bet.stakes[side]);
		return {mine: label(me), theirs: label(other)};
	};

	/** Al arrancar la web: las apuestas a medias se devuelven (su combate se perdió con el reinicio). */
	function recover() {
		for (const bet of Object.values(store.data.bets)) {
			if (bet.state === 'escrowing' || bet.state === 'active') settle(bet, null, 'la web se reinició durante el combate');
			else if (bet.state === 'settling') release(bet);
		}
	}

	return {makeOffer, describeOffer, escrow, settle, recover, isEmpty};
}

module.exports = {createBets};
