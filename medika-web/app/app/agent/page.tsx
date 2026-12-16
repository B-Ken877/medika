"use client";

/**
 * Agent dashboard (brief #17) — the first screen after agent login answers:
 * Am I working? Am I available? How many patients are waiting? Callbacks due?
 * Am I handling someone? What did I complete today? When does my shift end?
 *
 * Live: WS agent:offer + agent:session-update make the queue instant; a 15s
 * poll + heartbeat keeps presence honest even if the socket drops. Metrics
 * come from /api/agent/dashboard — server-persisted records only.
 *
 * Design (redesign only — ZERO functional change): a contact-center console
 * in the Zendesk/Salesforce idiom — an agent status toolbar up top, a KPI
 * strip, then a two-column work area (offer queue left, callbacks/active
 * session right). Every string, handler, condition and aria label from the
 * original page is preserved verbatim.
 */
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useAuth } from "@/lib/auth/context";
import { useSocket } from "@/lib/ws/socket-context";
import { ApiError } from "@/lib/api/client";
import { AgentPushPrompt } from "@/components/notifications/AgentPushPrompt";
import {
  agentDashboard, agentHeartbeat, agentPresence, agentShiftStart, agentShiftEnd,
  agentBreakStart, agentBreakEnd, agentAcceptOffer, agentDeclineOffer,
  type AgentDashboard,
} from "@/lib/api/endpoints";

const PRESENCE_LABEL: Record<string, string> = {
  available: "Dispo",
  busy: "Sou yon sesyon",
  on_break: "Nan repo",
  offline: "Pa pre",
  wrapping_up: "Ap ranje dosye",
  technical_issue: "Pwoblèm teknik",
};

export default function AgentHomePage() {
  const { token, user } = useAuth();
  const { socket } = useSocket();
  const router = useRouter();
  const [dash, setDash] = useState<AgentDashboard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (!token) return;
    try { setDash(await agentDashboard(token)); setError(null); }
    catch (err) {
      if (err instanceof ApiError && err.status === 403) setError("Kont ou pa gen aksè a espas ajan an.");
      else if (err instanceof ApiError && err.status !== 401) setError(err.message);
    }
  }, [token]);

  useEffect(() => { void refresh(); }, [refresh]);

  // Heartbeat + poll — a disconnected browser never stays falsely available
  // (server drops stale heartbeats to offline; brief #5).
  useEffect(() => {
    if (!token) return;
    const hb = setInterval(() => { void agentHeartbeat(token).catch(() => {}); }, 15_000);
    const poll = setInterval(() => void refresh(), 15_000);
    return () => { clearInterval(hb); clearInterval(poll); };
  }, [token, refresh]);

  useEffect(() => {
    if (!socket) return;
    return socket.onEvent((event: { type?: string; sessionId?: string }) => {
      const type = (event as { type?: string }).type;
      if (type && (type.startsWith("agent:") || type === "assist:connected")) void refresh();
    });
  }, [socket, refresh]);

  const act = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true); setError(null);
    try { await fn(); await refresh(); }
    catch (err) { setError(err instanceof ApiError ? err.message : "Aksyon pa reyisi."); }
    finally { setBusy(false); }
  };

  /** ONE CLICK, STRAIGHT TO THE CALL (owner decision): Accepting an offer
   *  navigates DIRECTLY to the session screen, which auto-joins the audio —
   *  there is no "return to session" hop and no second "start call" press. */
  const acceptOffer = async (assignmentId: string) => {
    if (busy || !token) return;
    setBusy(true); setError(null);
    try {
      const res = await agentAcceptOffer(token, assignmentId);
      router.push(`/app/agent/session/${res.sessionId}`);
    } catch (err) { setError(err instanceof ApiError ? err.message : "Aksyon pa reyisi."); }
    finally { setBusy(false); }
  };

  if (!token) {
    return <main className="page"><section className="panel"><p>Ouvri sesyon ou pou ou ka kòmanse vakt ou.</p></section></main>;
  }
  if (user && !["agent", "agent_supervisor", "admin"].includes(user.role)) {
    return <main className="page"><section className="panel"><p>Espas sa a se pou ajan Medika yo.</p></section></main>;
  }

  const presence = dash?.presence ?? "offline";
  const shiftActive = dash?.shift && ["active", "on_break"].includes(dash.shift.status);
  const agentInitials = (user?.name ?? "Ajan")
    .split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? "").join("") || "A";
  const scheduledEnd = dash?.shift?.scheduledEnd
    ? new Date(dash.shift.scheduledEnd).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })
    : null;
  const offers = dash?.offers ?? [];
  const callbacksPending = dash?.callbacksPending ?? [];
  const activeSession = dash?.activeSession ?? null;
  const queueWaiting = dash?.queueWaiting ?? 0;

  return (
    <main className="page agent-console">
      <header className="page-head">
        <h1>Espas Ajan</h1>
        <p className="muted">Kontak sant Medika — ede pasyan yo jwenn swen.</p>
      </header>

      {error && <div className="banner banner-error" role="alert">{error}</div>}
      {!shiftActive && !dash?.shift && (
        <div className="banner" role="status">
          Kòmanse vakt ou anvan ou vin dispo pou resevwa apèl.
        </div>
      )}
      {/* Push enrollment for agents (owner request): in-app notifications
          work, but push never fired for agents because their browser never
          completed enrollment (no push_subscriptions row → every push
          suppressed as no_subscriptions). This card is the permanent,
          explicit one-tap fix on their home screen. */}
      <AgentPushPrompt />

      {/* A. Agent status — the console toolbar: identity, presence, shift,
          and every shift/presence action in one bar. */}
      <section className="console-card agent-statusbar" aria-labelledby="st">
        <div className="statusbar-identity">
          <span className="statusbar-avatar" aria-hidden="true">{agentInitials}</span>
          <div className="statusbar-id-text">
            <h2 id="st">Estati mwen</h2>
            <div className="statusbar-chips">
              <span className={`presence-pill ${presence === "available" ? "ok" : presence === "busy" ? "warn" : ""}`}>
                <span className="presence-dot" aria-hidden="true" />
                {PRESENCE_LABEL[presence] ?? presence}
              </span>
              {dash?.shift && (
                <span className="shift-chip">
                  Vakt: {dash.shift.status}
                  {scheduledEnd ? <> · Serede fini: {scheduledEnd}</> : null}
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="btn-row statusbar-actions">
          {!dash?.shift && <button className="btn btn-primary" disabled={busy} onClick={() => act(() => agentShiftStart(token))}>Kòmanse vakt</button>}
          {dash?.shift && presence === "offline" && <button className="btn btn-primary" disabled={busy} onClick={() => act(() => agentPresence(token, "available"))}>Vin dispo</button>}
          {dash?.shift && presence === "available" && <button className="btn" disabled={busy} onClick={() => act(() => agentBreakStart(token))}>Pran repo</button>}
          {dash?.shift && presence === "on_break" && <button className="btn btn-primary" disabled={busy} onClick={() => act(() => agentBreakEnd(token))}>Soti repo — vin dispo</button>}
          {dash?.shift && <button className="btn btn-danger" disabled={busy} onClick={() => act(() => agentShiftEnd(token))}>Fini vakt</button>}
        </div>
      </section>

      {/* E. Today's activity — Salesforce-style KPI strip (moved up: it is
          the answer to "how is my day going" at a glance). Persisted metrics
          only, same numbers as before. */}
      <section className="console-card kpi-section" aria-labelledby="today">
        <div className="panel-head console-head kpi-head"><h2 id="today">Jodi a</h2></div>
        <div className="stat-grid">
          <div className="stat-card"><span className="stat-value">{dash?.today.callsHandled ?? 0}</span><span className="stat-label">Sesyon fini</span></div>
          <div className="stat-card"><span className="stat-value">{dash?.today.consultRequests ?? 0}</span><span className="stat-label">Demann konsiltasyon</span></div>
          <div className="stat-card stat-card-warn"><span className="stat-value">{dash?.today.unresolved ?? 0}</span><span className="stat-label">Pa rezoud</span></div>
        </div>
      </section>

      <div className="agent-workspace">
        <div className="workspace-grid">
          {/* B. Incoming queue — targeted offers (never broadcast). The
              PRIMARY work surface: wide column, card rows, one-tap actions. */}
          <section className="console-card zone-a" aria-labelledby="q">
            <div className="panel-head console-head">
              <h2 id="q">Demann k ap vini</h2>
              <span className={`queue-count ${queueWaiting > 0 ? "live" : ""}`}>{queueWaiting} nan keu</span>
            </div>
            {offers.length === 0 ? (
              <div className="empty-state">
                <span className="empty-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16zM8.5 11a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zm7 0a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM12 17.5c2.03 0 3.8-1.11 4.75-2.75l-1.5-.87A3.75 3.75 0 0 1 12 15.75a3.75 3.75 0 0 1-3.25-1.87l-1.5.87A5.25 5.25 0 0 0 12 17.5z" /></svg>
                </span>
                <p className="muted">Pa gen demann adrese ou kounye a.</p>
              </div>
            ) : (
              <ul className="stack offer-list">
                {dash!.offers.map((o) => (
                  <li key={o.assignmentId} className="offer-row">
                    <div className="offer-info">
                      <p className="offer-title"><strong>Pasyan ap tann</strong> · Lang: {o.language === "fr" ? "Franse" : "Kreyòl"}</p>
                      <p className="muted offer-meta">
                        Ki lè: {new Date(o.offeredAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}
                        {o.reason ? <> · {o.reason.slice(0, 80)}</> : null}
                      </p>
                    </div>
                    <div className="btn-row">
                      <button className="btn btn-primary" disabled={busy} onClick={() => acceptOffer(o.assignmentId)}>Aksepte</button>
                      <button className="btn" disabled={busy} onClick={() => act(() => agentDeclineOffer(token, o.assignmentId))}>Refize</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <div className="zone-b-stack">
            {/* D. Active session — the resume CTA, visually elevated: when you
                are handling someone, this is the most important link on the page. */}
            {activeSession && (
              <section className="console-card zone-session" aria-labelledby="act">
                <div className="panel-head console-head"><h2 id="act">Sesyon aktif</h2></div>
                <Link className="btn btn-primary session-cta" href={`/app/agent/session/${activeSession.sessionId}`}>
                  Retounen nan sesyon an →
                </Link>
              </section>
            )}

            {/* C. Pending callbacks */}
            <section className="console-card zone-c" aria-labelledby="cb">
              <div className="panel-head console-head">
                <h2 id="cb">Callbacks</h2>
                <Link className="link manage-link" href="/app/agent/callbacks">Jere →</Link>
              </div>
              {callbacksPending.length === 0 ? (
                <div className="empty-state">
                  <span className="empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M6.62 10.79a15.05 15.05 0 0 0 6.59 6.59l2.2-2.2a1 1 0 0 1 1.01-.24c1.12.37 2.33.57 3.58.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.46.57 3.58a1 1 0 0 1-.25 1.01l-2.2 2.2z" /></svg>
                  </span>
                  <p className="muted">Pa gen callback an tann.</p>
                </div>
              ) : (
                <ul className="stack callback-list">
                  {dash!.callbacksPending.slice(0, 4).map((c) => (
                    <li key={c.callbackId} className="callback-row">
                      <span className="callback-name">{c.patientName}</span>
                      <span className="muted callback-meta">
                        {c.phoneNumber}{c.phoneVerified ? "" : " · nimewo poko verifye"} · {c.status}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      </div>
    </main>
  );
}
