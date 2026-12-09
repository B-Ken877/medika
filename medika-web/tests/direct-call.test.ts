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

  it("audio connects AUTOMATICALLY when the agent accepts — one token per session", () => {
    expect(assist).toContain('status?.status !== "connected"');
    expect(assist).toContain("autoAudioFor.current === sid || audioRef.current");
    expect(assist).toContain("void startAudio()");
    // The old manual join gate is gone: no "Konekte odyo a" button anywhere.
    expect(assist).not.toContain("Konekte odyo a");
  });

  it("the remote stream is actually attached and playable (bug fixed)", () => {
    expect(assist).toContain("session.attachRemote(remoteAudioRef.current)");
    expect(assist).toContain("<audio ref={remoteAudioRef} autoPlay playsInline");
    expect(assist).toContain("onAutoplayBlocked: () => setAudioBlocked(true)");
    // smallest autoplay recovery, never a form
    expect(assist).toContain("Koute apèl la");
    expect(read("../lib/call/assist-audio.ts")).toContain("async resumeRemoteAudio()");
  });

  it("microphone permission is probed at call entry with honest recovery", () => {
    expect(assist).toContain("getUserMedia({ audio: true })");
    expect(assist).toContain("NotAllowedError");
    expect(assist).toContain("Mikro pa otorize");
    expect(assist).toContain("Eseye ankò");
  });

  it("connected state exposes the required controls: mic, end call, duration", () => {
    expect(assist).toContain("Fèmi mikro");
    expect(assist).toContain("Finis apèl la");
    expect(assist).toContain("call-timer");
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

  it("audio resources are released on wrap-up, cancel and unmount", () => {
    expect(assist).toContain("audioRef.current?.disconnect()");
    expect(assist.match(/audioRef\.current\?\.disconnect\(\)/g)?.length).toBeGreaterThanOrEqual(3);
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

  it("the call screen is ZEGO's ACTUAL UIKit Prebuilt UI (not a replica)", () => {
    const prebuilt = read("../lib/call/assist-prebuilt.ts");
    expect(prebuilt).toContain('@zegocloud/zego-uikit-prebuilt');
    expect(prebuilt).toContain("joinRoom");
    expect(prebuilt).toContain("showPreJoinView: false");
    // Leaving via Zego's own hang-up ends the SERVER session — never a silent leave.
    expect(prebuilt).toContain("onLeaveRoom");
    const page = assist;
    expect(page).toContain("zego-call-host");
    expect(page).toContain("prebuiltHostRef");
    expect(page).toContain("AssistPrebuiltSession");
    // Fallback stays: without a kitToken the express bridge still works.
    expect(page).toContain("AssistAudioSession");
    const endpoints = read("../lib/api/endpoints.ts");
    expect(endpoints).toContain("kitToken?: string");
    const zego = read("../../src/zego.js");
    expect(zego).toContain("zegoKitGrant");
    const route = read("../../src/routes/assist.js");
    expect(route).toContain("zegoKitGrant(grant)");
  });
});
