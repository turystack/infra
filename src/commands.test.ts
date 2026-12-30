import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Stage } from '@turystack/nestjs-config/env'
import { afterEach, describe, expect, it } from 'vitest'

import { ACME, ACME_HOST } from './__fixtures__/declaration.js'
import {
	blueprintAccessToken,
	type CommandContext,
	checkActiveReceiptRuleSet,
	checkRegions,
	configJsonCommand,
	currentCommand,
	deployApiCommand,
	deployBlueprintCommand,
	deployRealtimeCommand,
	deploySiteCommand,
	type Engine,
	envCommand,
	imageCommand,
	migrateCommand,
	mobilePublishCommand,
	mobileSigningCommand,
	mobileUploadCommand,
	PROVISIONING_PROFILES_DIRECTORY,
	previousCommand,
	recordCommand,
	type StageStackOutputs,
	seedCommand,
	upCommand,
	uploadArtifactCommand,
	waitForHealth,
} from './commands.js'
import {
	email,
	type InfraDeclaration,
	realtime,
	site,
	storage,
	workers,
} from './declaration.js'
import { hostPostgresImageTag } from './host-config.js'
import { sharedNames } from './names.js'

const SHARED = sharedNames({
	account: '123456789012',
	project: 'acme',
	region: 'us-east-1',
})

const OUTPUTS: StageStackOutputs = {
	apiService: 'dev-acme-api',
	apiTaskFamily: 'dev-acme-api',
	apiUrl: 'https://api.example',
	blueprintAppId: 'app-1',
	blueprintBranch: 'main',
	cluster: 'dev-acme-cluster',
	migrationTaskFamily: 'dev-acme-migration',
	privateSubnets: [
		'subnet-1',
	],
	serviceSecurityGroup: 'sg-1',
	sites: {
		console: {
			bucket: 'dev-acme-site-console-abcdef',
			distribution: 'E123',
			url: 'https://console.example',
		},
	},
}

/** A commit as the pipeline names it: `github.sha`, in full. */
const SHA = '0123456789abcdef0123456789abcdef01234567'

const directories: string[] = []

afterEach(() => {
	for (const directory of directories.splice(0)) {
		rmSync(directory, {
			force: true,
			recursive: true,
		})
	}
})

/**
 * A context whose shell records every command and answers from `answers`
 * (the first whose key the command line starts with), and whose engine
 * returns `OUTPUTS`.
 */
function fake(
	/** A list answers in turn, its last entry from then on. */
	answers: Record<string, string | Error | (string | Error)[]> = {},
	options: {
		health?: number[]
		outputs?: StageStackOutputs
	} = {},
) {
	const commands: string[] = []
	const inputs: string[] = []
	const slept: number[] = []
	const posted: {
		body: string
		url: string
	}[] = []
	const ups: [
		string,
		string | undefined,
	][] = []
	const health = [
		...(options.health ?? [
			200,
		]),
	]
	const engine: Engine = {
		drift: async () => false,
		outputs: async () => options.outputs ?? OUTPUTS,
		preview: async () => ({
			changes: false,
			summary: 'no changes',
		}),
		up: async (stage, image) => {
			ups.push([
				stage,
				image,
			])

			return options.outputs ?? OUTPUTS
		},
	}
	const context: CommandContext = {
		declaration: ACME,
		engine,
		fetch: (async (url: string, init?: RequestInit) => {
			if (init?.method === 'POST') {
				posted.push({
					body: String(init.body),
					url,
				})

				return new Response(null, {
					status: 204,
				})
			}

			return new Response('', {
				status: health.shift() ?? 503,
			})
		}) as typeof fetch,
		log: () => {},
		shell: {
			async run(command, runOptions) {
				const line = command.join(' ')

				commands.push(line)

				if (runOptions?.input !== undefined) {
					inputs.push(runOptions.input)
				}

				// A file the command reads, as it was when the command ran.
				const file = /file:\/\/(\S+)/.exec(line)?.[1]

				if (file) {
					inputs.push(readFileSync(file, 'utf8'))
				}

				const key = Object.keys(answers).find((prefix) =>
					line.startsWith(prefix),
				)
				const entry = key === undefined ? '' : answers[key]
				const answer = Array.isArray(entry)
					? entry.length > 1
						? entry.shift()
						: entry[0]
					: entry

				if (answer instanceof Error) {
					throw answer
				}

				return answer ?? ''
			},
		},
		sleep: async (milliseconds) => {
			slept.push(milliseconds)
		},
	}

	return {
		commands,
		context,
		inputs,
		posted,
		slept,
		ups,
	}
}

const ACCOUNT = {
	'aws sts get-caller-identity': '123456789012\n',
}

/** Every secret dev reads: the declared ones, then the blueprint's. */
const EVERY_SECRET = [
	'/dev/acme/ACCESS_SECRET',
	'/dev/acme/TEST_API_KEY',
	'/dev/acme/TEST_EMAIL_DOMAIN',
	'/dev/acme/BLUEPRINT_PASSWORD',
	'/dev/acme/BLUEPRINT_SESSION_SECRET',
]

describe('upCommand', () => {
	it('stops before Pulumi while a declared secret is missing, with the command that puts it', async () => {
		const { context, ups } = fake({
			'aws ssm get-parameters': JSON.stringify([
				'/dev/acme/ACCESS_SECRET',
			]),
		})

		await expect(upCommand(context, 'dev', 'abc')).rejects.toThrow(
			'4 declared secret(s) missing in SSM for dev:\n  aws ssm put-parameter --region us-east-1 --type SecureString --name /dev/acme/TEST_API_KEY',
		)
		expect(ups).toEqual([])
	})

	it("stops before Pulumi while the blueprint's app does not exist yet: it is bootstrap's", async () => {
		const { context, ups } = fake({
			'aws ssm get-parameters': JSON.stringify(EVERY_SECRET),
		})

		await expect(upCommand(context, 'dev', 'abc')).rejects.toThrow(
			"/dev/acme/BLUEPRINT_AMPLIFY_APP_ID is missing: the blueprint's Amplify app is created by turystack-infra bootstrap",
		)
		expect(ups).toEqual([])
	})

	it('deploys the stage with the image once every secret is there', async () => {
		const { commands, context, ups } = fake({
			'aws ssm get-parameters': JSON.stringify([
				...EVERY_SECRET,
				'/dev/acme/BLUEPRINT_AMPLIFY_APP_ID',
			]),
		})

		await upCommand(context, 'dev', 'abc')

		expect(ups).toEqual([
			[
				'dev',
				'abc',
			],
		])
		expect(commands[0]).toBe(
			`aws ssm get-parameters --names ${EVERY_SECRET.join(' ')} /dev/acme/BLUEPRINT_AMPLIFY_APP_ID --query Parameters[].Name --output json`,
		)
	})
})

describe("upCommand and the storage of the workers' deploy", () => {
	const withWorkers = (context: CommandContext): CommandContext => ({
		...context,
		declaration: {
			...context.declaration,
			workers: workers({
				app: 'workers',
			}),
		},
	})
	const parameters = [
		...EVERY_SECRET,
		'/dev/acme/BLUEPRINT_AMPLIFY_APP_ID',
	]

	it("stops before Pulumi while SST's storage does not exist: it is bootstrap's", async () => {
		const { context, ups } = fake({
			'aws ssm get-parameters': JSON.stringify(parameters),
		})

		await expect(upCommand(withWorkers(context), 'dev', 'abc')).rejects.toThrow(
			'/sst/bootstrap is missing',
		)
		expect(ups).toEqual([])
	})

	it('goes on once it is there', async () => {
		const { context, ups } = fake({
			'aws ssm get-parameters': JSON.stringify([
				...parameters,
				'/sst/bootstrap',
			]),
		})

		await upCommand(withWorkers(context), 'dev', 'abc')

		expect(ups).toHaveLength(1)
	})
})

describe("upCommand with the project's own variables", () => {
	const withVariables = (context: CommandContext): CommandContext => ({
		...context,
		declaration: {
			...ACME,
			api: {
				...(ACME.api ?? (undefined as never)),
				variables: [
					{
						name: 'PARTNER_KEY',
						optional: false,
					},
					...Array.from(
						{
							length: 6,
						},
						(_, index) => ({
							name: `OPTIONAL_${index}`,
							optional: true,
						}),
					),
				],
			},
		},
	})

	it('stops while one the API does not boot without is missing', async () => {
		const { context, ups } = fake({
			'aws ssm get-parameters': JSON.stringify([
				...EVERY_SECRET,
				'/dev/acme/BLUEPRINT_AMPLIFY_APP_ID',
			]),
		})

		await expect(
			upCommand(withVariables(context), 'dev', 'abc'),
		).rejects.toThrow('/dev/acme/PARTNER_KEY')
		expect(ups).toEqual([])
	})

	it('goes on without an optional one, saying which, ten names a read', async () => {
		const { commands, context, ups } = fake({
			'aws ssm get-parameters': JSON.stringify([
				...EVERY_SECRET,
				'/dev/acme/BLUEPRINT_AMPLIFY_APP_ID',
				'/dev/acme/PARTNER_KEY',
				'/dev/acme/OPTIONAL_0',
			]),
		})
		const logged: string[] = []

		await upCommand(
			{
				...withVariables(context),
				log: (line) => logged.push(line),
			},
			'dev',
			'abc',
		)

		const reads = commands.filter((command) =>
			command.startsWith('aws ssm get-parameters'),
		)

		expect(ups).toHaveLength(1)
		expect(reads).toHaveLength(2)
		expect(logged.join('\n')).toContain('OPTIONAL_1, OPTIONAL_2')
		expect(logged.join('\n')).not.toContain('OPTIONAL_0')
	})
})

describe('upCommand on a domain bought outside AWS', () => {
	const SECRETS = JSON.stringify([
		...EVERY_SECRET,
		'/dev/acme/BLUEPRINT_AMPLIFY_APP_ID',
	])
	const ROUTE53 = {
		'aws route53 get-hosted-zone':
			'ns-1.awsdns-01.org\tns-2.awsdns-02.co.uk\tns-3.awsdns-03.com\tns-4.awsdns-04.net\n',
		'aws route53 list-hosted-zones-by-name':
			'/hostedzone/ZCREATED0123\tacme.com.\n',
		'aws ssm get-parameters': SECRETS,
	}
	const created = {
		...ACME,
		domain: {
			create: true,
			zone: 'acme.com',
		},
	}

	it('stops before Pulumi while the registrar still points elsewhere', async () => {
		const { context, ups } = fake(ROUTE53)

		await expect(
			upCommand(
				{
					...context,
					declaration: created,
					resolveNameServers: async () => [
						'ns1.registrar.example',
					],
				},
				'dev',
				'abc',
			),
		).rejects.toThrow('acme.com still answers through ns1.registrar.example')
		expect(ups).toEqual([])
	})

	it('deploys once the domain answers through its zone, and never asks for a zone it found', async () => {
		const { commands, context, ups } = fake(ROUTE53)

		await upCommand(
			{
				...context,
				declaration: created,
				resolveNameServers: async () => [
					'ns-1.awsdns-01.org',
					'ns-4.awsdns-04.net',
				],
			},
			'dev',
			'abc',
		)
		expect(ups).toHaveLength(1)

		const plain = fake({
			'aws ssm get-parameters': SECRETS,
		})

		await upCommand(
			{
				...plain.context,
				declaration: {
					...ACME,
					domain: {
						zone: 'acme.com',
					},
				},
			},
			'dev',
			'abc',
		)
		expect(plain.commands.some((line) => line.includes('route53'))).toBe(false)
		expect(commands.some((line) => line.includes('get-hosted-zone'))).toBe(true)
	})
})

describe('upCommand on the host', () => {
	const PRD_SECRETS = JSON.stringify(
		[
			'ACCESS_SECRET',
			'TEST_API_KEY',
			'TEST_EMAIL_DOMAIN',
			'BLUEPRINT_PASSWORD',
			'BLUEPRINT_SESSION_SECRET',
			'BLUEPRINT_AMPLIFY_APP_ID',
		].map((key) => `/prd/acme/${key}`),
	)

	it('stops before Pulumi until bootstrap attached the host grants to the deploy role', async () => {
		const { context, ups } = fake({
			'aws iam list-attached-role-policies':
				'prd-acme-deploy-guardrails\tprd-acme-deploy-publish\n',
			'aws ssm get-parameters': PRD_SECRETS,
		})

		await expect(
			upCommand(
				{
					...context,
					declaration: ACME_HOST,
				},
				'prd',
				'abc',
			),
		).rejects.toThrow(
			'prd runs on the host, and its deploy role does not hold prd-acme-deploy-host yet: run turystack-infra bootstrap',
		)
		expect(ups).toEqual([])
	})

	it('deploys once the host grants are attached', async () => {
		const { commands, context, ups } = fake({
			'aws iam list-attached-role-policies':
				'prd-acme-deploy-guardrails\tprd-acme-deploy-host\tprd-acme-deploy-publish\n',
			'aws ssm get-parameters': PRD_SECRETS,
		})

		await upCommand(
			{
				...context,
				declaration: ACME_HOST,
			},
			'prd',
			'abc',
		)

		expect(ups).toEqual([
			[
				'prd',
				'abc',
			],
		])
		expect(commands).toContain(
			'aws iam list-attached-role-policies --role-name prd-acme-deploy --query AttachedPolicies[].PolicyName --output text',
		)
	})
})

describe('seedCommand', () => {
	const SEEDED = {
		outputs: {
			...OUTPUTS,
			seedTaskFamily: 'dev-acme-seed',
		},
	}

	it("runs the stage's seed task, waits for it, and passes on exit 0", async () => {
		const { commands, context } = fake(
			{
				'aws ecs describe-tasks': '0\n',
				'aws ecs run-task': 'arn:task/1\n',
			},
			SEEDED,
		)

		await seedCommand(context, 'dev')

		expect(commands).toHaveLength(3)
		expect(commands[0]).toContain('--task-definition dev-acme-seed ')
	})

	it('fails with the exit code of a failed seed', async () => {
		const { context } = fake(
			{
				'aws ecs describe-tasks': '1\n',
				'aws ecs run-task': 'arn:task/1\n',
			},
			SEEDED,
		)

		await expect(seedCommand(context, 'dev')).rejects.toThrow(
			'the seed exited 1',
		)
	})

	it('refuses a stage whose API declares no seed', async () => {
		const { commands, context } = fake()

		await expect(seedCommand(context, 'dev')).rejects.toThrow('seedTaskFamily')
		expect(commands).toEqual([])
	})
})

describe('migrateCommand', () => {
	it('runs the task, waits for it, and passes on exit 0', async () => {
		const { commands, context } = fake({
			'aws ecs describe-tasks': '0\n',
			'aws ecs run-task': 'arn:task/1\n',
		})

		await migrateCommand(context, 'dev')

		expect(
			commands.map((line) => line.split(' ').slice(0, 4).join(' ')),
		).toEqual([
			'aws ecs run-task --cluster',
			'aws ecs wait tasks-stopped',
			'aws ecs describe-tasks --cluster',
		])
	})

	it('fails with the exit code of a failed migration', async () => {
		const { context } = fake({
			'aws ecs describe-tasks': '1\n',
			'aws ecs run-task': 'arn:task/1\n',
		})

		await expect(migrateCommand(context, 'dev')).rejects.toThrow(
			'the migration exited 1',
		)
	})

	it('runs the migration named, and says which one failed', async () => {
		const { commands, context } = fake(
			{
				'aws ecs describe-tasks': '1\n',
				'aws ecs run-task': 'arn:task/1\n',
			},
			{
				outputs: {
					...OUTPUTS,
					dynamodbMigrationTaskFamily: 'dev-acme-migration-dynamodb',
				},
			},
		)

		await expect(migrateCommand(context, 'dev', 'dynamodb')).rejects.toThrow(
			'Migrate DynamoDB exited 1',
		)
		expect(commands[0]).toContain(
			'--task-definition dev-acme-migration-dynamodb ',
		)
		await expect(migrateCommand(context, 'dev', 'postgres')).rejects.toThrow(
			'Migrate Postgres exited 1',
		)
		expect(commands[3]).toContain('--task-definition dev-acme-migration ')
	})

	it('runs every migration the stage has, Postgres first, when none is named', async () => {
		const { commands, context } = fake(
			{
				'aws ecs describe-tasks': '0\n',
				'aws ecs run-task': 'arn:task/1\n',
			},
			{
				outputs: {
					...OUTPUTS,
					dynamodbMigrationTaskFamily: 'dev-acme-migration-dynamodb',
				},
			},
		)

		await migrateCommand(context, 'dev')

		expect(
			commands
				.filter((line) => line.startsWith('aws ecs run-task'))
				.map((line) => / --task-definition (\S+) /.exec(line)?.[1]),
		).toEqual([
			'dev-acme-migration',
			'dev-acme-migration-dynamodb',
		])
	})

	it('asks for up first when the stage has no outputs', async () => {
		const { context } = fake(
			{},
			{
				outputs: {},
			},
		)

		await expect(migrateCommand(context, 'dev')).rejects.toThrow(
			'cluster is not in the stage',
		)
	})
})

describe('deployApiCommand', () => {
	it('registers the latest revision on the new image, moves the service, waits for it and for /health', async () => {
		const { commands, context } = fake(
			{
				...ACCOUNT,
				'aws ecs describe-task-definition': JSON.stringify({
					containerDefinitions: [
						{
							image: 'old',
							name: 'api',
						},
					],
					family: 'dev-acme-api',
					revision: 3,
				}),
				'aws ecs register-task-definition':
					'arn:task-definition/dev-acme-api:4\n',
			},
			{
				health: [
					503,
					200,
				],
			},
		)

		await deployApiCommand(context, 'dev', 'abc123')

		const registration = commands.find((line) =>
			line.startsWith('aws ecs register-task-definition'),
		)
		const file = /file:\/\/(\S+)/.exec(registration ?? '')?.[1] ?? ''

		expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
			containerDefinitions: [
				{
					image: `123456789012.dkr.ecr.us-east-1.amazonaws.com/acme-api:abc123`,
					name: 'api',
				},
			],
			family: 'dev-acme-api',
			tags: [
				{
					key: 'turystack:stage',
					value: 'dev',
				},
			],
		})
		expect(commands.slice(-2)).toEqual([
			'aws ecs update-service --cluster dev-acme-cluster --service dev-acme-api --task-definition arn:task-definition/dev-acme-api:4',
			'aws ecs wait services-stable --cluster dev-acme-cluster --services dev-acme-api',
		])
	})

	it('fails when /health never answers 200', async () => {
		const { context } = fake(
			{},
			{
				health: [],
			},
		)

		await expect(
			waitForHealth(context, 'https://api.example/health', 3),
		).rejects.toThrow('did not answer 200 in 3 attempts')
	})
})

describe('the artifacts', () => {
	it('uploads a folder of a commit under its sha', async () => {
		const { commands, context } = fake(ACCOUNT)

		await uploadArtifactCommand(context, {
			app: 'console',
			from: 'apps/console/dist',
			sha: 'abc123',
		})

		expect(commands[1]).toMatch(
			/^tar -czf \S+\/console\.tar\.gz -C apps\/console\/dist \.$/,
		)
		// Written once: S3 refuses the put with 412 when the commit already has it.
		expect(commands[2]).toMatch(
			new RegExp(
				`^aws s3api put-object --bucket ${SHARED.artifactsBucket} --key abc123/console\\.tar\\.gz --body \\S+/console\\.tar\\.gz --if-none-match \\*$`,
			),
		)
	})

	it('deploys a site from the artifact of a commit, then invalidates', async () => {
		const { commands, context } = fake(ACCOUNT)

		await deploySiteCommand(context, 'dev', {
			app: 'console',
			sha: 'abc123',
		})

		expect(
			commands.map((line) => line.split(' ').slice(0, 3).join(' ')),
		).toEqual([
			'aws sts get-caller-identity',
			'aws s3 cp',
			`tar -xzf ${commands[2]?.split(' ')[2]}`,
			'aws s3 sync',
			'aws s3 sync',
			'aws cloudfront create-invalidation',
		])
		expect(commands.at(-1)).toBe(
			'aws cloudfront create-invalidation --distribution-id E123 --paths /*',
		)
		expect(commands[1]).toContain(
			`s3://${SHARED.artifactsBucket}/abc123/console.tar.gz`,
		)
	})

	it("puts a commit's realtime authorizer from the workers artifact into the function up created, and waits for it", async () => {
		const { commands, context } = fake(ACCOUNT, {
			outputs: {
				...OUTPUTS,
				realtimeAuthorizer: 'dev-acme-realtime-authorizer-fn',
			},
		})

		context.declaration = {
			...ACME,
			realtime: realtime({
				authorizer: {
					bundle: 'dist/realtime/authorizer.mjs',
				},
			}),
			workers: workers({
				app: 'workers',
			}),
		}

		await deployRealtimeCommand(context, 'dev', 'abc123')

		const directory = /^tar -xzf \S+ -C (\S+)$/.exec(commands[2] ?? '')?.[1]

		expect(commands[1]).toContain(
			`s3://${SHARED.artifactsBucket}/abc123/workers.tar.gz`,
		)
		expect(directory).toMatch(/turystack-infra-realtime-/)
		expect(commands.slice(3)).toEqual([
			`zip -j -X -q ${directory}/authorizer.mjs.zip ${directory}/apps/workers/dist/realtime/authorizer.mjs`,
			`aws lambda update-function-code --function-name dev-acme-realtime-authorizer-fn --zip-file fileb://${directory}/authorizer.mjs.zip --output text --query CodeSha256`,
			'aws lambda wait function-updated-v2 --function-name dev-acme-realtime-authorizer-fn',
		])
	})

	it('refuses deploy-realtime without realtime, and before up created the authorizer', async () => {
		const { commands, context } = fake(ACCOUNT)

		await expect(deployRealtimeCommand(context, 'dev', 'abc')).rejects.toThrow(
			'deploy-realtime: infra/infra.ts declares no realtime (with workers)',
		)

		context.declaration = {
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

		await expect(deployRealtimeCommand(context, 'dev', 'abc')).rejects.toThrow(
			"realtimeAuthorizer is not in the stage's outputs",
		)
		expect(commands).toEqual([])
	})

	it('uploads a site on Cloudflare with its config.json, the token only in the environment', async () => {
		const { commands, context } = fake(
			{
				'aws ssm get-parameter --name /dev/acme/CLOUDFLARE_ACCOUNT_ID':
					'account\n',
				'aws ssm get-parameter --name /dev/acme/CLOUDFLARE_API_TOKEN':
					'cloudflare-token\n',
				...ACCOUNT,
			},
			{
				outputs: {
					...OUTPUTS,
					sites: {
						console: {
							bucket: 'dev-acme-site-console-abcdef',
							pagesProject: 'dev-acme-site-console',
							url: 'https://console.example',
						},
					},
				},
			},
		)
		const environments: unknown[] = []
		const { run } = context.shell

		context.shell = {
			run: (command, options) => {
				if (command.includes('wrangler')) {
					environments.push(options?.environment)
				}

				return run(command, options)
			},
		}

		await deploySiteCommand(context, 'dev', {
			app: 'console',
			sha: SHA,
		})

		const directory = /^tar -xzf \S+ -C (\S+)$/.exec(commands[2] ?? '')?.[1]

		expect(commands.slice(-4)).toEqual([
			'aws ssm get-parameter --name /dev/acme/CLOUDFLARE_ACCOUNT_ID --with-decryption --query Parameter.Value --output text',
			'aws ssm get-parameter --name /dev/acme/CLOUDFLARE_API_TOKEN --with-decryption --query Parameter.Value --output text',
			`aws s3 cp s3://dev-acme-site-console-abcdef/config.json ${directory}/config.json --only-show-errors`,
			`pnpm exec wrangler pages deploy ${directory} --project-name dev-acme-site-console --branch main --commit-hash ${SHA} --commit-dirty=true`,
		])
		expect(commands.join('\n')).not.toContain('cloudfront')
		expect(commands.join('\n')).not.toContain('cloudflare-token')
		expect(environments).toEqual([
			{
				CLOUDFLARE_ACCOUNT_ID: 'account',
				CLOUDFLARE_API_TOKEN: 'cloudflare-token',
			},
		])
		expect(readFileSync(join(directory ?? '', '_headers'), 'utf8')).toContain(
			'/assets/*',
		)
	})

	it("uploads the storage host's code after up, for the public paths alone", async () => {
		const { commands, context } = fake(
			{
				'aws ssm get-parameters': JSON.stringify([
					...EVERY_SECRET,
					'/dev/acme/BLUEPRINT_AMPLIFY_APP_ID',
					'/dev/acme/CLOUDFLARE_ACCOUNT_ID',
					'/dev/acme/CLOUDFLARE_API_TOKEN',
				]),
			},
			{
				outputs: {
					...OUTPUTS,
					storage: {
						bucket: 'dev-acme-storage-abcdef',
						pagesProject: 'dev-acme-storage',
						url: 'https://dev-static.acme.com',
					},
				},
			},
		)

		context.declaration = {
			...ACME,
			storage: {
				...storage({
					hosting: 'cloudflare',
				}),
				publicPaths: [
					'users/*/user-avatar/*',
				],
			},
		}

		await upCommand(context, 'dev', SHA)

		const [, directory = ''] =
			/^pnpm exec wrangler pages deploy (\S+) --project-name dev-acme-storage --branch main --commit-dirty=true$/.exec(
				commands.at(-1) ?? '',
			) ?? []
		const code = readFileSync(join(directory, '_worker.js'), 'utf8')

		expect(code).toContain(
			'https://dev-acme-storage-abcdef.s3.us-east-1.amazonaws.com',
		)
		expect(code).toContain('^/users/[^/]+/user-avatar/.+$')
	})

	it('publishes a site with a standby to both hostings', async () => {
		const { commands, context } = fake(ACCOUNT, {
			outputs: {
				...OUTPUTS,
				sites: {
					console: {
						bucket: 'dev-acme-site-console-abcdef',
						distribution: 'E123',
						pagesProject: 'dev-acme-site-console',
						url: 'https://console.example',
					},
				},
			},
		})

		await deploySiteCommand(context, 'dev', {
			app: 'console',
			sha: SHA,
		})

		const run = commands.join('\n')

		expect(run).toContain('aws cloudfront create-invalidation')
		expect(run).toContain('wrangler pages deploy')
	})

	it('refuses up without the Cloudflare account and token of a site hosted there', async () => {
		const { context, ups } = fake({
			'aws ssm get-parameters': JSON.stringify(EVERY_SECRET),
		})

		context.declaration = {
			...ACME,
			sites: {
				console: site({
					app: 'console',
					hosting: 'cloudflare',
				}),
			},
		}

		await expect(upCommand(context, 'dev', SHA)).rejects.toThrow(
			'CLOUDFLARE_API_TOKEN',
		)
		expect(ups).toEqual([])
	})

	it('refuses a site the stage does not have', async () => {
		const { context } = fake(ACCOUNT)

		await expect(
			deploySiteCommand(context, 'dev', {
				app: 'partner',
				sha: 'abc',
			}),
		).rejects.toThrow('sites.partner is not in the stage')
	})

	it("builds the blueprint of a commit on the stage's Amplify app: the commit set on the branch from a file, a RELEASE job, followed to SUCCEED", async () => {
		const { commands, context, inputs, slept } = fake({
			'aws amplify get-branch': JSON.stringify({
				BLUEPRINT_COMMIT: 'f'.repeat(40),
				BLUEPRINT_PASSWORD: 'password',
			}),
			'aws amplify get-job': [
				'PENDING\n',
				'RUNNING\n',
				'SUCCEED\n',
			],
			'aws amplify start-job': '12\n',
		})

		await deployBlueprintCommand(context, 'dev', SHA)

		expect(commands[0]).toBe(
			'aws amplify get-branch --app-id app-1 --branch-name main --query branch.environmentVariables --output json',
		)
		expect(commands[1]).toMatch(
			/^aws amplify update-branch --cli-input-json file:\/\/\S+\/branch\.json --output json$/,
		)
		// The secrets travel in the file, never on the command line.
		expect(commands.join('\n')).not.toContain('password')
		expect(JSON.parse(inputs[0] ?? '')).toEqual({
			appId: 'app-1',
			branchName: 'main',
			enableAutoBuild: false,
			environmentVariables: {
				BLUEPRINT_COMMIT: SHA,
				BLUEPRINT_PASSWORD: 'password',
			},
		})
		expect(commands.slice(2)).toEqual([
			`aws amplify start-job --app-id app-1 --branch-name main --job-type RELEASE --commit-id ${SHA} --commit-message turystack-infra deploy-blueprint ${SHA} --query jobSummary.jobId --output text`,
			'aws amplify get-job --app-id app-1 --branch-name main --job-id 12 --query job.summary.status --output text',
			'aws amplify get-job --app-id app-1 --branch-name main --job-id 12 --query job.summary.status --output text',
			'aws amplify get-job --app-id app-1 --branch-name main --job-id 12 --query job.summary.status --output text',
		])
		expect(slept).toEqual([
			15_000,
			15_000,
			15_000,
		])
		// The file with the secrets is gone once the branch has them.
		expect(() =>
			readFileSync(commands[1]?.split('file://')[1]?.split(' ')[0] ?? ''),
		).toThrow()
	})

	it('fails the deploy when the Amplify job fails, is cancelled or outlasts the wait', async () => {
		for (const status of [
			'FAILED',
			'CANCELLED',
		]) {
			const { context } = fake({
				'aws amplify get-branch': 'null',
				'aws amplify get-job': `${status}\n`,
				'aws amplify start-job': '3\n',
			})

			await expect(deployBlueprintCommand(context, 'dev', SHA)).rejects.toThrow(
				`Amplify job 3 of app-1/main ended ${status}`,
			)
		}

		const { commands, context, slept } = fake({
			'aws amplify get-branch': '{}',
			'aws amplify get-job': 'RUNNING\n',
			'aws amplify start-job': '4\n',
		})

		await expect(deployBlueprintCommand(context, 'dev', SHA)).rejects.toThrow(
			'did not finish in 40 minutes — the job was stopped',
		)
		expect(slept).toHaveLength(160)
		// A build left running would ship a commit no record names.
		expect(commands.at(-1)).toBe(
			'aws amplify stop-job --app-id app-1 --branch-name main --job-id 4 --output json',
		)
	})

	it('takes an unanswered status question as a blip, three in a row as a job to stop', async () => {
		const blip = fake({
			'aws amplify get-branch': '{}',
			'aws amplify get-job': [
				new Error('throttled'),
				new Error('throttled'),
				'SUCCEED\n',
			],
			'aws amplify start-job': '5\n',
		})

		await deployBlueprintCommand(blip.context, 'dev', SHA)
		expect(blip.commands.some((line) => line.includes('stop-job'))).toBe(false)

		const silent = fake({
			'aws amplify get-branch': '{}',
			'aws amplify get-job': new Error('throttled'),
			'aws amplify start-job': '6\n',
		})

		await expect(
			deployBlueprintCommand(silent.context, 'dev', SHA),
		).rejects.toThrow('did not answer for job 6 of app-1/main 3 times in a row')
		expect(silent.commands.at(-1)).toBe(
			'aws amplify stop-job --app-id app-1 --branch-name main --job-id 6 --output json',
		)
		expect(silent.slept).toHaveLength(3)
	})

	it('refuses an abbreviated sha: the build compares the full one with HEAD', async () => {
		const { commands, context } = fake()

		await expect(
			deployBlueprintCommand(context, 'dev', 'abc123'),
		).rejects.toThrow('expected a full 40-character commit sha')
		expect(commands).toEqual([])
	})

	it('builds the API image with the library Dockerfile and pushes it under the sha', async () => {
		const { commands, context, inputs } = fake({
			...ACCOUNT,
			'aws ecr get-login-password': 'secret-password',
		})
		const uri = await imageCommand(context, {
			root: '/repository',
			sha: 'abc123',
		})

		expect(uri).toBe(
			'123456789012.dkr.ecr.us-east-1.amazonaws.com/acme-api:abc123',
		)
		expect(inputs).toEqual([
			'secret-password',
		])
		expect(commands.at(-1)).toBe(`docker push ${uri}`)
		expect(commands.at(-2)).toMatch(
			new RegExp(
				`^docker build --file \\S+/Dockerfile --tag ${uri.replaceAll('.', '\\.')} /repository$`,
			),
		)
		expect(commands.join('\n')).not.toContain('secret-password')
	})

	it('keeps the API image a repeated run finds under the same sha', async () => {
		const { commands, context } = fake({
			...ACCOUNT,
			'aws ecr describe-images': 'abc123\n',
			'aws ecr get-login-password': 'secret-password',
		})

		expect(
			await imageCommand(context, {
				root: '/repository',
				sha: 'abc123',
			}),
		).toBe('123456789012.dkr.ecr.us-east-1.amazonaws.com/acme-api:abc123')
		expect(
			commands.filter((line) => /^docker (build|push)/.test(line)),
		).toEqual([])
	})
})

describe('the host images', () => {
	it('builds the API for arm64 and the Postgres image once, also arm64, when a stage runs on the host', async () => {
		const { commands, context } = fake({
			...ACCOUNT,
			'aws ecr describe-images': new Error('ImageNotFoundException'),
			'aws ecr get-login-password': 'secret-password',
		})
		const uri = await imageCommand(
			{
				...context,
				declaration: ACME_HOST,
			},
			{
				root: '/repository',
				sha: 'abc123',
			},
		)
		const tag = hostPostgresImageTag('16')
		const postgres = `123456789012.dkr.ecr.us-east-1.amazonaws.com/acme-api:${tag}`

		expect(commands.find((line) => line.endsWith(' /repository'))).toMatch(
			/^docker build --platform linux\/arm64 --file /,
		)
		expect(commands).toContain(`docker push ${uri}`)
		expect(commands.at(-1)).toBe(`docker push ${postgres}`)
		expect(commands.at(-2)).toMatch(
			new RegExp(
				`^docker build --platform linux/arm64 --file \\S+/Dockerfile\\.postgres --tag ${postgres.replaceAll('.', '\\.')} `,
			),
		)
	})

	it('keeps a Postgres image the repository already holds', async () => {
		const tag = hostPostgresImageTag('16')
		const { commands, context } = fake({
			...ACCOUNT,
			'aws ecr describe-images': `${tag}\n`,
			'aws ecr get-login-password': 'secret-password',
		})

		await imageCommand(
			{
				...context,
				declaration: ACME_HOST,
			},
			{
				root: '/repository',
				sha: 'abc123',
			},
		)

		expect(commands.filter((line) => line.startsWith('docker push'))).toEqual([
			'docker push 123456789012.dkr.ecr.us-east-1.amazonaws.com/acme-api:abc123',
		])
	})

	it('runs the migration on the host when the API runs there', async () => {
		const { commands, context } = fake(
			{
				'aws ecs describe-tasks': '0\n',
				'aws ecs run-task': 'arn:task/1\n',
			},
			{
				outputs: {
					...OUTPUTS,
					apiRuntime: 'host',
				},
			},
		)

		await migrateCommand(context, 'prd')

		expect(commands[0]).toBe(
			'aws ecs run-task --cluster dev-acme-cluster --task-definition dev-acme-migration --launch-type EC2 --query tasks[0].taskArn --output text',
		)
	})
})

describe('the deploy record', () => {
	it('appends the commit and finds the one before it for Rollback', async () => {
		const stored = JSON.stringify({
			deployments: [
				{
					at: '1',
					sha: 'aaa',
				},
				{
					at: '2',
					sha: 'bbb',
				},
			],
		})
		const { commands, context } = fake({
			...ACCOUNT,
			[`aws s3 cp s3://${SHARED.artifactsBucket}/deployments/prd.json -`]:
				stored,
		})

		expect(await previousCommand(context, 'prd')).toBe('aaa')
		expect(await currentCommand(context, 'prd')).toBe('bbb')

		await recordCommand(context, 'prd', 'ccc', '3')

		const upload = commands.at(-1) ?? ''
		const file = upload.split(' ')[3] ?? ''

		expect(upload).toContain(
			`s3://${SHARED.artifactsBucket}/deployments/prd.json`,
		)
		expect(
			(
				JSON.parse(readFileSync(file, 'utf8')) as {
					deployments: {
						sha: string
					}[]
				}
			).deployments.map((deployment) => deployment.sha),
		).toEqual([
			'aaa',
			'bbb',
			'ccc',
		])
	})

	it('refuses a rollback with nothing before the current deploy', async () => {
		const { context } = fake({
			...ACCOUNT,
			'aws s3 cp': new Error('NoSuchKey'),
		})

		await expect(previousCommand(context, 'dev')).rejects.toThrow(
			'dev has no deploy before the current one',
		)
		expect(await currentCommand(context, 'dev')).toBe('')
	})
})

describe('configJsonCommand', () => {
	it('writes the site config of the stage', async () => {
		const directory = mkdtempSync(join(tmpdir(), 'infra-config-'))

		directories.push(directory)

		const { context } = fake()
		const text = await configJsonCommand(context, 'stg', {
			app: 'console',
			out: directory,
		})

		expect(text).toBe(
			'{\n  "apiBaseUrl": "https://api.example",\n  "origins": {\n    "console": "https://console.example"\n  },\n  "stage": "stg"\n}\n',
		)
		expect(readFileSync(join(directory, 'config.json'), 'utf8')).toBe(text)
		await expect(
			configJsonCommand(context, 'stg', {
				app: 'partner',
			}),
		).rejects.toThrow('sites → partner')
	})
})

describe('configJsonCommand for the sign-in app', () => {
	it('adds the social providers whose public id the stage declares, read from SSM, and never the Facebook secret', async () => {
		const { commands, context } = fake({
			'aws ssm get-parameter --name /dev/acme/GOOGLE_CLIENT_ID':
				'abc.apps.googleusercontent.com\n',
		})
		const text = await configJsonCommand(
			{
				...context,
				declaration: {
					...context.declaration,
					secrets: [
						...context.declaration.secrets,
						'GOOGLE_CLIENT_ID',
						'FACEBOOK_APP_SECRET',
					],
				},
			},
			'dev',
			{
				app: 'auth',
			},
		)

		expect(JSON.parse(text).socialProviders).toEqual([
			{
				clientId: 'abc.apps.googleusercontent.com',
				provider: 'google',
			},
		])
		expect(commands.join('\n')).not.toContain('FACEBOOK_APP_SECRET')

		const consoleText = await configJsonCommand(
			{
				...context,
				declaration: {
					...context.declaration,
					secrets: [
						...context.declaration.secrets,
						'GOOGLE_CLIENT_ID',
					],
				},
			},
			'dev',
			{
				app: 'console',
			},
		)

		expect(JSON.parse(consoleText).socialProviders).toBeUndefined()
	})
})

describe('configJsonCommand for a site with public keys', () => {
	it('reads from SSM only the keys that site declares', async () => {
		const { context } = fake({
			'aws ssm get-parameter --name /dev/acme/STRIPE_PUBLISHABLE_KEY':
				'pk_test_1\n',
			'aws ssm get-parameters ': '["/dev/acme/STRIPE_PUBLISHABLE_KEY"]',
		})
		const declaration = {
			...context.declaration,
			sites: {
				...context.declaration.sites,
				console: site({
					app: 'console',
					publicKeys: {
						appStoreUrl: 'APP_STORE_URL',
						stripePublishableKey: 'STRIPE_PUBLISHABLE_KEY',
					},
				}),
			},
		}
		const read = async (app: string) =>
			JSON.parse(
				await configJsonCommand(
					{
						...context,
						declaration,
					},
					'dev',
					{
						app,
					},
				),
			)

		expect((await read('console')).stripePublishableKey).toBe('pk_test_1')
		// Not in SSM: left out, and nothing fails.
		expect(await read('console')).not.toHaveProperty('appStoreUrl')
		expect((await read('auth')).stripePublishableKey).toBeUndefined()
	})
})

describe('the refusals', () => {
	it('names what is missing before touching AWS', async () => {
		const { context } = fake()

		await expect(
			deployApiCommand(
				{
					...context,
					declaration: {
						...ACME,
						api: undefined,
					},
				},
				'dev',
				'abc',
			),
		).rejects.toThrow('api is not in the stage')
		await expect(
			deployBlueprintCommand(
				{
					...context,
					declaration: {
						...ACME,
						blueprint: undefined,
					},
				},
				'dev',
				'abc',
			),
		).rejects.toThrow('blueprint is not in the stage')
	})

	it('writes config.json to the exact file it is given, and deploys with no secret declared', async () => {
		const directory = mkdtempSync(join(tmpdir(), 'infra-config-file-'))

		directories.push(directory)

		const { context, ups } = fake()

		await configJsonCommand(context, 'dev', {
			app: 'console',
			out: join(directory, 'site.json'),
		})
		expect(readFileSync(join(directory, 'site.json'), 'utf8')).toContain(
			'"stage": "dev"',
		)

		await upCommand(
			{
				...context,
				declaration: {
					...ACME,
					blueprint: undefined,
					secrets: [],
				},
			},
			'prd',
			undefined,
		)
		expect(ups).toEqual([
			[
				'prd',
				undefined,
			],
		])
	})
})

describe('envCommand', () => {
	it('hands catalogued values to the job, masking the secrets first', async () => {
		const directory = mkdtempSync(join(tmpdir(), 'infra-env-'))

		directories.push(directory)

		const githubEnv = join(directory, 'env')
		const logged: string[] = []
		const { context } = fake({
			'aws ssm get-parameter --name /dev/acme/API_URL': 'https://api.example\n',
			'aws ssm get-parameter --name /dev/acme/CONSOLE_ORIGIN':
				'https://console.example\n',
			'aws ssm get-parameter --name /dev/acme/TEST_API_KEY': 'key-value\n',
		})

		context.log = (line) => logged.push(line)

		expect(
			await envCommand(context, 'dev', {
				githubEnv,
				keys: [
					'API_URL',
					'TEST_API_KEY',
					'CONSOLE_ORIGIN',
				],
			}),
		).toEqual([
			'API_URL',
			'TEST_API_KEY',
			'CONSOLE_ORIGIN',
		])
		expect(readFileSync(githubEnv, 'utf8')).toBe(
			'API_URL=https://api.example\nTEST_API_KEY=key-value\nCONSOLE_ORIGIN=https://console.example\n',
		)
		expect(logged).toEqual([
			'::add-mask::key-value',
		])
		await expect(
			envCommand(context, 'dev', {
				githubEnv,
				keys: [
					'JWT_SECRET',
				],
			}),
		).rejects.toThrow('JWT_SECRET is not in the catalogue')
	})

	it('packs only the globs asked for, from the repository root', async () => {
		const { commands, context } = fake(ACCOUNT)

		await uploadArtifactCommand(context, {
			app: 'workers',
			from: '.',
			include: [
				'apps/workers/dist',
				'packages/*/dist',
			],
			sha: 'abc123',
		})

		expect(commands[1]).toMatch(
			/^sh -c tar -czf '\S+\/workers\.tar\.gz' -C '\.' apps\/workers\/dist packages\/\*\/dist$/,
		)
	})
})

describe('blueprintAccessToken', () => {
	it('reads the token a person put, once, outside every stage', async () => {
		const { commands, context } = fake({
			'aws ssm get-parameters': 'github-token\n',
		})

		expect(await blueprintAccessToken(ACME, context.shell)).toBe('github-token')
		expect(commands).toEqual([
			'aws ssm get-parameters --region us-east-1 --names /acme/AMPLIFY_GITHUB_ACCESS_TOKEN --with-decryption --query Parameters[0].Value --output text',
		])
	})

	it('needs no token once every stage has its app, and none without a blueprint', async () => {
		const { context } = fake({
			'aws amplify list-apps':
				'dev-acme-blueprint\tstg-acme-blueprint\tprd-acme-blueprint\n',
			'aws ssm get-parameters': 'None\n',
		})

		expect(await blueprintAccessToken(ACME, context.shell)).toBeUndefined()
		expect(
			await blueprintAccessToken(
				{
					...ACME,
					blueprint: undefined,
				},
				context.shell,
			),
		).toBeUndefined()
	})

	it('stops bootstrap when the parameter cannot be read, rather than taking it for absent', async () => {
		const { context } = fake({
			'aws ssm get-parameters': new Error('AccessDenied'),
		})

		await expect(blueprintAccessToken(ACME, context.shell)).rejects.toThrow(
			'AccessDenied',
		)
	})

	it('stops with the GitHub App, the token and the parameter to put while an app is still to be created', async () => {
		const { context } = fake({
			'aws amplify list-apps': 'dev-acme-blueprint\n',
			'aws ssm get-parameters': 'None\n',
		})
		const failure = blueprintAccessToken(ACME, context.shell)

		await expect(failure).rejects.toThrow(
			'stg-acme-blueprint, prd-acme-blueprint: the blueprint',
		)
		await expect(failure).rejects.toThrow(
			'https://github.com/apps/aws-amplify-us-east-1/installations/new',
		)
		await expect(failure).rejects.toThrow(
			"aws ssm put-parameter --region us-east-1 --type SecureString --name /acme/AMPLIFY_GITHUB_ACCESS_TOKEN --value '<token>'",
		)
	})
})

describe('checkRegions', () => {
	it("reads the project's region, and us-east-1 only for a domain's certificates", async () => {
		const plain = fake()
		const withDomain = fake()

		await checkRegions(
			{
				...ACME,
				domain: undefined,
				region: 'us-east-2',
			},
			plain.context.shell,
		)
		await checkRegions(
			{
				...ACME,
				domain: {
					zone: 'acme.com',
				},
				region: 'us-east-2',
			},
			withDomain.context.shell,
		)

		expect(plain.commands).toEqual([
			'aws ecr describe-repositories --region us-east-2 --max-items 1',
		])
		expect(withDomain.commands).toEqual([
			'aws ecr describe-repositories --region us-east-2 --max-items 1',
			'aws acm list-certificates --region us-east-1 --max-items 1',
		])
	})

	it('stops with what to change when AWS refuses either', async () => {
		const declaration: InfraDeclaration = {
			...ACME,
			domain: {
				zone: 'acme.com',
			},
			region: 'us-east-2',
		}

		await expect(
			checkRegions(
				declaration,
				fake({
					'aws ecr describe-repositories': new Error('denied'),
				}).context.shell,
			),
		).rejects.toThrow('Could not read us-east-2')
		await expect(
			checkRegions(
				declaration,
				fake({
					'aws acm list-certificates': new Error('denied'),
				}).context.shell,
			),
		).rejects.toThrow('Could not read ACM in us-east-1')
	})
})

describe('checkActiveReceiptRuleSet', () => {
	/** ACME with the test inbox: `email()` and its zone. */
	const WITH_INBOX: InfraDeclaration = {
		...ACME,
		domain: {
			zone: 'acme.com',
		},
		email: email({
			identity: 'acme.com',
		}),
	}

	it('reads the rule set active in the region and passes when none is', async () => {
		const { commands, context } = fake({
			'aws ses describe-active-receipt-rule-set': 'None\n',
		})

		await expect(
			checkActiveReceiptRuleSet(WITH_INBOX, context.shell),
		).resolves.toBeUndefined()
		expect(commands).toEqual([
			'aws ses describe-active-receipt-rule-set --region us-east-1 --query Metadata.Name --output text',
		])
	})

	it("passes when the active one is the project's own, so bootstrap runs again", async () => {
		const { context } = fake({
			'aws ses describe-active-receipt-rule-set': 'acme-test-inbox\n',
		})

		await expect(
			checkActiveReceiptRuleSet(WITH_INBOX, context.shell),
		).resolves.toBeUndefined()
	})

	it('refuses while another rule set is active, naming it and what to do', async () => {
		const { context } = fake({
			'aws ses describe-active-receipt-rule-set': 'other-test-inbox\n',
		})
		const failure = checkActiveReceiptRuleSet(WITH_INBOX, context.shell)

		await expect(failure).rejects.toThrow(
			'SES receipt rule set other-test-inbox is active in us-east-1',
		)
		await expect(failure).rejects.toThrow(
			'bootstrap would replace it with acme-test-inbox',
		)
		await expect(failure).rejects.toThrow(
			'aws ses set-active-receipt-rule-set --region us-east-1',
		)
	})

	it('stops when the active rule set cannot be read, rather than taking the region for free', async () => {
		const { context } = fake({
			'aws ses describe-active-receipt-rule-set': new Error('AccessDenied'),
		})

		await expect(
			checkActiveReceiptRuleSet(WITH_INBOX, context.shell),
		).rejects.toThrow('AccessDenied')
	})

	it('asks SES nothing without the test inbox: no email(), or no domain', async () => {
		const { commands, context } = fake({
			'aws ses describe-active-receipt-rule-set': 'other-test-inbox\n',
		})

		await checkActiveReceiptRuleSet(ACME, context.shell)
		await checkActiveReceiptRuleSet(
			{
				...WITH_INBOX,
				domain: undefined,
			},
			context.shell,
		)
		await checkActiveReceiptRuleSet(
			{
				...WITH_INBOX,
				email: undefined,
			},
			context.shell,
		)
		expect(commands).toEqual([])
	})
})

describe('mobileUploadCommand', () => {
	/** A repository with one native app at `version`, and its release folder. */
	function repository(version: unknown, files: string[]) {
		const root = mkdtempSync(join(tmpdir(), 'infra-mobile-'))

		directories.push(root)
		mkdirSync(join(root, 'apps/customer-ios/release'), {
			recursive: true,
		})
		writeFileSync(
			join(root, 'apps/customer-ios/package.json'),
			JSON.stringify({
				name: '@acme/customer-ios',
				version,
			}),
		)

		for (const file of files) {
			writeFileSync(join(root, 'apps/customer-ios/release', file), 'bytes')
		}

		return root
	}

	it("writes every file of the release once, under the stage, the platform and the app's version plus the run's number", async () => {
		const root = repository('1.4.0', [
			'CustomerApp.ipa',
			'CustomerApp.app.dSYM.zip',
		])
		const { commands, context } = fake(ACCOUNT)

		expect(
			await mobileUploadCommand(context, 'dev', {
				app: 'customer-ios',
				build: '87',
				from: join(root, 'apps/customer-ios/release'),
				platform: 'ios',
				root,
			}),
		).toEqual([
			'dev/ios/1.4.0+87/CustomerApp.app.dSYM.zip',
			'dev/ios/1.4.0+87/CustomerApp.ipa',
		])
		expect(commands.slice(1)).toEqual([
			`aws s3api put-object --bucket ${SHARED.mobileArtifactsBucket} --key dev/ios/1.4.0+87/CustomerApp.app.dSYM.zip --body ${root}/apps/customer-ios/release/CustomerApp.app.dSYM.zip --if-none-match *`,
			`aws s3api put-object --bucket ${SHARED.mobileArtifactsBucket} --key dev/ios/1.4.0+87/CustomerApp.ipa --body ${root}/apps/customer-ios/release/CustomerApp.ipa --if-none-match *`,
		])
	})

	it('refuses a build number that is not the run number, a version the stores would not take and an empty release, before touching AWS', async () => {
		const upload = (root: string, build = '87') => {
			const { commands, context } = fake(ACCOUNT)

			return {
				commands,
				result: mobileUploadCommand(context, 'dev', {
					app: 'customer-ios',
					build,
					from: join(root, 'apps/customer-ios/release'),
					platform: 'ios',
					root,
				}),
			}
		}
		const released = repository('1.4.0', [
			'CustomerApp.ipa',
		])

		await expect(upload(released, 'v87').result).rejects.toThrow(
			"--build v87: expected the run's number",
		)
		await expect(
			upload(
				repository('1.4.0-beta', [
					'CustomerApp.ipa',
				]),
			).result,
		).rejects.toThrow('version "1.4.0-beta" — expected <major>.<minor>.<patch>')
		await expect(
			upload(
				repository(undefined, [
					'CustomerApp.ipa',
				]),
			).result,
		).rejects.toThrow('version undefined')

		const empty = upload(repository('1.4.0', []))

		await expect(empty.result).rejects.toThrow('no file to store')
		expect(empty.commands).toEqual([])
	})
})

describe('mobileSigningCommand', () => {
	const ANDROID_SECRET = {
		keyAlias: 'upload',
		keyPassword: 'key-password',
		keystore: Buffer.from('keystore-bytes').toString('base64'),
		keystorePassword: 'store-password',
	}
	const IOS_SECRET = {
		certificate: Buffer.from('p12-bytes').toString('base64'),
		certificatePassword: 'certificate-password',
		provisioningProfiles: [
			Buffer.from('profile-one').toString('base64'),
			Buffer.from('profile-two').toString('base64'),
		],
	}

	function runner() {
		const directory = mkdtempSync(join(tmpdir(), 'infra-signing-'))

		directories.push(directory)
		mkdirSync(join(directory, 'temp'))
		mkdirSync(join(directory, 'home'))

		return {
			directory: join(directory, 'temp'),
			githubEnv: join(directory, 'env'),
			home: join(directory, 'home'),
		}
	}

	it("writes the stage's keystore for the release build and hands its path, alias and masked passwords to the job", async () => {
		const paths = runner()
		const logged: string[] = []
		const { commands, context } = fake({
			'aws secretsmanager get-secret-value --secret-id dev/acme/signing/customer-android': `${JSON.stringify(ANDROID_SECRET)}\n`,
		})

		context.log = (line) => logged.push(line)

		expect(
			await mobileSigningCommand(context, 'dev', {
				app: 'customer-android',
				platform: 'android',
				...paths,
			}),
		).toEqual([
			'ANDROID_SIGNING_KEYSTORE_FILE',
			'ANDROID_SIGNING_KEYSTORE_PASSWORD',
			'ANDROID_SIGNING_KEY_ALIAS',
			'ANDROID_SIGNING_KEY_PASSWORD',
		])
		expect(commands).toEqual([
			'aws secretsmanager get-secret-value --secret-id dev/acme/signing/customer-android --query SecretString --output text',
		])
		expect(logged).toEqual([
			'::add-mask::key-password',
			'::add-mask::store-password',
		])

		const keystore = join(paths.directory, 'customer-android.keystore')

		expect(readFileSync(keystore, 'utf8')).toBe('keystore-bytes')
		expect(readFileSync(paths.githubEnv, 'utf8')).toBe(
			`ANDROID_SIGNING_KEYSTORE_FILE=${keystore}\nANDROID_SIGNING_KEYSTORE_PASSWORD=store-password\nANDROID_SIGNING_KEY_ALIAS=upload\nANDROID_SIGNING_KEY_PASSWORD=key-password\n`,
		)
	})

	it('imports the certificate into a keychain of the run, first in the search list, and puts each profile where Xcode reads them', async () => {
		const paths = runner()
		const logged: string[] = []
		const { commands, context } = fake({
			'aws secretsmanager get-secret-value --secret-id dev/acme/signing/customer-ios':
				JSON.stringify(IOS_SECRET),
			'security list-keychains -d user':
				'    "/Users/runner/Library/Keychains/login.keychain-db"\n',
		})

		context.log = (line) => logged.push(line)

		expect(
			await mobileSigningCommand(context, 'dev', {
				app: 'customer-ios',
				platform: 'ios',
				...paths,
			}),
		).toEqual([
			'IOS_SIGNING_KEYCHAIN',
		])

		const keychain = join(paths.directory, 'customer-ios-signing.keychain-db')
		const certificate = join(paths.directory, 'customer-ios-signing.p12')
		const keychainPassword = logged[1]?.replace('::add-mask::', '') ?? ''

		// Both passwords are masked before any command prints them.
		expect(logged).toEqual([
			'::add-mask::certificate-password',
			`::add-mask::${keychainPassword}`,
		])
		expect(keychainPassword).toMatch(/^[0-9a-f]{64}$/)
		expect(commands.slice(1)).toEqual([
			`security create-keychain -p ${keychainPassword} ${keychain}`,
			`security set-keychain-settings -lut 21600 ${keychain}`,
			`security unlock-keychain -p ${keychainPassword} ${keychain}`,
			`security import ${certificate} -P certificate-password -A -t cert -f pkcs12 -k ${keychain}`,
			`security set-key-partition-list -S apple-tool:,apple: -s -k ${keychainPassword} ${keychain}`,
			'security list-keychains -d user',
			`security list-keychains -d user -s ${keychain} /Users/runner/Library/Keychains/login.keychain-db`,
		])
		expect(readFileSync(certificate, 'utf8')).toBe('p12-bytes')

		const profiles = join(paths.home, PROVISIONING_PROFILES_DIRECTORY)

		expect(
			readFileSync(join(profiles, 'customer-ios-1.mobileprovision'), 'utf8'),
		).toBe('profile-one')
		expect(
			readFileSync(join(profiles, 'customer-ios-2.mobileprovision'), 'utf8'),
		).toBe('profile-two')
		expect(readFileSync(paths.githubEnv, 'utf8')).toBe(
			`IOS_SIGNING_KEYCHAIN=${keychain}\n`,
		)
	})

	it('names the secret and every field it lacks, and installs nothing', async () => {
		const paths = runner()
		const { commands, context } = fake({
			'aws secretsmanager get-secret-value --secret-id dev/acme/signing/customer-android':
				'not json',
			'aws secretsmanager get-secret-value --secret-id dev/acme/signing/customer-ios':
				JSON.stringify({
					certificate: IOS_SECRET.certificate,
					provisioningProfiles: [],
				}),
		})

		await expect(
			mobileSigningCommand(context, 'dev', {
				app: 'customer-ios',
				platform: 'ios',
				...paths,
			}),
		).rejects.toThrow(
			'dev/acme/signing/customer-ios: missing certificatePassword, provisioningProfiles',
		)
		await expect(
			mobileSigningCommand(context, 'dev', {
				app: 'customer-android',
				platform: 'android',
				...paths,
			}),
		).rejects.toThrow('dev/acme/signing/customer-android: not a JSON object')
		expect(
			commands.every((line) => line.startsWith('aws secretsmanager')),
		).toBe(true)
		expect(existsSync(paths.githubEnv)).toBe(false)
	})
})

describe('mobilePublishCommand', () => {
	const PRIVATE_KEY =
		'-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMG\n-----END PRIVATE KEY-----'
	const SERVICE_ACCOUNT = JSON.stringify({
		client_email: 'publisher@acme.iam.gserviceaccount.com',
		private_key:
			'-----BEGIN PRIVATE KEY-----\nGOOGLEKEY\n-----END PRIVATE KEY-----\n',
		private_key_id: 'key-id-123',
		type: 'service_account',
	})

	/** A run's directory and a release folder holding `files`. */
	function release(files: string[]) {
		const root = mkdtempSync(join(tmpdir(), 'infra-publish-'))

		directories.push(root)
		mkdirSync(join(root, 'temp'))
		mkdirSync(join(root, 'release'))

		for (const file of files) {
			writeFileSync(join(root, 'release', file), 'bytes')
		}

		return {
			directory: join(root, 'temp'),
			from: join(root, 'release'),
		}
	}

	function stores(stage: 'dev' | 'prd') {
		return {
			[`aws ssm get-parameter --name /${stage}-mobile/acme/APP_STORE_CONNECT_API_KEY`]:
				Buffer.from(PRIVATE_KEY).toString('base64'),
			[`aws ssm get-parameter --name /${stage}-mobile/acme/APP_STORE_CONNECT_ISSUER_ID`]:
				'issuer-uuid\n',
			[`aws ssm get-parameter --name /${stage}-mobile/acme/APP_STORE_CONNECT_KEY_ID`]:
				'KEY123\n',
			[`aws ssm get-parameter --name /${stage}-mobile/acme/GOOGLE_PLAY_SERVICE_ACCOUNT`]:
				Buffer.from(SERVICE_ACCOUNT).toString('base64'),
		}
	}

	it("uploads dev's iOS build to TestFlight with the stage's App Store Connect key, every key line masked first", async () => {
		const paths = release([
			'CustomerApp.ipa',
			'CustomerApp.app.dSYM.zip',
		])
		const logged: string[] = []
		const { commands, context } = fake(stores('dev'))

		context.log = (line) => logged.push(line)

		const keyFile = join(paths.directory, 'customer-ios-app-store-connect.json')

		expect(
			await mobilePublishCommand(context, 'dev', {
				app: 'customer-ios',
				identifier: 'com.acme.customer.dev',
				platform: 'ios',
				...paths,
			}),
		).toEqual([
			'fastlane',
			'pilot',
			'upload',
			'--api_key_path',
			keyFile,
			'--app_identifier',
			'com.acme.customer.dev',
			'--ipa',
			join(paths.from, 'CustomerApp.ipa'),
			'--skip_waiting_for_build_processing',
			'true',
		])
		expect(commands.at(-1)).toMatch(/^fastlane pilot upload /)
		expect(JSON.parse(readFileSync(keyFile, 'utf8'))).toEqual({
			in_house: false,
			issuer_id: 'issuer-uuid',
			key: PRIVATE_KEY,
			key_id: 'KEY123',
		})
		expect(statSync(keyFile).mode & 0o777).toBe(0o600)
		// The key's every line is masked before fastlane runs or anything prints.
		expect(logged.slice(0, 4)).toEqual([
			`::add-mask::${Buffer.from(PRIVATE_KEY).toString('base64')}`,
			'::add-mask::-----BEGIN PRIVATE KEY-----',
			'::add-mask::MIGTAgEAMBMG',
			'::add-mask::-----END PRIVATE KEY-----',
		])
		expect(logged.at(-1)).toBe('customer-ios: sent to TestFlight')
	})

	it("submits prd's iOS build for App Store review, released by a person, the listing untouched", async () => {
		const paths = release([
			'CustomerApp.ipa',
		])
		const { context } = fake(stores('prd'))

		expect(
			await mobilePublishCommand(context, 'prd', {
				app: 'customer-ios',
				identifier: 'com.acme.customer',
				platform: 'ios',
				...paths,
			}),
		).toEqual([
			'fastlane',
			'deliver',
			'--api_key_path',
			join(paths.directory, 'customer-ios-app-store-connect.json'),
			'--app_identifier',
			'com.acme.customer',
			'--ipa',
			join(paths.from, 'CustomerApp.ipa'),
			'--submit_for_review',
			'true',
			'--automatic_release',
			'false',
			'--skip_metadata',
			'true',
			'--skip_screenshots',
			'true',
			'--force',
			'true',
		])
	})

	it("sends Android's dev build to the internal track and prd's to a production draft, with the stage's service account masked", async () => {
		const logged: string[] = []
		const dev = release([
			'app-release.aab',
		])
		const { context } = fake({
			...stores('dev'),
			...stores('prd'),
		})

		context.log = (line) => logged.push(line)

		const internal = await mobilePublishCommand(context, 'dev', {
			app: 'customer-android',
			identifier: 'com.acme.customer.dev',
			platform: 'android',
			...dev,
		})
		const keyFile = join(dev.directory, 'customer-android-google-play.json')

		expect(internal).toEqual([
			'fastlane',
			'supply',
			'--json_key',
			keyFile,
			'--package_name',
			'com.acme.customer.dev',
			'--aab',
			join(dev.from, 'app-release.aab'),
			'--track',
			'internal',
			'--release_status',
			'completed',
			'--skip_upload_metadata',
			'true',
			'--skip_upload_changelogs',
			'true',
			'--skip_upload_images',
			'true',
			'--skip_upload_screenshots',
			'true',
		])
		expect(readFileSync(keyFile, 'utf8')).toBe(SERVICE_ACCOUNT)
		expect(logged).toEqual(
			expect.arrayContaining([
				'::add-mask::GOOGLEKEY',
				'::add-mask::key-id-123',
			]),
		)

		const production = await mobilePublishCommand(context, 'prd', {
			app: 'customer-android',
			identifier: 'com.acme.customer',
			platform: 'android',
			...release([
				'app-release.aab',
			]),
		})

		expect(production.slice(8, 12)).toEqual([
			'--track',
			'production',
			'--release_status',
			'draft',
		])
	})

	it('publishes nothing from stg, nor without exactly one release file, nor to an identifier no store takes, before reading a credential', async () => {
		const { commands, context } = fake(stores('dev'))
		const publish = (
			stage: Stage,
			files: string[],
			identifier = 'com.acme.customer.dev',
		) =>
			mobilePublishCommand(context, stage, {
				app: 'customer-ios',
				identifier,
				platform: 'ios',
				...release(files),
			})

		await expect(
			publish('stg', [
				'CustomerApp.ipa',
			]),
		).rejects.toThrow('--stage stg: its build is stored, never published')
		await expect(publish('dev', [])).rejects.toThrow(
			'expected one .ipa, found 0',
		)
		await expect(
			publish('dev', [
				'a.ipa',
				'b.ipa',
			]),
		).rejects.toThrow('expected one .ipa, found 2')
		await expect(
			publish(
				'dev',
				[
					'CustomerApp.ipa',
				],
				'Acme Customer',
			),
		).rejects.toThrow('--identifier Acme Customer: expected a reverse-DNS id')
		expect(commands).toEqual([])
	})
})
