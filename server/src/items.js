'use strict';
/**
 * Objetos de combate (de la mochila) en los combates web.
 *
 * Los efectos imitan los de Cobblemon (data/cobblemon/bag_items/*.js, licencia MPL-2.0) y los valores
 * de sus objetos: usar un objeto gasta el turno de ese Pokémon, como en el juego.
 *
 * Seguridad: el navegador nunca puede aplicar un objeto por sí mismo. El servidor marca el bando con
 * `side.cwItem` justo antes de escribir la elección, y solo entonces se permite el "pass" de esa posición
 * y se aplica el efecto (y solo si Showdown aceptó la elección completa).
 */
const {Side} = require('pokemon-showdown/dist/sim/side');

const ALL_STATUS = ['psn', 'tox', 'par', 'slp', 'brn', 'frz'];
/** id de Minecraft (sin "cobblemon:") -> definición */
const ITEMS = {
	potion: {name: 'Poción', heal: 20},
	super_potion: {name: 'Superpoción', heal: 60},
	hyper_potion: {name: 'Hiperpoción', heal: 120},
	max_potion: {name: 'Poción máxima', heal: 'full'},
	full_restore: {name: 'Restaurar todo', heal: 'full', cure: ALL_STATUS, confusion: true},
	revive: {name: 'Revivir', revive: 0.5},
	max_revive: {name: 'Revivir máximo', revive: 1},
	antidote: {name: 'Antídoto', cure: ['psn', 'tox']},
	paralyze_heal: {name: 'Antiparalizador', cure: ['par']},
	awakening: {name: 'Despertar', cure: ['slp']},
	burn_heal: {name: 'Antiquemar', cure: ['brn']},
	ice_heal: {name: 'Antihielo', cure: ['frz']},
	full_heal: {name: 'Cura total', cure: ALL_STATUS, confusion: true},
	x_attack: {name: 'Ataque X', boost: 'atk'},
	x_defence: {name: 'Defensa X', boost: 'def'},
	x_special_attack: {name: 'Ataque Especial X', boost: 'spa'},
	x_special_defence: {name: 'Defensa Especial X', boost: 'spd'},
	x_speed: {name: 'Velocidad X', boost: 'spe'},
	x_accuracy: {name: 'Precisión X', boost: 'accuracy'},
	dire_hit: {name: 'Directo', volatile: 'focusenergy'},
	guard_spec: {name: 'Protección X', sideCondition: 'mist'},
	oran_berry: {name: 'Baya Aranja', heal: 10},
	sitrus_berry: {name: 'Baya Zidra', healRatio: 0.25},
	cheri_berry: {name: 'Baya Zreza', cure: ['par']},
	chesto_berry: {name: 'Baya Atania', cure: ['slp']},
	pecha_berry: {name: 'Baya Meloc', cure: ['psn', 'tox']},
	rawst_berry: {name: 'Baya Safre', cure: ['brn']},
	aspear_berry: {name: 'Baya Perasi', cure: ['frz']},
	persim_berry: {name: 'Baya Caquic', confusion: true},
	lum_berry: {name: 'Baya Ziuela', cure: ALL_STATUS, confusion: true},
	berry_juice: {name: 'Zumo de baya', heal: 20},
	fresh_water: {name: 'Agua fresca', heal: 30},
	soda_pop: {name: 'Refresco', heal: 50},
	lemonade: {name: 'Limonada', heal: 70},
	moomoo_milk: {name: 'Leche Mu-mu', heal: 100},
	energy_powder: {name: 'Polvo energía', heal: 60},
	energy_root: {name: 'Raíz energía', heal: 120},
	heal_powder: {name: 'Polvo curación', cure: ALL_STATUS},
	revival_herb: {name: 'Hierba revivir', revive: 1},
};
const shortId = id => String(id || '').replace(/^cobblemon:/, '');
const itemDef = id => ITEMS[shortId(id)] || null;
/** Para la web: {id completo: {name, kind}} */
function catalog() {
	const kind = d => d.revive ? 'revive' : d.boost || d.volatile || d.sideCondition ? 'battle' : d.cure && !d.heal && !d.healRatio ? 'status' : 'heal';
	return Object.fromEntries(Object.entries(ITEMS).map(([k, d]) => [`cobblemon:${k}`, {name: d.name, kind: kind(d)}]));
}

/**
 * Comprueba si el objeto sirve ahora. Devuelve null si vale o el motivo en español.
 * pos = posición en el campo del Pokémon que gasta su turno; target = índice (0..) en side.pokemon.
 */
function checkItem(side, pos, id, target) {
	const d = itemDef(id);
	if (!d) return 'ese objeto no se puede usar en combate';
	const actor = side.active[pos];
	if (!actor || actor.fainted) return 'ese Pokémon no puede actuar';
	const mon = side.pokemon[target];
	if (!mon) return 'objetivo inválido';
	if (d.boost || d.volatile || d.sideCondition) {
		if (mon !== actor) return 'este objeto solo se usa en el Pokémon que está combatiendo';
		if (d.boost && mon.boosts[d.boost] >= 6) return 'esa característica ya no puede subir más';
		if (d.volatile && mon.volatiles[d.volatile]) return 'ya tiene ese efecto';
		if (d.sideCondition && side.sideConditions[d.sideCondition]) return 'ya está activo';
		return null;
	}
	if (d.revive) {
		if (!mon.fainted) return 'solo sirve con un Pokémon debilitado';
		if (side.active.includes(mon)) return 'no se puede revivir a un Pokémon que está en el campo';
		return null;
	}
	if (mon.fainted) return 'ese Pokémon está debilitado';
	const healUseful = (d.heal || d.healRatio) && mon.hp < mon.maxhp;
	const cureUseful = d.cure && d.cure.includes(mon.status);
	const confUseful = d.confusion && mon.volatiles.confusion;
	if (healUseful || cureUseful || confUseful) return null;
	return (d.heal || d.healRatio) && !d.cure ? 'ya tiene la vida al máximo' : 'no tendría ningún efecto';
}

/** Aplica el efecto (ya comprobado). Imita los scripts de Cobblemon. */
function applyItem(battle, side, pos, id, target, playerName) {
	const d = itemDef(id);
	const mon = side.pokemon[target];
	battle.add('cwitem', side.id, playerName || side.name, d.name, mon.name);
	if (d.revive) {
		mon.fainted = false;
		mon.faintQueued = false;
		mon.subFainted = false;
		side.pokemonLeft++;
		mon.hp = 1;
		mon.cureStatus(true);
		mon.sethp(Math.max(1, Math.floor(d.revive * mon.maxhp)));
		battle.add('-heal', mon, mon.getHealth, '[from] item: ' + d.name);
		return;
	}
	if (d.heal || d.healRatio) {
		const amount = d.heal === 'full' ? mon.maxhp - mon.hp : d.healRatio ? Math.floor(mon.maxhp * d.healRatio) : d.heal;
		if (mon.hp < mon.maxhp && mon.heal(amount)) battle.add('-heal', mon, mon.getHealth, '[from] item: ' + d.name);
	}
	if (d.cure && d.cure.includes(mon.status)) mon.cureStatus(true);
	if (d.confusion && mon.volatiles.confusion) { mon.removeVolatile('confusion'); battle.add('-end', mon, 'confusion'); }
	if (d.boost) battle.boost({[d.boost]: 2}, mon, null, {effectType: 'Item', name: d.name, id: shortId(id)});
	if (d.volatile) mon.addVolatile(d.volatile);
	if (d.sideCondition) side.addSideCondition(d.sideCondition, mon);
}

// ---------- parche de Showdown (una sola vez) ----------
if (!Side.prototype._cwPatched) {
	Side.prototype._cwPatched = true;
	const origChoose = Side.prototype.choose;
	const origPass = Side.prototype.choosePass;
	Side.prototype.choosePass = function () {
		// Solo el servidor activa esto, para la posición que usa el objeto.
		if (this.cwAllowPass != null && this.requestState === 'move' && this.choice.actions.length === this.cwAllowPass) {
			this.cwAllowPass = null;
			this.choice.actions.push({choice: 'pass'});
			return true;
		}
		return origPass.call(this);
	};
	Side.prototype.choose = function (input) {
		const pend = this.cwItem;
		if (!pend) return origChoose.call(this, input);
		this.cwItem = null;
		this.cwAllowPass = pend.pos;
		let ok = false;
		try { ok = origChoose.call(this, input); } finally { this.cwAllowPass = null; }
		if (ok && this.isChoiceDone() && this.choice.actions[pend.pos]?.choice === 'pass') {
			const why = checkItem(this, pend.pos, pend.item, pend.target);
			if (why) { pend.result = why; this.clearChoice(); return this.emitChoiceError(`[Invalid choice] ${why}`); }
			try {
				applyItem(this.battle, this, pend.pos, pend.item, pend.target, pend.playerName);
				pend.result = 'ok';
			} catch (e) {
				console.error(e);
				pend.result = 'error interno';
				this.clearChoice();
				return this.emitChoiceError('[Invalid choice] error interno');
			}
		} else {
			pend.result = pend.result || 'elección rechazada';
			if (ok) { this.clearChoice(); return this.emitChoiceError('[Invalid choice] elección incompleta'); }
		}
		return ok;
	};
}

module.exports = {ITEMS, itemDef, shortId, catalog, checkItem, applyItem};
