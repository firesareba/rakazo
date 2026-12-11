# PR Gate — Owner Constraints and the Audit

## Owner constraints (non-negotiable)

1. **No upstream PR without explicit owner approval.** One PR was sent early (#7654) and
   retracted at the owner's demand. Do not open, re-open, or prepare-to-auto-open another.
2. **The PR happens only when C + calling is finished and tested** (per `MOBILE-PLAN.md`
   phases), not for partial server-side work.
3. **Nothing may affect other installs or other users of the owner's instance.** Server
   changes are opt-in per caller; the mobile work ships on the fork's own build/channel only.
4. **Secrets never cross the wire.** The provider key is server-side only; no client payload
   may contain it (enforced by tests in Layer 3 of `TESTING.md`).
5. **Owner reviews the plan markdowns before implementation continues** — keep
   `LIVE-VOICE/*.md` current as the source of truth.

## The 5-layer security audit (all five must pass, in order)

**Layer 1 — Automated scans.** Dependency/SAST/SBOM scans over the full diff (the repo
already runs Snyk/Aikido/Socket/Enclave in CI; additionally run them locally on the branch).
Findings triaged with evidence; ignore the known pre-existing `stripe-invoice-refund.ts`
type errors that exist on upstream `main`.

**Layer 2 — Repository gates.** `pnpm checks` equivalent for touched areas: all vitest suites
green (server: 156 in `apps/api/src/calls/` at `af920c0e0`; adapters voice/mcp suites),
`tsc --noEmit` clean
except the known pre-existing stripe errors, Biome clean, PR description in the repo's format
(`## What / ## Why / ## Changes / ## Risk / ## Tested` per AGENTS.md), no `CHANGELOG.md`
edits, no vendored vendor SDK, provider code confined to its own folder, no
provider-specific env vars where a generic connection exists.

**Layer 3 — Manual auth/tenancy review** (read the whole diff, line by line, for):
- `/api/voice/live` auth: session cookie required, origin gate, no session opened for an
  unauthenticated caller
- The route must resolve `callId` **against the caller's own calls** (done: `callerOwnsCall`
  in `apps/api/src/calls/live-session.ts` resolves the call request's bot against the
  actor's space before attaching; covered in `live-session.test.ts`)
- Transcript writes scoped by user/space (RLS) and idempotent (unique-violation swallowed)
- Session registry cannot leak across users or calls; terminal paths always
  `closeLiveForCall`
- The provider key only exists in: the encrypted credential store → `openLive` args → the
  provider socket. No logs, no error payloads, no client frames
- Push path compliance: every VoIP push results in a reported CallKit call (Apple
  enforcement), no extra push types over VoIP
- Foreground-service/CallKit permission surface on mobile stays minimal and declared
- The `MCP_ALLOW_HTTP` escape is off by default and its docs say so

**Layer 4 — Adversarial testing** (from `TESTING.md` Layer 3): cross-tenant attach attempts,
unauthenticated WSS, CSRF/origin attempts, replay/duplicate frames, forged/oversized audio
frames, session-confusion (two devices on one call), DoS-ish behavior (pipe flood, rapid
attach/detach, huge base64), transcript nonce collisions.

**Layer 5 — Owner approval.** Present: the diff summary, the audit results (all four layers),
the test matrix outcomes (simulator + device), and the exact PR body. Owner gives explicit
approval, then the PR is opened. The PR title is one plain sentence (no prefixes), the body
follows the repo template, and the branch is `gemini-live-voice` on the fork.

## After the PR

- Stay with it until CI + review bots finish (AGENTS.md pr-watch rule) — but only AFTER the
  gate above; do not "watch" early.