/**
 * Agent console redesign (design-only, brief #17) — contract guards.
 *
 * The agent dashboard was redesigned into a CRM-grade console (status
 * toolbar, KPI strip, two-column work area). These guards pin the two
 * invariants that must survive ANY future restyle:
 *
 * 1. FUNCTIONALITY: every handler, label and conditional of the original
 *    dashboard still exists in the page — the redesign must never drop an
 *    action (shift/presence/offer/callback/session) or its Creole string.
 * 2. RESPONSIVENESS: the console CSS is fluid — no fixed container widths,
 *    and the mobile/​desktop breakpoints are present.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const page = read("../app/app/agent/page.tsx");
const css = read("../app/globals.css");

describe("agent console redesign keeps all functionality", () => {
  it("keeps every shift/presence action and its handler", () => {
    expect(page).toContain("agentShiftStart");
    expect(page).toContain("agentShiftEnd");
    expect(page).toContain("agentBreakStart");
    expect(page).toContain("agentBreakEnd");
    expect(page).toContain("agentPresence(token, \"available\")");
    expect(page).toContain(">Kòmanse vakt</button>");
    expect(page).toContain(">Vin dispo</button>");
    expect(page).toContain(">Pran repo</button>");
    expect(page).toContain(">Soti repo — vin dispo</button>");
    expect(page).toContain(">Fini vakt</button>");
    expect(page).toContain("Kòmanse vakt ou anvan ou vin dispo pou resevwa apèl.");
  });

  it("keeps the offer queue: accept/decline with the original strings", () => {
    // ONE CLICK, STRAIGHT TO THE CALL: accept navigates to the session page,
    // which auto-joins the audio — no "return to session" hop, no second
    // "start call" press.
    expect(page).toContain("agentAcceptOffer(token, assignmentId)");
    expect(page).toContain("router.push(`/app/agent/session/${res.sessionId}`)");
    expect(page).toContain("agentDeclineOffer(token, o.assignmentId)");
    expect(page).toContain(">Aksepte</button>");
    expect(page).toContain(">Refize</button>");
    expect(page).toContain("Pasyan ap tann");
    expect(page).toContain('o.language === "fr" ? "Franse" : "Kreyòl"');
    expect(page).toContain("o.reason.slice(0, 80)");
    expect(page).toContain("Pa gen demann adrese ou kounye a.");
    expect(page).toContain("nan keu");
  });

  it("keeps callbacks, active-session CTA and today's metrics", () => {
    expect(page).toContain('href="/app/agent/callbacks">Jere →</Link>');
    expect(page).toContain("Pa gen callback an tann.");
    expect(page).toContain("callbacksPending.slice(0, 4)");
    expect(page).toContain("nimewo poko verifye");
    expect(page).toContain("`/app/agent/session/${activeSession.sessionId}`");
    expect(page).toContain("Retounen nan sesyon an →");
    expect(page).toContain("dash?.today.callsHandled ?? 0");
    expect(page).toContain("dash?.today.consultRequests ?? 0");
    expect(page).toContain("dash?.today.unresolved ?? 0");
    expect(page).toContain("Sesyon fini");
    expect(page).toContain("Demann konsiltasyon");
    expect(page).toContain("Pa rezoud");
  });

  it("keeps the live machinery: heartbeat, 15s poll, WS refresh, error paths", () => {
    expect(page).toContain("agentHeartbeat(token).catch(() => {})");
    expect(page).toContain("15_000");
    expect(page).toContain('type.startsWith("agent:") || type === "assist:connected"');
    expect(page).toContain('Kont ou pa gen aksè a espas ajan an.');
    expect(page).toContain("PRESENCE_LABEL");
  });
});

describe("agent console redesign stays responsive", () => {
  it("console CSS is fluid: breakpoints present, no fixed container widths", () => {
    // The two work-area breakpoints (stack → two-column → back).
    expect(css).toContain("@media (min-width: 900px) {\n  .agent-workspace .workspace-grid { grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr)");
    expect(css).toContain("@media (max-width: 640px) {\n  .agent-statusbar");
    // No pixel-fixed container widths in the console block (fluid by design —
    // max-width on the shell is the one allowed constraint).
    const consoleBlock = css.slice(css.indexOf(".agent-console {"));
    expect(consoleBlock).not.toMatch(/(?<![-a-z])width:\s*\d{3,}px/);
    expect(consoleBlock).toContain("minmax(0");
  });
});
