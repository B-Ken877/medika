/**
 * RETIRED ROUTE (issue #156) — the self-service consultation intake is no
 * longer part of the patient journey.
 *
 * The human Medika agent is the ONLY consultation entry point across every
 * patient client (issue #156, superseding #151's keep-self-service
 * instruction). This page used to host the full symptom → urgency →
 * specialty → doctor → payment wizard; it is now a safe landing for stale
 * deep links, old PWA shortcuts, and old Android builds' web views:
 *
 *   - every visit redirects to /app/assist, the agent-assisted entry, where
 *     the patient requests/retrieves a real human agent;
 *   - the optional ?doctor=<id> deep link is carried over so a doctor
 *     preference survives the redirect — recorded by the backend as a
 *     PREFERENCE the agent revalidates (verification, specialty,
 *     availability); it never books or implies a booking;
 *   - no alternate booking path remains here: the backend independently
 *     refuses patient-role consultation creation (POST /api/consultations),
 *     so even a crafted direct API call cannot bypass the agent flow.
 *
 * A <noscript> explanation keeps the non-JS experience honest.
 */
import { redirect } from "next/navigation";

interface Props {
  searchParams?: Promise<{ doctor?: string | string[] }>;
}

export default async function ConsultEntryRetiredPage({ searchParams }: Props) {
  const params = (await searchParams) ?? {};
  const rawDoctor = params.doctor;
  const doctorId = Array.isArray(rawDoctor) ? rawDoctor[0] : rawDoctor;
  // Server-side redirect (an HTTP redirect — works even with JS disabled):
  // every stale entry lands in the agent-assisted flow, doctor preference
  // carried over when present.
  redirect(
    doctorId
      ? `/app/assist?doctor=${encodeURIComponent(doctorId)}`
      : "/app/assist",
  );
}
