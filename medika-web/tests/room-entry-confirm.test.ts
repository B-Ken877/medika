import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * THE ASSIST CALL RIDES THE PROVEN CONSULTATION ENGINE (owner request).
 *
 * Production history: the patient audio join failed for weeks ("Antre nan
 * chanm apèl la echwe") on the UIKit-Prebuilt kitToken path while the
 * doctor↔patient consultation call — the express-engine ZegoCallSession on
 * the same ZEGO app — worked. The owner directed: copy the consultation
 * calling system into the patient↔agent flow. These guards pin that copy:
 *
 *   1. The patient call screen is a full-screen .call-shell page driven by
 *      ZegoCallSession with the SAME token shape as /api/call/token.
 *   2. The agent side rides the SAME engine but stays EMBEDDED in the
 *      workspace panel — never a full-screen takeover.
 *   3. The UIKit-Prebuilt machinery (kitToken, joinRoom, AssistPrebuilt)
 *      is retired and cannot silently come back.
 */

const webRoot = join(__dirname, "..");
const read = (rel: string) => readFileSync(join(webRoot, rel), "utf8");

const assist = read("app/app/assist/page.tsx");
const assistCall = read("app/app/assist/call/page.tsx");
const agentSession = read("app/app/agent/session/[id]/page.tsx");

describe("the assist call IS the consultation call (engine + screens)", () => {
  it("patient: full-screen call page rides the express-engine ZegoCallSession", () => {
    expect(assistCall).toContain('from "@/lib/call/zego-session"');
    expect(assistCall).toContain("new ZegoCallSession()");
    expect(assistCall).toContain('className="call-shell"');
    // Voice-only: camera never requested.
    expect(assistCall).toContain('"voice"');
    expect(assistCall).not.toContain('"video"');
    // The phases state machine drives the screen (same as consultations).
    expect(assistCall).toContain("reduceCallState");
    expect(assistCall).toContain("INITIAL_CALL_STATE");
  });

  it("patient: the token endpoint contract matches /api/call/token (url, identity, ttl)", () => {
    expect(assistCall).toContain("getAssistCallToken(token, sessionId)");
    expect(assistCall).toContain("onTokenWillExpire");
    const route = readFileSync(join(webRoot, "../src/routes/assist.js"), "utf8");
    expect(route).toContain("url: cfg.zegoCloudServerUrl");
    expect(route).toContain("participantIdentity: req.user.id");
    expect(route).toContain("tokenTtlSeconds: 3600");
    expect(route).not.toContain("zegoKitGrant(grant)");
  });

  it("patient: the queue page hands off to the full-screen call — ONE navigation per session", () => {
    expect(assist).toContain('router.push("/app/assist/call")');
    expect(assist).toContain("navigatedFor.current === sid");
    // The queue page no longer owns a call engine at all.
    expect(assist).not.toContain('from "@/lib/call/zego-session"');
    expect(assist).not.toContain("zego-call-host");
  });

  it("agent: the SAME engine, EMBEDDED in the workspace panel — never full screen", () => {
    expect(agentSession).toContain('from "@/lib/call/zego-session"');
    expect(agentSession).toContain("new ZegoCallSession()");
    expect(agentSession).toContain("agentCallStart(token, sessionId)");
    // Embedded: the panel markup, NOT a .call-shell takeover.
    expect(agentSession).not.toContain('className="call-shell"');
    expect(agentSession).not.toContain("zego-call-host");
    // Remote audio rides a hidden host inside the panel.
    expect(agentSession).toContain("remoteAudioHostRef");
    expect(agentSession).toContain("attachAudioToHost");
  });

  it("the UIKit-Prebuilt experiment is fully retired", () => {
    expect(read("lib/api/endpoints.ts")).not.toContain("kitToken?: string");
    expect(readFileSync(join(webRoot, "../src/zego.js"), "utf8")).not.toContain("function zegoKitGrant");
    expect(readFileSync(join(webRoot, "../src/routes/agent.js"), "utf8")).not.toContain("zegoKitGrant(grant)");
    expect(agentSession).not.toContain('from "@/lib/call/assist-prebuilt"');
    expect(assist).not.toContain('from "@/lib/call/assist-prebuilt"');
    expect(assistCall).not.toContain("uikit-prebuilt");
  });

  it("room entry is CONFIRMED by the engine — never assumed", () => {
    // The phases machine flips to active ONLY on real remote media
    // (onRemoteStream + noteConnected), and failures surface honestly.
    expect(assistCall).toContain("session.noteConnected()");
    expect(assistCall).toContain('dispatch({ type: "connect-failed", kind })');
    expect(assistCall).toContain("onUnexpectedDisconnect");
    expect(assistCall).toContain("onReconnecting");
    // A REAL retry rebuilds the session with a fresh token.
    expect(assistCall).toContain("retry-requested");
    expect(assistCall).toContain("setAttempt((a) => a + 1)");
  });

  it("waiting for the agent is calm — never a red error (issue #56 parity)", () => {
    expect(assistCall).toContain("waiting-for-eligibility");
    expect(assistCall).toContain("MAX_WAIT_ATTEMPTS");
    expect(assistCall).toContain("terminal-status");
    // Neutral waiting copy, not the old generic failure line.
    expect(assistCall).not.toContain('setStatusText("Antre nan chanm apèl la echwe");');
    expect(assistCall).not.toContain('setError("Antre nan chanm apèl la echwe');
  });

  it("hang-up ends the SERVER session too — never a silent leave", () => {
    expect(assistCall).toContain("endAssistCall(token!, sessionIdRef.current!)");
    expect(assistCall).toContain("void zg.disconnect()");
    expect(agentSession).toContain("agentCallEnd(token, sessionId, failureReason)");
  });
});
