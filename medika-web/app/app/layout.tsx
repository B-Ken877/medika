"use client";

import type { ReactNode } from "react";
import { SocketProvider } from "@/lib/ws/socket-context";
import { AppShell } from "@/components/layout/AppShell";
// Issue #99: patient-app "Premium Mint" visual system. Scoped entirely under
// .app-shell (loaded only for /app routes, after globals + visual-polish);
// declares no :root tokens — see the file header and brand-palette tests.
import "@/app/patient-theme.css";
// Agent workspace "Operations Console" skin — the professional CRM look for
// the human contact-center pages (agent dashboard / session / callbacks /
// ops). Scoped entirely under .agent-crm (the shell root for agent roles);
// pure restyle, no markup or token changes. See file header.
import "@/app/agent-crm.css";

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <SocketProvider>
      <AppShell>{children}</AppShell>
    </SocketProvider>
  );
}
