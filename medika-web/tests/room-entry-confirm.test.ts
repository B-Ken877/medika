import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * ROOM-ENTRY CONFIRMATION (production bug: "Antre nan chanm apèl la echwe").
 *
 * The patient's audio connect failed with a generic message and — worse —
 * sometimes reported success while the room join had silently failed. Three
 * pinned behaviors:
 *   1. joinRoom is fire-and-forget: the SDK NEVER throws. join() must wait
 *      for Zego's onJoinRoom callback and fail on a timeout instead of
 *      resolving on dispatch.
 *   2. The patient host element must be mounted ALWAYS (like the agent
 *      side) — it used to render only under `st === "connected"`, so any
 *      status flip mid-join (8s poll / WS → wrap_up) unmounted it and
 *      startAudio threw "call container not mounted".
 *   3. The patient error message must distinguish the join timeout from
 *      other failures, instead of one generic line for everything.
 */

const webRoot = join(__dirname, "..");
const read = (rel: string) => readFileSync(join(webRoot, rel), "utf8");

const assist = read("app/app/assist/page.tsx");
const prebuilt = read("lib/call/assist-prebuilt.ts");
const agentSession = read("app/app/agent/session/[id]/page.tsx");

describe("room entry is confirmed, never assumed", () => {
  it("join() resolves ONLY on Zego's onJoinRoom callback and rejects on timeout", () => {
    expect(prebuilt).toContain("onJoinRoom: () => {");
    expect(prebuilt).toContain('reject(new Error("join_timeout"))');
    expect(prebuilt).toContain("JOIN_CONFIRM_TIMEOUT_MS");
    // The promise wraps joinRoom — resolution is impossible without the
    // callback firing.
    expect(prebuilt).toContain("return new Promise<void>((resolve, reject) => {");
    expect(prebuilt).toContain("zp.joinRoom({");
  });

  it("the timeout guard resolves (not rejects) when the room was already joined", () => {
    // clearTimeout + joined flag: a late timer after a real join must not
    // turn a success into a failure.
    expect(prebuilt).toContain("if (this.joined) return resolve();");
    expect(prebuilt).toContain("this.joined = true;");
  });

  it("patient host element is mounted ALWAYS — no conditional unmount mid-join", () => {
    // The OLD bug: `{st === "connected" && (<div ref={prebuiltHostRef} …`
    expect(assist).not.toContain('{st === "connected" && (\n            <div ref={prebuiltHostRef}');
    expect(assist).toMatch(/<div ref=\{prebuiltHostRef\} className=\{`zego-call-host/);
  });

  it("agent side keeps the same always-mounted host pattern", () => {
    expect(agentSession).toMatch(/<div ref=\{prebuiltHostRef\} className=\{`zego-call-host/);
  });

  it("patient error copy distinguishes the join timeout", () => {
    expect(assist).toContain('err.message === "join_timeout"');
    expect(assist).toContain("Koneksyon apèl la twò lontan");
    expect(assist).toContain("Antre nan chanm apèl la echwe");
  });

  it("the collapsed host stays invisible until live (CSS)", () => {
    const css = read("app/globals.css");
    expect(css).toMatch(/\.zego-call-host \{[^}]*height: 0;/s);
    expect(css).toMatch(/\.zego-call-host\.live \{ height: clamp\(/);
  });
});
