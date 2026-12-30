import { describe, expect, it } from 'vitest'

import { ACME, ACME_HOST } from './__fixtures__/declaration.js'
import {
	amplify,
	apiArchitecture,
	type BudgetDeclaration,
	budget,
	buildStage,
	containerInsightsOf,
	declaredStages,
	defineInfra,
	deployedApps,
	email,
	forStage,
	hostMemoryBudget,
	type InfraDeclaration,
	infraProblems,
	network,
	postgres,
	postgresMajor,
	REALTIME_AUTHORIZER_MAXIMUM_TIMEOUT_SECONDS,
	realtime,
	realtimeAuthorizerHandler,
	STAGES,
	service,
	site,
	stageUsesHost,
	stopTimeoutSeconds,
	workers,
} from './declaration.js'

describe('containerInsights', () => {
	it('is off unless declared, for every stage or per stage', () => {
		expect(containerInsightsOf({}, 'prd')).toBe('disabled')
		expect(
			containerInsightsOf(
				{
					containerInsights: true,
				},
				'prd',
			),
		).toBe('enabled')

		const onlyProduction = {
			containerInsights: {
				default: false,
				prd: true,
			},
		}

		expect(containerInsightsOf(onlyProduction, 'prd')).toBe('enabled')
		expect(containerInsightsOf(onlyProduction, 'dev')).toBe('disabled')
	})

	it('refuses what is not true or false, and stages without a default', () => {
		const problemsOf = (containerInsights: unknown) =>
			infraProblems({
				...ACME,
				containerInsights,
			}).filter((problem) => problem.startsWith('containerInsights'))

		expect(problemsOf(true)).toEqual([])
		expect(
			problemsOf({
				default: false,
				prd: true,
			}),
		).toEqual([])

		for (const wrong of [
			'enabled',
			null,
			{
				prd: true,
			},
			{
				default: false,
				prd: 'yes',
			},
		]) {
			expect(problemsOf(wrong)).toEqual([
				`containerInsights: expected true or false, or one per stage with a default, got ${JSON.stringify(wrong)}`,
			])
		}
	})
})

describe('forStage', () => {
	it('takes the stage value, else the default, else the plain value', () => {
		const size = {
			default: 'small',
			prd: 'large',
		}

		expect(forStage(size, 'prd')).toBe('large')
		expect(forStage(size, 'stg')).toBe('small')
		expect(forStage('same', 'dev')).toBe('same')
		expect(
			forStage<{
				maximum: number
				minimum: number
			}>(
				{
					maximum: 1,
					minimum: 1,
				},
				'dev',
			),
		).toEqual({
			maximum: 1,
			minimum: 1,
		})
	})
})

describe('infraProblems', () => {
	it('accepts what create writes', () => {
		expect(infraProblems(ACME)).toEqual([])
	})

	it('takes one migration command, or one for each database, and refuses a table with another owner', () => {
		const withMigrate = (migrate: unknown) =>
			infraProblems({
				...ACME,
				api: {
					...ACME.api,
					migrate,
				},
			})
		const dynamodb = {
			command: 'pnpm -w run database:migrate:dynamodb',
			tables: [
				'idempotent-requests',
			],
		}
		const migrate = {
			dynamodb,
			postgres: 'pnpm -w run database:migrate:postgres',
		}

		expect(withMigrate(migrate)).toEqual([])
		expect(
			withMigrate({
				postgres: migrate.postgres,
			}),
		).toEqual([])
		expect(
			withMigrate({
				dynamodb,
			}),
		).toEqual([
			"api.migrate: expected a command, or { postgres: '<command>', dynamodb: { command, tables } }",
		])
		expect(
			withMigrate({
				...migrate,
				dynamodb: {
					...dynamodb,
					tables: [],
				},
			}),
		).toEqual([
			'api.migrate.dynamodb: expected its command and every table it syncs — its role reaches no other',
		])
		expect(
			withMigrate({
				...migrate,
				dynamodb: {
					...dynamodb,
					tables: [
						'orders/*',
						'idempotency-table',
					],
				},
			}),
		).toEqual([
			'api.migrate.dynamodb.tables: expected a name without its stage and project (\'idempotent-requests\'), got "orders/*"',
			"api.migrate.dynamodb.tables: 'idempotency-table' is the workers' own, created by nestjs-events deploy — a table has one owner",
		])
	})

	it('connects the blueprint to main unless told otherwise, and refuses a branch Git would not take', () => {
		expect(ACME.blueprint?.branch).toBe('main')
		expect(
			amplify({
				app: 'blueprint',
				branch: 'trunk',
			}).branch,
		).toBe('trunk')
		expect(
			infraProblems({
				...ACME,
				blueprint: amplify({
					app: 'blueprint',
					branch: '',
				}),
			}),
		).toEqual([
			`blueprint.branch: expected the Git branch Amplify builds ('main'), got ""`,
		])
	})

	it('runs several API tasks with no Redis: the sign-ins in progress may live in Postgres', () => {
		const api = service({
			app: 'api',
			migrate: 'pnpm database:migrate',
		})

		expect(
			infraProblems({
				...ACME,
				cache: undefined,
			}),
		).toEqual([])
		expect(
			infraProblems({
				...ACME,
				api: {
					...api,
					count: {
						maximum: 1,
						minimum: 1,
					},
				},
				cache: undefined,
			}),
		).toEqual([])
	})

	it('keeps the drain, the deregistration and the margin inside the stop timeout Fargate allows', () => {
		const api = service({
			app: 'api',
			migrate: 'pnpm database:migrate',
		})

		expect(api.shutdownTimeoutMilliseconds).toBe(25_000)
		expect(stopTimeoutSeconds(api)).toBe(45)
		expect(
			infraProblems({
				...ACME,
				api: service({
					app: 'api',
					migrate: 'pnpm database:migrate',
					shutdownTimeoutMilliseconds: 110_000,
				}),
			}),
		).toEqual([
			"api.shutdownTimeoutMilliseconds: 110000 ms of drain, 15 s of deregistration and 5 s of margin exceed Fargate's 120 s stop timeout — at most 100000",
		])
		expect(
			infraProblems({
				...ACME,
				api: service({
					app: 'api',
					migrate: 'pnpm database:migrate',
					shutdownTimeoutMilliseconds: 0,
				}),
			}),
		).toEqual([
			'api.shutdownTimeoutMilliseconds: expected 1 to 110000 (SHUTDOWN_TIMEOUT_MILLISECONDS), got 0',
		])
	})

	it('refuses what is not a declaration, saying how to write one', () => {
		expect(infraProblems(undefined)).toEqual([
			'infra/infra.ts: the default export is not a declaration — export default defineInfra({ … })',
		])
		expect(
			infraProblems({
				baseBranch: 'feature/x',
				domain: {
					zone: 'localhost',
				},
				project: 'Acme',
				region: 'east',
				releaseApprovers: [
					'-bad-',
				],
				repository: 'no-owner',
				secrets: [
					'JWT_SECRET',
				],
			}),
		).toEqual([
			'project: expected a lowercase name of at most 16 characters (\'acme\'), got "Acme"',
			'region: expected an AWS region (\'us-east-1\'), got "east"',
			'repository: expected owner/name, got "no-owner"',
			'baseBranch: expected a branch name (\'main\'), got "feature/x"',
			'releaseApprovers: expected GitHub logins ([\'octocat\']), got ["-bad-"]',
			'domain.zone: expected a DNS zone (\'acme.com\'), got "localhost"',
			'network: expected network({ … })',
			'sites: expected { <name>: site({ app }) }',
			'secrets: "JWT_SECRET" is not in the catalogue of @turystack/nestjs-config/env',
		])
		expect(
			infraProblems({
				...ACME,
				secrets: 'ACCESS_SECRET',
			}),
		).toEqual([
			"secrets: expected a list of catalogued names (['ACCESS_SECRET'])",
		])
	})

	it('refuses one app deployed twice, one subdomain taken twice, two sign-in apps', () => {
		const declaration: InfraDeclaration = {
			...ACME,
			sites: {
				...ACME.sites,
				again: site({
					app: 'console',
					signIn: true,
					subdomain: 'api',
				}),
				bad: site({
					app: 'Bad',
				}),
				label: site({
					app: 'partner',
					subdomain: '-x-',
				}),
			},
		}

		expect(infraProblems(declaration)).toEqual([
			'sites.again.app: apps/console is already deployed by sites.console',
			"sites.again.subdomain: api is already api's",
			'sites.bad.app: expected a folder under apps/, got "Bad"',
			'sites.label.subdomain: "-x-" is not a DNS label',
			'sites: auth and again both say signIn — one app signs people in',
		])
	})

	it('refuses Cloudflare without its account, an unknown hosting, and a standby equal to the hosting', () => {
		const withConsole = (
			options: Partial<Parameters<typeof site>[0]>,
			accountId?: string,
		) =>
			infraProblems({
				...ACME,
				...(accountId !== undefined && {
					cloudflare: {
						accountId,
					},
				}),
				sites: {
					console: site({
						app: 'console',
						...options,
					}),
				},
			})
		const account = '0'.repeat(32)
		const missing =
			"cloudflare: a site is hosted there — declare cloudflare: { accountId }, the 32 characters of the account's dashboard address"

		expect(
			withConsole({
				hosting: 'cloudflare',
			}),
		).toEqual([
			missing,
		])
		expect(
			withConsole(
				{
					standby: 'cloudflare',
				},
				'my-account',
			),
		).toEqual([
			missing,
		])
		expect(
			withConsole(
				{
					hosting: 'cloudflare',
					standby: 'cloudfront',
				},
				account,
			),
		).toEqual([])
		expect(
			withConsole({
				standby: 'cloudfront',
			}),
		).toEqual([
			'sites.console.standby: cloudfront already serves the site — name the other one, or leave it out',
		])
		expect(
			withConsole({
				hosting: 'netlify' as 'cloudflare',
			}),
		).toEqual([
			'sites.console: expected cloudfront or cloudflare as hosting and standby, got "netlify"',
		])
	})

	it('refuses a public key that takes a shared field, is no environment name, or names a secret', () => {
		expect(
			infraProblems({
				...ACME,
				sites: {
					...ACME.sites,
					console: site({
						app: 'console',
						publicKeys: {
							mapsKey: 'maps-key',
							stage: 'MAPS_KEY',
							stripePublishableKey: 'STRIPE_PUBLISHABLE_KEY',
							stripeSecretKey: 'STRIPE_SECRET_KEY',
						},
					}),
				},
			}),
		).toEqual([
			'sites.console.publicKeys.mapsKey: expected an environment name, got "maps-key"',
			'sites.console.publicKeys: "stage" is not a free camelCase field of /config.json',
			'sites.console.publicKeys.stripeSecretKey: STRIPE_SECRET_KEY names a secret, and /config.json is public',
		])
	})

	it('refuses half of a social provider in secrets: Facebook without its secret, a Microsoft tenant without its client', () => {
		expect(
			infraProblems({
				...ACME,
				secrets: [
					...ACME.secrets,
					'FACEBOOK_APP_ID',
					'MICROSOFT_TENANT_ID',
				],
			}),
		).toEqual([
			'secrets: FACEBOOK_APP_ID and FACEBOOK_APP_SECRET turn Facebook sign-in on together — the API refuses every token with one of them, while the sign-in app would show the button — declare both or neither',
			'secrets: MICROSOFT_TENANT_ID narrows a Microsoft sign-in that MICROSOFT_CLIENT_ID turns on — declare the client id too, or take the tenant out',
		])
		expect(
			infraProblems({
				...ACME,
				secrets: [
					...ACME.secrets,
					'FACEBOOK_APP_ID',
					'FACEBOOK_APP_SECRET',
					'MICROSOFT_CLIENT_ID',
					'MICROSOFT_TENANT_ID',
				],
			}),
		).toEqual([])
	})

	it('refuses email without the zone its records go in, an identity outside it, and TEST_EMAIL_DOMAIN kept by hand', () => {
		const withEmail = (identity: string, zone?: string) => ({
			...ACME,
			...(zone && {
				domain: {
					zone,
				},
			}),
			email: email({
				identity,
			}),
		})

		expect(infraProblems(withEmail('acme.com'))).toEqual([
			"email: the stage's sender and its test inbox are verified by records in the zone (DKIM, MX) — declare domain: { zone }",
			"secrets: TEST_EMAIL_DOMAIN is the test inbox's domain, which email() writes for each stage — take it out of secrets",
		])
		expect(
			infraProblems({
				...withEmail('acme.net', 'acme.com'),
				secrets: [],
			}),
		).toEqual([
			'email.identity: acme.net is not acme.com nor under it — its DKIM and MX records go in that zone',
		])

		for (const identity of [
			'acme.com',
			'mail.acme.com',
		]) {
			expect(
				infraProblems({
					...withEmail(identity, 'acme.com'),
					secrets: [],
				}),
			).toEqual([])
		}
	})

	it('refuses an API without a database and an impossible count', () => {
		expect(
			infraProblems({
				...ACME,
				api: {
					...(ACME.api as NonNullable<InfraDeclaration['api']>),
					count: {
						default: {
							maximum: 1,
							minimum: 2,
						},
					},
				},
				database: undefined,
			}),
		).toEqual([
			'api: an API runs its migration against database — declare database: postgres()',
			'api.count: expected 1 ≤ minimum ≤ maximum, got {"maximum":1,"minimum":2}',
		])
	})
})

describe('deployedApps', () => {
	it('lists every deployed app folder with its kind, by folder', () => {
		expect(deployedApps(ACME)).toEqual([
			{
				app: 'api',
				kind: 'service',
			},
			{
				app: 'auth',
				kind: 'site',
			},
			{
				app: 'backoffice',
				kind: 'site',
			},
			{
				app: 'blueprint',
				kind: 'amplify',
			},
			{
				app: 'console',
				kind: 'site',
			},
			{
				app: 'customer',
				kind: 'site',
			},
		])
	})
})

describe('the project name', () => {
	it('takes at most 16 characters: every resource name starts with it', () => {
		expect(
			infraProblems({
				...ACME,
				project: 'acme-marketplace',
			}),
		).toEqual([])
		expect(
			infraProblems({
				...ACME,
				project: 'acme-marketplace1',
			}),
		).toEqual([
			'project: expected a lowercase name of at most 16 characters (\'acme\'), got "acme-marketplace1"',
		])
	})
})

describe('the host runtime', () => {
	it('keeps every default as it was: Fargate, RDS, NAT gateways, no host', () => {
		expect(ACME.api?.runtime).toBe('fargate')
		expect(ACME.database?.runtime).toBe('rds')
		expect(ACME.database?.pooler).toBeUndefined()
		expect(ACME.network.host).toBeUndefined()
		expect(ACME.network.natGateways).toEqual({
			default: 'one',
			prd: 'per-zone',
		})
		expect(apiArchitecture(ACME)).toBe('x86_64')
		expect(declaredStages(ACME)).toEqual([
			'dev',
			'stg',
			'prd',
		])
		expect(STAGES.map((stage) => stageUsesHost(ACME, stage))).toEqual([
			false,
			false,
			false,
		])
	})

	it('accepts ACME on one host in prd, arm64, the host with its defaults', () => {
		expect(infraProblems(ACME_HOST)).toEqual([])
		expect(declaredStages(ACME_HOST)).toEqual([
			'prd',
		])
		expect(buildStage(ACME_HOST)).toBe('prd')
		expect(apiArchitecture(ACME_HOST)).toBe('arm64')
		expect(ACME_HOST.network.host).toEqual({
			dataVolumeGigabytes: 30,
			instanceType: 't4g.medium',
			maintenanceWindow: 'sun:06:00-sun:07:00',
		})
		expect(hostMemoryBudget(ACME_HOST, 'prd')).toEqual({
			available: 3768,
			instanceType: 't4g.medium',
			parts: [
				{
					mebibytes: 512,
					what: 'the system and agents',
				},
				{
					mebibytes: 768,
					what: 'Postgres',
				},
				{
					mebibytes: 64,
					what: 'PgBouncer',
				},
				{
					mebibytes: 256,
					what: 'the backups',
				},
				{
					mebibytes: 2048,
					what: '2 API tasks during a deploy',
				},
			],
			total: 3648,
		})
	})

	it('runs one API task on a host stage by default, two to six on a Fargate prd', () => {
		const mixed = service({
			app: 'api',
			migrate: 'x',
			runtime: {
				default: 'fargate',
				prd: 'host',
			},
		})

		expect(forStage(mixed.count, 'prd')).toEqual({
			maximum: 1,
			minimum: 1,
		})
		expect(forStage(mixed.count, 'dev')).toEqual({
			maximum: 1,
			minimum: 1,
		})
		expect(
			forStage(
				service({
					app: 'api',
					migrate: 'x',
				}).count,
				'prd',
			),
		).toEqual({
			cpuTarget: 60,
			maximum: 6,
			minimum: 2,
		})
	})

	it('requires network({ host }) wherever something runs on the host', () => {
		expect(
			infraProblems({
				...ACME_HOST,
				network: network({
					natGateways: 'host',
				}),
			}),
		).toEqual([
			"prd: api runtime: 'host', database runtime: 'host', natGateways: 'host' needs the stage's host — declare network({ host: { instanceType, dataVolumeGigabytes, maintenanceWindow } })",
		])
		expect(
			infraProblems({
				...ACME,
				network: network({
					natGateways: {
						default: 'one',
						dev: 'host',
					},
				}),
			}),
		).toEqual([
			"dev: natGateways: 'host' needs the stage's host — declare network({ host: { instanceType, dataVolumeGigabytes, maintenanceWindow } })",
		])
	})

	it('judges only the declared stages', () => {
		expect(
			infraProblems({
				...ACME,
				network: network({
					natGateways: {
						default: 'one',
						dev: 'host',
					},
				}),
				stages: [
					'prd',
				],
			}),
		).toEqual([])
	})

	it('requires PgBouncer in front of Postgres on the host, and only there', () => {
		expect(
			infraProblems({
				...ACME_HOST,
				database: postgres({
					runtime: 'host',
				}),
			}),
		).toEqual([
			"database.pooler: prd runs Postgres on the host, which the API and the workers reach only through PgBouncer — declare postgres({ pooler: 'pgbouncer' })",
		])
		expect(
			infraProblems({
				...ACME,
				database: postgres({
					pooler: 'pgbouncer',
				}),
			}),
		).toEqual([
			"database.pooler: PgBouncer runs on the host, and no declared stage runs Postgres there — declare runtime: 'host' or take the pooler out",
		])
	})

	it('refuses more than one API task on the host', () => {
		expect(
			infraProblems({
				...ACME_HOST,
				api: service({
					app: 'api',
					count: {
						maximum: 3,
						minimum: 2,
					},
					migrate: 'x',
					runtime: 'host',
				}),
			}),
		).toContain(
			'api.count: prd runs the API on the host, one task (two while a deploy replaces it) — expected { minimum: 1, maximum: 1 }, got {"maximum":3,"minimum":2}',
		)
	})

	it('refuses a host whose memory cannot hold what it runs, naming each part', () => {
		expect(
			infraProblems({
				...ACME_HOST,
				network: network({
					host: {
						instanceType: 't4g.small',
					},
					natGateways: 'host',
				}),
			}),
		).toEqual([
			"network.host.instanceType: prd's t4g.small leaves about 1884 MiB to the host, and it needs 3648 MiB — the system and agents 512 + Postgres 768 + PgBouncer 64 + the backups 256 + 2 API tasks during a deploy 2048. Choose a larger instance or lower the memory of postgres() or service()",
		])
	})

	it('refuses an unknown instance type, a bad window, a tiny volume and a non-numeric engine', () => {
		expect(
			infraProblems({
				...ACME_HOST,
				database: postgres({
					engineVersion: 'latest',
					pooler: 'pgbouncer',
					runtime: 'host',
				}),
				network: network({
					host: {
						dataVolumeGigabytes: 4,
						// biome-ignore lint/suspicious/noExplicitAny: an invalid type on purpose
						instanceType: 'm7g.large' as any,
						maintenanceWindow: 'sunday 6am',
					},
					natGateways: 'host',
				}),
			}),
		).toEqual([
			'network.host.maintenanceWindow: expected ddd:hh:mm-ddd:hh:mm in UTC (\'sun:06:00-sun:07:00\'), got "sunday 6am"',
			'network.host.instanceType: expected a Graviton burstable type (t4g.2xlarge, t4g.large, t4g.medium, t4g.micro, t4g.nano, t4g.small, t4g.xlarge) in prd, got "m7g.large"',
			"database.engineVersion: the host runs the official postgres image of that major — expected '16' or '16.4', got \"latest\"",
		])
		expect(
			infraProblems({
				...ACME_HOST,
				network: network({
					host: {
						dataVolumeGigabytes: 4,
						instanceType: 't4g.medium',
					},
					natGateways: 'host',
				}),
			}),
		).toEqual([
			'network.host.dataVolumeGigabytes: expected 8 to 16384 GiB of gp3 in prd, got 4',
		])
	})

	it("takes the project's own stages, in promotion order whatever the order written", () => {
		const declaration = {
			...ACME,
			stages: [
				'prd',
				'stg',
				'qa',
				'dev',
				'demo',
			],
		}

		expect(infraProblems(declaration)).toEqual([])
		expect(declaredStages(declaration)).toEqual([
			'dev',
			'qa',
			'demo',
			'stg',
			'prd',
		])
	})

	it('judges the values of a stage of its own', () => {
		expect(
			infraProblems({
				...ACME,
				network: network({
					natGateways: {
						default: 'one',
						qa: 'host',
					},
				}),
				stages: [
					'qa',
					'prd',
				],
			}).join(),
		).toContain('qa')
	})

	it('refuses an empty list, a repeated stage, one that is no stage name and a reserved one', () => {
		for (const stages of [
			[],
			[
				'QA',
			],
			[
				'pre-prod',
			],
			[
				'production',
			],
			[
				'shared',
			],
			[
				'default',
			],
			[
				'prd',
				'prd',
			],
		]) {
			expect(
				infraProblems({
					...ACME,
					stages,
				}),
			).toEqual([
				`stages: expected dev, stg, prd or names of your own, each once (['dev', 'qa', 'prd']) — at most 12 lowercase letters and digits, and none of default, e2e, local, shared — got ${JSON.stringify(stages)}`,
			])
		}
	})

	it('takes the major from an RDS engine version', () => {
		expect(postgresMajor('16')).toBe('16')
		expect(postgresMajor('16.4')).toBe('16')
	})
})

describe('domain.create', () => {
	it('keeps finding an existing zone by default, and refuses anything but a boolean', () => {
		expect(
			infraProblems({
				...ACME,
				domain: {
					create: true,
					zone: 'bookingshop.io',
				},
			}),
		).toEqual([])
		expect(
			infraProblems({
				...ACME,
				domain: {
					// biome-ignore lint/suspicious/noExplicitAny: an invalid value on purpose
					create: 'yes' as any,
					zone: 'bookingshop.io',
				},
			}),
		).toEqual([
			'domain.create: expected true (bootstrap creates the zone) or false, got "yes"',
		])
	})
})

describe('email() without an identity', () => {
	it('sends from the zone of domain once defineInfra resolved it', () => {
		const declared = defineInfra({
			...ACME,
			domain: {
				zone: 'bookingshop.io',
			},
			email: email(),
			secrets: ACME.secrets.filter((name) => name !== 'TEST_EMAIL_DOMAIN'),
		})

		expect(declared.email).toEqual({
			identity: 'bookingshop.io',
			kind: 'email',
		})
		expect(infraProblems(declared)).toEqual([])
	})

	it('keeps a declared identity as it is, held to the zone', () => {
		const declared = defineInfra({
			...ACME,
			domain: {
				zone: 'acme.com',
			},
			email: email({
				identity: 'mail.acme.com',
			}),
			secrets: ACME.secrets.filter((name) => name !== 'TEST_EMAIL_DOMAIN'),
		})

		expect(declared.email?.identity).toBe('mail.acme.com')
		expect(
			infraProblems({
				...declared,
				email: email({
					identity: 'mail.other.com',
				}),
			}),
		).toEqual([
			'email.identity: mail.other.com is not acme.com nor under it — its DKIM and MX records go in that zone',
		])
	})

	it('is refused without a domain to take the identity from', () => {
		const declared = defineInfra({
			...ACME,
			email: email(),
			secrets: ACME.secrets.filter((name) => name !== 'TEST_EMAIL_DOMAIN'),
		})

		expect(declared.email?.identity).toBeUndefined()
		expect(infraProblems(declared)).toEqual([
			'email(): without an identity it sends from the zone of domain, and there is none — declare domain: { zone }, or email({ identity })',
		])
	})
})

describe('realtime', () => {
	const AUTHORIZER = {
		bundle: 'dist/realtime-authorizer.mjs',
	}
	const WITH_WORKERS: InfraDeclaration = {
		...ACME,
		workers: workers({
			app: 'workers',
		}),
	}

	it("defaults to the user and chat namespaces, no cached answer, and a session check's keys", () => {
		expect(
			realtime({
				authorizer: AUTHORIZER,
			}),
		).toEqual({
			authorizer: {
				bundle: 'dist/realtime-authorizer.mjs',
				cacheSeconds: 0,
				environment: [
					'ACCESS_SECRET',
					'DATABASE_URL',
				],
				memory: 512,
				timeoutSeconds: 10,
			},
			kind: 'realtime',
			namespaces: [
				'user',
				'chat',
			],
		})
	})

	it("names Lambda's handler after the bundle's file", () => {
		expect(
			realtimeAuthorizerHandler(
				realtime({
					authorizer: {
						bundle: 'dist/realtime/authorizer.mjs',
					},
				}),
			),
		).toEqual({
			file: 'authorizer.mjs',
			handler: 'authorizer.handler',
		})
	})

	it('is accepted with workers, and absent by default', () => {
		expect(ACME.realtime).toBeUndefined()
		expect(
			infraProblems({
				...WITH_WORKERS,
				realtime: realtime({
					authorizer: {
						...AUTHORIZER,
						cacheSeconds: 300,
						environment: [
							'ACCESS_SECRET',
							'DATABASE_URL',
							'REDIS_URL',
						],
					},
					namespaces: [
						'people-2',
						'rooms',
					],
				}),
			}),
		).toEqual([])
	})

	it('refuses realtime without workers: the authorizer runs as their role, from their artifact', () => {
		expect(
			infraProblems({
				...ACME,
				realtime: realtime({
					authorizer: AUTHORIZER,
				}),
			}),
		).toEqual([
			"realtime: its authorizer runs as the workers' role, in their network, from their artifact — declare workers: workers({ app })",
		])
	})

	it('refuses a namespace AppSync would not take, and a bundle Lambda could not load', () => {
		for (const namespace of [
			'',
			'-user',
			'user/x',
			'a'.repeat(51),
		]) {
			expect(
				infraProblems({
					...WITH_WORKERS,
					realtime: realtime({
						authorizer: AUTHORIZER,
						namespaces: [
							'user',
							namespace,
						],
					}),
				}),
				namespace,
			).toEqual([
				`realtime.namespaces: expected 1 to 50 letters, digits or - ('user'), got ${JSON.stringify(namespace)}`,
			])
		}

		for (const bundle of [
			'realtime-authorizer.mjs',
			'dist/realtime.authorizer.mjs',
			'dist/../secret.mjs',
			'/dist/realtime-authorizer.mjs',
			'dist/realtime-authorizer.js',
		]) {
			expect(
				infraProblems({
					...WITH_WORKERS,
					realtime: realtime({
						authorizer: {
							bundle,
						},
					}),
				}),
				bundle,
			).toEqual([
				`realtime.authorizer.bundle: expected an ES module under the workers app's dist/, with no dot in its name ('dist/realtime-authorizer.mjs'), got ${JSON.stringify(bundle)}`,
			])
		}
	})

	it('refuses an uncatalogued key, a cache past an hour, and a timeout AppSync would not wait for', () => {
		expect(
			infraProblems({
				...WITH_WORKERS,
				realtime: realtime({
					authorizer: {
						...AUTHORIZER,
						cacheSeconds: 3601,
						environment: [
							'NOT_A_KEY' as 'ACCESS_SECRET',
						],
						memory: 64,
						timeoutSeconds: REALTIME_AUTHORIZER_MAXIMUM_TIMEOUT_SECONDS + 1,
					},
				}),
			}),
		).toEqual([
			`realtime.authorizer.environment: expected catalogued names of @turystack/nestjs-config/env (['ACCESS_SECRET', 'DATABASE_URL']), got ["NOT_A_KEY"]`,
			'realtime.authorizer.cacheSeconds: expected 0 to 3600, got 3601',
			'realtime.authorizer.memory: expected 128 to 10240 MB, got 64',
			'realtime.authorizer.timeoutSeconds: expected 1 to 10 — AppSync waits for its authorizer at most 10 s — got 11',
		])
	})

	it('refuses no namespace at all, and a namespace declared twice', () => {
		expect(
			infraProblems({
				...WITH_WORKERS,
				realtime: realtime({
					authorizer: AUTHORIZER,
					namespaces: [],
				}),
			}),
		).toEqual([
			"realtime.namespaces: expected at least one namespace (['user', 'chat']), got []",
		])
		expect(
			infraProblems({
				...WITH_WORKERS,
				realtime: realtime({
					authorizer: AUTHORIZER,
					namespaces: [
						'user',
						'chat',
						'User',
					],
				}),
			}),
		).toEqual([
			'realtime.namespaces: "User" is declared twice — each namespace once, case aside',
		])
	})

	it('refuses what realtime() did not write', () => {
		expect(
			infraProblems({
				...WITH_WORKERS,
				realtime: {
					namespaces: [
						'user',
					],
				},
			}),
		).toEqual([
			'realtime: expected realtime({ authorizer: { bundle } })',
		])
	})
})

describe('budget', () => {
	const problems = (change: Partial<BudgetDeclaration>) =>
		infraProblems({
			...ACME,
			budget: {
				...budget({
					monthlyLimitUsd: 80,
				}),
				...change,
			},
		}).filter((problem) => problem.startsWith('budget'))

	it('takes the limit alone', () => {
		expect(problems({})).toEqual([])
		expect(
			infraProblems({
				...ACME,
				budget: {} as BudgetDeclaration,
			}),
		).toContain('budget: expected budget({ monthlyLimitUsd })')
	})

	it('says what is wrong before AWS would', () => {
		expect(
			problems({
				alertAtPercent: [
					1,
					2,
					3,
					4,
					5,
					6,
				],
				anomaly: {
					minimumUsd: 0,
					percentAboveAverage: 50,
				},
				dailyReport: {
					hour: 24,
					timeZone: 'Sao_Paulo',
					topServices: 0,
				},
				monthlyLimitUsd: 0,
			}).map((problem) => problem.split(':')[0]),
		).toEqual([
			'budget.monthlyLimitUsd',
			'budget.dailyReport.hour',
			'budget.dailyReport.topServices',
			'budget.dailyReport.timeZone',
			'budget.alertAtPercent',
			'budget.anomaly',
		])
	})
})
