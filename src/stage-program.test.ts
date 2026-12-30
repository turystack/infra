import { isCatalogued, type Stage } from '@turystack/nestjs-config/env'
import { describe, expect, it } from 'vitest'

import { ACME, ACME_HOST } from './__fixtures__/declaration.js'
import {
	mockPulumi,
	ofApps,
	ofType,
	type Registered,
	resolvedValue,
	settle,
} from './__fixtures__/mocks.js'
import {
	email,
	type InfraDeclaration,
	network,
	realtime,
	service,
	site,
	storage,
	workers,
} from './declaration.js'
import { HOST_INSTANCE_IGNORED_CHANGES } from './host-program.js'
import { runtimeRoleNames } from './names.js'
import {
	ATTACHABLE_MANAGED_POLICIES,
	permissionsBoundaryArn,
} from './policies.js'
import {
	apiEnvironment,
	REALTIME_AUTHORIZER_IGNORED_CHANGES,
	REALTIME_AUTHORIZER_PLACEHOLDER,
	realtimeAuthorizerKeys,
	realtimeEndpoints,
	stageProgram,
} from './stage-program.js'

async function deploy(
	stage: Stage,
	declaration: InfraDeclaration = ACME,
	options: Partial<Parameters<typeof stageProgram>[2]> = {},
): Promise<{
	outputs: Awaited<ReturnType<ReturnType<typeof stageProgram>>>
	registered: Registered[]
}> {
	const registered = mockPulumi(stage)
	const outputs = await stageProgram(declaration, stage, {
		apiImage: 'abc123',
		apiVariables: [
			'PARTNER_KEY',
		],
		...options,
	})()

	await resolvedValue(outputs.apiUrl)
	await settle(registered)

	return {
		outputs,
		registered,
	}
}

/** How Pulumi's runtime marks a secret value it serialises. */
const PULUMI_SECRET_SIGNATURE = '4dabf18193072939515e22adb298388d'
const PULUMI_SECRET_VALUE = '1b47061264138c4ac30d75fd1eb44270'

/**
 * Each test runs a whole stage program on Pulumi's runtime mocks: a few
 * hundred resources registered and settled, seconds of work on a loaded
 * machine. Vitest's 5 s default made these tests fail by machine load.
 */
const PULUMI_PROGRAM_TIMEOUT_MILLISECONDS = 60_000

const LOAD_BALANCER = /elasticloadbalancing|lb\/|:alb|:elb|globalaccelerator/i

describe('stageProgram', {
	timeout: PULUMI_PROGRAM_TIMEOUT_MILLISECONDS,
}, () => {
	it('names every resource <stage>-<project>-…, stage first', async () => {
		for (const stage of [
			'dev',
			'prd',
		] as const) {
			const { registered } = await deploy(stage)

			expect(
				registered
					.map((entry) => entry.name)
					.filter((name) => !name.startsWith(`${stage}-acme-`)),
			).toEqual([])
			expect(
				ofType(registered, 'aws:ecs/taskDefinition:TaskDefinition').map(
					(entry) => entry.inputs.family,
				),
			).toEqual([
				`${stage}-acme-api`,
				`${stage}-acme-migration`,
			])
		}
	})

	it('keeps a replaced task revision registered, on Fargate and on the host', async () => {
		for (const declaration of [
			ACME,
			ACME_HOST,
		]) {
			const { registered } = await deploy('prd', declaration)
			const definitions = ofType(
				registered,
				'aws:ecs/taskDefinition:TaskDefinition',
			)

			expect(definitions.length).toBeGreaterThan(1)
			expect(
				definitions.filter(
					(definition) => definition.inputs.skipDestroy !== true,
				),
			).toEqual([])
		}
	})

	it('turns Container Insights on only where the declaration asks for it', async () => {
		const settingsOf = async (declaration: InfraDeclaration) => {
			const { registered } = await deploy('dev', declaration)

			return ofType(registered, 'aws:ecs/cluster:Cluster').map(
				(entry) => entry.inputs.settings,
			)
		}

		expect(await settingsOf(ACME)).toEqual([
			[
				{
					name: 'containerInsights',
					value: 'disabled',
				},
			],
		])
		expect(
			await settingsOf({
				...ACME,
				containerInsights: true,
			}),
		).toEqual([
			[
				{
					name: 'containerInsights',
					value: 'enabled',
				},
			],
		])
	})

	it('runs the API without any load balancer: API Gateway, a VPC Link and Cloud Map', async () => {
		const { registered } = await deploy('dev')

		expect(
			registered.filter((entry) => LOAD_BALANCER.test(entry.type)),
		).toEqual([])

		const [service] = ofType(registered, 'aws:ecs/service:Service')
		const [integration] = ofType(
			registered,
			'aws:apigatewayv2/integration:Integration',
		)
		const [discovery] = ofType(
			registered,
			'aws:servicediscovery/service:Service',
		)

		expect(service?.inputs.loadBalancers).toBeUndefined()
		expect(service?.inputs.name).toBe('dev-acme-api')
		expect(service?.inputs.launchType).toBe('FARGATE')
		expect(service?.inputs.networkConfiguration).toMatchObject({
			assignPublicIp: false,
		})
		expect(service?.inputs.serviceRegistries).toMatchObject({
			port: 3000,
		})
		expect(service?.inputs.deploymentMinimumHealthyPercent).toBe(100)
		expect(integration?.inputs).toMatchObject({
			connectionType: 'VPC_LINK',
			integrationType: 'HTTP_PROXY',
		})
		expect(integration?.inputs.integrationUri).toBe(
			`arn:aws:mock:us-east-1:123456789012:aws:servicediscovery/service:Service/${discovery?.name}`,
		)
		expect(discovery?.inputs.dnsConfig).toMatchObject({
			dnsRecords: [
				{
					type: 'SRV',
				},
			],
		})
		expect(ofType(registered, 'aws:apigatewayv2/vpcLink:VpcLink')).toHaveLength(
			1,
		)
	})

	it('lets only the VPC Link reach the API tasks, and only the API reach the database and the cache', async () => {
		const { registered } = await deploy('dev')
		const groups = new Map(
			ofType(registered, 'aws:ec2/securityGroup:SecurityGroup').map((entry) => [
				entry.inputs.name,
				entry.inputs.ingress as {
					fromPort: number
					securityGroups: string[]
				}[],
			]),
		)

		expect(groups.get('dev-acme-vpc-link')).toEqual([])
		expect(groups.get('dev-acme-api')).toEqual([
			expect.objectContaining({
				fromPort: 3000,
				securityGroups: [
					'dev-acme-vpc-link-id',
				],
			}),
		])
		expect(groups.get('dev-acme-database')?.[0]?.securityGroups).toEqual([
			'dev-acme-api-id',
		])
		expect(groups.get('dev-acme-cache')?.[0]?.securityGroups).toEqual([
			'dev-acme-api-id',
		])

		for (const ingress of groups.values()) {
			for (const rule of ingress) {
				expect(rule).not.toHaveProperty('cidrBlocks')
			}
		}
	})

	it('writes every value an app reads under /<stage>/<project>/, catalogued, the connection strings encrypted', async () => {
		const { registered } = await deploy('dev')
		const parameters = Object.fromEntries(
			ofType(registered, 'aws:ssm/parameter:Parameter').map((entry) => [
				String(entry.inputs.name),
				entry.inputs,
			]),
		)

		expect(Object.keys(parameters).sort()).toEqual([
			'/dev/acme/API_URL',
			'/dev/acme/AUTH_APP_URL',
			'/dev/acme/BACKOFFICE_ORIGIN',
			'/dev/acme/BLUEPRINT_URL',
			'/dev/acme/CONSOLE_ORIGIN',
			'/dev/acme/CUSTOMER_ORIGIN',
			'/dev/acme/DATABASE_URL',
			'/dev/acme/EGRESS_IPS',
			'/dev/acme/NODE_ENV',
			'/dev/acme/REDIS_URL',
			'/dev/acme/STAGE',
		])

		for (const name of Object.keys(parameters)) {
			expect(isCatalogued(name.split('/').at(-1) ?? ''), name).toBe(true)
		}

		// The password is a Pulumi secret, so the whole URL is one: the state
		// holds it encrypted, never as plain text.
		expect(parameters['/dev/acme/DATABASE_URL']).toMatchObject({
			type: 'SecureString',
			value: {
				[PULUMI_SECRET_SIGNATURE]: PULUMI_SECRET_VALUE,
				value:
					'postgresql://turystack:generated-password@dev-acme-database.rds.amazonaws.com:5432/acme',
			},
		})
		expect(parameters['/dev/acme/REDIS_URL']).toMatchObject({
			type: 'SecureString',
			value: {
				[PULUMI_SECRET_SIGNATURE]: PULUMI_SECRET_VALUE,
				value: 'rediss://dev-acme-cache.cache.amazonaws.com:6379',
			},
		})
		expect(parameters['/dev/acme/API_URL']?.type).toBe('String')
		expect(parameters['/dev/acme/EGRESS_IPS']?.value).toMatchObject({
			value: '203.0.113.1',
		})
	})

	it('hands the API every key it reads from SSM, the plain ones in the task definition', async () => {
		const { registered } = await deploy('dev')
		const [definition] = ofType(
			registered,
			'aws:ecs/taskDefinition:TaskDefinition',
		)
		const [container] = JSON.parse(
			String(definition?.inputs.containerDefinitions),
		) as {
			environment: {
				name: string
				value: string
			}[]
			image: string
			secrets: {
				name: string
				valueFrom: string
			}[]
		}[]

		expect(container?.image).toBe(
			'123456789012.dkr.ecr.us-east-1.amazonaws.com/acme-api:abc123',
		)
		expect(container?.secrets.map((secret) => secret.name)).toEqual([
			'ACCESS_SECRET',
			'AUTH_APP_URL',
			'BACKOFFICE_ORIGIN',
			'CONSOLE_ORIGIN',
			'CUSTOMER_ORIGIN',
			'DATABASE_URL',
			'PARTNER_KEY',
			'REDIS_URL',
			'TEST_API_KEY',
			'TEST_EMAIL_DOMAIN',
		])

		for (const secret of container?.secrets ?? []) {
			expect(secret.valueFrom).toBe(
				`arn:aws:ssm:us-east-1:123456789012:parameter/dev/acme/${secret.name}`,
			)
		}

		expect(container?.environment).toEqual([
			{
				name: 'LOG_LEVEL',
				value: 'info',
			},
			{
				name: 'NODE_ENV',
				value: 'production',
			},
			{
				name: 'PORT',
				value: '3000',
			},
			{
				name: 'SHUTDOWN_TIMEOUT_MILLISECONDS',
				value: '25000',
			},
			{
				name: 'STAGE',
				value: 'dev',
			},
			{
				name: 'AWS_REGION',
				value: 'us-east-1',
			},
		])
	})

	it.each([
		{
			declaration: ACME,
			runtime: 'fargate' as const,
		},
		{
			declaration: ACME_HOST,
			runtime: 'host' as const,
		},
	])(
		'names the region to the API and to the migrations on $runtime',
		async ({ declaration, runtime }) => {
			const { registered } = await deploy('prd', {
				...declaration,
				api: service({
					app: 'api',
					migrate: {
						dynamodb: {
							command: 'pnpm database:migrate:dynamodb',
							tables: [
								'idempotent-requests',
							],
						},
						postgres: 'pnpm database:migrate:postgres',
					},
					runtime,
				}),
			})
			const region = {
				name: 'AWS_REGION',
				value: declaration.region,
			}
			const regions = ofType(
				registered,
				'aws:ecs/taskDefinition:TaskDefinition',
			).map((definition) => {
				const [container] = JSON.parse(
					String(definition.inputs.containerDefinitions),
				) as {
					environment: {
						name: string
					}[]
				}[]

				return [
					definition.inputs.family,
					container?.environment.filter(({ name }) => name === 'AWS_REGION'),
				]
			})

			expect(Object.fromEntries(regions)).toMatchObject({
				'prd-acme-api': [
					region,
				],
				'prd-acme-migration': [
					region,
				],
				'prd-acme-migration-dynamodb': [
					region,
				],
			})
		},
	)

	it('stops a task only after its drain: a health check on /health, and a stop timeout past the deregistration and the shutdown', async () => {
		const { registered } = await deploy('dev')
		const definitions = ofType(
			registered,
			'aws:ecs/taskDefinition:TaskDefinition',
		)
		const containerOf = (family: string) =>
			(
				JSON.parse(
					String(
						definitions.find((entry) => entry.inputs.family === family)?.inputs
							.containerDefinitions,
					),
				) as Record<string, unknown>[]
			)[0]
		const api = containerOf('dev-acme-api')
		const migration = containerOf('dev-acme-migration')

		// 15 s out of Cloud Map, 25 s of drain, 5 s of margin.
		expect(api?.stopTimeout).toBe(45)
		expect(api?.healthCheck).toMatchObject({
			command: [
				'CMD-SHELL',
				expect.stringContaining("fetch('http://localhost:3000/health')"),
			],
		})
		expect(migration?.healthCheck).toBeUndefined()
		expect(migration?.stopTimeout).toBeUndefined()
	})

	it('gives the API task and the workers only what their code reaches in the stage', async () => {
		const { registered } = await deploy('dev')
		const policies = ofType(registered, 'aws:iam/rolePolicy:RolePolicy')
		const task = policies.find((entry) => entry.name === 'dev-acme-api-task')
		const document = JSON.parse(String(task?.inputs.policy)) as {
			Statement: {
				Action: string[]
				Effect: string
				Resource: string | string[]
				Sid: string
			}[]
		}

		expect(document.Statement.map((statement) => statement.Sid)).toEqual([
			'StageBus',
			'StageTables',
			'StageBuckets',
			'StageObjects',
			'NoSiteBuckets',
			'NoDatabaseBackupBucket',
			'StageParameters',
			'NoHostSecrets',
			'NoRecursiveParameters',
			'SecureParameters',
		])
		expect(JSON.stringify(document)).not.toMatch(/"Resource":"\*"/u)
	})

	it("creates every role with the stage's permissions boundary, the only roles the deploy role may pass", async () => {
		const { registered } = await deploy('stg', {
			...ACME,
			workers: workers({
				app: 'workers',
			}),
		})
		const roles = ofType(registered, 'aws:iam/role:Role')

		const { host, hostExecution, hostSnapshots, ...withoutHost } =
			runtimeRoleNames('stg', 'acme')

		expect(roles.map((role) => role.inputs.name).sort()).toEqual(
			Object.values(withoutHost).sort(),
		)
		expect(roles.map((role) => role.inputs.name)).not.toContain(host)
		expect(roles.map((role) => role.inputs.name)).not.toContain(hostExecution)
		expect(roles.map((role) => role.inputs.name)).not.toContain(hostSnapshots)

		for (const role of roles) {
			expect(role.inputs.permissionsBoundary, role.name).toBe(
				permissionsBoundaryArn({
					account: '123456789012',
					project: 'acme',
					stage: 'stg',
				}),
			)
		}

		expect(
			ofType(
				registered,
				'aws:iam/rolePolicyAttachment:RolePolicyAttachment',
			).map((attachment) => attachment.inputs.policyArn),
		).toEqual(ATTACHABLE_MANAGED_POLICIES)
	})

	it('runs the migration with the same image and the declared command', async () => {
		const { registered } = await deploy('dev')
		const migration = ofType(
			registered,
			'aws:ecs/taskDefinition:TaskDefinition',
		).find((entry) => entry.inputs.family === 'dev-acme-migration')
		const [container] = JSON.parse(
			String(migration?.inputs.containerDefinitions),
		) as {
			command: string[]
			image: string
			portMappings: unknown[]
		}[]

		expect(container?.command).toEqual([
			'sh',
			'-c',
			'pnpm database:migrate',
		])
		expect(container?.image).toContain('acme-api:abc123')
		expect(container?.portMappings).toEqual([])
	})

	it('seeds in a task of its own with the same image, only when the API declares it', async () => {
		const familiesOf = (
			registered: Awaited<ReturnType<typeof deploy>>['registered'],
		) =>
			ofType(registered, 'aws:ecs/taskDefinition:TaskDefinition').map(
				(entry) => entry.inputs.family,
			)
		const { outputs, registered } = await deploy('dev', {
			...ACME,
			api: service({
				app: 'api',
				migrate: 'pnpm database:migrate',
				seed: 'pnpm database:seed',
			}),
		})
		const seed = ofType(
			registered,
			'aws:ecs/taskDefinition:TaskDefinition',
		).find((entry) => entry.inputs.family === 'dev-acme-seed')
		const [container] = JSON.parse(
			String(seed?.inputs.containerDefinitions),
		) as {
			command: string[]
			image: string
			logConfiguration: {
				options: Record<string, string>
			}
		}[]

		expect(container?.command).toEqual([
			'sh',
			'-c',
			'pnpm database:seed',
		])
		expect(container?.image).toContain('acme-api:abc123')
		expect(container?.logConfiguration.options['awslogs-stream-prefix']).toBe(
			'seed',
		)
		expect(await resolvedValue(outputs.seedTaskFamily)).toBe('dev-acme-seed')

		const without = await deploy('dev')

		expect(familiesOf(without.registered)).not.toContain('dev-acme-seed')
		expect(without.outputs.seedTaskFamily).toBeUndefined()
	})

	it('syncs the DynamoDB tables in a task of its own, whose role alone creates them and no other', async () => {
		const { outputs, registered } = await deploy('dev', {
			...ACME,
			api: service({
				app: 'api',
				migrate: {
					dynamodb: {
						command: 'pnpm database:migrate:dynamodb',
						tables: [
							'idempotent-requests',
						],
					},
					postgres: 'pnpm database:migrate:postgres',
				},
			}),
		})
		const taskOf = (family: string) => {
			const definition = ofType(
				registered,
				'aws:ecs/taskDefinition:TaskDefinition',
			).find((entry) => entry.inputs.family === family)
			const [container] = JSON.parse(
				String(definition?.inputs.containerDefinitions),
			) as {
				command: string[]
				environment: {
					name: string
					value: string
				}[]
				secrets: unknown[]
			}[]

			return {
				command: container?.command[2],
				environment: container?.environment,
				role: definition?.inputs.taskRoleArn,
				secrets: container?.secrets,
			}
		}
		const sync = taskOf('dev-acme-migration-dynamodb')
		const role = ofType(registered, 'aws:iam/role:Role').find(
			(entry) => entry.name === 'dev-acme-api-migration-dynamodb',
		)
		const policy = ofType(registered, 'aws:iam/rolePolicy:RolePolicy').find(
			(entry) => entry.name === 'dev-acme-api-migration-dynamodb',
		)

		expect(taskOf('dev-acme-migration').command).toBe(
			'pnpm database:migrate:postgres',
		)
		expect(sync.command).toBe('pnpm database:migrate:dynamodb')
		expect(sync.secrets).toEqual([])
		expect(sync.environment).toEqual(
			expect.arrayContaining([
				{
					name: 'AWS_REGION',
					value: 'us-east-1',
				},
				{
					name: 'STAGE',
					value: 'dev',
				},
			]),
		)
		expect(sync.role).not.toBe(taskOf('dev-acme-migration').role)
		expect(role?.inputs.permissionsBoundary).toBe(
			permissionsBoundaryArn({
				account: '123456789012',
				project: 'acme',
				stage: 'dev',
			}),
		)
		expect(JSON.parse(String(policy?.inputs.policy)).Statement[0]).toEqual({
			Action: [
				'dynamodb:CreateTable',
				'dynamodb:DescribeContinuousBackups',
				'dynamodb:DescribeTimeToLive',
				'dynamodb:TagResource',
				'dynamodb:UpdateContinuousBackups',
				'dynamodb:UpdateTable',
				'dynamodb:UpdateTimeToLive',
			],
			Effect: 'Allow',
			Resource: [
				'arn:aws:dynamodb:us-east-1:123456789012:table/dev-acme-idempotent-requests',
			],
			Sid: 'DeclaredTables',
		})
		expect(await resolvedValue(outputs.dynamodbMigrationTaskFamily)).toBe(
			'dev-acme-migration-dynamodb',
		)
	})

	it('serves each SPA from a private bucket behind CloudFront, with the fallback and /config.json', async () => {
		const { outputs, registered } = await deploy('dev')
		const distributions = ofType(
			registered,
			'aws:cloudfront/distribution:Distribution',
		)

		expect(distributions.map((entry) => entry.name)).toEqual([
			'dev-acme-site-auth',
			'dev-acme-site-backoffice',
			'dev-acme-site-console',
			'dev-acme-site-customer',
		])

		for (const distribution of distributions) {
			expect(distribution.inputs.customErrorResponses).toEqual([
				{
					errorCode: 403,
					responseCode: 200,
					responsePagePath: '/index.html',
				},
				{
					errorCode: 404,
					responseCode: 200,
					responsePagePath: '/index.html',
				},
			])
			expect(distribution.inputs.defaultCacheBehavior).toMatchObject({
				viewerProtocolPolicy: 'redirect-to-https',
			})
		}

		for (const block of ofType(
			registered,
			'aws:s3/bucketPublicAccessBlock:BucketPublicAccessBlock',
		)) {
			expect(block.inputs).toMatchObject({
				blockPublicAcls: true,
				blockPublicPolicy: true,
				ignorePublicAcls: true,
				restrictPublicBuckets: true,
			})
		}

		const configs = ofType(registered, 'aws:s3/bucketObjectv2:BucketObjectv2')

		expect(configs).toHaveLength(4)

		for (const config of configs) {
			expect(config.inputs.key).toBe('config.json')
			expect(config.inputs.cacheControl).toBe('no-cache')
			expect(JSON.parse(String(config.inputs.content))).toEqual({
				apiBaseUrl: 'https://dev-acme-api.execute-api.us-east-1.amazonaws.com',
				origins: {
					auth: 'https://dev-acme-site-auth.cloudfront.net',
					backoffice: 'https://dev-acme-site-backoffice.cloudfront.net',
					console: 'https://dev-acme-site-console.cloudfront.net',
					customer: 'https://dev-acme-site-customer.cloudfront.net',
				},
				stage: 'dev',
			})
		}

		expect(await resolvedValue(outputs.sites.console?.bucket)).toMatch(
			/^dev-acme-site-console-[0-9a-f]{6}$/,
		)
	})

	describe('a site on Cloudflare Pages', () => {
		const withConsole = (
			options: Partial<Parameters<typeof site>[0]>,
		): InfraDeclaration => ({
			...ACME,
			domain: {
				zone: 'acme.com',
			},
			sites: {
				console: site({
					app: 'console',
					...options,
				}),
			},
		})
		const records = (registered: Registered[]) =>
			ofType(registered, 'aws:route53/record:Record').filter(
				(entry) => entry.name === 'prd-acme-site-console',
			)

		it('gets a project, its host and the CNAME, and nothing of CloudFront', async () => {
			const { outputs, registered } = await deploy(
				'prd',
				withConsole({
					hosting: 'cloudflare',
				}),
			)

			expect(
				ofType(registered, 'aws:cloudfront/distribution:Distribution'),
			).toEqual([])
			expect(
				ofType(registered, 'cloudflare:index/pagesProject:PagesProject')[0]
					?.inputs,
			).toMatchObject({
				accountId: 'value-of-/prd/acme/CLOUDFLARE_ACCOUNT_ID',
				name: 'prd-acme-site-console',
				productionBranch: 'main',
			})
			expect(
				ofType(registered, 'cloudflare:index/pagesDomain:PagesDomain')[0]
					?.inputs,
			).toMatchObject({
				name: 'console.acme.com',
				projectName: 'prd-acme-site-console',
			})
			expect(records(registered).map((entry) => entry.inputs)).toEqual([
				{
					name: 'console.acme.com',
					records: [
						'prd-acme-site-console.pages.dev',
					],
					ttl: 60,
					type: 'CNAME',
					zoneId: 'Z0123456789',
				},
			])
			expect(await resolvedValue(outputs.sites.console?.url)).toBe(
				'https://console.acme.com',
			)
			expect(outputs.sites.console?.distribution).toBeUndefined()
			expect(await resolvedValue(outputs.sites.console?.pagesProject)).toBe(
				'prd-acme-site-console',
			)
		})

		it.each([
			[
				'cloudflare',
				'cloudfront',
				'CNAME',
			],
			[
				'cloudfront',
				'cloudflare',
				'A',
			],
		] as const)(
			'points at %s with %s ready',
			async (hosting, standby, type) => {
				const { registered } = await deploy(
					'prd',
					withConsole({
						hosting,
						standby,
					}),
				)

				expect(
					ofType(registered, 'aws:cloudfront/distribution:Distribution'),
				).toHaveLength(1)
				expect(
					ofType(registered, 'cloudflare:index/pagesProject:PagesProject'),
				).toHaveLength(1)
				expect(records(registered).map((entry) => entry.inputs.type)).toEqual([
					type,
				])
			},
		)

		it('answers at pages.dev without a domain', async () => {
			const { outputs } = await deploy('prd', {
				...withConsole({
					hosting: 'cloudflare',
				}),
				domain: undefined,
				email: undefined,
			})

			expect(await resolvedValue(outputs.sites.console?.url)).toBe(
				'https://prd-acme-site-console.pages.dev',
			)
		})
	})

	describe('storage()', () => {
		const PUBLIC_PATHS = [
			'organizations/*/partner-logo/*',
			'users/*/user-avatar/*',
		]
		const withStorage = (
			options: Parameters<typeof storage>[0],
		): InfraDeclaration => ({
			...ACME,
			domain: {
				zone: 'acme.com',
			},
			storage: {
				...storage(options),
				publicPaths: PUBLIC_PATHS,
			},
		})
		const named = (registered: Registered[], type: string) =>
			ofType(registered, type).filter(
				(entry) => entry.name === 'prd-acme-storage',
			)

		it('opens the public contexts alone, at static.<zone>, and hands the API the bucket and the address', async () => {
			const { outputs, registered } = await deploy(
				'prd',
				withStorage({
					hosting: 'cloudflare',
				}),
			)
			const bucket = named(registered, 'aws:s3/bucket:Bucket')[0]?.inputs.bucket
			const [policy] = named(registered, 'aws:s3/bucketPolicy:BucketPolicy')
			const { Statement } = JSON.parse(String(policy?.inputs.policy))

			expect(bucket).toMatch(/^prd-acme-storage-[0-9a-f]{6}$/)
			expect(Statement).toHaveLength(1)
			expect(Statement[0]).toMatchObject({
				Action: 's3:GetObject',
				Effect: 'Allow',
				Principal: '*',
			})
			expect(
				Statement[0].Resource.map((resource: string) =>
					resource.split('/').slice(1).join('/'),
				),
			).toEqual(PUBLIC_PATHS)
			expect(
				named(registered, 'aws:route53/record:Record')[0]?.inputs,
			).toMatchObject({
				name: 'static.acme.com',
				records: [
					'prd-acme-storage.pages.dev',
				],
				type: 'CNAME',
			})
			expect(await resolvedValue(outputs.storage?.url)).toBe(
				'https://static.acme.com',
			)
			expect(await resolvedValue(outputs.storage?.pagesProject)).toBe(
				'prd-acme-storage',
			)

			const parameters = Object.fromEntries(
				ofType(registered, 'aws:ssm/parameter:Parameter').map((entry) => [
					entry.inputs.name,
					entry.inputs.value,
				]),
			)

			expect(JSON.stringify(parameters['/prd/acme/BUCKET_NAME'])).toContain(
				bucket,
			)
			expect(JSON.stringify(parameters['/prd/acme/CDN_BASE_URL'])).toContain(
				'https://static.acme.com',
			)

			const api = ofType(
				registered,
				'aws:ecs/taskDefinition:TaskDefinition',
			).find((entry) => entry.inputs.family === 'prd-acme-api')
			const [container] = JSON.parse(String(api?.inputs.containerDefinitions))
			const received = container.secrets.map(
				({ name }: { name: string }) => name,
			)

			expect(received).toEqual(
				expect.arrayContaining([
					'BUCKET_NAME',
					'CDN_BASE_URL',
				]),
			)
		})

		it('takes files from the sites alone, and forgets an upload nobody confirmed', async () => {
			const { registered } = await deploy(
				'prd',
				withStorage({
					hosting: 'cloudflare',
				}),
			)
			const [cors] = named(
				registered,
				'aws:s3/bucketCorsConfiguration:BucketCorsConfiguration',
			)
			const [lifecycle] = named(
				registered,
				'aws:s3/bucketLifecycleConfiguration:BucketLifecycleConfiguration',
			)

			expect(cors?.inputs.corsRules).toMatchObject([
				{
					allowedOrigins: [
						'https://auth.acme.com',
						'https://backoffice.acme.com',
						'https://console.acme.com',
						'https://customer.acme.com',
					],
				},
			])
			expect(lifecycle?.inputs.rules).toMatchObject([
				{
					filter: {
						prefix: 'temp/',
					},
				},
			])
		})

		it('is read by the distribution alone on CloudFront, with every public access blocked', async () => {
			const { registered } = await deploy('prd', withStorage({}))
			const [policy] = named(registered, 'aws:s3/bucketPolicy:BucketPolicy')

			expect(JSON.parse(String(policy?.inputs.policy)).Statement).toMatchObject(
				[
					{
						Principal: {
							Service: 'cloudfront.amazonaws.com',
						},
					},
				],
			)
			expect(
				named(
					registered,
					'aws:s3/bucketPublicAccessBlock:BucketPublicAccessBlock',
				)[0]?.inputs,
			).toMatchObject({
				blockPublicPolicy: true,
				restrictPublicBuckets: true,
			})
			expect(
				ofType(registered, 'cloudflare:index/pagesProject:PagesProject'),
			).toEqual([])
		})

		it.each([
			'cloudflare',
			'cloudfront',
		] as const)(
			"answers at %s's own address without a domain, with no record",
			async (hosting) => {
				const { outputs, registered } = await deploy('prd', {
					...withStorage({
						hosting,
					}),
					domain: undefined,
				})

				expect(await resolvedValue(outputs.storage?.url)).toMatch(
					hosting === 'cloudflare'
						? /^https:\/\/prd-acme-storage\.pages\.dev$/
						: /^https:\/\/(?!static)/,
				)
				expect(named(registered, 'aws:route53/record:Record')).toEqual([])
			},
		)

		it('opens nothing while no context is public', async () => {
			const { registered } = await deploy('prd', {
				...withStorage({
					hosting: 'cloudflare',
				}),
				storage: storage({
					hosting: 'cloudflare',
				}),
			})

			expect(named(registered, 'aws:s3/bucketPolicy:BucketPolicy')).toEqual([])
		})
	})

	it("writes a site's public keys, read from SSM, in its own /config.json only", async () => {
		const { registered } = await deploy('dev', {
			...ACME,
			sites: {
				...ACME.sites,
				console: site({
					app: 'console',
					publicKeys: {
						stripePublishableKey: 'STRIPE_PUBLISHABLE_KEY',
					},
				}),
			},
		})
		const written = ofType(
			registered,
			'aws:s3/bucketObjectv2:BucketObjectv2',
		).map((entry) => [
			entry.name,
			entry.inputs.content,
		])
		const withKey = written.filter(([, content]) =>
			JSON.stringify(content).includes('stripePublishableKey'),
		)

		expect(withKey).toHaveLength(1)
		expect(withKey[0]?.[0]).toBe('dev-acme-site-console-config')
		expect(JSON.stringify(withKey[0]?.[1])).toContain(
			'value-of-/dev/acme/STRIPE_PUBLISHABLE_KEY',
		)
	})

	it('describes groups and snapshots in the characters EC2 and DLM take', async () => {
		const { registered } = await deploy('prd', ACME_HOST)
		const groups = ofType(registered, 'aws:ec2/securityGroup:SecurityGroup')
		const described = groups.flatMap((group) => [
			group.inputs.description,
			...(
				(group.inputs.ingress ?? []) as {
					description?: string
				}[]
			).map((rule) => rule.description ?? ''),
		])
		const policies = ofType(
			registered,
			'aws:dlm/lifecyclePolicy:LifecyclePolicy',
		)

		expect(described.length).toBeGreaterThan(groups.length)

		for (const text of described) {
			expect(text).toMatch(/^[\w .:/()#,@[\]+=&;{}!$*-]*$/)
		}

		expect(policies.length).toBeGreaterThan(0)

		for (const policy of policies) {
			expect(policy.inputs.description).toMatch(/^[\w -]+$/)
		}
	})

	it('leaves out of /config.json a public key SSM does not hold', async () => {
		const { registered } = await deploy(
			'dev',
			{
				...ACME,
				sites: {
					...ACME.sites,
					console: site({
						app: 'console',
						publicKeys: {
							appStoreUrl: 'APP_STORE_URL',
							stripePublishableKey: 'STRIPE_PUBLISHABLE_KEY',
						},
					}),
				},
			},
			{
				sitePublicKeys: new Set([
					'STRIPE_PUBLISHABLE_KEY',
				]),
			},
		)
		const written = JSON.stringify(
			ofType(registered, 'aws:s3/bucketObjectv2:BucketObjectv2').map(
				(entry) => entry.inputs.content,
			),
		)

		expect(written).toContain('stripePublishableKey')
		expect(written).not.toContain('appStoreUrl')
	})

	it("connects the blueprint's branch to the app bootstrap created, never building on its own, its secrets read from SSM", async () => {
		const { outputs, registered } = await deploy('dev')
		const [branch] = ofType(registered, 'aws:amplify/branch:Branch')

		// The app is the shared stack's: a stage creates none.
		expect(ofType(registered, 'aws:amplify/app:App')).toEqual([])
		expect(branch?.inputs).toMatchObject({
			appId: 'value-of-/dev/acme/BLUEPRINT_AMPLIFY_APP_ID',
			branchName: 'main',
			enableAutoBuild: false,
			enablePullRequestPreview: false,
			// A secret in the state, never plain text.
			environmentVariables: {
				[PULUMI_SECRET_SIGNATURE]: PULUMI_SECRET_VALUE,
				value: {
					BLUEPRINT_PASSWORD: 'value-of-/dev/acme/BLUEPRINT_PASSWORD',
					BLUEPRINT_SECRETS: 'BLUEPRINT_PASSWORD BLUEPRINT_SESSION_SECRET',
					BLUEPRINT_SESSION_SECRET:
						'value-of-/dev/acme/BLUEPRINT_SESSION_SECRET',
				},
			},
			framework: 'Next.js - SSR',
			stage: 'DEVELOPMENT',
		})
		expect(await resolvedValue(outputs.blueprintUrl)).toBe(
			'https://main.value-of-/dev/acme/BLUEPRINT_AMPLIFY_APP_ID.amplifyapp.com',
		)
		expect(await resolvedValue(outputs.blueprintBranch)).toBe('main')
		expect(
			ofType(registered, 'aws:amplify/domainAssociation:DomainAssociation'),
		).toEqual([])
	})

	it("serves the blueprint at the stage's host in the zone, and marks prd's branch as production", async () => {
		const { outputs, registered } = await deploy('prd', {
			...ACME,
			domain: {
				zone: 'acme.com',
			},
		})
		const [association] = ofType(
			registered,
			'aws:amplify/domainAssociation:DomainAssociation',
		)

		expect(association?.inputs).toMatchObject({
			appId: 'value-of-/prd/acme/BLUEPRINT_AMPLIFY_APP_ID',
			domainName: 'blueprint.acme.com',
			subDomains: [
				{
					branchName: 'main',
					prefix: '',
				},
			],
		})

		const development = await deploy('dev', {
			...ACME,
			domain: {
				zone: 'acme.com',
			},
		})

		expect(
			ofType(
				development.registered,
				'aws:amplify/domainAssociation:DomainAssociation',
			)[0]?.inputs.domainName,
		).toBe('dev-blueprint.acme.com')
		expect(
			ofType(registered, 'aws:amplify/branch:Branch')[0]?.inputs.stage,
		).toBe('PRODUCTION')
		expect(await resolvedValue(outputs.blueprintUrl)).toBe(
			'https://blueprint.acme.com',
		)
	})

	it('sizes prd apart: a NAT per zone, a multi-AZ database kept from deletion, autoscaling', async () => {
		const development = await deploy('dev')
		const production = await deploy('prd')

		expect(
			ofType(development.registered, 'aws:ec2/natGateway:NatGateway'),
		).toHaveLength(1)
		expect(
			ofType(production.registered, 'aws:ec2/natGateway:NatGateway'),
		).toHaveLength(2)
		expect(
			ofType(production.registered, 'aws:rds/instance:Instance')[0]?.inputs,
		).toMatchObject({
			backupRetentionPeriod: 14,
			deletionProtection: true,
			instanceClass: 'db.t4g.medium',
			multiAz: true,
			storageEncrypted: true,
		})
		expect(
			ofType(development.registered, 'aws:rds/instance:Instance')[0]?.inputs,
		).toMatchObject({
			deletionProtection: false,
			multiAz: false,
		})
		expect(
			ofType(development.registered, 'aws:appautoscaling/target:Target'),
		).toHaveLength(0)
		expect(
			ofType(production.registered, 'aws:appautoscaling/target:Target')[0]
				?.inputs,
		).toMatchObject({
			maxCapacity: 6,
			minCapacity: 2,
		})
	})

	it('gives each endpoint a stage-prefixed host in the zone outside prd, the CloudFront certificates in us-east-1', async () => {
		const declaration: InfraDeclaration = {
			...ACME,
			domain: {
				zone: 'acme.com',
			},
			region: 'sa-east-1',
		}
		const development = await deploy('dev', declaration)
		const production = await deploy('prd', declaration)
		const hosts = (registered: Registered[]) =>
			ofType(registered, 'aws:route53/record:Record')
				.filter((entry) => entry.inputs.type === 'A')
				.map((entry) => entry.inputs.name)
				.sort()

		expect(hosts(development.registered)).toEqual([
			'dev-api.acme.com',
			'dev-auth.acme.com',
			'dev-backoffice.acme.com',
			'dev-console.acme.com',
			'dev-customer.acme.com',
		])
		expect(hosts(production.registered)).toEqual([
			'api.acme.com',
			'auth.acme.com',
			'backoffice.acme.com',
			'console.acme.com',
			'customer.acme.com',
		])
		expect(await resolvedValue(development.outputs.apiUrl)).toBe(
			'https://dev-api.acme.com',
		)

		const certificates = ofType(
			development.registered,
			'aws:acm/certificate:Certificate',
		)

		for (const certificate of certificates) {
			const site = String(certificate.inputs.domainName) !== 'dev-api.acme.com'

			expect(
				certificate.provider ?? '',
				String(certificate.inputs.domainName),
			).toContain(site ? 'dev-acme-aws-us-east-1' : 'dev-acme-aws::')
		}
	})

	it("verifies the stage's sending identity by its Easy DKIM records, and publishes DMARC for its own subdomain only", async () => {
		const declaration: InfraDeclaration = {
			...ACME,
			domain: {
				zone: 'acme.com',
			},
			email: email({
				identity: 'acme.com',
			}),
		}
		const mailRecords = (registered: Registered[]) =>
			ofType(registered, 'aws:route53/record:Record')
				.filter((entry) =>
					[
						'CNAME',
						'TXT',
					].includes(String(entry.inputs.type)),
				)
				.filter(
					(entry) =>
						!String(entry.inputs.name).startsWith('_') ||
						String(entry.inputs.name).startsWith('_dmarc'),
				)
				.filter((entry) => !/-certificate$/u.test(entry.name))
				.map(
					(entry) =>
						`${entry.inputs.type} ${entry.inputs.name} ${JSON.stringify(entry.inputs.records)}`,
				)
				.sort()

		expect(mailRecords((await deploy('stg', declaration)).registered)).toEqual([
			'CNAME token-a._domainkey.stg.acme.com ["token-a.dkim.amazonses.com"]',
			'CNAME token-b._domainkey.stg.acme.com ["token-b.dkim.amazonses.com"]',
			'CNAME token-c._domainkey.stg.acme.com ["token-c.dkim.amazonses.com"]',
			'TXT _dmarc.stg.acme.com ["v=DMARC1; p=reject; adkim=s"]',
		])
		// prd sends from the project's own domain: its DMARC is the organisation's.
		expect(mailRecords((await deploy('prd', declaration)).registered)).toEqual([
			'CNAME token-a._domainkey.acme.com ["token-a.dkim.amazonses.com"]',
			'CNAME token-b._domainkey.acme.com ["token-b.dkim.amazonses.com"]',
			'CNAME token-c._domainkey.acme.com ["token-c.dkim.amazonses.com"]',
		])
	})

	it('writes the workers role and network, and the stage SES configuration, when declared', async () => {
		const { registered } = await deploy('stg', {
			...ACME,
			email: email({
				identity: 'mail.acme.com',
			}),
			workers: workers({
				app: 'workers',
			}),
		})
		const names = ofType(registered, 'aws:ssm/parameter:Parameter').map(
			(entry) => entry.inputs.name,
		)

		expect(names).toEqual(
			expect.arrayContaining([
				'/stg/acme/EMAIL_FROM',
				'/stg/acme/EVENT_BUS_NAME',
				'/stg/acme/SES_CONFIGURATION_SET',
				'/stg/acme/TEST_EMAIL_DOMAIN',
				'/stg/acme/TEST_INBOX_BUCKET',
				'/stg/acme/WORKERS_ROLE_ARN',
				'/stg/acme/WORKERS_VPC_SECURITY_GROUPS',
				'/stg/acme/WORKERS_VPC_SUBNETS',
			]),
		)
		expect(
			ofType(registered, 'aws:sesv2/emailIdentity:EmailIdentity')[0]?.inputs
				.emailIdentity,
		).toBe('stg.mail.acme.com')

		// one role for the whole workers app: Lambda runs every function as
		// it, Scheduler invokes the scheduled ones with it
		const workersRole = ofType(registered, 'aws:iam/role:Role').find(
			(entry) => entry.inputs.name === 'stg-acme-workers-role',
		)
		expect(
			JSON.parse(String(workersRole?.inputs.assumeRolePolicy)).Statement[0]
				.Principal,
		).toEqual({
			Service: [
				'lambda.amazonaws.com',
				'scheduler.amazonaws.com',
			],
		})

		const parameters = Object.fromEntries(
			ofType(registered, 'aws:ssm/parameter:Parameter').map((entry) => [
				entry.inputs.name,
				// The provider marks every parameter's value secret.
				(
					entry.inputs.value as {
						value: string
					}
				).value,
			]),
		)

		expect(parameters['/stg/acme/EMAIL_FROM']).toBe(
			'no-reply@stg.mail.acme.com',
		)
		expect(parameters['/stg/acme/TEST_EMAIL_DOMAIN']).toBe(
			'e2e.stg.mail.acme.com',
		)
		expect(parameters['/stg/acme/TEST_INBOX_BUCKET']).toMatch(
			/^stg-acme-test-inbox-[0-9a-f]{6}$/u,
		)

		// The API reads the inbox; the workers are kept out of it.
		const sidsOf = (role: string) =>
			(
				JSON.parse(
					String(
						ofType(registered, 'aws:iam/rolePolicy:RolePolicy').find(
							(entry) => entry.name === role,
						)?.inputs.policy,
					),
				) as {
					Statement: {
						Sid: string
					}[]
				}
			).Statement.map((statement) => statement.Sid)

		expect(sidsOf('stg-acme-api-task')).toEqual(
			expect.arrayContaining([
				'StageEmail',
				'OtherProjectTestInboxes',
				'TestInboxRawUntouched',
				'TestInboxListedByAddress',
			]),
		)
		expect(sidsOf('stg-acme-api-task')).not.toContain('NoTestInbox')
		expect(sidsOf('stg-acme-workers-application')).toEqual(
			expect.arrayContaining([
				'NoTestInbox',
			]),
		)
		expect(
			ofType(registered, 'aws:ec2/securityGroup:SecurityGroup').find(
				(entry) => entry.inputs.name === 'stg-acme-database',
			)?.inputs.ingress,
		).toEqual([
			expect.objectContaining({
				securityGroups: [
					'stg-acme-api-id',
					'stg-acme-workers-id',
				],
			}),
		])
	})
})

describe('stageProgram with realtime', {
	timeout: PULUMI_PROGRAM_TIMEOUT_MILLISECONDS,
}, () => {
	const ACME_REALTIME: InfraDeclaration = {
		...ACME,
		realtime: realtime({
			authorizer: {
				bundle: 'dist/realtime-authorizer.mjs',
			},
		}),
		workers: workers({
			app: 'workers',
		}),
	}

	type Statement = {
		Action: string[]
		Condition?: Record<string, Record<string, string>>
		Resource: string | string[]
		Sid: string
	}

	const statementsOf = (registered: Registered[], name: string) =>
		(
			JSON.parse(
				String(
					ofType(registered, 'aws:iam/rolePolicy:RolePolicy').find(
						(entry) => entry.name === name,
					)?.inputs.policy,
				),
			) as {
				Statement: Statement[]
			}
		).Statement

	it('creates nothing of AppSync when realtime is not declared', async () => {
		const { outputs, registered } = await deploy('dev', {
			...ACME,
			workers: workers({
				app: 'workers',
			}),
		})

		expect(
			registered.filter(
				(entry) =>
					entry.type.startsWith('aws:appsync/') ||
					entry.name.includes('realtime'),
			),
		).toEqual([])
		expect(outputs.realtimeAuthorizer).toBeUndefined()
		expect(
			statementsOf(registered, 'dev-acme-api-task').map(
				(statement) => statement.Sid,
			),
		).not.toContain('StageRealtimePublish')
	})

	it('runs one Event API: IAM publishes, the Lambda authorizer alone lets apps connect and subscribe', async () => {
		const { registered } = await deploy('dev', ACME_REALTIME)
		const [api] = ofType(registered, 'aws:appsync/api:Api')
		const namespaces = ofType(
			registered,
			'aws:appsync/channelNamespace:ChannelNamespace',
		)

		expect(api?.inputs.name).toBe('dev-acme-realtime')
		expect(api?.inputs.eventConfig).toEqual({
			authProviders: [
				{
					authType: 'AWS_IAM',
				},
				{
					authType: 'AWS_LAMBDA',
					lambdaAuthorizerConfig: {
						authorizerResultTtlInSeconds: 0,
						authorizerUri:
							'arn:aws:mock:us-east-1:123456789012:aws:lambda/function:Function/dev-acme-realtime-authorizer-fn',
					},
				},
			],
			connectionAuthModes: [
				{
					authType: 'AWS_LAMBDA',
				},
			],
			defaultPublishAuthModes: [
				{
					authType: 'AWS_IAM',
				},
			],
			defaultSubscribeAuthModes: [
				{
					authType: 'AWS_LAMBDA',
				},
			],
		})
		// One namespace per declared entry (`user` and `chat` by default),
		// each with the same rules.
		expect(namespaces.map((namespace) => namespace.inputs.name)).toEqual([
			'user',
			'chat',
		])
		for (const namespace of namespaces) {
			expect(namespace.inputs).toMatchObject({
				apiId: 'realtimeid',
				publishAuthModes: [
					{
						authType: 'AWS_IAM',
					},
				],
				subscribeAuthModes: [
					{
						authType: 'AWS_LAMBDA',
					},
				],
			})
		}
		expect(ofApps(registered, 'aws:lambda/permission:Permission')).toEqual([
			expect.objectContaining({
				inputs: expect.objectContaining({
					action: 'lambda:InvokeFunction',
					function: 'dev-acme-realtime-authorizer-fn',
					principal: 'appsync.amazonaws.com',
					sourceArn: 'arn:aws:appsync:us-east-1:123456789012:apis/realtimeid',
				}),
			}),
		])
	})

	it("runs the authorizer as the workers' role in their network, refusing everyone until deploy-realtime", async () => {
		const { outputs, registered } = await deploy('prd', ACME_REALTIME)
		const [authorizer] = ofApps(registered, 'aws:lambda/function:Function')

		expect(authorizer?.inputs).toMatchObject({
			architectures: [
				'arm64',
			],
			handler: 'realtime-authorizer.handler',
			memorySize: 512,
			name: 'prd-acme-realtime-authorizer-fn',
			role: 'arn:aws:mock:us-east-1:123456789012:aws:iam/role:Role/prd-acme-workers-role',
			runtime: 'nodejs22.x',
			timeout: 10,
			vpcConfig: {
				securityGroupIds: [
					'prd-acme-workers-id',
				],
			},
		})
		expect(authorizer?.inputs.vpcConfig).toMatchObject({
			subnetIds: [
				expect.any(String),
				expect.any(String),
			],
		})
		expect(
			ofType(registered, 'aws:cloudwatch/logGroup:LogGroup').find(
				(entry) => entry.name === 'prd-acme-realtime-authorizer-fn',
			)?.inputs,
		).toMatchObject({
			name: '/aws/lambda/prd-acme-realtime-authorizer-fn',
			retentionInDays: 30,
		})
		expect(await resolvedValue(outputs.realtimeAuthorizer)).toBe(
			'prd-acme-realtime-authorizer-fn',
		)
		expect(await resolvedValue(outputs.realtimeApiId)).toBe('realtimeid')
	})

	it('hands the authorizer only the keys it declares, from what the stage writes or SSM, encrypted in the state', async () => {
		const { registered } = await deploy('dev', ACME_REALTIME)
		const [authorizer] = ofApps(registered, 'aws:lambda/function:Function')
		const environment = authorizer?.inputs.environment as {
			[PULUMI_SECRET_SIGNATURE]: string
			value: {
				variables: Record<string, string>
			}
		}

		expect(environment[PULUMI_SECRET_SIGNATURE]).toBe(PULUMI_SECRET_VALUE)
		expect(environment.value.variables).toEqual({
			ACCESS_SECRET: 'value-of-/dev/acme/ACCESS_SECRET',
			DATABASE_URL:
				'postgresql://turystack:generated-password@dev-acme-database.rds.amazonaws.com:5432/acme',
			NODE_ENV: 'production',
			STAGE: 'dev',
		})
	})

	it('hands the authorizer a value the stage writes after it, such as a site origin', async () => {
		const { registered } = await deploy('dev', {
			...ACME_REALTIME,
			realtime: realtime({
				authorizer: {
					bundle: 'dist/realtime-authorizer.mjs',
					environment: [
						'AUTH_APP_URL',
						'REDIS_URL',
					],
				},
			}),
		})
		const [authorizer] = ofApps(registered, 'aws:lambda/function:Function')

		expect(authorizer?.inputs.environment).toMatchObject({
			value: {
				variables: {
					AUTH_APP_URL: 'https://dev-acme-site-auth.cloudfront.net',
					NODE_ENV: 'production',
					REDIS_URL: 'rediss://dev-acme-cache.cache.amazonaws.com:6379',
					STAGE: 'dev',
				},
			},
		})
	})

	it('writes the HTTP endpoint, the region, the WebSocket and the namespaces, and hands them to the API', async () => {
		const { registered } = await deploy('stg', ACME_REALTIME)
		const parameters = Object.fromEntries(
			ofType(registered, 'aws:ssm/parameter:Parameter').map((entry) => [
				entry.inputs.name,
				plain(entry.inputs.value),
			]),
		)

		expect(parameters).toMatchObject({
			'/stg/acme/REALTIME_EVENTS_ENDPOINT':
				'https://realtimeid.appsync-api.us-east-1.amazonaws.com/event',
			'/stg/acme/REALTIME_EVENTS_NAMESPACES': 'user,chat',
			'/stg/acme/REALTIME_EVENTS_REGION': 'us-east-1',
			'/stg/acme/REALTIME_EVENTS_WEBSOCKET_ENDPOINT':
				'wss://realtimeid.appsync-realtime-api.us-east-1.amazonaws.com/event/realtime',
		})

		const [definition] = ofType(
			registered,
			'aws:ecs/taskDefinition:TaskDefinition',
		)
		const [container] = JSON.parse(
			String(definition?.inputs.containerDefinitions),
		) as {
			secrets: {
				name: string
			}[]
		}[]

		expect(container?.secrets.map((secret) => secret.name)).toEqual(
			expect.arrayContaining([
				'REALTIME_EVENTS_ENDPOINT',
				'REALTIME_EVENTS_NAMESPACES',
				'REALTIME_EVENTS_REGION',
				'REALTIME_EVENTS_WEBSOCKET_ENDPOINT',
			]),
		)
	})

	it("lets the API's and the workers' roles publish to the stage's namespaces only, by their tags", async () => {
		const { registered } = await deploy('dev', {
			...ACME_REALTIME,
			realtime: realtime({
				authorizer: {
					bundle: 'dist/realtime/authorizer.mjs',
					cacheSeconds: 60,
				},
				namespaces: [
					'people',
					'rooms',
				],
			}),
		})
		const expected = {
			Action: [
				'appsync:EventPublish',
			],
			Condition: {
				StringEquals: {
					'aws:ResourceTag/turystack:project': 'acme',
					'aws:ResourceTag/turystack:stage': 'dev',
				},
			},
			Effect: 'Allow',
			Resource: [
				'arn:aws:appsync:us-east-1:123456789012:apis/*/channelNamespace/people',
				'arn:aws:appsync:us-east-1:123456789012:apis/*/channelNamespace/rooms',
			],
			Sid: 'StageRealtimePublish',
		}

		for (const role of [
			'dev-acme-api-task',
			'dev-acme-workers-application',
		]) {
			expect(
				statementsOf(registered, role).filter(
					(statement) => statement.Sid === 'StageRealtimePublish',
				),
			).toEqual([
				expected,
			])
		}

		expect(
			ofType(registered, 'aws:appsync/channelNamespace:ChannelNamespace').map(
				(namespace) => namespace.inputs.name,
			),
		).toEqual([
			'people',
			'rooms',
		])
		expect(
			ofApps(registered, 'aws:lambda/function:Function')[0]?.inputs.handler,
		).toBe('authorizer.handler')
		expect(
			ofType(registered, 'aws:appsync/api:Api')[0]?.inputs.eventConfig,
		).toMatchObject({
			authProviders: [
				{
					authType: 'AWS_IAM',
				},
				{
					lambdaAuthorizerConfig: {
						authorizerResultTtlInSeconds: 60,
					},
				},
			],
		})
	})
})

describe('realtimeEndpoints', () => {
	it('tells the HTTP and the realtime hosts apart by their host, whatever the keys', () => {
		expect(
			realtimeEndpoints({
				one: 'abc.appsync-realtime-api.eu-west-1.amazonaws.com',
				two: 'abc.appsync-api.eu-west-1.amazonaws.com',
			}),
		).toEqual({
			http: 'https://abc.appsync-api.eu-west-1.amazonaws.com/event',
			websocket:
				'wss://abc.appsync-realtime-api.eu-west-1.amazonaws.com/event/realtime',
		})
	})

	it('fails loudly when a host is missing', () => {
		expect(() =>
			realtimeEndpoints({
				HTTP: 'abc.appsync-api.eu-west-1.amazonaws.com',
			}),
		).toThrow("The realtime API's DNS has no HTTP and realtime hosts")
		expect(() => realtimeEndpoints(undefined)).toThrow()
	})

	it('gives the authorizer only the keys it declares, and fails on one nothing holds', () => {
		const declared = realtime({
			authorizer: {
				bundle: 'dist/realtime-authorizer.mjs',
				environment: [
					'DATABASE_URL',
					'ACCESS_SECRET',
					'DATABASE_URL',
				],
			},
		})

		expect(
			realtimeAuthorizerKeys(
				declared,
				new Map([
					[
						'DATABASE_URL',
						'postgresql://…',
					],
				]),
				[
					'ACCESS_SECRET',
				],
			),
		).toEqual([
			'ACCESS_SECRET',
			'DATABASE_URL',
		])
		expect(() =>
			realtimeAuthorizerKeys(declared, new Map(), [
				'ACCESS_SECRET',
			]),
		).toThrow(
			'realtime.authorizer.environment: DATABASE_URL is neither written by the stage nor declared in secrets',
		)
	})

	it('gives the placeholder authorizer a handler that refuses', async () => {
		const module = (await import(
			`data:text/javascript,${encodeURIComponent(REALTIME_AUTHORIZER_PLACEHOLDER)}`
		)) as {
			handler: () => Promise<unknown>
		}

		expect(await module.handler()).toEqual({
			isAuthorized: false,
		})
		expect(REALTIME_AUTHORIZER_IGNORED_CHANGES).toEqual([
			'code',
			'sourceCodeHash',
		])
	})
})

describe('stageProgram without an API', {
	timeout: PULUMI_PROGRAM_TIMEOUT_MILLISECONDS,
}, () => {
	it('serves the sites with no ECS, no API Gateway and no config.json, and writes no API_URL', async () => {
		const registered = mockPulumi('dev')
		const outputs = await stageProgram(
			{
				...ACME,
				api: undefined,
				blueprint: undefined,
				cache: undefined,
				database: undefined,
				network: {
					availabilityZones: 3,
					kind: 'network',
					natGateways: 'per-zone',
				},
			},
			'dev',
			{
				apiImage: 'abc123',
			},
		)()

		await resolvedValue(outputs.sites.console?.url)
		await settle(registered)

		expect(
			registered.filter((entry) =>
				/ecs|apigatewayv2|rds|elasticache|amplify/.test(entry.type),
			),
		).toEqual([])
		expect(ofType(registered, 'aws:s3/bucketObjectv2:BucketObjectv2')).toEqual(
			[],
		)
		expect(ofType(registered, 'aws:ec2/natGateway:NatGateway')).toHaveLength(3)
		expect(
			ofType(registered, 'aws:ssm/parameter:Parameter').map(
				(entry) => entry.inputs.name,
			),
		).not.toContain('/dev/acme/API_URL')
	})
})

describe('apiEnvironment', () => {
	it("hands the API what email() writes: its sender, its configuration set and the stage's test inbox", () => {
		expect(
			apiEnvironment({
				api: ACME.api ?? (undefined as never),
				secrets: [],
				stage: 'dev',
				written: [
					'EMAIL_FROM',
					'SES_CONFIGURATION_SET',
					'TEST_EMAIL_DOMAIN',
					'TEST_INBOX_BUCKET',
				],
			}).fromParameters,
		).toEqual([
			'EMAIL_FROM',
			'SES_CONFIGURATION_SET',
			'TEST_EMAIL_DOMAIN',
			'TEST_INBOX_BUCKET',
		])
	})

	it("hands the API the project's own variables, outside the catalogue", () => {
		expect(
			apiEnvironment({
				api: ACME.api ?? (undefined as never),
				secrets: [
					'ACCESS_SECRET',
				],
				stage: 'prd',
				variables: [
					'STRIPE_SECRET_KEY',
				],
				written: [
					'DATABASE_URL',
				],
			}).fromParameters,
		).toEqual([
			'ACCESS_SECRET',
			'DATABASE_URL',
			'STRIPE_SECRET_KEY',
		])
	})

	it('takes from SSM only what the catalogue says the API reads', () => {
		expect(
			apiEnvironment({
				api: ACME.api ?? (undefined as never),
				secrets: [
					'ACCESS_SECRET',
					'BLUEPRINT_PASSWORD',
				],
				stage: 'prd',
				written: [
					'API_URL',
					'CONSOLE_ORIGIN',
					'DATABASE_URL',
					'STAGE',
					'WORKERS_ROLE_ARN',
				],
			}),
		).toEqual({
			environment: {
				LOG_LEVEL: 'info',
				NODE_ENV: 'production',
				PORT: '3000',
				SHUTDOWN_TIMEOUT_MILLISECONDS: '25000',
				STAGE: 'prd',
			},
			fromParameters: [
				'ACCESS_SECRET',
				'CONSOLE_ORIGIN',
				'DATABASE_URL',
			],
		})
	})
})

/** A parameter's value, past Pulumi's secret envelope. */
function plain(value: unknown): unknown {
	return typeof value === 'object' && value !== null && 'value' in value
		? (
				value as {
					value: unknown
				}
			).value
		: value
}

describe('stageProgram and #alerts', {
	timeout: PULUMI_PROGRAM_TIMEOUT_MILLISECONDS,
}, () => {
	const alarmsOf = (registered: Registered[]) =>
		new Map(
			ofType(registered, 'aws:cloudwatch/metricAlarm:MetricAlarm').map(
				({ inputs }) => [
					inputs.name,
					inputs,
				],
			),
		)

	it('watches the workers with two alarms and one schedule, however many queues there are', async () => {
		const { registered } = await deploy('prd', {
			...ACME,
			workers: workers({
				app: 'workers',
			}),
		})
		const alarms = alarmsOf(registered)

		for (const [name, metricName] of [
			[
				'prd-acme-workers-dead-letters',
				'DeadLetters',
			],
			[
				'prd-acme-workers-function-errors',
				'FunctionErrors',
			],
		]) {
			expect(alarms.get(name)).toMatchObject({
				dimensions: {
					Project: 'acme',
					Stage: 'prd',
				},
				metricName,
				namespace: 'Turystack/Workers',
				threshold: 1,
			})
			// The watch itself down is told too.
			expect(alarms.get(name)?.insufficientDataActions).toHaveLength(1)
		}

		expect(
			ofType(registered, 'aws:scheduler/schedule:Schedule')[0]?.inputs,
		).toMatchObject({
			name: 'prd-acme-alarms',
			scheduleExpression: 'rate(5 minutes)',
		})

		const without = await deploy('prd', {
			...ACME,
			workers: undefined,
		})

		expect(
			alarmsOf(without.registered).has('prd-acme-workers-dead-letters'),
		).toBe(false)
		expect(
			ofType(without.registered, 'aws:scheduler/schedule:Schedule'),
		).toEqual([])
	})

	it('alarms on the API’s 5xx at the gateway, and on SES below what AWS reviews', async () => {
		const { registered } = await deploy('prd', {
			...ACME,
			email: email({
				identity: 'acme.com',
			}),
		})
		const alarms = alarmsOf(registered)

		expect(alarms.get('prd-acme-api-errors')).toMatchObject({
			metricName: '5xx',
			namespace: 'AWS/ApiGateway',
			threshold: 5,
			treatMissingData: 'notBreaching',
		})
		expect(alarms.get('prd-acme-email-bounces')?.threshold).toBeLessThan(0.05)
		expect(alarms.get('prd-acme-email-complaints')?.threshold).toBeLessThan(
			0.001,
		)
	})

	it('reads the address by its name in SSM, under the boundary, and only CloudWatch publishes', async () => {
		const { registered } = await deploy('prd')
		const lambda = ofType(registered, 'aws:lambda/function:Function').find(
			({ name }) => name === 'prd-acme-alarms',
		)
		const [topicPolicy] = ofType(registered, 'aws:sns/topicPolicy:TopicPolicy')

		expect(lambda?.inputs.environment).toEqual({
			variables: {
				PARAMETER: '/prd/acme/DISCORD_WEBHOOK_ALERTS',
				PROJECT: 'acme',
				STAGE: 'prd',
			},
		})
		expect(
			ofType(registered, 'aws:iam/role:Role').find(
				({ name }) => name === 'prd-acme-alarms',
			)?.inputs.permissionsBoundary,
		).toBe(
			permissionsBoundaryArn({
				account: '123456789012',
				project: 'acme',
				stage: 'prd',
			}),
		)
		expect(String(topicPolicy?.inputs.policy)).toContain(
			'"Service":"cloudwatch.amazonaws.com"',
		)
	})
})

describe('stageProgram on the host', {
	timeout: PULUMI_PROGRAM_TIMEOUT_MILLISECONDS,
}, () => {
	it('runs one t4g instance: ECS-optimized AL2023 arm64, IMDSv2 only, no SSH, its own interface', async () => {
		const { registered } = await deploy('prd', ACME_HOST)
		const [instance] = ofType(registered, 'aws:ec2/instance:Instance')
		const [networkInterface] = ofType(
			registered,
			'aws:ec2/networkInterface:NetworkInterface',
		)

		expect(ofType(registered, 'aws:ec2/instance:Instance')).toHaveLength(1)
		expect(instance?.inputs).toMatchObject({
			ami: 'value-of-/aws/service/ecs/optimized-ami/amazon-linux-2023/arm64/recommended/image_id',
			creditSpecification: {
				cpuCredits: 'unlimited',
			},
			iamInstanceProfile: 'prd-acme-host',
			instanceType: 't4g.medium',
			metadataOptions: {
				httpPutResponseHopLimit: 2,
				httpTokens: 'required',
			},
		})
		expect(instance?.inputs.keyName).toBeUndefined()
		expect(String(instance?.inputs.userData)).toContain(
			'ECS_CLUSTER=prd-acme-cluster',
		)
		expect(networkInterface?.inputs.sourceDestCheck).toBe(false)

		const groups = new Map(
			ofType(registered, 'aws:ec2/securityGroup:SecurityGroup').map((entry) => [
				entry.inputs.name,
				entry.inputs.ingress as {
					fromPort: number
					toPort: number
				}[],
			]),
		)

		expect(
			groups.get('prd-acme-host')?.map((rule) => [
				rule.fromPort,
				rule.toPort,
			]),
		).toEqual([
			[
				32768,
				65535,
			],
			[
				6432,
				6432,
			],
			[
				80,
				80,
			],
			[
				443,
				443,
			],
		])
		expect(
			[
				...groups.values(),
			]
				.flat()
				.some((rule) => rule.fromPort === 22 || rule.fromPort === 5432),
		).toBe(false)
	})

	it('keeps the data on its own encrypted gp3 volume, protected and kept, snapshotted daily', async () => {
		const { registered } = await deploy('prd', ACME_HOST)
		const [volume] = ofType(registered, 'aws:ebs/volume:Volume')
		const [policy] = ofType(
			registered,
			'aws:dlm/lifecyclePolicy:LifecyclePolicy',
		)

		expect(volume?.inputs).toMatchObject({
			encrypted: true,
			size: 30,
			type: 'gp3',
		})
		expect(
			ofType(registered, 'aws:ec2/volumeAttachment:VolumeAttachment'),
		).toHaveLength(1)
		expect(policy?.inputs.policyDetails).toMatchObject({
			resourceTypes: [
				'VOLUME',
			],
			schedules: [
				{
					createRule: {
						interval: 24,
						intervalUnit: 'HOURS',
					},
					retainRule: {
						count: 14,
					},
				},
			],
			targetTags: {
				'turystack:snapshot': 'prd-acme-host-data',
			},
		})
	})

	it('is the NAT: no NAT gateway, the private route through its interface, its Elastic IP the only egress', async () => {
		const { registered } = await deploy('prd', ACME_HOST)
		const parameters = Object.fromEntries(
			ofType(registered, 'aws:ssm/parameter:Parameter').map((entry) => [
				String(entry.inputs.name),
				plain(entry.inputs.value),
			]),
		)
		const [route] = ofType(registered, 'aws:ec2/route:Route')

		expect(ofType(registered, 'aws:ec2/natGateway:NatGateway')).toEqual([])
		expect(route?.inputs).toMatchObject({
			destinationCidrBlock: '0.0.0.0/0',
			networkInterfaceId: 'prd-acme-host-id',
		})
		expect(ofType(registered, 'aws:ec2/eip:Eip')).toHaveLength(1)
		expect(parameters['/prd/acme/EGRESS_IPS']).toBe('203.0.113.1')
	})

	it('runs the API on the host in bridge mode, a dynamic port, behind the same API Gateway and Cloud Map', async () => {
		const { outputs, registered } = await deploy('prd', ACME_HOST)
		const services = new Map(
			ofType(registered, 'aws:ecs/service:Service').map((entry) => [
				entry.inputs.name,
				entry.inputs,
			]),
		)
		const definitions = new Map(
			ofType(registered, 'aws:ecs/taskDefinition:TaskDefinition').map(
				(entry) => [
					entry.inputs.family,
					entry.inputs,
				],
			),
		)
		const api = services.get('prd-acme-api')
		const [container] = JSON.parse(
			String(definitions.get('prd-acme-api')?.containerDefinitions),
		)

		expect(outputs.apiRuntime).toBe('host')
		expect(api).toMatchObject({
			deploymentCircuitBreaker: {
				enable: true,
				rollback: true,
			},
			deploymentMaximumPercent: 200,
			deploymentMinimumHealthyPercent: 100,
			desiredCount: 1,
			launchType: 'EC2',
			serviceRegistries: {
				containerName: 'api',
				containerPort: 3000,
			},
		})
		expect(api?.networkConfiguration).toBeUndefined()
		expect(definitions.get('prd-acme-api')).toMatchObject({
			networkMode: 'bridge',
			requiresCompatibilities: [
				'EC2',
			],
			runtimePlatform: {
				cpuArchitecture: 'ARM64',
			},
		})
		expect(container.portMappings).toEqual([
			{
				containerPort: 3000,
				hostPort: 0,
				protocol: 'tcp',
			},
		])
		expect(container.memory).toBe(1024)
		expect(ofType(registered, 'aws:apigatewayv2/vpcLink:VpcLink')).toHaveLength(
			1,
		)
		expect(ofType(registered, 'aws:appautoscaling/target:Target')).toEqual([])
	})

	it('runs Postgres and PgBouncer on the host network, one copy each, and its backups beside Postgres', async () => {
		const { registered } = await deploy('prd', ACME_HOST)
		const services = new Map(
			ofType(registered, 'aws:ecs/service:Service').map((entry) => [
				entry.inputs.name,
				entry.inputs,
			]),
		)
		const definitions = new Map(
			ofType(registered, 'aws:ecs/taskDefinition:TaskDefinition').map(
				(entry) => [
					entry.inputs.family,
					entry.inputs,
				],
			),
		)

		for (const name of [
			'prd-acme-database',
			'prd-acme-pgbouncer',
		]) {
			expect(services.get(name)).toMatchObject({
				deploymentMaximumPercent: 100,
				deploymentMinimumHealthyPercent: 0,
				desiredCount: 1,
				launchType: 'EC2',
			})
			expect(definitions.get(name)?.networkMode).toBe('host')
		}

		const [postgres, backup] = JSON.parse(
			String(definitions.get('prd-acme-database')?.containerDefinitions),
		)
		const [pgbouncer] = JSON.parse(
			String(definitions.get('prd-acme-pgbouncer')?.containerDefinitions),
		)

		expect(postgres.image).toMatch(
			/^123456789012\.dkr\.ecr\.us-east-1\.amazonaws\.com\/.+:postgres-16-[0-9a-f]{12}$/,
		)
		expect(postgres.mountPoints).toEqual([
			{
				containerPath: '/var/lib/postgresql/data',
				sourceVolume: 'data',
			},
		])
		expect(postgres.stopTimeout).toBe(120)
		expect(postgres.memory).toBe(768)
		expect(backup).toMatchObject({
			dependsOn: [
				{
					condition: 'HEALTHY',
					containerName: 'postgres',
				},
			],
			essential: false,
			memory: 256,
			user: 'postgres',
		})
		expect(pgbouncer.image).toBe('edoburu/pgbouncer:v1.26.1-p0')
		expect(definitions.get('prd-acme-database')?.volumes).toEqual([
			{
				hostPath: '/data/postgres',
				name: 'data',
			},
		])
		// No container is given a password in plain text.
		expect(
			JSON.stringify([
				postgres.environment,
				backup.environment,
				pgbouncer.environment,
			]),
		).not.toContain('generated-password')
	})

	it('writes DATABASE_URL to PgBouncer and DATABASE_DIRECT_URL to Postgres, and only the migration reads the direct one', async () => {
		const { registered } = await deploy('prd', ACME_HOST)
		const parameters = Object.fromEntries(
			ofType(registered, 'aws:ssm/parameter:Parameter').map((entry) => [
				String(entry.inputs.name),
				entry.inputs,
			]),
		)
		const definitions = new Map(
			ofType(registered, 'aws:ecs/taskDefinition:TaskDefinition').map(
				(entry) => [
					entry.inputs.family,
					JSON.parse(String(entry.inputs.containerDefinitions)),
				],
			),
		)
		const secretNames = (family: string) =>
			(definitions.get(family)?.[0]?.secrets ?? []).map(
				(secret: { name: string }) => secret.name,
			)

		expect(plain(parameters['/prd/acme/DATABASE_URL']?.value)).toBe(
			'postgresql://turystack:generated-password@10.0.0.10:6432/acme',
		)
		expect(plain(parameters['/prd/acme/DATABASE_DIRECT_URL']?.value)).toBe(
			'postgresql://turystack:generated-password@10.0.0.10:5432/acme',
		)
		expect(parameters['/prd/acme/DATABASE_DIRECT_URL']?.type).toBe(
			'SecureString',
		)
		expect(secretNames('prd-acme-migration')).toContain('DATABASE_DIRECT_URL')
		expect(secretNames('prd-acme-api')).not.toContain('DATABASE_DIRECT_URL')
		expect(secretNames('prd-acme-api')).toContain('DATABASE_URL')
	})

	it('keeps the backups in their own bucket, which only the instance reaches', async () => {
		const { registered } = await deploy('prd', ACME_HOST)
		const buckets = ofType(registered, 'aws:s3/bucket:Bucket').map((entry) =>
			String(entry.inputs.bucket),
		)

		expect(
			buckets.filter((name) => name.startsWith('prd-acme-database-backup-')),
		).toHaveLength(1)
		expect(ofType(registered, 'aws:rds/instance:Instance')).toEqual([])
	})

	it('creates the host roles under the stage boundary, the instance profile and every alarm', async () => {
		const { registered } = await deploy('prd', ACME_HOST)
		const roles = ofType(registered, 'aws:iam/role:Role')

		expect(roles.map((role) => role.inputs.name).sort()).toEqual(
			Object.values(runtimeRoleNames('prd', 'acme'))
				.filter((name) => name !== 'prd-acme-workers-role')
				.sort(),
		)

		for (const role of roles) {
			expect(role.inputs.permissionsBoundary, role.name).toBe(
				permissionsBoundaryArn({
					account: '123456789012',
					project: 'acme',
					stage: 'prd',
				}),
			)
		}

		expect(
			ofType(registered, 'aws:iam/instanceProfile:InstanceProfile').map(
				(entry) => entry.inputs.role,
			),
		).toEqual([
			'prd-acme-host',
		])
		expect(
			ofType(registered, 'aws:cloudwatch/metricAlarm:MetricAlarm')
				.map((entry) => entry.inputs.name)
				.sort(),
		).toEqual([
			'prd-acme-api-errors',
			'prd-acme-database-archive',
			'prd-acme-database-backup',
			'prd-acme-database-restore-test',
			'prd-acme-database-stanza',
			'prd-acme-host-cpu-credits',
			'prd-acme-host-disk-data',
			'prd-acme-host-disk-root',
			'prd-acme-host-instance-status',
			'prd-acme-host-memory',
			'prd-acme-host-system-status',
		])

		const actions = new Map(
			ofType(registered, 'aws:cloudwatch/metricAlarm:MetricAlarm').map(
				(entry) => [
					entry.inputs.name,
					entry.inputs.alarmActions,
				],
			),
		)

		expect(actions.get('prd-acme-host-system-status')).toContain(
			'arn:aws:automate:us-east-1:ec2:recover',
		)
		expect(actions.get('prd-acme-host-instance-status')).toContain(
			'arn:aws:automate:us-east-1:ec2:reboot',
		)
	})

	it('runs the Fargate API on arm64 once Postgres alone is on the host, and opens 5432 to its migration', async () => {
		const declaration: InfraDeclaration = {
			...ACME_HOST,
			api: service({
				app: 'api',
				migrate: 'pnpm database:migrate',
			}),
			network: network({
				host: {
					instanceType: 't4g.small',
				},
			}),
		}
		const { outputs, registered } = await deploy('prd', declaration)
		const api = ofType(
			registered,
			'aws:ecs/taskDefinition:TaskDefinition',
		).find((entry) => entry.inputs.family === 'prd-acme-api')
		const host = ofType(registered, 'aws:ec2/securityGroup:SecurityGroup').find(
			(entry) => entry.inputs.name === 'prd-acme-host',
		)

		expect(outputs.apiRuntime).toBe('fargate')
		expect(api?.inputs).toMatchObject({
			networkMode: 'awsvpc',
			runtimePlatform: {
				cpuArchitecture: 'ARM64',
			},
		})
		expect(
			(
				(host?.inputs.ingress ?? []) as {
					fromPort: number
				}[]
			).map((rule) => rule.fromPort),
		).toEqual([
			6432,
			5432,
		])
		// Not the NAT: the NAT gateways stay, and the host's address joins the egress.
		expect(ofType(registered, 'aws:ec2/natGateway:NatGateway')).toHaveLength(2)
	})

	it('is only the NAT when the API and the database run elsewhere: no PgBouncer port, the volume kept a week', async () => {
		const { registered } = await deploy('prd', {
			...ACME,
			database: undefined,
			network: network({
				host: {
					instanceType: 't4g.medium',
				},
				natGateways: 'host',
			}),
		})
		const host = ofType(registered, 'aws:ec2/securityGroup:SecurityGroup').find(
			(entry) => entry.inputs.name === 'prd-acme-host',
		)
		const [policy] = ofType(
			registered,
			'aws:dlm/lifecyclePolicy:LifecyclePolicy',
		)

		expect(
			(
				(host?.inputs.ingress ?? []) as {
					fromPort: number
				}[]
			).map((rule) => rule.fromPort),
		).toEqual([
			80,
			443,
		])
		expect(policy?.inputs.policyDetails).toMatchObject({
			schedules: [
				{
					retainRule: {
						count: 7,
					},
				},
			],
		})
	})

	it('refuses an API on a host the network does not declare', async () => {
		mockPulumi('prd')

		await expect(
			stageProgram(
				{
					...ACME_HOST,
					network: network(),
				},
				'prd',
				{
					apiImage: 'abc123',
					apiVariables: [],
				},
			)(),
		).rejects.toThrow(
			'prd: the stage runs something on the host and network({ host }) is missing',
		)
	})

	it('tells the stage’s topic of every alarm and of its end, and still acts on the instance', async () => {
		const { registered } = await deploy('prd', ACME_HOST)
		const topic =
			'arn:aws:mock:us-east-1:123456789012:aws:sns/topic:Topic/prd-acme-alarms'

		for (const { inputs } of ofType(
			registered,
			'aws:cloudwatch/metricAlarm:MetricAlarm',
		)) {
			expect(inputs.alarmActions, String(inputs.name)).toContain(topic)
			expect(inputs.okActions, String(inputs.name)).toEqual([
				topic,
			])
		}
	})

	it('reads no daily outcome as a failure before there is one; the heartbeat alone breaches on silence', async () => {
		const { registered } = await deploy('prd', ACME_HOST)
		const missing = new Map(
			ofType(registered, 'aws:cloudwatch/metricAlarm:MetricAlarm').map(
				(entry) => [
					entry.inputs.name,
					entry.inputs.treatMissingData,
				],
			),
		)

		expect(missing.get('prd-acme-database-backup')).toBe('notBreaching')
		expect(missing.get('prd-acme-database-restore-test')).toBe('notBreaching')
		expect(missing.get('prd-acme-database-stanza')).toBe('notBreaching')
		expect(missing.get('prd-acme-database-archive')).toBe('breaching')
	})

	it('versions the backup bucket, sizes /dev/shm, and keeps the NAT check off on the instance too', async () => {
		const { registered } = await deploy('prd', ACME_HOST)
		const [versioning] = ofType(
			registered,
			'aws:s3/bucketVersioning:BucketVersioning',
		).filter((entry) => entry.name === 'prd-acme-database-backup')
		const [lifecycle] = ofType(
			registered,
			'aws:s3/bucketLifecycleConfiguration:BucketLifecycleConfiguration',
		)
		const database = ofType(
			registered,
			'aws:ecs/taskDefinition:TaskDefinition',
		).find((entry) => entry.inputs.family === 'prd-acme-database')
		const [postgres, backup] = JSON.parse(
			String(database?.inputs.containerDefinitions),
		)
		const [instance] = ofType(registered, 'aws:ec2/instance:Instance')

		expect(versioning?.inputs.versioningConfiguration).toEqual({
			status: 'Enabled',
		})
		expect(lifecycle?.inputs.rules).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: 'noncurrent-versions',
					noncurrentVersionExpiration: {
						noncurrentDays: 14,
					},
				}),
			]),
		)
		expect(postgres.linuxParameters).toEqual({
			sharedMemorySize: 192,
		})
		for (const container of [
			postgres,
			backup,
		]) {
			expect(container.environment).toEqual(
				expect.arrayContaining([
					{
						name: 'PGBACKREST_PG1_SOCKET_PATH',
						value: '/var/lib/postgresql/data/run',
					},
				]),
			)
		}
		// The NAT's check is the interface's alone.
		expect(instance?.inputs).not.toHaveProperty('sourceDestCheck')
		// Left to the provider, an update would send its default and stop the NAT.
		expect(HOST_INSTANCE_IGNORED_CHANGES).toContain('sourceDestCheck')
	})

	it('keeps the host secrets from the API: neither its task role nor its execution role reads them', async () => {
		const { registered } = await deploy('prd', ACME_HOST)
		const policies = new Map(
			ofType(registered, 'aws:iam/rolePolicy:RolePolicy').map((entry) => [
				entry.name,
				JSON.parse(String(entry.inputs.policy)) as {
					Statement: {
						Effect: string
						Resource: string | string[]
						Sid: string
					}[]
				},
			]),
		)
		const denies = (name: string) =>
			(policies.get(name)?.Statement ?? [])
				.filter((statement) => statement.Effect === 'Deny')
				.map((statement) => statement.Sid)

		expect(denies('prd-acme-api-task')).toContain('NoHostSecrets')
		expect(denies('prd-acme-api-execution')).toContain('NoHostSecrets')
	})

	it("passes the instance no argument the provider's primaryNetworkInterface conflicts with", async () => {
		// The provider's schema (`ConflictsWith` of primary_network_interface,
		// terraform-provider-aws internal/service/ec2/ec2_instance.go): the
		// mocks do not validate it, so it is checked here.
		const CONFLICTS_WITH_PRIMARY_NETWORK_INTERFACE = [
			'associatePublicIpAddress',
			'enablePrimaryIpv6',
			'ipv6AddressCount',
			'ipv6Addresses',
			'networkInterfaces',
			'privateIp',
			'secondaryPrivateIps',
			'securityGroups',
			'sourceDestCheck',
			'subnetId',
			'vpcSecurityGroupIds',
		]

		for (const declaration of [
			ACME_HOST,
			{
				...ACME_HOST,
				network: network({
					host: {
						instanceType: 't4g.medium',
					},
				}),
			},
		]) {
			const { registered } = await deploy('prd', declaration)

			for (const instance of ofType(registered, 'aws:ec2/instance:Instance')) {
				expect(instance.inputs.primaryNetworkInterface).toBeDefined()
				expect(
					CONFLICTS_WITH_PRIMARY_NETWORK_INTERFACE.filter(
						(key) => instance.inputs[key] !== undefined,
					),
				).toEqual([])
			}
		}
	})
})
