"use client";

/**
 * Member-side status card for the Phase 1 MANUAL external MonCash payment
 * (issue #151 §7 + §11) — the agent initiates the transaction offline from
 * an approved device, the member authorizes privately on their own phone,
 * and Medika tracks the verification states here. Deliberately
 * NON-interactive: there is no PIN/OTP field anywhere — those are entered
 * only by the member on their own phone, inside MonCash itself.
 *
 * Honest states only (issue #151 §11): while verification is outstanding the
 * member is told the payment is being checked and the consultation is NOT
 * confirmed — never a premature "confirmed".
 */
import { ShieldCheck, X } from "lucide-react";
import type { MemberPaymentRequest } from "@/lib/api/endpoints";
import { specialtyLabel } from "@/lib/labels";

const STATUS_COPY: Record<string, { title: string; body: string; done?: boolean }> = {
  pending_external: {
    title: "Ajan an ap prepare peman MonCash lan",
    body: "Yon demann MonCash manyèl ap fèt pou ou ({amount}). Lè demann nan rive sou telefòn ou, antre KÒD SEKIRITE OU menm sou telefòn ou — AVAN w konfime peman an. Pa pataje kòd sa a ak pèsonn, menm ak ajan Medika a.",
  },
  pending_verification: {
    title: "Peman an ap tèd yon tès siplemantè",
    body: "Referans MonCash ou anrejistre. Nouvo sistèm nan konfime peman otomatik — demann sa a soti nan yon veyon pi ansyen epi yon ekip Medika ap verifye l. Konsiltasyon an poko konfime jouk verifikasyon an fini.",
  },
  verified: {
    title: "Peman an verifye!",
    body: "Verifikasyon an fini — ou poko bezwen antre kòd sekirite ou ankò. Ajan an ap finalize konsiltasyon ou kounye a.",
    done: true,
  },
  needs_review: {
    title: "Peman ou ap tèd yon verifikasyon siplemantè",
    body: "Yon ekip Medika ap verifye tranzaksyon an. Konsiltasyon an poko konfime — n ap fè w konnen le peman an klere.",
  },
  paid: {
    title: "Peman konfime!",
    body: "Konsiltasyon ou kreye — jwenn l nan tablodbò ou avèk konvèsasyon an ladan l. Ou poko bezwen antre kòd sekirite ou ankò.",
    done: true,
  },
};

export function MemberManualPaymentBanner({ request, onDismiss }: {
  request: MemberPaymentRequest;
  onDismiss?: () => void;
}) {
  const copy = STATUS_COPY[request.status];
  if (!copy) return null;
  return (
    <div className="payreq-overlay" role="presentation">
      <div className="payreq-modal" role="status" aria-label="Estati peman MonCash manyèl">
        <div className="payreq-brand">
          <span className="badge badge-green">MonCash — Medika</span>
          {onDismiss && (
            <button type="button" className="icon-btn" aria-label="Fèmen estati peman an" onClick={onDismiss}>
              <X size={18} aria-hidden />
            </button>
          )}
        </div>
        <div className="stack" role={copy.done ? "status" : undefined}>
          {copy.done && (
            <span className="payreq-check" aria-hidden>
              <ShieldCheck size={34} />
            </span>
          )}
          <h2 className="payreq-title">{copy.title}</h2>
          <p>
            {copy.body.replace("{amount}", `${request.amount} ${request.currency}`)}{" "}
            Konsiltasyon — {specialtyLabel(request.specialty)}
            {request.doctorName ? ` · ${request.doctorName}` : ""}.
          </p>
          <p className="tiny muted">
            {copy.done
              ? "Peman an fin trete — pa gen kòd pou w antre ankò."
              : "MonCash manyèl (Faz 1): ou antre kòd sekirite ou SOU TELEFÒN OU LI MENM — pèsonn pa ka mande l."}
          </p>
          {onDismiss && (
            <button className="btn btn-primary btn-block" onClick={onDismiss}>
              Fèmen
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
