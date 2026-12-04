/**
 * Contract tests — the human Medika agent is the ONLY consultation entry
 * point (issue #156).
 *
 * One patient action: create-or-retrieve the persistent assistance request
 * (idempotent POST /api/assist/requests) and open /app/assist. The
 * two-choice sheet (agent vs "Kontinye manyèlman") is retired; the
 * self-service wizard route is a server-side redirect that carries an
 * optional doctor PREFERENCE; no patient-facing surface links to it; the
 * manifest shortcut and every recovery link point to the assisted flow.
 *
 * medika-web has no jsdom/RTL; behavior is verified via source-contract
 * guards (repo convention).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");

describe("single agent-only entry component (issue #156)", () => {
  const chooser = read("../components/consultation/StartConsultation.tsx");

  it("one action: request assistance, then route straight to /app/assist", () => {
    expect(chooser).toContain("await requestAssistance(token");
    expect(chooser).toContain('router.push("/app/assist")');
    expect(chooser).toContain("Kòmanse yon konsiltasyon");
    // The CTA is a real <button> with the kept iOS press-feedback class.
    expect(chooser).toContain('className="btn btn-primary scs-cta"');
  });

  it("the two-choice sheet and the manual alternative are gone", () => {
    expect(chooser).not.toContain("Kontinye manyèlman");
    expect(chooser).not.toContain("/app/consult");
    expect(chooser).not.toContain("scs-sheet");
    expect(chooser).not.toContain("router.push(`/app/consult`)");
  });

  it("an optional doctor preference rides the same request (directory → agent)", () => {
    expect(chooser).toContain("preferredDoctorId");
    expect(chooser).toContain("useStartAgentAssistance");
  });

  it("errors are honest and inline — never a fake confirmation", () => {
    expect(chooser).toContain('role="alert"');
    expect(chooser).toContain("Sesyon ou ekspire");
  });

  it("the dashboard uses the single-entry component in both placements", () => {
    const dashboard = read("../components/consultation/PatientDashboard.tsx");
    expect(dashboard).toContain("<StartConsultation />");
    expect(dashboard).toContain("<StartConsultation compact />");
    expect(dashboard).not.toContain('href="/app/consult"');
  });
});

describe("no patient surface reaches the retired self-service wizard", () => {
  it("consultations history: Nouvo + empty state use the agent entry", () => {
    const list = read("../app/app/consultations/page.tsx");
    expect(list).toContain("<StartConsultation compact />");
    expect(list).toContain("!isDoctor ? <StartConsultation /> : undefined");
    expect(list).not.toContain('href="/app/consult"');
    // History itself is untouched.
    expect(list).toContain("/app/consultations");
  });

  it("consultations detail: refused/expired recovery points to the agent flow", () => {
    const detail = read("../app/app/consultations/[id]/page.tsx");
    expect(detail).not.toContain('href="/app/consult"');
    expect(detail.match(/href="\/app\/assist"/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("the retired /app/consult route is a server redirect carrying the doctor preference", () => {
    const retired = read("../app/app/consult/page.tsx");
    expect(retired).toContain("redirect(");
    expect(retired).toContain("/app/assist?doctor=");
    expect(retired).toContain("/app/assist");
    // No wizard remnants at all.
    expect(retired).not.toContain("useState");
    expect(retired).not.toContain("apiFetch");
  });

  it("PWA manifest shortcut opens the agent-assisted entry", () => {
    const manifest = read("../public/manifest.webmanifest");
    expect(manifest).toContain('"url": "/app/assist"');
    expect(manifest).toContain("Pale ak yon ajan Medika");
    expect(manifest).not.toContain('"/app/consult"');
  });

  it("AppShell keeps consultation history and adds no self-service route", () => {
    const shell = read("../components/layout/AppShell.tsx");
    expect(shell).toContain('href: "/app/consultations"');
    expect(shell).not.toContain("/app/consult\"");
  });

  it("the install banner no longer special-cases the retired page", () => {
    const bootstrap = read("../components/pwa/PwaBootstrap.tsx");
    expect(bootstrap).not.toContain("/\\/app\\/consult$/");
  });

  it("the assist screen auto-requests ONCE with the carried preference", () => {
    const assist = read("../app/app/assist/page.tsx");
    expect(assist).toContain("useSearchParams");
    expect(assist).toContain("preferredDoctorId: doctorParam");
    expect(assist).toContain("autoRequested");
  });
});

describe("agent workspace surfaces the patient's doctor preference (issue #156)", () => {
  const session = read("../app/app/agent/session/[id]/page.tsx");

  it("the preference is shown as a preference to revalidate — not a booking", () => {
    expect(session).toContain("detail.requestedDoctor");
    expect(session).toContain("PA yon rezervasyon");
    expect(session).toContain("Pasyan an te mande doktè:");
  });

  it("the agent can adopt the preference after their own revalidation", () => {
    expect(session).toContain("Chwazi doktè sa a apre verifikasyon");
    expect(session).toContain("agentSessionDoctor(token!, sessionId!, detail.requestedDoctor!.id)");
  });

  it("the endpoints contract exposes the preference on the session detail", () => {
    const endpoints = read("../lib/api/endpoints.ts");
    expect(endpoints).toContain("requestedDoctor:");
    expect(endpoints).toContain("verificationStatus");
    expect(endpoints).toContain("preferredDoctorId?: string");
  });
});
