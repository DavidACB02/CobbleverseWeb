plugins {
    id("fabric-loom") version "1.11-SNAPSHOT"
    kotlin("jvm") version "2.2.20"
}

group = "cobbleweb"
version = property("mod_version") as String

repositories {
    maven("https://api.modrinth.com/maven") { content { includeGroup("maven.modrinth") } }
    mavenCentral()
}

dependencies {
    minecraft("com.mojang:minecraft:${property("minecraft_version")}")
    // Cobblemon usa mappings oficiales de Mojang; usamos los mismos para no tener que traducir nombres.
    mappings(loom.officialMojangMappings())
    modImplementation("net.fabricmc:fabric-loader:${property("loader_version")}")
    modImplementation("net.fabricmc.fabric-api:fabric-api:${property("fabric_api_version")}")
    modImplementation("net.fabricmc:fabric-language-kotlin:${property("fabric_kotlin_version")}")
    // Solo para compilar: en el servidor ya está instalado Cobblemon (viene con Cobbleverse).
    // Preferido: copiar a libs/ el mismo jar que usa el servidor (Cobblemon-fabric-1.8.4+1.21.1.jar),
    // así se compila exactamente contra esa versión. Si no hay jar en libs/, se descarga de Modrinth.
    val localCobblemon = file("libs").listFiles()?.firstOrNull { it.name.startsWith("Cobblemon-fabric") && it.name.endsWith(".jar") }
    if (localCobblemon != null) {
        modCompileOnly(files(localCobblemon))
    } else {
        modCompileOnly("maven.modrinth:cobblemon:${property("cobblemon_version")}")
    }
}

kotlin { jvmToolchain(21) }

tasks.processResources {
    inputs.property("version", project.version)
    filesMatching("fabric.mod.json") { expand("version" to project.version) }
}
