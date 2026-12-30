import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { ACME, ACME_FUNCTIONS, ACME_HOST } from './__fixtures__/declaration.js'
import {
	mockPulumi,
	ofApps,
	ofType,
	type Registered,
	resolvedValue,
	settle,
} from './__fixtures__/mocks.js'
import {
	type ApiFunction,
	gainingFunctions,
	parseApiFunctions,
	withNewFunctions,
} from './api-functions.js'
import {
	API_FUNCTION_PLACEHOLDER,
	requireEnvironmentFits,
} from './api-functions-program.js'
import { apiFunctionsTargets } from './automation.js'
import {
	type CommandContext,
	deployApiCommand,
	previousCommand,
	type StageStackOutputs,
	upCommand,
} from './commands.js'
import { infraProblems, workers } from './declaration.js'
import { deployPolicy } from './policies.js'
import { stageProgram } from './stage-program.js'

const EVENT: ApiFunction = {
	name: 'console-event',
	routeKeys: [
		'ANY /api/v1/console/events',
		'ANY /api/v1/console/events/{proxy+}',
	],
}
const SHARED: ApiFunction = {
	name: 'shared',
	routeKeys: [
		'$default',
	],
}
const TERM: ApiFunction = {
	name: 'console-term',
	routeKeys: [
		'ANY /api/v1/console/terms',
	],
}

const LAMBDA = 'aws:lambda/function:Function'
const ROUTE = 'aws:apigatewayv2/route:Route'

async function deploy(functions?: readonly ApiFunction[]): Promise<{
	outputs: Awaited<ReturnType<ReturnType<typeof stageProgram>>>
	registered: Registered[]
}> {
	const registered = mockPulumi('dev')
	const outputs = await stageProgram(ACME_FUNCTIONS, 'dev', {
		apiFunctions: functions,
		apiImage: 'abc123',
	})()

	await resolvedValue(outputs.apiUrl)
	await settle(registered)

	return {
		outputs,
		registered,
	}
}

describe('an API as functions: the plan', () => {
	it('refuses a file that is not a plan', () => {
		expect(
			parseApiFunctions(
				JSON.stringify({
					functions: [
						EVENT,
					],
				}),
			),
		).toEqual([
			EVENT,
		])
		expect(() => parseApiFunctions('{}')).toThrow('plan.json')
		expect(() =>
			parseApiFunctions(
				JSON.stringify({
					functions: [
						{
							...EVENT,
							name: '../x',
						},
					],
				}),
			),
		).toThrow('plan.json')
	})

	it('adds the new functions with no route, and keeps the ones that leave answering', () => {
		expect(
			withNewFunctions(
				[
					EVENT,
				],
				[
					SHARED,
					{
						...EVENT,
						routeKeys: [],
					},
				],
			),
		).toEqual([
			EVENT,
			{
				...SHARED,
				routeKeys: [],
			},
		])
	})

	it('finds the functions that gain a route', () => {
		expect([
			...gainingFunctions(
				[
					EVENT,
					SHARED,
				],
				[
					{
						...EVENT,
						routeKeys: EVENT.routeKeys.slice(1),
					},
					SHARED,
					TERM,
				],
			),
		]).toEqual([
			'console-term',
		])
	})
})

describe('an API as functions: the declaration', () => {
	it('asks for the workers, whose grants deploy the Lambdas', () => {
		expect(infraProblems(ACME_FUNCTIONS)).toEqual([])
		expect(
			infraProblems({
				...ACME_FUNCTIONS,
				workers: undefined,
			}),
		).toEqual([
			expect.stringContaining("api.runtime: 'serverless'"),
		])
	})

	it("refuses memory Lambda doesn't take", () => {
		expect(
			infraProblems({
				...ACME_FUNCTIONS,
				api: {
					...ACME_FUNCTIONS.api,
					memory: 64,
				},
			}),
		).toEqual([
			expect.stringContaining('api.memory'),
		])
	})
})

describe('an API as functions: the stage', {
	timeout: 60_000,
}, () => {
	it('is one Lambda per group behind API Gateway, with no service, VPC Link or Cloud Map', async () => {
		const { outputs, registered } = await deploy([
			EVENT,
			SHARED,
		])

		expect(
			ofApps(registered, LAMBDA).map(({ inputs }) => ({
				handler: inputs.handler,
				memory: inputs.memorySize,
				name: inputs.name,
				timeout: inputs.timeout,
			})),
		).toEqual([
			{
				handler: 'index.handler',
				memory: 1024,
				name: 'dev-acme-api-console-event-fn',
				timeout: 29,
			},
			{
				handler: 'index.handler',
				memory: 1024,
				name: 'dev-acme-api-shared-fn',
				timeout: 29,
			},
		])
		expect(
			ofType(registered, ROUTE)
				.map(({ inputs }) => `${inputs.routeKey} → ${inputs.target}`)
				.sort(),
		).toEqual([
			'$default → integrations/dev-acme-api-functions-shared-id',
			'ANY /api/v1/console/events → integrations/dev-acme-api-functions-console-event-id',
			'ANY /api/v1/console/events/{proxy+} → integrations/dev-acme-api-functions-console-event-id',
		])

		for (const type of [
			'aws:ecs/service:Service',
			'aws:apigatewayv2/vpcLink:VpcLink',
			'aws:servicediscovery/service:Service',
			'aws:appautoscaling/target:Target',
		]) {
			expect(ofType(registered, type), type).toEqual([])
		}

		expect(outputs.apiRuntime).toBe('serverless')
		expect(outputs.apiFunctions).toEqual([
			EVENT,
			SHARED,
		])
		expect(outputs.apiService).toBeUndefined()
	})

	it('keeps the migration a Fargate task', async () => {
		const { registered } = await deploy([
			SHARED,
		])

		expect(
			ofType(registered, 'aws:ecs/taskDefinition:TaskDefinition').map(
				({ inputs }) => [
					inputs.family,
					inputs.requiresCompatibilities,
				],
			),
		).toEqual([
			[
				'dev-acme-migration',
				[
					'FARGATE',
				],
			],
		])
	})

	it('calls each function every minute, and never twice for one minute', async () => {
		const { registered } = await deploy([
			EVENT,
			SHARED,
		])
		const schedules = ofApps(registered, 'aws:scheduler/schedule:Schedule')

		expect(schedules.map(({ inputs }) => inputs.name)).toEqual([
			'dev-acme-api-console-event-sch',
			'dev-acme-api-shared-sch',
		])
		expect(schedules[0]?.inputs).toMatchObject({
			scheduleExpression: 'rate(1 minute)',
			target: {
				input: '{"source":"turystack.warmup"}',
				retryPolicy: {
					maximumRetryAttempts: 0,
				},
			},
		})
	})

	it('gives a function what the container is given, and Postgres open to it', async () => {
		const { registered } = await deploy([
			SHARED,
		])
		const [lambda] = ofApps(registered, LAMBDA)
		const environment = JSON.stringify(lambda?.inputs.environment)

		// Lambda names the region itself, and refuses a function that does.
		expect(environment).not.toContain('AWS_REGION')

		for (const key of [
			'ACCESS_SECRET',
			'DATABASE_URL',
			'PORT',
			'STAGE',
		]) {
			expect(environment).toContain(`"${key}"`)
		}

		const database = ofType(
			registered,
			'aws:ec2/securityGroup:SecurityGroup',
		).find(({ inputs }) => inputs.name === 'dev-acme-database')

		expect(JSON.stringify(lambda?.inputs.vpcConfig)).toContain(
			'dev-acme-api-id',
		)
		expect(JSON.stringify(database?.inputs.ingress)).toContain(
			'dev-acme-api-id',
		)
		expect(API_FUNCTION_PLACEHOLDER).toContain('503')
	})

	it('names a route by its key, so one that changes function is updated in place', async () => {
		const [before] = ofType(
			(
				await deploy([
					TERM,
				])
			).registered,
			ROUTE,
		)
		const [after] = ofType(
			(
				await deploy([
					{
						...TERM,
						name: 'console-legal',
					},
				])
			).registered,
			ROUTE,
		)

		expect(after?.name).toBe(before?.name)
		expect(after?.inputs.target).not.toBe(before?.inputs.target)
	})

	it('refuses variables Lambda would refuse, the largest named', () => {
		expect(() =>
			requireEnvironmentFits({
				GOOGLE_PLAY_PRIVATE_KEY: 'x'.repeat(4096),
				PORT: '3000',
			}),
		).toThrow('GOOGLE_PLAY_PRIVATE_KEY 4119')
		expect(
			requireEnvironmentFits({
				PORT: '3000',
			}),
		).toEqual({
			PORT: '3000',
		})
	})

	it("passes the API's role to Lambda only in a stage with functions", () => {
		const passed = (apiFunctions: boolean) =>
			JSON.stringify(
				deployPolicy({
					account: '123456789012',
					apiFunctions,
					hostNames: [],
					project: 'acme',
					region: 'us-east-1',
					secretsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/1',
					stage: 'dev',
				}).Statement.find(({ Sid }) => Sid === 'StagePassRoleToFunctions'),
			)

		expect(passed(true)).toContain('dev-acme-api-task')
		expect(passed(false)).not.toContain('dev-acme-api-task')
	})

	it('limits the update of a deploy to the functions and the routes', () => {
		expect(apiFunctionsTargets('dev', 'acme')).toEqual([
			'urn:pulumi:dev::acme::**::dev-acme-api-functions-**',
			'urn:pulumi:dev::acme::aws:apigatewayv2/route:*::dev-acme-api',
		])
	})

	it('answers through the alias, so new code or variables reach nobody by themselves', async () => {
		const { registered } = await deploy([
			SHARED,
		])
		const [alias] = ofApps(registered, 'aws:lambda/alias:Alias')
		const [permission] = ofApps(registered, 'aws:lambda/permission:Permission')

		expect(alias?.inputs.name).toBe('live')
		expect(permission?.inputs.qualifier).toBe('live')
		expect(ofApps(registered, LAMBDA)[0]?.inputs.publish).toBe(true)
	})

	it('shares with the containers what a change of runtime cannot replace', async () => {
		const functions = await deploy([
			SHARED,
		])
		const registered = mockPulumi('dev')
		const outputs = await stageProgram(ACME, 'dev', {
			apiImage: 'abc123',
		})()

		await resolvedValue(outputs.apiUrl)
		await settle(registered)

		const kept = (entries: Registered[]) => ({
			group: ofType(entries, 'aws:ec2/securityGroup:SecurityGroup').find(
				({ inputs }) => inputs.name === 'dev-acme-api',
			)?.inputs.description,
			route: ofType(entries, ROUTE).find(
				({ inputs }) => inputs.routeKey === '$default',
			)?.name,
		})

		expect(kept(functions.registered)).toEqual(kept(registered))
	})
})

describe('an API as functions: the deploy', () => {
	/** What a deploy did, in order, over an artifact with these functions. */
	function fake(options: {
		artifact: ApiFunction[]
		current?: ApiFunction[]
		failing?: string
		runtime?: StageStackOutputs['apiRuntime']
	}) {
		const did: string[] = []
		let outputs: StageStackOutputs = {
			apiFunctions: options.current,
			apiRuntime: options.runtime ?? 'serverless',
			apiUrl: 'https://api.example',
		}
		const context: CommandContext = {
			declaration: {
				...ACME_FUNCTIONS,
				blueprint: undefined,
				secrets: [],
			},
			engine: {
				drift: async () => false,
				outputs: async () => outputs,
				preview: async () => ({
					changes: false,
					summary: '',
				}),
				up: async (_stage, image, { functions, functionsOnly } = {}) => {
					did.push(
						`up ${image}${functionsOnly ? ' functions only' : ''}: ${functions
							?.map(({ name, routeKeys }) => `${name} ${routeKeys.length}`)
							.join(', ')}`,
					)
					outputs = {
						...outputs,
						apiFunctions: functions && [
							...functions,
						],
					}

					return outputs
				},
			},
			fetch: (async (url: string) => {
				did.push(`GET ${url}`)

				return new Response('', {
					status: 200,
				})
			}) as unknown as typeof fetch,
			log: () => {},
			shell: {
				run: async (command) => {
					const text = command.join(' ')
					const name = /--function-name (\S+)/.exec(text)?.[1]

					if (text.includes('ssm get-parameters')) {
						return JSON.stringify([
							'/sst/bootstrap',
						])
					}

					if (command[0] === 'tar') {
						const directory = command.at(-1) as string

						await mkdir(directory, {
							recursive: true,
						})
						await writeFile(
							join(directory, 'plan.json'),
							JSON.stringify({
								functions: options.artifact,
							}),
						)
					} else if (text.includes('s3 cp')) {
						did.push(`download ${/[^/]+\/[^/ ]+\.tar\.gz/.exec(text)?.[0]}`)
					} else if (text.includes('publish-version')) {
						return '7\n'
					} else if (text.includes('get-alias')) {
						return '6\n'
					} else if (text.includes('list-versions')) {
						return '$LATEST\t5\t6\t7\n'
					} else if (text.includes('delete-function')) {
						did.push(`remove ${name} ${command.at(-1)}`)
					} else if (text.includes('update-alias')) {
						did.push(`live ${name}`)
					} else if (text.includes('lambda invoke')) {
						did.push(`start ${name}`)

						return name === options.failing ? 'Unhandled\n' : 'None\n'
					}

					return '123456789012'
				},
			},
			sleep: async () => {},
		}

		return {
			context,
			did,
		}
	}

	it('up creates the new functions and leaves every route where it is', async () => {
		const { context, did } = fake({
			artifact: [
				EVENT,
				SHARED,
			],
			current: [
				SHARED,
				TERM,
			],
		})

		await upCommand(context, 'dev', 'abc')

		expect(did).toEqual([
			'download abc/api-functions.tar.gz',
			'up abc: shared 1, console-term 1, console-event 0',
		])
		await expect(upCommand(context, 'dev', undefined)).rejects.toThrow(
			'--image',
		)
	})

	const deployed = (options: Parameters<typeof fake>[0]) => {
		const { context, did } = fake(options)

		return deployApiCommand(context, 'dev', 'abc').then(
			() => did,
			(error: Error) => [
				...did,
				error.message,
			],
		)
	}

	it('starts every new version, then the functions that gain a route, the routes, and the others', async () => {
		const did = await deployed({
			artifact: [
				SHARED,
				TERM,
			],
			current: [
				EVENT,
				SHARED,
			],
		})

		expect(did.filter((line) => !line.startsWith('remove'))).toEqual([
			'download abc/api-functions.tar.gz',
			'up abc functions only: console-event 2, shared 1, console-term 0',
			'start dev-acme-api-shared-fn',
			'start dev-acme-api-console-term-fn',
			'live dev-acme-api-console-term-fn',
			'up abc functions only: shared 1, console-term 1',
			'live dev-acme-api-shared-fn',
			'GET https://api.example/health',
		])
	})

	it('keeps the version before the live one, and none older', async () => {
		const did = await deployed({
			artifact: [
				SHARED,
			],
			current: [
				SHARED,
			],
		})

		expect(did.filter((line) => line.startsWith('remove'))).toEqual([
			'remove dev-acme-api-shared-fn 5',
		])
	})

	it('updates the routes even when the outputs say they are the same', async () => {
		const did = await deployed({
			artifact: [
				SHARED,
			],
			current: [
				SHARED,
			],
		})

		expect(did.filter((line) => line.startsWith('up'))).toHaveLength(1)
	})

	it('changes nothing live when a function does not start', async () => {
		const did = await deployed({
			artifact: [
				EVENT,
				SHARED,
			],
			current: [
				EVENT,
				SHARED,
			],
			failing: 'dev-acme-api-console-event-fn',
		})

		expect(did.at(-1)).toContain('did not start on abc')
		expect(did.filter((line) => /^(?:live|up)/.test(line))).toEqual([])
	})

	it('refuses to cross a change of runtime, a rollback before anything moves', async () => {
		expect(
			(
				await deployed({
					artifact: [
						SHARED,
					],
					runtime: 'fargate',
				})
			).at(-1),
		).toContain('up --image abc first')

		const { context } = fake({
			artifact: [
				SHARED,
			],
		})

		context.shell.run = async (command) =>
			command.join(' ').includes('deployments/')
				? JSON.stringify({
						deployments: [
							{
								at: '1',
								sha: 'containers',
							},
							{
								apiFunctions: true,
								at: '2',
								sha: 'functions',
							},
						],
					})
				: '123456789012'

		await expect(previousCommand(context, 'dev')).rejects.toThrow('fix forward')
	})

	it('leaves the other runtimes as they were', () => {
		expect(infraProblems(ACME)).toEqual([])
		expect(infraProblems(ACME_HOST)).toEqual([])
		expect(
			infraProblems({
				...ACME,
				workers: workers({
					app: 'workers',
				}),
			}),
		).toEqual([])
	})
})
