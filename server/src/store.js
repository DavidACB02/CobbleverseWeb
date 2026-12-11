'use strict';
/**
 * Almacén mínimo en un archivo JSON (suficiente para el prototipo; cambiar a SQLite/Postgres después).
 * Guarda: jugadores (uuid -> nombre, equipo, fecha) y sesiones web (token -> uuid).
 */
const fs = require('fs');
const path = require('path');

class Store {
	constructor(file) {
		this.file = file;
		this.data = {players: {}, sessions: {}};
		if (file && fs.existsSync(file)) this.data = JSON.parse(fs.readFileSync(file, 'utf8'));
		// Operaciones de objetos/dinero hacia el juego (ver econ.js). Se guardan para no perder ninguna al reiniciar.
		this.data.ops = this.data.ops || {};
		this._timer = null;
	}
	_save() {
		if (!this.file) return;
		clearTimeout(this._timer);
		this._timer = setTimeout(() => {
			fs.mkdirSync(path.dirname(this.file), {recursive: true});
			const tmp = this.file + '.tmp';
			fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1));
			fs.renameSync(tmp, this.file);
		}, 200);
	}
	getPlayer(uuid) { return this.data.players[uuid] || null; }
	upsertPlayer(uuid, patch) {
		this.data.players[uuid] = {...(this.data.players[uuid] || {uuid}), ...patch};
		this._save();
		return this.data.players[uuid];
	}
	sessionPlayer(token) {
		const uuid = token && this.data.sessions[token];
		return uuid ? this.getPlayer(uuid) : null;
	}
	/** via: 'link' (código /vincular) o 'password' (nick + contraseña). */
	bindSession(token, uuid, via = 'link') {
		this.data.sessions[token] = uuid;
		this.data.sessionInfo = this.data.sessionInfo || {};
		this.data.sessionInfo[token] = {via, at: new Date().toISOString()};
		this._save();
	}
	/** Cierra las sesiones de un jugador (todas, o solo las de un tipo), menos `except`. Devuelve cuántas. */
	dropSessionsOf(uuid, {except = null, via = null} = {}) {
		const info = this.data.sessionInfo || {};
		let n = 0;
		for (const [t, u] of Object.entries(this.data.sessions)) {
			if (u !== uuid || t === except) continue;
			if (via && (info[t]?.via || 'link') !== via) continue;
			delete this.data.sessions[t]; delete info[t]; n++;
		}
		this._save();
		return n;
	}
	sessionsOf(uuid) {
		const info = this.data.sessionInfo || {};
		return Object.entries(this.data.sessions).filter(([, u]) => u === uuid).map(([t]) => ({token: t, via: info[t]?.via || 'link', at: info[t]?.at || null}));
	}
	putOp(op) { this.data.ops[op.id] = op; this._save(); return op; }
	getOp(id) { return this.data.ops[id] || null; }
	allOps() { return Object.values(this.data.ops); }
	/** Guarda ya (sin esperar): se usa antes de entregar dinero u objetos. */
	flush() {
		if (!this.file) return;
		clearTimeout(this._timer);
		fs.mkdirSync(path.dirname(this.file), {recursive: true});
		const tmp = this.file + '.tmp';
		fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1));
		fs.renameSync(tmp, this.file);
	}
	dropSession(token) {
		delete this.data.sessions[token];
		if (this.data.sessionInfo) delete this.data.sessionInfo[token];
		this._save();
	}
}

module.exports = {Store};
