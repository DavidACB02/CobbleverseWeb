'use strict';
/**
 * Limpieza y validación de equipos que llegan del mod puente.
 * El mod ya envía ids de Showdown (Cobblemon usa los mismos), pero el pack puede añadir
 * especies, movimientos u objetos que el simulador no conoce: esos se descartan con un motivo.
 */
const {Dex, toID} = require('pokemon-showdown');

const STATS = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'];
const clampInt = (v, lo, hi, d) => {
	const n = Number.isFinite(+v) ? Math.trunc(+v) : d;
	return Math.min(hi, Math.max(lo, n));
};

function cleanSet(raw) {
	const problems = [];
	const species = Dex.species.get(String(raw.species || ''));
	if (!species.exists) return {set: null, problems: [`especie desconocida: ${raw.species}`]};

	const moves = [];
	for (const m of (Array.isArray(raw.moves) ? raw.moves : []).slice(0, 4)) {
		const move = Dex.moves.get(String(m));
		if (move.exists) moves.push(move.id);
		else problems.push(`movimiento desconocido: ${m}`);
	}
	if (!moves.length) return {set: null, problems: [...problems, 'sin movimientos válidos']};

	let item = '';
	if (raw.item) {
		const it = Dex.items.get(String(raw.item));
		if (it.exists) item = it.id;
		else problems.push(`objeto desconocido: ${raw.item}`);
	}
	let ability = toID(raw.ability || '');
	if (!Dex.abilities.get(ability).exists) {
		problems.push(`habilidad desconocida: ${raw.ability}, se usa la primera de la especie`);
		ability = toID(species.abilities[0]);
	}
	const nature = Dex.natures.get(String(raw.nature || 'Hardy'));
	const evs = {}, ivs = {};
	for (const s of STATS) {
		evs[s] = clampInt(raw.evs?.[s], 0, 252, 0);
		ivs[s] = clampInt(raw.ivs?.[s], 0, 31, 31);
	}
	const tera = Dex.types.get(String(raw.teraType || species.types[0]));
	return {
		set: {
			name: String(raw.name || '').slice(0, 18).replace(/[|\]\n]/g, ''),
			species: species.name,
			item, ability, moves,
			nature: nature.exists ? nature.name : 'Hardy',
			evs, ivs,
			level: clampInt(raw.level, 1, 100, 50),
			gender: ['M', 'F', 'N'].includes(raw.gender) ? raw.gender : '',
			shiny: !!raw.shiny,
			happiness: clampInt(raw.happiness, 0, 255, 255),
			teraType: tera.exists ? tera.name : species.types[0],
			pokeball: String(raw.pokeball || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 40) || 'poke_ball',
		},
		problems,
	};
}

/** Devuelve {team, problems}; team tiene como máximo 6 sets válidos. */
function cleanTeam(rawTeam) {
	const team = [], problems = [];
	for (const [i, raw] of (Array.isArray(rawTeam) ? rawTeam : []).slice(0, 6).entries()) {
		const r = cleanSet(raw || {});
		if (r.set) team.push(r.set);
		for (const p of r.problems) problems.push(`#${i + 1} ${raw?.species ?? '?'}: ${p}`);
	}
	return {team, problems};
}

module.exports = {cleanTeam, cleanSet};
