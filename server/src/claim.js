'use strict';
/**
 * Recompensa periódica: cada jugador vinculado puede reclamar CLAIM_AMOUNT (500) de dinero del juego
 * cada CLAIM_EVERY_MIN (20) minutos desde la web. Sirve aunque no esté conectado al juego.
 *
 * - El tiempo de espera se guarda por jugador (uuid) en el almacén, no por dispositivo: da igual desde
 *   cuántos móviles o pestañas se pulse, y sobrevive a reinicios de la web.
 * - El dinero lo da el mod con la operación "reward" (la misma de los premios de torneo, con su tope).
 * - El tiempo de espera empieza AL PEDIRLA y se guarda en disco antes de encolar el pago: dos pulsaciones
 *   seguidas nunca cobran dos veces. Si el juego dice que no (o nunca llegó a recibirla), se devuelve el
 *   turno para poder reclamar otra vez. Si el resultado es dudoso, NO se devuelve (mejor no duplicar).
 */
const DEFAULTS = {amount: 500, everyMs: 20 * 60_000, giveUpMs: 60_000, tickMs: 2000};

function claimEnv() {
	const e = process.env, c = {};
	if (e.CLAIM_AMOUNT) c.amount = Number(e.CLAIM_AMOUNT);
	if (e.CLAIM_EVERY_MIN) c.everyMs = Number(e.CLAIM_EVERY_MIN) * 60_000;
	return c;
}

function createClaims({store, econ, sendTo, log = console, config = {}}) {
	const C = {...DEFAULTS, ...config};
	const enabled = Number.isInteger(C.amount) && C.amount > 0 && C.everyMs > 0;
	store.data.claims = store.data.claims || {};
	const get = uuid => store.data.claims[uuid] || (store.data.claims[uuid] = {lastAt: 0, prevLastAt: 0, opId: null, total: 0, count: 0});
	const fmt = n => `${Number(n).toLocaleString('es-ES')} ₽`;

	function view(uuid) {
		const c = store.data.claims[uuid];
		const waitMs = c ? Math.max(0, c.lastAt + C.everyMs - Date.now()) : 0;
		return {enabled, amount: C.amount, everyMs: C.everyMs, waitMs: c?.opId ? 0 : waitMs, pending: !!c?.opId};
	}
	const push = uuid => sendTo(uuid, {type: 'claim', claim: view(uuid)});

	/** Revisa cómo va el pago pendiente de un jugador. */
	function sync(uuid) {
		const c = store.data.claims[uuid];
		if (!c?.opId) return;
		const op = store.getOp(c.opId);
		const restore = why => {
			c.lastAt = c.prevLastAt; c.opId = null; store.flush(); push(uuid);
			sendTo(uuid, {type: 'notice', text: `No se pudo dar la recompensa: ${why}. Puedes volver a intentarlo.`});
		};
		if (!op || op.state === 'cancelled') return restore('el servidor de Minecraft no responde');
		if (op.state === 'pending') {
			// Si el mod no la ha recogido en un minuto (Minecraft apagado), se cancela y se devuelve el turno.
			if (!op.deliveredAt && Date.now() - op.createdAt > C.giveUpMs) {
				op.state = 'cancelled'; op.doneAt = Date.now(); store.putOp(op);
				restore('el servidor de Minecraft no responde');
			}
			return; // ya entregada al mod: se espera su respuesta (puede tardar si se reinicia)
		}
		// done
		const r = op.result || {};
		if (r.ok) {
			c.opId = null; c.total += C.amount; c.count++; store.flush(); push(uuid);
			log.info?.(`CobbleWeb: recompensa de ${C.amount} para ${uuid}`);
			return sendTo(uuid, {type: 'notice', text: `🎁 Has recibido ${fmt(op.money)} en tu cuenta del juego.`});
		}
		if (r.uncertain) {
			c.opId = null; store.flush(); push(uuid);
			log.error(`CobbleWeb: recompensa DUDOSA ${op.id} de ${uuid}; revisar a mano`);
			return sendTo(uuid, {type: 'notice', text: 'La recompensa quedó a medias por un reinicio del juego; un admin lo revisará.'});
		}
		restore(r.error || 'error');
	}

	function claim(uuid) {
		if (!enabled) return sendTo(uuid, {type: 'notice', text: 'Las recompensas están desactivadas.'});
		const c = get(uuid);
		sync(uuid);
		if (c.opId) return sendTo(uuid, {type: 'notice', text: 'Tu recompensa ya se está entregando...'});
		const now = Date.now();
		const wait = c.lastAt + C.everyMs - now;
		if (wait > 0) { push(uuid); return sendTo(uuid, {type: 'notice', text: `Aún no: podrás reclamar otra vez en ${Math.ceil(wait / 60_000)} min.`}); }
		c.prevLastAt = c.lastAt; c.lastAt = now;
		const op = econ.enqueue('reward', uuid, {money: String(C.amount), reason: 'recompensa de la web'}, {claim: true});
		c.opId = op.id;
		store.flush(); // el turno gastado queda en disco antes de que el mod pueda pagar
		push(uuid);
		sendTo(uuid, {type: 'notice', text: `Reclamando ${fmt(C.amount)}...`});
	}

	const timer = setInterval(() => {
		for (const [uuid, c] of Object.entries(store.data.claims)) if (c.opId) sync(uuid);
	}, C.tickMs);
	timer.unref?.();

	return {claim, view, sync, stop: () => clearInterval(timer), config: C};
}

module.exports = {createClaims, claimEnv};
