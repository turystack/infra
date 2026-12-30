import {
	inPromotionOrder,
	STAGES,
	type Stage,
} from '@turystack/nestjs-config/env'

import { type AmplifyPiece, amplifyHost, amplifyPieces } from './amplify.js'
import type {
	EmailDeclaration,
	InfraDeclaration,
	NetworkDeclaration,
	PerStage,
	PostgresDeclaration,
	RealtimeDeclaration,
	RedisDeclaration,
	ServiceDeclaration,
	SiteDeclaration,
	StorageDeclaration,
	WorkersDeclaration,
} from './declaration.js'
import {
	hostName,
	realtimeApiName,
	realtimeAuthorizerName,
	resourceName,
	siteParameter,
	stageEmailIdentity,
	workersRoleName,
} from './names.js'

/**
 * `infra/infra.ts` as plain data, for the project's architecture document:
 * every resource the declaration deploys and what it is on each stage. The
 * declaration is the only input — nothing is read from the environment, no
 * AWS is called, and a secret appears by its catalogue name only (the
 * declaration never holds a value).
 *
 * `defineInfra` records here, on `globalThis` under a `Symbol.for` key, so a
 * second copy of this package in `node_modules` reads the same record. The
 * last declaration wins: a repository has one `infra/infra.ts`.
 */

/** Where the reader runs: the app folder and the repository root. Unused here. */
export type ArchitectureContext = {
	appDir?: string
	root?: string
}

export type ArchitectureItem = {
	id: string
} & Record<string, unknown>

/** One section of the architecture document, as every library returns it. */
export type ArchitectureSection = {
	items: ArchitectureItem[]
	meta?: Record<string, unknown>
	section: string
	source: string
	version: 1
}

/** The kinds of resource `infra/infra.ts` declares. */
export type InfraArchitectureKind =
	| 'amplify'
	| 'email'
	| 'network'
	| 'postgres'
	| 'realtime'
	| 'redis'
	| 'service'
	| 'site'
	| 'storage'
	| 'workers'

/** One declared resource, and what it is on each stage. */
export type InfraArchitectureItem = {
	/** The folder under `apps/`, for what deploys an app. */
	app?: string
	/** `api`, `blueprint`, `workers`, `database`, `cache`, `network`, `email`, `realtime`, `storage`, `site:<key>`, `page:<key>`. */
	id: string
	kind: InfraArchitectureKind
	/** By stage (`dev`, `stg`, `prd`): the declared values that stage takes. */
	stages: Record<string, Record<string, unknown>>
}

export type InfraArchitectureMeta = {
	/** The branch Main deploys from. */
	baseBranch?: string
	/** What the AWS account may spend in a month, in dollars. */
	budgetUsd?: number
	/** The Route 53 zone, when declared: every host is under it. */
	domainZone?: string
	project: string
	region: string
	/** Catalogue names a person puts in SSM by hand — never their values. */
	secrets: string[]
	stages: string[]
}

export const INFRA_ARCHITECTURE_SOURCE = '@turystack/infra'

type InfraArchitectureRegistry = {
	declaration?: InfraDeclaration
}

const REGISTRY = Symbol.for('@turystack/infra:architecture')

function registry(): InfraArchitectureRegistry {
	const scope = globalThis as Record<
		symbol,
		InfraArchitectureRegistry | undefined
	>
	scope[REGISTRY] ??= {}
	return scope[REGISTRY]
}

/**
 * Records the declaration `defineInfra` received, as plain data. Never
 * throws: a declaration that cannot be copied is simply not recorded, and
 * `infraProblems` is what reports a broken one.
 */
export function recordInfraArchitecture(declaration: InfraDeclaration): void {
	try {
		registry().declaration = JSON.parse(
			JSON.stringify(declaration),
		) as InfraDeclaration
	} catch {
		// Recording is a description, never a reason for the declaration to fail.
	}
}

/** Forgets the recorded declaration — for tests. */
export function clearInfraArchitecture(): void {
	delete registry().declaration
}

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

function at<T>(value: PerStage<T>, stage: Stage): T {
	return isPerStage(value) ? (value[stage] ?? value.default) : value
}

/** The stages of the declaration being described: every one by default. */
let describedStages: readonly Stage[] = STAGES

function perStage(
	build: (stage: Stage) => Record<string, unknown>,
): Record<string, Record<string, unknown>> {
	return Object.fromEntries(
		describedStages.map((stage) => [
			stage,
			build(stage),
		]),
	)
}

function host(
	stage: Stage,
	subdomain: string,
	zone: string | undefined,
): Record<string, string> {
	return zone
		? {
				host: hostName(stage, subdomain, zone),
			}
		: {}
}

function serviceItem(
	api: ServiceDeclaration,
	project: string,
	zone: string | undefined,
): InfraArchitectureItem {
	return {
		app: api.app,
		id: 'api',
		kind: 'service',
		stages: perStage((stage) => ({
			count: at(api.count, stage),
			cpu: api.cpu,
			health: api.health,
			logRetentionDays: at(api.logRetentionDays, stage),
			memory: api.memory,
			port: api.port,
			service: resourceName(stage, project, 'api'),
			...host(stage, api.subdomain, zone),
		})),
	}
}

function siteItem(
	key: string,
	entry: SiteDeclaration,
	zone: string | undefined,
): InfraArchitectureItem {
	return {
		app: entry.app,
		id: `site:${key}`,
		kind: 'site',
		stages: perStage((stage) => ({
			parameter: siteParameter(entry.app, entry.signIn),
			signIn: entry.signIn,
			...host(stage, entry.subdomain, zone),
		})),
	}
}

function amplifyItem(
	{ declared, page }: AmplifyPiece,
	zone: string | undefined,
): InfraArchitectureItem {
	return {
		app: declared.app,
		id: page === undefined ? 'blueprint' : `page:${page}`,
		kind: 'amplify',
		stages: perStage((stage) => ({
			branch: declared.branch,
			secrets: [
				...declared.secrets,
			],
			...(zone && {
				host: amplifyHost(declared, stage, zone),
			}),
		})),
	}
}

function workersItem(
	entry: WorkersDeclaration,
	project: string,
): InfraArchitectureItem {
	return {
		app: entry.app,
		id: 'workers',
		kind: 'workers',
		stages: perStage((stage) => ({
			role: workersRoleName(stage, project),
		})),
	}
}

function postgresItem(
	database: PostgresDeclaration,
	project: string,
): InfraArchitectureItem {
	return {
		id: 'database',
		kind: 'postgres',
		stages: perStage((stage) => ({
			backupRetentionDays: at(database.backupRetentionDays, stage),
			engineVersion: database.engineVersion,
			instance: resourceName(stage, project, 'database'),
			instanceClass: at(database.instanceClass, stage),
			multipleAvailabilityZones: at(database.multipleAvailabilityZones, stage),
			storageGigabytes: database.storageGigabytes,
		})),
	}
}

function redisItem(cache: RedisDeclaration): InfraArchitectureItem {
	return {
		id: 'cache',
		kind: 'redis',
		stages: perStage((stage) => ({
			engine: cache.engine,
			nodeType: at(cache.nodeType, stage),
		})),
	}
}

function networkItem(network: NetworkDeclaration): InfraArchitectureItem {
	return {
		id: 'network',
		kind: 'network',
		stages: perStage((stage) => ({
			availabilityZones: network.availabilityZones,
			natGateways: at(network.natGateways, stage),
		})),
	}
}

function emailItem(email: EmailDeclaration): InfraArchitectureItem {
	return {
		id: 'email',
		kind: 'email',
		stages: perStage((stage) => ({
			identity: stageEmailIdentity(email.identity, stage),
		})),
	}
}

function realtimeItem(
	realtime: RealtimeDeclaration,
	project: string,
): InfraArchitectureItem {
	return {
		id: 'realtime',
		kind: 'realtime',
		stages: perStage((stage) => ({
			api: realtimeApiName(stage, project),
			authorizer: realtimeAuthorizerName(stage, project),
			authorizerBundle: realtime.authorizer.bundle,
			namespaces: [
				...realtime.namespaces,
			],
		})),
	}
}

function storageItem(
	storage: StorageDeclaration,
	zone: string | undefined,
): InfraArchitectureItem {
	return {
		id: 'storage',
		kind: 'storage',
		stages: perStage((stage) => ({
			hosting: storage.hosting ?? 'cloudfront',
			...(zone && {
				host: hostName(stage, storage.subdomain, zone),
			}),
		})),
	}
}

/**
 * What the declaration deploys, without the pieces that are off
 * (`enabledInfra`, which this module cannot import: the declaration imports it).
 */
function withoutDisabled(declaration: InfraDeclaration): InfraDeclaration {
	const on = <
		TPiece extends {
			enabled?: boolean
		},
	>(
		piece: TPiece | undefined,
	) => (piece?.enabled === false ? undefined : piece)

	return {
		...declaration,
		api: on(declaration.api),
		blueprint: on(declaration.blueprint),
		pages: Object.fromEntries(
			Object.entries(declaration.pages ?? {}).filter(([, entry]) => on(entry)),
		),
		sites: Object.fromEntries(
			Object.entries(declaration.sites ?? {}).filter(([, entry]) => on(entry)),
		),
		workers: on(declaration.workers),
	}
}

/** The items and the meta of a declaration — pure, for tests and the reader. */
export function infraArchitectureOf(declared: InfraDeclaration): {
	items: InfraArchitectureItem[]
	meta: InfraArchitectureMeta
} {
	const declaration = withoutDisabled(declared)
	const zone = declaration.domain?.zone
	const { project } = declaration

	// Only the declared stages (`declaredStages`, which this module cannot
	// import: the declaration imports it).
	describedStages = inPromotionOrder(declaration.stages ?? STAGES)

	const items: InfraArchitectureItem[] = [
		...(declaration.api
			? [
					serviceItem(declaration.api, project, zone),
				]
			: []),
		...Object.entries(declaration.sites ?? {}).map(([key, entry]) =>
			siteItem(key, entry, zone),
		),
		...amplifyPieces(declaration).map((piece) => amplifyItem(piece, zone)),
		...(declaration.workers
			? [
					workersItem(declaration.workers, project),
				]
			: []),
		...(declaration.database
			? [
					postgresItem(declaration.database, project),
				]
			: []),
		...(declaration.cache
			? [
					redisItem(declaration.cache),
				]
			: []),
		...(declaration.network
			? [
					networkItem(declaration.network),
				]
			: []),
		...(declaration.email
			? [
					emailItem(declaration.email),
				]
			: []),
		...(declaration.realtime
			? [
					realtimeItem(declaration.realtime, project),
				]
			: []),
		...(declaration.storage
			? [
					storageItem(declaration.storage, zone),
				]
			: []),
	].sort((left, right) => left.id.localeCompare(right.id))

	return {
		items,
		meta: {
			project,
			region: declaration.region,
			secrets: [
				...(declaration.secrets ?? []),
			].sort(),
			stages: [
				...describedStages,
			],
			...(declaration.baseBranch && {
				baseBranch: declaration.baseBranch,
			}),
			...(declaration.budget && {
				budgetUsd: declaration.budget.monthlyLimitUsd,
			}),
			...(zone && {
				domainZone: zone,
			}),
		},
	}
}

/**
 * The `infra` section: one item per declared resource, each with what it is
 * on every stage. Empty (no section) when no `defineInfra` ran.
 */
export function describeArchitecture(
	_context: ArchitectureContext = {},
): ArchitectureSection[] {
	const { declaration } = registry()

	if (!declaration) {
		return []
	}

	const { items, meta } = infraArchitectureOf(declaration)

	if (items.length === 0) {
		return []
	}

	return [
		{
			items,
			meta,
			section: 'infra',
			source: INFRA_ARCHITECTURE_SOURCE,
			version: 1,
		},
	]
}

/** {@link describeArchitecture}, by the library's name. */
export const describeInfraArchitecture = describeArchitecture
