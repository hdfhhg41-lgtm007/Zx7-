package com.zara.ai.assistant

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.net.URL
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.net.ssl.HttpsURLConnection

object ElevenLabsKeystoreVault {
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    private const val KEY_ALIAS = "zara_elevenlabs_aes_key_v1"
    private const val PREFS_NAME = "zara_elevenlabs_keystore_vault"

    private const val KEY_ENCRYPTED_API_KEY = "elevenlabs_api_key_enc"
    private const val KEY_MASKED_PREVIEW = "elevenlabs_key_masked"
    private const val KEY_VOICE_ID = "elevenlabs_voice_id"
    private const val KEY_LAST_STATUS = "elevenlabs_last_status"
    private const val KEY_LAST_ERROR = "elevenlabs_last_error"

    private const val DEFAULT_VOICE_ID = "EXAVITQu4vr4xnSDxMaL"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val GCM_TAG_BITS = 128

    private val VOICE_ID_REGEX = Regex("^[A-Za-z0-9_-]{6,64}$")

    data class SynthesisResult(
        val ok: Boolean,
        val audioBytes: ByteArray? = null,
        val modelUsed: String = "eleven_v3",
        val voiceIdUsed: String = DEFAULT_VOICE_ID,
        val statusCode: Int = 0,
        val message: String = "",
        val error: String = ""
    )

    data class VoiceCloneResult(
        val ok: Boolean,
        val voiceId: String = "",
        val voiceName: String = "",
        val statusCode: Int = 0,
        val message: String = "",
        val error: String = ""
    )

    private fun prefs(context: Context): SharedPreferences {
        return context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    private fun getOrCreateAesKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = keyStore.getKey(KEY_ALIAS, null) as? SecretKey
        if (existing != null) {
            return existing
        }
        val keyGen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build()
        keyGen.init(spec)
        return keyGen.generateKey()
    }

    private fun isKeyHardwareBacked(): Boolean {
        return try {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val secretKey = keyStore.getKey(KEY_ALIAS, null) as? SecretKey ?: return false
            val factory = SecretKeyFactory.getInstance(secretKey.algorithm, ANDROID_KEYSTORE)
            val keyInfo = factory.getKeySpec(secretKey, KeyInfo::class.java) as? KeyInfo ?: return false
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                keyInfo.securityLevel == KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT ||
                    keyInfo.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX
            } else {
                @Suppress("DEPRECATION")
                keyInfo.isInsideSecureHardware
            }
        } catch (_: Exception) {
            false
        }
    }

    private fun buildMaskedPreview(apiKey: String): String {
        val trimmed = apiKey.trim()
        if (trimmed.isEmpty()) return ""
        if (trimmed.length <= 8) return "••••" + trimmed.takeLast(2)
        val prefix = if (trimmed.startsWith("sk_")) "sk_" else trimmed.take(2)
        return "${prefix}••••${trimmed.takeLast(4)}"
    }

    private fun encryptWithKeystore(plainText: String): String {
        val secretKey = getOrCreateAesKey()
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey)
        val iv = cipher.iv
        val cipherBytes = cipher.doFinal(plainText.toByteArray(StandardCharsets.UTF_8))
        val ivB64 = Base64.encodeToString(iv, Base64.NO_WRAP)
        val dataB64 = Base64.encodeToString(cipherBytes, Base64.NO_WRAP)
        return "$ivB64:$dataB64"
    }

    private fun decryptWithKeystore(packed: String): String? {
        val parts = packed.split(':', limit = 2)
        if (parts.size != 2) return null
        return try {
            val iv = Base64.decode(parts[0], Base64.NO_WRAP)
            val cipherBytes = Base64.decode(parts[1], Base64.NO_WRAP)
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val secretKey = keyStore.getKey(KEY_ALIAS, null) as? SecretKey ?: return null
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(GCM_TAG_BITS, iv))
            String(cipher.doFinal(cipherBytes), StandardCharsets.UTF_8)
        } catch (_: Exception) {
            null
        }
    }

    fun isValidVoiceId(voiceId: String): Boolean {
        val trimmed = voiceId.trim()
        if (trimmed.startsWith("sk_", ignoreCase = true) || trimmed.startsWith("xi_", ignoreCase = true)) {
            return false
        }
        return VOICE_ID_REGEX.matches(trimmed)
    }

    fun saveSettings(context: Context, rawApiKey: String?, rawVoiceId: String?): JSONObject {
        val sp = prefs(context)
        val trimmedVoice = rawVoiceId?.trim().orEmpty()
        if (trimmedVoice.isNotEmpty() && !isValidVoiceId(trimmedVoice)) {
            return getStatusJson(context).apply {
                put("ok", false)
                put("error", "Invalid Female Voice ID format. Use 6-64 letters, numbers, dashes, or underscores.")
            }
        }

        val trimmedKey = rawApiKey?.trim().orEmpty()
        val editor = sp.edit()

        if (trimmedKey.isNotEmpty()) {
            if (trimmedKey.length < 16 || trimmedKey.length > 256 || trimmedKey.contains(" ")) {
                return getStatusJson(context).apply {
                    put("ok", false)
                    put("error", "Invalid ElevenLabs API key format. Please check and paste your full key.")
                }
            }
            try {
                val encrypted = encryptWithKeystore(trimmedKey)
                editor.putString(KEY_ENCRYPTED_API_KEY, encrypted)
                editor.putString(KEY_MASKED_PREVIEW, buildMaskedPreview(trimmedKey))
                editor.putString(KEY_LAST_STATUS, "saved_keystore")
                editor.putString(KEY_LAST_ERROR, "")
            } catch (_: Exception) {
                return getStatusJson(context).apply {
                    put("ok", false)
                    put("error", "Android Keystore encryption failed on this device.")
                }
            }
        }

        if (trimmedVoice.isNotEmpty()) {
            editor.putString(KEY_VOICE_ID, trimmedVoice)
        } else if (sp.getString(KEY_VOICE_ID, "").isNullOrBlank()) {
            editor.putString(KEY_VOICE_ID, DEFAULT_VOICE_ID)
        }

        if (trimmedKey.isEmpty() && sp.getString(KEY_ENCRYPTED_API_KEY, "").isNullOrBlank()) {
            editor.putString(KEY_LAST_STATUS, "voice_id_saved_no_key")
        }

        editor.apply()
        return getStatusJson(context).apply {
            put("ok", true)
        }
    }

    fun clearSettings(context: Context): JSONObject {
        prefs(context).edit()
            .remove(KEY_ENCRYPTED_API_KEY)
            .remove(KEY_MASKED_PREVIEW)
            .remove(KEY_LAST_STATUS)
            .remove(KEY_LAST_ERROR)
            .apply()
        return getStatusJson(context).apply {
            put("ok", true)
        }
    }

    fun updateConnectionStatus(context: Context, status: String, errorMsg: String) {
        prefs(context).edit()
            .putString(KEY_LAST_STATUS, status.take(60))
            .putString(KEY_LAST_ERROR, errorMsg.take(240))
            .apply()
    }

    fun getVoiceId(context: Context): String {
        val saved = prefs(context).getString(KEY_VOICE_ID, DEFAULT_VOICE_ID)?.trim().orEmpty()
        return if (isValidVoiceId(saved)) saved else DEFAULT_VOICE_ID
    }

    fun getStatusJson(context: Context): JSONObject {
        val sp = prefs(context)
        val hasEnc = !sp.getString(KEY_ENCRYPTED_API_KEY, "").isNullOrBlank()
        val masked = sp.getString(KEY_MASKED_PREVIEW, "").orEmpty()
        val voiceId = getVoiceId(context)
        val lastStatus = sp.getString(KEY_LAST_STATUS, if (hasEnc) "saved_keystore" else "not_configured").orEmpty()
        val lastError = sp.getString(KEY_LAST_ERROR, "").orEmpty()
        val connectionStatus = when {
            !hasEnc -> "not_configured"
            lastStatus == "connected" -> "connected"
            lastStatus == "error" -> "error"
            else -> "configured"
        }
        val statusMessage = when {
            lastError.isNotBlank() -> lastError
            connectionStatus == "connected" -> "Connected · ElevenLabs active via Android Keystore & MediaPlayer."
            hasEnc -> "API key encrypted in Android Keystore. Tap Test Voice to verify."
            else -> "Enter your ElevenLabs API key and Female Voice ID."
        }

        return JSONObject().apply {
            put("ok", true)
            put("configured", hasEnc)
            put("hasApiKey", hasEnc)
            put("keySource", if (hasEnc) "android_keystore" else "none")
            put("storageMode", if (hasEnc) "android_keystore" else "unconfigured")
            put("apiKeyPreview", if (hasEnc) masked else JSONObject.NULL)
            put("maskedKeyPreview", if (hasEnc) masked else JSONObject.NULL)
            put("voiceId", voiceId)
            put("defaultVoiceId", DEFAULT_VOICE_ID)
            put("modelId", "eleven_v3")
            put("hardwareBacked", isKeyHardwareBacked())
            put("connectionStatus", connectionStatus)
            put("statusMessage", statusMessage)
            put("status", lastStatus)
            put("lastError", lastError)
        }
    }

    // Internal Kotlin-only decryption — NEVER exposed via @JavascriptInterface or logged
    internal fun getDecryptedApiKey(context: Context): String? {
        val packed = prefs(context).getString(KEY_ENCRYPTED_API_KEY, null) ?: return null
        return decryptWithKeystore(packed)
    }

    private fun stripTags(text: String): String {
        return text
            .replace(Regex("\\[(?:happy|laugh|laughs|laughing|angry|sad|loving|caring|excited|surprised|curious|whispers|whispering|calm)\\]", RegexOption.IGNORE_CASE), " ")
            .replace(Regex("\\s+"), " ")
            .trim()
    }

    fun synthesizeSpeechMp3(
        context: Context,
        rawText: String,
        emotionTag: String,
        emotionalVoiceEnabled: Boolean,
        stability: Double,
        similarityBoost: Double,
        style: Double,
        voiceIdOverride: String? = null,
        apiKeyOverride: String? = null
    ): SynthesisResult {
        val cleanText = stripTags(rawText).take(1200)
        if (cleanText.isEmpty()) {
            return SynthesisResult(ok = false, statusCode = 400, error = "Text cannot be empty.")
        }

        val apiKey = apiKeyOverride?.trim()?.takeIf { it.isNotEmpty() } ?: getDecryptedApiKey(context)
        if (apiKey.isNullOrBlank()) {
            return SynthesisResult(
                ok = false,
                statusCode = 401,
                error = "No ElevenLabs API key saved in Android Keystore."
            )
        }

        val candidateVoice = voiceIdOverride?.trim().orEmpty()
        val voiceId = if (candidateVoice.isNotEmpty()) {
            if (!isValidVoiceId(candidateVoice)) {
                return SynthesisResult(
                    ok = false,
                    statusCode = 400,
                    error = "Invalid Female Voice ID format."
                )
            }
            candidateVoice
        } else {
            getVoiceId(context)
        }

        val cleanTag = emotionTag.trim()
        val taggedText = if (emotionalVoiceEnabled && cleanTag.startsWith("[") && cleanTag.endsWith("]")) {
            "$cleanTag $cleanText"
        } else {
            cleanText
        }

        val attempts = listOf(
            Triple("eleven_v3", taggedText, emotionalVoiceEnabled),
            Triple("eleven_multilingual_v2", cleanText, false)
        )

        var lastHttpCode = 0
        var lastErrorMsg = "Could not synthesize speech via ElevenLabs."

        for ((modelId, bodyText, useV3Expressive) in attempts) {
            var conn: HttpsURLConnection? = null
            try {
                val safeVoice = URLEncoder.encode(voiceId, "UTF-8")
                val url = URL("https://api.elevenlabs.io/v1/text-to-speech/$safeVoice?output_format=mp3_44100_128&optimize_streaming_latency=2")
                conn = (url.openConnection() as HttpsURLConnection).apply {
                    requestMethod = "POST"
                    connectTimeout = 8000
                    readTimeout = 14000
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                    setRequestProperty("Accept", "audio/mpeg")
                    setRequestProperty("xi-api-key", apiKey)
                }

                val vStability = if (modelId == "eleven_v3") {
                    if (useV3Expressive) stability.coerceIn(0.0, 1.0) else 0.5
                } else {
                    0.5
                }
                val vStyle = if (modelId == "eleven_v3") {
                    if (useV3Expressive) style.coerceIn(0.0, 1.0) else 0.0
                } else {
                    0.25
                }

                val payload = JSONObject().apply {
                    put("text", bodyText)
                    put("model_id", modelId)
                    put(
                        "voice_settings",
                        JSONObject().apply {
                            put("stability", vStability)
                            put("similarity_boost", similarityBoost.coerceIn(0.1, 1.0))
                            put("style", vStyle)
                            put("use_speaker_boost", true)
                        }
                    )
                }.toString()

                BufferedOutputStream(conn.outputStream).use { out ->
                    out.write(payload.toByteArray(StandardCharsets.UTF_8))
                    out.flush()
                }

                val code = conn.responseCode
                lastHttpCode = code
                if (code in 200..299) {
                    val buf = ByteArrayOutputStream()
                    conn.inputStream.use { input ->
                        val tmp = ByteArray(8192)
                        while (true) {
                            val read = input.read(tmp)
                            if (read <= 0) break
                            buf.write(tmp, 0, read)
                        }
                    }
                    val audioBytes = buf.toByteArray()
                    if (audioBytes.size >= 128) {
                        updateConnectionStatus(context, "connected", "")
                        return SynthesisResult(
                            ok = true,
                            audioBytes = audioBytes,
                            modelUsed = modelId,
                            voiceIdUsed = voiceId,
                            statusCode = code,
                            message = "Connected · ElevenLabs ($modelId) playing via Android Audio."
                        )
                    }
                    lastErrorMsg = "ElevenLabs returned an empty audio stream."
                } else {
                    val errText = try {
                        conn.errorStream?.bufferedReader()?.use { it.readText() }?.take(300).orEmpty()
                    } catch (_: Exception) {
                        ""
                    }
                    lastErrorMsg = mapElevenLabsError(code, errText)
                    if (code == 401 || code == 403 || code == 404 || code == 429) {
                        updateConnectionStatus(context, "error", lastErrorMsg)
                        return SynthesisResult(
                            ok = false,
                            voiceIdUsed = voiceId,
                            statusCode = code,
                            error = lastErrorMsg
                        )
                    }
                }
            } catch (_: Exception) {
                lastHttpCode = 0
                lastErrorMsg = "Network error reaching ElevenLabs. Check your internet connection."
            } finally {
                try {
                    conn?.disconnect()
                } catch (_: Exception) {
                }
            }
        }

        updateConnectionStatus(context, "error", lastErrorMsg)
        return SynthesisResult(
            ok = false,
            voiceIdUsed = voiceId,
            statusCode = lastHttpCode,
            error = lastErrorMsg
        )
    }

    fun cloneFemaleVoiceSingleClip(
        context: Context,
        voiceNameRaw: String,
        audioBase64Raw: String,
        mimeTypeRaw: String,
        apiKeyOverride: String? = null
    ): VoiceCloneResult {
        val cleanedBase64 = audioBase64Raw
            .substringAfter("base64,", audioBase64Raw)
            .replace(Regex("\\s+"), "")
            .trim()
        if (cleanedBase64.isEmpty()) {
            return VoiceCloneResult(ok = false, statusCode = 400, error = "Please record or upload one audio clip first.")
        }

        val audioBytes = try {
            Base64.decode(cleanedBase64, Base64.DEFAULT)
        } catch (_: Exception) {
            return VoiceCloneResult(ok = false, statusCode = 400, error = "Invalid audio encoding. Please pick a valid MP3/WAV/M4A/WEBM file.")
        }

        if (audioBytes.size < 256 || audioBytes.size > 12 * 1024 * 1024) {
            return VoiceCloneResult(ok = false, statusCode = 400, error = "Audio clip must be between 1KB and 12MB.")
        }

        val trimmedOverride = apiKeyOverride?.trim().orEmpty()
        val apiKey = trimmedOverride.takeIf { it.isNotEmpty() } ?: getDecryptedApiKey(context)
        if (apiKey.isNullOrBlank()) {
            return VoiceCloneResult(
                ok = false,
                statusCode = 401,
                error = "Please enter your ElevenLabs API key first so your new female voice can be saved & activated."
            )
        }

        val safeName = voiceNameRaw.trim().ifEmpty { "Aaira Custom Female" }.take(60)
        val lowerMime = mimeTypeRaw.lowercase()
        val ext = when {
            lowerMime.contains("wav") -> "wav"
            lowerMime.contains("mp4") || lowerMime.contains("m4a") || lowerMime.contains("aac") -> "m4a"
            lowerMime.contains("ogg") -> "ogg"
            lowerMime.contains("webm") -> "webm"
            else -> "mp3"
        }
        val contentMime = if (lowerMime.startsWith("audio/")) lowerMime.substringBefore(';') else "audio/$ext"

        val boundary = "----AairaElevenBoundary${System.currentTimeMillis()}"
        var conn: HttpsURLConnection? = null
        return try {
            val url = URL("https://api.elevenlabs.io/v1/voices/add")
            conn = (url.openConnection() as HttpsURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 15000
                readTimeout = 45000
                doOutput = true
                setRequestProperty("Accept", "application/json")
                setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
                setRequestProperty("xi-api-key", apiKey)
            }

            BufferedOutputStream(conn.outputStream).use { out ->
                fun writeField(name: String, value: String) {
                    val part = "--$boundary\r\n" +
                        "Content-Disposition: form-data; name=\"$name\"\r\n\r\n" +
                        "$value\r\n"
                    out.write(part.toByteArray(StandardCharsets.UTF_8))
                }
                writeField("name", safeName)
                writeField("description", "Aaira AI custom expressive female companion voice")
                writeField("remove_background_noise", "true")

                val fileHeader = "--$boundary\r\n" +
                    "Content-Disposition: form-data; name=\"files\"; filename=\"aaira_voice.$ext\"\r\n" +
                    "Content-Type: $contentMime\r\n\r\n"
                out.write(fileHeader.toByteArray(StandardCharsets.UTF_8))
                out.write(audioBytes)
                out.write("\r\n--$boundary--\r\n".toByteArray(StandardCharsets.UTF_8))
                out.flush()
            }

            val code = conn.responseCode
            val bodyText = try {
                val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                stream?.bufferedReader()?.use { it.readText() }?.take(1000).orEmpty()
            } catch (_: Exception) {
                ""
            }

            if (code in 200..299) {
                val parsed = JSONObject(bodyText)
                val newVoiceId = parsed.optString("voice_id", "").trim()
                if (!isValidVoiceId(newVoiceId)) {
                    VoiceCloneResult(ok = false, statusCode = code, error = "ElevenLabs created voice, but returned an invalid Voice ID.")
                } else {
                    saveSettings(context, trimmedOverride.ifEmpty { null }, newVoiceId)
                    updateConnectionStatus(context, "connected", "")
                    VoiceCloneResult(
                        ok = true,
                        voiceId = newVoiceId,
                        voiceName = safeName,
                        statusCode = code,
                        message = "New female voice \"$safeName\" activated (ID: $newVoiceId)."
                    )
                }
            } else {
                val errMsg = when (code) {
                    401 -> "Invalid ElevenLabs API key (HTTP 401). Please check your key."
                    402, 403 -> "Your ElevenLabs plan does not allow Instant Voice Cloning (HTTP $code). Paste a pre-made Female Voice ID or upgrade ElevenLabs Creator+."
                    429 -> "ElevenLabs voice limit or rate limit reached (HTTP 429)."
                    else -> mapElevenLabsError(code, bodyText)
                }
                updateConnectionStatus(context, "error", errMsg)
                VoiceCloneResult(ok = false, statusCode = code, error = errMsg)
            }
        } catch (_: Exception) {
            val errMsg = "Network error reaching ElevenLabs voice upload. Check internet connection."
            updateConnectionStatus(context, "error", errMsg)
            VoiceCloneResult(ok = false, statusCode = 0, error = errMsg)
        } finally {
            try {
                conn?.disconnect()
            } catch (_: Exception) {
            }
        }
    }

    private fun mapElevenLabsError(code: Int, rawBody: String): String {
        val lower = rawBody.lowercase()
        return when (code) {
            401 -> "Invalid ElevenLabs API key (HTTP 401). Please verify your API key."
            403 -> "ElevenLabs key does not have Text-to-Speech access (HTTP 403)."
            404 -> "Female Voice ID not found on ElevenLabs (HTTP 404). Check your Voice ID."
            429 -> "ElevenLabs rate limit or character quota exceeded (HTTP 429)."
            422, 400 -> when {
                lower.contains("voice") -> "Female Voice ID rejected by ElevenLabs (HTTP $code)."
                else -> "ElevenLabs rejected speech request (HTTP $code)."
            }
            else -> "ElevenLabs connection error (HTTP $code)."
        }
    }
}
