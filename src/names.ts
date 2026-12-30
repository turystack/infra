import { createHash } from 'node:crypto'

import {
	type EnvName,
	isStageName,
	originEnvName,
	STAGE_NAME_MAX_LENGTH,
	type Stage,
	type StageName,
} from '@turystack/nestjs-config/env'

import { BUDGET_WEBHOOK_PARAMETER } from './budget-report.js'

/**
 * The longest project name: the project is the second segment of every
 * resource name, and with a 12-character stage, a 3-letter domain code and a
 * handler of {@link HANDLER_NAME_MAX_LENGTH} characters every name of a
 * 64-character type still fits whole.
 */
export const PROJECT_NAME_MAX_LENGTH = 16

/**
 * What a project is spelled with: lowercase letters, digits and single
 * `-` between them, starting with a letter. It spells resource names, SSM
 * paths and DNS labels.
 */
export const PROJECT_NAME_PATTERN = /^[a-z](?:[a-z0-9]|-(?=[a-z0-9]))*$/

/**
 * The resource types a name ends in, and the longest name AWS accepts for
 * each: Lambda functions (`fn`), IAM roles (`role`), EventBridge rules
 * (`rule`) and Scheduler schedules (`sch`) 64, SQS queues (`q`) and their
 * dead-letter queues (`dlq`) 80, S3 buckets 63, event buses 256, DynamoDB
 * tables (`table`) 255.
 */
export const RESOURCE_NAME_LIMITS = {
	bucket: 63,
	bus: 256,
	dlq: 80,
	fn: 64,
	q: 80,
	role: 64,
	rule: 64,
	sch: 64,
	table: 255,
} as const

/** The suffix every resource name ends in. */
export type ResourceType = keyof typeof RESOURCE_NAME_LIMITS

/** The types of one workers handler's resources. */
export type HandlerResourceType = Exclude<
	ResourceType,
	'bucket' | 'bus' | 'role' | 'table'
>

/**
 * The longest handler name: its intent in kebab-case
 * (`expire-checkout-sessions`). With a stage of at most 12 characters, a
 * project of at most {@link PROJECT_NAME_MAX_LENGTH} and a 3-letter domain
 * code, every name of a 64-character type fits whole — the hash is only a
 * safety net. `gate:handler-name-length` holds a project to it.
 */
export const HANDLER_NAME_MAX_LENGTH = 25

/** A handler name: lowercase letters and digits, single `-` between words. */
export const HANDLER_NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/**
 * A domain code: three lowercase letters, the domain's business-rule id
 * prefix lowercased (`BIL-14` → `bil`). The project declares one per domain
 * in its root `package.json` › `turystack.domainCodes`.
 */
export const DOMAIN_CODE_PATTERN = /^[a-z]{3}$/

/**
 * The fixed codes of the consumers a library ships into the workers app,
 * by the folder each sits in: `notifications/`
 * (`@turystack/nestjs-notifications`, its `NotificationHandler`),
 * `database-translation/` (`@turystack/nestjs-database`) and
 * `event-outbox/` — the outbox relay `@turystack/nestjs-events` adds to
 * every workers stack on its own.
 */
export const LIBRARY_DOMAIN_CODES: Readonly<Record<string, string>> = {
	'database-translation': 'trl',
	'event-outbox': 'obx',
	notifications: 'ntf',
}

/** Hex characters of the hash an abbreviated name carries. */
export const RESOURCE_NAME_HASH_LENGTH = 4

/** What the middle of a name is spelled with: lowercase letters, digits and `-`. */
const RESOURCE_NAME_MIDDLE = /^[a-z0-9-]*$/

/**
 * The name of one resource: `<stage>-<project>-<name>-<type>` — stage first,
 * the type always last (`dev-acme-bus`, `joao-acme-eml-send-email-fn`).
 *
 * A name over AWS's limit for its type is abbreviated, deterministically: it
 * keeps `<stage>-<project>-` and `-<type>`, cuts the middle, and puts the
 * first {@link RESOURCE_NAME_HASH_LENGTH} hex characters of the sha256 of the
 * full name before the type
 * (`ntf-notify-organization-members-daily`, a handler over 25 characters:
 * `christopher1-acme-marketplace-ntf-notify-organization-me-e86e-fn`, 64).
 * Two names that differ only past the cut still differ in the hash.
 *
 * This is the one implementation; `@turystack/nestjs-events` keeps a copy for
 * its CLI and its SST stack (it does not depend on this package), held
 * identical by its parity test over these same vectors.
 *
 * @throws {Error} when the stage, project or name is not spelled as one.
 */
export function awsResourceName(
	stage: StageName,
	project: string,
	name: string,
	type: ResourceType,
): string {
	if (!isStageName(stage)) {
		throw new Error(
			`Stage "${stage}" must be at most ${STAGE_NAME_MAX_LENGTH} lowercase letters and digits, starting with a letter`,
		)
	}
	if (
		project.length > PROJECT_NAME_MAX_LENGTH ||
		!PROJECT_NAME_PATTERN.test(project)
	) {
		throw new Error(
			`Project "${project}" must be at most ${PROJECT_NAME_MAX_LENGTH} lowercase letters, digits and single -, starting with a letter`,
		)
	}
	if (!RESOURCE_NAME_MIDDLE.test(name)) {
		throw new Error(
			`Resource name "${name}" must be lowercase letters, digits and -`,
		)
	}
	const limit = RESOURCE_NAME_LIMITS[type]
	const prefix = `${stage}-${project}-`
	const suffix = `-${type}`
	const middle = name.replace(/^-+|-+$/g, '')
	const full = middle ? `${prefix}${middle}${suffix}` : `${prefix}${type}`

	if (full.length <= limit) {
		return full
	}

	const hash = createHash('sha256')
		.update(full)
		.digest('hex')
		.slice(0, RESOURCE_NAME_HASH_LENGTH)
	const room =
		limit - prefix.length - suffix.length - RESOURCE_NAME_HASH_LENGTH - 1
	const kept = middle.slice(0, room).replace(/-+$/, '')

	return `${prefix}${kept ? `${kept}-` : ''}${hash}${suffix}`
}

/**
 * What one workers handler is called by everywhere: `<dom>-<handler>` — its
 * domain's 3-letter code and its name (`bil-expire-checkout-sessions`). It is
 * the middle of every resource name of the handler and the name of its
 * bundle: `<dom>-<handler>.mjs`, Lambda handler `<dom>-<handler>.handler`
 * (no dot inside it: the runtime cuts the module name at the first dot).
 *
 * @throws {Error} when the code is not three lowercase letters or the
 * handler is not kebab-case.
 */
export function workersBundleName(domain: string, handler: string): string {
	if (!DOMAIN_CODE_PATTERN.test(domain)) {
		throw new Error(
			`Domain code "${domain}" must be three lowercase letters — the domain's rule id prefix (BIL → bil)`,
		)
	}
	if (!HANDLER_NAME_PATTERN.test(handler)) {
		throw new Error(
			`Handler name "${handler}" must be kebab-case: lowercase letters and digits, single - between words`,
		)
	}
	return `${domain}-${handler}`
}

/**
 * A workers resource of one handler:
 * `<stage>-<project>-<dom>-<handler>-<type>` — its function (`fn`), queue
 * (`q`), DLQ (`dlq`), rule (`rule`) or schedule (`sch`).
 */
export function workersResourceName(
	stage: StageName,
	project: string,
	domain: string,
	handler: string,
	type: HandlerResourceType,
): string {
	return awsResourceName(
		stage,
		project,
		workersBundleName(domain, handler),
		type,
	)
}

/**
 * The one role the whole workers app runs as:
 * `<stage>-<project>-workers-role` — `workers`, not a domain code: one role
 * for the whole app. Every function, and Scheduler invoking one, assumes
 * it — never a role per function.
 */
export function workersRoleName(stage: StageName, project: string): string {
	return awsResourceName(stage, project, 'workers', 'role')
}

/** The workers' idempotency table, without its stage and project. */
export const WORKERS_IDEMPOTENCY_TABLE = 'idempotency-table'

/**
 * The stage's idempotency table: `<stage>-<project>-idempotency-table`,
 * created by the workers stack (`nestjs-events deploy`): every consumer
 * records there the deliveries it already ran.
 */
export function idempotencyTableName(
	stage: StageName,
	project: string,
): string {
	return awsResourceName(stage, project, 'idempotency', 'table')
}

/** The project bus: `<stage>-<project>-bus`. */
export function busName(stage: StageName, project: string): string {
	return awsResourceName(stage, project, '', 'bus')
}

/**
 * The stage's realtime API (AppSync Events): `<stage>-<project>-realtime`.
 * AppSync takes at most 50 characters, which a 3-letter stage and a
 * project of at most {@link PROJECT_NAME_MAX_LENGTH} leave far behind.
 */
export function realtimeApiName(stage: Stage, project: string): string {
	return resourceName(stage, project, 'realtime')
}

/**
 * The realtime API's authorizer: `<stage>-<project>-realtime-authorizer-fn`.
 * No workers handler is named so — theirs carry a 3-letter domain code
 * after the project — and the workers' role and grants already reach it.
 */
export function realtimeAuthorizerName(stage: Stage, project: string): string {
	return awsResourceName(stage, project, 'realtime-authorizer', 'fn')
}

/**
 * What a stage with `realtime` writes for its apps: the HTTP endpoint the
 * API and the workers publish to with IAM (`https://<host>/event`), the
 * region they sign for (the stage's), the WebSocket the apps connect to
 * (`wss://<host>/event/realtime`), and the channel namespaces,
 * comma-separated (`user,chat`). The API reads all four.
 */
export const REALTIME_ENVIRONMENT_KEYS = [
	'REALTIME_EVENTS_ENDPOINT',
	'REALTIME_EVENTS_NAMESPACES',
	'REALTIME_EVENTS_REGION',
	'REALTIME_EVENTS_WEBSOCKET_ENDPOINT',
] as const

/**
 * The one name catalogue of a project's AWS resources. Every name the
 * library, the generated workflows and the deploy commands use is spelled
 * here, nowhere else.
 *
 * A stage's resources are `<stage>-<project>-<name>` — stage first, as the
 * workers stack of `@turystack/nestjs-events` names its own — and its
 * parameters live under `/<stage>/<project>/<KEY>`, the keys spelled as in
 * `@turystack/nestjs-config/env`. One AWS account holds every stage; the
 * prefix is what keeps them apart, and what each stage's deploy role is
 * scoped to.
 */
export function resourceName(
	stage: Stage,
	project: string,
	name: string,
): string {
	return `${stage}-${project}-${name}`
}

/** `/<stage>/<project>/<KEY>`: where a stage's value is read and written. */
export function parameterName(
	stage: Stage,
	project: string,
	key: EnvName | string,
): string {
	return `${parameterPrefix(stage, project)}${key}`
}

/** `/<stage>/<project>/`: every parameter of one stage. */
export function parameterPrefix(stage: Stage, project: string): string {
	return `/${stage}/${project}/`
}

/**
 * The parameter a site writes for the API: `AUTH_APP_URL` for the sign-in
 * app, `<APP>_ORIGIN` for the others.
 */
export function siteParameter(app: string, signIn: boolean): string {
	return signIn ? 'AUTH_APP_URL' : originEnvName(app)
}

/**
 * The parameters of a page on Amplify: `<APP>_URL`, its address,
 * `<APP>_ORIGIN`, the same address as the API reads it, and
 * `<APP>_AMPLIFY_APP_ID`, the app `bootstrap` made for the stage.
 */
export function pageParameters(app: string): {
	appId: string
	origin: string
	url: string
} {
	const prefix = app.toUpperCase().replaceAll('-', '_')

	return {
		appId: `${prefix}_AMPLIFY_APP_ID`,
		origin: originEnvName(app),
		url: `${prefix}_URL`,
	}
}

/** `api` → `api.acme.com` in prd, `dev-api.acme.com` elsewhere. */
export function hostName(
	stage: Stage,
	subdomain: string,
	zone: string,
): string {
	return stage === 'prd'
		? `${subdomain}.${zone}`
		: `${stage}-${subdomain}.${zone}`
}

/**
 * A short, stable suffix for a bucket name: S3 names are global across every
 * account and region, so it hashes both with the project. The same FNV-1a the
 * workers stack of `@turystack/nestjs-events` uses for its bucket.
 */
export function bucketSuffix(
	account: string,
	region: string,
	project: string,
): string {
	let value = 0x811c9dc5

	for (const character of `${account}:${region}:${project}`) {
		value = Math.imul(value ^ character.charCodeAt(0), 0x01000193) >>> 0
	}

	return value.toString(16).padStart(8, '0').slice(0, 6)
}

/** The site of an app, as a stage names its bucket and distribution. */
export function siteName(app: string): string {
	return `site-${app}`
}

/**
 * The names of one stage, all derived from the stage and the project.
 * `account` and `region` only enter bucket names.
 */
export function stageNames(options: {
	account: string
	project: string
	region: string
	stage: Stage
}) {
	const name = (suffix: string) =>
		resourceName(options.stage, options.project, suffix)
	const suffix = bucketSuffix(options.account, options.region, options.project)

	return {
		apiLogGroup: `/ecs/${name('api')}`,
		apiService: name('api'),
		apiTaskFamily: name('api'),
		cluster: name('cluster'),
		database: name('database'),
		/** The host's Postgres backups (pgBackRest, `pg_dump`): `<stage>-<project>-database-backup-<hash>`. */
		databaseBackupBucket: `${name('database-backup')}-${suffix}`,
		deployRole: deployRoleName(options.stage, options.project),
		emailConfigurationSet: name('email'),
		migrationTaskFamily: name('migration'),
		namespace: `${options.stage}.${options.project}.internal`,
		/** A bucket of one site: `<stage>-<project>-site-<app>-<hash>`. */
		siteBucket: (app: string) => `${name(siteName(app))}-${suffix}`,
		/** The files people send: `<stage>-<project>-storage-<hash>`. */
		storageBucket: `${name('storage')}-${suffix}`,
		testInboxBucket: testInboxBucketName(options),
		workersRole: runtimeRoleNames(options.stage, options.project).workers,
	}
}

/**
 * The stage's SES identity: the declared domain in `prd`, `<stage>.<domain>`
 * in the others, so `dev` never sends as `prd`.
 */
export function stageEmailIdentity(identity: string, stage: Stage): string {
	return stage === 'prd' ? identity : `${stage}.${identity}`
}

/**
 * The Easy DKIM records of a stage's sending identity, as its deploy role
 * may write them: `<token>._domainkey.<identity>`, three tokens SES picks
 * when the identity is created. SES verifies the identity, and signs its
 * mail with `d=<identity>`, once they resolve.
 */
export function emailDkimRecordPattern(identity: string): string {
	return `*._domainkey.${identity}`
}

/** Where `www` of the zone lives: the page with `apex` redirects it to the zone. */
export function apexRedirectHost(zone: string): string {
	return `www.${zone}`
}

/**
 * The ACM validation record of the zone itself, `_<hash>.<zone>`, by its exact
 * length: `_*.<zone>` would also match `_dmarc.<zone>` and every other stage's
 * validation records. The hash is 32 characters, and AWS's own example of
 * Amplify's record shows 31.
 */
export function apexValidationRecordPatterns(zone: string): string[] {
	return [
		31,
		32,
	].map((length) => `_${'?'.repeat(length)}.${zone}`)
}

/** The DMARC policy record of a sending identity: `_dmarc.<identity>`. */
export function emailDmarcRecordName(identity: string): string {
	return `_dmarc.${identity}`
}

/**
 * The DMARC policy a stage below `prd` publishes for its own sending
 * subdomain, which nobody else sends from: reject what is not signed by it,
 * strictly aligned — what SES's Easy DKIM signature always is. `prd` sends
 * from the project's own domain and publishes nothing: its DMARC policy is
 * the organisation's.
 */
export const EMAIL_DMARC_POLICY = 'v=DMARC1; p=reject; adkim=s'

/**
 * The domain the stage's test inbox receives: `e2e.<the stage's identity>`
 * (`e2e.acme.com`, `e2e.dev.acme.com`) — `TEST_EMAIL_DOMAIN`, every run's
 * address lives under it.
 */
export function testEmailDomain(identity: string, stage: Stage): string {
	return `e2e.${stageEmailIdentity(identity, stage)}`
}

/**
 * The bucket the stage's test inbox receives into:
 * `<stage>-<project>-test-inbox-<hash>`, the hash of the account, region
 * and project — another project's inbox, whatever its name, never shares it.
 */
export function testInboxBucketName(options: {
	account: string
	project: string
	region: string
	stage: Stage
}): string {
	return `${resourceName(options.stage, options.project, 'test-inbox')}-${bucketSuffix(options.account, options.region, options.project)}`
}

/**
 * The receipt rule set of the project's test inboxes. SES keeps one
 * receipt rule set active per account and region, so it is the project's,
 * not a stage's: one rule per stage inside it.
 */
export function testInboxRuleSetName(project: string): string {
	return `${project}-test-inbox`
}

/** One stage's receipt rule: `<stage>-<project>-test-inbox`. */
export function testInboxRuleName(stage: Stage, project: string): string {
	return resourceName(stage, project, 'test-inbox')
}

/**
 * The function that files what SES received by address, and its role:
 * `<stage>-<project>-test-inbox-indexer`, `bootstrap`'s. The stage's grants
 * cover its prefix, so the policies deny this name to the deploy role, to the
 * roles it creates and to the test role.
 */
export function testInboxIndexerName(stage: Stage, project: string): string {
	return resourceName(stage, project, 'test-inbox-indexer')
}

/** Days the test inbox keeps a message. */
export const TEST_INBOX_RETENTION_DAYS = 7

/**
 * The roles a stage's code runs as, which its deploy role creates and may
 * hand to ECS and Lambda: the API's execution and task roles, the workers'.
 */
export function runtimeRoleNames(stage: Stage, project: string) {
	return {
		/** What the stage's alarm notices, and the watch over the workers, run as. */
		alarms: resourceName(stage, project, 'alarms'),
		apiExecution: resourceName(stage, project, 'api-execution'),
		apiTask: resourceName(stage, project, 'api-task'),
		/** The host's instance profile role: ECS agent, SSM, CloudWatch, backups. */
		host: resourceName(stage, project, 'host'),
		/** What ECS pulls the host's Postgres and PgBouncer images and reads their secrets with. */
		hostExecution: resourceName(stage, project, 'host-execution'),
		/** What Data Lifecycle Manager snapshots the host's data volume as. */
		hostSnapshots: resourceName(stage, project, 'host-snapshots'),
		workers: workersRoleName(stage, project),
	}
}

/**
 * The role the sync of the DynamoDB tables runs as, when the project
 * declares one: the only one of the stage that creates a table.
 */
export function dynamodbMigrationRoleName(
	stage: Stage,
	project: string,
): string {
	return resourceName(stage, project, 'api-migration-dynamodb')
}

/**
 * The managed policy `bootstrap` attaches to a stage's deploy role: its
 * denies, kept apart from its grants.
 */
export function deployGuardrailsName(stage: Stage, project: string): string {
	return resourceName(stage, project, 'deploy-guardrails')
}

/**
 * The managed policy `bootstrap` attaches to a stage's deploy role when the
 * project has workers: what their SST stack's deploy needs.
 */
export function deployWorkersName(stage: Stage, project: string): string {
	return resourceName(stage, project, 'deploy-workers')
}

/**
 * The managed policy `bootstrap` attaches to every stage's deploy role: what
 * it publishes — the stage's DNS records, its email identity, the blueprint's
 * builds, the native apps' artifacts and signing — apart from the inline
 * grants, which IAM caps at 10,240 characters.
 */
export function deployPublishName(stage: Stage, project: string): string {
	return resourceName(stage, project, 'deploy-publish')
}

/**
 * The managed policy `bootstrap` attaches to a stage's deploy role when the
 * stage has a host: what creating the instance and its parts needs.
 */
export function deployHostName(stage: Stage, project: string): string {
	return resourceName(stage, project, 'deploy-host')
}

/**
 * The SST app of a project's workers, as `nestjs-events` names it in the
 * `sst.config.ts` it renders: SST prefixes the rules and schedules it names
 * itself with it, and keys its state and passphrase by it.
 */
export function workersStackName(project: string): string {
	return `${project}-workers`
}

/** Where SST records the storage it keeps once per account and region. */
export const SST_BOOTSTRAP_PARAMETER = '/sst/bootstrap'

/**
 * The managed policy `bootstrap` creates for each stage, and that every
 * role the stage's deploy role creates must carry as its permissions
 * boundary: whatever such a role's own policies say, it reaches no more
 * than the stage.
 */
export function permissionsBoundaryName(stage: Stage, project: string): string {
	return resourceName(stage, project, 'permissions-boundary')
}

/**
 * The role a stage's deploy jobs assume through GitHub's OIDC: one per
 * stage, its policy scoped to that stage's prefix.
 */
export function deployRoleName(stage: Stage, project: string): string {
	return resourceName(stage, project, 'deploy')
}

/**
 * The role a stage's E2E jobs and its Test Sweeper assume, apart from the
 * deploy role: they run the suite's code and its dependencies, so they read
 * the few parameters a suite needs and invoke the stage's handlers, nothing
 * that deploys. It trusts the stage's test environment only.
 */
export function testRoleName(stage: Stage, project: string): string {
	return resourceName(stage, project, 'tests')
}

/**
 * What every E2E job and the Test Sweeper read of the stage: the API's
 * address and the test audience's key.
 */
export const TEST_PARAMETER_KEYS: readonly EnvName[] = [
	'API_URL',
	'TEST_API_KEY',
]

/**
 * What an E2E suite reads of the stage: the API and its test key, and the
 * address of every site — a flow signs in at its client's origin, and a web
 * suite opens its own. The test role reads these and no other parameter.
 */
export function e2eParameterKeys(declaration: {
	disabledSites?: readonly {
		app: string
		signIn: boolean
	}[]
	sites: Readonly<
		Record<
			string,
			{
				app: string
				signIn: boolean
			}
		>
	>
}): string[] {
	return [
		...TEST_PARAMETER_KEYS,
		...[
			...Object.values(declaration.sites),
			...(declaration.disabledSites ?? []),
		]
			.map((site) => siteParameter(site.app, site.signIn))
			.sort(),
	]
}

/**
 * The read-only role the Pull Request's Infra Preview assumes: a pull
 * request reads the `dev` stack and changes nothing.
 */
export function previewRoleName(project: string): string {
	return `${project}-preview`
}

/**
 * What the account holds once for the project, outside every stage: the
 * Pulumi state and its key, the image repository, the artifacts every stage
 * promotes from, the mobile builds, and the roles.
 */
export function sharedNames(options: {
	account: string
	project: string
	region: string
}) {
	const suffix = bucketSuffix(options.account, options.region, options.project)

	return {
		artifactsBucket: `${options.project}-artifacts-${suffix}`,
		imageRepository: `${options.project}-api`,
		mobileArtifactsBucket: `${options.project}-mobile-artifacts-${suffix}`,
		secretsKeyAlias: `alias/${options.project}-pulumi-secrets`,
		stateBucket: `${options.project}-pulumi-state-${suffix}`,
	}
}

/** The Pulumi stack of the account-wide resources `bootstrap` creates. */
export const SHARED_STACK = 'shared'

/**
 * Where an artifact built once lives in the artifacts bucket: by commit
 * sha, so `stg` and `prd` deploy the very bytes `dev` ran.
 */
export function artifactKey(sha: string, app: string): string {
	return `${sha}/${app}.tar.gz`
}

/** The deployments of a stage, newest last: what Rollback reads. */
export function deploymentsKey(stage: Stage): string {
	return `deployments/${stage}.json`
}

/** The two native platforms: what a mobile build and its signing are for. */
export type MobilePlatform = 'android' | 'ios'

export const MOBILE_PLATFORMS: readonly MobilePlatform[] = [
	'android',
	'ios',
]

/**
 * The mobile artifacts of a stage and platform:
 * `<stage>/<platform>/<version>+<build>/`. A lifecycle removes `dev/`
 * after 30 days.
 */
export function mobileArtifactPrefix(
	stage: Stage,
	platform: MobilePlatform,
	version: string,
	build: string,
): string {
	return `${stage}/${platform}/${version}+${build}/`
}

/**
 * The stages a native build is published from: `dev` to the stores'
 * testers (TestFlight, Play's internal track) on every Main, `prd` to the
 * stores' review on every Release. `stg` is built and stored, never
 * published.
 */
export const MOBILE_PUBLISHING_STAGES: readonly Stage[] = [
	'dev',
	'prd',
]

/**
 * The store credentials a publishing stage keeps in SSM, as SecureStrings a
 * person puts: the App Store Connect API key (the `.p8`, base64, with its
 * key id and issuer id) and the Play service account's JSON (base64).
 */
export const MOBILE_STORE_PARAMETER_KEYS = {
	appStoreConnectIssuerId: 'APP_STORE_CONNECT_ISSUER_ID',
	appStoreConnectKey: 'APP_STORE_CONNECT_API_KEY',
	appStoreConnectKeyId: 'APP_STORE_CONNECT_KEY_ID',
	googlePlayServiceAccount: 'GOOGLE_PLAY_SERVICE_ACCOUNT',
} as const

/** Where a stage's store credentials live: `/<stage>-mobile/<project>/`. */
export function mobileStoreParameterPrefix(
	stage: Stage,
	project: string,
): string {
	return `/${stage}-mobile/${project}/`
}

/**
 * One store credential of a stage: `/<stage>-mobile/<project>/<KEY>` —
 * stage first, as every name, but outside `/<stage>/<project>/`, which the
 * running API and the workers read whole: a store key is the deploy role's
 * alone. No stage is named `<stage>-mobile` and no project holds a `/`, so
 * the prefix is no other stage's nor project's.
 */
export function mobileStoreParameterName(
	stage: Stage,
	project: string,
	key: string,
): string {
	return `${mobileStoreParameterPrefix(stage, project)}${key}`
}

/**
 * The Secrets Manager secret that signs a native app's release build in a
 * stage: `<stage>/<project>/signing/<app>`, a JSON object a person puts
 * (README, "Signing a native app"). Slashes, not dashes: a project's name
 * holds no `/`, so `dev/acme/signing/` is never a prefix of another
 * project's secrets the way `dev-acme-` is of `dev-acme-x-`.
 */
export function mobileSigningSecretName(
	stage: Stage,
	project: string,
	app: string,
): string {
	return `${stage}/${project}/signing/${app}`
}

/** Days a `dev` mobile build is kept. */
export const MOBILE_DEVELOPMENT_RETENTION_DAYS = 30

/** The account's budget, its topic, its Lambda and its schedule: once per project. */
export function budgetName(project: string): string {
	return `${project}-budget`
}

/**
 * Where a person puts the address of `#budget`: outside every stage's
 * prefix, since the budget is the account's.
 */
export function budgetWebhookParameter(project: string): string {
	return `/${project}/${BUDGET_WEBHOOK_PARAMETER}`
}

/**
 * Where a person puts, once, the GitHub personal access token `bootstrap`
 * creates the project's Amplify apps with: `/<project>/AMPLIFY_GITHUB_ACCESS_TOKEN`,
 * outside every stage's prefix, so no deploy role reads it. Amplify uses
 * the token to authorize the Amplify GitHub App and does not store it; once
 * the apps exist the parameter and the token can be deleted.
 */
export function githubAccessTokenParameter(project: string): string {
	return `/${project}/AMPLIFY_GITHUB_ACCESS_TOKEN`
}

/**
 * Where `bootstrap` writes the name servers of the zone it created
 * (`domain.create`), comma-separated: outside every stage's prefix, for a
 * person to read back.
 */
export function domainNameServersParameter(project: string): string {
	return `/${project}/DOMAIN_NAME_SERVERS`
}

/** The page that installs the Amplify GitHub App of a region on a GitHub account. */
export function amplifyGitHubAppInstallUrl(region: string): string {
	return `https://github.com/apps/aws-amplify-${region}/installations/new`
}

/** The tags every resource carries; the deploy roles are scoped by them. */
export function stageTags(stage: Stage, project: string) {
	return {
		'turystack:project': project,
		'turystack:stage': stage,
	}
}

export const STAGE_TAG = 'turystack:stage'
export const PROJECT_TAG = 'turystack:project'

/**
 * What a stage keeps in SSM to publish the sites hosted on Cloudflare: the
 * account's id, and the API token — a SecureString a person writes, whose one
 * permission is Account › Cloudflare Pages › Edit.
 */
export const CLOUDFLARE_ACCOUNT_ID_KEY = 'CLOUDFLARE_ACCOUNT_ID'
export const CLOUDFLARE_API_TOKEN_KEY = 'CLOUDFLARE_API_TOKEN'
