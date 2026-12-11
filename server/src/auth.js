'use strict';
/**
 * Inicio de sesión con nick de Minecraft + contraseña (alternativa a /vincular).
 *
 * - La contraseña solo se puede poner o cambiar desde una sesión ya abierta (vinculada con /vincular
 *   o abierta con la contraseña anterior). Así nadie puede ponérsela a la cuenta de otro.
 * - Se guarda con scrypt y sal aleatoria (nunca en claro).
 * - Límites de intentos fallidos: por cuenta, por IP y en total, para frenar ataques de fuerza bruta.
 * - Al cambiar o quitar la contraseña se cierran las sesiones abiertas con contraseña en otros
 *   dispositivos; las vinculadas con /vincular se mantienen (hay un botón aparte para cerrarlas todas).
 */
const crypto = require('crypto');

const MIN_LEN = 8, MAX_LEN = 128;
const WINDOW_MS = 15 * 60_000;
const LIMITS = {account: 8, ip: 15, global: 200};
const SCRYPT = {N: 16384, r: 8, p: 1, keylen: 64};

const scrypt = (pw, salt) => new Promise((res, rej) =>
	crypto.scrypt(pw, salt, SCRYPT.keylen, {N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024}, (e, k) => e ? rej(e) : res(k)));

async function hashPassword(pw) {
	const salt = crypto.randomBytes(16);
	const key = await scrypt(pw, salt);
	return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}
async function verifyPassword(pw, stored) {
	const [alg, N, r, p, salt, key] = String(stored || '').split('$');
	if (alg !== 'scrypt') return false;
	const want = Buffer.from(key, 'base64');
	const got = await new Promise((res, rej) => crypto.scrypt(pw, Buffer.from(salt, 'base64'), want.length,
		{N: Number(N), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024}, (e, k) => e ? rej(e) : res(k)));
	return got.length === want.length && crypto.timingSafeEqual(got, want);
}
// Hash de relleno: se usa cuando el nick no existe para que tarde lo mismo (no revela qué cuentas hay).
let dummyHash = null;
const dummy = async () => dummyHash || (dummyHash = await hashPassword(crypto.randomBytes(16).toString('hex')));

/** Contador de fallos en ventana deslizante. */
class Limiter {
	constructor() { this.m = new Map(); }
	_list(k) {
		const now = Date.now();
		const l = (this.m.get(k) || []).filter(t => now - t < WINDOW_MS);
		if (l.length) this.m.set(k, l); else this.m.delete(k);
		return l;
	}
	count(k) { return this._list(k).length; }
	hit(k) { const l = this._list(k); l.push(Date.now()); this.m.set(k, l); }
	clear(k) { this.m.delete(k); }
	retryMin(k) { const l = this._list(k); return l.length ? Math.max(1, Math.ceil((WINDOW_MS - (Date.now() - l[0])) / 60_000)) : 0; }
}

function validPassword(pw, name) {
	if (typeof pw !== 'string') return 'Contraseña inválida.';
	if (pw.length < MIN_LEN) return `La contraseña debe tener al menos ${MIN_LEN} caracteres.`;
	if (pw.length > MAX_LEN) return `La contraseña es demasiado larga (máximo ${MAX_LEN}).`;
	if (name && pw.toLowerCase().includes(String(name).toLowerCase())) return 'La contraseña no puede contener tu nick.';
	if (/^(.)\1+$/.test(pw) || /^(12345678|password|contraseña|qwertyui)/i.test(pw)) return 'Esa contraseña es demasiado fácil.';
	return null;
}

function createAuth({store}) {
	const fails = new Limiter();

	/** Busca la cuenta por nick (sin distinguir mayúsculas). Si hay varias con ese nick, la que tenga contraseña más reciente. */
	function findByName(name) {
		const n = String(name || '').trim().toLowerCase();
		if (!n || n.length > 32) return null;
		const all = Object.values(store.data.players).filter(p => p.name && p.name.toLowerCase() === n && p.auth?.hash);
		all.sort((a, b) => String(b.auth.setAt).localeCompare(String(a.auth.setAt)));
		return all[0] || null;
	}

	/** Devuelve {ok, uuid} o {ok:false, status, error}. */
	async function login(name, password, ip) {
		const acctKey = 'a:' + String(name || '').trim().toLowerCase();
		const ipKey = ip ? 'i:' + ip : null;
		const blocked = [[acctKey, LIMITS.account], [ipKey, LIMITS.ip], ['g', LIMITS.global]].find(([k, n]) => k && fails.count(k) >= n);
		if (blocked) return {ok: false, status: 429, error: `Demasiados intentos fallidos. Prueba de nuevo en ${fails.retryMin(blocked[0])} min.`};
		if (typeof password !== 'string' || password.length > MAX_LEN) return {ok: false, status: 400, error: 'Datos inválidos.'};
		const p = findByName(name);
		const ok = p ? await verifyPassword(password, p.auth.hash) : (await verifyPassword(password, await dummy()), false);
		if (!ok) {
			for (const k of [acctKey, ipKey, 'g']) if (k) fails.hit(k);
			return {ok: false, status: 401, error: 'Nick o contraseña incorrectos.'};
		}
		fails.clear(acctKey);
		return {ok: true, uuid: p.uuid};
	}

	/** Pone o cambia la contraseña de una cuenta con sesión abierta. Cierra las otras sesiones abiertas con contraseña. */
	async function setPassword(uuid, password, keepToken) {
		const p = store.getPlayer(uuid);
		if (!p) return {ok: false, error: 'Cuenta no encontrada.'};
		const bad = validPassword(password, p.name);
		if (bad) return {ok: false, error: bad};
		store.upsertPlayer(uuid, {auth: {hash: await hashPassword(password), setAt: new Date().toISOString()}});
		const closed = store.dropSessionsOf(uuid, {except: keepToken, via: 'password'});
		store.flush();
		return {ok: true, closed};
	}
	function removePassword(uuid, keepToken) {
		store.upsertPlayer(uuid, {auth: null});
		const closed = store.dropSessionsOf(uuid, {except: keepToken, via: 'password'});
		store.flush();
		return {ok: true, closed};
	}

	return {login, setPassword, removePassword, findByName, _fails: fails};
}

module.exports = {createAuth, hashPassword, verifyPassword, validPassword, MIN_LEN};
