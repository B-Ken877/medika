"use client";

/**
 * AssistPrebuiltSession — renders ZEGOCLOUD's ACTUAL call UI (the UIKit
 * Prebuilt room screen: participants, live mic/speaker controls, timer,
 * hang-up) inside a host element for the /app/assist voice consultation.
 *
 * Deliberately separate from the express-engine fallback (assist-audio.ts):
 * when the backend issues a kitToken the patient gets the real Zego screen;
 * without one (deploy skew) the page falls back to the minimal room bridge.
 * Dynamic import — browser-only, never executes during SSR.
 *
 * SDK surface verified in @zegocloud/zego-uikit-prebuilt 2.x index.d.ts:
 * create(kitToken) → joinRoom(ZegoCloudRoomConfig) → destroy();
 * config flags used: showPreJoinView, turnOnCameraWhenJoining,
 * showMyCameraToggleButton, showScreenSharingButton, showInviteToCohostButton,
 * showTextChat, showLayoutButton, showMoreButton, onLeaveRoom.
 */
export interface AssistPrebuiltOptions {
  /** Element the Zego room UI renders into (must be attached to the DOM). */
  container: HTMLElement;
  /** Zego room id — the same `assist_<sessionId>` room the agent sits in. */
  roomName: string;
  /** Server-issued UIKit token04 (payload: room_id + privileges + kit stream). */
  kitToken: string;
  /** Fired when the local participant leaves via Zego's OWN hang-up button —
   *  the app then ends the server-side session (never a silent leave). */
  onLeaveRoom?: () => void;
  /** Fired when Zego confirms the LOCAL user is in the room (onJoinRoom). */
  onJoined?: () => void;
}

interface ZegoUIKitInstanceLike {
  joinRoom: (config: Record<string, unknown>) => void;
  destroy: () => void;
}

/** How long join() waits for Zego's onJoinRoom confirmation before failing
 *  with "join_timeout". Covers token/room/network failures that the SDK
 *  swallows (joinRoom is fire-and-forget — it NEVER throws). */
export const JOIN_CONFIRM_TIMEOUT_MS = 15_000;

export class AssistPrebuiltSession {
  private zp: ZegoUIKitInstanceLike | null = null;
  private joined = false;

  /** Build the kit instance and join the room. Resolves ONLY when Zego
   *  actually confirms room entry (onJoinRoom) — a fire-and-forget
   *  joinRoom that swallowed a failure used to fake success and leave the
   *  patient staring at a dead "connected" screen. */
  async join(opts: AssistPrebuiltOptions): Promise<void> {
    const mod = (await import("@zegocloud/zego-uikit-prebuilt")) as unknown as {
      default?: {
        create: (kitToken: string) => ZegoUIKitInstanceLike;
        OneONoneCall: unknown;
      };
      create?: (kitToken: string) => ZegoUIKitInstanceLike;
      OneONoneCall?: unknown;
    };
    // CJS interop: the module exposes itself on both `default` and the root.
    const ZegoUIKitPrebuilt = (mod.default ?? mod) as {
      create: (kitToken: string) => ZegoUIKitInstanceLike;
      OneONoneCall: unknown;
    };
    const zp = ZegoUIKitPrebuilt.create(opts.kitToken);
    this.zp = zp;
    // Audio-only consultation: camera stays off, Zego's own call chrome ON —
    // this IS the screen the brief asks for (not a custom replica).
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.joined) return resolve();
        reject(new Error("join_timeout"));
      }, JOIN_CONFIRM_TIMEOUT_MS);
      zp.joinRoom({
        container: opts.container,
        roomID: opts.roomName,
        scenario: { mode: ZegoUIKitPrebuilt.OneONoneCall },
        turnOnCameraWhenJoining: false,
        turnOnMicrophoneWhenJoining: true,
        showPreJoinView: false,
        showMyCameraToggleButton: false,
        showScreenSharingButton: false,
        showInviteToCohostButton: false,
        showTextChat: false,
        showLayoutButton: false,
        showMoreButton: false,
        onJoinRoom: () => {
          this.joined = true;
          clearTimeout(timer);
          opts.onJoined?.();
          resolve();
        },
        onLeaveRoom: () => opts.onLeaveRoom?.(),
      });
    });
  }

  /** The ONLY teardown path — releases Zego's engine and DOM. */
  destroy(): void {
    try {
      this.zp?.destroy();
    } catch {
      // Already destroyed (double teardown on unmount + status change is fine).
    } finally {
      this.zp = null;
    }
  }
}
