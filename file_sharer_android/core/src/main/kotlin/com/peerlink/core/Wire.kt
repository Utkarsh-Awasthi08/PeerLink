package com.peerlink.core

import com.google.gson.*
import java.security.MessageDigest
import java.security.SecureRandom
import java.text.Normalizer
import java.util.Locale

object Wire {
    const val VERSION = 6
    const val CHUNK = 256 * 1024
    const val BLOCK = 4 * 1024 * 1024
    const val WINDOW = 16
    const val ALGORITHM = "sha256-chain-4m-v1"
    const val SAFE_INTEGER = 9_007_199_254_740_991L
    val ZERO = "0".repeat(64)
    val CHUNKS = listOf(256, 128, 64, 32, 16).map { it * 1024 }
    private val alphabet = "0123456789abcdefghjkmnpqrstvwxyz"
    private val random = SecureRandom()
    private val gson = GsonBuilder().disableHtmlEscaping().create()
    private val reserved = Regex("(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])$")
    fun code() = buildString { repeat(10) { append(alphabet[random.nextInt(32)]) } }
    fun id() = hex(ByteArray(16).also(random::nextBytes))
    fun validCode(s: String) = s.length == 10 && s.all { it in alphabet }
    fun validHex(s: String?, n: Int) = s != null && s.length == n && s.all { it in '0'..'9' || it in 'a'..'f' }
    fun hex(b: ByteArray): String {
        val digits = "0123456789abcdef"
        return buildString(b.size * 2) { b.forEach { val v = it.toInt() and 255; append(digits[v shr 4]); append(digits[v and 15]) } }
    }
    fun chain(previous: String, data: ByteArray, length: Int = data.size): String {
        require(validHex(previous, 64) && length in 0..data.size)
        val digest = MessageDigest.getInstance("SHA-256")
        digest.update(ByteArray(32) { previous.substring(it * 2, it * 2 + 2).toInt(16).toByte() })
        digest.update(data, 0, length)
        return hex(digest.digest())
    }
    fun checkpoint(offset: Long, size: Long, hash: String?) =
        size in 0..SAFE_INTEGER && offset in 0..size && (offset % BLOCK == 0L || offset == size) &&
            validHex(hash, 64) && (offset != 0L || hash == ZERO)
    fun safeName(value: String): String {
        val name = Normalizer.normalize(value, Normalizer.Form.NFC)
        require(name.isNotEmpty() && name.length <= 180 && name.none { it.code < 32 || it.code == 127 || it in "/\\:*?\"<>|" } &&
            !name.endsWith(".") && !name.endsWith(" ") && !reserved.matches(name.substringBefore('.'))) {
            "Unsafe file name. Rename the file before sharing."
        }
        return name
    }
    fun validate(files: List<SharedFile>): List<SharedFile> {
        require(files.size <= 2000 && gson.toJson(files).length <= 30_000) { "File manifest too large." }
        val ids = HashSet<String>(); val indices = HashSet<Long>(); val names = HashSet<String>()
        return files.map {
            val name = safeName(it.name)
            require(validHex(it.id, 32) && it.index in 0..SAFE_INTEGER && it.size in 0..SAFE_INTEGER &&
                ids.add(it.id) && indices.add(it.index) && names.add(name.lowercase(Locale.ROOT))) { "Invalid or duplicate file metadata." }
            it.copy(name = name)
        }
    }
    fun selectChunk(sdp: String?): Int {
        val raw = sdp?.lineSequence()?.firstOrNull { it.startsWith("a=max-message-size:") }
        val limit = if (raw == null) 65_536L else raw.substringAfter(':').trim().toLongOrNull() ?: 65_536L
        return CHUNKS.firstOrNull { limit == 0L || it <= limit } ?: 0
    }
    fun encode(m: JsonObject): Frame.Control {
        val bytes = gson.toJson(m).toByteArray(Charsets.UTF_8)
        require(bytes.size in 1..65_536) { "Oversized control message." }
        return Frame.Control(bytes)
    }
    fun parseObject(bytes: ByteArray): JsonObject {
        require(bytes.size in 1..65_536) { "Oversized JSON message." }
        // Bound nesting before creating a JSON tree. Ignore delimiters inside strings.
        var depth = 0; var quoted = false; var escaped = false
        for (raw in bytes) {
            val c = raw.toInt()
            if (quoted) {
                if (escaped) escaped = false
                else if (c == 92) escaped = true
                else if (c == 34) quoted = false
            } else when (c) {
                34 -> quoted = true
                123, 91 -> { depth++; require(depth <= 8) { "JSON message nesting limit exceeded." } }
                125, 93 -> depth--
            }
        }
        val reader = com.google.gson.stream.JsonReader(bytes.inputStream().reader(Charsets.UTF_8))
        reader.strictness = Strictness.STRICT
        val value = JsonParser.parseReader(reader)
        require(reader.peek() == com.google.gson.stream.JsonToken.END_DOCUMENT && value.isJsonObject)
        return value.asJsonObject
    }
    fun decode(bytes: ByteArray): JsonObject {
        val m = parseObject(bytes)
        require(m.number("v") == VERSION.toLong()) { "Incompatible transfer protocol. Update both devices." }
        m.string("type") // required
        return m
    }
    fun manifest(files: List<SharedFile>): JsonArray = gson.toJsonTree(files).asJsonArray
    fun parseManifest(m: JsonObject): List<SharedFile> {
        val a = m.getAsJsonArray("files")
        require(a.size() <= 2000 && a.toString().length <= 30_000)
        return validate(a.map { e -> e.asJsonObject.let { SharedFile(it.string("id"), it.number("index"), it.string("name"), it.number("size")) } })
    }
}
data class SharedFile(val id: String, val index: Long, val name: String, val size: Long)
enum class Role(val wire: String) { SENDER("sender"), RECEIVER("receiver") }
sealed interface Frame {
    data class Control(val bytes: ByteArray): Frame
    data class Binary(val bytes: ByteArray): Frame
}
fun message(type: String, id: String? = null, offset: Long? = null) = JsonObject().apply {
    addProperty("v", Wire.VERSION); addProperty("type", type)
    id?.let { addProperty("id", it) }; offset?.let { addProperty("offset", it) }
}
fun JsonObject.string(key: String): String {
    val p = get(key)
    require(p != null && p.isJsonPrimitive && p.asJsonPrimitive.isString) { "Invalid $key" }
    return p.asString
}
fun JsonObject.optionalString(key: String): String? = if (has(key)) string(key) else null
fun JsonObject.number(key: String): Long {
    val p = get(key)
    require(p != null && p.isJsonPrimitive && p.asJsonPrimitive.isNumber) { "Invalid $key" }
    return p.asBigDecimal.longValueExact()
}
fun JsonObject.bool(key: String): Boolean {
    val p = get(key)
    require(p != null && p.isJsonPrimitive && p.asJsonPrimitive.isBoolean) { "Invalid $key" }
    return p.asBoolean
}
