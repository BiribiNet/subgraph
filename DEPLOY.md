# Goldsky release workflow

**Since 2026-12-14 production runs in a new Goldsky account**: project
`project_cmxnhy5374l9v01u92in235ji` ("Default Project"), Arbitrum One only. It
holds exactly one subgraph and one Turbo pipeline:

| Resource | Name |
| --- | --- |
| Subgraph | `biribi-arbitrum-one/prod` (private endpoint only) |
| Turbo pipeline | `biribi-mainnet-webhooks` (`turbo-mainnet-webhooks.yaml`) |

`scripts/goldsky-project.mjs` verifies the project for the chosen subgraph.
Arbitrum Sepolia still uses **brb** (`project_cmfbfxud380il01v04gey3ym6`).
See [the migration section](#new-goldsky-account--2026-12-14).

Every provided Goldsky administrative release entrypoint verifies the active credential's project ID and name before remote work. Use `GOLDSKY_API_TOKEN` (legacy `GOLDSKY_TOKEN` or saved BRB login is supported where indicated). Never print or commit tokens. Raw Goldsky CLI commands bypass these safeguards.

## Existing testnet release

Use Node 22 and immutable dependencies. Choose an unused version explicitly. The manual GitHub release workflow is scoped to `goldsky-testnet`; configure its required reviewers in GitHub settings.

```sh
yarn test:release
yarn check:constants
yarn codegen
yarn graph test -v 0.6.0
yarn build
VERSION=0.1.56 node scripts/goldsky-release.mjs
```

The example version is not a claim about current live state. Submission is immutable and **untagged**. No automatic prod movement or pruning remains in release or legacy sync. Wait for healthy, synced indexing with no errors. Check the actual current prod target in BRB; pass it explicitly to accounting comparison:

```sh
node scripts/validate-deploy.mjs <actual-live-version> <candidate-version>
SUBGRAPH_URL=<candidate-proxy-url> RPC_URL=<same-chain-rpc> node scripts/reconcile-vaults.mjs deployments/arbitrum-sepolia.json
node scripts/goldsky-promote.mjs biribi/<candidate-version> --validated
```

Review accounting/governance changes, save same-block reconciliation evidence and confirm rollback target first. `--validated` acknowledges that review; it is not a replacement for it. Promotion also checks indexing health/sync/errors. Verify the prod alias after promotion and retain prior deployments. Candidate private endpoints need appropriate authentication or a secured proxy. Do not remove endpoint protections to run a check.

## New mainnet release

The 2026-10-15 public candidate in `deployments/arbitrum-one.json` uses one BRB
market and direct keeper automation. It omits AutomationReceiver and includes the
explicit mainnet TipJar. Start block 515103224 is the successful BRB mint/deploy
receipt, before the engine, registry registration and bank creation. Sepolia
source files and `biribi/prod` stay unchanged.

Mainnet preparation generates per-bank `MarketAssetBank*` templates with an indexed
`Transfer.from` topic filter from the canonical market asset/bank pairs. Registration
selects these only when both addresses match; future pairs keep the generic template.
Every new listener also carries its bank in context and rejects other senders before
store access. This avoids processing unrelated USDC/DAI activity during a fresh
reindex while retaining bank payouts, asset decimal normalization and full history.

Mainnet `WithdrawalProcessed` requests transaction receipts. Its net `assetsPaid`
excludes the withdrawal fee: the mainnet adapter deducts only the fee transfer
proven immediately before the matching share burn, separately from the user's net
receipt. Failed fee transfers remain in vault assets. This fixes the historical
2 BRB drift from the two queued withdrawals in transaction
`0x149f812cc1d6937c89d8a4664f9efa46ab746e0b6c9f270180406226d05e4d71`.

For **local compilation/review only**, incomplete handoff evidence can be kept
visible while preparing an isolated candidate:

```sh
node scripts/prepare-environment.mjs deployments/arbitrum-one.json <new-source-directory> --candidate
node scripts/prepare-mainnet-pipelines.mjs deployments/arbitrum-one.json <new-pipeline-directory>
```

`--candidate` never changes deployment flags or contacts Goldsky. Its output is
not launch approval. The generated pipeline templates use separate mainnet names,
`arbitrum_one.raw_logs`, the supplied worker's `/webhook` and `/webhook/payout`,
and `BIRIBI_MAINNET_SCHEDULE` (a separately provisioned Bearer credential).
They preserve the mirror secret placeholder for secure substitution and start
at `latest` to avoid replaying historical events into live clients/keepers.
Dataset reference: https://app.goldsky.com/explore/dataset/raw_logs

Verify the dedicated Arbitrum One project before any remote operation, validate the templates,
review current indexing/service costs, configure isolated mainnet secrets and
record rollback targets. No live pipelines were applied by this preparation.
After publishing an untagged candidate, reconcile market 1, token balances,
placements, revenue and payouts against mainnet receipts before promotion.
Reconcile the actual deployed ABIs/source revisions: bytecode sizes differ from
the dated repository rehearsal and compilation alone cannot establish identity.

Follow [the cross-repository mainnet runbook](../contracts/docs/MAINNET_RUNBOOK.md) and [readiness findings](../contracts/docs/MAINNET_REVIEW_2026-10-09.md). Public launch is held on unresolved security/rehearsal gates.

```sh
node scripts/prepare-environment.mjs ../contracts/deployments/arbitrum-one.json /tmp/biribi-mainnet-release
cd /tmp/biribi-mainnet-release
node node_modules/@graphprotocol/graph-cli/bin/run.js codegen
node node_modules/@graphprotocol/graph-cli/bin/run.js build
```

Return to this repository, then use an unused immutable version:

```sh
GOLDSKY_BUILD_DIR=/tmp/biribi-mainnet-release/build node scripts/goldsky-deploy.mjs biribi-arbitrum-one/1.0.0
# After healthy/synced indexing and reviewed mainnet accounting reconciliation:
node scripts/goldsky-promote.mjs biribi-arbitrum-one/1.0.0 --validated
```

The exporter never patches Sepolia source files. It rewrites every source/template network, address, constant and start block; removes historical Sepolia funders and optional TipJar from the fresh mainnet. Add TipJar explicitly if in scope. First-release reconciliation compares chain events/receipts to the candidate; do not compare mainnet to testnet totals. For subsequent mainnet upgrades, set `GOLDSKY_SUBGRAPH_NAME=biribi-arbitrum-one` and pass explicit live/candidate versions to `validate-deploy.mjs`.

Mainnet Turbo pipelines are a separate provisioning step: new names, mainnet source/addresses and isolated worker/webhook/Ably sinks. Validate before apply. Legacy `sync:pipeline` is testnet-only, requires the CLI login to match the verified credential, fails on Turbo validation errors, and retains rollback versions. Do not use it to provision mainnet.

For the existing mirror pipeline, set `MIRROR_API_SECRET` in this repository's local `.env` to the frontend's `MIRROR_API_SECRET` for `biribi.net`. The sync script URL-encodes it in the mirror sink. The round-watcher uses a separate Worker `WEBHOOK_SECRET` through Goldsky's `BIRIBI_CRE_SCHEDULE` secret; never substitute that credential into the website mirror. Generated `*.applied.yaml` files contain credentials and must not be committed or reused after a secret change.

Deploy requests are not automatically retried after uncertain transport failures. Inspect the BRB dashboard before recovery. Deployment and promotion are deliberately separate operations. Existing `biribi/prod`, Sepolia Turbo pipelines and workers remain test infrastructure.

## Deployed keeper event layout — 2026-10-16

The Arbitrum One candidate records `automation.executorApprovalIndexed: false`
and the raw receipt evidence in its public deployment manifest. Its deployed
authority emits `ExecutorApprovalUpdated(address,bool)` with a non-indexed
executor, unlike the checked-in Sepolia/source ABI. `prepare-environment.mjs`
applies this layout to the isolated authority and MergedEvents ABIs and its
handler signature. `prepare-mainnet-pipelines.mjs` applies the same layout to
the mirror decoder. Source Sepolia ABIs/manifests stay unchanged. Omitting
the override preserves the legacy indexed layout; invalid override scopes fail.

The regression test decodes the actual receipt and proves the indexed layout
cannot decode it. This correction is one observed compatibility fix; it does
not attest all deployed artifacts. Keep candidate flags incomplete until the
remaining release evidence is reconciled.

## Verified deployment ABI profile — 2026-10-17

The canonical three-market manifest now selects abiProfile arbitrum-one-2026-10-15
and cloudflare-keeper mode. Its handoff/source flags preserve the completed
contracts deployment audit; activationApproved remains false. The ten-contract
ABI snapshot is source-checked against solc 0.8.27 artifacts and pinned to the
contracts revision in deployments/arbitrum-one-abi.json.

Mainnet preparation selects complete event layouts, including non-indexed
payments/funder/TipJar logs and the six-parameter WithdrawalProcessed. Its bank
mapping records queue entry on WithdrawalIdentified, payment on Processed and
closure without a payment hash on Skipped. Legacy type-only ABI entries support
shared source compilation, but are never registered as mainnet handlers or
included in the mainnet mirror. Default Sepolia files and handlers are unchanged.

The templates use the existing BIRIBI_MAINNET_KEEPER_WAKE HTTP auth secret when
wake-ups are recorded in the manifest. Generating templates neither applies
pipelines nor changes existing Goldsky deployments. Verify mainnet indexing,
Ably/mirror credentials and the complete live canary before public activation.

## Sepolia restoration and mainnet resubmission — 2026-10-18

Before this release the BRB project listed only `biribi-arbitrum-one/1.1.0`
and its `prod` alias. No `biribi` subgraph remained (the earlier
`biribi/validation-restore-20261017` was gone too), so the website's
`/api/subgraph` proxy returned Goldsky 404.

**Sepolia `biribi/0.2.0`** was released from master commit `5ee1ade` with
`VERSION=0.2.0 node scripts/goldsky-release.mjs`, after `yarn test:release`
(43 tests), `yarn check:constants`, `yarn codegen` and Matchstick 0.6.0
(247 tests). Goldsky accepted deployment
`QmWo4aTAH5bGqMa4w4cs5rZzpV4fWkDRtYGkojhxS5tcuc` (configured start block
284788460; Goldsky reports the preceding block, 284788459, as
`deployment_start_block`; private endpoint on, public off). It reported healthy and synced at once.
The likely cause is that Goldsky reused an existing index for the same
content hash, but this was not verified. The vaults were reconciled against
the private version endpoint with zero tolerance:

```sh
SUBGRAPH_URL=https://api.goldsky.com/api/private/project_cmfbfxud380il01v04gey3ym6/subgraphs/biribi/0.2.0/gn \
SUBGRAPH_AUTH_TOKEN=<BRB credential> node scripts/reconcile-vaults.mjs deployments/arbitrum-sepolia.json
```

At block 320482360 all three markets matched the chain: USDC 10.95,
DAI 6042214.753100490941204629, BRB 1056165.290799055035350443.
`validate-deploy.mjs` had no live baseline to compare against because no
`prod` alias existed. The historical release was then promoted with
`node scripts/goldsky-promote.mjs biribi/0.2.0 --validated`. Readback showed
`biribi/prod` on the same deployment ID, healthy, synced and private-only. The
website proxy (queried with `Origin: https://biribi.net`) answered `_meta` from
that deployment at block 320482470 with `hasIndexingErrors: false`.

**Mainnet `biribi-arbitrum-one/1.1.1`** was built through the isolated
`prepare-environment.mjs deployments/arbitrum-one.json` path. Goldsky rejected
it with HTTP 422: the bundle is identical to the one already deployed as
`1.1.0`, which confirms that no mapping, schema or ABI changed after commit
`56c07d7`. Nothing changed on mainnet; `biribi-arbitrum-one/prod` still targets
`1.1.0` (`QmV6Dv8QFeceY59xBQVFxkUzHegC5a7Mop616njxZFu7km`). Only submit a new
mainnet version when the generated bundle differs.

No deployment was deleted. Rollback for Sepolia: there is no earlier
`biribi` version to fall back to. If `biribi/prod` disappears again while
`biribi/0.2.0` is still healthy, recover that version through the guarded local release check below.
Submitting a new version only helps when its generated bundle differs from
0.2.0; an identical bundle is rejected with HTTP 422, as on mainnet above.

Before recovery, run the manual workflow with `operation=inspect`,
`network=testnet`, `credential_environment=goldsky-testnet` and `version=0.2.0`.
Check the `goldsky-release-status` artifact. A proxy 404 alone does not establish
that a tag is missing. Require `prodPresent=false`, `candidatePresent=true`, and the
healthy, private candidate with the recorded CID above. A null `prodTarget`
alone is ambiguous. If the tag exists, compare `prodIndex` and `prodQueryStatus`
with the candidate before investigating the application's query credentials.
An HTTP 401 during project verification requires a valid admin credential for
the Sepolia project in `goldsky-testnet`. Keep the mainnet environment untouched.

For missing-alias recovery, use `scripts/goldsky-release-check.mjs`
with `RELEASE_NETWORK=testnet`, `RELEASE_OPERATION=restore-testnet` and
`VERSION=0.2.0`, rather than repeating the historical direct promotion command.
The check requires healthy/synced private-only metadata, no indexing errors,
canonical markets, placement receipts, the Sepolia RPC chain and zero-drift
vault reconciliation. It rereads alias metadata immediately before mutation
and refuses to overwrite an existing alias. If `prod` exists, inspect its
exact CID and rollback version and use the normal same-block validation path;
never invent a rollback baseline. Preserve all immutable deployments. This
historical report does not authorize mainnet activation or GitHub Actions.
## Tip statistics and points release gate

The release workflow uses Ubuntu 22.04 because Matchstick 0.6.0 cannot select a
binary on Ubuntu 26. Mainnet validate/promote additionally verifies tip statistics
before any alias mutation. scripts/verify-tip-points.mjs pins an indexed block,
checks the canonical TipJar getters, reconciles each TipSent and BRB Transfer with
its successful receipt, and verifies per-user totals, counts, cumulative 3x points
and authoritative score. It checks the pinned block hash against the same-chain RPC.
The bounded release scan fails closed at 1000 users or tips; extend pagination
before releasing a larger dataset. Existing accounting comparison, zero-tolerance
vault reconciliation and rollback checks remain mandatory. The report records
tipVerification alongside the release status; no credential is included.

## New Goldsky account — 2026-12-14

**Subgraph.** `biribi-arbitrum-one/1.0.0` was built from master `cd8fe21`
through `prepare-environment.mjs deployments/arbitrum-one.json`, deployed with
`goldsky-deploy.mjs` and promoted with `goldsky-promote.mjs ... --validated`.
Deployment `QmYSjk3PErMh3ByXciiytYZi2FF5YVZjk7vmoTzAZB7EN7`, start block
515103224. It reported healthy and 100% synced at once (probably a reused
index of the same content hash; not verified). The website's `SUBGRAPH_API_URL`
points at
`https://api.goldsky.com/api/private/project_cmxnhy5374l9v01u92in235ji/subgraphs/biribi-arbitrum-one/prod/gn`.

**One Turbo pipeline.** The three former pipelines (`biribi-roulette-events`,
`biribi-cre-countdown`, `biribi-keeper-payout`) are merged into
`biribi-mainnet-webhooks` by `scripts/prepare-consolidated-pipeline.mjs`;
the applied result is `turbo-mainnet-webhooks.yaml`. It reads
`arbitrum_one.raw_logs` from `latest` and has three webhook sinks:

| Sink | Target | Goldsky secret | Receiver variable |
| --- | --- | --- | --- |
| `webhook_events` | `https://biribi.net/api/mirror` | `BIRIBI_MAINNET_MIRROR` | Vercel `MIRROR_MAINNET_API_SECRET` (Production) |
| `cre_schedule_webhook` | round-watcher `/webhook` | `BIRIBI_MAINNET_COUNTDOWN` | Worker `MAINNET_COUNTDOWN_WEBHOOK_SECRET` |
| `keeper_payout_webhook` | round-watcher `/webhook/payout` | `BIRIBI_MAINNET_PAYOUT` | Worker `MAINNET_PAYOUT_WEBHOOK_SECRET` |

Each Goldsky secret is `httpauth` with `secretKey: Authorization` and
`secretValue: Bearer <value>`; each receiver stores the bare `<value>` (no
`Bearer `, no whitespace). No credential for the old project was available,
so all three were rotated (64-character values from `bw generate -uln --length 64`).

`goldsky turbo` has no `--token` option and uses the saved CLI login. Run it
with `HOME` pointed at a private temporary directory holding
`.goldsky/auth_token` for this project, so another saved login is not used or
overwritten.

**Shared failure domain.** Checkpoints need an acknowledgement from all three
sinks, and a 401 is non-retriable: one receiver rejecting its secret makes the
whole pipeline exit and restart, which also stops keeper wake-ups. After each
restart it replays from the last checkpoint; the worker coalesces the repeats.

**Rotation order:**

1. Create or update the three Goldsky secrets, then apply the pipeline while
   the old pipelines still serve the receivers.
2. Set Vercel `MIRROR_MAINNET_API_SECRET` (Production) and **redeploy
   production**; saved env values only reach new deployments.
3. Check the website: `POST /api/mirror` with the new bearer and a malformed
   body must answer 400, not 401. Auth runs before parsing, so nothing is
   processed.
4. Only then `wrangler secret put` the two worker secrets on
   `biribi-round-watcher-arbitrum-one`.
5. Confirm the pipeline is `Running` with no 401 in `goldsky turbo logs`, and
   that the worker `/health` shows a new `lastWebhook` after the next bet.
6. Pause or delete the old account's pipelines; after rotation they only
   receive 401s.

On 2026-12-14 step 2 shipped without the redeploy: production answered 401,
the pipeline restart-looped, and round `0x0157` completed only between
restarts. Treat step 3 as a gate.

