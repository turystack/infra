<div align="center">
  <a href="https://tury.dev"><img src="https://tury.dev/logo.svg" alt="Turystack" width="88" height="88" /></a>
  <h1>@turystack/infra</h1>
  <p>Deploys a Turystack project to AWS from one typed declaration.</p>
  <p>
    <a href="https://www.npmjs.com/package/@turystack/infra"><img src="https://img.shields.io/npm/v/@turystack/infra" alt="npm version" /></a>
    <a href="https://github.com/turystack/infra/actions/workflows/typecheck.yml"><img src="https://github.com/turystack/infra/actions/workflows/typecheck.yml/badge.svg?branch=main" alt="Typecheck and Lint" /></a>
    <a href="https://github.com/turystack/infra/actions/workflows/tests.yml"><img src="https://github.com/turystack/infra/actions/workflows/tests.yml/badge.svg?branch=main" alt="Tests" /></a>
    <a href="https://github.com/turystack/infra/actions/workflows/build.yml"><img src="https://github.com/turystack/infra/actions/workflows/build.yml/badge.svg?branch=main" alt="Build" /></a>
    <a href="https://github.com/turystack/infra/actions/workflows/tests.yml"><img src="https://img.shields.io/badge/coverage-%E2%89%A585%25%20per%20file-brightgreen" alt="Coverage of at least 85% in every file" /></a>
    <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript" /></a>
    <a href="https://github.com/turystack/infra/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>
    <a href="https://tury.dev/libs/infra">Documentation</a> ·
    <a href="https://www.npmjs.com/package/@turystack/infra">npm</a> ·
    <a href="https://github.com/turystack/infra/issues">Issues</a>
  </p>
</div>

## What it solves

Deploys a Turystack project to AWS from one typed declaration,
`infra/infra.ts`. Pulumi runs underneath through its Automation API: the
project writes no `Pulumi.yaml` and no program. One stack per stage; the
stage always comes from `--stage`, never from a default.

- **One file:** `infra/infra.ts` declares the API, the sites, the database and the workers.
- **No Pulumi program to write:** Pulumi runs underneath, through its Automation API.
- **One stack per stage**, and `--stage` is always explicit.
- **One rule for names:** `<stage>-<project>-<name>-<type>`, cut with a hash at the limits of AWS.

## Installation

```bash
pnpm add -D @turystack/infra
```

It installs the `turystack-infra` command.

## Usage

```ts
// infra/infra.ts
import { amplify, defineInfra, network, postgres, redis, service, site } from '@turystack/infra'

export default defineInfra({
  api: service({ app: 'api', migrate: 'pnpm -w run database:migrate' }), // or one per database: Migrations
  blueprint: amplify({ app: 'blueprint' }),
  cache: redis(),
  database: postgres(),
  domain: { zone: 'acme.com' },          // optional: without it, AWS addresses; create: true when bought outside AWS
  network: network(),
  pages: { landing: amplify({ app: 'landing', apex: true }) }, // optional: more Next.js apps on Amplify
  project: 'acme',
  region: 'us-east-1',
  repository: 'acme-org/acme',           // whose workflows may deploy; bootstrap needs it
  secrets: ['ACCESS_SECRET', 'TEST_API_KEY', 'TEST_EMAIL_DOMAIN'],
  sites: {
    auth: site({ app: 'auth', signIn: true }),
    console: site({ app: 'console' }),
  },
})
```

A site reads its public keys from `/config.json`: `site({ app: 'console',
publicKeys: { stripePublishableKey: 'STRIPE_PUBLISHABLE_KEY' } })` writes the
SSM value of `STRIPE_PUBLISHABLE_KEY` in that field, for that site only. Every
visitor can read the file, so a name that says secret, token, password or
private is refused. A key SSM does not hold for the stage is left out of the
file, and `up` names it: the site reads the field as absent.

A value may differ by stage: `{ prd: 'db.t4g.medium', default: 'db.t4g.micro' }`.

### Turning an app off

`service()`, `site()`, `amplify()` and `workers()` take `enabled` (`true` when
left out): `amplify({ app: 'blueprint', enabled: false })` stays declared, and
no command creates it, asks for anything of it or deploys it — `bootstrap`
wants no GitHub token and makes no Amplify app, `up` wants none of its secrets.
A page of `pages` turns off the same way.
What holds data (`postgres()`, `redis()`, buckets) has no `enabled`.
`@turystack/pipeline` drops its deploy from the same line.

- **Off after it was deployed is a removal:** `preview --stage <stage>` counts
  it, `up` does it. Run that `up` before any `bootstrap`, which takes back the
  grants the removal uses. The workers' functions are not this package's: run
  `nestjs-events remove --stage <stage> --yes` before the `up` that takes their role.
- **The Amplify app stays.** It is protected and took a token to create, so
  `bootstrap` keeps the ones that exist, says so, and creates no other; `up`
  removes the branch and the domain.
- **A site off keeps its address.** The API does not boot without
  `<APP>_ORIGIN` or `AUTH_APP_URL`, so the stage still writes where the site
  will live; without a `domain` there is no such address, and the declaration
  is refused.
- **Refused, naming the entry to change:** the API off while a site is on (it
  reads the API's address from `/config.json`), the sign-in site off while
  another is on, and the workers off with `realtime()` or a `'serverless'` API.

### Declared stages

`stages` names the stages the project deploys: `dev`, `stg` and `prd`
without it, or any names of its own — `['dev', 'qa', 'prd']` — of at most 12
lowercase letters and digits (never `default`, `e2e`, `local` or `shared`).
A change travels through them in promotion order (`declaredStages`): `dev`,
the project's own as written, `stg`, `prd`. A stage of its own behaves as
`stg` does: a Release deploys it, the Nightly checks it, it sends from
`<stage>.<domain>` and its sites are `<stage>-<app>.<domain>`.
`defineInfra({ stages: ['prd'] })` is a project that runs in production and
on developer machines only. Everything else then knows only those stages:

- `bootstrap` creates the deploy role, test role, permissions boundary,
  Amplify app and GitHub environments of each declared stage only;
- the **build stage** (`buildStage`) is the first in promotion order — `dev`, or
  `prd` alone: its deploy role alone writes artifacts and pushes images, and
  without `dev` it also trusts Main at the base branch, whose App Build
  stores the commit's artifacts with it (`deployRoleWorkflows`) — Main then
  deploys nothing, a Release promotes;
- the preview role, and the pull request's Infra Preview, exist only with
  `dev`: it reads the `dev` stack, and no pull request reads another stage's
  state;
- `--stage` takes only a declared stage, `infraProblems` checks `PerStage`
  values only on them, and the architecture document lists only them.

`email()` — which sends from the zone of `domain`, or
`email({ identity })` for the zone or a name under it (`mail.acme.com`);
`defineInfra` gives `email()` the zone as its identity, and without a
`domain` the declaration is refused — and `workers({ app })` are optional, and so are
`baseBranch` (`main` by default; `@turystack/pipeline` holds its own to the
same name) and `releaseApprovers` (the GitHub logins that
bypass the rulesets; without it, the person who runs `bootstrap`).

### A new AWS account

A new account cannot do everything on its first day, and AWS takes from hours
to days to free it. Ask on the day the account is opened:

```bash
turystack-infra account
```

It asks AWS about each thing `infra/infra.ts` uses, creates nothing, and exits
1 while something is blocked. `bootstrap` prints the same list. Run it with a
person's credentials: no deploy role reads all of it.

```
✗ CloudFront: AWS has not verified the account, and refuses every distribution…
✗ SES: in the sandbox: it sends only to verified addresses, 200 messages a day…
! Lambda: 10 at once, for every function of the account (AWS's default is 1000)…
✓ SQS: answers
```

| What | What a new account gets | Who frees it |
|---|---|---|
| CloudFront | may refuse every distribution until AWS verifies the account | a support case, Account and billing. Meanwhile a site or the storage can be served by Cloudflare (`hosting: 'cloudflare'`) |
| SES | the sandbox: verified addresses only, 200 messages a day | production access, in the SES console (step 5 below) |
| Lambda | as few as 10 executions at once, for every function | Service Quotas, "Concurrent executions" |
| EC2, with a host | a few vCPUs | Service Quotas, "Running On-Demand Standard instances" |
| Fargate | a few vCPUs | Service Quotas, "Fargate On-Demand vCPU resource count" |
| Amplify, Route 53, API Gateway, ECS, RDS, SQS, EventBridge | one read of each the project uses | AWS's answer is printed |

- **CloudFront has no read that tells.** The command asks for a distribution
  with a certificate that does not exist: AWS refuses it always, and an account
  it has not verified it refuses with another message.
- **One region:** an account opened with AWS's new sign-up may work only in the
  region chosen there. `bootstrap` reads `region` before it creates anything
  and stops with what to change. With a `domain`, ACM in `us-east-1` must be
  allowed too: CloudFront reads the sites' certificates only there. The budget's
  daily report calls Cost Explorer, whose one endpoint is `us-east-1`.

### A deploy of the workers that died

SST locks a stage's workers while it deploys them. When the machine dies in
the middle, the lock stays and refuses every deploy after it.
`@turystack/pipeline` runs `release-lock` before each deploy of the workers:

```bash
turystack-infra release-lock --stage prd          # a lock older than 30 minutes
turystack-infra release-lock --stage prd --force  # any lock: sure that its deploy died
```

A deploy's job ends at 30 minutes, so an older lock belongs to none. A newer
one is kept and the command exits 1, with whose it is and since when.

### A domain bought outside AWS

`domain: { zone: 'acme.com', create: true }` serves both cases (`create` is
`false` by default: the zone is only looked up). A zone the account already
has — the domain bought in Route 53, or a zone made by hand — is used as it
is, never doubled: the `turystack:project` tag tells the project's own.
Without one, `bootstrap` creates the public hosted zone once — protected and
kept on removal, since its four name servers are what the registrar points
at — writes them to SSM (`/<project>/DOMAIN_NAME_SERVERS`, a StringList)
and prints them; every stage's `up` keeps finding the zone by name. The
order, because ACM's DNS validation and SES's DKIM verification only
complete once the domain answers through the zone:

1. `turystack-infra bootstrap` (with `repository` set) — it ends with the
   four name servers to set.
2. At the registrar, replace the domain's name servers with those four
   (all four, nothing else; remove any DNSSEC/DS record first). Route 53:
   "update the registration for the domain to use these four name servers"
   ([Route 53 guide](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/migrate-dns-domain-in-use.html)).
3. Wait for it to propagate: resolvers may keep the registrar's old NS
   records up to their TTL, typically two days (same guide).
   `turystack-infra domain` prints the zone's name servers and whether the
   public resolvers (1.1.1.1, 8.8.8.8) answer through them yet; it exits 1
   until they do.
4. `turystack-infra up --stage <stage>`. Before Pulumi it runs the same
   check (`requireDelegation`): no NS answer, other name servers, or
   SERVFAIL (a DS record left at the registrar) stop it with the name
   servers to set, rather than leaving a certificate's validation to wait
   until it times out. When the resolvers cannot be reached at all (no
   network), it only warns and goes on. The check sees what public
   resolvers have cached — the propagation itself.
5. SES's sandbox, by hand, once per region: a new account sends only to
   verified addresses, 200 messages a day. Request production access in the
   SES console (Account dashboard → Get set up → Request production
   access) or `aws sesv2 put-account-details --production-access-enabled
   --mail-type TRANSACTIONAL --website-url https://<zone> …`
   ([SES guide](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html));
   AWS answers within about 96 hours.
6. The main domain's DMARC, by hand: `prd` sends from the zone itself, whose
   policy is the organisation's, so no stage writes it. Add a TXT record
   `_dmarc.<zone>`; the SES guide's rollout starts at `p=none` and ends at
   `p=reject`, "best for new domains"
   ([SES guide](https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dmarc.html)) —
   for a new domain that only SES sends from, `v=DMARC1; p=reject; adkim=s;
   rua=mailto:dmarc@<zone>` (the stages' own subdomains already publish
   `v=DMARC1; p=reject; adkim=s`).

Unproven until a real registrar: that `bootstrap` (which writes the test
inbox's DKIM and MX records in the new zone and creates its SES identity)
completes before the delegation — it does not wait for SES's verification.

## Resource names

Every resource name is `<stage>-<project>-<name>-<type>`, the type always
last. `awsResourceName(stage, project, name, type)` (exported, and at
`@turystack/infra/names` without Pulumi) is the one implementation;
`@turystack/nestjs-events` keeps a copy for its CLI and SST stack — it
depends on neither this package nor this one on it — held identical by its
parity test, which imports `@turystack/infra/names`.

| Type | AWS limit | Example |
|---|---|---|
| `bus` | 256 | `dev-acme-bus` |
| `role` | 64 | `dev-acme-workers-role` (`workersRoleName`) — the one workers role |
| `fn`, `rule`, `sch` | 64 | `prd-acme-ntf-send-notification-fn` (`workersResourceName`) |
| `q`, `dlq` | 80 | `prd-acme-trl-translate-content-q` |
| `bucket` | 63 | `dev-acme-files-1a2b3c-bucket` |

Past the limit the name keeps `<stage>-<project>-` and `-<type>`, cuts the
middle and puts the first 4 hex characters of the sha256 of the full name
before the type: `mariaeduarda-acme-marketplace-ntf-notify-organization-me-6388-fn`
(64). The stage is at most 12 lowercase letters and digits — no `-`, which
separates it from the project — and the project at most 16 (`STAGE` in
`@turystack/nestjs-config/env` takes any such stage; this package deploys the
declared ones, and a developer's own stage, `joao`, exists only as the
workers' `nestjs-events dev`). The other names of this package (the
API, sites, the test inbox) keep their own spelling for now.

### Workers names

A workers handler's resources are `<stage>-<project>-<dom>-<handler>-<type>`
(`workersResourceName(stage, project, dom, handler, type)`), the type one of
`fn`, `q`, `dlq`, `rule` and `sch`:

- `<dom>` is the 3-letter code of the handler's domain — the domain's
  business-rule id prefix, lowercased (`BIL-14` → `bil`). The project
  declares one per package of `domains/` in its root `package.json`:
  `"turystack": { "domainCodes": { "billing": "bil", "billing-catalog": "cat" } }`.
  A handler under `apps/workers/src/domains/<domain>/` takes its domain's
  code; a library's consumer takes its fixed one (`LIBRARY_DOMAIN_CODES`):
  `notifications/` → `ntf`, `database-translation/` → `trl`.
- `<handler>` is the handler's intent in kebab-case, at most 25 characters
  (`HANDLER_NAME_MAX_LENGTH`, `gate:handler-name-length`). With a stage of
  at most 12 and a project of at most 16, every name of a 64-character type
  then fits whole: `mariaeduarda-acme-bil-expire-checkout-sessions-sch`
  (50). The hash above stays only as a safety net.
- `workersBundleName(dom, handler)` is the one spelling of `<dom>-<handler>`:
  the middle of every resource name and the handler's bundle,
  `<dom>-<handler>.mjs`, Lambda handler `<dom>-<handler>.handler` — no dot
  inside it, since the runtime cuts the module name at the first dot.
- The role stays `<stage>-<project>-workers-role`: one role for the whole
  workers app, never one per domain or per function.

**Migrating a deployed stack.** A stage deployed under the previous names
(`<stage>-<project>-workers-<handler>-fn`, `-queue`, `-schedule`) gets its
functions, queues, rules and schedules recreated under the new ones on the
next deploy. The old functions, rules and schedules are removed; the old
queues and dead-letter queues leave the stack but stay in AWS (retained),
and nothing reads them any more. Drain every queue and dead-letter queue of
the stage first, then delete the old ones.

## What a stage gets

| Piece | Resources | Writes to `/<stage>/<project>/` |
|---|---|---|
| `network()` | VPC, public and private subnets per zone, NAT (one, or one per zone in `prd`, or the host), S3 gateway endpoint; with `host`, the stage's host (below) | `EGRESS_IPS` |
| `postgres()` | RDS PostgreSQL, private, encrypted, protected and kept on removal; with `runtime: 'host'`, Postgres and PgBouncer on the host (below) | `DATABASE_URL` (SecureString); on the host also `DATABASE_DIRECT_URL` |
| `redis()` | ElastiCache Valkey/Redis, TLS in transit | `REDIS_URL` (SecureString) |
| `service()` | ECS Fargate — or, with `runtime: 'host'`, ECS on the host; or, with `'serverless'`, one Lambda per audience and domain (below) — with **no load balancer**: API Gateway HTTP API → VPC Link → Cloud Map (SRV); a migration task definition with the same image; log group; autoscaling when `maximum > minimum` | `API_URL` |
| `site()` | private S3 bucket (versioned) behind CloudFront with OAC — or on Cloudflare Pages (below) — SPA fallback, `/config.json` (`{ apiBaseUrl, origins, stage }`) | `AUTH_APP_URL` or `<APP>_ORIGIN` |
| `amplify()` | the branch (`main` by default) of the stage's Amplify Hosting app — the app is `bootstrap`'s — auto-build off, its secrets read from SSM, the stage's host when the zone exists | `BLUEPRINT_URL` (`BLUEPRINT_AMPLIFY_APP_ID` is `bootstrap`'s); a page of `pages`, `<APP>_URL` and `<APP>_ORIGIN` (`<APP>_AMPLIFY_APP_ID`) |
| `workers()` | the workers' role and security group | `WORKERS_ROLE_ARN`, `WORKERS_VPC_SUBNETS`, `WORKERS_VPC_SECURITY_GROUPS` |
| `realtime()` | one AppSync Events API `<stage>-<project>-realtime` with one channel namespace per declared entry (`user` and `chat` by default): IAM publishes, a Lambda authorizer (`<stage>-<project>-realtime-authorizer-fn`, the workers' role and network) lets apps connect and subscribe; needs `workers()` — below | `REALTIME_EVENTS_ENDPOINT`, `REALTIME_EVENTS_REGION`, `REALTIME_EVENTS_WEBSOCKET_ENDPOINT`, `REALTIME_EVENTS_NAMESPACES` |
| `storage()` | the files people send: one private S3 bucket, kept on removal; its public contexts answer at `static.<zone>` (below) | `BUCKET_NAME`, `CDN_BASE_URL` |
| `email()` | SES configuration set and identity per stage (`<stage>.<domain>` outside `prd`), verified by its three Easy DKIM CNAMEs in the zone; outside `prd`, the stage's own sending subdomain also publishes `_dmarc.<identity>` = `v=DMARC1; p=reject; adkim=s`; needs `domain.zone` | `SES_CONFIGURATION_SET`, `EMAIL_FROM`, `TEST_EMAIL_DOMAIN`, `TEST_INBOX_BUCKET` (the test inbox is `bootstrap`'s, below) |

Every name is spelled by one catalogue (`names.ts`): resources
`<stage>-<project>-<name>`, parameters `/<stage>/<project>/<KEY>` with the keys
of `@turystack/nestjs-config/env`, bucket names suffixed with the same hash
`@turystack/nestjs-events` uses. Hosts outside `prd` are `<stage>-<name>.<zone>`.

### Container Insights

CloudWatch Container Insights — CPU, memory and network of each ECS service —
is **off by default**: CloudWatch charges it per metric, and no alarm of this
package reads it. Turn it on for every stage, or per stage:

```ts
export default defineInfra({
  // …
  containerInsights: { default: false, prd: true },
})
```

The setting is written either way, so taking it out turns it off on the next
`up`.

### Sites on Cloudflare Pages

A site is served by CloudFront unless it says otherwise:

```ts
export default defineInfra({
  // …
  sites: {
    console: site({ app: 'console', hosting: 'cloudflare' }),
  },
})
```

`up` then creates one Pages project per site and stage
(`<stage>-<project>-site-<app>`), adds the site's host to it and points a CNAME
of the Route 53 zone at it — the domain never leaves AWS. There is no
distribution and no certificate. `deploy-site` keeps the files in the site's
bucket and uploads the same ones, with the `config.json` of that bucket, as the
project's production deployment. So a change to `/config.json` reaches the site
on its next `deploy-site`, not on `up`.

What it needs, once:

1. An API token whose one permission is **Account › Cloudflare Pages › Edit**,
   in SSM for each stage: `aws ssm put-parameter --region <region> --type SecureString --name /<stage>/<project>/CLOUDFLARE_API_TOKEN --value '<token>'`.
2. The account's id, the 32 characters in its dashboard address, beside it:
   `aws ssm put-parameter --region <region> --type String --name /<stage>/<project>/CLOUDFLARE_ACCOUNT_ID --value <id>`.
   `up` refuses to run without the two.
3. `wrangler` in the project's `devDependencies`: `deploy-site` runs it, and `up`
   with `storage()`.

**Moving a site.** Changing `hosting` alone leaves the address without the site
for some minutes: `up` moves it before `deploy-site` fills the new place. To
avoid that, first publish to both, then swap:

```ts
site({ app: 'console', hosting: 'cloudflare', standby: 'cloudfront' }) // both ready, Cloudflare answers
site({ app: 'console', hosting: 'cloudfront', standby: 'cloudflare' }) // both ready, CloudFront answers
```

Towards CloudFront the certificate is ready before the swap. Towards Cloudflare
it is issued only once the CNAME points there, so the first minutes may refuse
HTTPS. Drop `standby` when the move is settled.

Pages answers a missing asset with `index.html`, so hashed assets are cached for
four hours there, not for a year.

### Files people send

```ts
storage: storage({ hosting: 'cloudflare' }) // CloudFront when left out
```

One bucket per stage, `<stage>-<project>-storage-<hash>`, which
`@turystack/nestjs-storage` reads as `BUCKET_NAME`. Uploads and private downloads
go straight to S3 with an address the API signs. Public files answer at
`static.<zone>` (`CDN_BASE_URL`, `subdomain` to change it).

**What is public is said once**, in the API's catalogue:
`apps/<api>/src/storage/storage.contexts.ts`. `turystack-infra` reads each
context's `visibility`, `owner` and `slug` there and opens those keys alone. It
reads the file as text, so write them out: a spread, a constant or a
`buildFinalKey` in a public context is refused. A context that changes visibility
reaches the bucket on the next `up`.

- **On Cloudflare**, `up` creates a Pages project and uploads the code that answers
  the host. The bucket's policy lets anyone read the public keys, and only them.
- **On CloudFront**, the distribution alone reads those keys.

The address is the same on both: moving changes no link already saved. An upload
nobody confirms leaves `temp/` after two days. An API that reads `BUCKET_NAME`
with no `storage()` is refused before anything is deployed.

### The variables the API gets

A catalogued name reaches the API when the stage writes it or `secrets` lists
it. The project's own names — a payment provider's key, a search provider's
choice — are listed nowhere: `turystack-infra` reads them from
`defineConfigSchema({ … })` in `apps/<api>/src/config/config.schema.ts`, as
text, since `up` runs on a checkout with no build. Put each in SSM at
`/<stage>/<project>/<NAME>`:

- one the schema does not take unset stops `up` while it is missing, with the
  command that puts it;
- one with a default, or optional, is named in a warning and the API starts
  without it.

### What the running code may touch

The API's task role and the workers' role carry one inline policy each,
`applicationPolicy`: `events:PutEvents` on the stage's buses, the data
actions on its DynamoDB tables and indexes, its buckets' objects — never a
site's, which an explicit deny keeps the deploy's — `ssm:GetParameter*` on
`/<stage>/<project>/*` and, with `email()`, `ses:SendEmail` on the stage's
identity and configuration set. Every resource is under
`<stage>-<project>-`; nothing is `*`. With `email()`, the API's role
reaches the stage's test inbox under `inbox/` only (list, read, keep,
remove — never `raw/`), the workers' role none of it, and neither a longer
project's (`OtherProjectTestInboxes`). With `realtime()`, both publish to
the stage's channel namespaces (`StageRealtimePublish`), the one grant held
by tags rather than by name — below. The workers' stack adds its queues and
streams on top, as its own policy.

### Realtime (`realtime()`)

Opt-in: without `realtime` nothing of AppSync is created.

```ts
realtime: realtime({
  authorizer: { bundle: 'dist/realtime-authorizer.mjs' },   // under apps/<workers app>/
  namespaces: ['user', 'chat'],                              // the default
}),
workers: workers({ app: 'workers' }),                        // required
```

A stage then gets:

- **One Event API**, `<stage>-<project>-realtime` (`aws.appsync.Api`), with two
  authorization providers: `AWS_IAM` and `AWS_LAMBDA`. Connecting
  (`connectionAuthModes`) and subscribing take the Lambda authorizer only;
  publishing takes IAM only. No API key exists, so no client publishes.
- **One channel namespace per entry of `namespaces`**
  (`aws.appsync.ChannelNamespace`), `user` and `chat` unless declared — at
  least one, each 1 to 50 letters, digits or `-`, none twice (case aside):
  each with publish `AWS_IAM`, subscribe `AWS_LAMBDA`, the same as the API's
  defaults, written on every namespace too. A person's channel is
  `/user/<user id>`, a room's `/chat/conversation/<id>`; which channel a
  token may subscribe to is the authorizer's to decide (AppSync hands it
  `requestContext.channel` on `EVENT_SUBSCRIBE`, `null` on `EVENT_CONNECT`).
- **The authorizer**, `<stage>-<project>-realtime-authorizer-fn`: Node.js 22,
  arm64, the workers' role, the workers' security group in the private
  subnets (it reaches Postgres to check the session), 512 MB and 10 s by
  default — AppSync waits at most 10 s. Its handler is the bundle's file name
  (`realtime-authorizer.handler`); the bundle is one self-contained ES module
  under the workers app's `dist/`, which the workers artifact already packs,
  and it exports as `handler` what `createRealtimeAuthorizer(…)` of
  `@turystack/nestjs-notifications/realtime` returns (the `user` namespace
  lets a person subscribe to their own channel only; another namespace asks
  its `authorizeSubscribe`):

  ```ts
  // apps/workers/src/realtime-authorizer.ts → dist/realtime-authorizer.mjs
  import { createRealtimeAuthorizer } from '@turystack/nestjs-notifications/realtime'

  export const handler = createRealtimeAuthorizer({
    verifyToken: async (token) => sessions.verify(token),   // { user_id } | null
  })
  ```

  Its environment is `NODE_ENV`, `STAGE` and only the catalogued keys it
  declares (`authorizer.environment`, by default `ACCESS_SECRET` and
  `DATABASE_URL`), from what the stage writes or from SSM, a Pulumi secret in
  the state: Lambda caps the environment at 4 KB. AppSync caches no answer
  unless `authorizer.cacheSeconds` says so (0 to 3600), so a revoked session
  fails on its next connect or subscribe; the handler may answer its own
  `ttlOverride`.
- **Its code is `deploy-realtime`'s**, as the API's image is `deploy-api`'s:
  `up` creates the function with a placeholder that refuses everyone
  (`isAuthorized: false`) and from then on ignores its code;
  `deploy-realtime --stage <s> --sha <sha>` downloads the commit's workers
  artifact, zips the bundle alone and updates the function, then waits until
  Lambda serves it. Until the first one, every connect is refused.
- `lambda:InvokeFunction` on the authorizer for `appsync.amazonaws.com`, from
  this API only (`sourceArn`) — AppSync calls an authorizer only with that
  grant.
- `appsync:EventPublish` in the API's task role and the workers' role
  (`StageRealtimePublish`), on `apis/*/channelNamespace/<namespace>` for each
  declared namespace, with the stage's and the project's tags: an API's ARN holds its id, never its name,
  so the tags every resource of the stage carries hold it to the stage.
  Neither role may connect or subscribe.

It writes, under `/<stage>/<project>/`:

| Key | Value | Read by |
|---|---|---|
| `REALTIME_EVENTS_ENDPOINT` | `https://<id>.appsync-api.<region>.amazonaws.com/event` — where IAM publishes (SigV4, service `appsync`) | the API (task definition); the workers through their `.env` keys |
| `REALTIME_EVENTS_REGION` | the stage's region — the one the publish is signed for | the API (task definition); the workers through their `.env` keys |
| `REALTIME_EVENTS_WEBSOCKET_ENDPOINT` | `wss://<id>.appsync-realtime-api.<region>.amazonaws.com/event/realtime` | the API, to hand to the apps |
| `REALTIME_EVENTS_NAMESPACES` | the namespaces, comma-separated (`user,chat`) | the API |

The two hosts are told apart by their host name (`appsync-api`,
`appsync-realtime-api`), whatever the keys of the API's `dns` map. The four
keys enter the catalogue of `@turystack/nestjs-config/env` with its release
after 1.0.4; this package still accepts `^1.0.4`, so until its range moves
to that release the API also reads them by `REALTIME_ENVIRONMENT_KEYS`.

The deploy role reaches AppSync by its tags (`appsync` is in
`TAG_SCOPED_SERVICES`; its tagging actions in the denies that keep another
stage's tags), and the function through the workers' grants (`lambda:*` on
the stage's prefix). The permissions boundary allows `appsync:EventPublish`
on a namespace with the stage's tags, nothing else of AppSync: a project
that adds `realtime` to a stage created before this version runs
`bootstrap` again.

**On a developer machine** nothing of this runs. Floci lists AppSync among
the services it emulates, with channel namespaces, but whether it serves the
Events data plane (HTTP publish, the WebSocket, Lambda authorizers) is
unconfirmed, so nothing assumes it: `@turystack/nestjs-notifications` keeps
what it would publish in its local outbox when `REALTIME_EVENTS_ENDPOINT` is
unset. To exercise the real flow, `@turystack/aws-appsync-events-emulator`
serves it on plain HTTP: the app's `.env` sets
`REALTIME_EVENTS_ENDPOINT=http://<emulator>:4580/event`,
`REALTIME_EVENTS_REGION=us-east-1` and
`REALTIME_EVENTS_WEBSOCKET_ENDPOINT=ws://<emulator>:4580/event/realtime`.

### The test inbox

Every stage's E2E suite reads one mailbox, whichever API task answers
(`GET /test/runs/{run_id}/messages`, `TestInbox` of
`@turystack/nestjs-testing`). With `email()` and a zone, `bootstrap`
creates, per stage:

- the domain `e2e.<stage identity>` (`e2e.dev.acme.com`, `e2e.acme.com`) —
  an SES identity verified by its three DKIM records, and its MX to
  `inbound-smtp.<region>.amazonaws.com`;
- the bucket `<stage>-<project>-test-inbox-<hash>`: private, every object
  expired after 7 days; its policy lets `ses.amazonaws.com` write under
  `raw/` only for this account's rule of this stage;
- the indexer `<stage>-<project>-test-inbox-indexer` (Node.js 22, inline
  code from `testInboxIndexerSource`), which copies a received message to
  `inbox/<recipient>/<received at>-<message id>.eml` — the key the library
  lists an address by — only when the stage itself sent it: the From header
  names exactly one address, at the stage's sending identity
  (`TEST_INBOX_SENDER_DOMAIN`, `<stage identity>`; no subdomain, no
  lookalike), and SES authenticated it — DMARC `PASS`, or DKIM `PASS`, which
  SES reports only for a signature of the From domain ("`GRAY`: … the from
  domain and DKIM-signature domain do not match",
  [receiving notifications](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-notifications-contents.html)).
  The test domain's MX takes mail from anyone and any header is the sender's
  to write, so a forged `X-Turystack-Test-Message` stays under `raw/`, which
  no running code reads. Its role reads `raw/` and writes `inbox/` of that
  bucket, nothing else;
- the stage's receipt rule `<stage>-<project>-test-inbox` in the project's
  rule set `<project>-test-inbox`, which `bootstrap` makes the active one:
  the domain's recipients, scanned, TLS required, written raw, then indexed.

SES keeps one receipt rule set active per account and region, so
`bootstrap` first reads it (`DescribeActiveReceiptRuleSet`) and refuses to
run while another one is active, naming it and how to free the region;
the project's own `<project>-test-inbox` passes, so it runs again.

Why `bootstrap`: SES's receipt rule actions (`CreateReceiptRule`,
`SetActiveReceiptRuleSet`, …) take no resource type in IAM — only `*` — so
no stage's deploy role may manage them; and the indexer and its role are
named outside the stage's prefix, so the deploy role changes neither. The
deploy role is denied the inbox bucket's policy, lifecycle, encryption and
deletion (`TestInboxBootstrapOwned`). The stage's `up` writes
`TEST_EMAIL_DOMAIN`, `TEST_INBOX_BUCKET` and `EMAIL_FROM`
(`no-reply@<stage identity>`); `TEST_EMAIL_DOMAIN` is then no secret
(`infraProblems` refuses it in `secrets`).

### Stopping a task without dropping a request

A task stops in this order: ECS takes it out of Cloud Map, the container's
start command (written into the image by `turystack-infra image`) holds
SIGTERM for 15 s while API Gateway's view of Cloud Map catches up, then Node
gets it and drains for `shutdownTimeoutMilliseconds` (25 s by default,
handed to the container as `SHUTDOWN_TIMEOUT_MILLISECONDS`); ECS waits
`stopTimeout` = 15 + drain + 5 s before SIGKILL, at most Fargate's 120 s. A
draining task answers `/health` with 503, and the container health check on
`/health` marks it unhealthy in Cloud Map. `infraProblems` refuses a drain
that does not fit. Several API tasks need no `cache: redis()`: a project
`create` writes keeps the sign-ins in progress in Postgres; declare
`redis()` when the API shares something else through it.

Only a real stage proves the timings: how long API Gateway's VPC Link keeps
routing to an instance Cloud Map no longer lists, and that a deploy under
load drops no request.

### The host (`runtime: 'host'`)

A stage may run on one EC2 instance instead of Fargate, RDS and NAT
gateways. The same constructors take one parameter more — no other
function — and every default stays as it was:

```ts
export default defineInfra({
  api: service({ app: 'api', migrate: 'pnpm -w run database:migrate', runtime: 'host' }),
  database: postgres({ runtime: 'host', pooler: 'pgbouncer' }),
  network: network({
    natGateways: 'host',
    host: { instanceType: 't4g.medium', dataVolumeGigabytes: 30, maintenanceWindow: 'sun:06:00-sun:07:00' },
  }),
  stages: ['prd'],
  // …
})
```

`runtime` and `natGateways` are `PerStage`, so `{ default: 'host', prd:
'fargate' }` works too. What a host stage gets, each choice with the
document it rests on:

- **The instance.** One t4g (Graviton, `unlimited` credits) in the first
  public subnet, from the newest ECS-optimized Amazon Linux 2023 arm64 AMI,
  read from the public parameter
  `/aws/service/ecs/optimized-ami/amazon-linux-2023/arm64/recommended/image_id`
  ([ECS guide](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/retrieve-ecs-optimized_AMI.html)).
  The AMI and the user data are taken when the instance is created
  (`ignoreChanges: ['ami', 'userData', 'userDataBase64']`): a changed user
  data would stop and start the instance on any `up` — "Updates to this
  field will trigger a stop/start of the EC2 instance by default"
  ([provider docs](https://github.com/hashicorp/terraform-provider-aws/blob/main/website/docs/r/instance.html.markdown))
  — and cloud-init would not even run it again. A newer AMI or new user data
  (a newer version of this package) is applied by replacing the instance on
  purpose, in the maintenance window (below). IMDSv2 only,
  hop limit 2 — set explicitly, Pulumi's default is 1
  ([EC2 guide](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configuring-IMDS-new-instances.html));
  no key pair, no port 22: Session Manager. Simplified automatic recovery
  stays on ([EC2 guide](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instance-configuration-recovery.html)).
  The NAT's `sourceDestCheck` is set on the interface only: the provider's
  `primary_network_interface` conflicts with the instance's own
  `source_dest_check` (and with its subnet, security groups and private
  IPs), and reads the interface's setting back
  ([provider source](https://github.com/hashicorp/terraform-provider-aws/blob/main/internal/service/ec2/ec2_instance.go),
  `ConflictsWith`); a test holds the instance to none of those arguments,
  which Pulumi's mocks do not validate.
- **Addresses.** A network interface and an Elastic IP that outlive the
  instance: the private address is PgBouncer's, the public one joins
  `EGRESS_IPS` (the only one with `natGateways: 'host'`).
- **The NAT** (`natGateways: 'host'`): source/destination check off, the
  private subnets' `0.0.0.0/0` to the interface, forwarding and
  `MASQUERADE` in the user data
  ([VPC guide, NAT instances](https://docs.aws.amazon.com/vpc/latest/userguide/work-with-nat-instances.html)).
  Unlike the guide, the forwarding rules go in Docker's `DOCKER-USER`
  chain instead of flushing `FORWARD`, whose policy Docker sets to drop.
  The host's group lets the private subnets in on 80 and 443 only, as the
  guide does — another port a Lambda needs must be added there. S3 leaves
  by the gateway endpoint, the public subnet's too.
- **The data volume.** gp3, encrypted, protected and kept on removal (like
  RDS), attached apart from the instance, mounted at `/data` by id; the
  user data formats it only when it holds no file system, then writes the
  marker the Postgres container waits for — so an instance that has not
  mounted it never initialises an empty cluster on its root disk. Data
  Lifecycle Manager snapshots it daily, kept `backupRetentionDays`
  ([EBS guide](https://docs.aws.amazon.com/ebs/latest/userguide/snapshot-lifecycle.html)).
- **The API** runs on the host in `bridge` mode on a dynamic port
  (`hostPort: 0`), behind the **same** API Gateway HTTP API, VPC Link and
  Cloud Map: in bridge mode Cloud Map takes only SRV records, and the
  service registry names the container and its port
  ([ECS guide](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service-discovery.html));
  API Gateway reads the instances' address and port from Cloud Map
  ([API Gateway guide](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-develop-integrations-private.html)).
  One task (two while a rolling deploy with `maximumPercent` 200 replaces
  it), circuit breaker with rollback
  ([ECS guide](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-circuit-breaker.html)).
  The migration runs on the host too, on `DATABASE_DIRECT_URL`. Bridge
  containers never reach the instance metadata: the API signs with its task
  role (`ECS_ENABLE_TASK_IAM_ROLE`, and the `DOCKER-USER` drop of
  169.254.169.254 from the
  [task IAM role guide](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html)).
- **Postgres** runs the official `postgres` image of the declared major
  (the same as RDS's, so the way back is open), its volume at
  `/var/lib/postgresql/data` up to 17 and `/var/lib/postgresql` from 18
  ([image](https://hub.docker.com/_/postgres)), in `host` network mode on
  5432, which no security group opens (only a Fargate migration's, when the
  API is not on the host). It also listens on a socket folder of the data
  volume (`unix_socket_directories=/var/run/postgresql,<volume>/run`, a
  comma-separated list,
  [PostgreSQL](https://www.postgresql.org/docs/current/runtime-config-connection.html)):
  pgBackRest reaches the local cluster through its unix socket only
  (`pg1-socket-path`, [configuration](https://pgbackrest.org/configuration.html)),
  and the backup container shares the volume, not the server's file system.
  `/dev/shm` is a quarter of `memory`, at least 64 MiB
  (`linuxParameters.sharedMemorySize`, EC2 only,
  [ECS API](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_LinuxParameters.html)):
  parallel queries exchange data through it. Its service never runs two copies
  (`maximumPercent` 100). The image stops on SIGINT (fast shutdown); its
  `stopTimeout` is 120 s — EC2 has no 120 s cap, which is Fargate's
  ([ContainerDefinition](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_ContainerDefinition.html)).
  `shared_buffers` is a quarter of `memory`, and `jit` is off.
- **PgBouncer** `edoburu/pgbouncer:v1.26.1-p0` (arm64 and amd64), pulled
  from Docker Hub (anonymous pulls, rate-limited per address; the agent
  removes unused images, so a restart may pull again). Mirroring it through
  an ECR pull-through cache was left out: a Docker Hub upstream "requires
  authentication with AWS Secrets Manager secret"
  ([ECR guide](https://docs.aws.amazon.com/AmazonECR/latest/userguide/pull-through-cache.html)),
  a Docker Hub account to keep. In its
  own service in `host` mode on 6432 — the only port the API's and the
  workers' groups reach — transaction pooling, `max_prepared_statements`
  200 (protocol-level prepared statements work in transaction mode since
  1.21), SCRAM ([PgBouncer config](https://www.pgbouncer.org/config.html),
  [features](https://www.pgbouncer.org/features.html)). The image's own
  defaults are port 5432 and md5, so both are set. The code holds no
  session state: only `pg_advisory_xact_lock`, which is per transaction.
- **Backups**, to the stage's own bucket
  `<stage>-<project>-database-backup-<hash>` (private, SSE-S3, versioned —
  a replaced or deleted object stays as a noncurrent version for
  `max(7, backupRetentionDays)` days, `NoncurrentVersionExpiration`,
  [S3 guide](https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-configuration-examples.html)),
  which the running code is denied (`NoDatabaseBackupBucket`) and the deploy
  role may only create and configure — never an object, its deletion or its
  policy (`HostBackupBucketConfigOnly`, `HostBackupObjectsUntouched`):
  - pgBackRest with continuous WAL archiving (`archive_command`,
    asynchronous, `archive_timeout` 60 s — "a minute or so",
    [PostgreSQL](https://www.postgresql.org/docs/current/continuous-archiving.html)),
    encrypted by pgBackRest too (`aes-256-cbc`, the passphrase protected in
    Pulumi and kept in SSM — losing it loses every backup), full backups
    kept `backupRetentionDays` days (`repo1-retention-full-type=time`),
    point-in-time recovery; credentials from the instance profile
    (`repo1-s3-key-type=auto`, IMDSv2 since pgBackRest 2.39,
    [configuration](https://pgbackrest.org/configuration.html)). Its
    options are `PGBACKREST_*` variables of the task definition;
  - the stanza is created first, retried every five minutes until it
    exists, publishing `StanzaReady` 0 on each failure — no WAL is archived
    before it ("it is always safe to run stanza-create",
    [commands](https://pgbackrest.org/command.html));
  - a daily backup (full on Sundays, differential otherwise) — a failure is
    tried again an hour later, at most three times a day, and only the last
    try's failure publishes 0: a retry that passes leaves no 0 on the daily
    alarm (the 30-hour freshness below still catches a backup that stops) —
    the weekly
    `pg_dump` under `dumps/` (expired after `max(7, backupRetentionDays)`
    days), and the **weekly restore test, one attempt a week whatever its
    outcome**: a named restore point is created on the live cluster
    (`pg_create_restore_point`, then `pg_switch_wal` and a wait until that
    segment is archived,
    [PostgreSQL](https://www.postgresql.org/docs/current/functions-admin.html)),
    pgBackRest restores to it (`--type=name`) on the data volume, a throwaway
    Postgres recovers it and must hold as many tables as the live one. A
    time target was refused: on an idle database recovery can end before it
    and "the server will shut down with a fatal error"
    ([PostgreSQL](https://www.postgresql.org/docs/current/runtime-config-wal.html)).
    The throwaway server keeps the primary's `max_connections`,
    `max_prepared_transactions`, `max_locks_per_transaction`,
    `max_wal_senders` and `max_worker_processes`: a server in recovery may
    not run with less ([hot standby](https://www.postgresql.org/docs/current/hot-standby.html)).
    It needs room for a full copy on the data volume while it runs: size
    the volume for twice the database;
  - each publishes to `Turystack/Database`, from a heartbeat that runs in
    the background, apart from the jobs — a long backup or restore never
    silences it: `ArchiveFailing` every five minutes (its silence is an alarm
    too: the container stopped), and every hour `BackupSucceeded`,
    `RestoreTestSucceeded` and `StanzaReady`. A backup counts as passed for
    30 hours (a day, two retries, a margin) and a restore test for 8 days;
    past that the heartbeat publishes **0**, not nothing — so a job that
    stops running while the container lives reads as a failure, and the
    daily alarms can keep treating no data as no failure
    (`treatMissingData: notBreaching`): a new host publishes nothing before
    its first result (or before it has run 30 hours / 8 days), and is not in
    ALARM for the week before its first restore test. The heartbeat stops
    only with the container, which `database-archive` then reports.
  - **Back to OK:** each daily alarm reads the day's minimum, so a 0 keeps it
    in ALARM until the 24-hour period that holds it has passed, even if a
    retry passed an hour later — the OK message comes up to a day late. It
    was kept so: an hourly period would turn OK between two hourly datapoints
    while the failure lasts.
  - **Running one more restore test** (after fixing a failed one, without
    waiting for Sunday): open a Session Manager session on the host and
    create the request file in the backup container's state folder —
    `sudo docker exec -u postgres "$(sudo docker ps -qf name=backup)" touch
    /var/lib/postgresql/data/backup-state/restore-now` (`/var/lib/postgresql/backup-state/`
    from Postgres 18). The loop runs it within five minutes, removes the
    file, and publishes the outcome. At most one such request a day: each is
    a full restore on the production volume, so another request that day is
    removed and logged as ignored.
  - **Stopping:** the backup container runs under an init
    (`linuxParameters.initProcessEnabled`, "forwards signals and reaps
    processes", [ECS API](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_LinuxParameters.html)),
    its script traps SIGTERM, stops its process group — the running job and
    the heartbeat — and exits; every wait is `sleep … & wait`, which a trapped
    signal interrupts at once (bash manual: the `wait` builtin returns
    immediately when a trapped signal arrives). Its `stopTimeout` is 30 s,
    not the agent's 120: it depends on Postgres, so it stops first, and its
    delay would add to every database restart. A test runs the generated
    script with a hung backup and SIGTERM, and it exits in under five
    seconds with nothing left. A backup interrupted this way is not a
    backup: "a backup must be successfully completed before it will be
    considered for retention", and the next one of the same type resumes it
    (`resume`, on by default,
    [configuration](https://pgbackrest.org/configuration.html)). How
    pgBackRest itself handles SIGTERM mid-write is not documented: to
    confirm in the POC that the repository stays consistent (`pgbackrest
    verify`).

  **Packaging (decided):** a derived image — the official image of the
  major on a pinned Debian release (`postgres:<major>-trixie`), plus
  `pgbackrest` from the PostgreSQL apt repository the official image
  already configures and `awscli` from Debian's own — built by `turystack-infra image` beside
  the API's, pushed to the project's repository as
  `postgres-<major>-<hash of its Dockerfile>` once, natively on the arm64
  runner. Not a sidecar: `archive_command` is a shell command the server
  runs itself, as its own user
  ([PostgreSQL](https://www.postgresql.org/docs/current/runtime-config-wal.html)),
  so pgBackRest must be inside the server's container; the backup jobs run
  in a second container of the same task, on the same image and volume
  (non-essential, restarted by ECS). Installing at start was refused: a
  restart would depend on the apt repository.

  **What the tag freezes:** the image is built once per Dockerfile, and the
  repository's tags are immutable, so it keeps the Postgres minor and the
  Debian packages of the day it was built — it gets no security patch by
  itself. A new minor or patched packages come from changing the Dockerfile
  (this package's next version, or a new `engineVersion` major), in the
  maintenance window. The Debian release is pinned because a new glibc may
  change the collation order indexes were built with: moving
  `HOST_POSTGRES_DEBIAN` is a decision, followed by a `REINDEX` of the
  text indexes.
- **Monitoring.** The CloudWatch agent (`dnf install amazon-cloudwatch-agent`)
  publishes memory and both disks
  ([agent](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-Agent-Configuration-File-Details.html)).
  Alarms: disk (root and data, 80%), memory (90%), `CPUSurplusCreditsCharged`
  (T4g unlimited bills past the credits), `StatusCheckFailed_System` →
  recover (2 minutes) and `StatusCheckFailed_Instance` → reboot (3
  minutes), as the
  [EC2 guide](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/UsingAlarmActions.html)
  pairs them. Those two act on the instance; every alarm tells
  [`#alerts`](#alarms-on-discord).
- **Updates.** AL2023 applies nothing by itself
  ([AL2023 guide](https://docs.aws.amazon.com/linux/al2023/ug/deterministic-upgrades.html)).
  A timer in the maintenance window installs the security advisories of the
  newest release (`dnf upgrade --releasever=latest --security`) — Docker,
  containerd and the ECS agent are left to an AMI replacement — never
  reboots, and publishes `RebootRequired` to `Turystack/Host`. AWS
  recommends every update, not only security ones; the window is for that.
- **IAM.** The instance's role has only the ECS agent on the stage's
  cluster, Session Manager, `PutMetricData` on the host's namespaces and
  the backup bucket (`hostRolePolicy`); Data Lifecycle Manager has its own
  role, snapshots of the stage's tagged volumes only
  (`hostSnapshotsPolicy`); a third role pulls the Postgres image and reads
  its two secrets. All carry the stage's boundary, which then holds these
  grants (`permissionsBoundaryPolicy({ host })`); the deploy role may pass
  each only to its service, and manage the instance profile — grants in
  their own managed policy, `<stage>-<project>-deploy-host` (`deployHostPolicy`), which
  `bootstrap` attaches: the inline grants would pass IAM's 10,240
  characters. Neither the API's task role nor its execution role reads the
  host's secrets in SSM (`<stage>/<project>/host/*`, `NoHostSecrets`); the
  running code's policy (`applicationPolicy`, the API's task role and the
  workers' role) also refuses a recursive read of the stage's path
  (`NoRecursiveParameters`) — the execution role reads by name only
  (`GetParameters`), so it needs none.
- **Bootstrap never leaves a gap:** the deploy role's inline grants are
  written only after every managed policy that takes some of them over
  (`deploy-publish`, `deploy-host`, `deploy-workers`) is attached
  (`dependsOn`), so a `bootstrap` that moves grants out of the inline policy
  never leaves a running deploy without them.
- **Moving a stage to the host takes `bootstrap` again:** the deploy role
  gets the host's grants (`<stage>-<project>-deploy-host`) and the boundary
  the host roles' grants only there. `up` checks the deploy role holds that
  policy (`list-attached-role-policies`) and stops, naming `bootstrap`,
  before Pulumi starts.
- **Images.** The API's image is built once for every stage: when any
  declared stage uses the host, it is arm64 (Fargate runs it on Graviton
  elsewhere) and the pipeline builds it on `ubuntu-24.04-arm`.

**Replacing the instance on purpose** (a newer AMI, new user data): in the
maintenance window, with the stage's deploy role, `pulumi up --replace
'<URN of <stage>-<project>-host>'` on the stage's stack — no command of this
package wraps it yet. The instance is deleted first (`deleteBeforeReplace`),
then the new one boots on the same network interface (same private address,
same Elastic IP) and the data volume is attached to it again; its user data
finds the volume's file system and mounts it without formatting. Postgres
and PgBouncer are down from the deletion until the new instance's ECS agent
places them again; the API too, unless it runs on Fargate.

**Measuring the memory** (to replace the 8% estimate on the first host):

```bash
aws ecs describe-container-instances --cluster <stage>-<project>-cluster \
  --container-instances "$(aws ecs list-container-instances --cluster <stage>-<project>-cluster --query 'containerInstanceArns[0]' --output text)" \
  --query 'containerInstances[0].[registeredResources[?name==`MEMORY`].integerValue, remainingResources[?name==`MEMORY`].integerValue]'
```

`registeredResources` is what the agent registered — the instance's memory
less `ECS_RESERVED_MEMORY` — and `remainingResources` what no task holds
([CLI reference](https://docs.aws.amazon.com/cli/latest/reference/ecs/describe-container-instances.html)).

**Checks** (`infraProblems`, run by `check` and every command):
`runtime: 'host'` and `natGateways: 'host'` need `network({ host })`;
Postgres on the host needs `pooler: 'pgbouncer'`, and the pooler needs a
host; the API on the host runs one task; the instance type is a t4g; and
everything must fit its memory — the system and agents 512 MiB (also
`ECS_RESERVED_MEMORY`), Postgres, PgBouncer 64, the backups 256 and **two**
API tasks — against 92% of the nominal memory (ECS registers less than the
type's figure, [ECS guide](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/memory-management.html);
the 8% is an estimate). The error names each part.

**Cost** (on-demand, 730 h, light traffic; the research of 2026-12-13):
t4g.small about US$ 24/month in us-east-1 and 35 in sa-east-1; t4g.medium
about 36 and 55 — the instance, 38 GB of gp3, one public IPv4, snapshots,
S3 and CloudWatch. The Fargate, RDS and NAT gateway stage it replaces is
about 72 / 136 (`dev`) and 211 / 419 (`prd`, Multi-AZ).

**Risks, accepted:** one host in one zone, no Multi-AZ — the API, the
database, PgBouncer and the Lambdas' NAT fall together; recovery covers
AWS's hardware, the reboot alarm a hung system, and the restore test
measures the rest. Up to about a minute of writes may be lost with the
volume. A Postgres minor or major upgrade, a change to the user data and a
new AMI each take a window. The way back to RDS: `runtime: 'rds'` and the
last `pg_dump` (or DMS), PgBouncer pointed at RDS meanwhile.

**To validate in the POC** (the documents do not confirm these; the plan
above is implemented as chosen):

1. API Gateway HTTP API with Cloud Map and a bridge-mode task: that the
   SRV instance ECS registers carries the host's private address and the
   container's dynamic port as `AWS_INSTANCE_IPV4` / `AWS_INSTANCE_PORT`,
   and that API Gateway routes to it. Plan B: Caddy on the host.
2. Postgres's `stopTimeout` (120 s, `ECS_CONTAINER_STOP_TIMEOUT` 120 s):
   that a fast shutdown under load finishes inside it.
3. The Postgres migration on `DATABASE_DIRECT_URL`: drizzle's migrator runs
   every pending migration in one transaction with no advisory lock and no
   `SET` (read in its source); it goes past PgBouncer anyway.
4. pgBackRest packaging: that `apt-get install pgbackrest awscli` builds
   on `postgres:<major>-trixie` (arm64), that pgBackRest in a `host`-mode
   container takes the instance profile through IMDSv2, and that it reaches
   the cluster through the volume's socket folder, and that a backup
   interrupted by SIGTERM leaves the repository consistent (`verify`).

Also unproven until a real host: that the ECS agent (which waits for
cloud-init) never places Postgres before the volume is mounted — the
marker refuses it if it does; that the alarms' CloudWatch agent
dimensions (`InstanceId`, `path`) are the ones it publishes; that
`dnf needs-restarting --reboothint` and the AWS CLI exist on the ECS-optimized AL2023 AMI; the 8% memory
estimate; and that a rolling deploy fits two API tasks.

### Migrations

A table's definition in code is the source; the migration brings the stage to
it, between `up` and the API's deploy. `migrate` is one command, or one for
each database:

```ts
api: service({
  app: 'api',
  migrate: {
    dynamodb: {
      command: 'pnpm -w run database:migrate:dynamodb',
      tables: ['idempotent-requests'], // without <stage>-<project>-
    },
    postgres: 'pnpm -w run database:migrate:postgres',
  },
}),
```

Each is a task with the API's image, and a step of the deploy that names it:
**Migrate Postgres**, then **Migrate DynamoDB** (`@turystack/pipeline`). The
second runs as a role of its own, `<stage>-<project>-api-migration-dynamodb`: it
creates and updates the `tables` named, reads the names and tags of the
stage's others, and deletes none. The API's role gains nothing. Without
`dynamodb` there is no such task, role or step.

- The image carries production dependencies only: the tool that migrates
  (`drizzle-kit`) is one of `dependencies` in the package that migrates, not
  one of its `devDependencies`, and the API depends on that package.
- A change that would lose data is refused by the sync: it takes a script of
  its own, run alongside the deploy.
- The workers' table, `<stage>-<project>-idempotency-table`, belongs to
  `nestjs-events deploy`, and `infra check` refuses it here: one owner each.
- A stage that already exists needs `bootstrap` again before its first deploy
  with `dynamodb`: the deploy role passes the new role, and the boundary lets
  it list tables.
- `migrate` waits up to 10 minutes (the AWS CLI's `tasks-stopped`). An index
  added to a large table may take longer: create it before the deploy.

### Seed

What the platform itself needs in the database — roles, permissions, plans —
goes in `seed`, a command that runs after the migration and before the API
moves, in every deploy:

```ts
api: service({
  app: 'api',
  migrate: 'pnpm -w run database:migrate',
  seed: 'pnpm -w run database:seed',
}),
```

It is a task of its own, `<stage>-<project>-seed`, with the API's image,
variables and role, and a job of the deploy, **Database Seed**
(`@turystack/pipeline`). A seed that fails stops the deploy with the previous
API still serving. Without `seed` there is no such task or job.

- It runs in every deploy, so it must be idempotent.
- The image holds no `src` and no `devDependencies`: the script runs the
  compiled file (`node dist/database/seed.js`), not `tsx`.
- `prd` runs it too: test data does not belong in it.

### The API as functions (`runtime: 'serverless'`)

```ts
api: service({ app: 'api', memory: 1024, migrate: 'pnpm -w run database:migrate', runtime: 'serverless' }),
workers: workers({ app: 'workers' }),
```

`@turystack/nestjs-serverless` cuts the API in functions; this package runs
them. A stage gets one Lambda per function of the commit's `plan.json`
(`<stage>-<project>-api-<name>-fn`, arm64, in the private subnets, as the
`api-task` role), the API Gateway routes the plan lists, and a schedule that
calls each function every minute so one instance stays started. There is no ECS
service, VPC Link, Cloud Map or autoscaling. The migration is still a Fargate
task with the API's image, so both artifacts are built.

- It needs `workers()`, whose grants deploy Lambdas and schedules, and a
  `bootstrap` run again before the first `up`, which lets the deploy role pass
  the API's role to Lambda.
- `up --image <sha>` creates the functions a commit adds and moves no route.
  `deploy-api` publishes the code as a version nobody calls yet and starts it:
  one that does not start stops the deploy with nothing changed. Then the
  functions that gain a route go live (the `live` alias), the routes move, and
  the others go live. That update is limited to the functions and the routes
  (Pulumi's `--target`), so a rollback changes nothing else of the stage.
- A version holds its variables too: what `up` changes in them reaches the
  running API with the next `deploy-api`. The live version and the one before
  it are kept.
- One commit that has a function both take a controller and give another away
  may answer 404 on the one it gives, for the seconds the routes take to move.
- `memory` is each function's, and sets its CPU: 1769 MB is one full CPU.
- The variables are the container's, set on the function: Lambda holds 4 KB of
  them, and `up` fails naming the largest when they pass it.
- `count`, `cpu` (but the migration's) and `shutdownTimeoutMilliseconds` do
  nothing here.
- Changing the runtime of a live stage leaves its API without routes from `up`
  to the end of `deploy-api`, and no rollback crosses it: `previous` refuses.

### `/config.json`

A single-page app is built once and promoted as the same bytes to every
stage (roadmap 29, decision 6), so it compiles in no address: it reads
`/config.json` at boot. The infra writes it into each site's bucket —
`apiBaseUrl` (the stage's API), `origins` (every site of the stage by app
folder, for an app that sends the browser to another) and `stage` — and
`deploy-site` never overwrites or deletes it. Its one shape lives in
`@turystack/infra/site-config` (`SiteConfig`, `renderSiteConfig`,
`parseSiteConfig`), an entry that imports nothing at runtime: the infra
renders the file with it, the app's `loadSiteConfig` parses it, and the
app's Vite server answers it in development from `.env` (`API_URL`,
`<APP>_ORIGIN`).

`bootstrap` creates, once per project, what no stage owns: the Pulumi state
bucket and its KMS key (with the AWS CLI), GitHub's OIDC provider, one deploy
role per stage — scoped to its own prefix, parameters and `turystack:stage`
tag; only `dev` writes artifacts and pushes images; none edits its own
role's policy — one test role per stage, each stage's permissions boundary,
a read-only preview role for pull requests, the image repository (immutable
tags), the artifacts bucket (each artifact written once), the mobile
artifacts bucket (`dev/` kept 30 days) and, with `amplify()`, the
Amplify app of the blueprint and of each page in each stage. Then, with the GitHub CLI of the
person running it, the repository's side of the roles' trust (below).

### Who may assume a role

Each role trusts GitHub's OIDC tokens of the declared repository, for the
STS audience, when two claims hold: `sub` names the role's environment
(`<subject prefix>:environment:<name>`, or `:pull_request` for the
preview role; the prefix is what GitHub answers for the repository, which
`bootstrap` reads: `repo:<owner>@<id>/<name>@<id>` in one created after July 15,
2026, so a repository renamed or transferred runs `bootstrap` again), and `job_workflow_ref` — the workflow file the job runs and
the ref it was read at — is one the role lists (`githubTrustPolicy`,
`deployRoleWorkflows`, `testRoleWorkflows`). IAM reads
`job_workflow_ref` and `ref` from GitHub's token as condition keys of
`sts:AssumeRoleWithWebIdentity`
([IAM user guide](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html),
"Available keys for AWS web identity federation", the GitHub tab).

| Role | Environment | Workflows (`<file>@<ref>`) |
|---|---|---|
| `dev-<project>-deploy` | `dev` | `main.yml`, `nightly.yml`, `rollback.yml` @ the base branch |
| `stg-<project>-deploy` | `stg` | `release.yml`, `nightly.yml`, `rollback.yml` @ the base branch |
| `prd-<project>-deploy` | `prd` | `release.yml`, `rollback.yml` @ the base branch |
| `dev-<project>-tests` | `dev-tests` | `main.yml`, `nightly.yml` @ the base branch |
| `stg-<project>-tests` | `stg-tests` | `release.yml`, `nightly.yml` @ the base branch |
| `prd-<project>-tests` | `prd-tests` | `release.yml`, `nightly.yml` @ the base branch (the Test Sweeper alone) |
| a stage of the project's own (`qa`) | `qa`, `qa-tests` | the same as `stg` |
| `<project>-preview` | — (pull request) | `pull-request.yml` @ `refs/pull/*/merge` |

So a job of another workflow, a new workflow file, or one of these
dispatched from another branch is refused even in the right environment. Whoever
may write to the repository may run a Release or a Rollback, from the base
branch only. A **test role** is what E2E Smoke, E2E Full, the
Test Sweeper assume — they run the suite's
code and every dependency it installs: it reads only the suite's parameters,
by name (`API_URL`, `TEST_API_KEY`, every site's address), decrypts them through SSM and, with `workers()`,
invokes the stage's functions (`testRolePolicy`) — no artifact, image,
state, role or other secret. Its token names the test environment, which
no deploy role trusts. Every deploy role is denied any change to its own
role, the preview role and its stage's test role (`OwnRoleUnchanged`).

### The repository's side

A trust condition on a workflow file holds only as long as nobody else
writes that file: whoever pushes to the base branch writes what the
roles run. `bootstrap` therefore ends with
`configureGitHubRepository`, through `gh api` as the person running it (an
administrator of the repository, `gh auth login`; nothing is stored). It
converges, so it runs again safely:

- **Environments** (`githubEnvironments`): each one the workflows name,
  limited to the base branch, the only ref its role trusts (a policy nobody
  declared is deleted), with no required reviewer.
- **Rulesets** (`githubRulesets`, updated by name): `Base Branch` — no
  deletion, no force push, changes through a pull request with one
  approving review; `Release Tags` — a `refs/tags/v*`, which a Release
  creates, is moved or deleted by nobody. The release approvers bypass both.

A **private repository on GitHub's Free plan** has neither rulesets nor a
branch limit on an environment. `bootstrap` says so before it creates
anything, then goes on and prints each thing left `NOT PROTECTED`. The roles
still trust only the generated workflows on the base branch, but whoever has
write access can push there with no review.

### Artifacts written once

A commit's artifact, `<sha>/<app>.tar.gz`, is what a Release and a
Rollback deploy to `stg` and `prd`, so nothing may replace it once Main's
App Build wrote it. `turystack-infra artifact upload` writes it with
`aws s3api put-object --if-none-match '*'` (S3 refuses with 412 when the
key exists), and three documents hold every other way:

- `dev`'s grant takes `s3:PutObject` on `*.tar.gz` only with the
  `s3:if-none-match` header (`ArtifactsWrittenOnce`); its guardrails deny a
  put without it and every delete (`ArtifactsNeverReplaced`); `stg` and
  `prd` write only their own `deployments/<stage>.json`;
- the bucket's own policy (`artifactsBucketPolicy`) denies, to every
  principal — a role a deploy role made, a person — a put without the
  header and any delete of an artifact: S3's documented way to enforce
  conditional writes
  ([user guide](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html)).
  A multipart upload's parts carry no conditional header and are refused,
  as is copying onto the bucket (S3 answers a conditional `CopyObject`
  with 501); removing an artifact takes changing the bucket policy;
- no E2E job holds a role that writes the bucket at all.

The API's image is held the same way by the repository's immutable tags.

### Signing and publishing a native app

A native binary carries its stage's config, so each stage builds its own
from the same commit (roadmap 29, §3): Main builds `dev`, the Release
builds `stg` and then `prd` from the version's commit. Each stage's deploy role
reads `secretsmanager:GetSecretValue` on its own
`<stage>/<project>/signing/*` and nothing else of Secrets Manager
(`MobileSigningRead`); no test role reads a signing secret. A person puts
one secret per stage and app, with the default `aws/secretsmanager` key (a
customer key would need a KMS grant the role does not have):

```bash
aws secretsmanager create-secret --name prd/acme/signing/customer-ios --secret-string file://signing.json
```

| Platform | JSON fields of the signing secret |
|---|---|
| `ios` | `certificate` (the distribution `.p12`, base64), `certificatePassword`, `provisioningProfiles` (each `.mobileprovision` of the stage's bundle id, base64) |
| `android` | `keystore` (the upload keystore, base64), `keystorePassword`, `keyAlias`, `keyPassword` |

`turystack-infra mobile signing --stage <stage> --app <app> --platform <ios|android>`
masks every password, then installs: on iOS a keychain of the run in
`RUNNER_TEMP` holding the certificate, first in the search list, and each
profile in `~/Library/Developer/Xcode/UserData/Provisioning Profiles`, its
path in `IOS_SIGNING_KEYCHAIN`; on Android the keystore in `RUNNER_TEMP`,
handed to the job as `ANDROID_SIGNING_KEYSTORE_FILE`,
`ANDROID_SIGNING_KEYSTORE_PASSWORD`, `ANDROID_SIGNING_KEY_ALIAS` and
`ANDROID_SIGNING_KEY_PASSWORD`. A field missing fails the job with the
secret's name and the fields it lacks. `mobile upload` then writes every
file the release build left in `--from` under
`<stage>/<platform>/<version>+<build>/` of the mobile artifacts bucket —
the version from the app's `package.json`, the build the run's number —
each once (`If-None-Match`).

Two stages publish (`MOBILE_PUBLISHING_STAGES`): `dev` to the stores'
testers, `prd` to their review; `stg` is stored only.
`turystack-infra mobile publish --stage <dev|prd> --app <app> --platform <ios|android> --identifier <id> --from <dir>`
runs fastlane with the stage's store credentials, SSM SecureStrings a
person puts under `/<stage>-mobile/<project>/` — outside
`/<stage>/<project>/`, which the running API and the workers read whole:

| Parameter | Value |
|---|---|
| `APP_STORE_CONNECT_API_KEY` | the App Store Connect API key's `.p8`, base64 |
| `APP_STORE_CONNECT_KEY_ID` | its key id |
| `APP_STORE_CONNECT_ISSUER_ID` | its issuer id |
| `GOOGLE_PLAY_SERVICE_ACCOUNT` | the Play service account's JSON key, base64 |

```bash
aws ssm put-parameter --type SecureString --name /prd-mobile/acme/APP_STORE_CONNECT_API_KEY --value "$(base64 -i AuthKey_ABC123.p8)"
```

Only the deploy role of `dev` and of `prd` reads them
(`MobileStoreCredentialsRead`, `ssm:GetParameter` alone), decrypted through
SSM; `stg`'s role, the running code, the test roles and the preview role
do not. The command masks the key and every line of it, and the service
account's private key, before anything prints, writes them to
`RUNNER_TEMP` (mode 600) and runs:

| Stage | iOS | Android |
|---|---|---|
| `dev` | `fastlane pilot upload --skip_waiting_for_build_processing true` (TestFlight) | `fastlane supply --track internal --release_status completed` |
| `prd` | `fastlane deliver --submit_for_review true --automatic_release false --skip_metadata true --skip_screenshots true --force true` (App Store review; a person releases it once approved) | `fastlane supply --track production --release_status draft` (a person sends the draft for review from the Play Console) |

The listing — metadata, screenshots, changelogs — is never uploaded: it
stays what the people left in App Store Connect and the Play Console, and
`deliver` submits the version they prepared there. Each store record takes
one stage's builds (`<identifier>.dev` in `dev`, the identifier itself in
`prd`), so its build numbers — the run numbers of one workflow — only grow.

### What a deploy role may do to IAM and to tags

A deploy role carries its grants inline (`deployPolicy`) and its denies in
a managed policy, `<stage>-<project>-deploy-guardrails`
(`deployGuardrailsPolicy`): IAM caps a role's inline policies at 10,240
characters, and the role can neither detach nor edit the guardrails. A
second managed policy, `<stage>-<project>-deploy-publish`
(`deployPublishPolicy`), holds what grows with the project or comes with an
optional piece — the stage's DNS records (a name per site), its email
identity and the test inbox's deny, the blueprint's and the pages' builds, the native
apps' artifacts and signing — so the inline grants stay the same size
whatever the project declares. With `workers()`, a third,
`<stage>-<project>-deploy-workers` (`deployWorkersPolicy`), holds what the
workers' deploy needs (below); with a host, a fourth,
`<stage>-<project>-deploy-host` (`deployHostPolicy`). A test measures every
document in the worst case — a 16-character project, twenty sites, every
piece on, each stage — and holds each to 90% of IAM's caps (10,240
characters inline, 6,144 per managed policy,
[IAM quotas](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_iam-quotas.html));
past about forty sites, the publish policy is the first to fill.

- **Every role it creates carries the stage's boundary.** `bootstrap`
  creates `<stage>-<project>-permissions-boundary`
  (`permissionsBoundaryPolicy`): the stage's named resources (buckets,
  tables, buses, queues, functions, log groups, parameters, email), the few
  actions the running code needs on `*` (the registry token, a function's
  network interfaces, the tables' streams), the project's image, and a
  deny of every IAM action. `CreateRole`, `PutRolePolicy`,
  `AttachRolePolicy` and `PutRolePermissionsBoundary` are allowed only
  with `iam:PermissionsBoundary` equal to that ARN and denied otherwise
  (`RolesBounded`); `DeleteRolePermissionsBoundary` is denied everywhere
  (`BoundaryKept`); the boundary and the guardrails are denied every
  version change (`ManagedPoliciesUnchanged`); `AttachRolePolicy` takes
  only `ATTACHABLE_MANAGED_POLICIES`.
- **A trust policy cannot be conditioned on what it trusts.** A deploy
  role may still write a role whose trust names itself, and assume it. So
  `CreateRole` and `UpdateAssumeRolePolicy` are denied outside the prefix
  (`RolesUnderPrefix`), and the boundary is the real limit: a role so made,
  given `*`, reaches only the stage and no IAM at all — it creates no role,
  changes no boundary, loosens nothing.
- **`iam:PassRole`** goes only to the stage's runtime roles
  (`runtimeRoleNames`): the API's two to `ecs-tasks.amazonaws.com`, the
  one workers role (`<stage>-<project>-workers-role`) to
  `lambda.amazonaws.com` and `scheduler.amazonaws.com`; every other role is
  denied
  (`PassOnlyRuntimeRoles`). Its own role and the preview role are denied
  every change, attach, detach, boundary change and pass
  (`OwnRoleUnchanged`).
- **A stage owns what carries its tag, so the tag never moves.** A create
  must carry the stage's own `turystack:stage` and touch no resource that
  carries another's (`aws:RequestTag` with `StringEqualsIfExists` on
  `aws:ResourceTag`). Every tagging action of the services it reaches
  (`TAGGING_ACTIONS`) is denied on a resource that carries another stage's
  tag (`OtherStageTagsUnchanged`); no request sets that key to another
  value or removes it, whatever its case (`StageTagOwnValue`, in the
  boundary too); `ec2:CreateTags` on an existing resource without the
  stage's tag is denied unless EC2 is creating it (`ec2:CreateAction`,
  `UntaggedNetworkUnclaimed`); API Gateway's `/tags/*` takes no tag of
  the API it names, so it is denied (`ApiTagsUnchanged`) but for what is
  being created, which it authorizes there with a literal `*` for the id.
- **A longer project in the same account is someone else.** A project
  name may hold a hyphen, so `dev-acme-*` also matches `acme-x`'s
  `dev-acme-x-…`. Every resource carries `turystack:project` too, and the
  project's tag holds where the name cannot: the tag-scoped grants require
  both tags, on the request and on the resource; every grant on a
  `<stage>-<project>-*` pattern requires `aws:ResourceTag/turystack:project`
  to be the project's wherever the resource carries one
  (`StringEqualsIfExists`), in the boundary too; a role is created only with
  both tags; another project's roles take no change and no pass
  (`OtherProjectRolesUnchanged`), its resources no tagging
  (`OtherProjectTagsUnchanged`), and no request sets the project key to
  another value (`ProjectTagOwnValue`, in the boundary too). Where AWS puts
  no resource tag in the request — an S3 object, above all — the name
  alone tells the projects apart: a hyphenated project name that extends
  another's in the same account can still read that one's objects. Give
  each project its own account, or names that do not extend each other.
- **The workers' deploy** (`nestjs-events deploy`, SST) runs with the
  stage's deploy role. Every name it creates is `<stage>-<project>-…` and
  ends in its type (`awsResourceName`, below): it may manage functions,
  their event source mappings (by `lambda:FunctionArn`), queues, the bus
  `<stage>-<project>-bus` and its rules, the default bus's rules and the
  schedules, all under `<stage>-<project>-`; pass the one workers role to
  `scheduler.amazonaws.com` (Scheduler invokes the scheduled functions with
  it); write SST's state of its own app and stage in `sst-state-*`
  (`<kind>/<project>-workers/<stage>…`), its passphrase
  `/sst/passphrase/<project>-workers/<stage>`, the bundles under
  `sst-asset-*/assets/` and its functions' source maps under
  `sst-asset-*/sourcemap/<its log groups>`, and read `/sst/bootstrap`. The stack creates no
  role on a deployed stage: every function and every schedule runs as
  `<stage>-<project>-workers-role`, which `workers()` creates trusting
  Lambda and Scheduler. Its `sst.config.ts` gives the
  AWS provider `defaultTags` with both tags, so the stack's resources carry
  them. SST's bootstrap — the state and asset buckets, the `sst-asset`
  repository, `/sst/bootstrap` — is account-wide and no stage's:
  `bootstrap` has SST create it, once, from an empty app and in a temporary
  home, so the person's npm configuration does not reach it. `up` refuses to
  run while it is missing.

The tests evaluate these documents with a small IAM evaluator
(`policies.evaluation.test.ts`): an artifact overwritten or deleted by any
stage's role or by a principal granted all of S3; a test role reading
another secret, writing an artifact, deploying or reaching another stage;
a deploy role assumed from the wrong environment, workflow, branch, tag or
repository; a role created without the boundary, with
another stage's or with `AdministratorAccess` as boundary; a boundary
removed or swapped; another stage's resource retagged by every tagging
action, in any case; an untagged VPC claimed; a role given `*` and assumed;
`acme-x`'s roles changed or passed, its resources tagged or managed; another
stage's functions, queues, rules, schedules, SST state and passphrase — each
denied, while what `up` and the workers' deploy do stays allowed.

### The blueprint on Amplify

The blueprint has a server (a password gate, `/api/auth/*`, secrets read
at runtime), and Amplify Hosting "does not support manual deploys for
server-side rendered (SSR) apps"
([user guide](https://docs.aws.amazon.com/amplify/latest/userguide/manual-deploys.html)).
So Amplify builds it, per stage, and the pipeline says when and which
commit:

- **One app per stage**, `<stage>-<project>-<app>` (`WEB_COMPUTE`),
  connected to the repository's branch (`amplify({ branch })`, `main` by
  default) through the **Amplify GitHub App**, `enableBranchAutoBuild` and
  the branch's `enableAutoBuild` off: no push builds anything. `bootstrap`
  creates the apps (protected from replacement), because creating one
  takes a GitHub personal access token ("You must specify either
  `accessToken` or `oauthToken` when you create a new app" — the token "is
  not stored",
  [`CreateApp`](https://docs.aws.amazon.com/amplify/latest/APIReference/API_CreateApp.html)),
  and because `StartJob` authorizes on the job's ARN,
  `apps/<app id>/branches/<branch>/jobs/<job id>`, which takes no tag
  condition ([service authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsamplify.html)):
  each stage's deploy role may start, follow and stop jobs of its own
  app's branch, by id, and an explicit deny refuses every other app's.
  No role reads Amplify outside its stage's tag: a branch's variables are
  the blueprint's secrets. `up` refuses to run before `bootstrap` wrote
  `BLUEPRINT_AMPLIFY_APP_ID`.
- **The stage's `up`** owns the branch — the declared secrets from SSM as
  its variables, and `BLUEPRINT_SECRETS`, their names — and, with a zone,
  the association of the stage's own host (`dev-blueprint.<zone>`,
  `blueprint.<zone>` in `prd`): one domain cannot belong to three apps.
- **`deploy-blueprint --stage <s> --sha <sha>`** sets the branch variable
  `BLUEPRINT_COMMIT` to the commit (from a file: the variables hold the
  secrets), starts a `RELEASE` job and follows it every 15 s to `SUCCEED`;
  it fails on `FAILED` or `CANCELLED`, and stops the job before failing
  when Amplify does not answer three times in a row or the 40 minutes run
  out (each app's `_BUILD_TIMEOUT` is 35). A `RELEASE` job "starts a new
  job with the latest change from the specified branch"
  ([`StartJob`](https://docs.aws.amazon.com/amplify/latest/APIReference/API_StartJob.html)):
  the build spec therefore checks `BLUEPRINT_COMMIT` out and fails when
  `HEAD` is not exactly it, so a Release or a Rollback never ships a newer
  head of the branch. The pipeline's blueprint jobs share one concurrency
  group per stage, `blueprint-<stage>`, so two workflows never interleave
  on that one variable.
- **The build spec** (`blueprintBuildSpec`, the same for every stage):
  `appRoot: <blueprint>` with `AMPLIFY_MONOREPO_APP_ROOT` beside it, where
  `<blueprint>` is the root `package.json`'s `turystack.blueprint` (by
  default `blueprint`; `apps/blueprint` when only that folder exists, as in a
  project made before the blueprint moved to the root); the
  secrets `BLUEPRINT_SECRETS` names written into `<blueprint>/.env.production`
  — the one way a Next.js server on Amplify reads a variable at runtime
  ([user guide](https://docs.aws.amazon.com/amplify/latest/userguide/ssr-environment-variables.html))
  — each in the first quote it does not contain, with `$` escaped, the
  form `@next/env` reads back byte for byte; the job fails on an empty one
  or one holding every quote character; then pnpm installed and
  `node-linker=hoisted` added to the build's `.npmrc`, as Amplify asks of a
  pnpm workspace, and the app built from the root. Amplify's own warning
  holds: "any user with access to deployment artifacts can read them". An
  `amplify.yml` in the repository would override this build spec: keep
  none. A change to the spec itself (Node or pnpm version) reaches the
  apps on the next `bootstrap`.

Once per project, before the first `bootstrap` (the owner, in the
browser):

1. Install the Amplify GitHub App on the GitHub account that owns the
   repository — `https://github.com/apps/aws-amplify-<region>/installations/new`
   — and give it the repository.
2. Allow deploy keys on the repository: Amplify reads it through one per app.
   A new GitHub organization has them off (Settings, Member privileges, Deploy
   keys); turned off again, the existing ones stop working.
3. Create a GitHub personal access token (classic) with the
   `admin:repo_hook` scope, and `repo` when the repository is private
   (GitHub answers "Not Found" without it), and a short expiry.
4. Put it in SSM, outside every stage's prefix:
   `aws ssm put-parameter --region <region> --type SecureString --name /<project>/AMPLIFY_GITHUB_ACCESS_TOKEN --value '<token>'`.
5. Run `bootstrap`. Then delete the parameter and revoke the token:
   Amplify keeps none, the apps ignore the token after creation, and the
   encrypted copy in the Pulumi state is useless once revoked. `bootstrap`
   asks for the token again only while an app is still to be created.

### Pages: more Next.js apps on Amplify

`pages` holds every other Next.js app, by a name of its own, and each gets all
of the above — one app per stage from `bootstrap`, the branch and the host
from `up`, the deploy role held to its own stage's apps:

```ts
domain: { zone: 'acme.com' },
pages: {
  landing: amplify({ app: 'landing', apex: true }),
},
```

- **Folder:** `apps/<app>`. **Parameters:** `<APP>_URL`, `<APP>_ORIGIN` and
  `<APP>_AMPLIFY_APP_ID` (`LANDING_URL`).
- **The API:** the page's server reads the API's address as `API_URL`, and the
  API reads the page's as `<APP>_ORIGIN`, for CORS. A page with
  `enabled: false` keeps its `<APP>_ORIGIN`, so the API still boots; without a
  `domain` that is refused, since only a deployed page has an address.
- **Plain values:** `variables: ['CONSOLE_ORIGIN', 'CONTACT_EMAIL']` hands them to
  the page's build and server. An address the stage writes is taken from it;
  any other is read from SSM, and `up` refuses while one is missing. A name
  that says secret, token, password or private is refused.
- **Secrets:** none unless listed. `amplify()`'s default is the blueprint's two,
  and `defineInfra` takes them out of a page.
- **Build:** the blueprint's build spec, with `PAGE_COMMIT` and `PAGE_SECRETS`
  as its variables.
- **Deploy:** `deploy-page --stage <s> --page landing --sha <sha>`, what
  `deploy-blueprint` does for the blueprint.

**Where it answers.** `<subdomain>.<zone>` in `prd`, `<stage>-<subdomain>.<zone>`
elsewhere. With `apex: true` it answers in `prd` at the zone itself, and
`www.<zone>` redirects to it with a 301 (a custom rule of the app); the other
stages do not change. One page takes the zone, never the blueprint, and two
pieces with one host are refused.

The zone's mail stays as it is: Amplify adds an address record at `<zone>`, one
at `www.<zone>` and a validation record, beside the DKIM, DMARC and MX ones, and
`prd`'s role may write no other name of the zone. An address record already at
`<zone>` or `www.<zone>` — a site hosted elsewhere — must go before the `up`.

A page added, or its `apex` changed, needs a `bootstrap` before the next `up`:
the app, its redirect and the role's DNS names are `bootstrap`'s.

## Alarms on Discord

Every stage has one topic, `<stage>-<project>-alarms`, and one Lambda of the
same name that posts each alarm to `#alerts`, when it opens and when it is
back to normal: the resource, the value, the limit, since when, and the link
to CloudWatch. The address is the GitHub secret `DISCORD_WEBHOOK_ALERTS`: the
deploy writes it to SSM, before `up`, with

```bash
turystack-infra discord --stage prd   # DISCORD_WEBHOOK_ALERTS and, with budget(), DISCORD_WEBHOOK_BUDGET
```

The value goes in a file only its owner reads, never in an argument or the log,
and ends as the SecureString `/<stage>/<project>/DISCORD_WEBHOOK_ALERTS`. A
missing secret is a line in the log: what SSM has stays. Without an address the
Lambda says so in its log and nothing fails.

| Alarm | Opens when | With |
|---|---|---|
| `workers-dead-letters` | a message waits in any dead-letter queue; the notice names the queues | `workers()` |
| `workers-function-errors` | any Lambda of the stage failed in 5 minutes; the notice names the functions | `workers()` |
| `api-errors` | the API answered 5xx five times or more in 5 minutes, at the gateway | `service()` |
| `email-bounces` | 4% of the mail bounces (AWS reviews the account at 5%) | `email()` |
| `email-complaints` | 0.08% of the mail is marked as spam (AWS reviews at 0.1%) | `email()` |
| `host-*` | the status checks, CPU credits, memory and both disks | `network({ host })` |
| `database-*` | the backup, the restore test, the stanza and the WAL archive | Postgres on the host |

**The workers are watched by two alarms, not two per handler.** Every 5
minutes the Lambda counts the messages of every `-dlq` queue and the errors of
every function of the stage, and publishes both as metrics
(`Turystack/Workers`). An alarm per queue and per function would cost
US$ 0.20 a month a handler. When the watch itself stops, `#alerts` says
`No data`. It never reads a message.

The SES rates are the account's in the region, as AWS judges them: two stages
that send mail tell the same alarm twice.

The deploy role gets the grants from `bootstrap`: run it before the first
`up` of this version.

## Budget

What the AWS account may spend in a month, told in `#budget`. Optional, and
the account's, not a stage's — `bootstrap` creates it:

```ts
import { budget, defineInfra } from '@turystack/infra'

export default defineInfra({
  // …
  budget: budget({
    monthlyLimitUsd: 80,
    dailyReport: { hour: 9, timeZone: 'America/Sao_Paulo', topServices: 8 },
    alertAtPercent: [50, 80, 100],
    anomaly: { percentAboveAverage: 50, minimumUsd: 2 },
  }),
})
```

Only `monthlyLimitUsd` is required: the report is at 9:00 UTC with 8 services
and the warnings at 50, 80 and 100% by default; without `anomaly` no service
is singled out. The address is the GitHub secret `DISCORD_WEBHOOK_BUDGET`,
written to `/<project>/DISCORD_WEBHOOK_BUDGET` like the one above; the deploy
role may write it and never read it.

- **Once a day**, a Lambda reads Cost Explorer and posts the last closed day,
  the month to date, the projection, the limit and the situation — `On track`,
  `At risk` (the projection passes the limit) or `Over limit` (the month
  already did) — then each service, and `Other` with the rest.
- **Credits never hide the spending.** The report and the warnings count what was
  used; what AWS credits paid is its own line, so the day they end is no surprise.
- **The moment it happens**, AWS Budgets warns that a percentage of the limit
  was spent, whatever the report does. A budget with no action costs nothing.
- **The last closed day is the one before yesterday, in UTC**: AWS refreshes a
  day for up to 24 hours after it ends. The message names it.
- **The projection** is the month to date plus the average of the last seven
  closed days for each day left. A charge that comes once — a tax, a fee, a
  domain — is in the month and not in the average.
- **With several projects in the account**, the total is the account's and one
  line is the project's, by its `turystack:project` tag. The Lambda makes it a
  cost tag by itself, and the line comes within 24 hours. In an organization
  only the management account may: a person activates it there, in Billing →
  Cost allocation tags. Until then the report has the total alone.
- **Cost Explorer charges US$ 0.01 a page**: two reads a day, each usually one
  page, about US$ 0.60 a month.

## Commands

```bash
turystack-infra bootstrap                          # once, with an administrator's credentials and gh
turystack-infra check                              # the declaration and the app folders it deploys
turystack-infra account                            # what AWS lets the account do of what the project uses
turystack-infra domain                             # the zone's name servers; exit 1 until the domain answers through them
turystack-infra preview --stage dev [--comment f]  # what up would change
turystack-infra up --stage dev [--image <sha>]     # refuses while a declared secret is missing
turystack-infra drift --stage stg                  # exit 1 when the stage drifted
turystack-infra outputs --stage dev
turystack-infra config-json --stage dev --app console [--out dir]
turystack-infra migrate [postgres|dynamodb] --stage dev  # one migration, or every one
turystack-infra seed --stage dev                   # the platform's own records, after the migration
turystack-infra release-lock --stage dev [--force]  # the lock a dead deploy left on the workers
turystack-infra deploy-api --stage dev --image <sha>  # the tasks, or every function
turystack-infra deploy-site --stage dev --app console --sha <sha>
turystack-infra deploy-blueprint --stage dev --sha <sha>  # Amplify builds that commit
turystack-infra deploy-page --stage dev --page landing --sha <sha>  # the same, for one of pages
turystack-infra deploy-realtime --stage dev --sha <sha>   # the realtime authorizer, from the workers artifact
turystack-infra record --stage dev --sha <sha> [--rollback]
turystack-infra previous --stage prd
turystack-infra env --stage dev --keys API_URL,TEST_API_KEY
turystack-infra discord --stage dev                # the addresses of #alerts and #budget into SSM
turystack-infra artifact upload|download --app <name> --sha <sha> …
turystack-infra image --sha <sha>                  # the API's image, built once
turystack-infra mobile signing --stage dev --app <name> --platform ios|android
turystack-infra mobile upload --stage dev --app <name> --platform ios|android --build <n> --from <dir>
turystack-infra mobile publish --stage dev|prd --app <name> --platform ios|android --identifier <id> --from <dir>
```

`@turystack/pipeline` renders the Main, Release, Nightly and Rollback
workflows from this declaration; they call these commands.

The package entry (`defineInfra`, the constructors, the name catalogue)
loads no Pulumi; only the bin does.

## Not exercised for real

Proven offline only: Pulumi runtime mocks, the policies as data, the AWS
CLI calls as argument lists. No stack has been deployed, no command has
reached AWS. To prove on a real account: the VPC Link V2 in an account with
load balancers blocked, and the deploy roles' tag-scoped permissions.

The alarms on Discord and the budget: the code of both Lambdas ran whole in
the tests, on AWS clients that answer from memory. No alarm, no report and no
AWS Budgets warning has reached a real channel yet.

The API as functions: that a deploy role with these policies may create
them, their integrations and schedules, and the time a deploy of fifty
functions takes. The limited update was run with Pulumi on a local state.

The realtime API too: that AppSync accepts `appsync:EventPublish` held by
the namespace's tags (the service authorization reference lists
`aws:ResourceTag` for it), that `CreateApi` and `CreateChannelNamespace`
carry Pulumi's default tags as request tags, that the API's `dns` holds the
two hosts as written, and the `aws lambda wait function-updated-v2` of
`deploy-realtime`.

The roles' trust is proven against the documents, not against STS and
GitHub. Only a real run shows that GitHub's token carries `job_workflow_ref`
for a job of a workflow that calls no reusable workflow, equal to the
running workflow's `<repository>/.github/workflows/<file>@<ref>` (GitHub's
reference defines it for reusable workflows; Sigstore's Fulcio reads it as
every GitHub Actions job's build signer). If it does not, the failure is
closed: STS refuses every role assumption, so nothing deploys rather than
anything deploying unchecked. The first real run must decode a job's token
(the claims of `ACTIONS_ID_TOKEN_REQUEST_URL`'s answer, `jq` on its
payload) and confirm the claim before the trust is relied on; that a scheduled Nightly runs at
`refs/heads/<base branch>`; and that `gh api` takes the environment,
branch-policy and ruleset bodies as written — no call has reached GitHub.
The artifacts' conditional write is proven against the documents and the
command line: that S3 fills `s3:if-none-match` in the identity policy's
context as in the bucket policy's (the service reference lists it among
`PutObject`'s condition keys), and that the runner's AWS CLI has
`--if-none-match`, need a real account.

A native release's signing and publishing are proven against the
documents and the command lines: that `security` accepts this keychain
sequence on GitHub's macOS image without a prompt, that Xcode finds the
profiles in `UserData/Provisioning Profiles`, that `GetSecretValue` on a
`<stage>/<project>/signing/*` ARN (Secrets Manager appends `-XXXXXX`) is
allowed by that pattern, that fastlane 2.241.2 takes these options
non-interactively — `deliver` runs its precheck before submitting, which
may need metadata the API key cannot read — and that Play accepts a draft
on the production track from the service account, need a real runner,
account and store records.

The test inbox's filter is proven against SES's documented event: that
Easy DKIM's signature of a stage's mail yields DKIM `PASS`, and the
stage's DMARC record `PASS`, at its own inbound endpoint needs a real
stage. The sending identity's mail records follow the SES developer guide:
Easy DKIM's three CNAMEs verify the identity and sign with
`d=<identity>`; no custom MAIL FROM, since DMARC passes on an aligned
DKIM signature alone ("Complying with DMARC through DKIM",
[SES guide](https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dmarc.html));
`p=reject` because a stage's subdomain is new and only SES sends from it
(the guide's "best for new domains"). `prd` publishes no DMARC record: it
sends from the project's own domain, whose policy is the organisation's —
there the test inbox files by DKIM `PASS`. The deploy role may change only
`*._domainkey.<identity>` and, outside `prd`, `_dmarc.<identity>` of its
own stage (`stageHostNames`), never the test domain's records, which are
`bootstrap`'s. Unproven until a real zone: that the CNAMEs verify the
identity within SES's window.

The IAM and tag denies are proven against the documents, not against AWS.
Only a real account shows how each service fills the request context:
that every tag-scoped service sets `aws:ResourceTag` on its tagging
actions (one that leaves it empty would let a role retag another stage's
resource through `StageTaggedCreate`). An existing resource with no stage
tag at all — not Turystack's — can still be tagged and claimed in every
tag-scoped service but EC2, the one that says when it is creating
(`ec2:CreateAction`); the account is meant to hold only the project. And
that no Pulumi resource of the stage tags an EC2
resource after creating it, which `UntaggedNetworkUnclaimed` would refuse;
that the boundary holds everything the workers' stack grants its role;
and that `up` still runs end to end under the narrower role. For the
workers: that SST passes the `providers.aws.defaultTags` of
`sst.config.ts` to its AWS provider; that its rules and schedules keep the
`<project>-workers-<stage>-` names (a long handler name makes SST drop the
app or the stage from them, which these grants then refuse); that SST asks
for nothing the workers' grants leave out (`ListBucket` on its buckets is
granted without a prefix condition; a call outside these grants fails the
deploy, not silently); and that `nestjs-events deploy` runs end to end
under the stage's role. The asset bucket `sst-asset-*` is every SST app's
of the account, its keys `assets/<component>-code-<hash>.zip` carry no
stage: a stage's role can write or delete a key another stage's deploy then reads,
between that deploy's upload and Lambda's copy of it. Closing that needs
SST to keep each stage's bundles apart, which it does not.

The test inbox, unproven until a real account: that SES receiving
accepts the `e2e.<stage identity>` domain once DKIM verifies it; that the
receipt rule's creation-time test write passes with the bucket policy's
`aws:SourceArn` and `aws:SourceAccount`; that SES invokes the indexer only
after the S3 action wrote the object; that a message the API sends with
SES reaches its own account's inbound endpoint and keeps the
`X-Turystack-Test-Message` header; and how long that takes (the E2E reads
it with `eventually`); that `describe-active-receipt-rule-set` answers
`None` when no rule set is active, as `bootstrap`'s check reads it. A
second project with a test inbox in the same account and region is
refused by `bootstrap` rather than replacing this one's.

The blueprint on Amplify, unproven until a real account and repository
run it: that the clone Amplify makes holds the commit a Release or a
Rollback names (the build spec fetches it from `origin` when it does not —
whether that fetch is authorized inside Amplify's build is unknown), that
`nvm install 24` gives Node 24 in the build image and that the SSR runtime
serves Next.js 16, that a revoked token leaves the GitHub App connection
working, that `update-branch` keeps the fields it is not sent, and that a
stage's host can be associated as its own domain. Of `apex`: that the zone
can belong to one app while others hold hosts under it, that the 301 of `www`
runs before the Next.js server, and that Amplify's validation record is as long
as the role allows (31 or 32 characters after the `_`).

## Architecture

`defineInfra` also records the declaration for the project's architecture
document; `@turystack/infra/architecture` reads it back as plain data:

```ts
import { describeArchitecture } from '@turystack/infra/architecture'

describeArchitecture()
// [{ section: 'infra', source: '@turystack/infra', version: 1,
//    items: [{ id: 'api', kind: 'service', app: 'api',
//              stages: { dev: { count, cpu, memory, host?, service, … }, stg: …, prd: … } },
//            { id: 'site:auth', kind: 'site', … }, { id: 'database', kind: 'postgres', … }, …],
//    meta: { project, region, stages, secrets, baseBranch?, domainZone? } }]
```

One item per declared resource (`api`, `blueprint`, `workers`, `database`,
`cache`, `network`, `email`, `site:<key>`, `page:<key>`), sorted by id, with each stage's
values resolved (`{ default, prd }` → the value that stage takes) and the
names this package already derives (`dev-<project>-api`, the hosts under
`domain.zone`). `secrets` are catalogue names, never values: nothing is read
from the environment and no AWS is called. `repository` and
`releaseApprovers` are left out. The record lives on `globalThis` under
`Symbol.for('@turystack/infra:architecture')`, so a second copy of the
package reads the same one; the last `defineInfra` wins, and no call means
no section. `infra/infra.ts` is not imported by an app at boot: the project's
architecture collector imports it as a root of its own.

## Documentation

Options, API reference and examples:

**https://tury.dev/libs/infra**

## Development

```bash
pnpm typecheck
pnpm check
pnpm test
pnpm build
```

## License

[MIT](https://github.com/turystack/infra/blob/main/LICENSE) © Turystack
