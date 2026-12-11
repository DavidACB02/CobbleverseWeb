# CobbleWeb · Combates online con tus Pokémon de Cobbleverse

![Node.js](https://img.shields.io/badge/Node.js-20+-339933) ![Kotlin](https://img.shields.io/badge/Kotlin-Fabric%20mod-7F52FF) ![WebSocket](https://img.shields.io/badge/WebSocket-tiempo%20real-blue) ![PWA](https://img.shields.io/badge/PWA-móvil-5A0FC8)

En mi servidor de Minecraft con el modpack **Cobbleverse** (Cobblemon) quería que los jugadores pudieran combatir con sus propios Pokémon también desde el navegador o el móvil, sin estar dentro del juego. CobbleWeb es la solución que monté: un mod que saca los equipos del servidor y una web donde se combate en tiempo real con el simulador de Pokémon Showdown.

## Qué hace

- **Vinculación de cuentas**: el jugador saca un código en la web y escribe `/vincular CODIGO` en el juego.
- **Combates 1 contra 1 en tiempo real** por WebSocket, con el motor de Pokémon Showdown y varios modos de combate.
- **Colección**: la web muestra los Pokémon del jugador tal y como los tiene en el servidor.
- **Torneos, apuestas, tienda de objetos y economía** propia de la web.
- **Inicio de sesión con contraseña** además del enlace desde el juego, y recompensas que se reclaman dentro del juego.
- **PWA**: se instala en el móvil como una app.

## Cómo encaja

```
Servidor Minecraft (Cobbleverse)        Backend (Node.js)                   Navegador / móvil
 bridge-mod  ── HTTP firmado (HMAC) ──▶  /bridge/snapshot, /bridge/link
                (petición saliente)      motor Showdown (1 por combate) ◀── WebSocket /ws ──▶ web
```

- El servidor de Minecraft no abre puertos: el mod hace peticiones salientes al backend.
- Todas las peticiones del mod van firmadas con **HMAC-SHA256** y marca de tiempo para evitar suplantaciones.
- La web se publica en internet con **Tailscale Funnel**, sin abrir puertos en el router.

## Tecnologías

| Parte | Tecnologías |
|---|---|
| Backend | Node.js, WebSocket (`ws`), Pokémon Showdown como motor de combate |
| Web | HTML, CSS y JavaScript sin frameworks, Service Worker (PWA) |
| Mod | Kotlin, Fabric, API de Cobblemon, Gradle |
| Despliegue | Linux, systemd, Tailscale Funnel |

## Estructura

```
server/       Backend y web (src/, public/, tools/ con pruebas, deploy/)
bridge-mod/   Mod de Fabric para el servidor de Minecraft
DESPLIEGUE.md Guía paso a paso para publicarlo
```

## Probarlo sin Minecraft

Necesitas Node.js 20 o superior.

```bash
cd server
npm install
npm test        # pruebas de extremo a extremo: vinculación, combates, torneos, apuestas, login...
npm run demo    # combate por consola con los equipos de samples/
BRIDGE_SECRET="un-secreto-largo-de-al-menos-16" PORT=8080 npm start
```

Con `tools/fake-bridge.js` se simula el mod para vincular cuentas y enviar equipos de prueba.

## Instalar el mod

1. `cd bridge-mod && ./gradlew build` (Java 21). El jar queda en `build/libs/`.
2. Cópialo a la carpeta `mods/` del servidor.
3. En `config/cobbleweb-bridge.json` pon la URL del backend y el mismo secreto que `BRIDGE_SECRET`.

El despliegue completo está en [DESPLIEGUE.md](DESPLIEGUE.md).

## Lo que aprendí

Combinar tres mundos distintos: un mod de Minecraft en Kotlin, un backend en tiempo real con WebSockets y una web instalable. También a diseñar una comunicación segura entre servidores con firmas HMAC y a publicar un servicio en internet de forma segura con Tailscale.

## Autor

**David Alberto Cruz Barranco** · Técnico Superior en ASIR y DAM · Córdoba
