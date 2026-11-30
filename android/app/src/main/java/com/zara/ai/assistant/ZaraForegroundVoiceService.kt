package com.zara.ai.assistant

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

class ZaraForegroundVoiceService : Service() {

    companion object {
        const val CHANNEL_ID = "zara_voice_fg_channel"
        const val NOTIFICATION_ID = 1001
        const val ACTION_STOP_FOREGROUND_VOICE = "com.zara.ai.assistant.STOP_FOREGROUND_VOICE"

        @Volatile
        var isRunning: Boolean = false
            private set
    }

    private var wakeLock: PowerManager.WakeLock? = null
    @Volatile private var foregroundStarted: Boolean = false
    private var mediaState: String = "stopped" // playing | paused | stopped
    private var mediaTitle: String = "Aaira AI Companion"
    private var mediaSubtitle: String = "Background voice companion ready"
    private var pausedByTransientFocusLoss: Boolean = false
    private var audioManager: AudioManager? = null
    private var audioFocusRequest: AudioFocusRequest? = null

    private val audioFocusListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        when (focusChange) {
            AudioManager.AUDIOFOCUS_LOSS -> {
                pausedByTransientFocusLoss = false
                if (mediaState == "playing") {
                    mediaState = "stopped"
                    broadcastMediaControl("stop")
                    startForegroundSafely()
                }
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                if (mediaState == "playing") {
                    pausedByTransientFocusLoss = true
                    mediaState = "paused"
                    broadcastMediaControl("pause")
                    startForegroundSafely()
                }
            }
            AudioManager.AUDIOFOCUS_GAIN -> {
                if (pausedByTransientFocusLoss) {
                    pausedByTransientFocusLoss = false
                    mediaState = "playing"
                    broadcastMediaControl("resume")
                    startForegroundSafely()
                }
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        createNotificationChannel()
    }

    private fun ensureForegroundBeforeStop() {
        if (!foregroundStarted) {
            startForegroundSafely()
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action

        if (intent == null) {
            val fgEnabled = ZaraBridgeContract.prefs(this).getBoolean(ZaraBridgeContract.KEY_FOREGROUND_VOICE_ENABLED, false)
            if (!fgEnabled || !hasPerm(Manifest.permission.RECORD_AUDIO)) {
                ensureForegroundBeforeStop()
                stopServiceCompletely()
                return START_NOT_STICKY
            }
            if (!startForegroundSafely()) {
                isRunning = false
                stopSelf()
                return START_NOT_STICKY
            }
            acquireWakeLockSafely()
            isRunning = true
            broadcastState(true)
            return START_STICKY
        }

        if (action == ACTION_STOP_FOREGROUND_VOICE) {
            ensureForegroundBeforeStop()
            stopServiceCompletely()
            return START_NOT_STICKY
        }

        if (action == ZaraBridgeContract.ACTION_MEDIA_PLAYBACK_SYNC) {
            val nextState = intent.getStringExtra(ZaraBridgeContract.EXTRA_MEDIA_STATE) ?: "stopped"
            val nextTitle = intent.getStringExtra(ZaraBridgeContract.EXTRA_MEDIA_TITLE)?.trim().orEmpty()
            val nextSubtitle = intent.getStringExtra(ZaraBridgeContract.EXTRA_MEDIA_SUBTITLE)?.trim().orEmpty()
            mediaState = when (nextState.lowercase()) {
                "playing" -> "playing"
                "paused" -> "paused"
                else -> "stopped"
            }
            if (nextTitle.isNotEmpty()) mediaTitle = nextTitle
            if (nextSubtitle.isNotEmpty()) mediaSubtitle = nextSubtitle

            if (mediaState == "playing") {
                requestPlaybackAudioFocus()
            } else if (mediaState == "stopped") {
                pausedByTransientFocusLoss = false
                abandonPlaybackAudioFocus()
            }

            if (mediaState == "stopped" && !ZaraBridgeContract.prefs(this).getBoolean(ZaraBridgeContract.KEY_FOREGROUND_VOICE_ENABLED, false)) {
                ensureForegroundBeforeStop()
                stopServiceCompletely()
                return START_NOT_STICKY
            }

            if (!startForegroundSafely()) {
                stopSelf()
                return START_NOT_STICKY
            }
            acquireWakeLockSafely()
            isRunning = true
            return START_STICKY
        }

        if (action == ZaraBridgeContract.ACTION_MEDIA_PLAY) {
            mediaState = "playing"
            pausedByTransientFocusLoss = false
            requestPlaybackAudioFocus()
            broadcastMediaControl("play")
            startForegroundSafely()
            isRunning = true
            return START_STICKY
        }

        if (action == ZaraBridgeContract.ACTION_MEDIA_PAUSE) {
            mediaState = "paused"
            pausedByTransientFocusLoss = false
            broadcastMediaControl("pause")
            startForegroundSafely()
            isRunning = true
            return START_STICKY
        }

        if (action == ZaraBridgeContract.ACTION_MEDIA_RESUME) {
            mediaState = "playing"
            pausedByTransientFocusLoss = false
            requestPlaybackAudioFocus()
            broadcastMediaControl("resume")
            startForegroundSafely()
            isRunning = true
            return START_STICKY
        }

        if (action == ZaraBridgeContract.ACTION_MEDIA_STOP) {
            mediaState = "stopped"
            pausedByTransientFocusLoss = false
            abandonPlaybackAudioFocus()
            broadcastMediaControl("stop")
            if (!ZaraBridgeContract.prefs(this).getBoolean(ZaraBridgeContract.KEY_FOREGROUND_VOICE_ENABLED, false)) {
                ensureForegroundBeforeStop()
                stopServiceCompletely()
                return START_NOT_STICKY
            }
            startForegroundSafely()
            isRunning = true
            return START_STICKY
        }

        // Standard foreground voice listening requires RECORD_AUDIO
        if (!hasPerm(Manifest.permission.RECORD_AUDIO) && mediaState == "stopped") {
            ensureForegroundBeforeStop()
            stopServiceCompletely()
            return START_NOT_STICKY
        }

        if (!startForegroundSafely()) {
            isRunning = false
            broadcastState(false)
            stopSelf()
            return START_NOT_STICKY
        }

        acquireWakeLockSafely()
        isRunning = true
        broadcastState(true)
        return START_STICKY
    }

    private fun stopServiceCompletely() {
        ZaraBridgeContract.prefs(this).edit()
            .putBoolean(ZaraBridgeContract.KEY_FOREGROUND_VOICE_ENABLED, false)
            .putBoolean(ZaraBridgeContract.KEY_LEGACY_FOREGROUND_VOICE_ENABLED, false)
            .apply()
        abandonPlaybackAudioFocus()
        isRunning = false
        foregroundStarted = false
        mediaState = "stopped"
        broadcastState(false)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(true)
            }
        } catch (_: Exception) {
        }
        stopSelf()
    }

    private fun requestPlaybackAudioFocus() {
        val mgr = audioManager ?: return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val req = audioFocusRequest ?: AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                    .setAudioAttributes(
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build()
                    )
                    .setOnAudioFocusChangeListener(audioFocusListener)
                    .build()
                    .also { audioFocusRequest = it }
                mgr.requestAudioFocus(req)
            } else {
                @Suppress("DEPRECATION")
                mgr.requestAudioFocus(audioFocusListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
            }
        } catch (_: Exception) {
        }
    }

    private fun abandonPlaybackAudioFocus() {
        val mgr = audioManager ?: return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                audioFocusRequest?.let { mgr.abandonAudioFocusRequest(it) }
            } else {
                @Suppress("DEPRECATION")
                mgr.abandonAudioFocus(audioFocusListener)
            }
        } catch (_: Exception) {
        }
    }

    private fun broadcastMediaControl(action: String) {
        try {
            val ctrlIntent = Intent(ZaraBridgeContract.ACTION_MEDIA_CONTROL).apply {
                setPackage(packageName)
                putExtra(ZaraBridgeContract.EXTRA_MEDIA_ACTION, action)
            }
            sendBroadcast(ctrlIntent)
        } catch (_: Exception) {
        }
    }

    private fun acquireWakeLockSafely() {
        try {
            if (wakeLock?.isHeld == true) return
            val pm = getSystemService(POWER_SERVICE) as? PowerManager
            wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "AairaAI::ForegroundAudioLock")?.apply {
                setReferenceCounted(false)
                acquire(6 * 60 * 60 * 1000L)
            }
        } catch (_: Exception) {
        }
    }

    private fun broadcastState(running: Boolean) {
        try {
            val stateIntent = Intent(ZaraBridgeContract.ACTION_FOREGROUND_VOICE_STATE).apply {
                setPackage(packageName)
                putExtra(ZaraBridgeContract.EXTRA_RUNNING, running)
            }
            sendBroadcast(stateIntent)
        } catch (_: Exception) {
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(NotificationManager::class.java)
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Aaira AI Voice & Audio",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Keeps Aaira AI companion voice playback active when minimized or screen is locked."
                setShowBadge(false)
                setSound(null, null)
                enableVibration(false)
            }
            manager?.createNotificationChannel(channel)
        }
    }

    private fun buildServicePendingIntent(reqCode: Int, action: String): PendingIntent {
        val intent = Intent(this, ZaraForegroundVoiceService::class.java).apply {
            this.action = action
        }
        return PendingIntent.getService(
            this,
            reqCode,
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
    }

    private fun startForegroundSafely(): Boolean {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val openPending = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        val playPending = buildServicePendingIntent(101, ZaraBridgeContract.ACTION_MEDIA_PLAY)
        val pausePending = buildServicePendingIntent(102, ZaraBridgeContract.ACTION_MEDIA_PAUSE)
        val resumePending = buildServicePendingIntent(103, ZaraBridgeContract.ACTION_MEDIA_RESUME)
        val stopMediaPending = buildServicePendingIntent(104, ZaraBridgeContract.ACTION_MEDIA_STOP)

        val displayTitle = when (mediaState) {
            "playing" -> mediaTitle.ifBlank { "Aaira Speaking" }
            "paused" -> "Aaira Paused"
            else -> "Aaira Voice Ready"
        }

        val displaySubtitle = when (mediaState) {
            "playing" -> mediaSubtitle.ifBlank { "Playing Aaira's expressive female voice in background" }
            "paused" -> "Tap Resume to continue Aaira's reply"
            else -> "Tap Play or Stop Aaira background voice"
        }

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(displayTitle)
            .setContentText(displaySubtitle)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .setContentIntent(openPending)

        when (mediaState) {
            "playing" -> {
                builder.addAction(0, "Pause", pausePending)
                builder.addAction(0, "Stop", stopMediaPending)
            }
            "paused" -> {
                builder.addAction(0, "Resume", resumePending)
                builder.addAction(0, "Stop", stopMediaPending)
            }
            else -> {
                builder.addAction(0, "Play", playPending)
                builder.addAction(0, "Stop", stopMediaPending)
            }
        }

        val notification = builder.build()

        return try {
            val fgMicEnabled = ZaraBridgeContract.prefs(this).getBoolean(ZaraBridgeContract.KEY_FOREGROUND_VOICE_ENABLED, false)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                var types = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                if (fgMicEnabled && hasPerm(Manifest.permission.RECORD_AUDIO)) {
                    types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                }
                startForeground(NOTIFICATION_ID, notification, types)
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                var types = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                if (fgMicEnabled && hasPerm(Manifest.permission.RECORD_AUDIO)) {
                    types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                }
                startForeground(NOTIFICATION_ID, notification, types)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            foregroundStarted = true
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun hasPerm(permission: String): Boolean {
        return ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED
    }

    override fun onDestroy() {
        abandonPlaybackAudioFocus()
        isRunning = false
        foregroundStarted = false
        broadcastState(false)
        try {
            wakeLock?.let { if (it.isHeld) it.release() }
        } catch (_: Exception) {
        }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
