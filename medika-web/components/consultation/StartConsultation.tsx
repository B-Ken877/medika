"use client";

/**
 * New consultation entry — AGENT-ONLY (issue #156).
 *
 * One action, one destination: tapping "Kòmanse yon konsiltasyon" creates or
 * retrieves the persistent assistance request (POST /api/assist/requests —
 * idempotent, an ASSISTANCE SESSION never a consultation) and routes straight
 * to /app/assist. No choice sheet, no manual-intake alternative: the human
 * Medika agent is the ONLY consultation entry point (issue #156, superseding
 * #151's keep-self-service instruction). The agent runs the intake, the
 * specialty/doctor selection and the Phase 1 MonCash payment on the member's
 * behalf — exactly as before.
 *
 * The one-active-consultation invariant stays server-authoritative: if the
 * backend refuses (e.g. a blocking active consultation under the existing
 * business rules), the honest error is surfaced inline — never a fake
 * confirmation.
 *
 * The iOS press feedback (scs-cta) is kept; the retired sheet styles remain
 * in the theme for the agent console but are no longer referenced here.
 */
import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus, Phone } from "lucide-react";
import { useAuth } from "@/lib/auth/context";
import { requestAssistance } from "@/lib/api/endpoints";
import { Spinner } from "@/components/ui/primitives";

interface Props {
  compact?: boolean;
}

export default function StartConsultation({ compact = false }: Props) {
  const router = useRouter();
  const { token, status } = useAuth();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const startAgentAssistance = useCallback(async () => {
    if (starting) return;
    if (status !== "authenticated" || !token) {
      setError("Sesyon ou ekspire — rekonekte pou w ka pale ak yon ajan Medika.");
      return;
    }
    setStarting(true);
    setError(null);
    try {
      // Create-or-retrieve the assistance request (server-idempotent), then
      // straight into the assist screen: waiting → connected, no input.
      await requestAssistance(token);
      router.push("/app/assist");
    } catch (err) {
      setStarting(false);
      setError(err instanceof Error ? err.message : "Yon erè rive — eseye ankò.");
    }
  }, [router, starting, status, token]);

  return (
    <div className="scs-entry">
      <button
        type="button"
        className="btn btn-primary scs-cta"
        disabled={starting}
        onClick={startAgentAssistance}
      >
        {starting ? <Spinner /> : <Plus size={compact ? 16 : 18} aria-hidden />}
        {starting ? "N ap prepare apèl la…" : "Kòmanse yon konsiltasyon"}
      </button>
      {error && (
        <p className="scs-entry-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** Exported for reuse where the flow starts from a doctor preference
 *  (issue #156): requests assistance AND carries the preferred doctor id.
 *  The server records it as a preference only — the agent revalidates the
 *  doctor's verification/specialty/availability and may offer an
 *  alternative; the directory never books anyone. */
export function useStartAgentAssistance() {
  const router = useRouter();
  const { token, status } = useAuth();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = useCallback(async (preferredDoctorId?: string) => {
    if (starting) return;
    if (status !== "authenticated" || !token) {
      setError("Sesyon ou ekspire — rekonekte pou w ka pale ak yon ajan Medika.");
      return;
    }
    setStarting(true);
    setError(null);
    try {
      await requestAssistance(token, preferredDoctorId ? { preferredDoctorId } : undefined);
      router.push("/app/assist");
    } catch (err) {
      setStarting(false);
      setError(err instanceof Error ? err.message : "Yon erè rive — eseye ankò.");
    }
  }, [router, starting, status, token]);

  return { start, starting, error };
}
