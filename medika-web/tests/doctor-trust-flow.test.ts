/**
 * Doctor trust flow (issues #30, #31, #32) — web contracts.
 *
 * #30: dedicated profile route linked from every directory card; available
 *      professional fields without fabrication; verified badge grounded in
 *      server state; continuing preserves the selected doctor ID and still
 *      requires intake; loading/error/not-found states.
 * #31: a deliberate review step before MonCash with doctor identity +
 *      intake summary + exact price; profile link; back/change actions;
 *      review state resets when the selection changes; payment gates and
 *      simulation notices unchanged.
 * #32: the badge appears ONLY for verification_status === 'verified'.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");

describe("doctor profile page (issue #30)", () => {
  const page = read("../app/app/doctors/[id]/page.tsx");

  it("exists as a dedicated route that fetches the doctor by id", () => {
    expect(page).toContain('getDoctor(token, doctorId, controller.signal)');
    expect(page).toContain('if (err instanceof ApiError && err.code === "not_found") setNotFound(true)');
  });

  it("presents available professional fields — biography, hospital, license, rating — without fabricating", () => {
    // Every field render is conditional on the server actually having it.
    expect(page).toMatch(/\{doctor\.biography && /);
    expect(page).toMatch(/\{doctor\.hospital && /);
    expect(page).toMatch(/\{doctor\.license_number && /);
    // Rating: conditional render (&&) or an honest ternary ("Nouvo" /
    // "Pa gen nòt ankò" when the server has no rating yet — no fabrication).
    expect(page).toMatch(/\{doctor\.rating != null (\?|&&)/);
  });

  it("shows the verified badge only for the explicit server status", () => {
    expect(page).toContain('doctor.verification_status === "verified" && <VerifiedBadge />');
  });

  it("issue #156: the CTA requests AGENT assistance carrying this doctor as a preference", () => {
    // The only booking path is the human agent. The directory records the
    // preference server-side (requestAssistance preferredDoctorId); it never
    // books and never links to the retired self-service intake.
    expect(page).toContain("void startAgentAssistance(doctor.id)");
    expect(page).toContain("Pale ak yon ajan sou doktè sa a");
    expect(page).not.toContain("`/app/consult?doctor=");
    expect(page).not.toContain("hasConsultDraft");
  });

  it("warns that the agent revalidates the requested doctor before payment", () => {
    expect(page).toContain("Yon ajan Medika ap verifye");
    expect(page).toContain("ou ka mande yon lòt si l pa dispo");
  });

  it("has distinct loading, error and not-found states with a working retry", () => {
    expect(page).toContain("N ap chaje pwofil doktè a...");
    expect(page).toContain("Nou pa t kapab chaje pwofil doktè a. Tanpri, eseye ankò.");
    expect(page).toContain("Nou pa jwenn doktè sa a.");
    expect(page).toContain("setRetryNonce((n) => n + 1)");
  });

  it("uses server pricing, never client-supplied prices", () => {
    expect(page).toContain("getSpecialtyPrices(token ?? undefined, controller.signal)");
    expect(page).toContain("prices.find((p) => p.name === doctor.specialty)?.price ?? null");
  });
});

describe("doctor directory links to the profile (issue #30)", () => {
  const dir = read("../app/app/doctors/page.tsx");

  it("every card (including the former Konsilte entry point) opens the profile", () => {
    expect(dir).toContain("`/app/doctors/${encodeURIComponent(d.id)}`");
    expect(dir).not.toContain("`/app/consult?doctor=${encodeURIComponent(d.id)}`");
    expect(dir).toContain("Gade pwofil");
  });

  it("verified doctors carry the badge in the directory", () => {
    expect(dir).toContain('d.verification_status === "verified" && <VerifiedBadge compact />');
  });
});

describe("pre-payment review step (issue #31) — now on the AGENT session page", () => {
  // Issue #156: the self-service wizard is retired; the deliberate review
  // before payment lives in the agent's booking wizard (the member's own
  // scheduling experience). The contracts move with it, unchanged in spirit:
  // a deliberate review, honest price handling, server-owned payment gates.
  const page = read("../app/app/agent/session/[id]/page.tsx");

  it("has a deliberate review phase before the payment request", () => {
    expect(page).toContain('const [reviewed, setReviewed] = useState(false);');
    expect(page).toContain("reviewed && canRequestPayment");
    // Review resets when the doctor selection changes (no stale reuse).
    expect(page).toContain("useEffect(() => { setReviewed(false); }, [chosenDoctorId]);");
  });

  it("stops with a clear next step when the price is missing/invalid", () => {
    expect(page).toContain("const amountValid = amount != null && amount > 0;");
    expect(page).toMatch(/disabled=\{busy \|\| !amountValid\}/);
  });

  it("keeps payment server-owned: the wizard NEVER posts a consultation", () => {
    expect(page).not.toContain("createConsultation");
    expect(page).not.toContain("/api/consultations");
  });

  it("issue #156: the retired self-service page is a safe redirect, not a wizard", () => {
    const retired = read("../app/app/consult/page.tsx");
    expect(retired).toContain("redirect(");
    expect(retired).toContain("/app/assist");
    expect(retired).not.toContain("reviewed");
    expect(retired).not.toContain("useState");
  });
});


describe("verified badge component + types (issue #32)", () => {
  const badge = read("../components/ui/VerifiedBadge.tsx");
  const types = read("../lib/api/types.ts");

  it("renders ONLY for the explicit verified status — no inference", () => {
    expect(badge).toContain("Verifye");
    expect(badge).not.toContain("license_number");
    // Callers gate it: verified status only (checked above per screen).
  });

  it("the User type models the server-owned status additively", () => {
    expect(types).toContain(
      'verification_status?: "pending" | "verified" | "rejected" | null;',
    );
    expect(types).toContain("verified_at?: number | null;");
  });

  it("the badge CSS ships (clinical green, compact variant)", () => {
    const css = read("../app/globals.css");
    expect(css).toContain(".badge-verified {");
    expect(css).toContain(".badge-verified-sm");
  });
});
