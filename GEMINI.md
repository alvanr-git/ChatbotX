# ChatbotX — Antigravity Workspace Guidelines (`GEMINI.md`)

> **CRITICAL: ChatbotX is ALREADY SELF-HOSTED on GCP.** Do NOT assume it is unconfigured or not running just because there is no local `.env` or local Docker/Node process. Always inspect or verify against the live GCP VM unless the user explicitly asks for local development.

## 1. Self-Hosted Production Environment (Source of Truth)
- **Live Console URL:** `https://app.136.112.173.189.nip.io`
- **GCP Project:** `chatbotx-503911`
- **VM Instance:** `chatbotx-server` (Zone: `us-central1-a`, External IP: `136.112.173.189`, Machine: `e2-medium`)
- **Compose File on VM:** `/opt/chatbotx/docker-compose.dev.yml` (shared Postgres container `chatbotx-postgres-1`, DB `chatbotx`; shared Redis container `chatbotx-redis-1`)
- **Meta App ID:** `2517496775364275`
- **Connected Companion App (same VM):** Postiz (`https://social.136.112.173.189.nip.io`) pulls Instagram/Facebook tokens from ChatbotX hourly via `/opt/postiz/sync_channels_from_chatbotx.sh`.

### How to Inspect the Live Server
```bash
gcloud compute ssh chatbotx-server --project=chatbotx-503911 --zone=us-central1-a --command="sudo docker compose -f /opt/chatbotx/docker-compose.dev.yml ps"
```
Check worker/builder logs on the VM via `sudo docker compose -f /opt/chatbotx/docker-compose.dev.yml logs --tail=100 worker builder`.

## 2. Deployment & Git Workflow
- **Fork Remote (`origin`):** `https://github.com/alvanr-git/ChatbotX.git` (branch `main`)
- **Upstream Remote (`upstream`):** `https://github.com/ChatbotXIO/ChatbotX.git`
- **Automated CI/CD:** Pushing to `origin/main` triggers `.github/workflows/deploy.yml`, which builds Docker images (`builder`, `worker`, `realtime`, `javascript-executor`) to GHCR (`ghcr.io/alvanr-git/chatbotx/*:latest`) and runs `sudo /opt/deploy/zero_downtime_deploy.sh chatbotx` on `chatbotx-server`.
- **Stagger Deploys with Postiz:** Never push `ChatbotX` and `postiz-app` simultaneously. Both share `chatbotx-server` (48 GB disk); push one, wait for its GitHub Actions deploy to finish and prune old images, then push the other so both do not pull multi-GB Docker images at the same time.
- **Always pull first** (`git pull origin main`) before editing and **push immediately** (`git push origin main`) when ready to deploy. Never commit `.env` or secrets.

## 3. Codebase & Agent Conventions
- Follow **[AGENTS.md](./AGENTS.md)** (architecture, invariants 1–27, `pnpm` commands) and **[.agents/rules/](./.agents/rules/)** (`data-access.md`, `git.md`, `no-dynamic-import.md`).
- Read the matching skill in `.agents/skills/<name>/SKILL.md` (mapped in [CLAUDE.md](./CLAUDE.md)) before implementing features, APIs, DB changes, workers, or channel integrations.
- **Custom fork features to preserve on upstream merges:** Username/handle capture (`@username`), segmented Inbox tabs/badges (`All`/`DMs`/`Comments`), invite-only `AllowedInvitationEmails` filter, Instagram comment polling & self-reply capture, and Gemini AI Flow Builder (using current non-deprecated Gemini models via `@google/genai`).
- **Ecosystem reference:** Part of the `PropSpyandCEO` multi-repo ecosystem (`../PropSpyandCEO/contracts/ecosystem.manifest.json`).
