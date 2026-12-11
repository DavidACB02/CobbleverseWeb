'use strict';
/* Cliente web mínimo del prototipo. Sin frameworks: lobby, desafíos y pantalla de combate. */
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const spriteId = species => String(species).toLowerCase().replace(/[^a-z0-9-]/g, '');
// Sprites de Showdown: solo para una web privada (son propiedad de Nintendo / Game Freak).
// window.CW_SPRITE permite cambiar la fuente de imágenes (p. ej. en la demo sin acceso a Internet).
// window.CW_SPRITE_BASE (de /config.js) apunta a sprites propios servidos por el backend.
const spriteDir = (shiny, back) => `${back ? 'back' : 'front'}${shiny ? '-shiny' : ''}`;
const sprite = (species, shiny, back) => window.CW_SPRITE ? window.CW_SPRITE(species, shiny, back) :
	window.CW_SPRITE_BASE ? `${window.CW_SPRITE_BASE}/${spriteDir(shiny, back)}/${spriteId(species)}.png` :
	`https://play.pokemonshowdown.com/sprites/gen5${back ? '-back' : ''}${shiny ? '-shiny' : ''}/${spriteId(species)}.png`;
// Si falta un sprite, se intenta la versión normal y después se oculta la imagen.
document.addEventListener('error', e => {
	const img = e.target;
	if (img.tagName !== 'IMG') return;
	if (img.dataset.fallback) { img.style.visibility = 'hidden'; return; }
	img.dataset.fallback = '1';
	const alt = img.src.replace(/\/(front|back)-shiny\//, '/$1/').replace(/\/back\//, '/front/');
	if (alt !== img.src) img.src = alt; else img.style.visibility = 'hidden';
}, true);


// ---------- Poké Balls (dibujadas con CSS) y tipos ----------
const BALLS = {
	poke_ball: ['#e5413a'], great_ball: ['#2f6fd6', '#f4f4f4', '#1b1b1b', '#fafafa'], ultra_ball: ['#2a2a2a', '#f4f4f4', '#e8c22c'], master_ball: ['#7b3fb8', '#f4f4f4', '#1b1b1b', '#e85fa8'],
	premier_ball: ['#f4f4f4', '#f4f4f4', '#d33'], luxury_ball: ['#1f1f1f', '#1f1f1f', '#d8a628', '#e5413a'], heal_ball: ['#f37fb6', '#f4f4f4', '#1b1b1b'], net_ball: ['#1fa6a6', '#f4f4f4'],
	dive_ball: ['#3fa3e8', '#f4f4f4', '#1b1b1b', '#9fe0ff'], dusk_ball: ['#2f4a2a', '#2a2a2a', '#1b1b1b', '#e5413a'], quick_ball: ['#3f74d1', '#f4f4f4', '#e8c22c'], timer_ball: ['#f4f4f4', '#f4f4f4', '#d33', '#1b1b1b'],
	repeat_ball: ['#f08a24', '#f4f4f4', '#e8c22c'], nest_ball: ['#6c8f2b', '#e8d9a2'], safari_ball: ['#7d8b3c', '#d9cf95', '#3e4a1e'], sport_ball: ['#f08a24', '#f4f4f4', '#7a3d12'],
	fast_ball: ['#e8c22c', '#f4f4f4', '#d33'], level_ball: ['#d33', '#f4f4f4', '#e8c22c'], lure_ball: ['#1fa6a6', '#f4f4f4', '#d33'], heavy_ball: ['#7f8c99', '#f4f4f4', '#2f3a45'],
	love_ball: ['#f37fb6', '#f4f4f4', '#d33'], friend_ball: ['#3fa34d', '#f4f4f4', '#d33'], moon_ball: ['#2a3f73', '#f4f4f4', '#e8c22c'], dream_ball: ['#f39ac8', '#f39ac8', '#7b3fb8'],
	beast_ball: ['#3a58c9', '#3a58c9', '#e8c22c'], cherish_ball: ['#b8202a', '#b8202a', '#1b1b1b'], park_ball: ['#e8c22c', '#f4f4f4', '#3a58c9'], citrine_ball: ['#e8c22c'], verdant_ball: ['#3fa34d'],
	azure_ball: ['#2f6fd6'], roseate_ball: ['#f37fb6'], slate_ball: ['#7f8c99'],
};
function ballHtml(id, cls = '') {
	id = String(id || 'poke_ball').replace(/^cobblemon:/, '');
	let c = BALLS[id];
	if (!c && /^ancient_/.test(id)) c = ['#8a5a32', '#c9a274', '#4a2f17'];
	c = c || BALLS.poke_ball;
	const [top, bot = '#f4f4f4', band = '#1b1b1b', btn = '#fafafa'] = c;
	const label = id.replace(/_/g, ' ');
	return `<span class="ball ${cls}" title="${esc(label)}" style="--top:${top};--bot:${bot};--band:${band};--btn:${btn}"></span>`;
}
const typesHtml = types => `<span class="types">${(types || []).map(t => `<span class="type t-${esc(t)}">${esc(t)}</span>`).join('')}</span>`;

let me = null, ws = null, battle = null, pollTimer = null;

function show(view) {
	for (const v of ['link', 'lobby', 'battle']) $(`#view-${v}`).hidden = v !== view;
	$('#tabbar').hidden = view !== 'lobby';
	if (view !== 'lobby') document.body.classList.remove('sheet-open');
}
// Pestañas del móvil (en escritorio se ve todo a la vez).
document.body.dataset.tab = 'lobby';
function setTab(t) {
	document.body.dataset.tab = t;
	for (const b of document.querySelectorAll('#tabbar button')) b.classList.toggle('on', b.dataset.tab === t);
	if (t !== 'pc') document.body.classList.remove('sheet-open');
	window.scrollTo({top: 0});
}
for (const b of document.querySelectorAll('#tabbar button')) b.onclick = () => setTab(b.dataset.tab);
const closeSheet = () => { selected = null; editing = false; renderCollection(); };
$('#sheet-backdrop').onclick = closeSheet;
// Instalable como app (PWA).
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('/sw.js').catch(() => {});
function toast(html, ms = 5000) {
	const el = document.createElement('div');
	el.className = 'toast';
	el.innerHTML = html;
	$('#toasts').appendChild(el);
	if (ms) setTimeout(() => el.remove(), ms);
	return el;
}

// ---------- vinculación ----------
async function refreshMe() {
	const r = await fetch('/api/me').then(r => r.json());
	if (!r.linked) { show('link'); $('#who').textContent = ''; return false; }
	me = r.player;
	account = r.account;
	$('#who').innerHTML = `${esc(me.name)} <button id="btn-account">Cuenta</button> <button id="btn-logout">Salir</button>`;
	$('#btn-logout').onclick = async () => { await fetch('/api/logout', {method: 'POST'}); location.reload(); };
	$('#btn-account').onclick = openAccount;
	renderTeam(); renderCollection(); renderHistory(r.history);
	return true;
}
$('#btn-code').onclick = async () => {
	const r = await fetch('/api/link/start', {method: 'POST'}).then(r => r.json());
	$('#link-code').hidden = false;
	$('#link-code').textContent = `/vincular ${r.code}`;
	clearInterval(pollTimer);
	pollTimer = setInterval(async () => {
		if (await refreshMe()) { clearInterval(pollTimer); connect(); }
	}, 3000);
};

// ---------- entrar con contraseña y ajustes de cuenta ----------
let account = null;
const postJson = (url, body = {}) => fetch(url, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)})
	.then(async r => ({status: r.status, ...(await r.json().catch(() => ({})))}));
$('#login-form').onsubmit = async e => {
	e.preventDefault();
	const btn = e.target.querySelector('button'); btn.disabled = true;
	const r = await postJson('/api/login', {name: $('#login-name').value.trim(), password: $('#login-pass').value}).catch(() => ({error: 'No se pudo conectar.'}));
	btn.disabled = false;
	if (!r.ok) { $('#login-error').textContent = r.error || 'No se pudo entrar.'; $('#login-error').hidden = false; return; }
	$('#login-pass').value = '';
	$('#login-error').hidden = true;
	clearInterval(pollTimer);
	if (await refreshMe()) connect();
};
function openAccount() {
	const a = account || {};
	const d = openDialog(`<h3>Cuenta de ${esc(me.name)}</h3>
		<p>${a.hasPassword ? `✅ Tienes contraseña${a.passwordSetAt ? ` (puesta el ${new Date(a.passwordSetAt).toLocaleDateString()})` : ''}. Puedes entrar desde cualquier dispositivo con tu nick <b>${esc(me.name)}</b> y la contraseña.` : 'Aún no tienes contraseña: solo puedes entrar desde dispositivos vinculados con /vincular. Ponle una para entrar desde cualquier sitio con tu nick y contraseña.'}</p>
		<form id="acc-form" class="acc-form">
			<input type="text" name="username" autocomplete="username" value="${esc(me.name)}" hidden readonly>
			<input id="acc-pass" type="password" autocomplete="new-password" placeholder="${a.hasPassword ? 'Nueva contraseña' : 'Contraseña'} (mínimo 8)" maxlength="128" required>
			<input id="acc-pass2" type="password" autocomplete="new-password" placeholder="Repítela" maxlength="128" required>
			<button class="primary" type="submit">${a.hasPassword ? 'Cambiar contraseña' : 'Poner contraseña'}</button>
		</form>
		<p class="hint">No uses la misma contraseña que en otras webs. ${a.hasPassword ? 'Al cambiarla se cierra la sesión en los dispositivos que entraron con la contraseña anterior; los vinculados con código siguen.' : ''}</p>
		<p id="acc-msg" class="hint"></p>
		<h3>Dispositivos</h3>
		<p class="hint">Sesiones abiertas: ${a.sessions?.link || 0} vinculada(s) con código, ${a.sessions?.password || 0} con contraseña. Este dispositivo: ${a.thisSession === 'password' ? 'entró con contraseña' : 'vinculado con código'}.</p>
		<div class="row">
			<button id="acc-others">Cerrar sesión en los demás dispositivos</button>
			${a.hasPassword ? '<button id="acc-remove" class="danger">Quitar contraseña</button>' : ''}
		</div>
		<div class="row"><button id="acc-close">Cerrar</button></div>`);
	const msg = t => { d.querySelector('#acc-msg').textContent = t; };
	const done = r => { if (r.account) account = r.account; openAccount(); toast(esc(r.text)); };
	d.querySelector('#acc-close').onclick = closeDialog;
	d.querySelector('#acc-form').onsubmit = async e => {
		e.preventDefault();
		const p1 = d.querySelector('#acc-pass').value, p2 = d.querySelector('#acc-pass2').value;
		if (p1 !== p2) return msg('Las dos contraseñas no coinciden.');
		const r = await postJson('/api/account/password', {password: p1});
		if (!r.ok) return msg(r.error || 'No se pudo guardar.');
		done({...r, text: `Contraseña guardada.${r.closed ? ` Se cerró la sesión en ${r.closed} dispositivo(s).` : ''}`});
	};
	d.querySelector('#acc-others').onclick = () => twoTap(d.querySelector('#acc-others'), 'Pulsa otra vez para confirmar', async () => {
		const r = await postJson('/api/account/logout-others');
		if (r.ok) done({...r, text: `Sesión cerrada en ${r.closed} dispositivo(s).`});
	});
	const rm = d.querySelector('#acc-remove');
	if (rm) rm.onclick = () => twoTap(rm, 'Pulsa otra vez: ya no podrás entrar con contraseña', async () => {
		const r = await postJson('/api/account/password/remove');
		if (r.ok) done({...r, text: 'Contraseña quitada.'});
	});
}

// ---------- lobby ----------
function renderTeam() {
	$('#team').innerHTML = (me.team || []).map(p => `
		<li><div class="spr">${ballHtml(p.pokeball)}<img src="${sprite(p.species, p.shiny)}" alt=""></div>
		<div><b>${esc(p.name || p.species)}</b> ${p.shiny ? '<span class="shiny">★</span>' : ''} <span class="hint">Nv. ${p.level}</span> ${p.item ? '<span class="hint">@ ' + esc(p.item) + '</span>' : ''}
		<div class="moves">${p.moves.map(esc).join(' · ')}</div></div></li>`).join('')
		|| '<li>Sin equipo. Entra al servidor para sincronizarlo.</li>';
	$('#team-problems').innerHTML = (me.problems || []).map(p => `<li>${esc(p)}</li>`).join('');
	$('#team-updated').textContent = me.updatedAt ? `Sincronizado: ${new Date(me.updatedAt).toLocaleString()}` : '';
}
function renderHistory(list = []) {
	$('#history').innerHTML = list.map(h => `<li><span>${esc(h.p1)} vs ${esc(h.p2)}</span><span>${h.winner ? 'Gana ' + esc(h.winner) : 'Empate'}</span></li>`).join('')
		|| '<li class="hint">Todavía no hay combates.</li>';
}
let online = [], mode = 'singles', soloIn2v1 = false;
const MODE_LABEL = {singles: 'Individual', doubles: 'Dobles', multi: 'Parejas 2 vs 2', '2v1': '2 vs 1'};
function renderLobby(players) {
	online = players.filter(p => p.uuid !== me.uuid);
	$('#lobby').innerHTML = online.map(p => `
		<li><span>${esc(p.name)} <span class="hint">(${p.teamSize} Pokémon${p.busy ? ', en combate' : ''})</span></span>
		<button data-uuid="${esc(p.uuid)}" ${p.busy || !p.teamSize ? 'disabled' : ''}>Desafiar 1 vs 1</button></li>`).join('')
		|| '<li class="hint">No hay nadie más conectado.</li>';
	for (const b of $('#lobby').querySelectorAll('button')) b.onclick = () => send({type: 'challenge', mode: 'singles', foes: [b.dataset.uuid]});
	renderPickers();
}
/** Selectores de jugadores según el modo. Conserva lo elegido al refrescar la lista. */
function renderPickers() {
	const keep = Object.fromEntries([...document.querySelectorAll('#pickers select')].map(x => [x.dataset.role, x.value]));
	const avail = online.filter(p => !p.busy && p.teamSize);
	const sel = (role, label) => `<label>${label}<select data-role="${role}"><option value="">— elige —</option>${avail.map(p =>
		`<option value="${esc(p.uuid)}" ${keep[role] === p.uuid ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>`;
	let html = '';
	if (mode === 'singles' || mode === 'doubles') html = sel('foe1', 'Rival');
	else if (mode === 'multi') html = sel('ally', 'Tu compañero') + sel('foe1', 'Rival 1') + sel('foe2', 'Rival 2');
	else {
		html = `<div class="seg"><button data-solo="0" class="${soloIn2v1 ? '' : 'on'}">Voy en pareja</button><button data-solo="1" class="${soloIn2v1 ? 'on' : ''}">Voy solo</button></div>`;
		html += soloIn2v1 ? sel('foe1', 'Rival 1') + sel('foe2', 'Rival 2') : sel('ally', 'Tu compañero') + sel('foe1', 'Rival (va solo)');
		html += `<p class="hint">${soloIn2v1 ? 'Llevas tu equipo repartido en dos mitades y manejas dos Pokémon a la vez.' : 'El rival lleva su equipo repartido en dos mitades y maneja dos Pokémon a la vez.'}</p>`;
	}
	if (!avail.length) html = '<p class="hint">No hay jugadores libres conectados.</p>';
	$('#pickers').innerHTML = html;
	$('#bet-zone').hidden = !(mode === 'singles' || mode === 'doubles');
	for (const b of document.querySelectorAll('#pickers .seg button')) b.onclick = () => { soloIn2v1 = b.dataset.solo === '1'; renderPickers(); };
	$('#btn-create').disabled = !avail.length;
}
for (const b of document.querySelectorAll('#modes button')) b.onclick = () => {
	mode = b.dataset.mode;
	for (const x of document.querySelectorAll('#modes button')) x.classList.toggle('on', x === b);
	renderPickers();
};
$('#btn-create').onclick = () => {
	const v = r => document.querySelector(`#pickers select[data-role="${r}"]`)?.value || '';
	const ally = v('ally'), foes = [v('foe1'), v('foe2')].filter(Boolean);
	const msg = {type: 'challenge', mode, allies: ally ? [ally] : [], foes};
	if (getBet && (mode === 'singles' || mode === 'doubles')) {
		msg.bet = getBet();
		if (!msg.bet.mine.money && !msg.bet.mine.pokemon.length && !msg.bet.theirs.money) return toast('La apuesta está vacía: pon algo o desmarca "Apostar".');
	}
	const need = mode === 'multi' ? [1, 2] : mode === '2v1' ? (soloIn2v1 ? [0, 2] : [1, 1]) : [0, 1];
	if (msg.allies.length !== need[0] || foes.length !== need[1]) return toast('Elige a todos los jugadores.');
	send(msg);
};

// ---------- apuestas ----------
/** Editor de apuesta: lo que pongo yo (dinero + Pokémon de mi colección) y el dinero que pido al rival. */
function betEditor(el, init = {}) {
	const chosen = new Set(init.myMons || []);
	let filter = '';
	el.innerHTML = `<div class="bet-ed">
		<div class="row2">Tú pones <input type="number" min="0" step="100" value="${+init.myMoney || 0}" data-k="my"> ₽ y estos Pokémon (máx. 6):</div>
		<input type="search" placeholder="Buscar en tu equipo y PC..." data-k="f">
		<ul class="bet-mons"></ul>
		<div class="row2">Pides al rival <input type="number" min="0" step="100" value="${+init.theirMoney || 0}" data-k="their"> ₽${init.theirMons?.length ? ' y los Pokémon que él ha puesto' : ' (sus Pokémon los elige él)'}</div>
		<p class="hint">Quien gane se lo lleva todo. Lo apostado sale de vuestro juego al empezar el combate y se entrega al terminar; si hay empate o se cancela, cada uno recupera lo suyo.</p>
	</div>`;
	const list = el.querySelector('.bet-mons');
	const draw = () => {
		const mons = (me.pokemon || []).filter(m => !filter || monName(m).toLowerCase().includes(filter) || m.species.toLowerCase().includes(filter))
			.sort((a, b) => (chosen.has(b.uuid) - chosen.has(a.uuid)) || (a.loc.type === 'party' ? -1 : 1) - (b.loc.type === 'party' ? -1 : 1)).slice(0, 120);
		list.innerHTML = mons.map(m => `<li data-u="${esc(m.uuid)}" class="${chosen.has(m.uuid) ? 'on' : ''}"><img src="${sprite(m.species, m.shiny)}" alt="">${esc(monName(m))} <span class="hint">Nv. ${m.level}</span></li>`).join('')
			|| '<li class="hint">Sin Pokémon</li>';
		for (const li of list.querySelectorAll('li[data-u]')) li.onclick = () => {
			const u = li.dataset.u;
			if (chosen.has(u)) chosen.delete(u); else if (chosen.size < 6) chosen.add(u); else return toast('Máximo 6 Pokémon.');
			draw();
		};
	};
	el.querySelector('[data-k=f]').oninput = e => { filter = e.target.value.trim().toLowerCase(); draw(); };
	draw();
	return () => ({mine: {money: Math.max(0, Math.trunc(+el.querySelector('[data-k=my]').value || 0)), pokemon: [...chosen]},
		theirs: {money: Math.max(0, Math.trunc(+el.querySelector('[data-k=their]').value || 0))}});
}
const stakeHtml = st => {
	const parts = [];
	if (st.money) parts.push(`<b>${fmtMoney(st.money)}</b>`);
	for (const p of st.pokemon) parts.push(`<img src="${sprite(p.species, p.shiny)}" alt="">${esc(p.name)} <span class="hint">Nv. ${p.level}${p.shiny ? ' ★' : ''}</span>`);
	return parts.join(' + ') || '<span class="hint">nada</span>';
};
let getBet = null;
$('#bet-on').onchange = () => {
	const on = $('#bet-on').checked;
	$('#bet-editor').hidden = !on;
	getBet = on ? betEditor($('#bet-editor')) : null;
};
function openDialog(html) { $('#dialog').innerHTML = html; $('#dialog-backdrop').hidden = false; return $('#dialog'); }
function closeDialog() { $('#dialog-backdrop').hidden = true; $('#dialog').innerHTML = ''; }

// ---------- PC de Pokémon (equipo + cajas, sets, cambios hacia el juego) ----------
let draft = null, draftDirty = false, editing = false, lastPendingId, selected = null, box = 0;
const BOX = 30, WALLS = 8;
const monById = id => (me.pokemon || []).find(m => m.uuid === id);
const monName = m => m.name || m.species;
const mvName = id => me.moveNames?.[id] || id;
const currentParty = () => (me.pokemon || []).filter(m => m.loc.type === 'party').sort((a, b) => a.loc.slot - b.loc.slot).map(m => m.uuid);
const baseDraft = () => me.pending ? {party: [...me.pending.party], moves: {...me.pending.moves}} : {party: currentParty(), moves: {}};
const movesOf = m => draft.moves[m.uuid] || m.moves;
const boxCount = () => Math.max(1, me.pcBoxes || 0, ...(me.pokemon || []).filter(m => m.loc.type === 'pc').map(m => m.loc.box + 1));
const touch = () => { draftDirty = true; renderCollection(); };
const genderSym = g => g === 'M' ? '<span style="color:#5aa9ff">♂</span>' : g === 'F' ? '<span style="color:#ff7eb6">♀</span>' : '';

function renderCollection() {
	const has = !!me.canEdit;
	$('#collection').hidden = !has;
	$('#collection-old').hidden = has;
	if (!has) return;
	if ((me.pending?.id ?? null) !== lastPendingId) { lastPendingId = me.pending?.id ?? null; draftDirty = false; }
	if (!draft || !draftDirty) draft = baseDraft();
	draft.party = draft.party.filter(monById);
	for (const u of Object.keys(draft.moves)) if (!monById(u)) delete draft.moves[u];
	if (selected && !monById(selected)) selected = null;
	box = Math.min(box, boxCount() - 1);

	const pend = $('#pending');
	if (me.pending) {
		pend.hidden = false; pend.className = 'banner';
		pend.innerHTML = `Cambios pendientes desde ${new Date(me.pending.createdAt).toLocaleTimeString()}: se aplicarán al entrar al juego o en unos segundos si ya estás dentro.${me.pending.waiting ? ` <b>Esperando: ${esc(me.pending.waiting)}.</b>` : ''} <button class="small" id="btn-cancel-plan">Cancelar</button>`;
		$('#btn-cancel-plan').onclick = () => send({type: 'cancelPlan'});
	} else if (me.lastResult && !me.lastResult.ok) {
		pend.hidden = false; pend.className = 'banner bad';
		pend.textContent = `El juego rechazó los últimos cambios: ${me.lastResult.error}`;
	} else pend.hidden = true;

	// Equipo (columna izquierda)
	const slots = [];
	for (let i = 0; i < 6; i++) {
		const m = monById(draft.party[i]);
		if (!m) { slots.push('<li class="empty">Hueco libre</li>'); continue; }
		slots.push(`<li data-u="${esc(m.uuid)}" class="${m.uuid === selected ? 'sel' : ''} ${m.fainted ? 'fnt' : ''}">
			<img src="${sprite(m.species, m.shiny)}" alt=""><div><div class="nm">${esc(monName(m))}</div><div class="lv">Nv. ${m.level}</div></div>
			${ballHtml(m.ball, 'sm')}${draft.moves[m.uuid] ? '<span class="chg">movs. nuevos</span>' : ''}</li>`);
	}
	$('#draft').innerHTML = slots.join('');
	for (const li of $('#draft').querySelectorAll('li[data-u]')) li.onclick = () => { selected = li.dataset.u; editing = false; renderCollection(); };

	// Los que estaban en el equipo y saldrán al PC
	const leaving = currentParty().filter(u => !draft.party.includes(u)).map(monById).filter(Boolean);
	$('#leaving').hidden = !leaving.length;
	$('#leaving').innerHTML = 'Irán al PC: ' + leaving.map(m => `<img src="${sprite(m.species, m.shiny)}" title="${esc(monName(m))}" alt="">`).join('');

	// Caja (centro)
	const f = $('#pc-filter').value.trim().toLowerCase();
	const grid = $('#pc');
	const cell = m => `<li data-u="${esc(m.uuid)}" class="${m.uuid === selected ? 'sel' : ''} ${draft.party.includes(m.uuid) ? 'ghost' : ''} ${m.fainted ? 'fnt' : ''}" title="${esc(monName(m))}">
		<img src="${sprite(m.species, m.shiny)}" alt="">${ballHtml(m.ball, 'sm')}<span class="lvl">${m.level}</span>${draft.party.includes(m.uuid) ? '<span class="tag">en equipo</span>' : ''}</li>`;
	if (f) {
		grid.className = 'box-grid search wall-' + (box % WALLS);
		$('#box-name').textContent = 'Búsqueda';
		const found = (me.pokemon || []).filter(m => monName(m).toLowerCase().includes(f) || m.species.toLowerCase().includes(f));
		grid.innerHTML = found.map(cell).join('') || '<li class="empty" style="grid-column:1/-1;aspect-ratio:auto;padding:20px">Nada encontrado</li>';
	} else {
		grid.className = 'box-grid wall-' + (box % WALLS);
		$('#box-name').textContent = `Caja ${box + 1} / ${boxCount()}`;
		const inBox = new Map((me.pokemon || []).filter(m => m.loc.type === 'pc' && m.loc.box === box).map(m => [m.loc.slot, m]));
		const cells = [];
		for (let i = 0; i < BOX; i++) cells.push(inBox.has(i) ? cell(inBox.get(i)) : '<li class="empty"></li>');
		grid.innerHTML = cells.join('');
	}
	for (const li of grid.querySelectorAll('li[data-u]')) li.onclick = () => { selected = li.dataset.u; editing = false; renderCollection(); };
	$('#box-prev').disabled = !!f || box <= 0;
	$('#box-next').disabled = !!f || box >= boxCount() - 1;

	renderDetail();
	document.body.classList.toggle('sheet-open', !!selected && matchMedia('(max-width: 700px)').matches);
	$('#tabbar .dot').hidden = !me.pending;

	// Sets
	$('#sets').innerHTML = (me.sets || []).map(s => `<li><b>${esc(s.name)}</b>
		${s.members.map(monById).map(m => m ? `<img src="${sprite(m.species, m.shiny)}" title="${esc(monName(m))}" alt="">` : '<span class="hint">(ya no está)</span>').join('')}
		<button class="small" data-act="load" data-id="${esc(s.id)}">Cargar</button><button class="small primary" data-act="deploy" data-id="${esc(s.id)}">Desplegar en el juego</button><button class="small" data-act="del" data-id="${esc(s.id)}">Borrar</button></li>`).join('')
		|| '<li class="hint">Aún no tienes sets. Monta un equipo y pulsa "Guardar equipo como set".</li>';
	for (const b of $('#sets').querySelectorAll('button')) b.onclick = () => {
		const s = me.sets.find(x => x.id === b.dataset.id);
		if (b.dataset.act === 'load') { draft.party = s.members.filter(monById); touch(); }
		else if (b.dataset.act === 'deploy') send({type: 'deploySet', setId: s.id});
		else send({type: 'deleteSet', setId: s.id});
	};
}

function renderDetail() {
	const el = $('#detail');
	const m = selected && monById(selected);
	if (!m) { el.innerHTML = '<div class="empty-detail">Elige un Pokémon del equipo o de la caja para ver su ficha.</div>'; return; }
	const inParty = draft.party.indexOf(m.uuid);
	const mv = movesOf(m);
	const ST = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'], SN = ['PS', 'Atq', 'Def', 'AtE', 'DfE', 'Vel'];
	const where = m.loc.type === 'pc' ? `Caja ${m.loc.box + 1}` : 'Equipo';
	el.innerHTML = `<button class="sheet-close" id="d-close" aria-label="Cerrar">✕</button>
		<div class="det-top">${ballHtml(m.ball)}<img src="${sprite(m.species, m.shiny)}" alt="" class="${m.fainted ? 'fnt' : ''}"></div>
		<div class="det-name">${esc(monName(m))} ${genderSym(m.gender)} ${m.shiny ? '<span class="shiny" title="Shiny">★</span>' : ''}</div>
		<div class="det-sub">${esc(m.species)} · Nv. ${m.level} · ${where}${m.fainted ? ' · debilitado' : ''}</div>
		${typesHtml(m.types)}
		<dl class="det-grid">
			<dt>Naturaleza</dt><dd>${esc(m.nature || '—')}</dd>
			<dt>Habilidad</dt><dd>${esc(m.abilityName || m.ability || '—')}</dd>
			<dt>Objeto</dt><dd>${esc(m.itemName || m.item || 'ninguno')}</dd>
			<dt>Ball</dt><dd>${ballHtml(m.ball, 'sm')} ${esc((m.ball || 'poke_ball').replace(/_/g, ' '))}</dd>
		</dl>
		${editing ? '' : `<div class="det-moves">${[0, 1, 2, 3].map(i => mv[i]
			? `<div class="${draft.moves[m.uuid] ? 'changed' : ''}" style="border-left-color:${typeColor(me.moveTypes?.[mv[i]])}">${esc(mvName(mv[i]))}</div>` : '<div>—</div>').join('')}</div>`}
		<div id="mv-editor"></div>
		<table class="stats"><tr><th></th>${SN.map(x => `<th>${x}</th>`).join('')}</tr>
			<tr><th>IV</th>${ST.map(k => `<td>${m.ivs?.[k] ?? '-'}</td>`).join('')}</tr>
			<tr><th>EV</th>${ST.map(k => `<td>${m.evs?.[k] ?? '-'}</td>`).join('')}</tr></table>
		<div class="det-actions">
			${inParty >= 0
				? `<button class="small" id="d-up" ${inParty ? '' : 'disabled'}>▲</button><button class="small" id="d-down" ${inParty < draft.party.length - 1 ? '' : 'disabled'}>▼</button><button class="small" id="d-out">Al PC</button>`
				: `<button class="small primary" id="d-in">Al equipo</button>`}
			<button class="small" id="d-moves">${editing ? 'Cerrar movimientos' : 'Cambiar movimientos'}</button>
		</div>`;
	const p = draft.party;
	$('#d-in') && ($('#d-in').onclick = () => { if (p.length >= 6) return toast('El equipo ya tiene 6. Manda uno al PC primero.'); p.push(m.uuid); touch(); });
	$('#d-out') && ($('#d-out').onclick = () => { if (p.length <= 1) return toast('El equipo necesita al menos un Pokémon.'); p.splice(inParty, 1); touch(); });
	$('#d-up') && ($('#d-up').onclick = () => { [p[inParty - 1], p[inParty]] = [p[inParty], p[inParty - 1]]; touch(); });
	$('#d-down') && ($('#d-down').onclick = () => { [p[inParty + 1], p[inParty]] = [p[inParty], p[inParty + 1]]; touch(); });
	$('#d-moves').onclick = () => { editing = !editing; renderDetail(); };
	$('#d-close').onclick = closeSheet;
	if (editing) renderEditor(m);
}
const TYPE_COLORS = {Normal: '#9fa19f', Fire: '#e62829', Water: '#2980ef', Electric: '#d8b41b', Grass: '#3fa129', Ice: '#3dcef3', Fighting: '#ff8000', Poison: '#9141cb', Ground: '#915121',
	Flying: '#81b9ef', Psychic: '#ef4179', Bug: '#91a119', Rock: '#afa981', Ghost: '#704170', Dragon: '#5060e1', Dark: '#624d4e', Steel: '#60a1b8', Fairy: '#ef70ef'};
const typeColor = t => TYPE_COLORS[t] || '#777';
function renderEditor(m) {
	const ed = $('#mv-editor');
	const cur = movesOf(m);
	const opts = sel => `<option value="">—</option>` + [...m.learnable].sort((a, b) => mvName(a).localeCompare(mvName(b)))
		.map(id => `<option value="${esc(id)}" ${id === sel ? 'selected' : ''}>${esc(mvName(id))}${me.moveTypes?.[id] ? ' (' + esc(me.moveTypes[id]) + ')' : ''}</option>`).join('');
	ed.innerHTML = `<div class="editor">${[0, 1, 2, 3].map(i => `<select data-i="${i}">${opts(cur[i])}</select>`).join('')}
		<div class="row"><button id="mv-ok" class="small primary">Aceptar</button><button id="mv-orig" class="small">Originales</button></div>
		<span class="hint">Solo movimientos que ya puede aprender en el juego.</span></div>`;
	$('#mv-ok').onclick = () => {
		const ids = [...ed.querySelectorAll('select')].map(s => s.value).filter(Boolean);
		if (!ids.length) return toast('Elige al menos un movimiento.');
		if (new Set(ids).size !== ids.length) return toast('Hay movimientos repetidos.');
		if (ids.join(',') === m.moves.join(',')) delete draft.moves[m.uuid]; else draft.moves[m.uuid] = ids;
		editing = false; touch();
	};
	$('#mv-orig').onclick = () => { delete draft.moves[m.uuid]; editing = false; touch(); };
}
$('#pc-filter').oninput = () => renderCollection();
$('#box-prev').onclick = () => { box = Math.max(0, box - 1); renderCollection(); };
$('#box-next').onclick = () => { box = Math.min(boxCount() - 1, box + 1); renderCollection(); };
$('#btn-reset').onclick = () => { draftDirty = false; editing = false; renderCollection(); };
$('#btn-apply').onclick = () => send({type: 'savePlan', party: draft.party, moves: draft.moves});
$('#btn-save-set').onclick = () => {
	const name = $('#set-name').value.trim();
	if (!name) return toast('Ponle un nombre al set.');
	send({type: 'saveSet', name, members: draft.party}); $('#set-name').value = '';
};

// ---------- mochila, tienda y curar ----------
let econ = null;
const ICON = {heal: '✚', status: '✦', battle: '▲', revive: '✧'};
const itemIco = kind => `<span class="item-ico ${esc(kind)}">${ICON[kind] || '•'}</span>`;
const fmtMoney = v => v == null ? '—' : `${Number(v).toLocaleString('es-ES')} ₽`;
/** Confirmación en dos pulsaciones para botones que gastan dinero. */
function twoTap(b, armedText, fn) {
	if (b.dataset.armed) { delete b.dataset.armed; b.textContent = b.dataset.orig; fn(); return; }
	b.dataset.orig = b.textContent; b.dataset.armed = '1'; b.textContent = armedText;
	setTimeout(() => { if (b.dataset.armed) { delete b.dataset.armed; b.textContent = b.dataset.orig; } }, 3500);
}
function renderShop() {
	if (!econ) return;
	$('#money').textContent = econ.known ? fmtMoney(econ.money) : 'Consultando...';
	$('#econ-where').textContent = !econ.known ? '' : econ.online ? 'Estás conectado al juego' : 'No estás conectado al juego';
	const hb = $('#btn-heal');
	hb.textContent = `Curar equipo (${fmtMoney(econ.healPrice ?? 100)})`;
	hb.disabled = !econ.known || econ.online;
	$('#heal-hint').textContent = econ.online
		? 'Estás conectado al juego: cura a tu equipo en un Centro Pokémon o en casa. Desde la web solo se puede cuando no estás jugando.'
		: 'Cura la vida, estados y PP de tu equipo en el juego. Solo se puede cuando NO estás conectado al juego.';
	$('#bag').innerHTML = econ.items.length ? econ.items.map(i => `<li>${itemIco(i.kind)}<span class="n">${esc(i.name)}</span><span class="c">× ${i.count}</span></li>`).join('')
		: `<li class="hint">${econ.known ? 'No tienes objetos de combate en el inventario.' : 'Consultando tu inventario...'}</li>`;
	$('#shop-list').innerHTML = econ.shop.map(e => `<li>${itemIco(e.kind)}<span class="n">${esc(e.name)}</span><span class="p">${fmtMoney(e.price)}</span>
		<input type="number" min="1" max="64" value="1" data-qty="${esc(e.item)}"><button class="small" data-buy="${esc(e.item)}">Comprar</button></li>`).join('')
		|| `<li class="hint">${econ.known ? 'La tienda no está disponible.' : 'Cargando la tienda...'}</li>`;
	for (const b of $('#shop-list').querySelectorAll('button[data-buy]')) b.onclick = () => {
		const e = econ.shop.find(x => x.item === b.dataset.buy);
		const n = Math.max(1, Math.min(64, Math.trunc(+b.parentNode.querySelector('input').value || 1)));
		twoTap(b, `¿${n} por ${fmtMoney(e.price * n)}?`, () => send({type: 'buy', item: e.item, count: n}));
	};
}
$('#btn-heal').onclick = () => twoTap($('#btn-heal'), `Pulsa otra vez: ${fmtMoney(econ?.healPrice ?? 100)}`, () => send({type: 'heal'}));
$('#btn-econ-refresh').onclick = () => send({type: 'econRefresh'});

// ---------- recompensa cada X minutos ----------
let claim = null, claimTimer = null, claimPopped = false;
const fmtWait = ms => { const t = Math.ceil(ms / 1000), m = Math.floor(t / 60), s = t % 60; return `${m}:${String(s).padStart(2, '0')}`; };
function setClaim(c) {
	claim = c ? {...c, readyAt: Date.now() + (c.waitMs || 0)} : null;
	if (claim && (claim.pending || claim.waitMs > 0)) claimPopped = false;
	renderClaim();
	clearInterval(claimTimer);
	if (claim?.enabled) claimTimer = setInterval(renderClaim, 1000);
}
function renderClaim() {
	const hb = $('#claim-btn'), box = $('#claim-box');
	if (!claim?.enabled) { hb.hidden = true; box.hidden = true; return; }
	hb.hidden = false; box.hidden = false;
	const left = claim.readyAt - Date.now();
	const ready = !claim.pending && left <= 0;
	const amt = fmtMoney(claim.amount), every = Math.round(claim.everyMs / 60_000);
	hb.classList.toggle('ready', ready);
	hb.disabled = !ready;
	hb.textContent = claim.pending ? '🎁 Entregando...' : ready ? `🎁 ${amt}` : `🎁 ${fmtWait(left)}`;
	hb.title = ready ? `Reclamar ${amt}` : `Podrás reclamar ${amt} cuando acabe la cuenta atrás`;
	const b = $('#btn-claim');
	b.disabled = !ready;
	b.textContent = claim.pending ? 'Entregando la recompensa...' : ready ? `🎁 Reclamar ${amt}` : `🎁 Próxima recompensa en ${fmtWait(left)}`;
	$('#claim-hint').textContent = `Cada ${every} minutos puedes reclamar ${amt} gratis desde aquí, aunque no estés conectado al juego. Van a tu dinero del juego.`;
	// Ventana emergente al quedar disponible (una vez), si no está en combate ni con otra ventana abierta.
	if (ready && !claimPopped && !battle && $('#dialog-backdrop').hidden && !$('#view-lobby').hidden) {
		claimPopped = true;
		const d = openDialog(`<div class="claim-pop"><div class="gift">🎁</div><h3>¡Recompensa disponible!</h3>
			<div class="amt">${esc(amt)}</div><p class="hint">Cada ${every} minutos puedes reclamar dinero para el juego, aunque no puedas entrar.</p>
			<div class="acts"><button class="primary" id="claim-yes">Reclamar</button><button id="claim-no">Luego</button></div></div>`);
		d.querySelector('#claim-yes').onclick = () => { closeDialog(); doClaim(); };
		d.querySelector('#claim-no').onclick = closeDialog;
	}
}
function doClaim() {
	if (!claim || claim.pending || claim.readyAt > Date.now()) return;
	claim.pending = true; claimPopped = true; renderClaim();
	send({type: 'claimReward'});
}
$('#claim-btn').onclick = doClaim;
$('#btn-claim').onclick = doClaim;

// ---------- torneo ----------
let tour = null, tourTimer = null;
const fmtLeft = ms => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
function renderTournament() {
	const el = $('#tour-body'); if (!el) return;
	clearInterval(tourTimer); tourTimer = null;
	const t = tour, mine = me?.uuid;
	const inIt = !!t?.players.some(p => p.uuid === mine);
	$('#tabbar button[data-tab="tour"] .dot').hidden = !(t?.state === 'signup' && !inIt) && !(t?.state === 'running' && inIt);
	const prizes = t || {prizes: [5000, 3000, 2000], restPrize: 500};
	const prizesHtml = `<div class="tour-prizes">${prizes.prizes.map((p, i) => `<span>${i + 1}º ${fmtMoney(p)}</span>`).join('')}<span>resto ${fmtMoney(prizes.restPrize)}</span></div>`;
	const createBtn = '<div class="tour-actions"><button class="primary" id="tour-open">Crear torneo</button></div>';
	const rules = '<p class="hint">Todos contra todos en combates individuales. Gratis: los premios los pone el servidor y llegan a tu cuenta del juego. Para cobrar hay que jugar al menos un combate.</p>';
	if (!t || t.state === 'cancelled') {
		el.innerHTML = `<div class="tour-card"><p>No hay ningún torneo abierto.${t ? ` <span class="hint">El último se canceló: ${esc(t.reason || '')}.</span>` : ''}</p>
			${rules}${prizesHtml}<p class="hint">Al crearlo, la inscripción dura 2 minutos. Si se apuntan al menos 4, empieza solo.</p>${createBtn}</div>`;
	} else if (t.state === 'signup') {
		el.innerHTML = `<div class="tour-card"><div class="big">Inscripción abierta · <span id="tour-left">${fmtLeft(t.signupEndsAt - Date.now())}</span></div>
			<p class="hint">Abierto por ${esc(t.creatorName)}. Empieza solo al acabar el tiempo si hay al menos ${t.minPlayers} apuntados (hay ${t.players.length}).</p>
			${prizesHtml}<ul class="tour-players">${t.players.map(p => `<li class="${p.online ? '' : 'off'}">${esc(p.name)}</li>`).join('')}</ul>
			<div class="tour-actions">${inIt ? '<button id="tour-leave">Borrarme</button>' : '<button class="primary" id="tour-join">Apuntarme</button>'}</div>${rules}</div>`;
		tourTimer = setInterval(() => { const x = $('#tour-left'); if (x) x.textContent = fmtLeft(t.signupEndsAt - Date.now()); }, 1000);
	} else {
		const running = t.state === 'running';
		const rows = (t.table || []).map(r => `<tr class="${r.uuid === mine ? 'me' : ''}"><td>${r.place}º</td><td class="n">${esc(r.name)}</td><td>${r.played}</td><td>${r.won}</td><td>${r.drawn}</td><td>${r.lost}</td><td><b>${r.points}</b></td><td class="money">${fmtMoney(r.prize)}</td></tr>`).join('');
		const pay = Object.fromEntries((t.payouts || []).map(p => [p.uuid, p.state]));
		const table = `<table class="tour-table"><tr><th>#</th><th style="text-align:left">Jugador</th><th>PJ</th><th>G</th><th>E</th><th>P</th><th>Pts</th><th>${running ? 'Premio ahora' : 'Premio'}</th></tr>${rows}</table>`;
		const st = m => m.state === 'done' ? (m.winner === 'draw' ? 'empate' : !m.winner ? 'pierden los dos' : `gana ${esc(m.winner === m.a ? m.aName : m.bName)}${m.walkover ? ' (no presentado)' : ''}`) : m.state === 'playing' ? '⚔️ jugando' : 'esperando a los dos';
		const roundHtml = running ? `<h3>Ronda ${t.round + 1} de ${t.rounds.length}</h3>
			<ul class="tour-matches">${(t.rounds[t.round] || []).map(m => `<li class="${m.a === mine || m.b === mine ? 'me' : ''}"><span>${esc(m.aName)} vs ${esc(m.bName)}</span><span class="st">${st(m)}</span></li>`).join('')}</ul>
			<p class="hint">Tu combate empieza solo cuando los dos estáis en esta web y libres. Si no estás en ${Math.round(t.noShowMs / 60000)} minutos desde que empieza la ronda, pierdes ese combate.</p>` : '';
		const payHtml = !running ? `<p class="hint">${t.state === 'done' ? 'Premios entregados en el juego.' : 'Entregando premios en el juego... (si el servidor de Minecraft está apagado, llegan al encenderlo)'}${pay[mine] === 'paid' ? ' El tuyo ya está en tu cuenta.' : ''}</p>` : '';
		const past = running ? t.rounds.slice(0, t.round).flat() : [];
		el.innerHTML = `<div class="tour-card"><div class="big">${running ? 'Torneo en juego' : '¡Torneo terminado!'}</div>${roundHtml}${table}${payHtml}
			${past.length ? `<details><summary>Resultados anteriores</summary><ul class="tour-matches">${past.map(m => `<li><span>${esc(m.aName)} vs ${esc(m.bName)}</span><span class="st">${st(m)}</span></li>`).join('')}</ul></details>` : ''}
			<div class="tour-actions">${running && inIt ? '<button id="tour-quit">Abandonar el torneo</button>' : ''}</div></div>
			${t.state === 'done' ? `<div class="tour-card">${rules}${createBtn}</div>` : ''}`;
	}
	const on = (id, fn) => { const b = el.querySelector(id); if (b) b.onclick = fn; };
	on('#tour-open', () => send({type: 'tourOpen'}));
	on('#tour-join', () => send({type: 'tourJoin'}));
	on('#tour-leave', () => send({type: 'tourLeave'}));
	on('#tour-quit', () => twoTap(el.querySelector('#tour-quit'), 'Pulsa otra vez: pierdes lo que te queda', () => send({type: 'tourLeave'})));
}

// ---------- WebSocket ----------
function send(msg) { if (ws?.readyState === 1) ws.send(JSON.stringify(msg)); }
function connect() {
	ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
	ws.onmessage = e => onMessage(JSON.parse(e.data));
	ws.onclose = ev => {
		if (ev.code === 4001) { show('link'); $('#who').textContent = ''; toast('Se cerró la sesión en este dispositivo.'); return; }
		setTimeout(connect, 2000);
	};
	if (!battle) show('lobby');
}
function onMessage(m) {
	switch (m.type) {
	case 'me': me = m.player; renderTeam(); renderCollection(); renderTournament(); break;
	case 'lobby': renderLobby(m.players); break;
	case 'econ': econ = m.econ; renderShop(); if (battle && !document.querySelector('.bag-picker')) renderControls(); break;
	case 'itemPending': if (battle?.id === m.battleId) { battle.itemWait = m.name; renderControls(); } break;
	case 'itemResult':
		if (battle?.id === m.battleId) {
			battle.itemWait = null;
			if (!m.ok) {
				toast(esc(m.error));
				const r = battle.reqs[m.slot];
				if (r) { r.sent = false; battle.picks[m.slot] = []; }
			}
			renderControls();
		}
		break;
	case 'notice':
		toast(esc(m.text));
		// Si se rechazó un objeto antes de gastarlo, se deja elegir otra vez.
		if (battle && /^No se puede usar|No tienes ese objeto|Espera: ya se está/.test(m.text)) {
			for (const s of battle.mySlots) if (battle.reqs[s]?.itemSent) { battle.reqs[s].sent = false; battle.reqs[s].itemSent = false; battle.picks[s] = []; }
			renderControls();
		}
		break;
	case 'challenged': {
		const sides = m.sideA ? `<br><span class="hint">${esc(m.sideA.join(' y '))} contra ${esc(m.sideB.join(' y '))}</span>` : '';
		let betHtml = '';
		if (m.bet) {
			const meSide = m.youAre === 'a' ? 'a' : 'b', other = meSide === 'a' ? 'b' : 'a';
			const otherName = meSide === 'a' ? m.bet.bName : m.bet.aName;
			betHtml = `<div class="stake">💰 <b>Apuesta</b>${m.counter ? ' (contraoferta)' : ''}<br>${esc(otherName)} pone: ${stakeHtml(m.bet[other])}<br>Tú pones: ${stakeHtml(m.bet[meSide])}</div>`;
		}
		document.querySelectorAll(`[data-ch="${m.challengeId}"]`).forEach(x => x.remove());
		const t = toast(`<b>${esc(m.from)}</b> ${m.counter ? 'responde a tu desafío' : 'te desafía'}: <b>${esc(m.modeLabel || 'Individual')}</b>${sides}${betHtml}
			<button class="primary">Aceptar</button><button>Rechazar</button>${m.bet || m.counter ? '<button>Contraoferta</button>' : ''}`, 180000);
		t.dataset.ch = m.challengeId;
		const [ok, no, counter] = t.querySelectorAll('button');
		ok.onclick = () => { send({type: 'accept', challengeId: m.challengeId}); t.remove(); };
		no.onclick = () => { send({type: 'decline', challengeId: m.challengeId}); t.remove(); };
		if (counter) counter.onclick = () => {
			const meSide = m.youAre === 'a' ? 'a' : 'b', other = meSide === 'a' ? 'b' : 'a';
			const d = openDialog(`<h3>Contraoferta</h3><div id="dlg-bet"></div><div class="row"><button class="primary" id="dlg-send">Enviar contraoferta</button><button id="dlg-cancel">Cancelar</button></div>`);
			const get = betEditor(d.querySelector('#dlg-bet'), {myMoney: m.bet?.[meSide].money, myMons: m.bet?.[meSide].pokemon.map(p => p.uuid), theirMoney: m.bet?.[other].money, theirMons: m.bet?.[other].pokemon});
			d.querySelector('#dlg-cancel').onclick = closeDialog;
			d.querySelector('#dlg-send').onclick = () => { send({type: 'counterBet', challengeId: m.challengeId, bet: get()}); closeDialog(); t.remove(); };
		};
		break;
	}
	case 'tournament': tour = m.tournament; renderTournament(); break;
	case 'claim': setClaim(m.claim); break;
	case 'battleStart': startBattleView(m); break;
	case 'request': if (battle?.id === m.battleId) onRequest(m.slot || battle.mySlots[0], m.request); break;
	case 'log': if (battle?.id === m.battleId) onLog(m.text); break;
	case 'choiceError': toast(`Elección no válida: ${esc(m.error)}`); break;
	case 'timeout': toast('Se acabó tu tiempo: se eligió por ti.'); break;
	case 'battleEnd':
		if (battle?.id === m.battleId) {
			addLog(`<b>${m.youWon === true ? '¡Victoria! ' : m.youWon === false ? 'Derrota. ' : ''}${m.winner ? esc(m.winner) + ' gana el combate.' : 'Empate.'}</b>`);
			$('#battle-title').innerHTML = m.youWon === true ? '<span class="win">¡Victoria!</span>' : m.youWon === false ? '<span class="lose">Derrota</span>' : 'Empate';
			$('#controls').innerHTML = ''; $('#btn-forfeit').hidden = true; $('#btn-back').hidden = false;
			stopTimer(); refreshMe();
		}
		break;
	}
}

// ---------- combate ----------
// Plazas de Showdown: p1/p3 son el bando 1 y p2/p4 el bando 2. Posición = plaza + letra (p1a, p1b, p3b...).
const sideOf = slot => (slot === 'p1' || slot === 'p3') ? 1 : 2;
const posOf = ident => { const r = /^(p\d)([a-c])?/.exec(ident) || []; return {slot: r[1], letter: r[2] || 'a', key: (r[1] || '') + (r[2] || 'a')}; };
function startBattleView(m) {
	const mySlots = m.mySlots || [m.slot];
	battle = {id: m.battleId, mode: m.mode || 'singles', mySlots, mySide: sideOf(mySlots[0]), names: m.names || {}, opp: m.opponent,
		timeoutMs: m.timeoutMs, balls: m.balls || {}, active: {}, reqs: {}, picks: {}};
	show('battle');
	$('#log').innerHTML = ''; $('#controls').innerHTML = ''; $('#foe').innerHTML = ''; $('#mine').innerHTML = '';
	$('#btn-forfeit').hidden = false; $('#btn-back').hidden = true;
	const myName = battle.names[mySlots[0]] || me?.name || '';
	const allies = [...new Set(Object.keys(battle.names).filter(s => sideOf(s) === battle.mySide && !mySlots.includes(s)).map(s => battle.names[s]))];
	$('#battle-title').innerHTML = `<b>${esc(m.title ? '🏆 ' + m.title : MODE_LABEL[battle.mode] || '')}</b>${m.bet ? ' · 💰 con apuesta' : ''} · ${esc([myName, ...allies].join(' y '))} contra ${esc(m.opponent)}`;
	addLog(m.resumed ? 'Combate recuperado.' : `Combate contra ${esc(m.opponent)}.`);
}
// Confirmación en dos pulsaciones (sin confirm(), que algunos navegadores incrustados bloquean).
let forfeitArmed = null;
$('#btn-forfeit').onclick = () => {
	if (!battle) return;
	const b = $('#btn-forfeit');
	if (forfeitArmed) { clearTimeout(forfeitArmed); forfeitArmed = null; b.textContent = 'Rendirse'; send({type: 'forfeit', battleId: battle.id}); return; }
	b.textContent = 'Pulsa otra vez para rendirte';
	forfeitArmed = setTimeout(() => { forfeitArmed = null; b.textContent = 'Rendirse'; }, 3000);
};
$('#btn-back').onclick = () => { battle = null; show('lobby'); };

let timerInt = null;
function startTimer() {
	stopTimer();
	if (!battle.timeoutMs) return;
	const end = Date.now() + battle.timeoutMs;
	timerInt = setInterval(() => { $('#timer').textContent = `Tiempo: ${Math.max(0, Math.ceil((end - Date.now()) / 1000))} s`; }, 250);
}
function stopTimer() { clearInterval(timerInt); timerInt = null; $('#timer').textContent = ''; }

/** Petición de Showdown para una de mis plazas. Con varias plazas (2 vs 1) se muestran los controles de cada una. */
function onRequest(slot, req) {
	battle.reqs[slot] = req;
	battle.picks[slot] = [];
	renderControls();
}
const TARGETED = ['normal', 'any', 'adjacentFoe', 'adjacentAlly', 'adjacentAllyOrSelf'];
function renderControls() {
	const c = $('#controls');
	c.innerHTML = '';
	if (battle.itemWait) { c.innerHTML = `<span class="hint">Usando ${esc(battle.itemWait)}... (esperando al juego)</span>`; return; }
	const pending = battle.mySlots.filter(s => battle.reqs[s] && !battle.reqs[s].wait && !battle.reqs[s].sent);
	if (!pending.length) { c.innerHTML = '<span class="hint">Esperando a los demás...</span>'; stopTimer(); return; }
	if (!timerInt) startTimer();
	for (const slot of pending) renderSlotControls(c, slot, battle.reqs[slot], pending.length > 1);
}
function submit(slot, choice) {
	const it = battle.itemPick?.[slot];
	if (it && choice.split(', ').includes('item')) {
		send({type: 'useItem', battleId: battle.id, slot, choice, item: it.item, target: it.target});
		battle.reqs[slot].itemSent = true;
		battle.itemPick[slot] = null;
	} else send({type: 'choose', battleId: battle.id, slot, choice});
	battle.reqs[slot].sent = true;
	if (battle.mySlots.every(s => !battle.reqs[s] || battle.reqs[s].wait || battle.reqs[s].sent)) stopTimer();
	renderControls();
}
function renderSlotControls(c, slot, req, labelSlot) {
	const box = document.createElement('div'); box.className = 'slot-controls'; c.appendChild(box);
	const team = req.side.pokemon;
	const nm = p => p.details.split(',')[0];
	if (labelSlot) box.appendChild(Object.assign(document.createElement('div'), {className: 'slot-label', textContent: `Mitad ${battle.mySlots.indexOf(slot) + 1} de tu equipo`}));
	if (req.teamPreview) {
		addGroup(box, 'Elige quién sale primero:', team.map((p, i) => btn(nm(p), () => {
			const order = [i + 1, ...team.map((_, j) => j + 1).filter(j => j !== i + 1)].join('');
			submit(slot, `team ${order}`);
		})));
		return;
	}
	// Una elección por cada Pokémon en el campo de esta plaza (2 en dobles, 1 en los demás).
	const n = req.forceSwitch ? req.forceSwitch.length : (req.active || []).length;
	const picks = battle.picks[slot];
	// Rellenar automáticamente los "pass" (Pokémon que no tiene que actuar).
	const needs = i => req.forceSwitch ? !!req.forceSwitch[i] : !team[i]?.condition.endsWith(' fnt') && !req.active[i]?.commanding;
	while (picks.length < n && !needs(picks.length)) picks.push('pass');
	if (picks.length >= n) { submit(slot, picks.join(', ')); return; }
	const i = picks.length;
	const who = nm(team[i]);
	const multiActive = n > 1;
	const usedSwitch = new Set(picks.filter(p => p.startsWith('switch')).map(p => +p.split(' ')[1]));
	const header = multiActive ? `${who} (${i + 1} de ${n})` : who;
	if (!req.forceSwitch) {
		const act = req.active[i];
		let tera = false;
		const doubles = battle.mode !== 'singles';
		const moveBtns = act.moves.map((mv, k) => {
			const b = btn(`${mv.move} (${mv.pp ?? '-'}/${mv.maxpp ?? '-'})`, () => {
				const base = `move ${k + 1}`;
				const finish = target => { picks.push(base + (target ? ` ${target}` : '') + (tera ? ' terastallize' : '')); renderControls(); };
				if (doubles && TARGETED.includes(mv.target)) askTarget(box, mv, i, finish, slot); else finish(null);
			});
			b.disabled = !!mv.disabled;
			return b;
		});
		addGroup(box, `¿Qué hace ${header}?`, moveBtns);
		if (act.canTerastallize) {
			const t = btn(`Teracristalizar (${act.canTerastallize})`, () => { tera = !tera; t.classList.toggle('primary', tera); });
			addGroup(box, '', [t]);
		}
		if (act.trapped || act.maybeTrapped) { addGroup(box, '', [Object.assign(document.createElement('span'), {className: 'hint', textContent: 'No puede cambiar.'})]); }
		const usable = (econ?.items || []).filter(x => x.count > 0);
		if (!picks.includes('item')) {
			const bag = btn(`🎒 Mochila${usable.length ? '' : ' (vacía)'}`, () => openBag(box, slot, req, i, picks));
			bag.disabled = !usable.length;
			addGroup(box, '', [bag]);
		}
	}
	if (req.forceSwitch || !(req.active[i].trapped || req.active[i].maybeTrapped)) {
		const sw = team.map((p, j) => {
			const fnt = p.condition.endsWith(' fnt');
			const b = btn(`${nm(p)} (${fnt ? 'debilitado' : p.condition.split(' ')[0]})`, () => { picks.push(`switch ${j + 1}`); renderControls(); });
			b.disabled = p.active || fnt || usedSwitch.has(j + 1);
			return b;
		}).filter((b, j) => !team[j].active);
		addGroup(box, req.forceSwitch ? `Elige quién entra por ${header}:` : 'O cambiar por:', sw);
	}
	if (picks.length) addGroup(box, '', [btn('↩ Deshacer elección', () => { picks.length = 0; if (battle.itemPick) battle.itemPick[slot] = null; renderControls(); })]);
}
/** Elegir objeto de la mochila y a quién se le da. Gasta el turno del Pokémon en la posición i. */
function openBag(box, slot, req, i, picks) {
	const team = req.side.pokemon;
	const nm = p => p.details.split(',')[0];
	const hpOf = p => { const [c, m] = p.condition.split(' ')[0].split('/').map(Number); return {c, m}; };
	const statusOf = p => p.condition.split(' ')[1] || '';
	box.innerHTML = '';
	box.classList.add('bag-picker');
	const items = (econ?.items || []).filter(x => x.count > 0);
	addGroup(box, '¿Qué objeto usas? (gasta el turno)', items.map(it => btn(`${it.name} × ${it.count}`, () => {
		const done = t => {
			battle.itemPick = battle.itemPick || {};
			battle.itemPick[slot] = {item: it.id, target: t};
			picks.push('item');
			box.classList.remove('bag-picker');
			renderControls();
		};
		if (it.kind === 'battle') return done(i + 1);
		const ok = p => {
			const fnt = p.condition.endsWith(' fnt');
			if (it.kind === 'revive') return fnt && !p.active;
			if (fnt) return false;
			const {c, m} = hpOf(p);
			return it.kind === 'status' ? !!statusOf(p) : c < m || !!statusOf(p);
		};
		box.innerHTML = '';
		const opts = team.map((p, j) => [p, j]).filter(([p]) => ok(p));
		if (!opts.length) { toast(`Ahora no tiene sentido usar ${esc(it.name)}.`); return renderControls(); }
		addGroup(box, `¿En quién usas ${it.name}?`, opts.map(([p, j]) => btn(`${nm(p)} (${p.condition.endsWith(' fnt') ? 'debilitado' : p.condition})`, () => done(j + 1))));
		addGroup(box, '', [btn('↩ Volver', () => { box.classList.remove('bag-picker'); renderControls(); })]);
	})));
	addGroup(box, '', [btn('↩ Volver', () => { box.classList.remove('bag-picker'); renderControls(); })]);
}
/** Objetivo de un ataque en dobles/parejas: rivales = 1, 2 (izquierda a derecha); aliados = -1, -2. */
function askTarget(box, mv, selfIndex, finish, slot) {
	const act = Object.values(battle.active);
	const at = (side, l) => act.find(x => (x.side === battle.mySide) === side && x.letter === l && !x.fainted);
	// Mi propia posición: en dobles, la letra del Pokémon que elige; en parejas, la de mi plaza (p1/p2 = a, p3/p4 = b).
	const selfLetter = battle.mode === 'doubles' ? 'ab'[selfIndex] : ({p1: 'a', p2: 'a', p3: 'b', p4: 'b'})[slot];
	const opts = [];
	const lbl = p => battle.mode === 'doubles' ? p.name : `${p.name} (${battle.names[p.slot] || ''})`;
	if (mv.target !== 'adjacentAlly' && mv.target !== 'adjacentAllyOrSelf') ['a', 'b'].forEach((l, k) => { const p = at(false, l); if (p) opts.push([`🎯 ${lbl(p)}`, k + 1]); });
	if (mv.target !== 'adjacentFoe') ['a', 'b'].forEach((l, k) => {
		const p = at(true, l);
		if (!p || (l === selfLetter && mv.target !== 'adjacentAllyOrSelf')) return;
		if (mv.target === 'normal' || mv.target === 'any' || mv.target === 'adjacentAlly' || mv.target === 'adjacentAllyOrSelf') opts.push([`🤝 ${lbl(p)}`, -(k + 1)]);
	});
	if (opts.length <= 1) return finish(opts[0]?.[1] ?? null);
	box.innerHTML = '';
	addGroup(box, `¿A quién ataca con ${mv.move}?`, opts.map(([label, t]) => btn(label, () => finish(t))));
	addGroup(box, '', [btn('↩ Volver', () => renderControls())]);
}
function btn(label, fn) { const b = document.createElement('button'); b.textContent = label; b.onclick = fn; return b; }
function addGroup(parent, label, buttons) {
	if (label) parent.appendChild(Object.assign(document.createElement('div'), {className: 'label', textContent: label}));
	const g = document.createElement('div'); g.className = 'group';
	buttons.forEach(b => g.appendChild(b)); parent.appendChild(g);
}

// ---------- registro y estado visual ----------
const nameOf = ident => ident.replace(/^p\d[a-c]?: /, '');
const isMine = ident => sideOf(posOf(ident).slot) === battle.mySide;
const ownerOf = ident => battle.names[posOf(ident).slot] || '';
function setActive(ident, details, hp) {
	const [species, ...rest] = details.split(', ');
	const pos = posOf(ident);
	battle.active[pos.key] = {name: nameOf(ident), species, shiny: rest.includes('shiny'), hp, slot: pos.slot, letter: pos.letter, side: sideOf(pos.slot), fainted: false};
	renderField();
}
function setHp(ident, hp) {
	const a = battle.active[posOf(ident).key];
	if (a) { a.hp = hp; if (String(hp).includes('fnt')) a.fainted = true; renderField(); }
}
function renderField() {
	for (const where of ['foe', 'mine']) {
		const list = Object.values(battle.active).filter(a => (a.side === battle.mySide) === (where === 'mine')).sort((x, y) => x.letter.localeCompare(y.letter));
		$(`#${where}`).innerHTML = list.map(a => monHtml(a, where)).join('');
		$(`#${where}`).classList.toggle('two', list.length > 1);
	}
}
function monHtml(a, where) {
	const hp = String(a.hp || '100/100');
	const [cur, max] = hp.split(' ')[0].split('/').map(Number);
	const pct = hp.includes('fnt') ? 0 : Math.round(100 * cur / (max || 100));
	const cls = pct < 20 ? 'low' : pct < 50 ? 'mid' : '';
	const ballId = battle.balls?.[a.slot]?.[a.name] || 'poke_ball';
	const mineSlot = battle.mySlots.includes(a.slot);
	const owner = battle.mode === 'multi' || battle.mode === '2v1' ? `<span class="owner">${esc(battle.names[a.slot] || '')}</span>` : '';
	const box = `<div class="hpbox"><div class="name"><span>${esc(a.name)}</span>${ballHtml(ballId, 'sm')}</div>${owner}
		<div class="hp"><div class="${cls}" style="width:${pct}%"></div></div>
		<div class="hint">${mineSlot ? esc(hp.split(' ')[0]) : pct + '%'}</div></div>`;
	const stage = `<div class="stage">${ballHtml(ballId)}<img src="${sprite(a.species, a.shiny, where === 'mine')}" alt="" class="${pct === 0 ? 'fnt' : ''}"></div>`;
	return `<div class="mon ${where}">${where === 'foe' ? box + stage : stage + box}</div>`;
}
function addLog(html, cls) {
	const d = document.createElement('div'); if (cls) d.className = cls; d.innerHTML = html;
	$('#log').appendChild(d); $('#log').scrollTop = 1e9;
}
const STATUS = {brn: 'quemado', par: 'paralizado', slp: 'dormido', frz: 'congelado', psn: 'envenenado', tox: 'gravemente envenenado'};
function onLog(text) {
	for (const line of text.split('\n')) {
		const a = line.split('|').slice(1);
		const [cmd] = a;
		switch (cmd) {
		case 'switch': case 'drag': {
			setActive(a[1], a[2], a[3]);
			const mine = battle.mySlots.includes(posOf(a[1]).slot);
			addLog(`${mine ? 'Sacas' : esc(ownerOf(a[1])) + ' saca'} a ${esc(nameOf(a[1]))}.`);
			break;
		}
		case 'move': addLog(`${esc(nameOf(a[1]))} usa <b>${esc(a[2])}</b>${a[3] && a[3] !== a[1] && battle.mode !== 'singles' && a[3].includes(':') ? ' contra ' + esc(nameOf(a[3])) : ''}.`); break;
		case '-heal': if (a[3]?.startsWith('[from] item: ')) { setHp(a[1], a[2]); addLog(`<span class="hint">${esc(nameOf(a[1]))} recupera vida con ${esc(a[3].slice(13))}.</span>`); break; }
			// falls through
		case '-damage': case '-sethp': setHp(a[1], a[2]); if (a[3]) addLog(`<span class="hint">${esc(nameOf(a[1]))} ${cmd === '-heal' ? 'recupera vida' : 'pierde vida'} ${esc(a[3].replace('[from] ', 'por '))}.</span>`); break;
		case 'faint': setHp(a[1], '0 fnt'); addLog(`${esc(nameOf(a[1]))} se ha debilitado.`); break;
		case '-supereffective': addLog('¡Es muy eficaz!'); break;
		case '-resisted': addLog('No es muy eficaz...'); break;
		case '-immune': addLog(`No afecta a ${esc(nameOf(a[1]))}.`); break;
		case '-crit': addLog('¡Golpe crítico!'); break;
		case '-miss': addLog(`${esc(nameOf(a[1]))} falla.`); break;
		case '-status': addLog(`${esc(nameOf(a[1]))} está ${STATUS[a[2]] || a[2]}.`); break;
		case '-terastallize': addLog(`${esc(nameOf(a[1]))} se teracristaliza en tipo ${esc(a[2])}.`); break;
		case '-boost': case '-unboost': addLog(`<span class="hint">${esc(nameOf(a[1]))}: ${esc(a[2])} ${cmd === '-boost' ? '+' : '-'}${esc(a[3])}</span>`); break;
		case 'turn': addLog(`Turno ${esc(a[1])}`, 'turn'); break;
		case 'cwitem': addLog(`🎒 <b>${esc(a[2])}</b> usa <b>${esc(a[3])}</b> en ${esc(a[4])}.`); break;
		case '-curestatus': addLog(`${esc(nameOf(a[1]))} ya no está ${STATUS[a[2]] || esc(a[2])}.`); break;
		}
	}
}

// ---------- arranque ----------
refreshMe().then(ok => { if (ok) connect(); });
