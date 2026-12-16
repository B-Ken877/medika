/**
 * Contract tests — the patient assist screen is a DIRECT in-app call
 * experience: arriving IS the request, the screen IS the call. No phone
 * number and no callback form in the normal entry experience; audio connects
 * automatically when the agent accepts; callback is only a collapsed
 * secondary fallback; audio resources are released on teardown.
 *
 * medika-web has no jsdom/RTL; behavior is verified via source-contract
 * guards (repo convention — see tests/agent-only-entry.test.ts).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");

describe("assist screen is a direct in-app call (no callback-first)", () => {
  const assist = read("../app/app/assist/page.tsx");

  it("arriving on the page IS the request — auto-request on mount, not behind a button", () => {
    expect(assist).toContain("autoRequested.current = true");
    expect(assist).toContain("requestAssistance(token, doctorParam ? { preferredDoctorId: doctorParam } : undefined)");
    // The old manual queue-entry button is gone.
    expect(assist).not.toContain("Mande yon ajan kounye a");
  });

  it("the call screen opens AUTOMATICALLY when the agent accepts — one navigation per session", () => {
    expect(assist).toContain('status?.status !== "connected"');
    expect(assist).toContain("navigatedFor.current === sid");
    expect(assist).toContain('router.push("/app/assist/call")');
    // The old manual join gate is gone: no "Konekte odyo a" button anywhere.
    expect(assist).not.toContain("Konekte odyo a");
  });

  it("the full-screen call page owns the remote stream (express engine, hidden audio host)", () => {
    const callPage = read("../app/app/assist/call/page.tsx");
    expect(callPage).toContain("attachAudioToHost(remoteAudioRef.current, stream)");
    expect(callPage).toContain("el.autoplay = true");
    expect(callPage).toContain("session.noteConnected()");
    // Queue page keeps the mic probe (permission prompt fires while queued).
    expect(assist).toContain("getUserMedia({ audio: true })");
    expect(assist).toContain("NotAllowedError");
  });

  it("microphone permission is probed at call entry with honest recovery", () => {
    expect(assist).toContain("Mikro pa otorize");
    expect(assist).toContain("Eseye ankò");
  });

  it("connected state exposes the required controls: mic, end call, duration", () => {
    const callPage = read("../app/app/assist/call/page.tsx");
    expect(callPage).toContain("Aktive mikwo a");
    expect(callPage).toContain("Fini apèl la");
    expect(callPage).toContain('setInterval(() => setSeconds((s) => s + 1), 1_000)');
  });

  it("callback is a SECONDARY collapsed fallback — never the default entry", () => {
    // Only shown while waiting/connecting, collapsed behind <details>.
    expect(assist).toContain("<details className=\"callback-fallback\"");
    expect(assist).toContain('st === "waiting" || st === "connecting"');
    // The phone form exists exactly once, inside the collapsed fallback —
    // an already-registered callback shows status, never a form.
    expect(assist.match(/Nimewo pou n rele w/g)?.length).toBe(1);
    expect(assist.indexOf('<details className="callback-fallback"'))
      .toBeLessThan(assist.indexOf("Nimewo pou n rele w"));
  });

  it("audio resources are released on hang-up, wrap-up and unmount (call page)", () => {
    const callPage = read("../app/app/assist/call/page.tsx");
    expect(callPage).toContain("void zg.disconnect()");
    expect(callPage).toContain("endAssistCall(token!, sessionIdRef.current!)");
    // Unmount teardown: the engine never leaks mid-navigation.
    expect(callPage).toMatch(/useEffect\(\(\) => \(\) => \{/);
  });

  it("preserved contract: WS updates + polling fallback + ?doctor= preference", () => {
    expect(assist).toContain("useSearchParams");
    expect(assist).toContain("preferredDoctorId: doctorParam");
    expect(assist).toContain('startsWith("assist:")');
    expect(assist).toContain("8_000");
    expect(assist).toContain("Anile demann lan");
  });

  it("wrap-up is recoverable: a fresh consultation starts a NEW session", () => {
    // The ended-call screen offers an explicit way forward — and the backend
    // completes the wrap_up session instead of returning it (direct-call fix).
    expect(assist).toContain("Kòmanse yon nouvo konsiltasyon");
    expect(assist).toContain("startNewRequest");
    const lifecycle = read("../../src/agent-lifecycle.js");
    expect(lifecycle).toContain("existing.status === 'wrap_up'");
    expect(lifecycle).toContain("outcome: 'patient_disconnected'");
  });

  it("the call screen is the SAME proven engine + UI as the doctor↔patient consultation call (owner request)", () => {
    // The full-screen call page rides the express-engine ZegoCallSession —
    // the exact machinery /app/consultations/[id]/call uses — with the same
    // token shape (url, participantIdentity, tokenTtlSeconds). The UIKit
    // Prebuilt kitToken experiment is RETIRED.
    const callPage = read("../app/app/assist/call/page.tsx");
    expect(callPage).toContain('from "@/lib/call/zego-session"');
    expect(callPage).toContain("new ZegoCallSession()");
    expect(callPage).toContain('"voice"');
    expect(callPage).toContain("call-shell");
    expect(callPage).toContain("getAssistCallToken(token, sessionId)");
    expect(callPage).toContain("endAssistCall(token!, sessionIdRef.current!)");
    // The queue page navigates to the full-screen call the moment the agent
    // accepts — exactly ONE navigation per session.
    expect(assist).toContain('router.push("/app/assist/call")');
    expect(assist).toContain("navigatedFor.current === sid");
    // The retired machinery is gone for good: no UIKit, no kitToken.
    expect(read("../lib/api/endpoints.ts")).not.toContain("kitToken?: string");
    const zego = read("../../src/zego.js");
    expect(zego).not.toContain("function zegoKitGrant");
    const route = read("../../src/routes/assist.js");
    expect(route).toContain("url: cfg.zegoCloudServerUrl");
    expect(route).toContain("participantIdentity: req.user.id");
  });
});
