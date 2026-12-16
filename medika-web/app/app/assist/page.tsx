"use client";

/**
 * Pale ak yon ajan Medika — the DIRECT in-app call experience.
 *
 * Arriving here IS the request: the page creates-or-retrieves the assistance
 * request immediately (server-idempotent) and renders the live call screen —
 * no phone number, no callback form as the default experience. When the
 * agent accepts, the mic-permission check and the ZEGO audio session start
 * AUTOMATICALLY (one token fetch per session, guarded against rerenders and
 * WS reconnects); the only extra actions ever shown are the smallest
 * permission/enable-audio affordances a browser can legally require — never
 * a second consultation request. Callback stays a SECONDARY fallback,
 * collapsed behind a disclosure while waiting, and never blocks the queue.
 *
 * Preserved from the previous contract: WebSocket updates + 8s polling
 * fallback, honest queue position, agent identity, working cancel, ?doctor=
 * preference (issue #156), agent-only entry (issue #156/#158).
 */
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useAuth } from "@/lib/auth/context";
import {
  requestAssistance, getAssistStatus, cancelAssistance,
  requestCallback, getCurrentCallback, getAssistCallToken, endAssistCall,
  type AssistStatus, type AssistCallback,
} from "@/lib/api/endpoints";
import { ApiError } from "@/lib/api/client";
import { AssistAudioSession } from "@/lib/call/assist-audio";
import { AssistPrebuiltSession } from "@/lib/call/assist-prebuilt";
import { useSocket } from "@/lib/ws/socket-context";

const STATUS_LABEL: Record<string, string> = {
  none: "N ap konekte w nan keu asistans lan…",
  waiting: "N ap chèche yon ajan ki dispo pou ou…",
  connecting: "Yon ajan reponn — n ap konekte odyo a…",
  connected: "Ou konekte — apèl la an kous",
  wrap_up: "Apèl la fin — n ap ranje dosye a — mèsi!",
};

export default function AssistPage() {
  // useSearchParams needs a Suspense boundary under static prerendering.
  return (
    <Suspense
      fallback={
        <main className="page">
          <section className="panel" aria-busy="true"><p>N ap chaje ekran asistans lan…</p></section>
        </main>
      }
    >
      <AssistScreen />
    </Suspense>
  );
}

function AssistScreen() {
  const { token, user } = useAuth();
  const { socket } = useSocket();
  const searchParams = useSearchParams();
  const [status, setStatus] = useState<AssistStatus | null>(null);
  const [callback, setCallback] = useState<AssistCallback | { status: "none" } | null>(null);
  const [phone, setPhone] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [audio, setAudio] = useState<{ roomName: string } | null>(null);
  const audioRef = useRef<AssistAudioSession | null>(null);
  // ZegoUIKitPrebuilt — the ACTUAL Zego call screen (engine + chrome), shown
  // when the backend issues a kitToken; the express bridge above is the
  // deploy-skew fallback.
  const prebuiltRef = useRef<AssistPrebuiltSession | null>(null);
  const prebuiltHostRef = useRef<HTMLDivElement | null>(null);
  const [prebuiltLive, setPrebuiltLive] = useState(false);
  const leavingRef = useRef(false);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const [micOn, setMicOn] = useState(true);
  const [callSeconds, setCallSeconds] = useState(0);
  // Microphone / audio-session failure states — each has the SMALLEST
  // possible recovery action, never a callback form or a second request.
  const [micDenied, setMicDenied] = useState(false);
  const [micUnavailable, setMicUnavailable] = useState<string | null>(null);
  const [audioFailed, setAudioFailed] = useState(false);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [cbOpen, setCbOpen] = useState(false);
  /** ?doctor= — the patient-requested doctor PREFERENCE (issue #156). */
  const doctorParam = searchParams.get("doctor");
  const autoRequested = useRef(false);
  /** The session id the audio AUTO-START already ran for — rerenders and WS
   *  reconnects must never re-fetch a call token for the same session. */
  const autoAudioFor = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    if (!token) return;
    try {
      const s = await getAssistStatus(token);
      setStatus(s);
      setCallback(await getCurrentCallback(token));
    } catch (err) {
      if (err instanceof ApiError && err.status !== 401) setError(err.message);
    }
  }, [token]);

  useEffect(() => { void refresh(); }, [refresh]);

  // Arriving here IS the request (server-idempotent — a refresh or repeat
  // visit never duplicates). The ?doctor= deep link carries the doctor
  // PREFERENCE (issue #156), which the agent revalidates; never a booking.
  useEffect(() => {
    if (!token || autoRequested.current) return;
    autoRequested.current = true;
    void (async () => {
      try {
        setStatus(await requestAssistance(token, doctorParam ? { preferredDoctorId: doctorParam } : undefined));
        setCallback(await getCurrentCallback(token));
      } catch (err) {
        if (err instanceof ApiError && err.status !== 401) setError(err.message);
      }
    })();
  }, [token, doctorParam]);

  // Poll while the request is live — WS events (assist:*) make it instant
  // when they arrive; the poll guarantees convergence (brief #7 realtime).
  useEffect(() => {
    if (!token || !status || ["none", "wrap_up"].includes(status.status)) return;
    const t = setInterval(() => void refresh(), 8_000);
    return () => clearInterval(t);
  }, [token, status, refresh]);

  useEffect(() => {
    if (!socket) return;
    return socket.onEvent((event: { type?: string }) => {
      const type = event.type;
      if (type && type.startsWith("assist:")) void refresh();
    });
  }, [socket, refresh]);

  // AUTO-CONNECT: the moment the agent accepts (status → connected), fetch
  // ONE call token and establish the audio session — no second click.
  useEffect(() => {
    const sid = status?.sessionId;
    if (status?.status !== "connected" || !sid || !token) return;
    if (autoAudioFor.current === sid || audioRef.current) return;
    autoAudioFor.current = sid;
    void startAudio();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.status, status?.sessionId, token]);

  // ONE CLICK, STRAIGHT TO THE CALL: the microphone-permission prompt fires
  // AS SOON AS the request exists — while the member is still in the queue —
  // so the browser asks by itself and, the moment the agent accepts, the
  // call joins instantly with no extra tap and no second prompt.
  const micProbedFor = useRef<string | null>(null);
  useEffect(() => {
    const sid = status?.sessionId;
    if (!sid || !["waiting", "connecting"].includes(status?.status ?? "")) return;
    if (micProbedFor.current === sid || audioRef.current || prebuiltRef.current) return;
    micProbedFor.current = sid;
    void ensureMicAccess();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.status, status?.sessionId]);

  // Call duration ticks only while audio is live.
  useEffect(() => {
    if (!audio) return;
    const t = setInterval(() => setCallSeconds((s) => s + 1), 1_000);
    return () => clearInterval(t);
  }, [audio]);

  // Teardown: wrap-up / cancellation / leaving the screen releases the mic
  // and the ZEGO engine — audio resources are never leaked mid-navigation,
  // and failure banners never bleed into the NEXT call.
  useEffect(() => {
    if (["wrap_up", "none"].includes(status?.status ?? "none")) {
      audioRef.current?.disconnect();
      audioRef.current = null;
      setAudio(null);
      prebuiltRef.current?.destroy();
      prebuiltRef.current = null;
      setPrebuiltLive(false);
      setMicDenied(false); setMicUnavailable(null); setAudioFailed(false); setAudioBlocked(false);
    }
  }, [status?.status]);
  useEffect(() => () => {
    audioRef.current?.disconnect();
    audioRef.current = null;
    prebuiltRef.current?.destroy();
    prebuiltRef.current = null;
  }, []);

  /** Explicit mic-permission probe so denial is a KNOWN state with a clear
   *  recovery path (browser prompts here, exactly at call-entry). */
  const ensureMicAccess = async (): Promise<boolean> => {
    setMicDenied(false); setMicUnavailable(null);
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setMicUnavailable("Navigatè sa a pa sipòte odyo nan navigatè — sèvi ak Chrome/Safari resan, oswa aplikasyon Android Medika a.");
      return false;
    }
    try {
      const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
      probe.getTracks().forEach((t) => t.stop());
      return true;
    } catch (err) {
      const name = (err as DOMException)?.name;
      if (name === "NotAllowedError" || name === "SecurityError") setMicDenied(true);
      else if (name === "NotFoundError" || name === "OverconstrainedError")
        setMicUnavailable("Pa gen mikro sou aparèy sa a — ou ka mande yon callback pou yon ajan rele w.");
      else setMicUnavailable("Mikro a pa disponib kounye a — eseye ankò.");
      return false;
    }
  };

  /** The patient left via Zego's OWN hang-up button — end the SERVER-side
   *  session too: a silent leave would strand the agent in a dead room and
   *  leave the consultation stuck "connected". */
  const leaveFromPrebuilt = async () => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    try {
      prebuiltRef.current?.destroy();
      prebuiltRef.current = null;
      setPrebuiltLive(false);
      if (token && status?.sessionId) { try { await endAssistCall(token, status.sessionId); } catch { /* wrap-up state still recorded server-side */ } }
      void refresh();
    } finally { leavingRef.current = false; }
  };

  const startAudio = async (isRetry = false) => {
    if (!token || !status?.sessionId || busy || audioRef.current || prebuiltRef.current) return;
    setBusy(true); setError(null); setAudioFailed(false);
    try {
      if (!(await ensureMicAccess())) return; // micDenied / micUnavailable UI shown
      const t = await getAssistCallToken(token, status.sessionId);
      setCallSeconds(0);
      if (t.kitToken) {
        // The ACTUAL Zego call screen (UIKit Prebuilt) inside the host —
        // Zego's own participant tiles, mic/speaker chrome, timer, hang-up.
        const host = prebuiltHostRef.current;
        if (!host) throw new Error("call container not mounted");
        const session = new AssistPrebuiltSession();
        prebuiltRef.current = session;
        await session.join({ container: host, roomName: t.roomName, kitToken: t.kitToken, onLeaveRoom: () => void leaveFromPrebuilt() });
        setPrebuiltLive(true);
        setAudioBlocked(false);
        return;
      }
      // Deploy-skew fallback: the minimal express-engine room bridge.
      const session = new AssistAudioSession({ appId: t.appId, token: t.token, roomName: t.roomName, userId: user?.id ?? "patient", onAutoplayBlocked: () => setAudioBlocked(true) });
      session.attachRemote(remoteAudioRef.current);
      await session.connect();
      audioRef.current = session;
      setAudio({ roomName: t.roomName });
      setAudioBlocked(false);
    } catch (err) {
      prebuiltRef.current?.destroy();
      prebuiltRef.current = null;
      audioRef.current?.disconnect();
      audioRef.current = null;
      // ONE silent auto-retry with a FRESH token (new engine instance, new
      // grant) — the most common real-world failure is the same-user rejoin
      // race right after a page refresh; the second attempt succeeds once
      // the old socket is fully gone. Mic refusals are NOT retried: the
      // member must act on the permission prompt first.
      const micBlocked = micDenied || Boolean(micUnavailable);
      if (!isRetry && !micBlocked) {
        setTimeout(() => { void startAudio(true); }, 2500);
        return;
      }
      setAudioFailed(true);
      // Distinguish the recoverable causes so the member sees the RIGHT next
      // step instead of one generic failure (issue: "Antre nan chanm apèl la
      // echwe" for everything).
      if (err instanceof ApiError) {
        setError(err.message);
      } else if (err instanceof Error && err.message === "join_timeout") {
        setError("Koneksyon apèl la twò lontan — tcheke entènèt ou, epi klike « Rekonekte odyo a ».");
      } else {
        setError("Antre nan chanm apèl la echwe — klike « Rekonekte odyo a ». Si sa kontinye, rafrechi paj la.");
      }
    } finally { setBusy(false); }
  };

  const hangUp = async () => {
    audioRef.current?.disconnect();
    audioRef.current = null;
    setAudio(null);
    prebuiltRef.current?.destroy();
    prebuiltRef.current = null;
    setPrebuiltLive(false);
    if (token && status?.sessionId) { try { await endAssistCall(token, status.sessionId); } catch { /* wrap-up state still recorded server-side */ } }
    void refresh();
  };

  const toggleMic = () => {
    const on = audioRef.current?.toggleMic() ?? micOn;
    setMicOn(on);
  };

  /** Smallest autoplay-policy recovery: replay the remote stream on the
   *  user's click — never a form, never a second request. */
  const enableRemoteAudio = async () => {
    const ok = await audioRef.current?.resumeRemoteAudio();
    if (ok) setAudioBlocked(false);
  };

  const retryAudio = async () => {
    // A deliberate retry may fetch a fresh token — clear the auto-guard.
    autoAudioFor.current = null;
    await startAudio();
  };

  const cancel = async () => {
    if (!token || busy) return;
    setBusy(true);
    try {
      await cancelAssistance(token);
      audioRef.current?.disconnect();
      audioRef.current = null;
      setAudio(null);
      autoAudioFor.current = null;
      await refresh();
    } finally { setBusy(false); }
  };

  /** Wrap-up recovery: start a FRESH call from the ended-call screen. The
   *  backend completes the wrap_up session (never resurrects it) and creates
   *  a new one — the same thing arriving on this page does on mount. */
  const startNewRequest = async () => {
    if (!token || busy) return;
    setBusy(true); setError(null);
    setMicDenied(false); setMicUnavailable(null); setAudioFailed(false); setAudioBlocked(false);
    autoAudioFor.current = null;
    try {
      setStatus(await requestAssistance(token, doctorParam ? { preferredDoctorId: doctorParam } : undefined));
      setCallback(await getCurrentCallback(token));
    } catch (err) {
      if (err instanceof ApiError && err.status !== 401) setError(err.message);
    } finally { setBusy(false); }
  };

  // SECONDARY fallback only: the queue is live and never requires this.
  const askCallback = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !phone || busy) return;
    setBusy(true); setError(null);
    try {
      setCallback(await requestCallback(token, { phoneNumber: phone, reason: reason || undefined }));
      setPhone(""); setReason(""); setCbOpen(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "N pa t kapab anrejistre callback lan.");
    } finally { setBusy(false); }
  };

  if (!token) {
    return (
      <main className="page">
        <section className="panel"><p>Ouvri sesyon ou pou w ka pale ak yon ajan Medika.</p></section>
      </main>
    );
  }

  const st = status?.status ?? "none";
  const dur = `${Math.floor(callSeconds / 60)}:${String(callSeconds % 60).padStart(2, "0")}`;
  const liveCallback = callback && "callbackId" in callback && !["completed", "cancelled", "failed"].includes(callback.status) ? callback : null;
  /** The face of the call: the agent's initials once known, otherwise the
   *  Medika mark — a calling screen always shows WHO you are reaching. */
  const who = (status?.agentName ?? "Medika")
    .split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? "").join("") || "M";
  const ringing = st === "waiting" || st === "connecting";

  return (
    <main className="page">
      <header className="page-head">
        <h1>Pale ak yon ajan Medika</h1>
        <p className="muted">Yon vrè moun nan ekip Medika ap ede w jwenn doktè ki bon pou ou, epi fin peman ou.</p>
      </header>

      {error && <div className="banner banner-error" role="alert">{error}</div>}

      {/* The in-app call experience — arriving here already put you in the queue. */}
      <section className="panel call-panel" aria-labelledby="assist-call">
        <div className="panel-head"><h2 id="assist-call">Apèl la</h2></div>

        <div className={`call-stage ${st === "connected" ? "live" : ""} ${st === "wrap_up" ? "ended" : ""}`}>
          {/* Remote voice lives here — attached to the ZEGO session. */}
          {(st === "connected" || audio) && (
            <audio ref={remoteAudioRef} autoPlay playsInline className="sr-only-remote-audio" />
          )}

          {/* Calling screen: pulsing avatar while reaching the agent, steady
              glow once live, dimmed face when the call is over. */}
          <div
            className={`call-avatar ${ringing ? "pulsing" : ""} ${st === "connected" && audio ? "live" : ""}`}
            aria-hidden="true"
          >
            {who}
          </div>

          <p className={`call-status ${st === "connected" ? "ok" : ""}`} role="status">
            {STATUS_LABEL[st] ?? st}
          </p>
          {status?.agentName && <p className="call-sub"><strong>Ajan:</strong> {status.agentName}</p>}
          {typeof status?.position === "number" && status.position > 0 && (
            <p className="call-sub">Pozisyon ou nan keu a: {status.position}</p>
          )}

          {/* ZEGO's ACTUAL call screen (UIKit Prebuilt) — mounted ALWAYS (like
              the agent side) so joinRoom always has a live host element even
              when the status flips mid-join (poll/WS → wrap_up race used to
              unmount it and fail with "call container not mounted");
              collapses to zero height until the Zego session is live. */}
          <div ref={prebuiltHostRef} className={`zego-call-host ${prebuiltLive ? "live" : ""}`} aria-label="Ekran apèl Zego a" />

          {/* Connected: live call controls, phone-dialer style (express
              fallback only — the Zego screen brings its own chrome) */}
          {st === "connected" && audio && (
            <div className="call-dock">
              <span className="call-timer">{dur}</span>
              <div className="call-dock-btns">
                <div className="call-btn-wrap">
                  <button
                    className={`call-btn ${micOn ? "" : "off"}`}
                    onClick={toggleMic}
                    aria-label={micOn ? "Fèmi mikro" : "Louvri mikro"}
                  >
                    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.3-3c0 3-2.54 5.1-5.3 5.1S6.7 14 6.7 11H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c3.28-.49 6-3.31 6-6.72h-1.7z" />
                    </svg>
                  </button>
                  <span className="call-btn-label">{micOn ? "Fèmi mikro" : "Louvri mikro"}</span>
                </div>
                {audioBlocked && (
                  <div className="call-btn-wrap">
                    <button className="call-btn listen" onClick={enableRemoteAudio} aria-label="Koute apèl la">
                      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                        <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z" />
                      </svg>
                    </button>
                    <span className="call-btn-label">Koute apèl la</span>
                  </div>
                )}
                <div className="call-btn-wrap">
                  <button className="call-btn end" onClick={hangUp} disabled={busy} aria-label="Finis apèl la">
                    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08c-.18-.17-.29-.42-.29-.7 0-.28.11-.53.29-.71C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67c.18.18.29.43.29.71 0 .28-.11.53-.29.7l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.09-.7-.28-.79-.73-1.68-1.36-2.66-1.85-.33-.16-.56-.51-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z" />
                    </svg>
                  </button>
                  <span className="call-btn-label">Finis apèl la</span>
                </div>
              </div>
            </div>
          )}

          {/* Connected but audio still starting / failed: minimal affordances —
              and the call can ALWAYS be ended, whatever the audio state. */}
          {st === "connected" && !audio && !prebuiltLive && !micDenied && !micUnavailable && (
            <div className="call-alert">
              {busy && <p aria-busy="true">N ap konekte odyo a…</p>}
              {!busy && audioFailed && (
                <button className="btn btn-primary" onClick={retryAudio} disabled={busy}>
                  Rekonekte odyo a
                </button>
              )}
              <div className="call-btn-wrap">
                <button className="call-btn end" onClick={hangUp} disabled={busy} aria-label="Finis apèl la">
                  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08c-.18-.17-.29-.42-.29-.7 0-.28.11-.53.29-.71C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67c.18.18.29.43.29.71 0 .28-.11.53-.29.7l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.09-.7-.28-.79-.73-1.68-1.36-2.66-1.85-.33-.16-.56-.51-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z" />
                  </svg>
                </button>
                <span className="call-btn-label">Finis apèl la</span>
              </div>
            </div>
          )}

          {/* Mic permission denied — the smallest legal recovery path.
              Gated to the connected state: failure banners never bleed into
              the queue states of the NEXT call. */}
          {st === "connected" && micDenied && (
            <div className="call-alert" role="alert">
              <p>
                Mikro pa otorize — apèl la bezwen mikro ou pou w ka pale ak ajan an.
                Ouvri paramèt navigatè a (ikon kaden/anfòm nan ba adrès la), pèmèt
                mikro pou medika, apre sa klike anba a.
              </p>
              <button className="btn btn-primary" onClick={retryAudio} disabled={busy}>Eseye ankò</button>
              <div className="call-btn-wrap">
                <button className="call-btn end" onClick={hangUp} disabled={busy} aria-label="Finis apèl la">
                  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08c-.18-.17-.29-.42-.29-.7 0-.28.11-.53.29-.71C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67c.18.18.29.43.29.71 0 .28-.11.53-.29.7l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.09-.7-.28-.79-.73-1.68-1.36-2.66-1.85-.33-.16-.56-.51-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z" />
                  </svg>
                </button>
                <span className="call-btn-label">Finis apèl la</span>
              </div>
            </div>
          )}
          {st === "connected" && micUnavailable && (
            <div className="call-alert" role="alert">
              <p>{micUnavailable}</p>
              <button className="btn btn-primary" onClick={retryAudio} disabled={busy}>Eseye ankò</button>
              <div className="call-btn-wrap">
                <button className="call-btn end" onClick={hangUp} disabled={busy} aria-label="Finis apèl la">
                  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08c-.18-.17-.29-.42-.29-.7 0-.28.11-.53.29-.71C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67c.18.18.29.43.29.71 0 .28-.11.53-.29.7l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.09-.7-.28-.79-.73-1.68-1.36-2.66-1.85-.33-.16-.56-.51-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z" />
                  </svg>
                </button>
                <span className="call-btn-label">Finis apèl la</span>
              </div>
            </div>
          )}

          {/* Waiting / connecting: the phone is RINGING — end the call the
              same way you would on a dialer. Cancel stays available, no
              phone number. */}
          {ringing && (
            <div className="call-btn-wrap">
              <button className="call-btn end" onClick={cancel} disabled={busy} aria-label="Anile demann lan">
                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08c-.18-.17-.29-.42-.29-.7 0-.28.11-.53.29-.71C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67c.18.18.29.43.29.71 0 .28-.11.53-.29.7l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.09-.7-.28-.79-.73-1.68-1.36-2.66-1.85-.33-.16-.56-.51-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z" />
                </svg>
              </button>
              <span className="call-btn-label">Anile demann lan</span>
            </div>
          )}

          {/* Wrap-up: the call is over — a fresh consultation starts a NEW
              session (the backend never resurrects the ended one). */}
          {st === "wrap_up" && (
            <button className="btn btn-primary" onClick={startNewRequest} disabled={busy}>
              Kòmanse yon nouvo konsiltasyon
            </button>
          )}
        </div>
      </section>

      {/* Callback — SECONDARY fallback only (never the default experience,
          never a prerequisite for the queue). Collapsed while waiting. */}
      {(st === "waiting" || st === "connecting") && !liveCallback && (
        <details className="callback-fallback" open={cbOpen} onToggle={(e) => setCbOpen((e.target as HTMLDetailsElement).open)}>
          <summary>Ou pa vle tann? Mande yon callback — yon ajan prale rele w</summary>
          <form className="stack" onSubmit={askCallback}>
            <label>
              Nimewo pou n rele w
              <input className="input" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+509 …" inputMode="tel" />
            </label>
            <label>
              Kisa ou bezwen? (opsyonèl)
              <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Egzanp: m bezwen yon doktè pou tchèk jeneral" />
            </label>
            <button className="btn" type="submit" disabled={busy || phone.length < 5}>
              Mande callback
            </button>
          </form>
        </details>
      )}

      {/* An already-registered callback stays visible (agent-managed). */}
      {liveCallback && (
        <section className="panel" aria-labelledby="assist-cb">
          <div className="panel-head"><h2 id="assist-cb">Callback aktif</h2></div>
          <div className="stack">
            <p><strong>Callback aktif:</strong> {liveCallback.phoneNumber}</p>
            <p className="muted">
              Estati: {liveCallback.status}
              {typeof liveCallback.retryCount === "number" && (
                <> · Tantativ: {liveCallback.retryCount}/{liveCallback.maxRetries}</>
              )}
            </p>
            {!liveCallback.phoneVerified && (
              <p className="muted warn-text">Nimewo a poko verifye — yon ajan ap konfime l avè w.</p>
            )}
          </div>
        </section>
      )}
    </main>
  );
}
