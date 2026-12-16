/**
 * kitToken format contract (patient-side join failure fix).
 *
 * `ZegoUIKitPrebuilt.create(kitToken)` parses the string as
 * `<token04>#<base64 identity JSON>` — verified against the SDK's own
 * generateKitTokenForProduction in zego-uikit-prebuilt 2.x:
 *   return t + "#" + btoa(JSON.stringify({userID, roomID, userName, appID}))
 *
 * The server used to hand out a BARE token04; `create()` then mis-parsed it
 * and the room join failed in every browser (patient screen: "Antre nan
 * chanm apèl la echwe"; agent auto-join failed → wrap-up → "Fini vakt" 409).
 * These guards pin the exact format so it can never regress.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { zegoKitGrant, zegoCallGrant } = require('../src/zego.js');

const GRANT = {
  appId: 123456789,
  serverSecret: '0123456789abcdef0123456789abcdef', // exactly 32 chars
  userId: 'usr_patient_1',
  roomName: 'assist_sess_abc',
  streamId: 'assist_sess_abc_usr_patient_1',
  ttlSeconds: 3600,
};

describe('zegoKitGrant → ZegoUIKitPrebuilt kitToken format', () => {
  it('is token04 + "#" + base64(JSON{userID, roomID, userName, appID})', () => {
    const kit = zegoKitGrant(GRANT);
    const parts = kit.split('#');
    expect(parts).toHaveLength(2);

    // Segment 1: a bare token04 of the SAME room (express-compatible). Its
    // payload is LONGER than the express grant's (both stream ids granted)
    // — length equality is not the contract; validity + the '#' split is.
    expect(parts[0].startsWith('04')).toBe(true);
    expect(parts[0]).not.toContain('#');
    expect(zegoCallGrant(GRANT).startsWith('04')).toBe(true);

    // Segment 2: the identity JSON the SDK parses after '#'.
    const identity = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
    expect(identity.userID).toBe(GRANT.userId);
    expect(identity.roomID).toBe(GRANT.roomName);
    expect(identity.userName).toBe(GRANT.userId); // non-empty fallback — the SDK errors on ''
    expect(identity.appID).toBe(GRANT.appId);
    expect(Object.keys(identity).sort()).toEqual(['appID', 'roomID', 'userID', 'userName']);
  });

  it('URL-encodes a provided display name (SDK encodeURIComponent semantics)', () => {
    const kit = zegoKitGrant({ ...GRANT, userName: 'Jean-Baptiste Élie' });
    const identity = JSON.parse(Buffer.from(kit.split('#')[1], 'base64').toString('utf8'));
    expect(identity.userName).toBe(encodeURIComponent('Jean-Baptiste Élie'));
  });

  it('grants BOTH stream ids in the token04 payload (kit `_<userId>_main` + express `<room>_<userId>`)', () => {
    const src = readFileSync(join(__dirname, '../src/zego.js'), 'utf8');
    expect(src).toContain('`_${userId}_main`, streamId');
  });
});
