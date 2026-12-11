package cobbleweb.bridge

import com.google.gson.GsonBuilder
import net.fabricmc.loader.api.FabricLoader
import java.nio.file.Files

/** config/cobbleweb-bridge.json. Se crea con valores por defecto la primera vez. */
data class BridgeConfig(
    /** URL de la API del mod en el backend. Si la web corre en la misma máquina: http://127.0.0.1:8081 (BRIDGE_PORT). */
    var backendUrl: String = "http://127.0.0.1:8081",
    /** Mismo valor que BRIDGE_SECRET en el backend. Mínimo 16 caracteres. */
    var secret: String = "CAMBIAME-por-un-secreto-largo",
    /** Cada cuántos segundos se revisan las parties de los jugadores conectados. */
    var syncIntervalSeconds: Int = 30,
    /** Cada cuántos segundos se pregunta a la web si hay cambios pendientes para los jugadores conectados. */
    var pendingPollSeconds: Int = 5,
    /** Si es false, el mod solo envía datos y nunca aplica cambios de la web. */
    var applyWebChanges: Boolean = true,
    /** Cada cuántos segundos se piden a la web operaciones de objetos/dinero (gastar en combate, tienda, curar). */
    var opsPollSeconds: Int = 1,
    /** Si es false, el mod nunca toca objetos ni dinero. */
    var webOps: Boolean = true,
) {
    companion object {
        private val gson = GsonBuilder().setPrettyPrinting().create()
        fun load(): BridgeConfig {
            val file = FabricLoader.getInstance().configDir.resolve("cobbleweb-bridge.json")
            if (!Files.exists(file)) {
                val def = BridgeConfig()
                Files.writeString(file, gson.toJson(def))
                return def
            }
            return gson.fromJson(Files.readString(file), BridgeConfig::class.java)
        }
    }
}
