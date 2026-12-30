# Git-based deployment on B

Repository: `https://github.com/alvinMA16/bio-v3.git`, branch `main`.
Server: `qs@neozeppelin.com`. Website: `https://app.storyofme.cn`.

## Related bio2 deployment (remembered server reference)

The existing **bio2 / biography-v2** service is on **`root@47.118.18.96`**
(`ssh root@47.118.18.96`), with Compose in `/root/alvin/biography-v2/deploy`. Its running backend is
`deploy-backend-1` and database is `deploy-db-1`. This is the reference deployment
for the working Aliyun SMS configuration. Use its actual runtime configuration;
the local biography-v2 `.env` contains placeholders and is not authoritative.
Never print credentials or copy unrelated service settings. The bio-v3 production
host remains `qs@neozeppelin.com`; do not deploy bio-v3 over the bio2 service.

Web Agent debugger: `https://app.storyofme.cn/internal/` (`/internal` redirects
to the trailing-slash URL). It uses the same origin's `/api/v1/` HTTP endpoints
and `/api/v1/voice` WebSocket, so conversations, materials and memory use the
real deployed backend. The root entry (`https://app.storyofme.cn/`) presents only the product phone
surface: full-screen on phones, centered in a phone frame on desktop. `/internal/`
retains the debugger. Both entries use the same account authentication and data;
in legacy private-preview mode they require the same gateway login.

## Voice interruption recovery

The shared product voice client requests Screen Wake Lock during calls and releases
it on hangup, interruption or startup failure. Unsupported browsers and rejected
requests still allow calls. Locking the device manually or leaving the foreground
pauses capture; wake lock cannot override those actions.

Disconnected calls have a fixed five-minute recovery window shared by the browser,
mini-program cache and server. A successful reconnection allows a fresh five-minute
window on the next interruption; failed retries do not extend the browser deadline.
The web client estimates a fresh deadline on interruption and calibrates it from
server remaining time during recovery. Updated clients acknowledge media readiness;
until then the server preserves the original deadline across failed handshakes.
Legacy clients retain handshake-based confirmation for compatibility.
After expiry a new call starts; stored messages and manuscripts remain durable.
The UI distinguishes a paused call from retained recording: expired calls show
“上次通话已结束” and “新通话继续讲述” when a recording remains. Explicit hangup
parks retained audio, requiring a separate recording-recovery choice next time.
Explicit hangup skips the grace period. `MEMORY_RECONNECT_SECONDS` is superseded by
the shared contract so environment overrides cannot shorten the server window.
New clients journal unfinished capture audio and checkpoint recognition in PostgreSQL.
Unacknowledged audio survives browser refresh in account-scoped sessionStorage.
A background worker prepares disconnected captures with the existing ASR service,
sealing at most 8 seconds per pass. It also discovers persisted tails after restart;
active calls are excluded unless their heartbeat is older than five minutes. A
failed pass retains all audio and retries after one minute. Authenticated recovery
waits for any in-progress block, reuses its text, and replays only the remaining
unsealed tail; packets are deduplicated by capture/sequence;
unfinished capture remains recoverable even after the call grace window expires.
Starting an independent new call parks the old local capture without deleting it;
new calls do not automatically claim another call’s pending recording. Both clients
pace retained audio and bound uploads by durable acknowledgements.
See `docs/realtime-voice.md` for storage semantics and device limitations.

Same-call recovery skips the new-call greeting. Interrupted Agent work is paused
in the account-scoped session snapshot (`task.json` alongside SDK history), and
resumes only for the same call after an unexpected transport interruption.
Explicit cancel/hangup, completed work and independent new calls do not auto-resume.
A retained capture takes precedence over task continuation. Resumed tasks reuse
persisted tool results and verify the latest document before further edits.
Long edits are instructed to save complete sections in version-checked batches;
each saved version remains available through document history. This reduces time
to the first visible edit, but does not promise a lower total generation time.


## Publish

Commit and push the desired changes first. A release must be an exact 40-character
commit SHA reachable from `origin/main`. Do not copy local source files to B.

```sh
# Local checkout: inspect changes, test, commit, then push.
pnpm typecheck
pnpm test
pnpm build
git push origin main
git rev-parse HEAD

# On B, update the clean control checkout, then deploy that exact SHA.
cd /srv/bio-v3/repository
git pull --ff-only origin main
bash infra/production/deploy.sh <full-commit-sha>
```

`deploy.sh` fetches Git, creates a clean detached worktree, builds an image tagged
and labeled with the SHA, and runs mandatory typechecks/database tests inside that exact image without
production credentials. A startup probe also runs as the production user before
touching the live service. It extracts the web build outside the checkout, backs up
data, updates Docker Compose, waits for health, switches release links, renders
Nginx from the versioned template, and installs the versioned backup/renewal scripts.
A deployment lock prevents overlapping releases. Failures during activation attempt
to restore the previous application image, links, environment and Nginx config.

Updates restart the one API instance and interrupt active calls. Schedule releases
outside calls. Application rollback does not revert database migrations: review
schema compatibility before deploying an older commit. Backups are taken before
activation. There is no automatic deployment on push; invoke the script deliberately.

## Mandatory release checks

`deploy.sh` invokes `test-image.sh` before backup or activation. It creates a unique
Docker internal network and PostgreSQL 17 container with a temporary in-memory data
volume. No host port, production volume, production env file, or external network
is available to the check container. The test database uses trust authentication
only on this temporary isolated network; this does not change production authentication.
Containers and network are removed on success, failure, or termination.

The exact built application image runs typechecks and `pnpm test:release`. This
command requires both `AUTH_TEST_DATABASE_URL` and `MEMORY_TEST_DATABASE_URL`, runs
the built API's complete test suite, and rejects any failed, skipped, or TODO API
test. Web, mini program and release-gate regression tests must also pass. An
unavailable database fails the gate; it never falls back to a production database.
Ordinary `pnpm test` still permits missing local test databases for quick development
and is **not** the release gate. `test:release` expects API dist to be built first.

To verify an already-built image locally without activating a release:

```sh
bash infra/production/test-image.sh bio-v3:<sha>
```

The check containers are limited to 2 GiB / 2 CPUs for tests and 512 MiB / 1 CPU
for PostgreSQL. Database readiness has a 30-attempt timeout. The separate production-user
runtime smoke check still runs with `--network none` after these tests; it permits
about 30 seconds of startup polling and passes immediately once healthy.

## Dependency cache and deployment cost

BuildKit caches stable layers for Debian packages and pnpm itself. APT package
archives also use a cache mount, so a rebuilt system layer can reuse downloads;
APT continues to validate packages against signed repository metadata. Dependency
installation copies only workspace manifests and the lockfile; changing application
source does not invalidate this layer. A BuildKit pnpm store cache also reuses
already-downloaded packages when manifests or the lockfile change. The Git revision
label is placed last, so a new SHA alone cannot invalidate installation or compilation.

- Source-only changes: reuse installed dependencies, then compile the new code.
- Dependency changes: run frozen-lockfile installation using cached packages; fetch
  missing packages as needed.
- First build, base-image updates, or cache deletion: expect downloads again.
- Verification containers use installed dependencies and do not run `pnpm install`.
  They check compiled API artifacts without rebuilding the API test target.

Deployment logs report image-build and release-check durations separately, so cache improvements can be measured without confusing them with verification time.

Cache is local to the server's Docker builder, not a promise of offline builds.
Do not routinely use `--no-cache`, force pulls, or prune the pnpm store between
releases. Keep disk headroom for build layers, release images and backups; reclaim
only reviewed obsolete releases while retaining rollback versions and all data volumes.
Never run broad `docker system prune --volumes` on this shared host.

## Gemini network configuration

The application already supports Google's native Gemini API through Pi. Like A,
B can reach `https://generativelanguage.googleapis.com/v1beta` through the existing
host HTTP proxy at port 8118. Compose maps `host.docker.internal` to the Docker
host; Node 24 honors the proxy when `NODE_USE_ENV_PROXY=1` is set at startup.
Configure these private runtime values in `shared/production.env` when enabling it:

```dotenv
MODEL_PROVIDER=gemini
GEMINI_BASE_URL=https://generativelanguage.googleapis.com/v1beta
GEMINI_MODEL=<validated Agent-capable Gemini model>
GEMINI_API_KEY=<private key, never commit>
NODE_USE_ENV_PROXY=1
HTTPS_PROXY=http://host.docker.internal:8118
NO_PROXY=localhost,127.0.0.1,::1,db,host.docker.internal,.aliyuncs.com,.deepseek.com,.bytedance.com,.volces.com
```

Do not replace the API base URL with the proxy URL. The proxy carries HTTPS
CONNECT tunnels; TLS still terminates at Google. Qwen, DeepSeek and voice provider
domains listed in `NO_PROXY` keep their direct route. Recreate the API container
after environment changes; a plain container restart retains its old environment.
Validate real streaming and tool calls before switching the default model.
For `gemini-3.8-flash` and `gemini-4-hydrogen`, the model adapter selects LOW thinking for both interactive
sessions and memory organization because these models reject the MINIMAL level Pi sends
when thinking is off. `gemini-helium` (default) and earlier Gemini Flash models use MINIMAL thinking.

Interactive Gemini sessions enable native Google Search by default. Set
`GEMINI_GOOGLE_SEARCH_ENABLED=false` to disable it, including when using a model
or gateway without support for combining built-in tools and function calling.
The request includes `toolConfig.includeServerSideToolInvocations=true`, required
by Google for that combination. Background memory processing does not use search.
Search-query charges are additional and are not included in the token-cost display.

## Verify alignment

```sh
bash /srv/bio-v3/current/infra/production/verify.sh
git -C /srv/bio-v3/current status --short
git -C /srv/bio-v3/current rev-parse HEAD
```

Verification compares the clean Git checkout, container image ID/revision label,
web revision, rendered Nginx config, installed backup schedule/script and renewal
hook. It also checks API/database health. Source changes must be committed locally,
pushed and deployed; never edit an active server checkout or a running container.
Generated files and persistent data must not be placed in release worktrees.

## What belongs in Git

| Tracked in Git | Kept outside Git on B |
| --- | --- |
| Application code and assets | Model/voice keys, database password, owner token |
| Dockerfile and Compose config | Password hash and TLS certificates |
| Nginx template and renderer | Rendered Nginx config containing the private token |
| Deploy/verify/backup/renewal scripts | Database, uploads, logs, backups and build output |

Environment values can differ by environment; server code must match its deployed
commit. `production.env` is intentionally not copied from Git or baked into images.

## Server layout

- `/srv/bio-v3/repository`: clean Git control checkout tracking `main`.
- `/srv/bio-v3/releases/<sha>`: detached Git worktree for that release.
- `/srv/bio-v3/current`: active code worktree symlink.
- `/srv/bio-v3/web/<sha>` and `web/current`: generated static web output.
- `/srv/bio-v3/shared/production.env`: private API settings, mode 600.
- `/srv/bio-v3/shared/compose.env`: active image SHA and database password, mode 600.
- `/srv/bio-v3/data/agent`: persistent uploads, SDK files and traces.
- `/srv/bio-v3/data/postgres`: dedicated PostgreSQL 17 data.
- `/srv/bio-v3/backups`: 14 days of local nightly backups; copy off-server for disaster recovery.
- `/data`: initialized 100 GiB data disk (`/dev/nvme1n1`, UUID `e8ed44c2-52c4-4269-87e3-11ac7ca1817f`).
- `/data/docker` and `/data/containerd`: container storage, bind-mounted at the original `/var/lib/docker` and `/var/lib/containerd` paths. Both services require these mounts before starting.
- `/data/migrations/docker-20260917`: root-only migration inventory, configuration snapshots, database dumps and verification records.
- `/etc/nginx/sites-available/bio-v3`: rendered private HTTPS gateway.
- `/etc/nginx/bio-v3.htpasswd`: private preview login hash.

The original pre-Git release may remain as an inactive rollback snapshot; `current`
and the running image must reference a Git release after migration.

## Runtime and access

This is a single-owner private preview. Nginx Basic authentication protects static
files and every API route. After authentication, Nginx supplies the owner bearer
token to the API, including WebSocket upgrades. Do not expose port 3100 publicly or
remove gateway authentication: materials do not yet have multi-user isolation.
This deployment does not publish the WeChat mini program or import old product data.

The API uses Node 24, runs as the node user, and has a 1 GiB memory / 1.5 CPU limit.
PostgreSQL has a 512 MiB / 1 CPU limit. Only API localhost port 3100 is published.
The 100 GiB disk was initialized and container storage migrated on 2026-09-17;
it is in active use and must not be formatted. See the [storage record](../../docs/storage-assessment-2026-09-17.md). Container logs rotate
at 3 × 10 MB. Certbot handles certificate renewal, followed by the tracked reload hook.

```sh
cd /srv/bio-v3/current
docker compose --env-file /srv/bio-v3/shared/compose.env -f infra/production/compose.yml ps
docker compose --env-file /srv/bio-v3/shared/compose.env -f infra/production/compose.yml logs --tail=100 api
sudo /usr/local/sbin/bio-v3-backup
```

Nightly backups copy files while the service is live; stop incoming writes for a
fully consistent cross-store snapshot. Local private credentials and test logs live
in ignored `.deploy-private/` and must never be committed.

## Phone account rollout

Phone accounts are available behind `AUTH_ENABLED=true`; see [accounts](../../docs/accounts.md)
for database, SMS sign/template, key and trusted-proxy configuration. In this mode the
Nginx renderer removes private-preview Basic Auth and forwards client Authorization
without substituting the owner token. With the flag absent/false, the existing private
preview remains unchanged. Existing owner records are not assigned to new phone
accounts automatically. Configure and verify real SMS before activating this switch.

## UI assets on OSS

The Web debugger loads artwork through `/api/v1/ui-assets/<filename>` and a signed
CDN redirect. Set `ASSET_CDN_DOMAIN` and `ASSET_CDN_PRIVATE_KEY` in the private
production environment before deploying this integration. The API signs only the
published UI-asset allowlist, not arbitrary objects. Publishing new asset versions,
the Calendar reference and directory ownership are documented in
[OSS artwork](../oss/README.md). Keep old object versions for rollback.

## Gemini stable-prefix cache

Native Gemini sessions append fresh `bio_runtime_context` after conversation/tool
history so both implicit and explicit prefix caches remain stable. For models that expose
`createCachedContent` (such as `gemini-3.8-flash`), explicit caching is enabled by default; set
`GEMINI_CONTEXT_CACHE_ENABLED=false` to disable explicit caching while retaining
the context layout. Gemini 4 / Helium models (`gemini-helium`, `gemini-4-*`) use automatic
implicit caching and skip explicit `caches.create` calls automatically. Stable system instructions, tool configuration and a historical
prefix are prepared in the background after a successful completion. Dynamic
runtime state remains outside the cache. Caches have a 10-minute TTL and are
isolated by account/conversation, model, endpoint and credential. Prefix changes
invalidate reuse; substantial history growth (at least 2,048 additional tokens)
can trigger background replacement. Cache failures before any partial output
fall back once to a full request; cancellation and partial output never replay.

`model.cache` trace events show preparation/reuse/invalidation/fallback without
prompt text or cache resource IDs. Confirm actual usage with `model.response`
cacheRead metrics. Cache creation does not imply immediate reuse on the next call,
and cache hits do not guarantee lower voice latency. See
`docs/gemini-cache-experiment-2026-09-21.md` for the append-only experiment history
and implementation decision. Normal shutdown and idle eviction attempt deletion;
remote TTL bounds retention after a crash or deletion failure.
