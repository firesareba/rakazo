# Operations — build, deploy, iterate, regenerate patches

## Machines and paths

| Thing | Where |
|---|---|
| Fork checkout (Mac) | `/Users/simha/rakazo`, branch `gemini-live-voice`, `origin = https://github.com/firesareba/rakazo.git` |
| Fork checkout (VPS, build/test) | `/home/ubuntu/rakazo-src` (same branch; has node_modules, Prisma client generated) |
| Rakazo deployment (VPS) | `/home/ubuntu/rakazo` — published-images compose (`docker-compose.images.yml` + `.env`) |
| VPS access | `ssh ubuntu@163.192.21.2` (or `ubuntu@100.79.98.34` over tailscale); hostname `simhasnewvpnservicevnic-1.tail10ad8f.ts.net` |
| Rakazo URL | `https://simhasnewvpnservicevnic-1.tail10ad8f.ts.net` (tailscale serve, port 443) |
| Distribution repo | `github.com/firesareba/rakazo-gemini-live` (patches/ + install.sh); local copy `/Users/simha/rakazo-gemini-live` |

**The Mac's local node is broken** (homebrew simdjson mismatch — `node` aborts on launch).
All pnpm/vitest/biome/docker builds happen on the VPS. Git push happens on the Mac (gh CLI
authenticated as `firesareba`). If the VPS auto-commits (biome --write), move it to the Mac:
`git format-patch -1 HEAD --stdout | scp` → `git am` on the Mac → push.

## Deploy loop (server changes)

```bash
# Mac: commit + push the branch
cd /Users/simha/rakazo && git push origin gemini-live-voice

# VPS: sync, verify, build the app image, deploy
ssh ubuntu@163.192.21.2 '
cd /home/ubuntu/rakazo-src && git fetch -q origin && git reset --hard -q origin/gemini-live-voice
npx --yes pnpm@12 --filter @rakazo/api exec tsc --noEmit | grep -c error        # expect 2
npx --yes pnpm@12 --filter @rakazo/api exec vitest run src/calls/ | grep -E "Tests |FAIL"
docker build -q -f infra/compose/Dockerfile -t ghcr.io/elie222/rakazo/app:<TAG> \
  --build-arg GIT_SHA=$(git rev-parse --short HEAD) .
cd /home/ubuntu/rakazo
sed -i "s/^RAKAZO_IMAGE_TAG=.*/RAKAZO_IMAGE_TAG=<TAG>/" .env
sudo docker compose --env-file .env -f docker-compose.images.yml up -d --pull never
sleep 8 && curl -s http://127.0.0.1:3100/internal/health | head -c 50'
```

Notes:
- **Never let the installer re-pull a locally built tag** — it pulls by default and fails on
  local-only tags. Always `up -d --pull never` directly.
- Compose passthrough: an existing install's `docker-compose.images.yml` comes from upstream;
  if you add env keys (e.g. `MCP_ALLOW_HTTP`), also add the passthrough line to the deploy's
  compose file (see how the fork's compose and the deploy compose differ) and keep
  `.env.pre-*` backups.
- Health: `curl http://127.0.0.1:3100/internal/health` → `{"ok":true,...,"sandbox":"docker",...}`
- Current deploy env flags (`.env`): `RAKAZO_IMAGE_TAG=gemini-live-mobile1`,
  `MCP_ALLOW_HTTP=true`, `PHONE_CALLS_ENABLED=true`.

## Env flags the feature uses (all operator opt-in, off by default)

| Env | Effect | Set on |
|---|---|---|
| `MCP_ALLOW_HTTP=true` | Plain HTTP MCP/connector URLs accepted on any host (implies the private-endpoint behavior for URL checks) | API + worker |
| `PHONE_CALLS_ENABLED=true` | Voice calls + hold-to-talk surfaces appear | API + worker |
| `MCP_ALLOW_PRIVATE_ENDPOINT=true` | Existing upstream escape (private hosts for connectors) | API + worker |
| `APNS_VOIP_*` (see fork docs) | iOS VoIP push config for locked/background calls | API + worker |

Per-account: a voice credential with the **Gemini Live** provider in **Settings ▸ Voice** with
an AI Studio key. The live session opens from *that* connection when a call is answered;
without it, calls stay turn-based and the live route refuses with a reason (by design).

## Provider facts (verified, current)

- Live models offered (translate/transcribe deliberately excluded): `gemini-4-live` (default),
  `gemini-3.8-live`, `gemini-3.8-live-extended-thinking`, `gemini-3.1-flash-live-preview`,
  `gemini-2.5-flash-native-audio-preview-12-2025`. Check Google's deprecations page
  (ai.google.dev/gemini-api/docs/deprecations) before changing the list — blog summaries have
  been wrong (they claimed 3.1/2.5 were shut off in Nov 2026; the official page showed both
  still served).
- Endpoint: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=<AI Studio key>`; wire format in
  `ARCHITECTURE.md`.

## Distribution repo (one-command install of this patch set)

- Local: `/Users/simha/rakazo-gemini-live` → GitHub `firesareba/rakazo-gemini-live`.
- `patches/` = the full series generated from the fork branch:
  ```bash
  cd /Users/simha/rakazo && rm -rf /tmp/ps && mkdir -p /tmp/ps
  git format-patch --quiet main..gemini-live-voice -o /tmp/ps
  cp /tmp/ps/*.patch /Users/simha/rakazo-gemini-live/patches/
  cd /Users/simha/rakazo-gemini-live && git add -A && git commit -m "..." && git push
  ```
- `install.sh` finds an images-compose install, clones the fork branch, builds the app image,
  wires the compose passthrough (`MCP_ALLOW_HTTP`), sets the tag, `up -d --pull never`, health
  checks. Update both together when the patch surface changes.

## Repository state to be aware of

- Upstream PR **#7654 was closed** at the owner's demand — never re-open; the finished work
  goes through `PR-GATE.md`
- Recent related history on the instance (context only, do not disturb): searxng + Pi-hole
  decisions (searxng lives on the umbrel at `http://100.84.47.56:8182`, pihole stayed on the
  VPS), omniroute/kiro/ollama removed, OnlyOffice/Penpot removed, OpenClaw kept as the
  Discord sidekick, speech-coach-web kept (inference being rethought), Minecraft capped 4G.
  None of these are part of this feature.