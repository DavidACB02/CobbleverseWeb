package cobbleweb.bridge

import com.cobblemon.mod.common.Cobblemon
import com.cobblemon.mod.common.battles.BattleRegistry
import com.google.gson.GsonBuilder
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import net.fabricmc.loader.api.FabricLoader
import net.minecraft.SharedConstants
import net.minecraft.core.registries.BuiltInRegistries
import net.minecraft.nbt.CompoundTag
import net.minecraft.nbt.ListTag
import net.minecraft.nbt.NbtAccounter
import net.minecraft.nbt.NbtIo
import net.minecraft.nbt.Tag
import net.minecraft.resources.ResourceLocation
import net.minecraft.server.MinecraftServer
import net.minecraft.server.level.ServerPlayer
import net.minecraft.world.entity.player.Player
import net.minecraft.world.item.ItemStack
import net.minecraft.world.level.storage.LevelResource
import org.slf4j.LoggerFactory
import java.io.File
import java.math.BigInteger
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.util.UUID

/**
 * Operaciones que la web pide sobre el inventario y el dinero (CobbleDollars) de un jugador.
 *
 * Reglas de seguridad:
 *  - Solo se tocan objetos de la lista [WebOpsConfig.battleItems] (objetos de combate) y el dinero.
 *  - Los precios los decide ESTE mod (config/cobbleweb-shop.json), nunca la web.
 *  - Todo se comprueba antes de tocar nada: si falta dinero, objetos o sitio en el inventario, no se cambia nada.
 *  - Cada operación tiene un id. Se apunta en config/cobbleweb-ops.json ANTES de ejecutarla y con su
 *    resultado DESPUÉS. Si una operación ya está apuntada, nunca se vuelve a ejecutar: se reenvía el resultado
 *    (o, si se cortó a medias, se avisa a la web de que el resultado es dudoso para revisarlo a mano).
 *  - Jugador desconectado: se edita su archivo playerdata/<uuid>.dat (con copia previa) en el hilo del servidor,
 *    así que no puede entrar al juego a mitad de la operación.
 */
object WebOps {
    private val log = LoggerFactory.getLogger("cobbleweb-bridge")
    private val gson = GsonBuilder().setPrettyPrinting().create()

    class Fail(msg: String) : Exception(msg)

    // ---------------- configuración (precios) ----------------
    data class ShopEntry(var item: String = "", var price: Long = 0)
    data class WebOpsConfig(
        /** Objetos que la web puede leer, gastar y vender. */
        var battleItems: List<String> = DEFAULT_ITEMS,
        /** Tienda: precios de los PNJ de Cobbleverse (Poké Mart y tienda de objetos X). */
        var shop: List<ShopEntry> = DEFAULT_SHOP,
        /** Precio de curar el equipo desde la web (solo desconectado). */
        var healPrice: Long = 100,
        /** Máximo de unidades por compra. */
        var maxPerPurchase: Int = 64,
        /** Máximo de dinero que la web puede dar de una vez como premio de torneo (dinero nuevo). 0 = desactivado. */
        var maxReward: Long = 10000,
    )

    val DEFAULT_ITEMS = listOf(
        "potion", "super_potion", "hyper_potion", "max_potion", "full_restore", "revive", "max_revive",
        "antidote", "paralyze_heal", "awakening", "burn_heal", "ice_heal", "full_heal",
        "x_attack", "x_defence", "x_special_attack", "x_special_defence", "x_speed", "x_accuracy", "dire_hit", "guard_spec",
        "oran_berry", "sitrus_berry", "cheri_berry", "chesto_berry", "pecha_berry", "rawst_berry", "aspear_berry", "persim_berry", "lum_berry",
        "berry_juice", "fresh_water", "soda_pop", "lemonade", "moomoo_milk", "energy_powder", "energy_root", "heal_powder", "revival_herb",
    ).map { "cobblemon:$it" }

    val DEFAULT_SHOP = listOf(
        "potion" to 500, "super_potion" to 800, "hyper_potion" to 1400, "max_potion" to 3000, "full_restore" to 4000, "revive" to 2500, "max_revive" to 5000,
        "antidote" to 300, "paralyze_heal" to 300, "awakening" to 300, "burn_heal" to 300, "ice_heal" to 300, "full_heal" to 900,
        "x_attack" to 1000, "x_defence" to 1000, "x_speed" to 1000, "x_accuracy" to 1000, "dire_hit" to 2500, "guard_spec" to 1500,
        "x_special_attack" to 2000, "x_special_defence" to 2000,
    ).map { (id, p) -> ShopEntry("cobblemon:$id", p.toLong()) }

    lateinit var config: WebOpsConfig
        private set

    /** false si no se pudo leer la configuración o el diario: entonces no se ejecuta ninguna operación. */
    @Volatile var ready = false
        private set

    fun loadConfig() {
        ready = false
        runCatching { loadConfigInner() }.onSuccess { ready = true }
            .onFailure { log.error("CobbleWeb: operaciones de la web DESACTIVADAS (config o diario ilegible)", it) }
    }

    private fun loadConfigInner() {
        val file = FabricLoader.getInstance().configDir.resolve("cobbleweb-shop.json")
        config = if (Files.exists(file)) gson.fromJson(Files.readString(file), WebOpsConfig::class.java) else WebOpsConfig().also {
            Files.writeString(file, gson.toJson(it))
        }
        journalLoad()
    }

    private var shopMtime = 0L

    /**
     * Si alguien edita cobbleweb-shop.json con el servidor encendido, se vuelve a leer (sin reiniciar).
     * Si el archivo nuevo está mal escrito, se avisa en el log y se sigue con la configuración anterior.
     */
    fun reloadShopIfChanged() {
        if (!ready) return
        val file = FabricLoader.getInstance().configDir.resolve("cobbleweb-shop.json")
        val m = runCatching { Files.getLastModifiedTime(file).toMillis() }.getOrNull() ?: return
        if (shopMtime == 0L) { shopMtime = m; return }
        if (m == shopMtime) return
        shopMtime = m
        runCatching { gson.fromJson(Files.readString(file), WebOpsConfig::class.java)!! }
            .onSuccess { config = it; log.info("CobbleWeb: tienda recargada ({} objetos a la venta)", it.shop.size) }
            .onFailure { log.error("CobbleWeb: cobbleweb-shop.json no se puede leer; sigo con la tienda anterior", it) }
    }

    private fun isBattleItem(id: String) = id in config.battleItems

    // ---------------- diario de operaciones ----------------
    private val journalFile: Path get() = FabricLoader.getInstance().configDir.resolve("cobbleweb-ops.json")
    /** id -> {state: started|done, at, result} */
    private val journal = LinkedHashMap<String, JsonObject>()

    private fun journalLoad() {
        journal.clear()
        runCatching {
            if (Files.exists(journalFile)) for ((k, v) in JsonParser.parseString(Files.readString(journalFile)).asJsonObject.entrySet()) journal[k] = v.asJsonObject
        }.onFailure { log.error("CobbleWeb: no se pudo leer cobbleweb-ops.json; se para el procesado de operaciones", it); throw it }
    }

    /** Escritura atómica. Si falla, se lanza: no se ejecuta nada sin dejarlo apuntado antes. */
    private fun journalSave() {
        val cutoff = System.currentTimeMillis() - 30L * 24 * 3600_000
        journal.entries.removeIf { (it.value.get("at")?.asLong ?: 0) < cutoff && it.value.get("state")?.asString == "done" }
        val obj = JsonObject(); journal.forEach { (k, v) -> obj.add(k, v) }
        val tmp = journalFile.resolveSibling("cobbleweb-ops.json.tmp")
        Files.writeString(tmp, obj.toString())
        Files.move(tmp, journalFile, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
    }

    /**
     * Ejecuta (una sola vez) una operación de la web. Debe llamarse en el hilo del servidor.
     * Devuelve el informe que hay que mandar a la web: {id, ok, error?, data?, uncertain?}.
     */
    fun run(server: MinecraftServer, op: JsonObject): JsonObject {
        val id = op.get("id")?.asString ?: return report("?", false, "operación sin id")
        if (!ready) return report(id, false, "el servidor no acepta operaciones ahora mismo")
        journal[id]?.let { j ->
            return if (j.get("state").asString == "done") j.getAsJsonObject("result")
            else report(id, false, "la operación se interrumpió (reinicio del servidor); revisar a mano", uncertain = true).also {
                journal[id] = JsonObject().apply { addProperty("state", "done"); addProperty("at", System.currentTimeMillis()); j.get("op")?.let { o -> add("op", o) }; add("result", it) }
                journalSave()
            }
        }
        val kind = op.get("kind")?.asString ?: ""
        // Las lecturas no se apuntan: se pueden repetir sin efectos.
        if (kind == "status") return runCatching { report(id, true, null, status(server, uuidOf(op))) }
            .getOrElse { report(id, false, it.message ?: "error") }

        journal[id] = JsonObject().apply { addProperty("state", "started"); addProperty("at", System.currentTimeMillis()); add("op", op) }
        journalSave()
        val result = try {
            val data = when (kind) {
                "consume" -> consume(server, uuidOf(op), op.get("item").asString, op.get("count").asInt)
                "buy" -> buy(server, uuidOf(op), op.get("item").asString, op.get("count").asInt)
                "heal" -> heal(server, uuidOf(op))
                "refund" -> refund(server, uuidOf(op), op.get("refundOf")?.asString ?: "")
                "escrow_take" -> Escrow.take(server, uuidOf(op), op)
                "escrow_release" -> Escrow.release(server, op)
                "reward" -> reward(server, uuidOf(op), op.get("money")?.asString ?: "0", op.get("reason")?.asString ?: "premio")
                else -> throw Fail("operación desconocida: $kind")
            }
            report(id, true, null, data)
        } catch (e: Fail) {
            report(id, false, e.message)
        } catch (e: Exception) {
            log.error("CobbleWeb: error en la operación {} ({})", id, kind, e)
            report(id, false, "error interno; no se ha cambiado nada")
        }
        // La operación se guarda junto al resultado: "refund" la necesita para saber qué se quitó y a quién.
        journal[id] = JsonObject().apply { addProperty("state", "done"); addProperty("at", System.currentTimeMillis()); add("op", op); add("result", result) }
        journalSave()
        log.info("CobbleWeb: operación {} {} -> {}", id, op, result)
        return result
    }

    private fun report(id: String, ok: Boolean, error: String?, data: JsonObject? = null, uncertain: Boolean = false) = JsonObject().apply {
        addProperty("id", id); addProperty("ok", ok)
        if (error != null) addProperty("error", error)
        if (data != null) add("data", data)
        if (uncertain) addProperty("uncertain", true)
    }

    /** Premio de torneo: dinero NUEVO para el jugador, con tope [WebOpsConfig.maxReward] por operación. */
    private fun reward(server: MinecraftServer, uuid: UUID, moneyStr: String, reason: String): JsonObject {
        val amount = runCatching { BigInteger(moneyStr) }.getOrElse { throw Fail("cantidad inválida") }
        if (amount.signum() <= 0) throw Fail("cantidad inválida")
        if (config.maxReward <= 0) throw Fail("los premios están desactivados en cobbleweb-shop.json")
        if (amount > BigInteger.valueOf(config.maxReward)) throw Fail("el premio ($amount) supera el máximo permitido (${config.maxReward})")
        val online = server.playerList.getPlayer(uuid)?.takeIf { !it.hasDisconnected() }
        val now = if (online != null) {
            val cur = Money.online(online) ?: throw Fail("no se pudo leer tu dinero")
            Money.setOnline(online, cur + amount)
            online.sendSystemMessage(net.minecraft.network.chat.Component.literal("§6[CobbleWeb] §fHas recibido §e$amount ₽§f: ${reason.take(80)}"))
            cur + amount
        } else {
            if (Money.offline(server, uuid) == null) throw Fail("no se pudo leer tu dinero (entra una vez al servidor)")
            if (!Money.addOffline(server, uuid, amount)) throw Fail("no se pudo dar el premio")
            Money.offline(server, uuid)
        }
        log.info("CobbleWeb: premio de {} para {} ({})", amount, uuid, reason)
        return JsonObject().apply { addProperty("given", amount.toString()); if (now != null) addProperty("money", now.toString()) }
    }

    private fun uuidOf(op: JsonObject): UUID = runCatching { UUID.fromString(op.get("uuid").asString) }.getOrElse { throw Fail("uuid inválido") }

    // ---------------- lectura ----------------
    fun status(server: MinecraftServer, uuid: UUID): JsonObject {
        val online = server.playerList.getPlayer(uuid)?.takeIf { !it.hasDisconnected() }
        val items = if (online != null) countOnline(online) else OfflineInv.load(server, uuid)?.counts() ?: emptyMap()
        return JsonObject().apply {
            addProperty("online", online != null)
            addProperty("money", (if (online != null) Money.online(online) else Money.offline(server, uuid))?.toString())
            add("items", JsonObject().apply { items.forEach { (k, v) -> addProperty(k, v) } })
            add("shop", JsonArray().apply { config.shop.filter { isBattleItem(it.item) && it.price > 0 }.forEach { e ->
                add(JsonObject().apply { addProperty("item", e.item); addProperty("price", e.price) }) } })
            addProperty("healPrice", config.healPrice)
        }
    }

    private fun idOf(stack: ItemStack) = BuiltInRegistries.ITEM.getKey(stack.item).toString()

    /** Solo el inventario principal (36 casillas). Objetos con nombre u otros datos cuentan igual. */
    private fun countOnline(p: ServerPlayer): Map<String, Int> {
        val m = LinkedHashMap<String, Int>()
        for (s in p.inventory.items) if (!s.isEmpty) idOf(s).takeIf(::isBattleItem)?.let { m.merge(it, s.count, Int::plus) }
        return m
    }

    // ---------------- gastar objetos ----------------
    private fun consume(server: MinecraftServer, uuid: UUID, item: String, count: Int): JsonObject {
        if (!isBattleItem(item)) throw Fail("ese objeto no se puede usar desde la web")
        if (count !in 1..64) throw Fail("cantidad inválida")
        val online = server.playerList.getPlayer(uuid)?.takeIf { !it.hasDisconnected() }
        if (online != null) {
            val inv = online.inventory
            if (countOnline(online)[item] ?: 0 < count) throw Fail("no tienes suficientes en el inventario")
            var left = count
            // Primero los montones sin datos extra (nombre, etc.).
            val slots = inv.items.indices.filter { idOf(inv.items[it]) == item }.sortedBy { if (inv.items[it].componentsPatch.isEmpty) 0 else 1 }
            for (i in slots) {
                if (left == 0) break
                val s = inv.items[i]
                val n = minOf(left, s.count)
                s.shrink(n); left -= n
                if (s.isEmpty) inv.items[i] = ItemStack.EMPTY
            }
            inv.setChanged()
            check(left == 0)
        } else {
            val inv = OfflineInv.load(server, uuid) ?: throw Fail("no se pudo leer tu inventario (entra una vez al servidor)")
            inv.remove(item, count)
            inv.save()
        }
        return JsonObject().apply { addProperty("item", item); addProperty("count", count) }
    }

    // ---------------- devolver un objeto gastado que no se llegó a usar ----------------
    /**
     * Solo devuelve exactamente lo que quitó un "consume" de ESTE jugador que salió bien, y solo una vez
     * (queda marcado en el diario). Así la web no puede crear objetos por esta vía.
     */
    private fun refund(server: MinecraftServer, uuid: UUID, refundOf: String): JsonObject {
        val j = journal[refundOf] ?: throw Fail("no consta ese gasto")
        val orig = j.getAsJsonObject("op") ?: throw Fail("no consta ese gasto")
        if (j.get("state")?.asString != "done" || j.getAsJsonObject("result")?.get("ok")?.asBoolean != true) throw Fail("ese gasto no se hizo")
        if (orig.get("kind")?.asString != "consume" || orig.get("uuid")?.asString != uuid.toString()) throw Fail("ese gasto no es de este jugador")
        if (j.get("refunded")?.asBoolean == true) throw Fail("ya se devolvió")
        val item = orig.get("item").asString
        val count = orig.get("count").asInt
        val rl = ResourceLocation.tryParse(item) ?: throw Fail("objeto inválido")
        val itm = BuiltInRegistries.ITEM.getOptional(rl).orElseThrow { Fail("objeto inexistente") }
        val online = server.playerList.getPlayer(uuid)?.takeIf { !it.hasDisconnected() }
        if (online != null) {
            var left = count
            while (left > 0) {
                val n = minOf(left, itm.defaultMaxStackSize)
                val st = ItemStack(itm, n)
                online.inventory.add(st)
                // Si no cabe, se suelta a sus pies (no se pierde).
                if (!st.isEmpty) online.drop(st, false)
                left -= n
            }
            online.inventory.setChanged()
        } else {
            val inv = OfflineInv.load(server, uuid) ?: throw Fail("no se pudo leer tu inventario")
            inv.add(item, count, itm.defaultMaxStackSize)
            inv.save()
        }
        j.addProperty("refunded", true)
        return JsonObject().apply { addProperty("item", item); addProperty("count", count) }
    }

    // ---------------- tienda ----------------
    private fun buy(server: MinecraftServer, uuid: UUID, item: String, count: Int): JsonObject {
        if (!isBattleItem(item)) throw Fail("ese objeto no está a la venta en la web")
        val price = config.shop.firstOrNull { it.item == item }?.price?.takeIf { it > 0 } ?: throw Fail("ese objeto no está a la venta en la web")
        if (count !in 1..config.maxPerPurchase) throw Fail("cantidad inválida (1 a ${config.maxPerPurchase})")
        val total = BigInteger.valueOf(price * count)
        val rl = ResourceLocation.tryParse(item) ?: throw Fail("objeto inválido")
        val itm = BuiltInRegistries.ITEM.getOptional(rl).orElseThrow { Fail("objeto inexistente") }
        val online = server.playerList.getPlayer(uuid)?.takeIf { !it.hasDisconnected() }
        val after: BigInteger
        if (online != null) {
            val money = Money.online(online) ?: throw Fail("no se pudo leer tu dinero")
            if (money < total) throw Fail("no tienes dinero suficiente ($money de $total)")
            val proto = ItemStack(itm, 1)
            val inv = online.inventory
            // Hueco: casillas vacías o montones del mismo objeto sin datos extra.
            var space = 0
            for (s in inv.items) space += when {
                s.isEmpty -> proto.maxStackSize
                ItemStack.isSameItemSameComponents(s, proto) -> proto.maxStackSize - s.count
                else -> 0
            }
            if (space < count) throw Fail("no tienes sitio en el inventario")
            after = money - total
            Money.setOnline(online, after)
            var left = count
            while (left > 0) {
                val n = minOf(left, proto.maxStackSize)
                val st = ItemStack(itm, n)
                if (!inv.add(st) || !st.isEmpty) {
                    // No debería pasar (se ha comprobado el hueco): se devuelve lo que falte por entregar.
                    val undelivered = left - (n - st.count)
                    Money.setOnline(online, after + BigInteger.valueOf(price * undelivered))
                    log.error("CobbleWeb: compra incompleta para {}: faltan {} {}; devuelto su dinero", online.gameProfile.name, undelivered, item)
                    throw Fail("no se pudo entregar todo; se te devolvió el dinero de lo que faltaba")
                }
                left -= n
            }
            inv.setChanged()
        } else {
            val money = Money.offline(server, uuid) ?: throw Fail("no se pudo leer tu dinero (entra una vez al servidor)")
            if (money < total) throw Fail("no tienes dinero suficiente ($money de $total)")
            val inv = OfflineInv.load(server, uuid) ?: throw Fail("no se pudo leer tu inventario (entra una vez al servidor)")
            inv.add(item, count, itm.defaultMaxStackSize)
            // Primero se cobra; si cobrar falla, no se guarda el inventario.
            if (!Money.addOffline(server, uuid, total.negate())) throw Fail("no se pudo cobrar")
            inv.save()
            after = money - total
        }
        return JsonObject().apply {
            addProperty("item", item); addProperty("count", count); addProperty("spent", total.toString()); addProperty("money", after.toString())
        }
    }

    // ---------------- curar el equipo (solo desconectado) ----------------
    private fun heal(server: MinecraftServer, uuid: UUID): JsonObject {
        if (server.playerList.getPlayer(uuid) != null) throw Fail("solo se puede curar desde la web si NO estás conectado al juego")
        val price = BigInteger.valueOf(config.healPrice)
        val money = Money.offline(server, uuid) ?: throw Fail("no se pudo leer tu dinero (entra una vez al servidor)")
        if (money < price) throw Fail("no tienes dinero suficiente ($money de $price)")
        val party = Cobblemon.storage.getParty(uuid, server.registryAccess())
        val mons = (0 until 6).mapNotNull { party.get(it) }
        if (mons.isEmpty()) throw Fail("no tienes Pokémon en el equipo")
        if (mons.all { it.currentHealth >= it.maxHealth && it.status == null && it.moveSet.getMoves().all { m -> m.currentPp >= m.maxPp } })
            throw Fail("tu equipo ya está sano; no se te ha cobrado")
        if (BattleRegistry.getBattleByParticipatingPlayerId(uuid) != null) throw Fail("estás en un combate")
        if (!Money.addOffline(server, uuid, price.negate())) throw Fail("no se pudo cobrar")
        party.heal()
        return JsonObject().apply { addProperty("spent", price.toString()); addProperty("money", (money - price).toString()); addProperty("healed", mons.size) }
    }

    // ---------------- dinero (CobbleDollars, por reflexión para no depender de su API al compilar) ----------------
    object Money {
        private val kt by lazy { Class.forName("fr.harmex.cobbledollars.common.utils.extensions.PlayerExtensionKt") }
        private val mGet by lazy { kt.getMethod("getCobbleDollars", Player::class.java) }
        private val mSet by lazy { kt.getMethod("setCobbleDollars", Player::class.java, BigInteger::class.java) }
        private val mFile by lazy { kt.getMethod("getAccountFile", UUID::class.java, MinecraftServer::class.java) }
        private val mOffEarn by lazy { kt.getMethod("getOfflineCobbleDollars", UUID::class.java, MinecraftServer::class.java) }
        private val mAddOff by lazy { kt.getMethod("addOfflineCobbleDollars", UUID::class.java, MinecraftServer::class.java, BigInteger::class.java) }

        fun online(p: ServerPlayer): BigInteger? = runCatching { mGet.invoke(null, p) as BigInteger }.getOrNull()
        fun setOnline(p: ServerPlayer, v: BigInteger) { mSet.invoke(null, p, v) }

        /** Saldo de un jugador desconectado = el guardado al salir + lo ganado/gastado mientras estaba fuera. */
        fun offline(server: MinecraftServer, uuid: UUID): BigInteger? = runCatching {
            val f = mFile.invoke(null, uuid, server) as File
            if (!f.exists()) return null
            val saved = JsonParser.parseString(f.readText()).asJsonObject.get("cobbledollars")?.asBigInteger ?: return null
            saved + ((mOffEarn.invoke(null, uuid, server) as BigInteger?) ?: BigInteger.ZERO)
        }.getOrElse { log.warn("CobbleWeb: no se pudo leer el dinero de {}", uuid, it); null }

        fun addOffline(server: MinecraftServer, uuid: UUID, delta: BigInteger): Boolean =
            runCatching { mAddOff.invoke(null, uuid, server, delta) as Boolean }.getOrElse { log.error("CobbleWeb: fallo al cambiar el dinero de {}", uuid, it); false }
    }

    // ---------------- inventario de un jugador desconectado ----------------
    class OfflineInv private constructor(private val file: Path, private val root: CompoundTag, private val inv: ListTag, private val uuid: UUID) {
        companion object {
            fun load(server: MinecraftServer, uuid: UUID): OfflineInv? {
                if (server.playerList.getPlayer(uuid) != null) return null
                val file = server.getWorldPath(LevelResource.PLAYER_DATA_DIR).resolve("$uuid.dat")
                if (!Files.exists(file)) return null
                val root = NbtIo.readCompressed(file, NbtAccounter.unlimitedHeap())
                // Solo se toca un archivo guardado por esta misma versión del juego (mismo formato de objetos).
                if (root.getInt("DataVersion") != SharedConstants.getCurrentVersion().dataVersion.version) return null
                return OfflineInv(file, root, root.getList("Inventory", Tag.TAG_COMPOUND.toInt()), uuid)
            }
        }

        private fun mainSlots() = (0 until inv.size).map { inv.getCompound(it) }.filter { it.getByte("Slot").toInt() in 0..35 }

        fun counts(): Map<String, Int> {
            val m = LinkedHashMap<String, Int>()
            for (t in mainSlots()) t.getString("id").takeIf { it in config.battleItems }?.let { m.merge(it, t.getInt("count"), Int::plus) }
            return m
        }

        fun remove(item: String, count: Int) {
            if ((counts()[item] ?: 0) < count) throw Fail("no tienes suficientes en el inventario")
            var left = count
            val tags = mainSlots().filter { it.getString("id") == item }.sortedBy { if (it.contains("components")) 1 else 0 }
            for (t in tags) {
                if (left == 0) break
                val n = minOf(left, t.getInt("count"))
                t.putInt("count", t.getInt("count") - n); left -= n
            }
            for (i in inv.size - 1 downTo 0) if (inv.getCompound(i).getInt("count") <= 0 && inv.getCompound(i).getByte("Slot").toInt() in 0..35) inv.removeAt(i)
            check(left == 0)
        }

        fun add(item: String, count: Int, maxStack: Int) {
            var left = count
            val same = mainSlots().filter { it.getString("id") == item && !it.contains("components") }
            val used = mainSlots().map { it.getByte("Slot").toInt() }.toSet()
            val free = (0..35).filter { it !in used }
            val space = same.sumOf { maxStack - it.getInt("count") } + free.size * maxStack
            if (space < count) throw Fail("no tienes sitio en el inventario")
            for (t in same) {
                if (left == 0) break
                val n = minOf(left, maxStack - t.getInt("count"))
                if (n > 0) { t.putInt("count", t.getInt("count") + n); left -= n }
            }
            for (slot in free) {
                if (left == 0) break
                val n = minOf(left, maxStack)
                inv.add(CompoundTag().apply { putByte("Slot", slot.toByte()); putString("id", item); putInt("count", n) })
                left -= n
            }
            check(left == 0)
        }

        /** Copia del archivo original y escritura atómica. */
        fun save() {
            val dir = FabricLoader.getInstance().configDir.resolve("cobbleweb-backups").resolve(uuid.toString())
            Files.createDirectories(dir)
            Files.copy(file, dir.resolve("playerdata-" + LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss-SSS")) + ".dat"))
            root.put("Inventory", inv)
            val tmp = file.resolveSibling("$uuid.dat.cwtmp")
            NbtIo.writeCompressed(root, tmp)
            Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        }
    }
}
