"use client";

/**
 * Pale ak yon ajan Medika — the DIRECT in-app call experience.
 *
 * Arriving here IS the request: the page creates-or-retrieves the assistance
 * request immediately (server-idempotent) and renders the live queue screen —
 * no phone number, no callback form as the default experience. When the
 * agent accepts (status → connected) the page navigates to the FULL-SCREEN
 * call screen /app/assist/call (owner request) — the same proven experience
 * as the doctor↔patient consultation call: the express-engine ZegoCallSession
 * and the .call-shell screen, not a UIKit Prebuilt embed. The mic-permission
 * prompt fires HERE while the member is still queued (issue #167) so the call
 * joins with no extra tap. Callback stays a SECONDARY fallback, collapsed
 * behind a disclosure while waiting, and never blocks the queue.
 *
 * Preserved from the previous contract: WebSocket updates + 8s polling
 * fallback, honest queue position, agent identity, working cancel, ?doctor=
 * preference (issue #156), agent-only entry (issue #156/#158), wrap-up
 * recovery (a fresh consultation starts a NEW session).
 */
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@/lib/auth/context";
import {
  requestAssistance, getAssistStatus, cancelAssistance,
  requestCallback, getCurrentCallback,
  type AssistStatus, type AssistCallback,
} from "@/lib/api/endpoints";
import { ApiError } from "@/lib/api/client";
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
  const router = useRouter();
  const [status, setStatus] = useState<AssistStatus | null>(null);
  const [callback, setCallback] = useState<AssistCallback | { status: "none" } | null>(null);
  const [phone, setPhone] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cbOpen, setCbOpen] = useState(false);
  /** ?doctor= — the patient-requested doctor PREFERENCE (issue #156). */
  const doctorParam = searchParams.get("doctor");
  const autoRequested = useRef(false);
  const [micDenied, setMicDenied] = useState(false);
  const [micUnavailable, setMicUnavailable] = useState<string | null>(null);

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

  // THE CALL IS ITS OWN SCREEN (owner request): the moment the agent
  // accepts, navigate to the full-screen consultation-style call. ONE
  // navigation per session — rerenders and WS reconnects never re-fire.
  const navigatedFor = useRef<string | null>(null);
  useEffect(() => {
    const sid = status?.sessionId;
    if (status?.status !== "connected" || !sid) return;
    if (navigatedFor.current === sid) return;
    navigatedFor.current = sid;
    void router.push("/app/assist/call");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.status, status?.sessionId]);

  // ONE CLICK, STRAIGHT TO THE CALL: the microphone-permission prompt fires
  // AS SOON AS the request exists — while the member is still in the queue —
  // so the call screen joins instantly with no extra tap and no second prompt.
  const micProbedFor = useRef<string | null>(null);
  useEffect(() => {
    const sid = status?.sessionId;
    if (!sid || !["waiting", "connecting"].includes(status?.status ?? "")) return;
    if (micProbedFor.current === sid) return;
    micProbedFor.current = sid;
    void ensureMicAccess();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.status, status?.sessionId]);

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

  const startAudio = async () => {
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
      setAudioFailed(true);
      // Provider-side failure (room login rejected: expired/frozen ZEGO
      // account, dead access host) is NOT transient — say so instead of the
      // misleading "try again" copy (owner request: calling system broke
      // silently when the provider package expired). The SDK rejects
      // loginRoom with a plain {code, msg} (no name/message) — read both
      // shapes (verified live).
      const zegoErr = err as { errorCode?: number; code?: number };
      const zegoCode = zegoErr?.errorCode ?? zegoErr?.code;
      if (typeof zegoCode === "number") {
        setError("Sèvis apèl la pa reponn kounye a — pwoblèm nan se sou sèvis telekominikasyon an, pa sou telefòn ou. Ekip Medika ap travay sou sa.");
      } else if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError("Koneksyon odyo pa reyisi. Eseye ankò.");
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
      autoRequested.current = false;
      await refresh();
    } finally { setBusy(false); }
  };

  /** Wrap-up recovery: start a FRESH call from the ended-call screen. The
   *  backend completes the wrap_up session (never resurrects it) and creates
   *  a new one — the same thing arriving on this page does on mount. */
  const startNewRequest = async () => {
    if (!token || busy) return;
    setBusy(true); setError(null);
    setMicDenied(false); setMicUnavailable(null);
    autoRequested.current = false;
    navigatedFor.current = null;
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
          {/* Calling screen: pulsing avatar while reaching the agent, steady
              glow once live, dimmed face when the call is over. */}
          <div
            className={`call-avatar ${ringing ? "pulsing" : ""} ${st === "connected" ? "live" : ""}`}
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

          {/* Connected: the full-screen call page owns the live experience. */}
          {st === "connected" && (
            <button className="btn btn-primary" onClick={() => router.push("/app/assist/call")}>
              Retounen nan apèl la
            </button>
          )}

          {/* Mic permission denied while queued — the smallest legal recovery
              path, shown BEFORE the call screen. */}
          {(st === "waiting" || st === "connecting") && micDenied && (
            <div className="call-alert" role="alert">
              <p>
                Mikro pa otorize — apèl la bezwen mikro ou pou w ka pale ak ajan an.
                Ouvri paramèt navigatè a (ikon kaden/anfòm nan ba adrès la), pèmèt
                mikro pou medika, apre sa klike anba a.
              </p>
              <button className="btn btn-primary" onClick={() => void ensureMicAccess()} disabled={busy}>Eseye ankò</button>
            </div>
          )}
          {(st === "waiting" || st === "connecting") && micUnavailable && (
            <div className="call-alert" role="alert">
              <p>{micUnavailable}</p>
              <button className="btn btn-primary" onClick={() => void ensureMicAccess()} disabled={busy}>Eseye ankò</button>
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
