'use strict';
/**
 * Cola de operaciones de objetos y dinero hacia el juego (las ejecuta el mod puente, ver WebOps.kt).
 *
 *  - status:  leer dinero, objetos de combate, tienda y si está conectado (sin efectos).
 *  - consume: gastar un objeto de combate (se usa en un combate web).
 *  - refund:  devolver un objeto gastado que al final no se usó (solo de un consume que salió bien).
 *  - buy:     comprar en la tienda (el precio lo pone el mod).
 *  - heal:    curar el equipo por dinero (solo si el jugador NO está en el juego).
 *
 * Cada operación tiene un id; el mod nunca ejecuta dos veces el mismo id. Las operaciones se guardan en el
 * almacén, así que un reinicio de la web no pierde ninguna: al volver, si llega el resultado de un consume
 * que ya nadie espera, se devuelve el objeto.
 */
const crypto = require('crypto');
const {catalog} = require('./items');

const STATUS_TTL_MS = 15_000;
const WAIT_WARN_MS = 15_000;
const GIVE_UP_MS = 60_000;

function createEcon({store, sendTo, onStatus = () => {}, log = console}) {
	/** id -> {resolve, timer} de quien espera el resultado en esta ejecución */
	const waiters = new Map();
	/** uuid -> {online, money, items, shop, healPrice, at} */
	const status = new Map();
	const statusAsked = new Map();

	const newId = () => crypto.randomBytes(8).toString('hex');

	function enqueue(kind, uuid, args = {}, ctx = {}) {
		const op = {id: newId(), kind, uuid, ...args, ctx, state: 'pending', createdAt: Date.now(), deliveredAt: null, result: null};
		store.putOp(op);
		return op;
	}

	/** Encola y espera el resultado. Si el juego no responde, se rinde a los 60 s (ver giveUp). */
	function request(kind, uuid, args = {}, ctx = {}, {onSlow} = {}) {
		const op = enqueue(kind, uuid, args, ctx);
		return new Promise(resolve => {
			const slow = onSlow ? setTimeout(onSlow, WAIT_WARN_MS) : null;
			const timer = setTimeout(() => giveUp(op.id), GIVE_UP_MS);
			waiters.set(op.id, {resolve: r => resolve({...r, opId: op.id}), timer, slow});
		});
	}

	/**
	 * El juego no ha contestado a tiempo. Si el mod aún no la había recogido, se cancela sin más.
	 * Si ya la tenía, se marca como abandonada: si al final sale bien, se deshace (devolución) al llegar.
	 */
	function giveUp(id) {
		const w = waiters.get(id); if (!w) return;
		waiters.delete(id); clearTimeout(w.timer); clearTimeout(w.slow);
		const op = store.getOp(id);
		if (op && op.state === 'pending') {
			if (!op.deliveredAt) { op.state = 'cancelled'; }
			else { op.ctx = {...op.ctx, abandoned: true}; }
			store.putOp(op);
		}
		w.resolve({ok: false, error: 'el servidor de Minecraft no responde; inténtalo en un rato', timeout: true});
	}

	/** Lo que el mod recoge. Las ya entregadas se reenvían (el mod contesta con el resultado guardado). */
	function pendingForBridge() {
		const now = Date.now();
		const list = store.allOps().filter(o => o.state === 'pending').sort((a, b) => a.createdAt - b.createdAt).slice(0, 50);
		for (const o of list) if (!o.deliveredAt) { o.deliveredAt = now; store.putOp(o); }
		return list.map(({id, kind, uuid, item, count, refundOf, betId, money, pokemon, to, reason}) => ({id, kind, uuid, item, count, refundOf, betId, money, pokemon, to, reason}));
	}

	function onResults(results) {
		for (const r of Array.isArray(results) ? results.slice(0, 100) : []) {
			const op = store.getOp(String(r?.id || ''));
			if (!op || op.state !== 'pending') continue;
			op.state = 'done';
			op.result = {ok: !!r.ok, error: r.ok ? null : String(r.error || 'error').slice(0, 300), data: r.data && typeof r.data === 'object' ? r.data : null, uncertain: !!r.uncertain};
			op.doneAt = Date.now();
			store.putOp(op);
			if (op.result.uncertain) log.error(`CobbleWeb: operación DUDOSA ${op.id} (${op.kind}) de ${op.uuid}: revisar a mano`, op);
			handle(op);
		}
		prune();
	}

	function handle(op) {
		const res = op.result;
		if (op.kind === 'status' && res.ok && res.data) setStatus(op.uuid, res.data);
		// Tras cambiar algo, se refresca lo que ve el jugador.
		if (op.kind !== 'status' && res.ok) { if (res.data?.money != null) patchMoney(op.uuid, res.data.money); askStatus(op.uuid, true); }
		const w = waiters.get(op.id);
		if (w) {
			waiters.delete(op.id); clearTimeout(w.timer); clearTimeout(w.slow);
			w.resolve(res);
			return;
		}
		// Nadie espera este resultado (reinicio de la web, combate terminado o se agotó la espera).
		if (op.kind === 'consume' && res.ok) refund(op, 'el objeto no llegó a usarse');
		if (op.kind === 'buy' || op.kind === 'heal' || op.kind === 'refund') notifyResult(op);
	}

	function notifyResult(op) {
		const r = op.result;
		const txt = {
			buy: r.ok ? `Compra hecha: ${op.count} × ${itemName(op.item)}.` : `No se pudo comprar: ${r.error}`,
			heal: r.ok ? 'Tu equipo se ha curado en el juego.' : `No se pudo curar: ${r.error}`,
			refund: r.ok ? `Se te ha devuelto ${itemName(op.item)} al inventario.` : null,
		}[op.kind];
		if (txt) sendTo(op.uuid, {type: 'notice', text: txt});
	}

	/** Devuelve un objeto gastado (solo de un consume que salió bien; el mod lo vuelve a comprobar). */
	function refund(consumeOp, why) {
		if (typeof consumeOp === 'string') consumeOp = store.getOp(consumeOp);
		if (!consumeOp || consumeOp.kind !== 'consume' || consumeOp.state !== 'done' || !consumeOp.result?.ok) return;
		if (store.allOps().some(o => o.kind === 'refund' && o.refundOf === consumeOp.id && o.state !== 'cancelled' && !(o.state === 'done' && !o.result?.ok))) return;
		log.warn?.(`CobbleWeb: devolviendo ${consumeOp.item} a ${consumeOp.uuid} (${why})`);
		enqueue('refund', consumeOp.uuid, {item: consumeOp.item, count: consumeOp.count, refundOf: consumeOp.id}, {why});
	}

	// Devoluciones que fallaron (p. ej. inventario lleno sin conexión): se reintentan cada 10 minutos.
	const retry = setInterval(() => {
		const now = Date.now();
		for (const o of store.allOps()) {
			if (o.kind !== 'refund' || o.state !== 'done' || o.result?.ok || o.retried || now - (o.doneAt || 0) < 10 * 60_000) continue;
			o.retried = true; store.putOp(o);
			const c = store.getOp(o.refundOf);
			if (c) refund(c, 'reintento');
		}
	}, 60_000);
	retry.unref?.();

	/** Borra operaciones viejas ya resueltas (las devoluciones pendientes nunca se borran). */
	function prune() {
		const cutoff = Date.now() - 7 * 24 * 3600_000;
		let changed = false;
		for (const o of store.allOps()) {
			if ((o.state === 'done' || o.state === 'cancelled') && (o.doneAt || o.createdAt) < cutoff && !(o.kind === 'refund' && !o.result?.ok)) {
				delete store.data.ops[o.id]; changed = true;
			}
		}
		if (changed) store._save();
	}

	// ---------- estado (dinero, objetos) ----------
	function setStatus(uuid, d) {
		const items = {};
		for (const [k, v] of Object.entries(d.items || {})) if (Number.isInteger(v) && v > 0) items[String(k)] = v;
		const shop = (Array.isArray(d.shop) ? d.shop : []).map(e => ({item: String(e.item), price: Number(e.price)})).filter(e => e.price > 0);
		status.set(uuid, {online: !!d.online, money: d.money == null ? null : String(d.money), items, shop, healPrice: Number(d.healPrice) || null, at: Date.now()});
		onStatus(uuid);
	}
	function patchMoney(uuid, money) {
		const s = status.get(uuid);
		if (s) { s.money = String(money); onStatus(uuid); }
	}
	function askStatus(uuid, force = false) {
		const s = status.get(uuid);
		if (!force && s && Date.now() - s.at < STATUS_TTL_MS) return;
		if (!force && Date.now() - (statusAsked.get(uuid) || 0) < 3000) return;
		if (store.allOps().some(o => o.kind === 'status' && o.uuid === uuid && o.state === 'pending')) return;
		statusAsked.set(uuid, Date.now());
		enqueue('status', uuid);
	}
	const getStatus = uuid => status.get(uuid) || null;

	const CATALOG = catalog();
	const itemName = id => CATALOG[id]?.name || String(id).replace(/^cobblemon:/, '').replace(/_/g, ' ');

	/** Vista para la web del propio jugador. */
	function view(uuid) {
		const s = status.get(uuid);
		return {
			known: !!s, online: s?.online ?? null, money: s?.money ?? null, healPrice: s?.healPrice ?? null,
			items: s ? Object.entries(s.items).filter(([k]) => CATALOG[k]).map(([id, count]) => ({id, count, ...CATALOG[id]})) : [],
			shop: s ? s.shop.filter(e => CATALOG[e.item]).map(e => ({...e, ...CATALOG[e.item]})) : [],
			at: s?.at ?? null,
		};
	}

	function stop() { clearInterval(retry); for (const id of [...waiters.keys()]) giveUp(id); }

	return {enqueue, request, pendingForBridge, onResults, refund, askStatus, getStatus, view, itemName, catalog: CATALOG, stop};
}

module.exports = {createEcon};
