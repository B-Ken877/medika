"use client";

/**
 * Assist voice call — the PATIENT side of the human contact-center call,
 * rendered FULL SCREEN exactly like the doctor↔patient consultation call
 * (owner request): a copy of /app/consultations/[id]/call/page.tsx riding
 * the SAME proven machinery — the express-engine ZegoCallSession
 * (lib/call/zego-session.ts), the pure phases state machine
 * (lib/call/phases.ts) and the .call-shell screen. The UIKit-Prebuilt
 * experiment (kitToken) is retired: production patients could not join
 * ("Antre nan chanm apèl la echwe") while consultations on this very same
 * engine worked.
 *
 * Differences from the consultation call page:
 *  - eligibility = the assist session reaching ACTIVE (agent accepted),
 *    polled calmly on /api/assist/sessions/:id via getAssistStatus — never
 *    a red error while waiting;
 *  - the token comes from GET /api/assist/sessions/:id/call-token (same
 *    response shape as POST /api/call/token);
 *  - audio-only: voice mode, camera never requested;
 *  - leaving the call returns to /app/assist (the queue/wrap-up screen),
 *    and a hang-up ends the SERVER-side session too (endAssistCall) —
 *    never a silent leave that strands the agent in a dead room.
 */

import { Suspense, useCallback, useEffect, useReducer, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Mic, MicOff, Phone, PhoneOff } from "lucide-react";
import { useAuth } from "@/lib/auth/context";
import { useSocket } from "@/lib/ws/socket-context";
import { getAssistStatus, getAssistCallToken, endAssistCall } from "@/lib/api/endpoints";
import { ApiError } from "@/lib/api/client";
import { Spinner } from "@/components/ui/primitives";
import { ZegoCallSession } from "@/lib/call/zego-session";
import {
  INITIAL_CALL_STATE,
  reduceCallState,
} from "@/lib/call/phases";

/** Bounded eligibility wait — mirrors the consultation call page's budget:
 *  ~40 polls with backoff (several minutes) of "waiting for the agent",
 *  then an honest screen with a REAL retry. */
const MAX_WAIT_ATTEMPTS = 40;
const waitBackoffMs = (attempt: number) => Math.min(1_500 * 2 ** Math.min(attempt, 4), 12_000);

function AssistCallScreen() {
  const { token, user } = useAuth();
  const { socket } = useSocket();
  const router = useRouter();

  const [state, dispatch] = useReducer(reduceCallState, INITIAL_CALL_STATE);
  const [statusText, setStatusText] = useState("N ap chèche yon ajan ki dispo pou ou…");
  const [error, setError] = useState<string | null>(null);
  const [micOn, setMicOn] = useState(true);
  const [seconds, setSeconds] = useState(0);
  const [attempt, setAttempt] = useState(0);

  const zegoRef = useRef<ZegoCallSession | null>(null);
  const remoteAudioRef = useRef<HTMLDivElement | null>(null);
  const endedRef = useRef(false);
  /** The session id the eligibility loop resolved — endCall needs it for the
   *  server-side call-end even after the loop's scope is gone. */
  const sessionIdRef = useRef<string | null>(null);

  // Duration ticks only while the call is live.
  useEffect(() => {
    if (state.phase !== "active") return;
    const t = setInterval(() => setSeconds((s) => s + 1), 1_000);
    return () => clearInterval(t);
  }, [state.phase]);

  // Unmount ALWAYS releases the engine — leaving the screen mid-call (back
  // navigation, tab close) tears the room down; audio never leaks.
  useEffect(() => () => {
    const zg = zegoRef.current;
    zegoRef.current = null;
    if (zg) {
      endedRef.current = true;
      void zg.disconnect();
    }
  }, []);

  // ── Teardown (the ONLY session-teardown path) ──────────────────────────
  const endCall = useCallback(
    async (reason?: string) => {
      if (endedRef.current) return;
      endedRef.current = true;
      dispatch({ type: "hang-up" });
      const zg = zegoRef.current;
      zegoRef.current = null;
      if (zg) {
        void zg.disconnect();
        // End the SERVER-side session too — never a silent leave.
        try { await endAssistCall(token!, sessionIdRef.current!); } catch { /* wrap-up still recorded server-side */ }
      }
      setStatusText(reason ?? "Apèl la fini.");
      setTimeout(() => router.replace("/app/assist"), 900);
    },
    [token, router],
  );

  // ── Bootstrap: wait for the agent to accept (ACTIVE), then token +
  // session — a copy of the consultation page's eligibility loop.
  useEffect(() => {
    if (!token) return;
    let disposed = false;
    endedRef.current = false;

    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    (async () => {
      // ── Phase 1: eligibility wait — NO session exists yet. The server
      // stays authoritative: this loop only READS the assist status; the
      // call-token endpoint re-checks ACTIVE before minting.
      let sessionId: string | null = null;
      for (let poll = 0; ; poll++) {
        if (disposed || endedRef.current) return;
        let hardFailure: string | null = null;
        try {
          const s = await getAssistStatus(token);
          if (disposed || endedRef.current) return;
          if (s.status === "connected" && s.sessionId) {
            sessionId = s.sessionId;
            sessionIdRef.current = s.sessionId;
            break; // eligible → token + session
          }
          if (s.status === "wrap_up" || s.status === "none") {
            // The session ended (agent wrap-up / cancellation) without a
            // call ever existing — terminal, honest copy, no retry loop.
            dispatch({ type: "terminal-status" });
            setStatusText("Sesyon an fini — retounen sou paj asistans lan.");
            return;
          }
          // waiting / connecting: calm, NEUTRAL copy — never an error.
          dispatch({ type: "waiting-for-eligibility" });
          setStatusText(
            s.status === "connecting"
              ? "Yon ajan reponn — n ap konekte apèl la…"
              : "N ap chèche yon ajan ki dispo pou ou…",
          );
        } catch (err) {
          if (disposed || endedRef.current) return;
          if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 404)) {
            hardFailure = err.message;
          }
          // Anything else (network hiccup / 5xx): quiet retry below.
        }
        if (hardFailure) {
          dispatch({ type: "connect-failed", kind: "generic" });
          setError(hardFailure);
          return;
        }
        if (poll + 1 >= MAX_WAIT_ATTEMPTS) {
          dispatch({ type: "connect-failed", kind: "ineligible" });
          setStatusText("Nou pa jwenn yon ajan disponib kounye a. Tanpri, eseye ankò pita.");
          return;
        }
        await sleep(waitBackoffMs(poll) + Math.floor(Math.random() * 400));
      }
      if (disposed || endedRef.current || !sessionId) return;

      // ── Phase 2: eligible → token → session (created ONLY here).
      try {
        const res = await getAssistCallToken(token, sessionId);
        if (disposed || endedRef.current) return;

        const session = new ZegoCallSession();
        zegoRef.current = session;
        setStatusText("N ap konekte apèl la…");
        await session.connect(
          res,
          { id: user?.id ?? res.participantIdentity, name: user?.name ?? res.participantIdentity },
          "voice",
          {
            onRemoteStream: (stream) => {
              if (disposed || endedRef.current) return;
              attachAudioToHost(remoteAudioRef.current, stream);
              if (stream) {
                session.noteConnected();
                dispatch({ type: "connected" });
                setStatusText("Apèl la ap pase");
              }
            },
            onReconnecting: () => {
              if (disposed || endedRef.current) return;
              dispatch({ type: "reconnecting" });
              setStatusText("Rezo a entèwopti. N ap rekonekte otomatikman...");
            },
            onReconnected: () => {
              if (disposed || endedRef.current) return;
              dispatch({ type: "reconnected" });
              setStatusText("Koneksyon an retabli.");
            },
            onUnexpectedDisconnect: () => {
              if (disposed || endedRef.current) return;
              dispatch({ type: "unexpected-disconnect" });
              setStatusText("Koneksyon an koupe.");
            },
            onConnectFailed: (kind) => {
              if (disposed || endedRef.current) return;
              dispatch({ type: "connect-failed", kind });
              setStatusText(
                kind === "permission"
                  ? "Nou pa gen pèmisyon mikwo a. Oktroye pèmisyon an nan navigatè a, apre sa eseye ankò."
                  : kind === "service"
                    ? "Sèvis apèl la pa reponn kounye a — pwoblèm nan se sou sèvis telekominikasyon an, pa sou telefòn ou. Ekip Medika ap travay sou sa."
                    : "Nou pa rive konekte apèl la. Tanpri, eseye ankò.",
              );
            },
            onPartnerJoined: () => {
              if (disposed || endedRef.current) return;
              setStatusText("Ajan an konekte");
            },
            onPartnerLeft: () => {
              if (disposed || endedRef.current) return;
              setStatusText("Ajan an kite apèl la");
            },
            onTokenWillExpire: async () => {
              try {
                const fresh = await getAssistCallToken(token, sessionId!);
                return fresh.provider === "zego" ? fresh.token : undefined;
              } catch {
                return undefined;
              }
            },
          },
        );
      } catch (err) {
        if (disposed) return;
        dispatch({ type: "connect-failed", kind: "generic" });
        setError(
          err instanceof ApiError
            ? err.message
            : "Nou pa rive konekte apèl la. Tanpri, eseye ankò.",
        );
      }
    })();

    return () => {
      disposed = true;
      const zg = zegoRef.current;
      zegoRef.current = null;
      if (zg) {
        endedRef.current = true;
        void zg.disconnect();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, attempt]);

  // React to the agent ending the session over the Medika WS (assist:*
  // events flip the session to wrap_up).
  useEffect(() => {
    if (!socket) return;
    return socket.onEvent((event: { type?: string }) => {
      if (event.type && event.type.startsWith("assist:") && state.phase === "active") {
        void endCall("Apèl la fini.");
      }
    });
  }, [socket, state.phase, endCall]);

  // ── Controls ──────────────────────────────────────────────────────────────
  const toggleMic = async () => {
    const zg = zegoRef.current;
    if (!zg) return;
    await zg.toggleMic(!micOn);
    setMicOn(!micOn);
  };

  /** REAL retry: rebuild the session with a fresh token. */
  const retry = useCallback(() => {
    if (!state.canRetry || state.phase !== "failed") return;
    setError(null);
    setStatusText("N ap konekte apèl la…");
    dispatch({ type: "retry-requested" });
    setAttempt((a) => a + 1);
  }, [state.canRetry, state.phase]);

  const dur = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

  return (
    <div className="call-shell" role="dialog" aria-label="Apèl vwa ap pase">
      <div className="call-videos">
        {/* Voice mode: the remote stream is AUDIO — a hidden host keeps the
            MediaStream alive and audible. */}
        <div className="call-remote" ref={remoteAudioRef} aria-hidden />
        <div className="call-status" role="status" aria-live="polite">
          {state.phase === "failed" ? (error ?? statusText) : statusText}
          {state.phase === "active" && <div style={{ marginTop: 6 }}>{dur}</div>}
          {(state.phase === "failed" || state.phase === "ended") && (
            <div style={{ marginTop: 6 }}>
              {state.phase === "failed" && state.canRetry && (
                <>
                  <button className="btn btn-primary btn-sm" onClick={retry}>
                    Eseye ankò
                  </button>{" "}
                </>
              )}
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => router.replace("/app/assist")}
              >
                Retounen sou asistans
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Waiting / connecting: calm overlay, neutral copy — never an error. */}
      {(state.phase === "connecting" || state.phase === "waiting") && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "grid",
            placeItems: "center",
            zIndex: 4,
            // Purely informational — must NOT intercept clicks.
            pointerEvents: "none",
          }}
        >
          <div style={{ textAlign: "center" }}>
            <Phone size={34} style={{ margin: "0 auto 10px" }} aria-hidden />
            <Spinner label={statusText} />
          </div>
        </div>
      )}

      <div className="call-bar">
        <button
          className={`call-btn ${micOn ? "" : "muted"}`}
          onClick={toggleMic}
          aria-label={micOn ? "Etenn mikwo a" : "Aktive mikwo a"}
          title={micOn ? "Etenn mikwo a" : "Aktive mikwo a"}
        >
          {micOn ? <Mic size={22} /> : <MicOff size={22} />}
        </button>
        <button
          className="call-btn end"
          onClick={() => void endCall()}
          aria-label="Fini apèl la"
          title="Fini apèl la"
        >
          <PhoneOff size={22} />
        </button>
      </div>
    </div>
  );
}

/** Attach the remote MediaStream into a host as a PLAYING <audio> element —
 *  the same treatment the consultation page gives video hosts, audio-only. */
function attachAudioToHost(host: HTMLElement | null, stream: MediaStream | null) {
  if (!host) return;
  host.innerHTML = "";
  if (!stream) return;
  const el = document.createElement("audio");
  el.autoplay = true;
  el.srcObject = stream;
  el.style.display = "none";
  host.appendChild(el);
}

export default function AssistCallPage() {
  return (
    <Suspense fallback={<Spinner label="N ap chaje apèl la..." />}>
      <AssistCallScreen />
    </Suspense>
  );
}
