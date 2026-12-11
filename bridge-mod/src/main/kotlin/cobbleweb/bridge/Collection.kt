package cobbleweb.bridge

import com.cobblemon.mod.common.Cobblemon
import com.cobblemon.mod.common.api.moves.BenchedMove
import com.cobblemon.mod.common.api.moves.Move
import com.cobblemon.mod.common.battles.BattleRegistry
import com.cobblemon.mod.common.pokemon.Pokemon
import com.cobblemon.mod.common.trade.TradeManager
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import net.fabricmc.loader.api.FabricLoader
import net.minecraft.nbt.CompoundTag
import net.minecraft.server.level.ServerPlayer
import org.slf4j.LoggerFactory
import java.nio.file.Files
import java.security.MessageDigest
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.util.UUID

/**
 * Colección completa (equipo + PC) y aplicación de cambios pedidos desde la web.
 *
 * Seguridad: aquí nunca se crea ni se copia un Pokémon. Solo se MUEVEN entre equipo y PC los que
 * el jugador ya tiene, y se cambian movimientos por otros que ese Pokémon ya puede aprender.
 * Si algo no cuadra (huella distinta, falta un Pokémon, PC lleno, en combate...) no se toca nada.
 */
object Collection {
    private val log = LoggerFactory.getLogger("cobbleweb-bridge")
    const val BOX_SIZE = 30

    data class Entry(val pokemon: Pokemon, val locType: String, val box: Int, val slot: Int)

    fun entries(player: ServerPlayer): List<Entry> {
        val out = ArrayList<Entry>()
        val party = Cobblemon.storage.getParty(player)
        for (slot in 0 until 6) party.get(slot)?.let { out.add(Entry(it, "party", 0, slot)) }
        val pc = Cobblemon.storage.getPC(player)
        pc.boxes.forEachIndexed { b, box ->
            for (slot in 0 until BOX_SIZE) box.get(slot)?.let { out.add(Entry(it, "pc", b, slot)) }
        }
        return out
    }

    /** Huella de QUÉ Pokémon tiene el jugador (no de dónde ni de su estado). Cambia al capturar, liberar o intercambiar. */
    fun storageHash(all: List<Entry>): String {
        val ids = all.map { it.pokemon.uuid.toString() }.sorted().joinToString(",")
        val d = MessageDigest.getInstance("SHA-256").digest(ids.toByteArray())
        return d.joinToString("") { "%02x".format(it) }.take(32)
    }

    fun snapshotJson(player: ServerPlayer): JsonObject {
        val all = entries(player)
        val arr = JsonArray()
        all.forEach { arr.add(ShowdownExport.toCollectionJson(it.pokemon, it.locType, it.box, it.slot)) }
        return JsonObject().apply {
            addProperty("uuid", player.uuid.toString())
            addProperty("name", player.gameProfile.name)
            addProperty("storageHash", storageHash(all))
            addProperty("pcBoxes", runCatching { Cobblemon.storage.getPC(player).boxes.size }.getOrDefault(0))
            add("pokemon", arr)
        }
    }

    /** Ahora no se puede (combate, intercambio, Pokémon fuera...): se reintenta en el siguiente sondeo. */
    class Busy(msg: String) : Exception(msg)

    /** Comprueba que el jugador está en un estado seguro para mover Pokémon. Lanza [Busy] si no. */
    private fun checkIdle(player: ServerPlayer, involved: kotlin.collections.Collection<Pokemon>) {
        if (player.hasDisconnected()) throw Busy("desconectado")
        if (BattleRegistry.getBattleByParticipatingPlayer(player) != null) throw Busy("estás en un combate")
        if (TradeManager.getActiveTrade(player.uuid) != null) throw Busy("estás en un intercambio")
        for (pk in involved) {
            if (pk.entity != null) throw Busy("${pk.getDisplayName().string} está fuera de la Poké Ball; guárdalo")
            if (pk.tetheringId != null) throw Busy("${pk.getDisplayName().string} está en un pasto; sácalo del pasto")
        }
    }

    /**
     * Aplica un plan: {id, baseHash, party: [uuid...], moves: {uuid: [moveId...]}}.
     * Devuelve null si se aplicó, o el motivo si se rechazó. Lanza [Busy] si hay que reintentar más tarde.
     *
     * Garantías:
     *  - Solo se usan Pokémon que están AHORA en el equipo o PC de ESTE jugador (se leen del juego, no de la web).
     *  - Nada se crea ni se copia: cada Pokémon se saca de un sitio y se mete en otro, y al final se comprueba
     *    que el conjunto de Pokémon es exactamente el mismo que al empezar (ni uno más, ni uno menos, ni repetidos).
     *  - Todo ocurre dentro de un solo tick del hilo del servidor: no puede intercalarse un intercambio, un combate,
     *    una desconexión ni un guardado de Cobblemon a mitad.
     *  - Sin copia de seguridad escrita en disco, no se toca nada.
     */
    fun apply(player: ServerPlayer, plan: JsonObject): String? {
        val all = entries(player)
        val ids = all.map { it.pokemon.uuid }
        if (ids.toSet().size != ids.size) {
            log.error("CobbleWeb: {} tiene Pokémon con uuid repetido: {}", player.gameProfile.name, ids.groupBy { it }.filter { it.value.size > 1 }.keys)
            return "se ha detectado un Pokémon repetido en tu colección; no se toca nada. Avisa al admin."
        }
        val byId = all.associateBy { it.pokemon.uuid }

        // 1) Validación completa antes de tocar nada.
        if (plan.get("baseHash")?.takeIf { it.isJsonPrimitive }?.asString != storageHash(all))
            return "tu colección cambió en el juego desde que hiciste el cambio (capturas, liberaciones o intercambios). Revísalo en la web y vuelve a guardarlo."
        val rawParty = plan.get("party")?.takeIf { it.isJsonArray }?.asJsonArray ?: return "equipo inválido"
        val target = rawParty.map { el -> runCatching { UUID.fromString(el.asString) }.getOrNull() }
        if (target.isEmpty() || target.size > 6 || target.any { it == null } || target.toSet().size != target.size)
            return "equipo inválido"
        val targetIds = target.filterNotNull()
        if (targetIds.any { it !in byId }) return "falta algún Pokémon del equipo en tu colección"

        val moveChanges = LinkedHashMap<Pokemon, List<String>>()
        val rawMoves = plan.get("moves")?.takeIf { it.isJsonObject }?.asJsonObject
        if (rawMoves != null) for ((k, v) in rawMoves.entrySet()) {
            val pk = runCatching { UUID.fromString(k) }.getOrNull()?.let { byId[it]?.pokemon }
                ?: return "falta algún Pokémon en tu colección"
            if (!v.isJsonArray) return "movimientos inválidos"
            val mids = v.asJsonArray.map { ShowdownExport.moveId(it.asString) }
            if (mids.isEmpty() || mids.size > 4 || mids.toSet().size != mids.size) return "movimientos inválidos para ${pk.species.name}"
            val learn = ShowdownExport.learnableTemplates(pk)
            mids.firstOrNull { it !in learn }?.let { return "${pk.species.name} no puede aprender $it" }
            moveChanges[pk] = mids
        }

        val party = Cobblemon.storage.getParty(player)
        val pc = Cobblemon.storage.getPC(player)
        val currentParty = all.filter { it.locType == "party" }.map { it.pokemon }
        val outgoing = currentParty.filter { it.uuid !in targetIds }
        val incoming = targetIds.map { byId.getValue(it) }.filter { it.locType == "pc" }.map { it.pokemon }
        val reorder = currentParty.map { it.uuid } != targetIds
        val pcFree = pc.boxes.size * BOX_SIZE - all.count { it.locType == "pc" }
        if (pcFree + incoming.size < outgoing.size) return "no hay sitio en el PC"

        // Estado del jugador: todo el equipo actual (se vacía al reordenar), lo que entra y lo que cambia de movimientos.
        checkIdle(player, (if (reorder) currentParty else emptyList()) + incoming + moveChanges.keys)

        if (!backup(player, all, plan)) return "no se pudo guardar la copia de seguridad; no se toca nada"

        // 2) Reorganizar. "inHand" = Pokémon que en este instante no están en ningún almacén.
        val inHand = LinkedHashSet<Pokemon>()
        if (reorder) try {
            for (pk in incoming) {
                if (!pc.remove(pk)) throw IllegalStateException("no se pudo sacar ${pk.uuid} del PC")
                inHand.add(pk)
            }
            for (pk in outgoing) {
                if (!party.remove(pk)) throw IllegalStateException("no se pudo sacar ${pk.uuid} del equipo")
                inHand.add(pk)
                if (!pc.add(pk)) throw IllegalStateException("no se pudo guardar ${pk.uuid} en el PC")
                inHand.remove(pk)
            }
            // Lo que queda en el equipo son miembros del objetivo: se sacan y se meten en el orden pedido.
            for (pk in (0 until 6).mapNotNull { party.get(it) }) {
                if (!party.remove(pk)) throw IllegalStateException("no se pudo reordenar ${pk.uuid}")
                inHand.add(pk)
            }
            for (id in targetIds) {
                val pk = inHand.firstOrNull { it.uuid == id } ?: throw IllegalStateException("no está en mano $id")
                if (!party.add(pk)) throw IllegalStateException("no se pudo meter $id en el equipo")
                inHand.remove(pk)
            }
        } catch (e: Exception) {
            log.error("CobbleWeb: error aplicando plan de {}; devolviendo Pokémon sueltos", player.gameProfile.name, e)
            // El total no cambia, así que siempre hay hueco: primero al equipo, si no al PC.
            for (pk in inHand.toList()) if (party.add(pk) || pc.add(pk)) inHand.remove(pk)
            if (inHand.isNotEmpty()) log.error("CobbleWeb: ¡{} Pokémon sin sitio para {}!: {} (están en la copia de config/cobbleweb-backups)",
                inHand.size, player.gameProfile.name, inHand.map { it.uuid })
            verify(player, ids, null)
            return "error interno al mover Pokémon; no se han aplicado los cambios. Avisa al admin (hay copia de seguridad)."
        }

        // 3) Movimientos (no mueven Pokémon; solo después de reorganizar bien).
        for ((pk, mids) in moveChanges) setMoves(pk, mids)

        // 4) Comprobación final: mismos Pokémon exactamente, y el equipo en el orden pedido.
        verify(player, ids, targetIds)?.let { return it }
        log.info("CobbleWeb: plan {} aplicado a {} ({} al equipo, {} al PC, {} con movimientos nuevos)",
            plan.get("id")?.asString, player.gameProfile.name, incoming.size, outgoing.size, moveChanges.size)
        return null
    }

    /** Devuelve null si la colección contiene exactamente los mismos uuids que antes (y el equipo es el esperado). */
    private fun verify(player: ServerPlayer, before: List<UUID>, expectedParty: List<UUID>?): String? {
        val after = entries(player)
        val afterIds = after.map { it.pokemon.uuid }
        val ok = afterIds.size == before.size && afterIds.toSet() == before.toSet()
        val partyOk = expectedParty == null || after.filter { it.locType == "party" }.map { it.pokemon.uuid } == expectedParty
        if (ok && partyOk) return null
        log.error("CobbleWeb: VERIFICACIÓN FALLIDA para {}: antes {} Pokémon, después {}. Faltan {}. Sobran {}. Equipo correcto: {}",
            player.gameProfile.name, before.size, afterIds.size, before - afterIds.toSet(), afterIds - before.toSet(), partyOk)
        return if (ok) "el equipo no quedó en el orden pedido; revisa en el juego" else "la comprobación final ha fallado; avisa al admin (hay copia de seguridad)"
    }

    private fun setMoves(pk: Pokemon, ids: List<String>) {
        val learn = ShowdownExport.learnableTemplates(pk)
        val old = pk.moveSet.getMoves().toList()
        val oldById = old.associateBy { ShowdownExport.moveId(it.template.name) }
        val newMoves: List<Move> = ids.map { id -> oldById[id] ?: learn.getValue(id).create() }
        // Los que se quitan pasan a "olvidados" para poder recuperarlos después en el juego.
        for (m in old) if (ShowdownExport.moveId(m.template.name) !in ids) runCatching { pk.benchedMoves.add(BenchedMove(m.template, m.raisedPpStages)) }
        for (m in newMoves) if (m !in old) runCatching { pk.benchedMoves.remove(m.template) }
        pk.moveSet.clear()
        newMoves.forEachIndexed { i, m -> pk.moveSet.setMove(i, m) }
    }

    /** Copia de seguridad de toda la colección antes de cada cambio: config/cobbleweb-backups/<uuid>/<fecha>.txt. Devuelve false si falla. */
    private fun backup(player: ServerPlayer, all: List<Entry>, plan: JsonObject): Boolean {
        return runCatching {
            val dir = FabricLoader.getInstance().configDir.resolve("cobbleweb-backups").resolve(player.uuid.toString())
            Files.createDirectories(dir)
            val sb = StringBuilder()
            sb.append("# ").append(player.gameProfile.name).append(" plan=").append(plan).append('\n')
            for (e in all) {
                // Si algún Pokémon no se puede serializar, falla la copia y no se aplica nada.
                val nbt = e.pokemon.saveToNBT(player.registryAccess(), CompoundTag()).toString()
                sb.append(e.locType).append(' ').append(e.box).append(' ').append(e.slot).append(' ').append(e.pokemon.uuid).append(' ').append(nbt).append('\n')
            }
            val name = LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss-SSS")) + ".txt"
            Files.writeString(dir.resolve(name), sb.toString())
            if (Files.size(dir.resolve(name)) < sb.length / 2) error("copia incompleta")
            // Se guardan las 50 más recientes.
            Files.list(dir).use { s -> s.sorted().toList() }.dropLast(50).forEach { Files.deleteIfExists(it) }
            true
        }.getOrElse { log.error("CobbleWeb: no se pudo escribir la copia de seguridad", it); false }
    }
}
