/**
 * Contract tests for the "New consultation" entry — AGENT-ONLY (issue #156).
 *
 * The two-option sheet (agent vs "Kontinye manyèlman") is RETIRED: the human
 * Medika agent is the only way to start a consultation. What remains true —
 * and is pinned here:
 *
 *  1. The CTA is a real BUTTON with the kept iOS press feedback (.scs-cta);
 *     one tap performs the ZERO-INPUT assistance request and lands on
 *     /app/assist — no form, no sheet, no manual alternative.
 *  2. A refused request surfaces the server's honest message inline.
 *  3. Every scs-* theme rule stays scoped under .app-shell (issue #99).
 *  4. The call screen's waiting copy still acknowledges a CALL_CENTER
 *     consultation ("calling the call-center agent"), never "waiting for a
 *     doctor".
 *
 * medika-web has no jsdom/React Testing Library, so behavior is verified via
 * source-contract guards (repo convention).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");

const chooserSource = read("../components/consultation/StartConsultation.tsx");
const endpointsSource = read("../lib/api/endpoints.ts");
const callPageSource = read("../app/app/consultations/[id]/call/page.tsx");
const themeSource = read("../app/patient-theme.css");
const globalsSource = read("../app/globals.css");

describe("new consultation entry — agent-only single action (issue #156)", () => {
  it("the CTA is a real <button>, not a link, with iOS press feedback", () => {
    expect(chooserSource).toContain('className="btn btn-primary scs-cta"');
    expect(chooserSource).toContain("Kòmanse yon konsiltasyon");
    expect(themeSource).toContain(".app-shell .scs-cta:active");
  });

  it("the request requires ZERO patient input — no form fields anywhere", () => {
    expect(chooserSource).not.toMatch(/<input\b/);
    expect(chooserSource).not.toMatch(/<textarea\b/);
    expect(chooserSource).not.toMatch(/<select\b/);
  });

  it("opens an ASSISTANCE SESSION — never a consultation", () => {
    // The call-center consultation endpoint is GONE (owner fix: hanging up
    // must leave NO phantom consultation behind). An assistance session is
    // requested instead; the consultation is created for the member only
    // after the backend payment controls pass (issue #151/#156).
    expect(endpointsSource).not.toContain('"/api/consultations/call-center"');
    expect(endpointsSource).not.toContain("createCallCenterConsultation");
    expect(endpointsSource).toContain('"/api/assist/requests"');
    expect(chooserSource).toContain("requestAssistance(token");
    // The caller lands on the assist screen: waiting → connected.
    expect(chooserSource).toContain('"/app/assist"');
    expect(chooserSource).not.toContain("/call?mode=voice");
  });

  it("a refused assistance request surfaces the server's message — never a dead end", () => {
    expect(chooserSource).toMatch(/setError\(err instanceof Error \? err\.message/);
  });

  it("every scs-* rule stays scoped under .app-shell (issue #99 governance)", () => {
    const lines = themeSource
      .split("\n")
      .map((line) => line.trim());
    // The scoped styles exist…
    const scoped = lines.filter((line) => /^\.app-shell \.scs-/.test(line));
    expect(scoped.length).toBeGreaterThan(20);
    // …and no selector line ever opens with a bare .scs- class (a line that
    // starts with .scs- is by definition unscoped).
    const unscoped = lines.filter((line) => /^\.scs-/.test(line));
    expect(unscoped).toEqual([]);
  });

  it("the call screen waits for the AGENT on CALL_CENTER consultations", () => {
    expect(callPageSource).toContain('"N ap rele ajant sant apèl la…"');
    expect(callPageSource).toContain('c.channel === "CALL_CENTER"');
    // The doctor-wait copy stays for regular consultations.
    expect(callPageSource).toContain('"N ap tann doktè a konekte…"');
  });
});
