import { afterEach, describe, expect, it } from 'vitest'

import {
	clearInfraArchitecture,
	describeArchitecture,
	describeInfraArchitecture,
	infraArchitectureOf,
} from './architecture.js'
import {
	amplify,
	defineInfra,
	email,
	type InfraDeclaration,
	network,
	postgres,
	realtime,
	redis,
	service,
	site,
	workers,
} from './declaration.js'

const SENTINEL = 'sentinel-value-from-the-environment-7f3a'

function declaration(): InfraDeclaration {
	return {
		api: service({
			app: 'api',
			migrate: 'pnpm -w run database:migrate',
		}),
		blueprint: amplify({
			app: 'blueprint',
		}),
		cache: redis(),
		database: postgres(),
		domain: {
			zone: 'acme.com',
		},
		email: email({
			identity: 'acme.com',
		}),
		network: network(),
		project: 'acme',
		region: 'us-east-1',
		releaseApprovers: [
			'someone',
		],
		repository: 'acme/acme',
		secrets: [
			'TEST_API_KEY',
			'ACCESS_SECRET',
		],
		sites: {
			auth: site({
				app: 'auth',
				signIn: true,
			}),
			console: site({
				app: 'console',
			}),
		},
		workers: workers({
			app: 'workers',
		}),
	}
}

afterEach(() => {
	clearInfraArchitecture()
	delete process.env.ACCESS_SECRET
})

describe('defineInfra records the declaration', () => {
	it('returns the same declaration and records it on globalThis', () => {
		const declared = declaration()

		expect(defineInfra(declared)).toBe(declared)

		const registry = (globalThis as Record<symbol, unknown>)[
			Symbol.for('@turystack/infra:architecture')
		] as {
			declaration?: InfraDeclaration
		}

		expect(registry.declaration?.project).toBe('acme')
		expect(registry.declaration).not.toBe(declared)
	})

	it('describes nothing before a declaration, and the last one after two', () => {
		expect(describeArchitecture()).toEqual([])

		defineInfra({
			...declaration(),
			project: 'first',
		})
		defineInfra(declaration())

		expect(describeArchitecture()[0]?.meta?.project).toBe('acme')
	})
})

describe('describeArchitecture', () => {
	it('lists every declared resource, sorted, with each stage resolved', () => {
		defineInfra(declaration())

		const [section] = describeInfraArchitecture()

		expect(section).toMatchObject({
			section: 'infra',
			source: '@turystack/infra',
			version: 1,
		})
		expect(section?.items.map((item) => item.id)).toEqual([
			'api',
			'blueprint',
			'cache',
			'database',
			'email',
			'network',
			'site:auth',
			'site:console',
			'workers',
		])

		const api = section?.items.find((item) => item.id === 'api')

		expect(api).toMatchObject({
			app: 'api',
			kind: 'service',
			stages: {
				dev: {
					count: {
						maximum: 1,
						minimum: 1,
					},
					host: 'dev-api.acme.com',
					service: 'dev-acme-api',
				},
				prd: {
					count: {
						cpuTarget: 60,
						maximum: 6,
						minimum: 2,
					},
					host: 'api.acme.com',
					logRetentionDays: 30,
				},
			},
		})

		const database = section?.items.find((item) => item.id === 'database')

		expect(database?.stages).toMatchObject({
			prd: {
				instanceClass: 'db.t4g.medium',
				multipleAvailabilityZones: true,
			},
			stg: {
				instanceClass: 'db.t4g.micro',
			},
		})
		expect(
			section?.items.find((item) => item.id === 'site:auth')?.stages,
		).toMatchObject({
			dev: {
				host: 'dev-auth.acme.com',
				parameter: 'AUTH_APP_URL',
			},
		})
		expect(
			section?.items.find((item) => item.id === 'email')?.stages,
		).toMatchObject({
			dev: {
				identity: 'dev.acme.com',
			},
			prd: {
				identity: 'acme.com',
			},
		})
		expect(section?.meta).toEqual({
			domainZone: 'acme.com',
			project: 'acme',
			region: 'us-east-1',
			secrets: [
				'ACCESS_SECRET',
				'TEST_API_KEY',
			],
			stages: [
				'dev',
				'stg',
				'prd',
			],
		})
	})

	it('describes the realtime API when declared: its name, authorizer and namespaces on each stage', () => {
		const { items } = infraArchitectureOf({
			...declaration(),
			realtime: realtime({
				authorizer: {
					bundle: 'dist/realtime-authorizer.mjs',
				},
			}),
		})

		expect(items.find((item) => item.id === 'realtime')).toEqual({
			id: 'realtime',
			kind: 'realtime',
			stages: {
				dev: {
					api: 'dev-acme-realtime',
					authorizer: 'dev-acme-realtime-authorizer-fn',
					authorizerBundle: 'dist/realtime-authorizer.mjs',
					namespaces: [
						'user',
						'chat',
					],
				},
				prd: {
					api: 'prd-acme-realtime',
					authorizer: 'prd-acme-realtime-authorizer-fn',
					authorizerBundle: 'dist/realtime-authorizer.mjs',
					namespaces: [
						'user',
						'chat',
					],
				},
				stg: {
					api: 'stg-acme-realtime',
					authorizer: 'stg-acme-realtime-authorizer-fn',
					authorizerBundle: 'dist/realtime-authorizer.mjs',
					namespaces: [
						'user',
						'chat',
					],
				},
			},
		})
		expect(
			infraArchitectureOf(declaration()).items.some(
				(item) => item.id === 'realtime',
			),
		).toBe(false)
	})

	it('describes a project with none of the optional pieces: its network alone', () => {
		const { items, meta } = infraArchitectureOf({
			network: network(),
			project: 'acme',
			region: 'us-east-1',
			sites: {},
		} as InfraDeclaration)

		expect(items.map((item) => item.id)).toEqual([
			'network',
		])
		expect(meta).toEqual({
			project: 'acme',
			region: 'us-east-1',
			secrets: [],
			stages: [
				'dev',
				'stg',
				'prd',
			],
		})
	})

	it('leaves out what is off, and has no section when nothing is left', () => {
		const { items } = infraArchitectureOf({
			...declaration(),
			api: {
				...service({
					app: 'api',
					migrate: 'pnpm -w run database:migrate',
				}),
				enabled: false,
			},
			workers: {
				...workers({
					app: 'workers',
				}),
				enabled: false,
			},
		})

		expect(items.map((item) => item.id)).not.toContain('api')
		expect(items.map((item) => item.id)).not.toContain('workers')

		defineInfra({
			project: 'acme',
			region: 'us-east-1',
		} as unknown as InfraDeclaration)

		expect(describeArchitecture()).toEqual([])
	})

	it('names the branch Main deploys from when the project declares one', () => {
		expect(
			infraArchitectureOf({
				...declaration(),
				baseBranch: 'develop',
			}).meta.baseBranch,
		).toBe('develop')
	})

	it('describes only the declared stages', () => {
		const { items, meta } = infraArchitectureOf({
			...declaration(),
			stages: [
				'prd',
			],
		})

		expect(meta.stages).toEqual([
			'prd',
		])
		expect(
			Object.keys(items.find((item) => item.id === 'api')?.stages ?? {}),
		).toEqual([
			'prd',
		])
		// The next declaration without `stages` describes every stage again.
		expect(infraArchitectureOf(declaration()).meta.stages).toEqual([
			'dev',
			'stg',
			'prd',
		])
	})

	it('has no host without a zone', () => {
		const { items } = infraArchitectureOf({
			...declaration(),
			domain: undefined,
		})

		expect(JSON.stringify(items)).not.toContain('"host"')
	})

	it('is plain JSON, carries no environment value and no person', () => {
		process.env.ACCESS_SECRET = SENTINEL
		defineInfra(declaration())

		const sections = describeArchitecture()
		const text = JSON.stringify(sections)

		expect(JSON.parse(text)).toEqual(sections)
		expect(text).not.toContain(SENTINEL)
		expect(text).not.toContain('someone')
		expect(text).not.toContain('acme/acme')
	})

	it('never makes defineInfra throw on a declaration it cannot copy', () => {
		const circular = declaration() as InfraDeclaration & {
			self?: unknown
		}
		circular.self = circular

		expect(defineInfra(circular)).toBe(circular)
	})
})
