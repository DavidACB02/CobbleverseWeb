'use strict';
/**
 * Backend del prototipo: web + API del mod puente + WebSocket de combates.
 *
 * Variables de entorno:
 *   PORT              puerto HTTP (por defecto 8080)
 *   HOST              interfaz (por defecto 0.0.0.0)
 *   BRIDGE_SECRET     secreto compartido con el mod puente (obligatorio)
 *   DATA_FILE         archivo JSON de datos (por defecto ./data/store.json)
 *   TURN_TIMEOUT_MS   tiempo por elección, 0 = sin límite (por defecto 90000)
 *   COOKIE_SECURE     "1" si se sirve por HTTPS (Funnel o VPS con TLS)
 *   BRIDGE_PORT       si se define, la API del mod (/bridge/*) solo se atiende en este puerto,
 *                     escuchando en 127.0.0.1, y deja de existir en el puerto público (recomendado con Funnel)
 *   CLAIM_AMOUNT      recompensa que se reclama desde la web (por defecto 500; 0 = desactivada)
 *   CLAIM_EVERY_MIN   minutos entre recompensas, por jugador (por defecto 20)
 *   SPRITES_DIR       carpeta con sprites propios (front/, back/, shiny/, back-shiny/, <id>.png);
 *                     si no se define se usan los de play.pokemonshowdown.com (solo para uso privado)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {WebSocketServer} = require('ws');
const {Store} = require('./store');
const {ingestSnapshot, privateView, makePlan, saveSet, UUID_RE} = require('./collection');
const {BattleRoom, sideOf} = require('./battle-room');
const {createEcon} = require('./econ');
const {createBets} = require('./bets');
const {createTournaments} = require('./tournament');
const {createClaims, claimEnv} = require('./claim');
const {createAuth} = require('./auth');

/** Configuración de torneos desde variables de entorno (opcionales). */
function tournamentEnv() {
	const e = process.env, c = {};
	if (e.TOURNEY_MIN_PLAYERS) c.minPlayers = Number(e.TOURNEY_MIN_PLAYERS);
	if (e.TOURNEY_SIGNUP_MIN) c.signupMs = Number(e.TOURNEY_SIGNUP_MIN) * 60_000;
	if (e.TOURNEY_NOSHOW_MIN) c.noShowMs = Number(e.TOURNEY_NOSHOW_MIN) * 60_000;
	if (e.TOURNEY_PRIZES) c.prizes = e.TOURNEY_PRIZES.split(',').map(Number).filter(n => n >= 0);
	if (e.TOURNEY_REST_PRIZE) c.restPrize = Number(e.TOURNEY_REST_PRIZE);
	return c;
}

function createServer(opts = {}) {
	const secret = opts.bridgeSecret ?? process.env.BRIDGE_SECRET;
	if (!secret || secret.length < 16) throw new Error('BRIDGE_SECRET debe tener al menos 16 caracteres');
	const store = opts.store ?? new Store(opts.dataFile ?? process.env.DATA_FILE ?? path.join(__dirname, '..', 'data', 'store.json'));
	const turnTimeoutMs = opts.turnTimeoutMs ?? Number(process.env.TURN_TIMEOUT_MS ?? 90000);
	const cookieSecure = opts.cookieSecure ?? process.env.COOKIE_SECURE === '1';
	const publicDir = path.join(__dirname, '..', 'public');
	const bridgePort = opts.bridgePort ?? (process.env.BRIDGE_PORT ? Number(process.env.BRIDGE_PORT) : null);
	const spritesDir = opts.spritesDir ?? process.env.SPRITES_DIR ?? null;

	/** Códigos de vinculación pendientes: código -> {token, expires} */
	const linkCodes = new Map();
	/** uuid -> Set<WebSocket> */
	const sockets = new Map();
	/** id -> {from, to, expires} */
	const challenges = new Map();
	/** id -> {room, p1, p2} (p1/p2 = uuid) */
	const battles = new Map();
	/** uuid -> battleId */
	const inBattle = new Map();

	// ---------- utilidades ----------
	const json = (res, code, body, headers = {}) => {
		res.writeHead(code, {'content-type': 'application/json', 'cache-control': 'no-store', ...headers});
		res.end(JSON.stringify(body));
	};
	const readBody = (req, limit = 256 * 1024) => new Promise((resolve, reject) => {
		let size = 0; const chunks = [];
		req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
	const parseCookies = h => Object.fromEntries((h || '').split(';').map(s => s.trim().split('=')).filter(p => p.length === 2));
	const sessionToken = req => parseCookies(req.headers.cookie).cw_session || null;
	const newToken = () => crypto.randomBytes(24).toString('base64url');
	const sessionCookie = t => `cw_session=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 90}${cookieSecure ? '; Secure' : ''}`;

	/** Firma: hex(HMAC-SHA256(secret, timestamp + "." + body)); se rechaza si el reloj difiere más de 60 s. */
	function verifyBridge(req, body) {
		const ts = Number(req.headers['x-cw-timestamp']);
		const sig = String(req.headers['x-cw-signature'] || '');
		if (!ts || Math.abs(Date.now() / 1000 - ts) > 60) return false;
		const expected = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
		return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
	}

	const publicPlayer = privateView;

	// ---------- inicio de sesión con contraseña (ver auth.js) ----------
	const auth = createAuth({store});
	/** IP real del visitante. Con Funnel llega por el proxy local de Tailscale, que añade X-Forwarded-For. */
	function clientIp(req) {
		const ra = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
		const loop = ra === '127.0.0.1' || ra === '::1';
		const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
		if (loop) return xff.length ? xff[xff.length - 1] : null; // sin cabecera no sabemos la IP: solo cuentan los límites por cuenta y global
		return ra || null;
	}
	/** Las peticiones que cambian algo de la cuenta deben ser JSON: un formulario de otra web no puede enviarlas. */
	const isJson = req => /^application\/json\b/i.test(String(req.headers['content-type'] || ''));
	const readJson = async req => { const b = await readBody(req, 4096); return b ? JSON.parse(b) : {}; };
	/** Cierra los WebSockets cuya sesión ya no existe (tras cambiar la contraseña o cerrar sesiones). */
	function kickStale(uuid) {
		for (const ws of sockets.get(uuid) || []) if (!store.data.sessions[ws.cwToken]) ws.close(4001, 'sesión cerrada');
	}
	function accountView(uuid, token) {
		const p = store.getPlayer(uuid);
		const ss = store.sessionsOf(uuid);
		return {hasPassword: !!p?.auth?.hash, passwordSetAt: p?.auth?.setAt || null,
			sessions: {link: ss.filter(s => s.via === 'link').length, password: ss.filter(s => s.via === 'password').length},
			thisSession: ss.find(s => s.token === token)?.via || null};
	}
	const pushMe = uuid => sendTo(uuid, {type: 'me', player: publicPlayer(store.getPlayer(uuid))});

	// ---------- objetos y dinero del juego (ver econ.js y WebOps.kt en el mod) ----------
	const econ = opts.econ ?? createEcon({store, sendTo: (u, m) => sendTo(u, m), onStatus: u => sendTo(u, {type: 'econ', econ: econ.view(u)})});
	const pushEcon = uuid => sendTo(uuid, {type: 'econ', econ: econ.view(uuid)});
	const bets = createBets({store, econ, sendTo: (u, m) => sendTo(u, m)});
	if (opts.recoverBets !== false) setTimeout(() => bets.recover(), 0);
	// ---------- torneos todos contra todos (ver tournament.js) ----------
	const tournaments = createTournaments({store, econ,
		sendTo: (u, m) => sendTo(u, m),
		broadcast: m => { for (const u of sockets.keys()) sendTo(u, m); },
		isOnline: u => sockets.has(u),
		isBusy: u => inBattle.has(u),
		canFight: u => store.getPlayer(u)?.team?.length ? null : 'No tienes equipo sincronizado (entra al juego con Pokémon sanos en el equipo).',
		startMatch: (a, b, onEnd, title) => startBattle('singles', [a], [b], null, {onEnd, title}),
		nameOf: u => store.getPlayer(u)?.name,
		config: opts.tournament || tournamentEnv(),
	});
	if (opts.recoverBets !== false) tournaments.recover();
	// ---------- recompensa cada 20 minutos (ver claim.js) ----------
	const claims = createClaims({store, econ, sendTo: (u, m) => sendTo(u, m), config: opts.claim || claimEnv()});
	/** Tras curar en el juego: los Pokémon del equipo dejan de estar debilitados también en la web. */
	function markPartyHealed(uuid) {
		const p = store.getPlayer(uuid);
		if (!p?.pokemon) return;
		const party = p.pokemon.filter(m => m.loc.type === 'party').sort((a, b) => a.loc.slot - b.loc.slot);
		for (const m of party) m.fainted = false;
		store.upsertPlayer(uuid, {pokemon: p.pokemon, team: party.map(m => m.battleSet).filter(Boolean).slice(0, 6)});
		pushMe(uuid);
		broadcastLobby();
	}

	function sendTo(uuid, msg) {
		const set = sockets.get(uuid);
		if (!set) return;
		const data = JSON.stringify(msg);
		for (const ws of set) if (ws.readyState === 1) ws.send(data);
	}
	function broadcastLobby() {
		const online = [...sockets.keys()].map(u => store.getPlayer(u)).filter(Boolean)
			.map(p => ({uuid: p.uuid, name: p.name, teamSize: (p.team || []).length, busy: inBattle.has(p.uuid)}));
		for (const uuid of sockets.keys()) sendTo(uuid, {type: 'lobby', players: online});
	}

	// ---------- combates ----------
	/** 2 vs 1: cuántos Pokémon lleva cada miembro de la pareja (el que va solo reparte sus 6 en dos mitades). */
	const PAIR_SIZE_2V1 = opts.pairSize2v1 ?? Number(process.env.PAIR_SIZE_2V1 || 3);
	const MODE_LABEL = {singles: 'Individual', doubles: 'Dobles', multi: 'Parejas 2 vs 2', '2v1': '2 vs 1'};

	/**
	 * Reparte a los jugadores en plazas de Showdown.
	 * sideA/sideB = listas de uuids. Devuelve {mode, players: {p1..p4: {uuid, name, team}}}.
	 */
	function assignSlots(mode, sideA, sideB) {
		const P = u => store.getPlayer(u);
		const half = (team, i) => { const h = Math.ceil(team.length / 2); return i ? team.slice(h) : team.slice(0, h); };
		const slot = (u, team) => ({uuid: u, name: P(u).name, team});
		if (mode === 'singles' || mode === 'doubles') return {mode, players: {p1: slot(sideA[0], P(sideA[0]).team), p2: slot(sideB[0], P(sideB[0]).team)}};
		if (mode === 'multi') return {mode, players: {
			p1: slot(sideA[0], P(sideA[0]).team), p3: slot(sideA[1], P(sideA[1]).team),
			p2: slot(sideB[0], P(sideB[0]).team), p4: slot(sideB[1], P(sideB[1]).team)}};
		// 2 vs 1: el que va solo ocupa las dos plazas de su bando, cada una con la mitad de su equipo.
		const pairTeam = u => P(u).team.slice(0, PAIR_SIZE_2V1 > 0 ? PAIR_SIZE_2V1 : 6);
		const [pairSide, soloSide, soloFirst] = sideA.length === 2 ? [sideA, sideB, false] : [sideB, sideA, true];
		const solo = soloSide[0], soloTeam = P(solo).team;
		const pair = [slot(pairSide[0], pairTeam(pairSide[0])), slot(pairSide[1], pairTeam(pairSide[1]))];
		const soloSlots = [slot(solo, half(soloTeam, 0)), slot(solo, half(soloTeam, 1))];
		const [s1, s2] = soloFirst ? [soloSlots, pair] : [pair, soloSlots];
		return {mode: 'multi', players: {p1: s1[0], p3: s1[1], p2: s2[0], p4: s2[1]}};
	}

	function startBattle(gameMode, sideA, sideB, bet = null, extra = {}) {
		const id = crypto.randomBytes(6).toString('hex');
		// Los equipos se congelan aquí: los cambios posteriores en el juego no afectan a este combate.
		const {mode, players} = assignSlots(gameMode, sideA, sideB);
		const room = new BattleRoom({id, turnTimeoutMs, mode,
			players: Object.fromEntries(Object.entries(players).map(([s, p]) => [s, {name: p.name, team: p.team}]))});
		const side = Object.fromEntries(Object.entries(players).map(([s, p]) => [s, p.uuid]));
		const people = [...new Set(Object.values(side))];
		/** Plazas de cada jugador (el que va solo en 2 vs 1 tiene dos). */
		const slotsOf = u => Object.keys(side).filter(s => side[s] === u);
		// Poké Ball de cada Pokémon (por mote o especie, como aparece en el registro del combate).
		const ballMap = t => Object.fromEntries((t || []).map(x => [x.name || x.species, x.pokeball || 'poke_ball']));
		const balls = Object.fromEntries(Object.entries(players).map(([s, p]) => [s, ballMap(p.team)]));
		const names = Object.fromEntries(Object.entries(players).map(([s, p]) => [s, p.name]));
		const b = {room, side, balls, names, mode: gameMode, slotsOf, people, bet, title: extra.title || null};
		battles.set(id, b);
		for (const u of people) inBattle.set(u, id);
		for (const u of people) sendTo(u, battleStartMsg(id, b, u));
		room.on('request', (slot, req) => sendTo(side[slot], {type: 'request', battleId: id, slot, request: req}));
		// El registro se manda una vez por persona (desde su primera plaza) para no duplicarlo en 2 vs 1.
		room.on('update', (slot, text) => { if (slotsOf(side[slot])[0] === slot) sendTo(side[slot], {type: 'log', battleId: id, text}); });
		room.on('choiceError', (slot, err) => sendTo(side[slot], {type: 'choiceError', battleId: id, slot, error: err}));
		room.on('timeout', slot => sendTo(side[slot], {type: 'timeout', battleId: id, slot}));
		room.on('end', winnerName => {
			for (const u of people) {
				const youWon = room.winnerSide ? sideOf(slotsOf(u)[0]) === room.winnerSide : null;
				sendTo(u, {type: 'battleEnd', battleId: id, winner: winnerName, youWon});
				inBattle.delete(u);
			}
			if (extra.onEnd) {
				const w = room.winnerSide ? people.find(u => sideOf(slotsOf(u)[0]) === room.winnerSide) : null;
				try { extra.onEnd(w || 'draw'); } catch (e) { console.error(e); }
			}
			if (bet) {
				// 1 contra 1: el ganador es el único jugador de su bando.
				const winnerUuid = room.winnerSide ? people.find(u => sideOf(slotsOf(u)[0]) === room.winnerSide) : null;
				bets.settle(bet, winnerUuid || null, winnerUuid ? null : 'empate');
			}
			const record = {id, mode: gameMode, p1: room.sideName(1), p2: room.sideName(2), winner: winnerName, endedAt: new Date().toISOString(), bet: !!bet};
			for (const u of people) store.upsertPlayer(u, {history: [record, ...(store.getPlayer(u).history || [])].slice(0, 20)});
			setTimeout(() => battles.delete(id), 60_000);
			broadcastLobby();
		});
		broadcastLobby();
		return id;
	}
	function battleStartMsg(id, b, u, resumed = false) {
		const mySlots = b.slotsOf(u);
		const mySide = sideOf(mySlots[0]);
		const foes = [...new Set(Object.keys(b.side).filter(s => sideOf(s) !== mySide).map(s => b.names[s]))];
		return {type: 'battleStart', battleId: id, mode: b.mode, slot: mySlots[0], mySlots, names: b.names, opponent: foes.join(' y '),
			timeoutMs: turnTimeoutMs, balls: b.balls, resumed, bet: !!b.bet, title: b.title};
	}

	/** Valida y normaliza una petición de combate. Devuelve {mode, sideA, sideB} o lanza un error para el usuario. */
	function parseChallenge(uuid, msg) {
		const mode = MODE_LABEL[msg.mode] ? msg.mode : 'singles';
		const allies = (Array.isArray(msg.allies) ? msg.allies : []).map(String);
		const foes = (Array.isArray(msg.foes) ? msg.foes : msg.to ? [msg.to] : []).map(String);
		const sideA = [uuid, ...allies], sideB = foes;
		const need = {singles: [[1, 1]], doubles: [[1, 1]], multi: [[2, 2]], '2v1': [[2, 1], [1, 2]]}[mode];
		if (!need.some(([a, b]) => sideA.length === a && sideB.length === b)) userErr('Elige bien los jugadores de cada bando.');
		const all = [...sideA, ...sideB];
		if (new Set(all).size !== all.length) userErr('Un jugador no puede estar dos veces.');
		for (const u of all) {
			const p = store.getPlayer(u);
			if (!p || !sockets.has(u)) userErr('Alguno de esos jugadores no está conectado.');
			if (!p.team?.length) userErr(`${p.name} no tiene equipo sincronizado.`);
			if (inBattle.has(u)) userErr(`${p.name} ya está en un combate.`);
		}
		if (mode === '2v1') {
			const solo = sideA.length === 1 ? sideA[0] : sideB[0];
			if (store.getPlayer(solo).team.length < 2) userErr(`${store.getPlayer(solo).name} necesita al menos 2 Pokémon para ir solo en 2 vs 1.`);
		}
		return {mode, sideA, sideB};
	}
	const userErr = text => { const e = new Error(text); e.userFacing = true; throw e; };
	const describe = ch => ({mode: ch.mode, modeLabel: MODE_LABEL[ch.mode],
		sideA: ch.sideA.map(u => store.getPlayer(u)?.name), sideB: ch.sideB.map(u => store.getPlayer(u)?.name)});

	const str = v => String(v).slice(0, 300);
	function handleWsMessage(uuid, msg) {
		try { return handleWsMessageInner(uuid, msg); } catch (e) {
			if (e.userFacing) return sendTo(uuid, {type: 'notice', text: e.message});
			console.error(e);
		}
	}
	function handleWsMessageInner(uuid, msg) {
		const me = store.getPlayer(uuid);
		switch (msg.type) {
		case 'challenge': {
			const {mode, sideA, sideB} = parseChallenge(uuid, msg);
			const id = crypto.randomBytes(6).toString('hex');
			const ch = {id, from: uuid, mode, sideA, sideB, waiting: new Set([...sideA, ...sideB].filter(u => u !== uuid)), expires: Date.now() + 90_000};
			if (msg.bet) {
				if (!((mode === 'singles' || mode === 'doubles') && sideA.length === 1 && sideB.length === 1)) userErr('Solo se puede apostar en combates 1 contra 1 (individual o dobles).');
				ch.a = sideA[0]; ch.b = sideB[0];
				ch.bet = bets.makeOffer(ch, uuid, msg.bet);
				ch.expires = Date.now() + 180_000;
			}
			challenges.set(id, ch);
			for (const u of ch.waiting) sendTo(u, {type: 'challenged', challengeId: id, from: me.name, ...describe(ch), bet: ch.bet ? bets.describeOffer(ch) : null, youAre: 'b'});
			sendTo(uuid, {type: 'notice', text: `Desafío (${MODE_LABEL[mode]}) enviado. Empieza cuando acepten todos.`});
			return;
		}
		case 'counterBet': {
			const ch = challenges.get(String(msg.challengeId));
			if (!ch || !ch.a || !ch.waiting.has(uuid) || ch.expires < Date.now()) return sendTo(uuid, {type: 'notice', text: 'El desafío ya no es válido.'});
			const bet = bets.makeOffer(ch, uuid, msg.bet);
			ch.bet = bet;
			const other = uuid === ch.a ? ch.b : ch.a;
			ch.waiting = new Set([other]);
			ch.expires = Date.now() + 180_000;
			sendTo(uuid, {type: 'notice', text: bet ? 'Contraoferta enviada.' : 'Has quitado la apuesta: se propone el combate sin apostar.'});
			sendTo(other, {type: 'challenged', challengeId: ch.id, from: me.name, ...describe(ch), counter: true, bet: bet ? bets.describeOffer(ch) : null, youAre: other === ch.a ? 'a' : 'b'});
			return;
		}
		case 'accept': case 'decline': {
			const ch = challenges.get(String(msg.challengeId));
			if (!ch || !ch.waiting.has(uuid) || ch.expires < Date.now()) return sendTo(uuid, {type: 'notice', text: 'El desafío ya no es válido.'});
			const everyone = [...ch.sideA, ...ch.sideB];
			if (msg.type === 'decline') {
				challenges.delete(ch.id);
				for (const u of everyone) if (u !== uuid) sendTo(u, {type: 'notice', text: `${me.name} rechazó el desafío (${MODE_LABEL[ch.mode]}).`});
				return;
			}
			ch.waiting.delete(uuid);
			if (ch.waiting.size) {
				for (const u of everyone) sendTo(u, {type: 'notice', text: `${me.name} acepta. Faltan ${ch.waiting.size} por aceptar.`});
				return;
			}
			challenges.delete(ch.id);
			if (everyone.some(u => inBattle.has(u) || !sockets.has(u))) {
				for (const u of everyone) sendTo(u, {type: 'notice', text: 'No se pudo empezar: alguien se desconectó o ya está en otro combate.'});
				return;
			}
			if (!ch.bet) { startBattle(ch.mode, ch.sideA, ch.sideB); return; }
			// Con apuesta: primero el depósito de los dos; mientras, nadie puede entrar en otro combate.
			for (const u of everyone) { inBattle.set(u, 'apuesta'); sendTo(u, {type: 'notice', text: 'Apuesta aceptada. Guardando lo apostado en depósito...'}); }
			broadcastLobby();
			bets.escrow(ch).then(bet => {
				for (const u of everyone) inBattle.delete(u);
				if (everyone.some(u => !sockets.has(u))) {
					bets.settle(bet, null, 'alguien se desconectó antes de empezar');
					for (const u of everyone) sendTo(u, {type: 'notice', text: 'No se pudo empezar: alguien se desconectó. Se devuelve la apuesta.'});
					return broadcastLobby();
				}
				startBattle(ch.mode, ch.sideA, ch.sideB, bet);
			}).catch(e => {
				for (const u of everyone) { inBattle.delete(u); sendTo(u, {type: 'notice', text: e.userFacing ? e.message : 'Error con la apuesta; no se ha apostado nada.'}); }
				if (!e.userFacing) console.error(e);
				broadcastLobby();
			});
			return;
		}
		case 'savePlan': case 'deploySet': {
			let req = msg;
			if (msg.type === 'deploySet') {
				const set = (me.sets || []).find(x => x.id === String(msg.setId));
				if (!set) return sendTo(uuid, {type: 'notice', text: 'Ese set ya no existe.'});
				req = {party: set.members, moves: {}};
			}
			const plan = makePlan(me, req);
			store.upsertPlayer(uuid, {pending: plan});
			pushMe(uuid);
			return sendTo(uuid, {type: 'notice', text: 'Cambios guardados. Se aplicarán en el juego en cuanto estés conectado y fuera de combate.'});
		}
		case 'cancelPlan': {
			if (!me.pending) return;
			store.upsertPlayer(uuid, {pending: null});
			pushMe(uuid);
			return sendTo(uuid, {type: 'notice', text: 'Cambios pendientes cancelados.'});
		}
		case 'saveSet': {
			store.upsertPlayer(uuid, {sets: saveSet(me, msg)});
			pushMe(uuid);
			return sendTo(uuid, {type: 'notice', text: 'Set guardado.'});
		}
		case 'deleteSet': {
			store.upsertPlayer(uuid, {sets: (me.sets || []).filter(x => x.id !== String(msg.setId))});
			return pushMe(uuid);
		}
		case 'tourOpen': return tournaments.open(uuid);
		case 'tourJoin': return tournaments.join(uuid);
		case 'tourLeave': return tournaments.leave(uuid);
		case 'claimReward': return claims.claim(uuid);
		case 'econRefresh': {
			econ.askStatus(uuid, true);
			return;
		}
		case 'buy': {
			const item = String(msg.item || '');
			const count = Math.trunc(Number(msg.count));
			const st = econ.getStatus(uuid);
			const entry = st?.shop.find(e => e.item === item);
			if (!entry || !econ.catalog[item]) userErr('Ese objeto no está a la venta.');
			if (!(count >= 1 && count <= 64)) userErr('Cantidad inválida (1 a 64).');
			if (st.money != null && BigInt(st.money) < BigInt(entry.price) * BigInt(count)) userErr('No tienes dinero suficiente.');
			sendTo(uuid, {type: 'notice', text: `Comprando ${count} × ${econ.itemName(item)}...`});
			econ.request('buy', uuid, {item, count}).then(r => sendTo(uuid, {type: 'notice',
				text: r.ok ? `Compra hecha: ${count} × ${econ.itemName(item)} por ${r.data?.spent ?? '?'}. Ya están en tu inventario del juego.` : `No se pudo comprar: ${r.error}`}));
			return;
		}
		case 'heal': {
			const st = econ.getStatus(uuid);
			if (st?.online) userErr('Solo puedes curar desde la web cuando NO estás conectado al juego. Ve a un Centro Pokémon.');
			if (inBattle.has(uuid)) userErr('Termina el combate primero.');
			sendTo(uuid, {type: 'notice', text: 'Curando tu equipo...'});
			econ.request('heal', uuid).then(r => {
				if (r.ok) markPartyHealed(uuid);
				sendTo(uuid, {type: 'notice', text: r.ok ? `Equipo curado en el juego por ${r.data?.spent ?? '?'}.` : `No se pudo curar: ${r.error}`});
			});
			return;
		}
		case 'useItem': {
			const id = String(msg.battleId);
			const b = battles.get(id);
			if (!b) return;
			const mine = b.slotsOf(uuid);
			const slot = msg.slot && mine.includes(String(msg.slot)) ? String(msg.slot) : mine[0];
			if (!slot) return;
			if (b.room.itemBusy[slot]) userErr('Espera: ya se está usando un objeto.');
			const item = String(msg.item || '');
			if (!econ.catalog[item]) userErr('Ese objeto no se puede usar en combate.');
			const st = econ.getStatus(uuid);
			if (!st || !(st.items[item] > 0)) userErr('No tienes ese objeto en el inventario del juego.');
			let prep;
			try { prep = b.room.prepareItem(slot, String(msg.choice || ''), item, msg.target); } catch (e) { userErr(`No se puede usar: ${e.message}.`); }
			b.room.holdForItem(slot);
			sendTo(uuid, {type: 'itemPending', battleId: id, slot, item, name: econ.itemName(item)});
			econ.request('consume', uuid, {item, count: 1}, {battleId: id, slot}, {
				onSlow: () => sendTo(uuid, {type: 'notice', text: 'El juego tarda en confirmar el objeto...'}),
			}).then(async r => {
				if (!r.ok) {
					b.room.releaseItem(slot);
					return sendTo(uuid, {type: 'itemResult', battleId: id, slot, ok: false, error: `No se pudo usar ${econ.itemName(item)}: ${r.error}`});
				}
				const st2 = econ.getStatus(uuid);
				if (st2?.items[item]) st2.items[item]--;
				const used = await b.room.useItem(slot, prep, me.name);
				if (used !== 'ok') {
					econ.refund(r.opId, used);
					return sendTo(uuid, {type: 'itemResult', battleId: id, slot, ok: false, error: `No se pudo usar ${econ.itemName(item)}: ${used}. Se te devolverá al inventario.`});
				}
				sendTo(uuid, {type: 'itemResult', battleId: id, slot, ok: true, name: econ.itemName(item)});
				pushEcon(uuid);
			}).catch(e => { console.error(e); b.room.releaseItem(slot); });
			return;
		}
		case 'choose': case 'forfeit': {
			const b = battles.get(String(msg.battleId));
			if (!b) return;
			const mine = b.slotsOf(uuid);
			const slot = msg.slot && mine.includes(String(msg.slot)) ? String(msg.slot) : mine[0];
			if (!slot) return;
			if (msg.type === 'forfeit') b.room.forfeit(slot);
			else b.room.choose(slot, String(msg.choice || ''));
			return;
		}
		}
	}

	// ---------- HTTP ----------
	const MIME = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json'};

	async function handle(req, res, isBridgePort = false) {
		const url = new URL(req.url, 'http://x');
		const p = url.pathname;
		try {
			// --- API del mod puente (firmada) ---
			if (bridgePort && !isBridgePort && p.startsWith('/bridge/')) return json(res, 404, {error: 'no encontrado'});
			if (isBridgePort && !p.startsWith('/bridge/')) return json(res, 404, {error: 'no encontrado'});
			if (p.startsWith('/bridge/') && req.method === 'POST') {
				const body = await readBody(req, 16 * 1024 * 1024);
				if (!verifyBridge(req, body)) return json(res, 401, {error: 'firma inválida'});
				const data = JSON.parse(body);
				if (p === '/bridge/pending') {
					// El mod pregunta por los jugadores conectados; devolvemos sus cambios pendientes.
					const plans = {};
					for (const u of (Array.isArray(data.uuids) ? data.uuids : []).slice(0, 500)) {
						const pl = store.getPlayer(String(u).toLowerCase())?.pending;
						if (pl) plans[String(u).toLowerCase()] = pl;
					}
					return json(res, 200, {ok: true, plans});
				}
				if (p === '/bridge/ops') return json(res, 200, {ok: true, ops: econ.pendingForBridge()});
				if (p === '/bridge/ops/result') { econ.onResults(data.results); return json(res, 200, {ok: true}); }
				const uuid = String(data.uuid || '').toLowerCase();
				if (!UUID_RE.test(uuid)) return json(res, 400, {error: 'uuid inválido'});
				const name = String(data.name || '').slice(0, 32);
				if (p === '/bridge/snapshot') {
					const r = ingestSnapshot(store.getPlayer(uuid), data);
					if (r.ignored) return json(res, 200, {ok: true, ignored: true, accepted: 0, problems: []});
					const prev = store.getPlayer(uuid);
					// Si la colección cambió en el juego (captura, liberación, intercambio), el cambio pendiente ya no vale.
					if (prev?.pending && r.patch.storageHash !== prev.pending.baseHash) {
						r.patch.pending = null;
						r.patch.lastResult = {planId: prev.pending.id, ok: false, error: 'tu colección cambió en el juego antes de aplicarse; revísalo y vuelve a guardarlo', at: new Date().toISOString()};
					}
					store.upsertPlayer(uuid, {name, ...r.patch});
					pushMe(uuid);
					broadcastLobby();
					return json(res, 200, {ok: true, accepted: r.accepted, problems: r.problems});
				}
				if (p === '/bridge/applied') {
					const pl = store.getPlayer(uuid);
					if (!pl?.pending || pl.pending.id !== String(data.planId)) return json(res, 200, {ok: true, stale: true});
					if (data.busy) {
						// Todavía no se puede aplicar (combate, intercambio, Pokémon fuera...): sigue pendiente.
						store.upsertPlayer(uuid, {pending: {...pl.pending, waiting: str(data.busy)}});
						pushMe(uuid);
						return json(res, 200, {ok: true});
					}
					const result = {planId: pl.pending.id, ok: !!data.ok, error: data.ok ? null : str(data.error || 'error desconocido'), at: new Date().toISOString()};
					store.upsertPlayer(uuid, {pending: null, lastResult: result});
					pushMe(uuid);
					sendTo(uuid, {type: 'notice', text: result.ok ? 'Cambios aplicados en el juego.' : `El juego rechazó los cambios: ${result.error}`});
					return json(res, 200, {ok: true});
				}
				if (p === '/bridge/link') {
					const code = String(data.code || '').toUpperCase();
					const entry = linkCodes.get(code);
					if (!entry || entry.expires < Date.now()) return json(res, 404, {ok: false, error: 'código inválido o caducado'});
					linkCodes.delete(code);
					store.upsertPlayer(uuid, {name});
					store.bindSession(entry.token, uuid);
					return json(res, 200, {ok: true});
				}
				return json(res, 404, {error: 'no encontrado'});
			}

			// --- API web ---
			if (p === '/api/me' && req.method === 'GET') {
				const player = store.sessionPlayer(sessionToken(req));
				return json(res, 200, {linked: !!player, player: publicPlayer(player), history: player?.history || [],
					account: player ? accountView(player.uuid, sessionToken(req)) : null});
			}
			if (p === '/api/login' && req.method === 'POST') {
				if (!isJson(req)) return json(res, 415, {error: 'formato no válido'});
				const {name, password} = await readJson(req);
				const r = await auth.login(String(name || ''), password, clientIp(req));
				if (!r.ok) return json(res, r.status, {ok: false, error: r.error});
				const old = sessionToken(req);
				if (old && store.data.sessions[old] && store.data.sessions[old] !== r.uuid) store.dropSession(old);
				const token = newToken();
				store.bindSession(token, r.uuid, 'password');
				return json(res, 200, {ok: true}, {'set-cookie': sessionCookie(token)});
			}
			if (p.startsWith('/api/account/') && req.method === 'POST') {
				if (!isJson(req)) return json(res, 415, {error: 'formato no válido'});
				const token = sessionToken(req);
				const player = store.sessionPlayer(token);
				if (!player) return json(res, 401, {ok: false, error: 'Tienes que iniciar sesión.'});
				const body = await readJson(req);
				let r;
				if (p === '/api/account/password') r = await auth.setPassword(player.uuid, body.password, token);
				else if (p === '/api/account/password/remove') r = auth.removePassword(player.uuid, token);
				else if (p === '/api/account/logout-others') r = {ok: true, closed: store.dropSessionsOf(player.uuid, {except: token})};
				else return json(res, 404, {error: 'no encontrado'});
				if (!r.ok) return json(res, 400, r);
				kickStale(player.uuid);
				return json(res, 200, {...r, account: accountView(player.uuid, token)});
			}
			if (p === '/api/link/start' && req.method === 'POST') {
				let token = sessionToken(req);
				const headers = {};
				if (!token) { token = newToken(); headers['set-cookie'] = sessionCookie(token); }
				for (const [c, e] of linkCodes) if (e.token === token || e.expires < Date.now()) linkCodes.delete(c);
				let code;
				do { code = Array.from(crypto.randomBytes(6), b => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join(''); } while (linkCodes.has(code));
				linkCodes.set(code, {token, expires: Date.now() + 10 * 60_000});
				return json(res, 200, {code, expiresInSec: 600}, headers);
			}
			if (p === '/api/logout' && req.method === 'POST') {
				const t = sessionToken(req);
				const u = t && store.data.sessions[t];
				if (t) store.dropSession(t);
				if (u) kickStale(u);
				return json(res, 200, {ok: true}, {'set-cookie': 'cw_session=; Path=/; Max-Age=0'});
			}
			if (p === '/healthz') return json(res, 200, {ok: true});
			if (p === '/config.js') {
				res.writeHead(200, {'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store'});
				return res.end(`window.CW_SPRITE_BASE = ${JSON.stringify(spritesDir ? '/sprites' : null)};`);
			}
			if (spritesDir && p.startsWith('/sprites/') && req.method === 'GET') {
				const base = path.resolve(spritesDir);
				const file = path.normalize(path.join(base, decodeURIComponent(p.slice('/sprites/'.length))));
				if (file.startsWith(base + path.sep) && /\.(png|gif|webp)$/i.test(file) && fs.existsSync(file)) {
					res.writeHead(200, {'content-type': 'image/' + path.extname(file).slice(1).toLowerCase(), 'cache-control': 'public, max-age=86400'});
					return fs.createReadStream(file).pipe(res);
				}
				return json(res, 404, {error: 'sprite no encontrado'});
			}

			// --- archivos estáticos ---
			if (req.method === 'GET') {
				const file = path.normalize(path.join(publicDir, p === '/' ? 'index.html' : p));
				if (file.startsWith(publicDir + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
					res.writeHead(200, {'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': /\.(png)$/.test(file) ? 'public, max-age=86400' : 'no-cache'});
					return fs.createReadStream(file).pipe(res);
				}
			}
			json(res, 404, {error: 'no encontrado'});
		} catch (err) {
			json(res, 400, {error: 'petición inválida'});
		}
	}

	const server = http.createServer((req, res) => handle(req, res, false));
	// Puerto solo local para el mod puente: Funnel publica el puerto web, no este.
	const bridgeServer = bridgePort ? http.createServer((req, res) => handle(req, res, true)) : null;
	const wss = new WebSocketServer({server, path: '/ws', maxPayload: 16 * 1024});
	wss.on('connection', (ws, req) => {
		const player = store.sessionPlayer(sessionToken(req));
		if (!player) return ws.close(4001, 'no vinculado');
		const uuid = player.uuid;
		ws.cwToken = sessionToken(req);
		if (!sockets.has(uuid)) sockets.set(uuid, new Set());
		sockets.get(uuid).add(ws);
		ws.send(JSON.stringify({type: 'me', player: publicPlayer(player)}));
		ws.send(JSON.stringify({type: 'econ', econ: econ.view(uuid)}));
		ws.send(JSON.stringify({type: 'tournament', tournament: tournaments.view()}));
		ws.send(JSON.stringify({type: 'claim', claim: claims.view(uuid)}));
		econ.askStatus(uuid);
		broadcastLobby();
		// Si recarga la página en mitad de un combate, se le reenvía el estado.
		const bid = inBattle.get(uuid);
		if (bid && battles.has(bid)) {
			const b = battles.get(bid);
			ws.send(JSON.stringify(battleStartMsg(bid, b, uuid, true)));
			for (const slot of b.slotsOf(uuid)) if (b.room.requests[slot]) ws.send(JSON.stringify({type: 'request', battleId: bid, slot, request: b.room.requests[slot]}));
		}
		ws.on('message', raw => {
			let msg; try { msg = JSON.parse(raw); } catch { return; }
			handleWsMessage(uuid, msg);
		});
		ws.on('close', () => {
			const set = sockets.get(uuid);
			set?.delete(ws);
			if (set && !set.size) sockets.delete(uuid);
			broadcastLobby();
		});
	});

	return {server, bridgeServer, bridgePort, store, battles, econ, bets, tournaments, auth, claims};
}

if (require.main === module) {
	const {server, bridgeServer, bridgePort} = createServer();
	const port = Number(process.env.PORT || 8080);
	server.listen(port, process.env.HOST || '0.0.0.0', () => console.log(`Cobble web en http://localhost:${port}`));
	if (bridgeServer) bridgeServer.listen(bridgePort, '127.0.0.1', () => console.log(`API del mod puente en http://127.0.0.1:${bridgePort}`));
}

module.exports = {createServer};
