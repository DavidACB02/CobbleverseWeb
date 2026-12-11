package cobbleweb.bridge

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import java.util.concurrent.CompletableFuture
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Cliente HTTP hacia el backend. Todas las peticiones salen del servidor de Minecraft
 * (no hay que abrir puertos) y van firmadas con HMAC-SHA256(secret, "<timestamp>.<body>").
 */
class BridgeClient(private val config: BridgeConfig) {
    private val http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build()

    data class Result(val status: Int, val body: JsonObject?)

    fun post(path: String, payload: JsonObject): CompletableFuture<Result> {
        val body = payload.toString()
        val ts = (System.currentTimeMillis() / 1000).toString()
        val req = HttpRequest.newBuilder(URI.create(config.backendUrl.trimEnd('/') + path))
            .timeout(Duration.ofSeconds(10))
            .header("content-type", "application/json")
            .header("x-cw-timestamp", ts)
            .header("x-cw-signature", sign("$ts.$body"))
            .POST(HttpRequest.BodyPublishers.ofString(body))
            .build()
        return http.sendAsync(req, HttpResponse.BodyHandlers.ofString()).thenApply { res ->
            val json = runCatching { JsonParser.parseString(res.body()).asJsonObject }.getOrNull()
            Result(res.statusCode(), json)
        }
    }

    private fun sign(data: String): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(config.secret.toByteArray(), "HmacSHA256"))
        return mac.doFinal(data.toByteArray()).joinToString("") { "%02x".format(it) }
    }
}
