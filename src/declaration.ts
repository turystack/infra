import {
	ENV,
	type EnvName,
	inPromotionOrder,
	isStageName,
	STAGES,
	type Stage,
} from '@turystack/nestjs-config/env'

import { amplifyHost, amplifyPieces, servesApex } from './amplify.js'
import type { ApiVariable } from './api-variables.js'
import { recordInfraArchitecture } from './architecture.js'
import {
	apexRedirectHost,
	hostName,
	PROJECT_NAME_MAX_LENGTH,
	PROJECT_NAME_PATTERN,
	pageParameters,
	siteParameter,
	WORKERS_IDEMPOTENCY_TABLE,
} from './names.js'
import { SITE_CONFIG_FIELDS } from './site-config.js'

export { STAGES, type Stage }

/**
 * A value that may differ by stage: the value itself, or one per stage with
 * a `default` for the stages left out — `{ prd: 'db.t4g.medium', default:
 * 'db.t4g.micro' }`. The stage is the only thing that varies; it always comes
 * from `--stage`.
 */
export type PerStage<T> =
	| T
	| ({
			readonly default: T
	  } & {
			readonly [stage: Stage]: T | undefined
	  })

function isPerStage<T>(value: PerStage<T>): value is {
	readonly default: T
} & {
	readonly [stage: Stage]: T | undefined
} {
	return (
		typeof value === 'object' &&
		value !== null &&
		!Array.isArray(value) &&
		'default' in value
	)
}

/** The value a stage takes: its own, else the `default`. */
export function forStage<T>(value: PerStage<T>, stage: Stage): T {
	if (!isPerStage(value)) {
		return value
	}

	return value[stage] ?? value.default
}

/**
 * The Graviton burstable instances a host may be, with the memory each has
 * (EC2 instance types, "General purpose": T4g).
 */
export const HOST_INSTANCE_MEMORY_MIB = {
	't4g.2xlarge': 32_768,
	't4g.large': 8192,
	't4g.medium': 4096,
	't4g.micro': 1024,
	't4g.nano': 512,
	't4g.small': 2048,
	't4g.xlarge': 16_384,
} as const

export type HostInstanceType = keyof typeof HOST_INSTANCE_MEMORY_MIB

/**
 * The one EC2 instance of a stage that runs what is declared `runtime:
 * 'host'` — the API, Postgres with PgBouncer — as ECS services, and the NAT
 * of the private subnets when `natGateways` is `'host'`. Its data lives on
 * its own gp3 volume, kept when the instance is replaced.
 */
export type HostDeclaration = {
	/** The gp3 volume Postgres and its backups' spool live on, in GiB. */
	dataVolumeGigabytes: PerStage<number>
	instanceType: PerStage<HostInstanceType>
	/**
	 * When the host may restart services and apply security updates, in
	 * UTC: `sun:06:00-sun:07:00`, the RDS spelling.
	 */
	maintenanceWindow: string
}

/** How a stage's private subnets reach the internet. */
export type NatGateways = 'host' | 'one' | 'per-zone'

/**
 * The network every stage runs in: public subnets for the NAT gateways (or
 * the host), private subnets for the API, the database and the cache.
 */
export type NetworkDeclaration = {
	/** How many availability zones the subnets span. */
	availabilityZones: number
	/** The stage's host, for what runs `runtime: 'host'`. */
	host?: HostDeclaration
	kind: 'network'
	/**
	 * One NAT gateway for the stage, one per availability zone, or the host
	 * itself as the NAT instance. Its Elastic IPs are the stage's fixed
	 * outbound addresses (`EGRESS_IPS`).
	 */
	natGateways: PerStage<NatGateways>
}

export function network(
	options: {
		availabilityZones?: number
		host?: {
			dataVolumeGigabytes?: PerStage<number>
			instanceType?: PerStage<HostInstanceType>
			maintenanceWindow?: string
		}
		natGateways?: PerStage<NatGateways>
	} = {},
): NetworkDeclaration {
	return {
		availabilityZones: options.availabilityZones ?? 2,
		...(options.host
			? {
					host: {
						dataVolumeGigabytes: options.host.dataVolumeGigabytes ?? 30,
						instanceType: options.host.instanceType ?? {
							default: 't4g.small',
							prd: 't4g.medium',
						},
						maintenanceWindow:
							options.host.maintenanceWindow ?? 'sun:06:00-sun:07:00',
					},
				}
			: {}),
		kind: 'network',
		natGateways: options.natGateways ?? {
			default: 'one',
			prd: 'per-zone',
		},
	}
}

/** Where Postgres runs: RDS, or a container on the stage's host. */
export type PostgresRuntime = 'host' | 'rds'

/**
 * Postgres → `DATABASE_URL`: RDS in the private subnets, or, on a stage
 * whose `runtime` is `'host'`, the official `postgres` image on the host
 * behind PgBouncer — `DATABASE_URL` then names PgBouncer and
 * `DATABASE_DIRECT_URL` Postgres itself, for the migration.
 */
export type PostgresDeclaration = {
	/**
	 * RDS's automated backups; on the host, how long pgBackRest keeps its
	 * full backups and their WAL, and the data volume's snapshots.
	 */
	backupRetentionDays: PerStage<number>
	/** The Postgres major, as RDS names it: `'16'`. The host runs the same major. */
	engineVersion: string
	instanceClass: PerStage<string>
	kind: 'postgres'
	/** On the host: the Postgres container's memory limit in MiB. */
	memory: PerStage<number>
	multipleAvailabilityZones: PerStage<boolean>
	/** On the host, the pooler between every client and Postgres. */
	pooler?: 'pgbouncer'
	runtime: PerStage<PostgresRuntime>
	storageGigabytes: number
}

export function postgres(
	options: {
		backupRetentionDays?: PerStage<number>
		engineVersion?: string
		instanceClass?: PerStage<string>
		memory?: PerStage<number>
		multipleAvailabilityZones?: PerStage<boolean>
		pooler?: 'pgbouncer'
		runtime?: PerStage<PostgresRuntime>
		storageGigabytes?: number
	} = {},
): PostgresDeclaration {
	return {
		backupRetentionDays: options.backupRetentionDays ?? {
			default: 1,
			prd: 14,
		},
		engineVersion: options.engineVersion ?? '16',
		instanceClass: options.instanceClass ?? {
			default: 'db.t4g.micro',
			prd: 'db.t4g.medium',
		},
		kind: 'postgres',
		memory: options.memory ?? 768,
		multipleAvailabilityZones: options.multipleAvailabilityZones ?? {
			default: false,
			prd: true,
		},
		...(options.pooler
			? {
					pooler: options.pooler,
				}
			: {}),
		runtime: options.runtime ?? 'rds',
		storageGigabytes: options.storageGigabytes ?? 20,
	}
}

/** ElastiCache (Valkey or Redis), TLS on → `REDIS_URL`. */
export type RedisDeclaration = {
	engine: 'redis' | 'valkey'
	kind: 'redis'
	nodeType: PerStage<string>
}

export function redis(
	options: { engine?: 'redis' | 'valkey'; nodeType?: PerStage<string> } = {},
): RedisDeclaration {
	return {
		engine: options.engine ?? 'valkey',
		kind: 'redis',
		nodeType: options.nodeType ?? 'cache.t4g.micro',
	}
}

export type ServiceCount = {
	/** The CPU percentage autoscaling holds, when `maximum` > `minimum`. */
	cpuTarget?: number
	maximum: number
	minimum: number
}

/**
 * Where the API runs: Fargate tasks, ECS on the stage's host, or one Lambda
 * per audience and domain (`@turystack/nestjs-serverless`).
 */
export type ServiceRuntime = 'fargate' | 'host' | 'serverless'

/** The two migrations a project may have, in the order they run. */
export const MIGRATIONS = [
	'postgres',
	'dynamodb',
] as const

export type Migration = (typeof MIGRATIONS)[number]

/** The API's migrations, one command each: each is a task and a step of its own. */
export type ServiceMigrations = {
	/** The sync of the project's DynamoDB tables; absent without one. */
	dynamodb?: {
		command: string
		/**
		 * The names, without `<stage>-<project>-`, of the tables the command
		 * creates and updates: all its role reaches.
		 */
		tables: readonly string[]
	}
	postgres: string
}

/**
 * The API: ECS with no load balancer — Fargate, or the stage's host in
 * bridge mode on a dynamic port — behind an API Gateway HTTP API that
 * reaches its tasks through a VPC Link and finds them in Cloud Map →
 * `API_URL`.
 */
export type ServiceDeclaration = {
	/** The folder under `apps/`. */
	app: string
	/** Tasks; functions have none. */
	count: PerStage<ServiceCount>
	/** Fargate CPU units: 256, 512, 1024, … (on the host, the container's share). */
	cpu: number
	/** `false` keeps it declared and deploys nothing of it. On by default. */
	enabled?: boolean
	/** The path that answers 200 once the API serves: outside the API prefix. */
	health: string
	kind: 'service'
	logRetentionDays: PerStage<number>
	/**
	 * Fargate memory in MiB; on the host, the container's memory limit; as
	 * functions, each one's, which sets its CPU too.
	 */
	memory: number
	/**
	 * The migration, run as a one-off task in the VPC with the same image —
	 * a GitHub runner cannot reach the private database. One command, or one
	 * for each database.
	 */
	migrate: ServiceMigrations | string
	port: number
	runtime: PerStage<ServiceRuntime>
	/**
	 * The platform's own records, written after the migration and before the
	 * API moves, in every deploy: a one-off task as the migration is. The
	 * command must be idempotent, and run from the image, which holds no `src`.
	 */
	seed?: string
	/**
	 * How long the API drains the requests it has after SIGTERM
	 * (`SHUTDOWN_TIMEOUT_MILLISECONDS` of `@turystack/nestjs-server`, handed to
	 * the container). The task's stop timeout is derived from it.
	 */
	shutdownTimeoutMilliseconds: number
	/** `api` → `api.<zone>`; `dev-api.<zone>` outside prd. */
	subdomain: string
	/**
	 * The project's own variables the API's config schema declares, outside the
	 * catalogue. Never written by hand: loading `infra/infra.ts` reads them.
	 */
	variables?: readonly ApiVariable[]
}

/**
 * Seconds a stopping task keeps serving before the API sees SIGTERM: ECS
 * takes it out of Cloud Map as it starts stopping, and API Gateway's view of
 * Cloud Map — like the SRV record's 10-second TTL — lags behind. Without the
 * wait a request routed in that window would reach a server that already
 * refuses new connections.
 */
export const DEREGISTRATION_DELAY_SECONDS = 15

/** Seconds between the API's drain deadline and ECS's SIGKILL. */
export const STOP_MARGIN_SECONDS = 5

/** The most Fargate waits between SIGTERM and SIGKILL. */
export const MAXIMUM_STOP_TIMEOUT_SECONDS = 120

/**
 * The container's stop timeout: the deregistration wait, the drain, and a
 * margin, so ECS never kills a task that is still answering.
 */
export function stopTimeoutSeconds(api: ServiceDeclaration): number {
	return (
		DEREGISTRATION_DELAY_SECONDS +
		Math.ceil(api.shutdownTimeoutMilliseconds / 1000) +
		STOP_MARGIN_SECONDS
	)
}

/** One task: what a stage runs by default, and the most the host runs. */
const ONE_TASK: ServiceCount = {
	maximum: 1,
	minimum: 1,
}

/**
 * The default count: one task, two to six in `prd` — but one task on any
 * stage whose runtime is `'host'`, which holds the API's tasks on one
 * instance (two only while a deploy replaces one).
 */
function defaultCount(
	runtime: PerStage<ServiceRuntime>,
): PerStage<ServiceCount> {
	const fargate = {
		default: ONE_TASK,
		prd: {
			cpuTarget: 60,
			maximum: 6,
			minimum: 2,
		},
	}

	return {
		default: fargate.default,
		prd: forStage(runtime, 'prd') === 'host' ? ONE_TASK : fargate.prd,
	}
}

/** The migrations declared by name; none when `migrate` is one command. */
export function namedMigrations(api: ServiceDeclaration): Migration[] {
	const { migrate } = api

	return typeof migrate === 'string'
		? []
		: MIGRATIONS.filter((migration) => migrate[migration] !== undefined)
}

/** The sync of the DynamoDB tables, when the API declares one. */
export function dynamodbMigration(
	declaration: Pick<InfraDeclaration, 'api'>,
): ServiceMigrations['dynamodb'] {
	const migrate = declaration.api?.migrate

	return typeof migrate === 'object' ? migrate.dynamodb : undefined
}

/** `enabled` as declared; left out when it is not, so nothing else changes. */
function enabledFlag(options: { enabled?: boolean }): {
	enabled?: boolean
} {
	return options.enabled === undefined
		? {}
		: {
				enabled: options.enabled,
			}
}

export function service(options: {
	app: string
	count?: PerStage<ServiceCount>
	cpu?: number
	enabled?: boolean
	health?: string
	logRetentionDays?: PerStage<number>
	memory?: number
	migrate: ServiceMigrations | string
	port?: number
	runtime?: PerStage<ServiceRuntime>
	seed?: string
	shutdownTimeoutMilliseconds?: number
	subdomain?: string
}): ServiceDeclaration {
	const runtime = options.runtime ?? 'fargate'

	return {
		app: options.app,
		count:
			options.count ??
			(runtime === 'fargate'
				? {
						default: ONE_TASK,
						prd: {
							cpuTarget: 60,
							maximum: 6,
							minimum: 2,
						},
					}
				: defaultCount(runtime)),
		cpu: options.cpu ?? 512,
		...enabledFlag(options),
		health: options.health ?? '/health',
		kind: 'service',
		logRetentionDays: options.logRetentionDays ?? {
			default: 7,
			prd: 30,
		},
		memory: options.memory ?? 1024,
		migrate: options.migrate,
		port: options.port ?? 3000,
		runtime,
		...(options.seed === undefined
			? {}
			: {
					seed: options.seed,
				}),
		// nestjs-server's default.
		shutdownTimeoutMilliseconds: options.shutdownTimeoutMilliseconds ?? 25_000,
		subdomain: options.subdomain ?? options.app,
	}
}

/**
 * A Vite single-page app: a private S3 bucket behind CloudFront, with the
 * SPA fallback and `/config.json` written by the infra per stage. It writes
 * its origin for the API: `AUTH_APP_URL` for the sign-in app, else
 * `<APP>_ORIGIN`.
 */
/** Where a site is served from: AWS's CDN, or Cloudflare Pages. */
export const SITE_HOSTINGS = [
	'cloudfront',
	'cloudflare',
] as const

export type SiteHosting = (typeof SITE_HOSTINGS)[number]

export type SiteDeclaration = {
	/** The folder under `apps/`. */
	app: string
	/** `false` keeps it declared and deploys nothing of it. On by default. */
	enabled?: boolean
	/** Where the site's address points. CloudFront when left out. */
	hosting?: SiteHosting
	kind: 'site'
	/**
	 * The public keys the app reads from `/config.json`, by field:
	 * `{ stripePublishableKey: 'STRIPE_PUBLISHABLE_KEY' }`. Each value is read
	 * from SSM and served to every visitor, so never a secret.
	 */
	publicKeys: Readonly<Record<string, string>>
	/** Whether this is the sign-in app the API sends people to. */
	signIn: boolean
	/**
	 * The other hosting, kept up to date and out of the address: moving the
	 * site is then swapping the two, with no moment without it.
	 */
	standby?: SiteHosting
	subdomain: string
}

export function site(options: {
	app: string
	enabled?: boolean
	hosting?: SiteHosting
	publicKeys?: Readonly<Record<string, string>>
	signIn?: boolean
	standby?: SiteHosting
	subdomain?: string
}): SiteDeclaration {
	return {
		app: options.app,
		...enabledFlag(options),
		...(options.hosting && {
			hosting: options.hosting,
		}),
		kind: 'site',
		publicKeys: options.publicKeys ?? {},
		signIn: options.signIn ?? false,
		...(options.standby && {
			standby: options.standby,
		}),
		subdomain: options.subdomain ?? options.app,
	}
}

/** Every hosting a site is published to: the one that answers, then the standby. */
export function siteHostings(
	declared: Pick<SiteDeclaration, 'hosting' | 'standby'>,
): SiteHosting[] {
	return [
		declared.hosting ?? 'cloudfront',
		...(declared.standby
			? [
					declared.standby,
				]
			: []),
	]
}

/**
 * The files people send, in the stage's one private bucket →
 * `BUCKET_NAME`, `CDN_BASE_URL`. What `@turystack/nestjs-storage` calls
 * `public` in the API's catalogue — `src/storage/storage.contexts.ts`, read
 * from there, never repeated here — answers at `static.<zone>`; everything
 * else only with an address the API signs.
 */
export type StorageDeclaration = {
	/** Where the public files' address points. CloudFront when left out. */
	hosting?: SiteHosting
	kind: 'storage'
	/** The keys of the public contexts, read from the API's catalogue. Never written by hand. */
	publicPaths?: readonly string[]
	subdomain: string
}

export function storage(
	options: { hosting?: SiteHosting; subdomain?: string } = {},
): StorageDeclaration {
	return {
		...(options.hosting && {
			hosting: options.hosting,
		}),
		kind: 'storage',
		subdomain: options.subdomain ?? 'static',
	}
}

/** Whether something of the declaration is published to Cloudflare Pages. */
export function usesCloudflare(
	declaration: Pick<InfraDeclaration, 'sites' | 'storage'>,
): boolean {
	return (
		declaration.storage?.hosting === 'cloudflare' ||
		Object.values(declaration.sites).some((declared) =>
			siteHostings(declared).includes('cloudflare'),
		)
	)
}

/** What is wrong with the storage: its hosting, its name, or no API to sign for it. */
function storageProblems(
	declared: InfraDeclaration,
	subdomains: ReadonlyMap<string, string>,
): string[] {
	const { api, storage: piece } = declared

	if (piece === undefined) {
		return []
	}

	if (piece?.kind !== 'storage') {
		return [
			'storage: expected storage({ … })',
		]
	}

	const problems: string[] = []

	if (!api) {
		problems.push('storage: needs api — it signs every upload and download')
	}

	if (piece.hosting !== undefined && !SITE_HOSTINGS.includes(piece.hosting)) {
		problems.push(
			`storage.hosting: expected ${SITE_HOSTINGS.join(' or ')}, got ${JSON.stringify(piece.hosting)}`,
		)
	}

	if (!SUBDOMAIN.test(piece.subdomain)) {
		problems.push(
			`storage.subdomain: ${JSON.stringify(piece.subdomain)} is not a DNS label`,
		)
	}

	const taken = subdomains.get(piece.subdomain)

	if (taken) {
		problems.push(`storage.subdomain: ${piece.subdomain} is already ${taken}'s`)
	}

	return problems
}

/** What is wrong with where a site is served from. */
function hostingProblems(where: string, entry: SiteDeclaration): string[] {
	const unknown = siteHostings(entry).filter(
		(hosting) => !SITE_HOSTINGS.includes(hosting),
	)

	if (unknown.length > 0) {
		return [
			`${where}: expected ${SITE_HOSTINGS.join(' or ')} as hosting and standby, got ${unknown.map((hosting) => JSON.stringify(hosting)).join(', ')}`,
		]
	}

	return entry.standby === (entry.hosting ?? 'cloudfront')
		? [
				`${where}.standby: ${entry.standby} already serves the site — name the other one, or leave it out`,
			]
		: []
}

const PUBLIC_KEY_FIELD = /^[a-z][A-Za-z0-9]*$/
const PUBLIC_KEY_NAME = /^[A-Z][A-Z0-9_]*$/
const SECRET_NAME = /(^|_)(SECRET|TOKEN|PASSWORD|PRIVATE)(_|$)/

/** The names of the public keys the sites declare, once each. */
export function sitePublicKeys(
	declaration: Pick<InfraDeclaration, 'sites'>,
): string[] {
	return [
		...new Set(
			Object.values(declaration.sites).flatMap((declared) =>
				Object.values(declared.publicKeys),
			),
		),
	]
}

/** What is wrong with a site's public keys: every visitor reads them. */
function publicKeyProblems(where: string, entry: SiteDeclaration): string[] {
	return Object.entries(entry.publicKeys).flatMap(([field, key]) => {
		if (!PUBLIC_KEY_FIELD.test(field) || SITE_CONFIG_FIELDS.includes(field)) {
			return [
				`${where}: ${JSON.stringify(field)} is not a free camelCase field of /config.json`,
			]
		}

		if (!PUBLIC_KEY_NAME.test(key)) {
			return [
				`${where}.${field}: expected an environment name, got ${JSON.stringify(key)}`,
			]
		}

		return SECRET_NAME.test(key)
			? [
					`${where}.${field}: ${key} names a secret, and /config.json is public`,
				]
			: []
	})
}

/**
 * A Next.js app with a server — the `blueprint`, or one of `pages`: one
 * Amplify Hosting app per stage, connected to the repository's `branch`
 * through the Amplify GitHub App, built by Amplify only when
 * `deploy-blueprint` or `deploy-page` asks for a commit → `BLUEPRINT_URL`,
 * `BLUEPRINT_AMPLIFY_APP_ID`; `<APP>_URL`, `<APP>_AMPLIFY_APP_ID` for a page.
 * Its secrets are read from SSM into the branch's environment and written
 * into the build's `.env.production`, the one way Amplify hands them to the
 * server.
 */
export type AmplifyDeclaration = {
	/**
	 * A page only, and one of them: in `prd` it answers at the zone itself
	 * (`acme.com`) and `www.acme.com` redirects to it; the other stages keep
	 * `<stage>-<subdomain>.<zone>`.
	 */
	apex?: boolean
	/** The folder under `apps/`. */
	app: string
	/** The Git branch the Amplify app is connected to: the base branch. */
	branch: string
	/** `false` keeps it declared and deploys nothing of it. On by default. */
	enabled?: boolean
	/**
	 * The blueprint's folder in the repository, as the root `package.json`'s
	 * `turystack.blueprint` resolves it (`blueprint`, or `apps/blueprint` in a
	 * project made before the blueprint moved to the root). Written by
	 * `loadValidInfra`, never by hand; without it the folder is `apps/<app>`.
	 */
	folder?: string
	kind: 'amplify'
	/**
	 * The catalogued names its server reads, each put in SSM by a person.
	 * Left out, they are the blueprint's own two in `blueprint`, and none in
	 * `pages`.
	 */
	secrets: readonly EnvName[]
	subdomain: string
	/**
	 * A page only: the plain values its build and its server read, by name. One
	 * the stage writes (`CONSOLE_ORIGIN`) is taken from it, and any other is put
	 * in SSM by a person. A page prints them for every visitor, so never a secret.
	 */
	variables?: readonly string[]
}

/** The blueprint's own secrets: `amplify()`'s default, which `defineInfra` takes out of a page. */
const BLUEPRINT_SECRETS: readonly EnvName[] = [
	'BLUEPRINT_PASSWORD',
	'BLUEPRINT_SESSION_SECRET',
]

export function amplify(options: {
	apex?: boolean
	app: string
	branch?: string
	enabled?: boolean
	secrets?: readonly EnvName[]
	subdomain?: string
	variables?: readonly string[]
}): AmplifyDeclaration {
	return {
		...(options.apex !== undefined && {
			apex: options.apex,
		}),
		app: options.app,
		branch: options.branch ?? 'main',
		...enabledFlag(options),
		kind: 'amplify',
		secrets: options.secrets ?? BLUEPRINT_SECRETS,
		subdomain: options.subdomain ?? options.app,
		...(options.variables && {
			variables: options.variables,
		}),
	}
}

/**
 * The workers (Lambdas, deployed by `nestjs-events deploy`): the role and
 * the network their stack reads from SSM — `WORKERS_ROLE_ARN`,
 * `WORKERS_VPC_SUBNETS`, `WORKERS_VPC_SECURITY_GROUPS`.
 */
export type WorkersDeclaration = {
	app: string
	/** `false` keeps it declared and deploys nothing of it. On by default. */
	enabled?: boolean
	kind: 'workers'
}

export function workers(options: {
	app: string
	enabled?: boolean
}): WorkersDeclaration {
	return {
		app: options.app,
		...enabledFlag(options),
		kind: 'workers',
	}
}

/**
 * The channel namespaces a realtime API gets when none is declared: `user`,
 * a channel per person (`/user/<user id>`), and `chat`, the rooms
 * (`/chat/conversation/<id>`) — the two `@turystack/nestjs-notifications`
 * publishes to.
 */
export const DEFAULT_REALTIME_NAMESPACES: readonly string[] = [
	'user',
	'chat',
]

/**
 * What the authorizer reads when it declares nothing: the key that verifies
 * an access token, and the database that says whether its session lives.
 */
export const DEFAULT_REALTIME_AUTHORIZER_ENVIRONMENT: readonly EnvName[] = [
	'ACCESS_SECRET',
	'DATABASE_URL',
]

/**
 * The realtime API of a stage: one AppSync Events API with one channel
 * namespace per entry of `namespaces` (`user`: a channel per person,
 * `/user/<user id>`; `chat`: the rooms), each with the same authorization →
 * `REALTIME_EVENTS_ENDPOINT`, `REALTIME_EVENTS_WEBSOCKET_ENDPOINT`,
 * `REALTIME_EVENTS_NAMESPACES` (the namespaces, comma-separated).
 *
 * Only IAM publishes — the API's task role and the workers' role, nothing a
 * client holds. Connecting and subscribing go through a Lambda authorizer:
 * the function `<stage>-<project>-realtime-authorizer-fn`, run as the
 * workers' role in their network, whose code is a self-contained bundle of
 * the workers app exporting, as `handler`, what `createRealtimeAuthorizer(…)`
 * of `@turystack/nestjs-notifications/realtime` returns.
 * `up` creates it with a placeholder that refuses everyone;
 * `deploy-realtime` puts a commit's bundle in it.
 */
export type RealtimeDeclaration = {
	authorizer: {
		/**
		 * The bundle, relative to the workers app's folder: a single ES module
		 * under `dist/` that exports `handler` (`dist/realtime-authorizer.mjs`).
		 * The workers artifact carries it; Lambda's handler is
		 * `<file name>.handler`.
		 */
		bundle: string
		/**
		 * How long AppSync keeps an answer of the authorizer for the same token,
		 * in seconds (0 to 3600). 0 by default: a revoked session fails on its
		 * very next connect or subscribe. The handler may answer its own
		 * `ttlOverride`.
		 */
		cacheSeconds: number
		/**
		 * The catalogued keys the authorizer reads, put in its environment from
		 * what the stage writes or from SSM: what checking a session takes.
		 * Lambda caps the environment at 4 KB, so only these — never everything
		 * the API reads.
		 */
		environment: readonly EnvName[]
		/** The function's memory, in MB. */
		memory: number
		/** The function's timeout, in seconds: AppSync waits at most 10. */
		timeoutSeconds: number
	}
	kind: 'realtime'
	/**
	 * The channel namespaces, each letters, digits and `-`, none twice
	 * (case aside: a namespace's resource is named in lowercase).
	 */
	namespaces: readonly string[]
}

export function realtime(options: {
	authorizer: {
		bundle: string
		cacheSeconds?: number
		environment?: readonly EnvName[]
		memory?: number
		timeoutSeconds?: number
	}
	namespaces?: readonly string[]
}): RealtimeDeclaration {
	return {
		authorizer: {
			bundle: options.authorizer.bundle,
			cacheSeconds: options.authorizer.cacheSeconds ?? 0,
			environment:
				options.authorizer.environment ??
				DEFAULT_REALTIME_AUTHORIZER_ENVIRONMENT,
			memory: options.authorizer.memory ?? 512,
			timeoutSeconds: options.authorizer.timeoutSeconds ?? 10,
		},
		kind: 'realtime',
		namespaces: options.namespaces ?? DEFAULT_REALTIME_NAMESPACES,
	}
}

/**
 * The authorizer's bundle file name and Lambda handler:
 * `dist/realtime-authorizer.mjs` → `realtime-authorizer.mjs`,
 * `realtime-authorizer.handler`.
 */
export function realtimeAuthorizerHandler(
	declaration: Pick<RealtimeDeclaration, 'authorizer'>,
): {
	file: string
	handler: string
} {
	const file = declaration.authorizer.bundle.split('/').at(-1) ?? ''

	return {
		file,
		handler: `${file.replace(/\.mjs$/, '')}.handler`,
	}
}

/**
 * SES, one sender and one configuration set per stage, so `dev` never
 * spends `prd`'s reputation → `SES_CONFIGURATION_SET`, `EMAIL_FROM`. The
 * identity is the domain for `prd` and `<stage>.<domain>` for the others.
 *
 * Each stage gets its test inbox too: `e2e.<stage identity>` receives into
 * the bucket `<stage>-<project>-test-inbox-<hash>` (7 days), the mailbox
 * the E2E suite reads through the API → `TEST_EMAIL_DOMAIN`,
 * `TEST_INBOX_BUCKET`. `bootstrap` creates it — SES's receipt rules take no
 * resource narrower than `*`, so no stage's deploy role may manage them —
 * and the zone (`domain`) holds its MX and DKIM records.
 *
 * `email()` sends from the zone itself; `email({ identity })` from the zone
 * or a name under it (`mail.acme.com`). `defineInfra` resolves the first to
 * the zone, so every reader sees an `identity`.
 */
export type EmailDeclaration = {
	identity: string
	kind: 'email'
}

/** `email()` before `defineInfra` gave it the zone as its identity. */
export type EmailInput = {
	identity?: undefined
	kind: 'email'
}

export function email(options: { identity: string }): EmailDeclaration
export function email(options?: Record<string, never>): EmailInput
export function email(
	options: { identity?: string } = {},
): EmailDeclaration | EmailInput {
	return options.identity === undefined
		? {
				kind: 'email',
			}
		: {
				identity: options.identity,
				kind: 'email',
			}
}

/**
 * What the AWS account may spend in a month, told in the Discord channel
 * `#budget`: a report a day, by service, and AWS Budgets' warnings the
 * moment a part of the limit is spent. It is the account's, not a stage's:
 * `bootstrap` creates it, once.
 */
export type BudgetDeclaration = {
	/** The percentages of the limit AWS Budgets warns at, on what was spent. */
	alertAtPercent: readonly number[]
	/** When a service's day is worth a line of its own; without it, never. */
	anomaly?: {
		/** The least it must cost above its average, in dollars. */
		minimumUsd: number
		/** How far above its average of the six days before, in percent. */
		percentAboveAverage: number
	}
	dailyReport: {
		/** The hour of the day it is posted at, 0 to 23, in `timeZone`. */
		hour: number
		/** An IANA name: `America/Sao_Paulo`. */
		timeZone: string
		/** How many services get a line; the others are summed in one. */
		topServices: number
	}
	kind: 'budget'
	monthlyLimitUsd: number
}

export function budget(options: {
	alertAtPercent?: readonly number[]
	anomaly?: BudgetDeclaration['anomaly']
	dailyReport?: Partial<BudgetDeclaration['dailyReport']>
	monthlyLimitUsd: number
}): BudgetDeclaration {
	return {
		alertAtPercent: options.alertAtPercent ?? [
			50,
			80,
			100,
		],
		anomaly: options.anomaly,
		dailyReport: {
			hour: 9,
			timeZone: 'UTC',
			topServices: 8,
			...options.dailyReport,
		},
		kind: 'budget',
		monthlyLimitUsd: options.monthlyLimitUsd,
	}
}

/** AWS Budgets takes at most this many warnings a budget. */
const MAXIMUM_BUDGET_ALERTS = 5

function budgetProblems(value: Partial<BudgetDeclaration>): string[] {
	if (value?.kind !== 'budget' || !value.dailyReport) {
		return [
			'budget: expected budget({ monthlyLimitUsd })',
		]
	}

	const problems: string[] = []
	const positive = (amount: unknown) =>
		typeof amount === 'number' && Number.isFinite(amount) && amount > 0
	const { hour, timeZone, topServices } = value.dailyReport
	const alerts = value.alertAtPercent ?? []

	if (!positive(value.monthlyLimitUsd)) {
		problems.push(
			`budget.monthlyLimitUsd: expected dollars above zero, got ${JSON.stringify(value.monthlyLimitUsd)}`,
		)
	}

	if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
		problems.push(
			`budget.dailyReport.hour: expected 0 to 23, got ${JSON.stringify(hour)}`,
		)
	}

	if (!Number.isInteger(topServices) || topServices < 1 || topServices > 20) {
		problems.push(
			`budget.dailyReport.topServices: expected 1 to 20, got ${JSON.stringify(topServices)}`,
		)
	}

	try {
		new Intl.DateTimeFormat('en', {
			timeZone,
		})
	} catch {
		problems.push(
			`budget.dailyReport.timeZone: expected an IANA name ('America/Sao_Paulo'), got ${JSON.stringify(timeZone)}`,
		)
	}

	if (alerts.length > MAXIMUM_BUDGET_ALERTS || !alerts.every(positive)) {
		problems.push(
			`budget.alertAtPercent: expected at most ${MAXIMUM_BUDGET_ALERTS} percentages above zero, got ${JSON.stringify(alerts)}`,
		)
	}

	if (
		value.anomaly &&
		!(
			positive(value.anomaly.percentAboveAverage) &&
			positive(value.anomaly.minimumUsd)
		)
	) {
		problems.push(
			'budget.anomaly: expected percentAboveAverage and minimumUsd above zero',
		)
	}

	return problems
}

/**
 * `infra/infra.ts`: everything a project runs on, per stage. One literal
 * declaration; the stage is never in it — every command takes `--stage`.
 */
export type InfraDeclaration = {
	api?: ServiceDeclaration
	/**
	 * The branch every commit lands on and Main deploys from (`main` by
	 * default): the deploy roles trust the workflows read at it, and
	 * `@turystack/pipeline` holds its own `baseBranch` to the same name.
	 */
	baseBranch?: string
	blueprint?: AmplifyDeclaration
	/** What the account may spend, told on Discord. Without it nothing is created. */
	budget?: BudgetDeclaration
	/**
	 * Redis, for a project whose API shares state through it (a lock, a
	 * cache). Optional: the sign-ins in progress of a project `create` writes
	 * live in Postgres, so several API tasks need no cache.
	 */
	cache?: RedisDeclaration
	/**
	 * CloudWatch Container Insights on the stage's ECS cluster: CPU, memory
	 * and network of each service, charged per metric. Off by default — no
	 * alarm reads it. `true` turns it on, for every stage or per stage.
	 */
	containerInsights?: PerStage<boolean>
	database?: PostgresDeclaration
	/**
	 * The sites `enabledInfra` took out of `sites`: the API still reads where
	 * each will live. Never written by hand.
	 */
	disabledSites?: readonly SiteDeclaration[]
	/** The same of `pages`: what `enabledInfra` took out. Never written by hand. */
	disabledPages?: readonly AmplifyDeclaration[]
	/**
	 * The Route 53 public hosted zone of the project's domain. Without it
	 * every endpoint keeps its AWS address (the API Gateway and CloudFront
	 * domains).
	 */
	domain?: {
		/**
		 * `true` when the account may not have the zone yet — a domain bought
		 * outside AWS: `bootstrap` creates it, once, kept on removal, and
		 * prints its four name servers for the registrar; a zone the account
		 * already has is used as it is. Either way `up` refuses to run until
		 * the domain answers through it. `false` by default: the zone exists,
		 * and nothing is checked.
		 */
		create?: boolean
		zone: string
	}
	email?: EmailDeclaration
	network: NetworkDeclaration
	/**
	 * The Next.js apps Amplify builds and serves beside the blueprint, by a
	 * name of their own: `{ landing: amplify({ app: 'landing', apex: true }) }`.
	 */
	pages?: Readonly<Record<string, AmplifyDeclaration>>
	/** The repository's name: every resource is `<stage>-<project>-…`. */
	project: string
	/**
	 * The realtime API (AppSync Events), for a project that pushes events to
	 * its apps over a WebSocket. Without it nothing is created.
	 */
	realtime?: RealtimeDeclaration
	region: string
	/**
	 * `owner/name` of the GitHub repository whose workflows may assume the
	 * deploy roles. `bootstrap` refuses to run without it.
	 */
	repository?: string
	/**
	 * The GitHub logins who may move or delete a `v*` tag and merge into the
	 * base branch without a review. Without it,
	 * `bootstrap` names the person who runs it.
	 */
	releaseApprovers?: readonly string[]
	/**
	 * Values nobody generates, put in SSM by a person: `up` fails when one is
	 * missing and prints the `put-parameter` command.
	 */
	secrets: readonly EnvName[]
	sites: Readonly<Record<string, SiteDeclaration>>
	/**
	 * The stages this project deploys: `dev`, `stg` and `prd` by default, or
	 * any names of its own (`['dev', 'qa', 'prd']`). The pipeline, the GitHub
	 * environments and roles, the commands and the checks know only these:
	 * `['prd']` is a project that runs in production and on developer
	 * machines, nowhere else.
	 */
	stages?: readonly Stage[]
	/** The files people send. Without it nothing is created, and an API that reads `BUCKET_NAME` is refused. */
	storage?: StorageDeclaration
	workers?: WorkersDeclaration
}

/** What `infra/infra.ts` writes: `email()` may still leave its identity to the zone. */
export type InfraInput = Omit<InfraDeclaration, 'email'> & {
	email?: EmailDeclaration | EmailInput
}

/** The pages, each left without `secrets` declaring none: the default is the blueprint's. */
function pagesOf(
	pages: NonNullable<InfraDeclaration['pages']>,
): NonNullable<InfraDeclaration['pages']> {
	return Object.fromEntries(
		Object.entries(pages).map(([name, page]) => [
			name,
			page?.secrets === BLUEPRINT_SECRETS
				? {
						...page,
						secrets: [],
					}
				: page,
		]),
	)
}

/**
 * What `infra/infra.ts` exports by default: the declaration, with what it
 * leaves to be derived resolved here — `email()`'s identity, the zone of
 * `domain`, and the secrets of a page that names none. Without a domain the
 * identity stays unset, and `infraProblems` says so. It also records the
 * declaration for the architecture document (`@turystack/infra/architecture`)
 * — plain data, never a value of the environment.
 */
export function defineInfra(input: InfraInput): InfraDeclaration {
	const withPages: InfraInput = input.pages
		? {
				...input,
				pages: pagesOf(input.pages),
			}
		: input
	// Unchanged — the very object — without pages, unless email() is left to the zone.
	const declaration = (
		withPages.email &&
		withPages.email.identity === undefined &&
		withPages.domain
			? {
					...withPages,
					email: {
						identity: withPages.domain.zone,
						kind: 'email',
					},
				}
			: withPages
	) as InfraDeclaration

	recordInfraArchitecture(declaration)

	return declaration
}

/** The ECS setting of Container Insights in a stage: written either way, so turning it off reaches the cluster. */
export function containerInsightsOf(
	declaration: Pick<InfraDeclaration, 'containerInsights'>,
	stage: Stage,
): 'disabled' | 'enabled' {
	return forStage(declaration.containerInsights ?? false, stage)
		? 'enabled'
		: 'disabled'
}

/** Whether a piece is deployed: every one is, unless declared `enabled: false`. */
export function isEnabled(piece: { enabled?: boolean }): boolean {
	return piece.enabled !== false
}

/**
 * The declaration with only the pieces that are on, which every command, the
 * programs and the deploy workflows read: a piece that is off is, to all of
 * them, not declared.
 */
export function enabledInfra(declaration: InfraDeclaration): InfraDeclaration {
	const { api, blueprint, pages, workers: workersPiece, ...rest } = declaration
	const enabledPages = Object.entries(pages ?? {}).filter(([, entry]) =>
		isEnabled(entry),
	)
	const disabledPages = Object.values(pages ?? {}).filter(
		(entry) => !isEnabled(entry),
	)
	const sites = Object.entries(declaration.sites)
	const disabledSites = sites
		.map(([, entry]) => entry)
		.filter((entry) => !isEnabled(entry))

	return {
		...rest,
		...(api &&
			isEnabled(api) && {
				api,
			}),
		...(blueprint &&
			isEnabled(blueprint) && {
				blueprint,
			}),
		...(disabledPages.length > 0 && {
			disabledPages,
		}),
		...(disabledSites.length > 0 && {
			disabledSites,
		}),
		...(enabledPages.length > 0 && {
			pages: Object.fromEntries(enabledPages),
		}),
		sites: Object.fromEntries(sites.filter(([, entry]) => isEnabled(entry))),
		...(workersPiece &&
			isEnabled(workersPiece) && {
				workers: workersPiece,
			}),
	}
}

/**
 * What `bootstrap` reads: the pieces that are on, and those that are off
 * whose Amplify app an earlier one made, which it keeps.
 */
export function withKeptAmplifyApps(
	declared: InfraDeclaration,
	kept: {
		blueprint: readonly Stage[]
		pages: Readonly<Record<string, readonly Stage[]>>
	},
): InfraDeclaration {
	const pages = Object.entries(declared.pages ?? {}).filter(
		([name, page]) => isEnabled(page) || Object.hasOwn(kept.pages, name),
	)

	return {
		...enabledInfra(declared),
		...(kept.blueprint.length > 0 && {
			blueprint: declared.blueprint,
		}),
		...(pages.length > 0 && {
			pages: Object.fromEntries(pages),
		}),
	}
}

/**
 * Names a deployed stage cannot take: `default` is {@link PerStage}'s own
 * key, `shared` the stack `bootstrap` creates, `local` and `e2e` the
 * emulator's stages.
 */
export const RESERVED_DEPLOY_STAGES: readonly string[] = [
	'default',
	'e2e',
	'local',
	'shared',
]

/**
 * The stages a declaration deploys, in promotion order: those `stages`
 * names, else every one of {@link STAGES}.
 */
export function declaredStages(
	declaration: Pick<InfraDeclaration, 'stages'>,
): readonly Stage[] {
	return inPromotionOrder(declaration.stages ?? STAGES)
}

/**
 * The stage where a commit is built: its deploy role alone writes the
 * artifacts and pushes the images every later stage promotes. The first
 * declared stage — `dev`, or `prd` for a project that deploys only there.
 */
export function buildStage(
	declaration: Pick<InfraDeclaration, 'stages'>,
): Stage {
	return declaredStages(declaration)[0] ?? 'dev'
}

/** Whether the declaration deploys `stage`. */
export function isDeclaredStage(
	declaration: Pick<InfraDeclaration, 'stages'>,
	stage: Stage,
): boolean {
	return declaredStages(declaration).includes(stage)
}

/** Where the API runs in a stage; undefined without an API. */
export function apiRuntime(
	declaration: Pick<InfraDeclaration, 'api'>,
	stage: Stage,
): ServiceRuntime | undefined {
	return declaration.api
		? forStage(declaration.api.runtime ?? 'fargate', stage)
		: undefined
}

/** Whether any declared stage runs the API as functions. */
export function apiHasFunctions(
	declaration: Pick<InfraDeclaration, 'api' | 'stages'>,
): boolean {
	return declaredStages(declaration).some(
		(stage) => apiRuntime(declaration, stage) === 'serverless',
	)
}

/** Where Postgres runs in a stage; undefined without a database. */
export function databaseRuntime(
	declaration: Pick<InfraDeclaration, 'database'>,
	stage: Stage,
): PostgresRuntime | undefined {
	return declaration.database
		? forStage(declaration.database.runtime ?? 'rds', stage)
		: undefined
}

/**
 * Whether a stage has a host: something of it runs `runtime: 'host'`, or its
 * private subnets leave through the host.
 */
export function stageUsesHost(
	declaration: Pick<InfraDeclaration, 'api' | 'database' | 'network'>,
	stage: Stage,
): boolean {
	return (
		apiRuntime(declaration, stage) === 'host' ||
		databaseRuntime(declaration, stage) === 'host' ||
		forStage(declaration.network.natGateways, stage) === 'host'
	)
}

/**
 * The CPU architecture of the images a commit builds. They are built once
 * and promoted as the same bytes to every stage, and the host is Graviton:
 * when any declared stage runs the API or Postgres on the host, the API's
 * image is arm64 — and so are its Fargate tasks elsewhere (Fargate runs
 * Graviton too) — and both images are built natively on an arm64 runner.
 */
export function apiArchitecture(
	declaration: Pick<InfraDeclaration, 'api' | 'database' | 'stages'>,
): 'arm64' | 'x86_64' {
	return declaredStages(declaration).some(
		(stage) =>
			apiRuntime(declaration, stage) === 'host' ||
			databaseRuntime(declaration, stage) === 'host',
	)
		? 'arm64'
		: 'x86_64'
}

/** The Postgres major of an RDS engine version: `'16.4'` → `'16'`. */
export function postgresMajor(engineVersion: string): string {
	return engineVersion.split('.')[0] ?? engineVersion
}

/** Postgres's port on the host: the migration's, never opened to the VPC. */
export const POSTGRES_PORT = 5432

/** PgBouncer's port on the host: the only one the VPC reaches. */
export const PGBOUNCER_PORT = 6432

/**
 * The PgBouncer image on the host, pinned (PgBouncer 1.26.1, arm64 and
 * amd64): https://hub.docker.com/r/edoburu/pgbouncer/tags.
 */
export const PGBOUNCER_IMAGE = 'edoburu/pgbouncer:v1.26.1-p0'

/** PgBouncer's memory limit on the host, in MiB. */
export const PGBOUNCER_MEMORY_MIB = 64

/**
 * The backup container's memory limit on the host, in MiB: pgBackRest's
 * backups, the weekly `pg_dump` and the weekly restore test, whose
 * throwaway Postgres runs with small buffers inside it.
 */
export const HOST_BACKUP_MEMORY_MIB = 256

/**
 * What the host keeps out of ECS's reach, in MiB — the operating system, the
 * ECS and CloudWatch agents — written as the agent's `ECS_RESERVED_MEMORY`.
 */
export const HOST_SYSTEM_RESERVED_MEMORY_MIB = 512

/**
 * The share of an instance's nominal memory the kernel keeps before ECS
 * counts (ECS registers what the instance reports, less than the
 * instance type's figure). An estimate, to be confirmed on a real host.
 */
export const HOST_UNREGISTERED_MEMORY_PERCENT = 8

/**
 * What runs on a stage's host and the memory each part takes, against what
 * the instance leaves to ECS. The API counts twice: a rolling deploy
 * (`maximumPercent` 200) starts the new task before it stops the old one.
 * Undefined when the stage has no host or the host is not declared.
 */
export function hostMemoryBudget(
	declaration: Pick<InfraDeclaration, 'api' | 'database' | 'network'>,
	stage: Stage,
):
	| {
			available: number
			instanceType: HostInstanceType
			parts: {
				mebibytes: number
				what: string
			}[]
			total: number
	  }
	| undefined {
	const host = declaration.network.host

	if (!host || !stageUsesHost(declaration, stage)) {
		return undefined
	}

	const instanceType = forStage(host.instanceType, stage)
	const nominal = HOST_INSTANCE_MEMORY_MIB[instanceType] ?? 0
	const parts: {
		mebibytes: number
		what: string
	}[] = [
		{
			mebibytes: HOST_SYSTEM_RESERVED_MEMORY_MIB,
			what: 'the system and agents',
		},
	]

	if (declaration.database && databaseRuntime(declaration, stage) === 'host') {
		parts.push(
			{
				mebibytes: forStage(declaration.database.memory, stage),
				what: 'Postgres',
			},
			{
				mebibytes: PGBOUNCER_MEMORY_MIB,
				what: 'PgBouncer',
			},
			{
				mebibytes: HOST_BACKUP_MEMORY_MIB,
				what: 'the backups',
			},
		)
	}

	if (declaration.api && apiRuntime(declaration, stage) === 'host') {
		const tasks = forStage(declaration.api.count, stage).maximum * 2

		parts.push({
			mebibytes: declaration.api.memory * tasks,
			what: `${tasks} API tasks during a deploy`,
		})
	}

	return {
		available: Math.floor(
			(nominal * (100 - HOST_UNREGISTERED_MEMORY_PERCENT)) / 100,
		),
		instanceType,
		parts,
		total: parts.reduce((sum, part) => sum + part.mebibytes, 0),
	}
}

const MAINTENANCE_WINDOW =
	/^(mon|tue|wed|thu|fri|sat|sun):([01]\d|2[0-3]):[0-5]\d-(mon|tue|wed|thu|fri|sat|sun):([01]\d|2[0-3]):[0-5]\d$/

/** An app's folder name: lowercase letters, digits and `-`. */
const PROJECT_NAME = /^[a-z][a-z0-9-]*$/
const REGION = /^[a-z]{2}(-[a-z]+)+-[0-9]$/
const REPOSITORY = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/
const SUBDOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/
// No `/`: the branch names the jobs' ARN and Amplify's default host.
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const ZONE = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/
const GITHUB_LOGIN = /^[A-Za-z0-9](-?[A-Za-z0-9]){0,38}$/

/** Every app folder the declaration deploys, by the kind of its deploy. */
export function deployedApps(declaration: InfraDeclaration): {
	app: string
	kind: 'amplify' | 'service' | 'site' | 'workers'
}[] {
	return [
		...(declaration.api
			? [
					{
						app: declaration.api.app,
						kind: 'service' as const,
					},
				]
			: []),
		...Object.values(declaration.sites).map((entry) => ({
			app: entry.app,
			kind: 'site' as const,
		})),
		...amplifyPieces(declaration).map(({ declared }) => ({
			app: declared.app,
			kind: 'amplify' as const,
		})),
		...(declaration.workers
			? [
					{
						app: declaration.workers.app,
						kind: 'workers' as const,
					},
				]
			: []),
	].sort((left, right) => left.app.localeCompare(right.app))
}

/** What cannot run once a piece is off: each line says which entry to change. */
function disabledProblems(declaration: InfraDeclaration): string[] {
	const {
		api,
		realtime: realtimeApi,
		sites,
		workers: workersPiece,
	} = declaration
	const entries = Object.entries(sites)
	const served = entries
		.filter(([, entry]) => isEnabled(entry))
		.map(([name]) => `sites.${name}`)
	const apiRuns = api !== undefined && isEnabled(api)
	const problems: string[] = []

	if (api && !apiRuns && served.length > 0) {
		problems.push(
			`api: enabled: false, but ${served.join(', ')} ${served.length === 1 ? 'reads' : 'read'} the API's address from /config.json — set enabled: false there too, or turn api on`,
		)
	}

	for (const [name, entry] of apiRuns && !declaration.domain
		? Object.entries(declaration.pages ?? {}).filter(
				([, page]) => !isEnabled(page),
			)
		: []) {
		problems.push(
			`pages.${name}: enabled: false, but the API reads its address (${pageParameters(entry.app).origin}), and without a domain only a deployed page has one — declare domain: { zone }, or turn pages.${name} on`,
		)
	}

	for (const [name, entry] of apiRuns
		? entries.filter(([, site]) => !isEnabled(site))
		: []) {
		if (!declaration.domain) {
			problems.push(
				`sites.${name}: enabled: false, but the API reads its address (${siteParameter(entry.app, entry.signIn)}), and without a domain only a deployed site has one — declare domain: { zone }, or turn sites.${name} on`,
			)
		} else if (entry.signIn && served.length > 0) {
			problems.push(
				`sites.${name}: enabled: false, but ${served.join(', ')} ${served.length === 1 ? 'sends' : 'send'} people to it to sign in — set enabled: false there too, or turn sites.${name} on`,
			)
		}
	}

	if (workersPiece && !isEnabled(workersPiece)) {
		if (realtimeApi) {
			problems.push(
				"workers: enabled: false, but realtime's authorizer runs as the workers' role, from their artifact — take realtime out, or turn workers on",
			)
		}

		if (apiRuns && apiHasFunctions(declaration)) {
			problems.push(
				"workers: enabled: false, but api.runtime 'serverless' deploys with the workers' grants — change the runtime, or turn workers on",
			)
		}
	}

	return problems
}

/** A page's key: it names its deploy's concurrency group and goes on a command line. */
const PAGE_KEY = /^[A-Za-z][A-Za-z0-9-]*$/

/** What is not a map of `amplify()` entries. */
function pagesShapeProblems(pages: unknown): string[] {
	if (typeof pages !== 'object' || pages === null || Array.isArray(pages)) {
		return [
			'pages: expected { <name>: amplify({ app }) }',
		]
	}

	return Object.entries(pages).flatMap(([name, page]) => [
		...(PAGE_KEY.test(name)
			? []
			: [
					`pages: ${JSON.stringify(name)} is not a name of letters, digits and -`,
				]),
		...(page?.kind === 'amplify' && Array.isArray(page.secrets)
			? []
			: [
					`pages.${name}: expected amplify({ app })`,
				]),
	])
}

/**
 * What is wrong with the pages, and with `apex`: each writes `<APP>_URL`,
 * which must be nobody else's, and answers at hosts no other piece has.
 */
function pageProblems(
	declaration: InfraDeclaration,
	pieces: readonly [
		string,
		{
			app: string
			subdomain?: string
		},
	][],
): string[] {
	const problems: string[] = []
	const pages = Object.entries(declaration.pages ?? {})

	if (declaration.blueprint?.apex !== undefined) {
		problems.push(
			'blueprint.apex: only one of pages answers at the zone itself — take it out of blueprint',
		)
	}

	if (declaration.blueprint?.variables !== undefined) {
		problems.push(
			'blueprint.variables: only one of pages takes them — take them out of blueprint',
		)
	}

	for (const [name, page] of pages) {
		const where = `pages.${name}`

		if (page.apex !== undefined && typeof page.apex !== 'boolean') {
			problems.push(
				`${where}.apex: expected true or false, got ${JSON.stringify(page.apex)}`,
			)
		}

		if (page.secrets === BLUEPRINT_SECRETS) {
			problems.push(
				`${where}.secrets: the blueprint's — export the declaration through defineInfra, which gives a page without secrets none`,
			)
		}

		for (const secret of page.secrets) {
			if (!Object.hasOwn(ENV, secret)) {
				problems.push(
					`${where}.secrets: ${JSON.stringify(secret)} is not in the catalogue of @turystack/nestjs-config/env`,
				)
			}
		}

		for (const variable of page.variables ?? []) {
			if (!PUBLIC_KEY_NAME.test(variable)) {
				problems.push(
					`${where}.variables: expected an environment name, got ${JSON.stringify(variable)}`,
				)
			} else if (SECRET_NAME.test(variable)) {
				problems.push(
					`${where}.variables: ${variable} names a secret, and every visitor reads what a page prints`,
				)
			}
		}

		const { url } = pageParameters(String(page.app))

		if (Object.hasOwn(ENV, url)) {
			problems.push(
				`${where}.app: ${page.app} would write its address to ${url}, which already means something else — name the folder otherwise`,
			)
		}
	}

	const atApex = pages.filter(([, page]) => page.apex === true)

	if (atApex.length > 1) {
		problems.push(
			`pages: ${atApex.map(([name]) => name).join(' and ')} both say apex — one page answers at the zone itself`,
		)
	}

	if (atApex.length > 0 && !declaration.domain) {
		problems.push(
			`pages.${atApex[0]?.[0]}.apex: there is no zone to answer at — declare domain: { zone }`,
		)
	}

	return [
		...problems,
		...pageHostProblems(declaration, pieces),
	]
}

/**
 * Hosts a page shares with another piece: the `www` its `apex` redirects, or
 * one stage's name spelling another's (`dev-landing` in `prd`, `landing` in
 * `dev`). Two pieces with one subdomain are told already.
 */
function pageHostProblems(
	declaration: InfraDeclaration,
	pieces: readonly [
		string,
		{
			subdomain?: string
		},
	][],
): string[] {
	const zone = declaration.domain?.zone

	if (!zone) {
		return []
	}

	const stages = declaredStages(declaration)
	const amplifyEntries = new Map(
		amplifyPieces(declaration).map(({ declared, where }) => [
			where,
			declared,
		]),
	)
	// The zone itself is only ever claimed by `apex`, checked above.
	const others = pieces.flatMap(([where, { subdomain }]) =>
		subdomain === undefined
			? []
			: stages.map((stage) => {
					const amplified = amplifyEntries.get(where)

					return {
						host: amplified
							? amplifyHost(amplified, stage, zone)
							: hostName(stage, subdomain, zone),
						stage,
						subdomain,
						where,
					}
				}),
	)
	const claims = Object.entries(declaration.pages ?? {}).flatMap(
		([name, page]) =>
			stages.flatMap((stage) =>
				[
					amplifyHost(page, stage, zone),
					...(servesApex(page, stage)
						? [
								apexRedirectHost(zone),
							]
						: []),
				].map((host) => ({
					host,
					stage,
					subdomain: page.subdomain,
					where: `pages.${name}`,
				})),
			),
	)
	const told = new Set<string>()

	return claims.flatMap((claim) =>
		others
			.filter(
				(other) =>
					other.host === claim.host &&
					other.host !== zone &&
					other.where !== claim.where &&
					other.subdomain !== claim.subdomain,
			)
			.flatMap((other) => {
				const pair = [
					claim.where,
					other.where,
					claim.host,
				]
					.sort()
					.join(' ')

				if (told.has(pair)) {
					return []
				}

				told.add(pair)

				return [
					`${claim.where}: ${claim.host} (${claim.stage}) is already ${other.where}'s (${other.stage}) — one host, one piece`,
				]
			}),
	)
}

/** A table's name as DynamoDB takes it, the stage and project in front. */
const DYNAMODB_TABLE_NAME = /^[a-zA-Z0-9_.-]+$/

function migrationProblems(api: ServiceDeclaration): string[] {
	const migrate = api.migrate as Partial<ServiceMigrations> | string
	const command = typeof migrate === 'string' ? migrate : migrate?.postgres

	if (!command) {
		return [
			"api.migrate: expected a command, or { postgres: '<command>', dynamodb: { command, tables } }",
		]
	}

	const migration = dynamodbMigration({
		api,
	})

	if (!migration) {
		return []
	}

	return [
		...(migration.command && migration.tables.length > 0
			? []
			: [
					'api.migrate.dynamodb: expected its command and every table it syncs — its role reaches no other',
				]),
		...migration.tables
			.filter((table) => !DYNAMODB_TABLE_NAME.test(table))
			.map(
				(table) =>
					`api.migrate.dynamodb.tables: expected a name without its stage and project ('idempotent-requests'), got ${JSON.stringify(table)}`,
			),
		...(migration.tables.includes(WORKERS_IDEMPOTENCY_TABLE)
			? [
					`api.migrate.dynamodb.tables: '${WORKERS_IDEMPOTENCY_TABLE}' is the workers' own, created by nestjs-events deploy — a table has one owner`,
				]
			: []),
	]
}

/**
 * Everything wrong with a declaration, one line each; empty when it can be
 * deployed. `infra/infra.ts` is evaluated without a type check, so this is
 * what stands between a typo and a stack named after nothing.
 */
export function infraProblems(declaration: unknown): string[] {
	if (typeof declaration !== 'object' || declaration === null) {
		return [
			'infra/infra.ts: the default export is not a declaration — export default defineInfra({ … })',
		]
	}

	const value = declaration as Partial<InfraDeclaration>
	const problems: string[] = []

	if (
		typeof value.project !== 'string' ||
		value.project.length > PROJECT_NAME_MAX_LENGTH ||
		!PROJECT_NAME_PATTERN.test(value.project)
	) {
		problems.push(
			`project: expected a lowercase name of at most ${PROJECT_NAME_MAX_LENGTH} characters ('acme'), got ${JSON.stringify(value.project)}`,
		)
	}

	if (typeof value.region !== 'string' || !REGION.test(value.region)) {
		problems.push(
			`region: expected an AWS region ('us-east-1'), got ${JSON.stringify(value.region)}`,
		)
	}

	if (
		value.repository !== undefined &&
		(typeof value.repository !== 'string' || !REPOSITORY.test(value.repository))
	) {
		problems.push(
			`repository: expected owner/name, got ${JSON.stringify(value.repository)}`,
		)
	}

	if (
		value.baseBranch !== undefined &&
		(typeof value.baseBranch !== 'string' || !BRANCH.test(value.baseBranch))
	) {
		problems.push(
			`baseBranch: expected a branch name ('main'), got ${JSON.stringify(value.baseBranch)}`,
		)
	}

	if (value.containerInsights !== undefined) {
		const perStage = value.containerInsights as unknown
		const choices = isPerStage(perStage)
			? Object.values(perStage)
			: [
					perStage,
				]

		if (choices.some((choice) => typeof choice !== 'boolean')) {
			problems.push(
				`containerInsights: expected true or false, or one per stage with a default, got ${JSON.stringify(perStage)}`,
			)
		}
	}

	if (
		value.releaseApprovers !== undefined &&
		(!Array.isArray(value.releaseApprovers) ||
			value.releaseApprovers.some(
				(login) => typeof login !== 'string' || !GITHUB_LOGIN.test(login),
			))
	) {
		problems.push(
			`releaseApprovers: expected GitHub logins (['octocat']), got ${JSON.stringify(value.releaseApprovers)}`,
		)
	}

	if (
		value.domain !== undefined &&
		(typeof value.domain?.zone !== 'string' || !ZONE.test(value.domain.zone))
	) {
		problems.push(
			`domain.zone: expected a DNS zone ('acme.com'), got ${JSON.stringify(value.domain?.zone)}`,
		)
	}

	if (
		value.domain?.create !== undefined &&
		typeof value.domain.create !== 'boolean'
	) {
		problems.push(
			`domain.create: expected true (bootstrap creates the zone) or false, got ${JSON.stringify(value.domain.create)}`,
		)
	}

	if (value.network?.kind !== 'network') {
		problems.push('network: expected network({ … })')
	}

	if (
		value.stages !== undefined &&
		(!Array.isArray(value.stages) ||
			value.stages.length === 0 ||
			value.stages.some(
				(stage) =>
					!isStageName(stage) || RESERVED_DEPLOY_STAGES.includes(stage),
			) ||
			new Set(value.stages).size !== value.stages.length)
	) {
		problems.push(
			`stages: expected ${STAGES.join(', ')} or names of your own, each once (['dev', 'qa', 'prd']) — at most 12 lowercase letters and digits, and none of ${RESERVED_DEPLOY_STAGES.join(', ')} — got ${JSON.stringify(value.stages)}`,
		)
	}

	if (typeof value.sites !== 'object' || value.sites === null) {
		problems.push('sites: expected { <name>: site({ app }) }')
	}

	if (value.pages !== undefined) {
		problems.push(...pagesShapeProblems(value.pages))
	}

	if (!Array.isArray(value.secrets)) {
		problems.push(
			"secrets: expected a list of catalogued names (['ACCESS_SECRET'])",
		)
	} else {
		for (const name of value.secrets) {
			const catalogued = Object.hasOwn(ENV, name)

			if (!catalogued) {
				problems.push(
					`secrets: ${JSON.stringify(name)} is not in the catalogue of @turystack/nestjs-config/env`,
				)
			}
		}
	}

	if (problems.length > 0) {
		return problems
	}

	const declared = value as InfraDeclaration
	const apps = new Map<string, string>()
	const subdomains = new Map<string, string>()
	const pieces: [
		string,
		{
			app: string
			enabled?: boolean
			subdomain?: string
		},
	][] = [
		...(declared.api
			? [
					[
						'api',
						declared.api,
					] as [
						string,
						ServiceDeclaration,
					],
				]
			: []),
		...Object.entries(declared.sites).map(
			([name, entry]) =>
				[
					`sites.${name}`,
					entry,
				] as [
					string,
					SiteDeclaration,
				],
		),
		...amplifyPieces(declared).map(
			({ declared: entry, where }) =>
				[
					where,
					entry,
				] as [
					string,
					AmplifyDeclaration,
				],
		),
		...(declared.workers
			? [
					[
						'workers',
						declared.workers,
					] as [
						string,
						WorkersDeclaration,
					],
				]
			: []),
	]

	for (const [where, piece] of pieces) {
		if (piece.enabled !== undefined && typeof piece.enabled !== 'boolean') {
			problems.push(
				`${where}.enabled: expected true or false, got ${JSON.stringify(piece.enabled)}`,
			)
		}

		if (typeof piece.app !== 'string' || !PROJECT_NAME.test(piece.app)) {
			problems.push(
				`${where}.app: expected a folder under apps/, got ${JSON.stringify(piece.app)}`,
			)
			continue
		}

		const owner = apps.get(piece.app)

		if (owner) {
			problems.push(
				`${where}.app: apps/${piece.app} is already deployed by ${owner}`,
			)
		}

		apps.set(piece.app, where)

		if (piece.subdomain === undefined) {
			continue
		}

		if (!SUBDOMAIN.test(piece.subdomain)) {
			problems.push(
				`${where}.subdomain: ${JSON.stringify(piece.subdomain)} is not a DNS label`,
			)
			continue
		}

		const taken = subdomains.get(piece.subdomain)

		if (taken) {
			problems.push(
				`${where}.subdomain: ${piece.subdomain} is already ${taken}'s`,
			)
		}

		subdomains.set(piece.subdomain, where)
	}

	for (const { declared: entry, where } of amplifyPieces(declared)) {
		if (typeof entry.branch !== 'string' || !BRANCH.test(entry.branch)) {
			problems.push(
				`${where}.branch: expected the Git branch Amplify builds ('main'), got ${JSON.stringify(entry.branch)}`,
			)
		}
	}

	problems.push(...pageProblems(declared, pieces))
	problems.push(...storageProblems(declared, subdomains))

	for (const [name, entry] of Object.entries(declared.sites)) {
		problems.push(...publicKeyProblems(`sites.${name}.publicKeys`, entry))
		problems.push(...hostingProblems(`sites.${name}`, entry))
	}

	const signIn = Object.entries(declared.sites).filter(
		([, entry]) => entry.signIn,
	)

	if (signIn.length > 1) {
		problems.push(
			`sites: ${signIn.map(([name]) => name).join(' and ')} both say signIn — one app signs people in`,
		)
	}

	if (declared.api && !declared.database) {
		problems.push(
			'api: an API runs its migration against database — declare database: postgres()',
		)
	}

	const email = declared.email

	if (email) {
		const zone = declared.domain?.zone
		const underZone =
			zone !== undefined &&
			(email.identity === zone || email.identity.endsWith(`.${zone}`))

		if (!zone) {
			problems.push(
				typeof email.identity === 'string'
					? "email: the stage's sender and its test inbox are verified by records in the zone (DKIM, MX) — declare domain: { zone }"
					: 'email(): without an identity it sends from the zone of domain, and there is none — declare domain: { zone }, or email({ identity })',
			)
		} else if (typeof email.identity !== 'string') {
			problems.push(
				'email: no identity — export the declaration through defineInfra, which gives email() the zone',
			)
		} else if (!underZone) {
			problems.push(
				`email.identity: ${email.identity} is not ${zone} nor under it — its DKIM and MX records go in that zone`,
			)
		}

		if (declared.secrets.includes('TEST_EMAIL_DOMAIN')) {
			problems.push(
				"secrets: TEST_EMAIL_DOMAIN is the test inbox's domain, which email() writes for each stage — take it out of secrets",
			)
		}
	}

	const facebookHalves = [
		'FACEBOOK_APP_ID',
		'FACEBOOK_APP_SECRET',
	] as const
	const facebookDeclared = facebookHalves.filter((key) =>
		declared.secrets.includes(key),
	)

	if (facebookDeclared.length === 1) {
		problems.push(
			'secrets: FACEBOOK_APP_ID and FACEBOOK_APP_SECRET turn Facebook sign-in on together — the API refuses every token with one of them, while the sign-in app would show the button — declare both or neither',
		)
	}

	if (
		declared.secrets.includes('MICROSOFT_TENANT_ID') &&
		!declared.secrets.includes('MICROSOFT_CLIENT_ID')
	) {
		problems.push(
			'secrets: MICROSOFT_TENANT_ID narrows a Microsoft sign-in that MICROSOFT_CLIENT_ID turns on — declare the client id too, or take the tenant out',
		)
	}

	problems.push(...hostProblems(declared))
	problems.push(...disabledProblems(declared))

	if (declared.realtime !== undefined) {
		problems.push(...realtimeProblems(declared))
	}

	if (declared.budget !== undefined) {
		problems.push(...budgetProblems(declared.budget))
	}

	const api = declared.api
	const stages = declaredStages(declared)

	if (api) {
		problems.push(...migrationProblems(api))

		if (api.seed !== undefined && api.seed.trim() === '') {
			problems.push(
				"api.seed: expected a command, such as 'pnpm -w run database:seed', or no seed at all",
			)
		}

		const counts = stages.map((stage) => forStage(api.count, stage))

		for (const count of counts) {
			if (count.minimum < 1 || count.maximum < count.minimum) {
				problems.push(
					`api.count: expected 1 ≤ minimum ≤ maximum, got ${JSON.stringify(count)}`,
				)
				break
			}
		}

		if (apiHasFunctions(declared)) {
			if (!declared.workers) {
				problems.push(
					"api.runtime: 'serverless' deploys Lambdas and their schedules with the workers' grants — declare workers: workers({ app })",
				)
			}

			if (
				!Number.isInteger(api.memory) ||
				api.memory < 128 ||
				api.memory > 10_240
			) {
				problems.push(
					`api.memory: expected 128 to 10240 MB for a function, got ${JSON.stringify(api.memory)}`,
				)
			}
		}

		const shutdown = api.shutdownTimeoutMilliseconds
		const validShutdown =
			Number.isInteger(shutdown) && shutdown >= 1 && shutdown <= 110_000

		if (!validShutdown) {
			problems.push(
				`api.shutdownTimeoutMilliseconds: expected 1 to 110000 (SHUTDOWN_TIMEOUT_MILLISECONDS), got ${shutdown}`,
			)
		} else if (stopTimeoutSeconds(api) > MAXIMUM_STOP_TIMEOUT_SECONDS) {
			problems.push(
				`api.shutdownTimeoutMilliseconds: ${shutdown} ms of drain, ${DEREGISTRATION_DELAY_SECONDS} s of deregistration and ${STOP_MARGIN_SECONDS} s of margin exceed Fargate's ${MAXIMUM_STOP_TIMEOUT_SECONDS} s stop timeout — at most ${(MAXIMUM_STOP_TIMEOUT_SECONDS - DEREGISTRATION_DELAY_SECONDS - STOP_MARGIN_SECONDS) * 1000}`,
			)
		}
	}

	return problems
}

/** A channel namespace, as AppSync Events spells one: 1 to 50 characters. */
const REALTIME_NAMESPACE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/

/**
 * The authorizer's bundle: one ES module under the workers app's `dist/`,
 * with no dot in its name — Lambda cuts the module name at the first dot.
 */
const REALTIME_BUNDLE = /^dist\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.mjs$/

/** The most AppSync caches an authorizer's answer, in seconds. */
export const REALTIME_AUTHORIZER_MAXIMUM_CACHE_SECONDS = 3600

/** The most AppSync waits for its authorizer, in seconds. */
export const REALTIME_AUTHORIZER_MAXIMUM_TIMEOUT_SECONDS = 10

/**
 * What is wrong with `realtime`: the authorizer runs as the workers' role,
 * in their network, from their artifact — so it needs `workers` — and each
 * value must be one AppSync and Lambda accept.
 */
function realtimeProblems(declaration: InfraDeclaration): string[] {
	const declared = declaration.realtime
	const problems: string[] = []

	if (declared?.kind !== 'realtime') {
		return [
			'realtime: expected realtime({ authorizer: { bundle } })',
		]
	}

	if (!declaration.workers) {
		problems.push(
			"realtime: its authorizer runs as the workers' role, in their network, from their artifact — declare workers: workers({ app })",
		)
	}

	const namespaces: unknown = declared.namespaces

	if (!Array.isArray(namespaces) || namespaces.length === 0) {
		problems.push(
			`realtime.namespaces: expected at least one namespace (['user', 'chat']), got ${JSON.stringify(namespaces)}`,
		)
	} else {
		const seen = new Set<string>()

		for (const namespace of namespaces) {
			if (
				typeof namespace !== 'string' ||
				!REALTIME_NAMESPACE.test(namespace)
			) {
				problems.push(
					`realtime.namespaces: expected 1 to 50 letters, digits or - ('user'), got ${JSON.stringify(namespace)}`,
				)
				continue
			}

			if (seen.has(namespace.toLowerCase())) {
				problems.push(
					`realtime.namespaces: ${JSON.stringify(namespace)} is declared twice — each namespace once, case aside`,
				)
			}

			seen.add(namespace.toLowerCase())
		}
	}

	const authorizer = declared.authorizer

	if (
		typeof authorizer?.bundle !== 'string' ||
		!REALTIME_BUNDLE.test(authorizer.bundle)
	) {
		problems.push(
			`realtime.authorizer.bundle: expected an ES module under the workers app's dist/, with no dot in its name ('dist/realtime-authorizer.mjs'), got ${JSON.stringify(authorizer?.bundle)}`,
		)
	}

	const environment: unknown = authorizer?.environment

	if (
		!Array.isArray(environment) ||
		environment.some(
			(key) => typeof key !== 'string' || !Object.hasOwn(ENV, key),
		)
	) {
		problems.push(
			`realtime.authorizer.environment: expected catalogued names of @turystack/nestjs-config/env (['ACCESS_SECRET', 'DATABASE_URL']), got ${JSON.stringify(environment)}`,
		)
	}

	const integer = (value: unknown, minimum: number, maximum: number) =>
		Number.isInteger(value) &&
		(value as number) >= minimum &&
		(value as number) <= maximum

	if (
		!integer(
			authorizer?.cacheSeconds,
			0,
			REALTIME_AUTHORIZER_MAXIMUM_CACHE_SECONDS,
		)
	) {
		problems.push(
			`realtime.authorizer.cacheSeconds: expected 0 to ${REALTIME_AUTHORIZER_MAXIMUM_CACHE_SECONDS}, got ${JSON.stringify(authorizer?.cacheSeconds)}`,
		)
	}

	if (!integer(authorizer?.memory, 128, 10_240)) {
		problems.push(
			`realtime.authorizer.memory: expected 128 to 10240 MB, got ${JSON.stringify(authorizer?.memory)}`,
		)
	}

	if (
		!integer(
			authorizer?.timeoutSeconds,
			1,
			REALTIME_AUTHORIZER_MAXIMUM_TIMEOUT_SECONDS,
		)
	) {
		problems.push(
			`realtime.authorizer.timeoutSeconds: expected 1 to ${REALTIME_AUTHORIZER_MAXIMUM_TIMEOUT_SECONDS} — AppSync waits for its authorizer at most ${REALTIME_AUTHORIZER_MAXIMUM_TIMEOUT_SECONDS} s — got ${JSON.stringify(authorizer?.timeoutSeconds)}`,
		)
	}

	return problems
}

/**
 * What is wrong with the stages that run on a host: each needs
 * `network({ host })`, the pooler, one API task, and everything it runs
 * must fit the instance's memory.
 */
function hostProblems(declaration: InfraDeclaration): string[] {
	const problems: string[] = []
	const network = declaration.network
	const host = network.host
	const stages = declaredStages(declaration)

	for (const stage of stages) {
		const nat = forStage(network.natGateways, stage)

		if (nat !== 'host' && nat !== 'one' && nat !== 'per-zone') {
			problems.push(
				`network.natGateways: expected 'one', 'per-zone' or 'host' in ${stage}, got ${JSON.stringify(nat)}`,
			)
		}
	}

	if (
		declaration.database?.pooler === 'pgbouncer' &&
		!stages.some((stage) => databaseRuntime(declaration, stage) === 'host')
	) {
		problems.push(
			"database.pooler: PgBouncer runs on the host, and no declared stage runs Postgres there — declare runtime: 'host' or take the pooler out",
		)
	}

	const hostStages = stages.filter((stage) => stageUsesHost(declaration, stage))

	if (!host) {
		for (const stage of hostStages) {
			const users = [
				apiRuntime(declaration, stage) === 'host' ? "api runtime: 'host'" : '',
				databaseRuntime(declaration, stage) === 'host'
					? "database runtime: 'host'"
					: '',
				forStage(network.natGateways, stage) === 'host'
					? "natGateways: 'host'"
					: '',
			].filter(Boolean)

			problems.push(
				`${stage}: ${users.join(', ')} needs the stage's host — declare network({ host: { instanceType, dataVolumeGigabytes, maintenanceWindow } })`,
			)
		}

		return problems
	}

	if (!MAINTENANCE_WINDOW.test(host.maintenanceWindow)) {
		problems.push(
			`network.host.maintenanceWindow: expected ddd:hh:mm-ddd:hh:mm in UTC ('sun:06:00-sun:07:00'), got ${JSON.stringify(host.maintenanceWindow)}`,
		)
	}

	for (const stage of hostStages) {
		const instanceType = forStage(host.instanceType, stage)

		if (!Object.hasOwn(HOST_INSTANCE_MEMORY_MIB, instanceType)) {
			problems.push(
				`network.host.instanceType: expected a Graviton burstable type (${Object.keys(HOST_INSTANCE_MEMORY_MIB).sort().join(', ')}) in ${stage}, got ${JSON.stringify(instanceType)}`,
			)
			continue
		}

		const gigabytes = forStage(host.dataVolumeGigabytes, stage)

		if (!Number.isInteger(gigabytes) || gigabytes < 8 || gigabytes > 16_384) {
			problems.push(
				`network.host.dataVolumeGigabytes: expected 8 to 16384 GiB of gp3 in ${stage}, got ${gigabytes}`,
			)
		}

		if (
			declaration.database &&
			databaseRuntime(declaration, stage) === 'host' &&
			declaration.database.pooler !== 'pgbouncer'
		) {
			problems.push(
				`database.pooler: ${stage} runs Postgres on the host, which the API and the workers reach only through PgBouncer — declare postgres({ pooler: 'pgbouncer' })`,
			)
		}

		if (declaration.api && apiRuntime(declaration, stage) === 'host') {
			const count = forStage(declaration.api.count, stage)

			if (count.minimum !== 1 || count.maximum !== 1) {
				problems.push(
					`api.count: ${stage} runs the API on the host, one task (two while a deploy replaces it) — expected { minimum: 1, maximum: 1 }, got ${JSON.stringify(count)}`,
				)
			}
		}

		const budget = hostMemoryBudget(declaration, stage)

		if (budget && budget.total > budget.available) {
			problems.push(
				`network.host.instanceType: ${stage}'s ${budget.instanceType} leaves about ${budget.available} MiB to the host, and it needs ${budget.total} MiB — ${budget.parts.map((part) => `${part.what} ${part.mebibytes}`).join(' + ')}. Choose a larger instance or lower the memory of postgres() or service()`,
			)
		}
	}

	if (
		declaration.database &&
		stages.some((stage) => databaseRuntime(declaration, stage) === 'host') &&
		!/^\d+(\.\d+)?$/.test(declaration.database.engineVersion)
	) {
		problems.push(
			`database.engineVersion: the host runs the official postgres image of that major — expected '16' or '16.4', got ${JSON.stringify(declaration.database.engineVersion)}`,
		)
	}

	return problems
}
