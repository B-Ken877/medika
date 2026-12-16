import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Backend message passthrough (agent "Fini vakt" 409 fix).
 *
 * The backend returns user-safe Creole error lines (e.g. the wrap-up guard:
 * "Gen yon sesyon aktif — fini oswa transfere l anvan ou fini vakt la.").
 * apiFetch used to throw those away and show the generic status mapping
 * ("Gen yon konfli — enfòmasyon sa a egziste deja.") — the agent then had no
 * idea the fix is simply "finish the wrap-up first". These guards pin the
 * precedence: backend message first, status mapping only as a fallback.
 */

const webRoot = join(__dirname, "..");
const client = readFileSync(join(webRoot, "lib/api/client.ts"), "utf8");
const lifecycle = readFileSync(join(webRoot, "..", "src/agent-lifecycle.js"), "utf8");
const agentRoutes = readFileSync(join(webRoot, "..", "src/routes/agent.js"), "utf8");

describe("backend error messages reach the user", () => {
  it("apiFetch prefers the backend's own error line over the generic status text", () => {
    // The precedence expression: backendError when non-empty, else the map.
    expect(client).toContain(
      "backendError && backendError.trim() ? backendError : messageForStatus(response.status)",
    );
    // The generic conflict text stays ONLY as a fallback (still defined).
    expect(client).toContain("Gen yon konfli — enfòmasyon sa a egziste deja.");
  });

  it("the wrap-up guard line itself is user-safe Creole (server side)", () => {
    // The conflict is thrown by the lifecycle (endShift guard).
    expect(lifecycle).toContain("Gen yon sesyon aktif — fini oswa transfere l anvan ou fini vakt la.");
    // Raw internal reason codes are never sent AS the error text (the
    // ternary on the accept route maps every branch to a Creole line).
    expect(agentRoutes).not.toMatch(/json\(\{\s*error:\s*result\.reason\s*\}\)/);
    // Auth 401s carry a user-safe Creole line, not an internal English code
    // (the client now shows backend messages verbatim).
    const auth = readFileSync(join(webRoot, "..", "src/auth.js"), "utf8");
    expect(auth).not.toContain("'Invalid token'");
    expect(auth).not.toContain("'Missing authorization header'");
  });
});
