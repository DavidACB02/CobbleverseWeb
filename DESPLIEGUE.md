# CobbleWeb: todo lo que tienes que hacer para ponerla en marcha

Esta guía reúne todos los pasos, en orden, desde compilar el mod hasta jugar el primer combate por internet. Está pensada para Ubuntu 24.04 LTS, que es lo que usa tu servidor. Calcula una o dos horas la primera vez.

Al terminar tendrás:

- La web pública en `https://<tu-maquina>.<tu-tailnet>.ts.net`, gracias a Tailscale Funnel.
- El mod puente en el servidor de Minecraft, enviando a la web la party de cada jugador.
- Los jugadores vinculando su cuenta con `/vincular CODIGO` y combatiendo desde el navegador.

```
Internet ──HTTPS──▶ Tailscale Funnel (443) ──▶ 127.0.0.1:8080  web + combates   (público)
Servidor Minecraft ── mod puente ─────────────▶ 127.0.0.1:8081  API del mod      (solo local)
```

Todo va en la misma máquina Linux que el servidor de Minecraft.

---

## Lista de comprobación

- [ ] 1. Enviarme los datos del servidor
- [ ] 2. Instalar Java 21, Node.js y Tailscale
- [ ] 3. Compilar el mod puente
- [ ] 4. Instalar y arrancar la web
- [ ] 5. Instalar y configurar el mod en el servidor
- [ ] 6. Publicar la web con Funnel
- [ ] 7. Decidir los sprites
- [ ] 8. Hacer que todo arranque solo
- [ ] 9. Probar de principio a fin

---

## 1. Enviarme los datos del servidor

Con esto ajusto lo que falta antes de que compiles:

1. **Sistema**: Ubuntu 24.04 LTS (ya lo tengo).
2. **Lista de mods**: ya la tengo (Cobblemon 1.8.4, misma versión en el servidor).
3. **Formato de almacenamiento de Cobblemon**: abre `config/cobblemon/main.json` y busca la línea `"storageFormat"`. Dime qué valor tiene (`nbt`, `json` o `mongodb`).

## 2. Instalar lo necesario

En la máquina del servidor (Ubuntu 24.04 LTS):

```bash
# Java 21 (probablemente ya lo tienes, porque el servidor de Minecraft lo usa)
sudo apt update
sudo apt install -y openjdk-21-jdk

# Node.js 22 LTS (el de los repositorios de Ubuntu 24.04 es la versión 18, demasiado antigua)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs

# Tailscale (si aún no está instalado)
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

Comprueba las versiones:

```bash
java -version      # debe decir 21
node -v            # v22 o superior
tailscale version  # 1.38.3 o superior
```

En la consola de administración de Tailscale:

1. En [DNS](https://login.tailscale.com/admin/dns), activa **MagicDNS** y **HTTPS Certificates**.
2. En [Access controls](https://login.tailscale.com/admin/acls), da permiso de Funnel. Si no lo haces, el comando `tailscale funnel` del paso 6 te muestra un enlace para hacerlo. A mano, se añade esto a la política:

```json
"nodeAttrs": [
  { "target": ["autogroup:member"], "attr": ["funnel"] }
]
```

## 3. Compilar el mod puente

1. Copia la carpeta `cobble-web` del proyecto a la máquina, en `/opt/cobble-web`.
2. **Copia el jar de Cobblemon del servidor** a `bridge-mod/libs/`, para compilar exactamente contra esa versión:

   ```
   cp /ruta/del/servidor/mods/Cobblemon-fabric-1.8.4+1.21.1.jar /opt/cobble-web/bridge-mod/libs/
   ```

   Tu instancia de Cobbleverse usa Cobblemon 1.8.4 para Minecraft 1.21.1. Si el servidor tiene otra versión, copia la suya: el mod se compila contra el jar que haya en `libs/`.
3. Compila:

   ```
   cd /opt/cobble-web/bridge-mod
   chmod +x gradlew
   ./gradlew build
   ```
4. La primera vez tarda varios minutos, porque descarga Minecraft y las dependencias. El resultado queda en `bridge-mod/build/libs/cobbleweb-bridge-0.1.0.jar`.

Si falla, copia el error y envíamelo. El código del mod no se ha podido compilar todavía, así que es posible que haya que corregir algo en este paso.

## 4. Instalar y arrancar la web

1. Entra en la carpeta: `cd /opt/cobble-web/server`
2. Instala las dependencias: `npm ci`
3. Comprueba que todo funciona: `npm test`. Deben salir dos líneas que empiezan por `OK:`.
4. Crea la configuración: `cp deploy/cobbleweb.env.example deploy/cobbleweb.env && chmod 600 deploy/cobbleweb.env`
5. Genera un secreto y pégalo en `BRIDGE_SECRET=` dentro de `deploy/cobbleweb.env`:

   ```
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

6. Arranca la web: `chmod +x deploy/start.sh && ./deploy/start.sh`. Debe mostrar:

   ```
   Cobble web en http://localhost:8080
   API del mod puente en http://127.0.0.1:8081
   ```

7. Abre http://localhost:8080 en esa máquina. Debe aparecer «Vincula tu cuenta de Minecraft».

Valores de `deploy/cobbleweb.env`:

| Variable | Valor recomendado | Qué hace |
| --- | --- | --- |
| `PORT` | `8080` | Puerto de la web |
| `HOST` | `127.0.0.1` | Solo escucha en local; Funnel la publica |
| `BRIDGE_PORT` | `8081` | Puerto solo local para el mod |
| `BRIDGE_SECRET` | El generado | Secreto compartido con el mod |
| `COOKIE_SECURE` | `1` | Cookies solo por HTTPS (Funnel usa HTTPS) |
| `TURN_TIMEOUT_MS` | `90000` | Tiempo por turno (90 s) |
| `DATA_FILE` | `./data/store.json` | Cuentas vinculadas e historial |
| `SPRITES_DIR` | Ver paso 7 | Carpeta de sprites propios |

## 5. Instalar y configurar el mod en el servidor

1. Para el servidor de Minecraft.
2. Copia `cobbleweb-bridge-0.1.0.jar` a la carpeta `mods/` del servidor. Cobbleverse ya incluye Fabric API, Fabric Language Kotlin y Cobblemon, que son las dependencias del mod.
3. Arranca el servidor una vez. Se crea `config/cobbleweb-bridge.json`.
4. Para el servidor y edita ese archivo:

   ```json
   {
     "backendUrl": "http://127.0.0.1:8081",
     "secret": "<el mismo BRIDGE_SECRET del paso 4>",
     "syncIntervalSeconds": 30
   }
   ```

5. Arranca de nuevo el servidor. En el registro debe aparecer `CobbleWeb Bridge listo. Backend: http://127.0.0.1:8081`.

Comandos que añade el mod:

| Comando | Quién | Qué hace |
| --- | --- | --- |
| `/vincular CODIGO` | Cualquier jugador | Une su cuenta de Minecraft con la web |
| `/cobbleweb sync` | Cualquier jugador | Envía su party a la web en ese momento |

Además, el mod envía la party sola al entrar al servidor y cada 30 segundos si ha cambiado. Los combates de la web no cambian nada dentro del juego.

## 6. Publicar la web con Funnel

Con la web arrancada (paso 4):

```bash
sudo tailscale funnel --bg 8080
sudo tailscale funnel status
```

`status` muestra la dirección pública, del tipo `https://<tu-maquina>.<tu-tailnet>.ts.net`. Esa es la dirección que das a tus jugadores.

- Con `--bg` sigue publicada aunque reinicies.
- Para dejar de publicarla: `sudo tailscale funnel --https=443 off`
- Publica **solo** el 8080, nunca el 8081.
- Funnel está en beta y tiene un límite de ancho de banda. Para unos pocos combates a la vez debería bastar (estimación).

## 7. Decidir los sprites

Por defecto la web enlaza los sprites de play.pokemonshowdown.com. Son propiedad de Nintendo y Game Freak, y en una web pública es mejor no usarlos. Elige una opción:

| Opción | Cómo | Resultado |
| --- | --- | --- |
| Sprites propios (recomendada) | Crea `server/sprites/` con las carpetas `front/`, `back/`, `front-shiny/` y `back-shiny/`, y pon `SPRITES_DIR=./sprites` en `cobbleweb.env` | Usa tus imágenes |
| Sin sprites | `SPRITES_DIR=./sprites` con la carpeta vacía | La web funciona igual, sin imágenes |
| Sprites de Showdown | No pongas `SPRITES_DIR` | Solo para uso privado |

Los archivos se llaman `<id>.png`, con el nombre en minúsculas y sin espacios: `garchomp.png`, `ninetales-alola.png`. Si falta el shiny o la espalda, se usa el frontal.

Reinicia la web después de cambiar `cobbleweb.env` (`sudo systemctl restart cobbleweb` una vez hecho el paso 8).

## 8. Hacer que todo arranque solo

1. Edita `deploy/cobbleweb.service`: pon en `User=` el usuario que ejecuta el servidor de Minecraft y revisa que las rutas sean `/opt/cobble-web/server`.
2. Instálalo:

   ```
   sudo cp deploy/cobbleweb.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now cobbleweb
   systemctl status cobbleweb
   ```

3. Para ver el registro: `journalctl -u cobbleweb -f`

Funnel ya queda activo tras reiniciar gracias a `--bg`.

## 9. Probar de principio a fin

1. Desde el móvil, **sin** Tailscale activo, abre `https://<tu-maquina>.<tu-tailnet>.ts.net/healthz`. Debe responder `{"ok":true}`.
2. Abre la web y pulsa «Obtener código».
3. Entra al servidor de Minecraft y escribe `/vincular CODIGO`. En el juego debe salir «Cuenta vinculada» y la web debe pasar sola al lobby.
4. Comprueba que en «Tu equipo» aparece tu party. Si sale algún aviso en amarillo, envíamelo: es contenido del pack que el motor no reconoce.
5. Con un segundo jugador (u otra cuenta en otro navegador), vincula, desafía y juega un combate completo.
6. Recarga la página en mitad del combate: debe recuperarse.

Si en el paso 5 la página se queda «Esperando…» y no avanza, los WebSockets no están pasando por Funnel. Envíame lo que veas y lo resolvemos.

## Problemas frecuentes

| Síntoma | Causa probable | Solución |
| --- | --- | --- |
| `gradlew` no encuentra `maven.modrinth:cobblemon` | No hay jar de Cobblemon en `bridge-mod/libs/` | Copia el jar del servidor (paso 3) |
| Error de compilación en un archivo `.kt` | Cambios en la API de Cobblemon | Envíame el error |
| «No se pudo conectar con la web» en el juego | La web no está arrancada o `backendUrl` es incorrecto | Arranca la web y revisa `http://127.0.0.1:8081` |
| La web responde 401 al mod | Los secretos no coinciden | Copia el mismo `BRIDGE_SECRET` en los dos archivos |
| «Código inválido o caducado» | Han pasado más de 10 minutos | Pide otro código en la web |
| La web no carga desde fuera | Funnel apagado o sin permiso | `sudo tailscale funnel status` y revisa el paso 2 |
| Tras vincular, no sale la sesión | `COOKIE_SECURE=1` abriendo por `http://` | Entra siempre por la dirección `https://` de Funnel |

## Mantenimiento

- **Copia de seguridad:** guarda de vez en cuando `server/data/store.json`, con las cuentas vinculadas y el historial.
- **Actualizar Cobbleverse:** si cambia la versión de Cobblemon, cambia el jar de `bridge-mod/libs/` por el nuevo, recompila el mod y sustituye el jar en `mods/`.
- **Secreto:** `deploy/cobbleweb.env` contiene el secreto del mod. No lo compartas ni lo subas a ningún sitio.

## Seguridad

- Solo el puerto 8080 sale a internet. La API del mod escucha en `127.0.0.1:8081` y exige una firma HMAC con el secreto.
- El navegador solo envía elecciones. Los equipos vienen del mod y los combates se resuelven en el servidor, así que un jugador no puede inventarse un equipo desde la web.
