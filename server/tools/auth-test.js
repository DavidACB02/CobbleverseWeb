'use strict';
// Login con nick + contraseña: poner contraseña desde sesión vinculada, entrar desde otro "dispositivo",
// límites de intentos, cambio de contraseña cierra sesiones con contraseña pero no las vinculadas.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const {createServer} = require('../src/server');
const {bridgePost} = require('./fake-bridge');

(async () => {
	const SECRET = 'test-secret-0123456789';
	const dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-')), 's.json');
	const {server, store} = createServer({bridgeSecret: SECRET, dataFile, turnTimeoutMs: 0, recoverBets: false});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${server.address().port}`;
	const U = '00000000-0000-0000-0000-00000000000a';
	const post = (p, body, cookie, extra = {}) => fetch(base + p, {method: 'POST', headers: {'content-type': 'application/json', ...(cookie ? {cookie} : {}), ...extra}, body: JSON.stringify(body || {})});
	const me = cookie => fetch(base + '/api/me', {headers: {cookie}}).then(r => r.json());

	// Vincula el dispositivo 1 con /vincular
	let r = await fetch(base + '/api/link/start', {method: 'POST'});
	const dev1 = r.headers.get('set-cookie').split(';')[0];
	const {code} = await r.json();
	assert.strictEqual((await bridgePost(base, SECRET, '/bridge/link', {uuid: U, name: 'Jugador1', code})).status, 200);
	assert.strictEqual((await me(dev1)).account.hasPassword, false);

	// Sin contraseña no se puede entrar
	r = await post('/api/login', {name: 'Jugador1', password: 'loquesea123'});
	assert.strictEqual(r.status, 401);
	// Sin sesión no se puede poner contraseña
	assert.strictEqual((await post('/api/account/password', {password: 'clave-segura-1'})).status, 401);
	// Formulario (no JSON) rechazado
	assert.strictEqual((await fetch(base + '/api/account/password', {method: 'POST', headers: {cookie: dev1, 'content-type': 'application/x-www-form-urlencoded'}, body: 'password=xxxxxxxxxx'})).status, 415);
	// Validación
	assert.strictEqual((await post('/api/account/password', {password: 'corta'}, dev1)).status, 400);
	assert.strictEqual((await post('/api/account/password', {password: 'xxjugador1xx'}, dev1)).status, 400);
	r = await post('/api/account/password', {password: 'clave-segura-1'}, dev1);
	assert.strictEqual(r.status, 200);
	assert.strictEqual((await r.json()).account.hasPassword, true);
	const raw = fs.readFileSync(dataFile, 'utf8');
	assert.ok(!raw.includes('clave-segura-1'), 'la contraseña no se guarda en claro');
	assert.ok(!JSON.stringify(await me(dev1)).includes('scrypt'), 'el hash no sale por la API');

	// Dispositivo 2 entra con nick (sin distinguir mayúsculas) + contraseña
	r = await post('/api/login', {name: 'jugador1', password: 'clave-segura-1'});
	assert.strictEqual(r.status, 200);
	const dev2 = r.headers.get('set-cookie').split(';')[0];
	assert.ok(/HttpOnly/.test(r.headers.get('set-cookie')));
	const m2 = await me(dev2);
	assert.strictEqual(m2.player.uuid, U);
	assert.strictEqual(m2.account.thisSession, 'password');
	// WebSocket con la sesión del dispositivo 2
	const ws = new WebSocket(base.replace('http', 'ws') + '/ws', {headers: {cookie: dev2}});
	const first = await new Promise(res => ws.once('message', d => res(JSON.parse(d))));
	assert.strictEqual(first.type, 'me');
	const closed = new Promise(res => ws.on('close', c => res(c)));

	// Cambiar la contraseña desde el dispositivo 1 cierra la sesión del 2 (y su WebSocket), pero no la del 1
	r = await post('/api/account/password', {password: 'otra-clave-22'}, dev1);
	assert.strictEqual((await r.json()).closed, 1);
	assert.strictEqual(await closed, 4001);
	assert.strictEqual((await me(dev2)).linked, false);
	assert.strictEqual((await me(dev1)).linked, true);
	assert.strictEqual((await post('/api/login', {name: 'Jugador1', password: 'clave-segura-1'})).status, 401);

	// Límite por cuenta: tras 8 fallos (contando los de antes), bloquea aunque la contraseña sea correcta
	for (let i = 0; i < 7; i++) assert.strictEqual((await post('/api/login', {name: 'Jugador1', password: 'mal' + i + 'xxxxx'})).status, 401);
	r = await post('/api/login', {name: 'Jugador1', password: 'otra-clave-22'});
	assert.strictEqual(r.status, 429, 'bloqueado tras muchos fallos');
	// Límite por IP (cabecera X-Forwarded-For del proxy de Funnel)
	for (let i = 0; i < 15; i++) await post('/api/login', {name: 'nadie' + i, password: 'xxxxxxxxxx'}, null, {'x-forwarded-for': '203.0.113.9'});
	assert.strictEqual((await post('/api/login', {name: 'otro', password: 'xxxxxxxxxx'}, null, {'x-forwarded-for': '203.0.113.9'})).status, 429);
	assert.strictEqual((await post('/api/login', {name: 'otro', password: 'xxxxxxxxxx'}, null, {'x-forwarded-for': '198.51.100.7'})).status, 401, 'otra IP no queda bloqueada');

	// Tras pasar la ventana, se puede volver a entrar
	const realNow = Date.now; Date.now = () => realNow() + 16 * 60_000;
	r = await post('/api/login', {name: 'Jugador1', password: 'otra-clave-22'});
	Date.now = realNow;
	assert.strictEqual(r.status, 200);
	const dev3 = r.headers.get('set-cookie').split(';')[0];

	// Cerrar las demás sesiones desde el 3: se cierra también la vinculada (dev1)
	r = await post('/api/account/logout-others', {}, dev3);
	assert.strictEqual((await r.json()).closed, 1);
	assert.strictEqual((await me(dev1)).linked, false);
	// Quitar contraseña: ya no se puede entrar con ella
	assert.strictEqual((await post('/api/account/password/remove', {}, dev3)).status, 200);
	assert.strictEqual((await post('/api/login', {name: 'Jugador1', password: 'otra-clave-22'})).status, 401);
	assert.strictEqual((await me(dev3)).linked, true, 'la sesión actual sigue abierta');
	// Salir
	await post('/api/logout', {}, dev3);
	assert.strictEqual((await me(dev3)).linked, false);

	console.log('Login con contraseña: OK');
	server.close();
	setTimeout(() => process.exit(0), 300);
})().catch(e => { console.error(e); process.exit(1); });
