'use strict';
// Comprueba el modo con BRIDGE_PORT: la API del mod solo responde en el puerto local, y /sprites sirve la carpeta.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {createServer} = require('../src/server');
const {bridgePost} = require('./fake-bridge');

(async () => {
	const SECRET = 'test-secret-0123456789';
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-'));
	fs.mkdirSync(path.join(tmp, 'sprites', 'front'), {recursive: true});
	fs.writeFileSync(path.join(tmp, 'sprites', 'front', 'pikachu.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
	const {server, bridgeServer} = createServer({bridgeSecret: SECRET, dataFile: path.join(tmp, 's.json'), bridgePort: 1, spritesDir: path.join(tmp, 'sprites')});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	await new Promise(r => bridgeServer.listen(0, '127.0.0.1', r));
	const web = `http://127.0.0.1:${server.address().port}`, bridge = `http://127.0.0.1:${bridgeServer.address().port}`;
	const payload = {uuid: '00000000-0000-0000-0000-00000000000a', name: 'Steve', party: []};

	assert.strictEqual((await bridgePost(web, SECRET, '/bridge/snapshot', payload)).status, 404, 'la API del mod no debe estar en el puerto público');
	assert.strictEqual((await bridgePost(bridge, SECRET, '/bridge/snapshot', payload)).status, 200);
	assert.strictEqual((await fetch(bridge + '/')).status, 404, 'el puerto del mod no sirve la web');
	assert.match(await (await fetch(web + '/config.js')).text(), /"\/sprites"/);
	assert.strictEqual((await fetch(web + '/sprites/front/pikachu.png')).status, 200);
	assert.strictEqual((await fetch(web + '/sprites/..%2F..%2Fs.json')).status, 404);
	assert.strictEqual((await fetch(web + '/sprites/front/mew.png')).status, 404);
	console.log('OK: puerto del mod separado y sprites propios');
	server.close(); bridgeServer.close();
})().catch(e => { console.error(e); process.exit(1); });
