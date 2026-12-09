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
}

interface ZegoUIKitInstanceLike {
  joinRoom: (config: Record<string, unknown>) => void;
  destroy: () => void;
}

export class AssistPrebuiltSession {
  private zp: ZegoUIKitInstanceLike | null = null;

  /** Build the kit instance and join the room; resolves once joinRoom is
   *  dispatched (Zego renders its own progressive UI inside the container). */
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
      onLeaveRoom: () => opts.onLeaveRoom?.(),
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
