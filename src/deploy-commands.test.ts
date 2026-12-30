import { spawn } from 'node:child_process'
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
	apiDockerfile,
	apiStartCommand,
	missingSecretsMessage,
	previousDeployment,
	recordDeployment,
	rollBackDeployment,
	runMigrationTask,
	syncSite,
	taskDefinitionWithImage,
} from './deploy-commands.js'

describe('taskDefinitionWithImage', () => {
	it('keeps the latest revision but its image, drops what ECS refuses, and tags the stage', () => {
		expect(
			taskDefinitionWithImage(
				{
					compatibilities: [
						'FARGATE',
					],
					containerDefinitions: [
						{
							environment: [],
							image: 'repo:old',
							name: 'api',
						},
						{
							image: 'sidecar:1',
							name: 'sidecar',
						},
					],
					cpu: '512',
					family: 'dev-acme-api',
					registeredAt: 'yesterday',
					requiresAttributes: [],
					revision: 7,
					status: 'ACTIVE',
					taskDefinitionArn: 'arn:old',
				},
				'repo:new',
				'dev',
			),
		).toEqual({
			containerDefinitions: [
				{
					environment: [],
					image: 'repo:new',
					name: 'api',
				},
				{
					image: 'sidecar:1',
					name: 'sidecar',
				},
			],
			cpu: '512',
			family: 'dev-acme-api',
			tags: [
				{
					key: 'turystack:stage',
					value: 'dev',
				},
			],
		})
	})
})

describe('the deploy record', () => {
	it('appends a new commit once and finds the one before the current', () => {
		const first = recordDeployment(undefined, 'aaa', '1')
		const twice = recordDeployment(first, 'aaa', '2')
		const second = recordDeployment(twice, 'bbb', '3')

		expect(twice).toEqual(first)
		expect(previousDeployment(second)).toBe('aaa')
		expect(previousDeployment(first)).toBeUndefined()
		expect(previousDeployment(undefined)).toBeUndefined()

		let record = second

		for (let index = 0; index < 60; index += 1) {
			record = recordDeployment(record, `sha-${index}`, String(index))
		}

		expect(record.deployments).toHaveLength(50)
		expect(record.deployments.at(-1)?.sha).toBe('sha-59')
	})
})

describe('rollBackDeployment', () => {
	it('drops what came after the commit rolled back to, so the next rollback goes further back', () => {
		let record = recordDeployment(undefined, 'aaa', '1')

		record = recordDeployment(record, 'bbb', '2')
		record = recordDeployment(record, 'ccc', '3')

		const rolled = rollBackDeployment(record, 'bbb')

		expect(rolled.deployments.map((deployment) => deployment.sha)).toEqual([
			'aaa',
			'bbb',
		])
		expect(previousDeployment(rolled)).toBe('aaa')
		expect(() => rollBackDeployment(record, 'zzz')).toThrow(
			'zzz was never deployed to this stage',
		)
	})
})

describe('the AWS CLI calls', () => {
	it('syncs a site around its config.json, assets immutable, the rest revalidated', () => {
		const [assets, rest] = syncSite({
			bucket: 'dev-acme-site-console-abcdef',
			directory: '/tmp/site',
		})

		expect(assets).toEqual([
			'aws',
			's3',
			'sync',
			'/tmp/site',
			's3://dev-acme-site-console-abcdef',
			'--exclude',
			'*',
			'--include',
			'assets/*',
			'--cache-control',
			'public, max-age=31536000, immutable',
		])
		expect(rest).toContain('--delete')
		expect(rest?.join(' ')).toContain('--exclude config.json')
		expect(rest?.join(' ')).toContain('--cache-control no-cache')
	})

	it('runs the migration in the private subnets without a public address', () => {
		expect(
			runMigrationTask({
				cluster: 'dev-acme-cluster',
				family: 'dev-acme-migration',
				securityGroup: 'sg-1',
				subnets: [
					'subnet-1',
					'subnet-2',
				],
			}),
		).toContain(
			'awsvpcConfiguration={subnets=[subnet-1,subnet-2],securityGroups=[sg-1],assignPublicIp=DISABLED}',
		)
	})

	it('runs the migration on the host, in bridge mode, when the API runs there', () => {
		expect(
			runMigrationTask({
				cluster: 'prd-acme-cluster',
				family: 'prd-acme-migration',
				launchType: 'EC2',
			}),
		).toEqual([
			'aws',
			'ecs',
			'run-task',
			'--cluster',
			'prd-acme-cluster',
			'--task-definition',
			'prd-acme-migration',
			'--launch-type',
			'EC2',
			'--query',
			'tasks[0].taskArn',
			'--output',
			'text',
		])
	})

	it('prints the put-parameter command of every missing secret', () => {
		expect(
			missingSecretsMessage({
				missing: [
					'ACCESS_SECRET',
				],
				project: 'acme',
				region: 'us-east-1',
				stage: 'stg',
			}),
		).toBe(
			[
				'1 declared secret(s) missing in SSM for stg:',
				"  aws ssm put-parameter --region us-east-1 --type SecureString --name /stg/acme/ACCESS_SECRET --value '<value>'",
			].join('\n'),
		)
	})

	it('packages the API from the whole repository and starts it from its folder', () => {
		const dockerfile = apiDockerfile({
			app: 'api',
			deregistrationDelaySeconds: 15,
			node: '24',
			port: 3000,
		})

		const [build = '', run = ''] = dockerfile.split('\n\n')

		// The API and what it depends on: no other app is installed or built.
		expect(build).toContain(
			'RUN pnpm install --frozen-lockfile --filter "{./apps/api}..."\n',
		)
		expect(build).toContain(
			'RUN pnpm --filter "{./apps/api}..." run --if-present build\n',
		)
		expect(build).toContain(
			'pnpm install --prod --offline --frozen-lockfile --filter "{./apps/api}..."\n',
		)
		// What runs is the release alone, never the repository it was built in.
		expect(run.match(/^COPY .*$/gm)).toEqual([
			'COPY --from=build /release .',
		])
		expect(dockerfile).not.toContain('pnpm build')
		expect(dockerfile).toContain('WORKDIR /repository/apps/api')
		expect(dockerfile).toContain(`CMD ${JSON.stringify(apiStartCommand(15))}`)
		expect(dockerfile.startsWith('FROM node:24-slim AS build\n')).toBe(true)
	})

	it('holds SIGTERM until the task is out of Cloud Map, then lets the API drain and exits with its status', () => {
		const directory = mkdtempSync(join(tmpdir(), 'infra-start-'))
		const app = join(directory, 'dist')

		mkdirSync(app)
		// A stand-in for the API: it records the signal, drains for a moment, exits 3.
		writeFileSync(
			join(app, 'main.js'),
			"process.on('SIGTERM', () => { require('node:fs').writeFileSync('signalled', String(Date.now())); setTimeout(() => process.exit(3), 200) }); setInterval(() => {}, 1000)",
		)

		const [shell, flag, script] = apiStartCommand(1)
		const started = Date.now()
		const child = spawn(
			shell ?? '',
			[
				flag ?? '',
				script ?? '',
			],
			{
				cwd: directory,
			},
		)

		return new Promise<void>((resolve, reject) => {
			setTimeout(() => child.kill('SIGTERM'), 300)
			child.on('exit', (code) => {
				try {
					const signalledAt = Number(
						readFileSync(join(directory, 'signalled'), 'utf8'),
					)

					expect(code).toBe(3)
					// The signal reached Node a deregistration delay after the stop.
					expect(signalledAt - started).toBeGreaterThanOrEqual(1200)
					rmSync(directory, {
						force: true,
						recursive: true,
					})
					resolve()
				} catch (error) {
					reject(error)
				}
			})
		})
	})
})
