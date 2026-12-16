"use client";

/**
 * AgentPushPrompt — the contact-center push enrollment card (owner request:
 * "push notifications do not work for the agent").
 *
 * Diagnosis: the pipeline (emit → outbox → dispatcher → web-push) is
 * role-agnostic and healthy, but an agent's browser frequently never
 * COMPLETES enrollment — the first-login bootstrap asks camera+mic+push in
 * one gesture (Chrome often swallows the stacked prompts), the login page's
 * ask races the service-worker registration, and once
 * `medika_perm_bootstrap_<id>` is set the fallback card never shows again.
 * Result: no push_subscriptions row → every push is suppressed
 * (`no_subscriptions`) while in-app notifications keep working — exactly
 * what the owner observed.
 *
 * This card gives agents a PERMANENT, explicit one-tap enrollment on their
 * dashboard (their working home screen). It renders only when the browser
 * could subscribe but hasn't, disappears permanently once enabled, and
 * reuses lib/push's enablePush() — no new API surface.
 */
import { useEffect, useState } from "react";
import { BellRing, X } from "lucide-react";
import { useAuth } from "@/lib/auth/context";
import { enablePush, probePushSupport, hasPushSubscription, type PushSupport } from "@/lib/push";

const SUPPORT_COPY: Partial<Record<PushSupport, string>> = {
  denied: "Notifikasyon yo bloke nan paramèt navigatè a — louvri paramèt paj la (🔒 nan bar adres la) epi pèmèt notifikasyon pou Medika.",
  "insecure-context": "Notifikasyon push bezwen yon koneksyon sekirize (HTTPS).",
  "no-service-worker": "Sèvis travay la pa disponib sou aparèy sa a.",
  "no-push-manager": "Navigatè a pa sipòte push.",
  "unsupported-browser": "Navigatè sa a pa sipòte notifikasyon push.",
  "server-disabled": "Sèvis push la pa konfigure kounye a.",
  "server-unreachable": "Nou pa t kapab tache ak sèvis notifikasyon yo. Verifye koneksyon ou, epi eseye ankò.",
  "registration-failed": "Sèvè a pa t aksepte enskripsyon an. Eseye ankò.",
};

/** sessionStorage flag — the card can be dismissed for this tab session but
 *  returns on the next shift (enrollment stays discoverable). */
const DISMISS_KEY = "medika.agent_push_prompt_dismissed";

export function AgentPushPrompt() {
  const { token } = useAuth();
  const [state, setState] = useState<"checking" | "offer" | "enabled" | "denied" | "error">("checking");
  const [errorCopy, setErrorCopy] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try { setDismissed(sessionStorage.getItem(DISMISS_KEY) === "1"); } catch { /* blocked storage */ }
      const support = probePushSupport();
      if (support === "denied") { if (!cancelled) setState("denied"); return; }
      if (support !== "supported") {
        if (!cancelled) { setErrorCopy(SUPPORT_COPY[support] ?? null); setState("error"); }
        return;
      }
      const subbed = await hasPushSubscription();
      if (cancelled) return;
      setState(subbed ? "enabled" : "offer");
    })().catch(() => { if (!cancelled) setState("error"); });
    return () => { cancelled = true; };
  }, []);

  const enable = async () => {
    if (!token || busy) return;
    setBusy(true);
    try {
      const res = await enablePush(token);
      if (res.enabled) setState("enabled");
      else {
        setErrorCopy(SUPPORT_COPY[res.support] ?? "Enskripsyon an pa reyisi — eseye ankò.");
        setState(res.support === "denied" ? "denied" : "error");
      }
    } finally { setBusy(false); }
  };

  const dismiss = () => {
    try { sessionStorage.setItem(DISMISS_KEY, "1"); } catch { /* blocked storage */ }
    setDismissed(true);
  };

  if (state === "checking" || state === "enabled" || dismissed) return null;

  if (state === "denied") {
    return (
      <div className="banner" role="status" style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
        <BellRing size={18} aria-hidden style={{ flex: "none", marginTop: 2 }} />
        <div>
          <strong>Push bloke</strong>
          <p className="muted small" style={{ margin: "4px 0 0" }}>
            {SUPPORT_COPY.denied} Apre sa, rekite paj sa a pou w aktive push la.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="banner" role="status" style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
      <BellRing size={18} aria-hidden style={{ flex: "none" }} />
      <div style={{ flex: 1, minWidth: 220 }}>
        <strong>Aktive notifikasyon push pou demann yo</strong>
        <p className="muted small" style={{ margin: "2px 0 0" }}>
          {errorCopy ?? "Pou w resevwa demann pasyan yo menm lè ou pa sou paj sa a, aktive push la sou aparèy sa a."}
        </p>
      </div>
      <button className="btn btn-primary btn-sm" onClick={enable} disabled={busy}>
        {busy ? "N ap aktive…" : "Aktive push"}
      </button>
      <button className="icon-btn" onClick={dismiss} aria-label="Fèmen alèt push la">
        <X size={16} aria-hidden />
      </button>
    </div>
  );
}
