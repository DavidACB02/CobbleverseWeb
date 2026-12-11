package cobbleweb.bridge

import com.cobblemon.mod.common.Cobblemon
import com.google.gson.JsonObject
import com.mojang.brigadier.arguments.StringArgumentType
import net.fabricmc.api.ModInitializer
import net.fabricmc.fabric.api.command.v2.CommandRegistrationCallback
import net.fabricmc.fabric.api.event.lifecycle.v1.ServerTickEvents
import net.fabricmc.fabric.api.networking.v1.ServerPlayConnectionEvents
import net.minecraft.commands.Commands
import net.minecraft.network.chat.Component
import net.minecraft.server.level.ServerPlayer
import org.slf4j.LoggerFactory
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Mod puente CobbleWeb (solo servidor).
 * - /vincular <código>: une la cuenta web con este jugador.
 * - /cobbleweb sync: fuerza el envío de la party.
 * - Cada N segundos envía la party de los jugadores conectados si ha cambiado (y al entrar al servidor).
 * - Envía la colección completa (equipo + PC) y aplica los cambios guardados en la web
 *   (mover entre equipo y PC, cambiar movimientos por otros aprendibles). Ver [Collection].
 * Los combates web NO modifican nada en el juego.
 */
object CobbleWebBridge : ModInitializer {
    private val log = LoggerFactory.getLogger("cobbleweb-bridge")
    private lateinit var config: BridgeConfig
    private lateinit var client: BridgeClient
    /** Último hash enviado por jugador, para no reenviar si no hay cambios. */
    private val lastHash = ConcurrentHashMap<UUID, Int>()
    private var ticks = 0
    /** Planes ya aplicados hace poco (id -> momento), por si la web tarda en enterarse. */
    private val recentlyApplied = ConcurrentHashMap<String, Long>()
    @Volatile private var polling = false

    override fun onInitialize() {
        config = BridgeConfig.load()
        client = BridgeClient(config)
        if (config.webOps) WebOps.loadConfig()
        if (config.secret.length < 16 || config.secret.startsWith("CAMBIAME")) {
            log.warn("CobbleWeb: configura 'secret' en config/cobbleweb-bridge.json (igual que BRIDGE_SECRET del backend)")
        }

        CommandRegistrationCallback.EVENT.register { dispatcher, _, _ ->
            dispatcher.register(
                Commands.literal("vincular")
                    .then(Commands.argument("codigo", StringArgumentType.word()).executes { ctx ->
                        val player = ctx.source.playerOrException
                        link(player, StringArgumentType.getString(ctx, "codigo"))
                        1
                    })
            )
            dispatcher.register(
                Commands.literal("cobbleweb").then(Commands.literal("sync").executes { ctx ->
                    val player = ctx.source.playerOrException
                    lastHash.remove(player.uuid)
                    syncPlayer(player, announce = true)
                    1
                })
            )
        }

        ServerPlayConnectionEvents.JOIN.register { handler, _, _ ->
            lastHash.remove(handler.player.uuid)
            syncPlayer(handler.player, announce = false)
        }
        ServerPlayConnectionEvents.DISCONNECT.register { handler, _ -> lastHash.remove(handler.player.uuid) }

        ServerTickEvents.END_SERVER_TICK.register { server ->
            ticks++
            if (ticks % (20 * config.syncIntervalSeconds.coerceAtLeast(5)) == 0) {
                server.playerList.players.filter { !it.hasDisconnected() }.forEach { syncPlayer(it, announce = false) }
            }
            if (config.applyWebChanges && ticks % (20 * config.pendingPollSeconds.coerceAtLeast(2)) == 0) pollPending(server)
            if (config.webOps && ticks % (20 * config.opsPollSeconds.coerceAtLeast(1)) == 0) pollOps(server)
            if (config.webOps && ticks % 100 == 0) WebOps.reloadShopIfChanged()
        }
        log.info("CobbleWeb Bridge listo. Backend: {}", config.backendUrl)
    }

    /** Debe llamarse en el hilo del servidor: lee la party ahí y envía en segundo plano. */
    private fun syncPlayer(player: ServerPlayer, announce: Boolean) {
        // Nunca leer el almacenamiento de alguien que se está yendo: puede estar ya descargado (salía como 0 Pokémon).
        if (player.hasDisconnected()) return
        val payload = runCatching { Collection.snapshotJson(player) }.getOrElse {
            log.warn("CobbleWeb: no se pudo leer la colección de {}", player.gameProfile.name, it)
            return
        }
        val hash = payload.toString().hashCode()
        if (lastHash[player.uuid] == hash) {
            if (announce) player.sendSystemMessage(Component.literal("[CobbleWeb] Tu equipo ya está sincronizado."))
            return
        }
        val server = player.server
        client.post("/bridge/snapshot", payload).whenComplete { res, err ->
            server.execute {
                if (err != null || res == null || res.status != 200) {
                    log.warn("CobbleWeb: fallo al sincronizar {}: {}", player.gameProfile.name, err?.message ?: res?.status)
                    if (announce) player.sendSystemMessage(Component.literal("[CobbleWeb] No se pudo conectar con la web."))
                    return@execute
                }
                lastHash[player.uuid] = hash
                if (announce) {
                    val problems = res.body?.getAsJsonArray("problems")?.size() ?: 0
                    val accepted = res.body?.get("accepted")?.asInt ?: 0
                    player.sendSystemMessage(Component.literal("[CobbleWeb] Colección sincronizada. Equipo para combates web: $accepted Pokémon" + if (problems > 0) ", $problems avisos (míralos en la web)" else ""))
                }
            }
        }
    }

    /** Resultados de planes aún no confirmados por la web (planId -> informe). Se reenvían hasta que la web los acepta. */
    private val unreported = ConcurrentHashMap<String, JsonObject>()
    /** Último aviso de "ahora no se puede" enviado por plan, para no llenar el chat. */
    private val busyNotified = ConcurrentHashMap<String, String>()

    private fun report(planId: String, payload: JsonObject) {
        unreported[planId] = payload
        client.post("/bridge/applied", payload).whenComplete { res, _ -> if (res?.status == 200) unreported.remove(planId) }
    }

    /** Pregunta a la web por cambios pendientes de los jugadores conectados y los aplica en el hilo del servidor. */
    private fun pollPending(server: net.minecraft.server.MinecraftServer) {
        if (polling) return
        // Primero, reenviar resultados que la web no llegó a recibir.
        unreported.forEach { (id, payload) -> report(id, payload) }
        val online = server.playerList.players.filter { !it.hasDisconnected() }
        if (online.isEmpty()) return
        val now = System.currentTimeMillis()
        // Un plan ya aplicado o rechazado no se vuelve a ejecutar nunca (hasta reiniciar el servidor, 24 h como mínimo).
        recentlyApplied.entries.removeIf { now - it.value > 24 * 3600_000L }
        val uuids = com.google.gson.JsonArray().apply { online.forEach { add(it.uuid.toString()) } }
        polling = true
        client.post("/bridge/pending", JsonObject().apply { add("uuids", uuids) }).whenComplete { res, err ->
            server.execute {
                polling = false
                if (err != null || res == null || res.status != 200) return@execute
                val plans = res.body?.get("plans")?.takeIf { it.isJsonObject }?.asJsonObject ?: return@execute
                for ((uuidStr, el) in plans.entrySet()) {
                    if (!el.isJsonObject) continue
                    val plan = el.asJsonObject
                    val planId = plan.get("id")?.takeIf { it.isJsonPrimitive }?.asString ?: continue
                    if (recentlyApplied.containsKey(planId)) continue
                    val player = runCatching { server.playerList.getPlayer(UUID.fromString(uuidStr)) }.getOrNull() ?: continue
                    if (player.hasDisconnected()) continue
                    val base = JsonObject().apply {
                        addProperty("uuid", player.uuid.toString())
                        addProperty("name", player.gameProfile.name)
                        addProperty("planId", planId)
                    }
                    val reason = try {
                        Collection.apply(player, plan)
                    } catch (e: Collection.Busy) {
                        // Ahora no se puede: se avisa una vez y se reintenta en el siguiente sondeo.
                        val why = e.message ?: "ocupado"
                        if (busyNotified.put(planId, why) != why) {
                            player.sendSystemMessage(Component.literal("[CobbleWeb] Tienes cambios de la web esperando: $why."))
                            client.post("/bridge/applied", base.deepCopy().apply { addProperty("busy", why) })
                        }
                        continue
                    } catch (e: Exception) {
                        log.error("CobbleWeb: fallo inesperado aplicando plan {}", planId, e)
                        "error interno; no se ha aplicado nada"
                    }
                    recentlyApplied[planId] = System.currentTimeMillis()
                    busyNotified.remove(planId)
                    if (reason == null) player.sendSystemMessage(Component.literal("[CobbleWeb] Se han aplicado los cambios que hiciste en la web."))
                    else player.sendSystemMessage(Component.literal("[CobbleWeb] No se aplicaron los cambios de la web: $reason"))
                    report(planId, base.apply {
                        addProperty("ok", reason == null)
                        if (reason != null) addProperty("error", reason)
                    })
                    lastHash.remove(player.uuid)
                    syncPlayer(player, announce = false)
                }
            }
        }
    }

    @Volatile private var opsPolling = false

    /**
     * Pide a la web las operaciones de objetos/dinero pendientes y las ejecuta en el hilo del servidor.
     * Cada operación se ejecuta como mucho una vez (ver [WebOps]); si el informe no llega a la web,
     * la web la vuelve a mandar y se responde con el resultado ya guardado.
     */
    private fun pollOps(server: net.minecraft.server.MinecraftServer) {
        if (opsPolling) return
        opsPolling = true
        client.post("/bridge/ops", JsonObject()).whenComplete { res, err ->
            server.execute {
                try {
                    if (err != null || res == null || res.status != 200) return@execute
                    val ops = res.body?.get("ops")?.takeIf { it.isJsonArray }?.asJsonArray ?: return@execute
                    if (ops.isEmpty) return@execute
                    val results = com.google.gson.JsonArray()
                    for (el in ops.take(50)) if (el.isJsonObject) results.add(WebOps.run(server, el.asJsonObject))
                    client.post("/bridge/ops/result", JsonObject().apply { add("results", results) })
                    // Lo que cambió en el inventario de un jugador conectado se verá en su próxima sincronización.
                } catch (e: Exception) {
                    log.error("CobbleWeb: error procesando operaciones de la web", e)
                } finally {
                    opsPolling = false
                }
            }
        }
    }

    private fun link(player: ServerPlayer, code: String) {
        val payload = JsonObject().apply {
            addProperty("uuid", player.uuid.toString())
            addProperty("name", player.gameProfile.name)
            addProperty("code", code.uppercase())
        }
        val server = player.server
        client.post("/bridge/link", payload).whenComplete { res, err ->
            server.execute {
                when {
                    err != null || res == null -> player.sendSystemMessage(Component.literal("[CobbleWeb] No se pudo conectar con la web."))
                    res.status == 200 -> {
                        player.sendSystemMessage(Component.literal("[CobbleWeb] Cuenta vinculada. Ya puedes combatir desde la web."))
                        lastHash.remove(player.uuid)
                        syncPlayer(player, announce = true)
                    }
                    else -> player.sendSystemMessage(Component.literal("[CobbleWeb] Código inválido o caducado. Pide otro en la web."))
                }
            }
        }
    }
}
