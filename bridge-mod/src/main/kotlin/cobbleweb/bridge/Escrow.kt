package cobbleweb.bridge

import com.cobblemon.mod.common.Cobblemon
import com.cobblemon.mod.common.battles.BattleRegistry
import com.cobblemon.mod.common.pokemon.Pokemon
import com.cobblemon.mod.common.trade.TradeManager
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import net.fabricmc.loader.api.FabricLoader
import net.minecraft.nbt.CompoundTag
import net.minecraft.nbt.TagParser
import net.minecraft.server.MinecraftServer
import org.slf4j.LoggerFactory
import java.math.BigInteger
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.util.UUID

/**
 * Depósito de apuestas: el dinero y los Pokémon apostados salen del jugador y se guardan aquí
 * (config/cobbleweb-escrow/<apuesta>/<jugador>.json) hasta que acaba el combate.
 *
 *  - take:    guarda primero el archivo y DESPUÉS saca los Pokémon y el dinero. Si algo falla, se deshace.
 *  - release: entrega lo depositado al ganador (o a cada dueño si se cancela/empata) y marca el archivo.
 *
 * Nunca se duplica un Pokémon: al entregar, si el Pokémon (mismo uuid) sigue en el equipo/PC del dueño
 * original es que nunca salió, y se MUEVE en vez de recrearlo desde el archivo.
 */
object Escrow {
    private val log = LoggerFactory.getLogger("cobbleweb-bridge")
    private const val BOX = 30

    private fun dir(betId: String): Path {
        if (!Regex("^[a-f0-9]{6,32}$").matches(betId)) throw WebOps.Fail("apuesta inválida")
        return FabricLoader.getInstance().configDir.resolve("cobbleweb-escrow").resolve(betId)
    }

    private fun writeAtomic(file: Path, obj: JsonObject) {
        Files.createDirectories(file.parent)
        val tmp = file.resolveSibling(file.fileName.toString() + ".tmp")
        Files.writeString(tmp, obj.toString())
        Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
    }

    data class Found(val pokemon: Pokemon, val inParty: Boolean)

    private fun find(server: MinecraftServer, owner: UUID, id: UUID): Found? {
        val ra = server.registryAccess()
        val party = Cobblemon.storage.getParty(owner, ra)
        for (i in 0 until 6) party.get(i)?.takeIf { it.uuid == id }?.let { return Found(it, true) }
        val pc = Cobblemon.storage.getPC(owner, ra)
        for (box in pc.boxes) for (s in 0 until BOX) box.get(s)?.takeIf { it.uuid == id }?.let { return Found(it, false) }
        return null
    }

    private fun freeSlots(server: MinecraftServer, who: UUID): Int {
        val ra = server.registryAccess()
        val party = Cobblemon.storage.getParty(who, ra)
        val pc = Cobblemon.storage.getPC(who, ra)
        val partyFree = (0 until 6).count { party.get(it) == null }
        val pcFree = pc.boxes.sumOf { b -> (0 until BOX).count { b.get(it) == null } }
        return partyFree + pcFree
    }

    private fun give(server: MinecraftServer, who: UUID, pk: Pokemon): Boolean {
        val ra = server.registryAccess()
        return Cobblemon.storage.getParty(who, ra).add(pk) || Cobblemon.storage.getPC(who, ra).add(pk)
    }

    private fun money(server: MinecraftServer, who: UUID): BigInteger? {
        val online = server.playerList.getPlayer(who)?.takeIf { !it.hasDisconnected() }
        return if (online != null) WebOps.Money.online(online) else WebOps.Money.offline(server, who)
    }

    private fun addMoney(server: MinecraftServer, who: UUID, delta: BigInteger): Boolean {
        if (delta.signum() == 0) return true
        val online = server.playerList.getPlayer(who)?.takeIf { !it.hasDisconnected() }
        return if (online != null) {
            val cur = WebOps.Money.online(online) ?: return false
            if (cur + delta < BigInteger.ZERO) return false
            WebOps.Money.setOnline(online, cur + delta); true
        } else WebOps.Money.addOffline(server, who, delta)
    }

    fun take(server: MinecraftServer, owner: UUID, op: JsonObject): JsonObject {
        val betId = op.get("betId")?.asString ?: throw WebOps.Fail("apuesta inválida")
        val file = dir(betId).resolve("$owner.json")
        if (Files.exists(file)) throw WebOps.Fail("ya hay un depósito de esta apuesta")
        val amount = runCatching { BigInteger(op.get("money")?.asString ?: "0") }.getOrElse { throw WebOps.Fail("cantidad inválida") }
        if (amount < BigInteger.ZERO) throw WebOps.Fail("cantidad inválida")
        val ids = (op.get("pokemon")?.takeIf { it.isJsonArray }?.asJsonArray ?: JsonArray()).map {
            runCatching { UUID.fromString(it.asString) }.getOrElse { throw WebOps.Fail("Pokémon inválido") }
        }
        if (ids.size > 6 || ids.toSet().size != ids.size) throw WebOps.Fail("Pokémon inválidos")

        // 1) Comprobar todo.
        if (amount.signum() > 0) {
            val have = money(server, owner) ?: throw WebOps.Fail("no se pudo leer tu dinero (entra una vez al servidor)")
            if (have < amount) throw WebOps.Fail("no tienes dinero suficiente ($have de $amount)")
        }
        if (ids.isNotEmpty()) {
            if (BattleRegistry.getBattleByParticipatingPlayerId(owner) != null) throw WebOps.Fail("estás en un combate en el juego")
            if (TradeManager.getActiveTrade(owner) != null) throw WebOps.Fail("estás en un intercambio")
        }
        val found = ids.map { id -> find(server, owner, id) ?: throw WebOps.Fail("uno de los Pokémon apostados ya no está en tu equipo ni en tu PC") }
        for (f in found) {
            val n = f.pokemon.getDisplayName().string
            if (f.pokemon.entity != null) throw WebOps.Fail("$n está fuera de la Poké Ball; guárdalo")
            if (f.pokemon.tetheringId != null) throw WebOps.Fail("$n está en un pasto; sácalo del pasto")
        }

        // 2) Guardar el depósito ANTES de sacar nada.
        val ra = server.registryAccess()
        val mons = JsonArray()
        for (f in found) mons.add(JsonObject().apply {
            addProperty("uuid", f.pokemon.uuid.toString())
            addProperty("name", f.pokemon.getDisplayName().string)
            addProperty("nbt", f.pokemon.saveToNBT(ra, CompoundTag()).toString())
        })
        val rec = JsonObject().apply {
            addProperty("betId", betId); addProperty("owner", owner.toString()); addProperty("money", amount.toString())
            add("pokemon", mons); addProperty("state", "held"); addProperty("at", System.currentTimeMillis())
        }
        writeAtomic(file, rec)

        // 3) Sacar Pokémon y dinero; si algo falla, se deshace todo y se borra el depósito.
        val removed = ArrayList<Found>()
        try {
            for (f in found) {
                val store = if (f.inParty) Cobblemon.storage.getParty(owner, ra) else Cobblemon.storage.getPC(owner, ra)
                if (!store.remove(f.pokemon)) throw IllegalStateException("no se pudo sacar ${f.pokemon.uuid}")
                removed.add(f)
            }
            if (!addMoney(server, owner, amount.negate())) throw WebOps.Fail("no se pudo cobrar la apuesta")
        } catch (e: Exception) {
            for (f in removed) if (!give(server, owner, f.pokemon)) log.error("CobbleWeb: ¡no se pudo devolver {} a {}! Está en {}", f.pokemon.uuid, owner, file)
            if (removed.all { find(server, owner, it.pokemon.uuid) != null }) Files.deleteIfExists(file)
            if (e is WebOps.Fail) throw e
            log.error("CobbleWeb: error depositando la apuesta {} de {}", betId, owner, e)
            throw WebOps.Fail("error interno; no se ha apostado nada")
        }
        log.info("CobbleWeb: depósito {} de {}: {} y {} Pokémon", betId, owner, amount, ids.size)
        return JsonObject().apply { addProperty("money", amount.toString()); addProperty("pokemon", ids.size) }
    }

    /** to = uuid del ganador, o null para devolver cada depósito a su dueño. */
    fun release(server: MinecraftServer, op: JsonObject): JsonObject {
        val betId = op.get("betId")?.asString ?: throw WebOps.Fail("apuesta inválida")
        val to = op.get("to")?.takeIf { it.isJsonPrimitive && it.asString != "owners" }?.asString?.let {
            runCatching { UUID.fromString(it) }.getOrElse { throw WebOps.Fail("destino inválido") }
        }
        val d = dir(betId)
        val files = if (Files.isDirectory(d)) Files.list(d).use { s -> s.filter { it.fileName.toString().endsWith(".json") }.toList() } else emptyList()
        val ra = server.registryAccess()
        var totalMoney = BigInteger.ZERO
        var totalMons = 0
        for (file in files.sorted()) {
            val rec = JsonParser.parseString(Files.readString(file)).asJsonObject
            if (rec.get("state").asString != "held") continue
            val owner = UUID.fromString(rec.get("owner").asString)
            val target = to ?: owner
            val mons = rec.getAsJsonArray("pokemon")
            val pending = mons.map { it.asJsonObject }.filter { it.get("delivered")?.asBoolean != true }
            // Sitio para todos antes de empezar (los que siguen con su dueño y van a él no necesitan sitio).
            val need = pending.count { m -> !(target == owner && find(server, owner, UUID.fromString(m.get("uuid").asString)) != null) }
            if (freeSlots(server, target) < need) throw WebOps.Fail("no hay sitio en el equipo/PC de quien recibe los Pokémon")
            for (m in pending) {
                val id = UUID.fromString(m.get("uuid").asString)
                val still = find(server, owner, id)
                val ok = when {
                    still != null && target == owner -> true // nunca salió: ya está con su dueño
                    still != null -> {
                        val store = if (still.inParty) Cobblemon.storage.getParty(owner, ra) else Cobblemon.storage.getPC(owner, ra)
                        store.remove(still.pokemon) && give(server, target, still.pokemon)
                    }
                    else -> {
                        if (find(server, target, id) != null) true // ya entregado antes
                        else give(server, target, Pokemon.loadFromNBT(ra, TagParser.parseTag(m.get("nbt").asString)))
                    }
                }
                if (!ok) {
                    writeAtomic(file, rec)
                    throw WebOps.Fail("no se pudo entregar un Pokémon; se reintentará")
                }
                m.addProperty("delivered", true)
                writeAtomic(file, rec)
                totalMons++
            }
            val amount = BigInteger(rec.get("money").asString)
            if (rec.get("moneyDelivered")?.asBoolean != true) {
                if (!addMoney(server, target, amount)) { writeAtomic(file, rec); throw WebOps.Fail("no se pudo entregar el dinero; se reintentará") }
                rec.addProperty("moneyDelivered", true)
                totalMoney += amount
            }
            rec.addProperty("state", "released"); rec.addProperty("releasedTo", target.toString()); rec.addProperty("releasedAt", System.currentTimeMillis())
            writeAtomic(file, rec)
            log.info("CobbleWeb: apuesta {}: depósito de {} entregado a {}", betId, owner, target)
        }
        return JsonObject().apply { addProperty("money", totalMoney.toString()); addProperty("pokemon", totalMons) }
    }
}
