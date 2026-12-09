/**
 * Simulated-payment tests — web client side.
 *
 * Part 1 (behavioural, mocked fetch): the payment lib discovers the mode
 * from the server (fail-closed to real mode) and parses the server-provided
 * `simulated` flag from the create response.
 *
 * Part 2 (source-contract, same pattern as consult-flow.test.ts — medika-web
 * has no jsdom/RTL): the consult payment step renders the server-driven
 * simulated flow — Kreyòl test-mode copy, no MonCash gateway in the simulated
 * path, never fakes success locally, keeps the real MonCash flow intact, and
 * the old client-side SANDBOX fake is gone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.NEXT_PUBLIC_PAYMENT_BASE_URL = "/payment";
import type { PaymentMode as PaymentModeT } from "@/lib/payment";
const { createPayment, fetchPaymentMode } = await import("@/lib/payment");

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

// ── Part 1: payment lib behaviour ────────────────────────────────────────────

describe("fetchPaymentMode (server-authoritative mode discovery)", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("GETs /payment/api/payment/config and returns the server flag", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(json({ simulated: true }));
    const mode: PaymentModeT = await fetchPaymentMode();
    const [url] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("/payment/api/payment/config");
    expect(mode.simulated).toBe(true);
  });

  it("returns { simulated: false } when the server says so (production)", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(json({ simulated: false }));
    const mode = await fetchPaymentMode();
    expect(mode.simulated).toBe(false);
  });

  it("fails CLOSED to real mode on a non-200 response", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(json({ simulated: true }, 503));
    const mode = await fetchPaymentMode();
    expect(mode.simulated).toBe(false);
  });

  it("fails CLOSED to real mode on a network error", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockRejectedValue(new TypeError("network down"));
    const mode = await fetchPaymentMode();
    expect(mode.simulated).toBe(false);
  });

  it("fails CLOSED to real mode on a malformed body", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Response("not-json{{", { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const mode = await fetchPaymentMode();
    expect(mode.simulated).toBe(false);
  });
});

describe("createPayment parses the server-provided simulated flag", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reflects simulated:true from the server response", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      json({ success: true, simulated: true, redirectUrl: "/payment/simulated?orderId=MC_1" }),
    );
    const res = await createPayment({ orderId: "MC_1", amount: 750 });
    expect(res.simulated).toBe(true);
    expect(res.redirectUrl).toContain("/payment/simulated");
  });

  it("defaults to simulated:false when the flag is absent (real MonCash flow)", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      json({ success: true, redirectUrl: "https://moncash.example/checkout?token=abc" }),
    );
    const res = await createPayment({ orderId: "MC_2", amount: 1500 });
    expect(res.simulated).toBe(false);
    expect(res.redirectUrl).toContain("moncash.example");
  });
});

describe("server failures surface honest messages (issue #77)", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a 503 payment-service-unavailable answer is NOT reported as a connection problem", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      json({ success: false, error: "Serveur de paiement non configure" }, 503),
    );
    await expect(createPayment({ orderId: "MC_503", amount: 750 })).rejects.toMatchObject({
      name: "PaymentError",
      stage: "network",
      message: "Sèvis peman an pa disponib kounye a. Tanpri eseye ankò pita oswa kontakte sipò a.",
    });
  });

  it("other 5xx failures keep the connection-oriented message", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(json({ success: false }, 502));
    await expect(createPayment({ orderId: "MC_502", amount: 750 })).rejects.toMatchObject({
      name: "PaymentError",
      message: "Nou pa rive konekte ak sèvis peman an. Verifye koneksyon entènèt ou epi eseye ankò.",
    });
  });
});
