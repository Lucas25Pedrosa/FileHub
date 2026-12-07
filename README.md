# FileHub

Version 1.0.0 — personal, owner-only Telegram IPA workflow.

## Architecture
Telegram → Cloudflare Worker / KV → GitHub Actions → private FileHub-Core → Telegram or Google Drive.

The public repository contains only orchestration. Never commit credentials, private file names, URLs, reports or IPA files. Only use content you are authorized to process. Check GitHub Actions usage rules and quotas before running intensive workloads.

## Deployment
Copy `cloudflare/worker.js` into the existing Cloudflare Worker and deploy. Keep the existing webhook at /telegram. Send /start or /help in the owner's private bot chat to refresh the command menu. No webhook re-registration is needed for an existing working setup.

KV binding: FILEHUB_KV.
Cloudflare secrets: GITHUB_TOKEN (Actions write for this repository only), TELEGRAM_BOT_TOKEN, TELEGRAM_OWNER_ID, TELEGRAM_WEBHOOK_SECRET, FILEHUB_WORKER_TOKEN.
GitHub Actions secrets: CORE_TOKEN (Contents read for private Core only), FILEHUB_WORKER_URL, FILEHUB_WORKER_TOKEN, TELEGRAM_BOT_TOKEN, TELEGRAM_API_ID, TELEGRAM_API_HASH, TELEGRAM_OWNER_ID, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN.

## Commands
- /ipa: upload the latest registered IPA, or reply to a registered IPA.
- /link URL: import a direct public HTTPS IPA into Telegram.
- /multiple: confirm two latest IPAs, upload both into one app/version/operation folder.
- /inspect: static report for one IPA.
- /extract: selective technical package and report.
- /compare: confirm two IPAs and create static comparison reports/packages.
- /files: latest two selected IPAs.
- /status: up to ten recent operations; incomplete callbacks are shown as uncertain.
- /retry [code]: repeat a confirmed failed operation using its original inputs. Does not auto-repeat an unknown operation.
- /clear: clear selection only; no file deletions.
- /storage: Google account quota as returned by Drive.
- /help: show commands and refresh private menu.

Successful Drive uploads include the destination path and link. Operation history is retained for up to seven days, IPA registry entries for 30 days, confirmation requests for ten minutes. Older pre-upgrade jobs may expire sooner. Run one transfer at a time: GitHub concurrency can replace an existing pending run when another is queued.

## Maintenance
The sole workflow is transfer.yml; manual input self-test runs offline checks without fetching user files. Telegram custom emoji use plain-text fallbacks. No private content is intentionally written to Actions logs or artifacts.

KV is eventually consistent, not a transactional lock. Confirmation/retry deduplication is best-effort; avoid rapid repeated commands. A failed callback or interrupted runner may leave an operation without a final status. Check the run and destination before resubmitting. Rotate expiring credentials and verify permissions. Deployments are manual; new commands require real-use validation.
