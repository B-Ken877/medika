package com.example.data.zego

import android.content.Context
import android.util.Log
import com.example.CrashLogger
import im.zego.ZegoScenario
import im.zego.zegoexpress.ZegoExpressEngine
import im.zego.zegoexpress.ZegoRoomConfig
import im.zego.zegoexpress.entity.ZegoUser
import im.zego.zegoexpress.callback.IZegoEventHandler

/**
 * AssistAudioManager — the patient-side AUDIO-ONLY Zego room for the in-app
 * HUMAN agent assistance call (direct calling).
 *
 * Mirrors medika-web's lib/call/assist-audio.ts exactly: same provider
 * (ZegoExpress audio SDK), same server-issued Token04 grant
 * (GET api/assist/sessions/:id/call-token), same room naming
 * `assist_<sessionId>` and stream naming `<room>_<userId>` — so a web agent
 * in the workspace and an Android patient land in ONE room and can hear each
 * other. Deliberately SEPARATE from the doctor-consultation calling stacks
 * (Agora CallActivity / ZegoUIKit invitations): this module never touches
 * them, and they never touch this room.
 *
 * Reliability contract (see the issue):
 *  - connect() is idempotent per room (a live session is reused, never
 *    re-created) — rerenders/reconnects cannot duplicate audio sessions;
 *  - remote streams play automatically on arrival (audio routes through the
 *    system stream — no autoplay gate on Android);
 *  - release() is the ONLY teardown (hang-up, cancel, wrap-up, app exit):
 *    it unpublishes, stops players, logs out and destroys the engine so the
 *    mic is freed.
 */
object AssistAudioManager {

    private const val TAG = "[ASSIST-CALL]"

    private var engine: ZegoExpressEngine? = null
    private var roomName: String? = null
    private var userId: String? = null
    private var playing: MutableSet<String> = mutableSetOf()
    private var micOn: Boolean = true

    /** True while a room session is live (mic published or room joined). */
    fun isLive(): Boolean = engine != null

    /**
     * Join the assistance room and publish the mic. Idempotent: if the same
     * room is already live, this is a no-op returning true.
     * @param token Token04 granted by the server (call-token endpoint).
     */
    fun connect(
        context: Context,
        appId: Long,
        token: String,
        room: String,
        user: String,
        onRemoteStream: () -> Unit = {},
        onError: (String) -> Unit = {},
    ): Boolean {
        if (engine != null) {
            if (roomName == room) return true // already in this room — reuse
            release() // different room: tear down before rejoining
        }
        try {
            val appContext = context.applicationContext
            engine = ZegoExpressEngine.createEngine(
                appId,
                "", // token auth: credentials ride the Token04 grant at login
                false,
                ZegoScenario.GENERAL,
                appContext,
                object : IZegoEventHandler() {
                    // Room update types follow ZegoRoomStreamUpdateType:
                    // 1 = ADDED, 2 = DELETE (literal ints — stable enum values).
                    override fun onRoomStreamUpdate(
                        roomID: String?,
                        updateType: Int?,
                        streamList: java.util.ArrayList<im.zego.zegoexpress.entity.ZegoStream>?,
                        extendedData: java.util.HashMap<String, Any?>?
                    ) {
                        val e = engine ?: return
                        val myStream = "${roomID ?: room}_$user"
                        if (updateType == 1) {
                            for (s in streamList ?: arrayListOf()) {
                                val sid = s.streamID
                                if (sid == myStream || playing.contains(sid)) continue
                                e.startPlayingStream(sid)
                                playing.add(sid)
                                CrashLogger.log("$TAG remote stream joined: $sid")
                                onRemoteStream()
                            }
                        } else if (updateType == 2) {
                            for (s in streamList ?: arrayListOf()) {
                                val sid = s.streamID
                                if (playing.remove(sid)) e.stopPlayingStream(sid)
                            }
                        }
                    }
                },
            )
            roomName = room
            userId = user
            micOn = true

            val config = ZegoRoomConfig()
            config.token = token
            config.isUserStatusNotify = true
            engine?.loginRoom(room, ZegoUser(user, user), config)

            engine?.startPublishingStream("${room}_$user")
            CrashLogger.log("$TAG joined room=$room as=$user (mic published)")
            return true
        } catch (e: Throwable) {
            CrashLogger.log("$TAG connect FAILED: ${e.javaClass.simpleName}: ${e.message}")
            Log.e(TAG, "connect failed", e)
            release()
            onError("Koneksyon odyo pa reyisi. Eseye ankò.")
            return false
        }
    }

    /** Returns the new mic state (true = mic live). */
    fun toggleMic(): Boolean {
        micOn = !micOn
        engine?.muteMicrophone(!micOn)
        return micOn
    }

    /** The ONLY teardown path — frees the mic and the engine. */
    fun release() {
        try {
            val e = engine ?: return
            try { e.stopPublishingStream() } catch (_: Throwable) {}
            for (sid in playing) { try { e.stopPlayingStream(sid) } catch (_: Throwable) {} }
            playing.clear()
            try { e.logoutRoom() } catch (_: Throwable) {}
            ZegoExpressEngine.destroyEngine(e)
        } catch (e: Throwable) {
            CrashLogger.log("$TAG release error: ${e.message}")
        } finally {
            engine = null
            roomName = null
            userId = null
        }
    }
}
