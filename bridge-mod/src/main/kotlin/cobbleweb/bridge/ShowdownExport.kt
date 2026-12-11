package cobbleweb.bridge

import com.cobblemon.mod.common.api.moves.MoveTemplate
import com.cobblemon.mod.common.api.pokemon.helditem.HeldItemProvider
import com.cobblemon.mod.common.api.pokemon.stats.Stats
import com.cobblemon.mod.common.battles.pokemon.BattlePokemon
import com.cobblemon.mod.common.pokemon.Pokemon
import com.google.gson.JsonArray
import com.google.gson.JsonObject

/**
 * Convierte un Pokémon de Cobblemon en un "PokemonSet" de Showdown (JSON).
 * Usa los mismos ids que Cobblemon envía a su propio motor (ver BattleRegistry.packTeam en Cobblemon),
 * así que especies, formas, habilidades y movimientos coinciden con el simulador.
 */
object ShowdownExport {
    fun toSet(pk: Pokemon): JsonObject {
        val set = JsonObject()
        set.addProperty("name", pk.nickname?.string ?: "")
        set.addProperty("species", pk.showdownId())
        // El objeto se resuelve igual que en un combate del juego (incluye objetos de addons registrados).
        val item = runCatching { HeldItemProvider.provideShowdownId(BattlePokemon.safeCopyOf(pk)) }.getOrNull()
        set.addProperty("item", item ?: "")
        set.addProperty("ability", pk.ability.name.replace("_", ""))
        val moves = JsonArray()
        pk.moveSet.getMoves().forEach { moves.add(moveId(it.name)) }
        set.add("moves", moves)
        set.addProperty("nature", pk.effectiveNature.name.path)
        val evs = JsonObject()
        val ivs = JsonObject()
        for (stat in Stats.PERMANENT) {
            evs.addProperty(stat.showdownId, pk.evs.getOrDefault(stat))
            ivs.addProperty(stat.showdownId, pk.ivs.getEffectiveBattleIV(stat))
        }
        set.add("evs", evs)
        set.add("ivs", ivs)
        set.addProperty("level", pk.level)
        set.addProperty("gender", pk.gender.showdownName)
        set.addProperty("shiny", pk.shiny)
        set.addProperty("happiness", pk.friendship)
        set.addProperty("teraType", pk.teraType.showdownId())
        // Poké Ball de captura (p. ej. "ultra_ball"); la web la dibuja detrás del Pokémon.
        set.addProperty("pokeball", runCatching { pk.caughtBall.name.path }.getOrDefault("poke_ball"))
        // Metadatos útiles para la web (no los usa el simulador).
        set.addProperty("uuid", pk.uuid.toString())
        return set
    }

    /** Nombre normalizado de un movimiento (mismo formato que en los sets). */
    fun moveId(name: String): String = name.replace("_", "").lowercase()

    /**
     * Pokémon completo para la colección web: set de Showdown + ubicación + si está debilitado
     * + movimientos que ya puede aprender en el juego (nivel actual y movimientos "olvidados").
     */
    fun toCollectionJson(pk: Pokemon, locType: String, box: Int, slot: Int): JsonObject {
        val o = toSet(pk)
        o.add("loc", JsonObject().apply {
            addProperty("type", locType)
            if (locType == "pc") addProperty("box", box)
            addProperty("slot", slot)
        })
        o.addProperty("fainted", pk.isFainted())
        val learn = JsonArray()
        learnableTemplates(pk).keys.forEach { learn.add(it) }
        o.add("learnable", learn)
        return o
    }

    /** id -> plantilla de los movimientos que este Pokémon puede tener ahora mismo sin objetos (MT) ni tutores. */
    fun learnableTemplates(pk: Pokemon): Map<String, MoveTemplate> {
        val map = LinkedHashMap<String, MoveTemplate>()
        pk.moveSet.getMoves().forEach { map[moveId(it.template.name)] = it.template }
        runCatching { pk.allAccessibleMoves }.getOrNull()?.forEach { map.putIfAbsent(moveId(it.name), it) }
        return map
    }

    /** Equipo = party actual, en orden, sin huecos ni Pokémon debilitados (decisión de prototipo). */
    fun partyToJson(party: Iterable<Pokemon>): JsonArray {
        val arr = JsonArray()
        party.filter { !it.isFainted() }.take(6).forEach { arr.add(toSet(it)) }
        return arr
    }
}
