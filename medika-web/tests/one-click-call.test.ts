import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * ONE CLICK, STRAIGHT TO THE CALL (owner decision, PR #167 + this hardening).
 *
 * The owner rejected every intermediate step on the call path:
 *   - Agent: Accept → the call screen opens by itself. No "return to
 *     session", no "begin the session", no "start call", no "connect audio".
 *   - Patient: Start consultation → mic permission is requested
 *     automatically while still queued → the call joins by itself.
 *
 * These guards pin the wiring so a future edit cannot silently reintroduce
 * a second press on the happy path.
 */

const webRoot = join(__dirname, "..");
const read = (rel: string) => readFileSync(join(webRoot, rel), "utf8");

const agentDashboard = read("app/app/agent/page.tsx");
const agentSession = read("app/app/agent/session/[id]/page.tsx");
const assist = read("app/app/assist/page.tsx");
const prebuilt = read("lib/call/assist-prebuilt.ts");

describe("one click, straight to the call", () => {
  describe("agent: Accept IS the call", () => {
    it("dashboard accept navigates straight to the session (no intermediate hop)", () => {
      expect(agentDashboard).toContain("agentAcceptOffer(token, assignmentId)");
      expect(agentDashboard).toContain("router.push(`/app/agent/session/${res.sessionId}`)");
    });

    it("session page auto-joins the audio the moment the session is active", () => {
      expect(agentSession).toContain("autoCallFor.current = st.sessionId;");
      expect(agentSession).toContain("void startCall();");
      // ONE attempt per session — never a retry loop.
      expect(agentSession).toContain("if (autoCallFor.current === st.sessionId) return;");
    });

    it("the happy path has NO 'start call' button: progress while the auto-join is in flight, retry only after a failure", () => {
      // The old zero-step label is gone for good…
      expect(agentSession).not.toContain("Kòmanse apèl la");
      // …the retry button exists but is gated behind a settled, failed attempt…
      expect(agentSession).toContain("Rekonekte apèl la");
      expect(agentSession).toContain("autoJoinPending || autoCallFor.current !== s.sessionId");
      // …and the pending state is cleared exactly once, in startCall's finally.
      expect(agentSession).toContain("setAutoJoinPending(true)");
      expect(agentSession.match(/setAutoJoinPending\(false\)/g)?.length).toBe(1);
    });

    it("Zego prebuilt joins with no pre-join confirmation view", () => {
      expect(prebuilt).toContain("showPreJoinView: false");
      expect(prebuilt).toContain("turnOnMicrophoneWhenJoining: true");
    });
  });

  describe("patient: Start consultation IS the call", () => {
    it("mic permission is probed automatically while still queued (waiting/connecting)", () => {
      expect(assist).toContain('["waiting", "connecting"].includes(status?.status ?? "")');
      expect(assist).toContain("micProbedFor.current = sid;");
      expect(assist).toContain("void ensureMicAccess();");
    });

    it("the call auto-joins on connected — no connect-audio step on the happy path", () => {
      expect(assist).toContain('status?.status !== "connected"');
      expect(assist).toContain("void startAudio();");
      // The failure-screen retry label must never be part of the happy path.
      expect(assist).toContain("audioFailed &&");
    });
  });
});
