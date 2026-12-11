'use strict';
/**
 * Colección completa de un jugador (equipo + PC), sets guardados y cambios pendientes hacia el juego.
 *
 * Reglas de seguridad (el juego siempre manda):
 *  - La web nunca crea ni copia Pokémon: solo pide MOVER los que el jugador ya tiene (por uuid)
 *    y cambiar movimientos por otros que ese Pokémon ya puede aprender (lista "learnable" que manda el mod).
 *  - Cada cambio lleva baseHash (huella de los uuids que había en el juego). Si al aplicarlo el mod ve
 *    otra huella (capturó, liberó, intercambió...), lo rechaza sin tocar nada.
 *  - Una instantánea vacía nunca borra una colección que tenía Pokémon (p. ej. al desconectarse).
 */
const crypto = require('crypto');
const {Dex, toID} = require('pokemon-showdown');
const {cleanSet} = require('./team');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MONS = 3000;
const MAX_SETS = 30;
const STATS = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'];
const int = (v, lo, hi, d) => {
	const n = Number.isFinite(+v) ? Math.trunc(+v) : d;
	return Math.min(hi, Math.max(lo, n));
};
const str = (v, max) => String(v ?? '').slice(0, max);

/** Normaliza un Pokémon que llega del mod. Devuelve null si no tiene uuid válido. */
function sanitizeMon(raw) {
	if (!raw || !UUID_RE.test(String(raw.uuid || ''))) return null;
	const uuid = String(raw.uuid).toLowerCase();
	const l = raw.loc || {};
	const loc = l.type === 'pc'
		? {type: 'pc', box: int(l.box, 0, 999, 0), slot: int(l.slot, 0, 999, 0)}
		: {type: 'party', slot: int(l.slot, 0, 5, 0)};
	const {set: battleSet, problems} = cleanSet(raw);
	const species = Dex.species.get(str(raw.species, 60));
	const moves = (Array.isArray(raw.moves) ? raw.moves : []).slice(0, 4).map(m => toID(m)).filter(Boolean);
	const learnable = [...new Set([...moves, ...(Array.isArray(raw.learnable) ? raw.learnable : []).slice(0, 600).map(m => toID(m)).filter(Boolean)])];
	const evs = {}, ivs = {};
	for (const s of STATS) { evs[s] = int(raw.evs?.[s], 0, 252, 0); ivs[s] = int(raw.ivs?.[s], 0, 31, 31); }
	return {
		uuid, loc,
		fainted: !!raw.fainted,
		species: species.exists ? species.name : str(raw.species, 60),
		name: str(raw.name, 18),
		level: int(raw.level, 1, 100, 1),
		shiny: !!raw.shiny,
		gender: ['M', 'F', 'N'].includes(raw.gender) ? raw.gender : '',
		item: str(raw.item, 60), ability: str(raw.ability, 60), nature: str(raw.nature, 20),
		ball: String(raw.pokeball || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 40) || 'poke_ball',
		moves, learnable, evs, ivs,
		battleSet, problems,
	};
}

const partyOf = mons => mons.filter(m => m.loc.type === 'party').sort((a, b) => a.loc.slot - b.loc.slot);

/**
 * Procesa una instantánea del mod. Formato nuevo: {pokemon:[...], storageHash}.
 * Formato antiguo (solo equipo): {party:[...]} -> se trata como equipo sin PC.
 */
function ingestSnapshot(prev, data) {
	let rawList, legacy = false;
	if (Array.isArray(data.pokemon)) rawList = data.pokemon.slice(0, MAX_MONS);
	else { legacy = true; rawList = (Array.isArray(data.party) ? data.party : []).slice(0, 6).map((p, i) => ({...p, uuid: UUID_RE.test(String(p?.uuid || '')) ? p.uuid : crypto.randomUUID(), loc: {type: 'party', slot: i}})); }

	const seen = new Set(), mons = [];
	for (const raw of rawList) {
		const m = sanitizeMon(raw);
		if (m && !seen.has(m.uuid)) { seen.add(m.uuid); mons.push(m); }
	}
	if (!mons.length && prev?.pokemon?.length && !data.allowEmpty) return {ignored: true, accepted: 0, problems: []};

	const party = partyOf(mons);
	const team = [], problems = [];
	for (const m of party) {
		if (m.fainted) continue;
		if (m.battleSet) team.push(m.battleSet);
		for (const p of m.problems) problems.push(`${m.species}: ${p}`);
	}
	const storageHash = legacy ? null : str(data.storageHash, 128) || null;
	const pcBoxes = int(data.pcBoxes, 0, 999, 0);
	const patch = {pokemon: mons, team: team.slice(0, 6), problems, storageHash, pcBoxes, updatedAt: new Date().toISOString()};
	return {patch, accepted: team.length, problems};
}

/** Lo que ve el propio jugador en la web. */
function privateView(p) {
	if (!p) return null;
	const pokemon = (p.pokemon || []).map(({battleSet, problems, ...m}) => {
		const sp = Dex.species.get(m.species);
		const ab = Dex.abilities.get(m.ability), it = Dex.items.get(m.item);
		return {...m, types: sp.exists ? sp.types : [], abilityName: ab.exists ? ab.name : m.ability, itemName: it.exists ? it.name : m.item};
	});
	// Nombres y tipos de movimientos para la web (el mod manda ids).
	const moveNames = {}, moveTypes = {};
	for (const m of pokemon) for (const id of m.learnable) if (!moveNames[id]) {
		const mv = Dex.moves.get(id);
		moveNames[id] = mv.exists ? mv.name : id;
		if (mv.exists) moveTypes[id] = mv.type;
	}
	return {
		uuid: p.uuid, name: p.name, team: p.team || [], problems: p.problems || [], updatedAt: p.updatedAt || null,
		pokemon, moveNames, moveTypes, pcBoxes: p.pcBoxes || 0,
		canEdit: !!p.storageHash,
		sets: p.sets || [], pending: p.pending || null, lastResult: p.lastResult || null,
	};
}

function err(text) { const e = new Error(text); e.userFacing = true; throw e; }

/**
 * Crea un cambio pendiente a partir de lo que pide la web.
 * req = {party: [uuid x1..6], moves: {uuid: [moveId x1..4]}}
 */
function makePlan(p, req) {
	if (!p?.storageHash) err('Tu colección aún no se ha sincronizado con la versión nueva del mod. Entra al servidor.');
	const byId = new Map((p.pokemon || []).map(m => [m.uuid, m]));
	const party = (Array.isArray(req.party) ? req.party : []).map(u => String(u).toLowerCase());
	if (party.length < 1 || party.length > 6) err('El equipo debe tener entre 1 y 6 Pokémon.');
	if (new Set(party).size !== party.length) err('Hay Pokémon repetidos en el equipo.');
	for (const u of party) if (!byId.has(u)) err('Uno de esos Pokémon ya no está en tu colección. Recarga la página.');

	const moves = {};
	for (const [u, list] of Object.entries(req.moves && typeof req.moves === 'object' ? req.moves : {})) {
		const m = byId.get(String(u).toLowerCase());
		if (!m) err('Uno de esos Pokémon ya no está en tu colección. Recarga la página.');
		const ids = (Array.isArray(list) ? list : []).map(x => toID(x));
		if (ids.length < 1 || ids.length > 4) err(`${m.name || m.species}: elige entre 1 y 4 movimientos.`);
		if (new Set(ids).size !== ids.length) err(`${m.name || m.species}: hay movimientos repetidos.`);
		for (const id of ids) if (!m.learnable.includes(id)) err(`${m.name || m.species} no puede aprender ${id} en el juego.`);
		if (ids.join(',') !== m.moves.join(',')) moves[m.uuid] = ids;
	}
	const currentParty = partyOf(p.pokemon || []).map(m => m.uuid);
	if (party.join(',') === currentParty.join(',') && !Object.keys(moves).length) err('No hay cambios que guardar.');
	return {
		id: crypto.randomBytes(6).toString('hex'),
		createdAt: new Date().toISOString(),
		baseHash: p.storageHash,
		party, moves,
	};
}

/** Guarda (o reemplaza por nombre) un set. Devuelve la lista nueva. */
function saveSet(p, req) {
	const name = str(req.name, 30).trim().replace(/[<>]/g, '');
	if (!name) err('Ponle un nombre al set.');
	const owned = new Set((p.pokemon || []).map(m => m.uuid));
	const members = (Array.isArray(req.members) ? req.members : []).map(u => String(u).toLowerCase());
	if (members.length < 1 || members.length > 6) err('Un set tiene entre 1 y 6 Pokémon.');
	if (new Set(members).size !== members.length) err('Hay Pokémon repetidos en el set.');
	for (const u of members) if (!owned.has(u)) err('Uno de esos Pokémon ya no está en tu colección.');
	const sets = (p.sets || []).filter(s => s.name.toLowerCase() !== name.toLowerCase());
	if (sets.length >= MAX_SETS) err(`Máximo ${MAX_SETS} sets.`);
	sets.push({id: crypto.randomBytes(5).toString('hex'), name, members, savedAt: new Date().toISOString()});
	return sets;
}

module.exports = {sanitizeMon, ingestSnapshot, privateView, makePlan, saveSet, partyOf, UUID_RE};
