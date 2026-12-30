import { describe, expect, it } from 'vitest'

import { ACME, ACME_HOST } from './__fixtures__/declaration.js'
import {
	accountFindings,
	accountReport,
	refusedDistribution,
} from './account.js'
import { CommandFailure, type Shell } from './commands.js'
import {
	email,
	type InfraDeclaration,
	service,
	workers,
} from './declaration.js'

const UNVERIFIED =
	'An error occurred (AccessDenied) when calling the CreateDistribution operation: Your account must be verified before you can add new CloudFront resources.'

/** An account AWS has freed; `answers` changes what one command gets. */
function aws(answers: Record<string, string | Error> = {}) {
	const commands: string[] = []
	const all: Record<string, string | Error> = {
		...answers,
		'aws cloudfront create-distribution':
			answers['aws cloudfront create-distribution'] ??
			refused('An error occurred (InvalidViewerCertificate): no certificate'),
		'aws service-quotas': answers['aws service-quotas'] ?? '1000.0\n',
		'aws sesv2 get-account': answers['aws sesv2 get-account'] ?? 'True\n',
		'aws sts get-caller-identity':
			answers['aws sts get-caller-identity'] ?? '123456789012\n',
	}
	const shell: Shell = {
		async run(command) {
			const line = command.join(' ')

			commands.push(line)

			const key = Object.keys(all).find((prefix) => line.startsWith(prefix))
			const answer = key === undefined ? '' : all[key]

			if (answer instanceof Error) {
				throw answer
			}

			return answer ?? ''
		},
	}

	return {
		commands,
		shell,
	}
}

function refused(output: string): CommandFailure {
	return new CommandFailure('aws exited 254', output)
}

const WITH_EVERYTHING: InfraDeclaration = {
	...ACME,
	email: email({
		identity: 'acme.com',
	}),
	workers: workers({
		app: 'workers',
	}),
}

async function stateOf(
	name: string,
	answers: Record<string, string | Error>,
	declaration: InfraDeclaration = WITH_EVERYTHING,
) {
	const findings = await accountFindings(declaration, aws(answers).shell)

	return findings.find((finding) => finding.name === name)
}

describe('accountFindings', () => {
	it('finds an account AWS has freed ready for everything the project uses', async () => {
		const findings = await accountFindings(WITH_EVERYTHING, aws().shell)

		expect(findings.map(({ name }) => name)).toEqual(
			expect.arrayContaining([
				'API Gateway',
				'CloudFront',
				'EventBridge',
				'Lambda',
				'SES',
				'SQS',
			]),
		)
		expect(findings.filter(({ state }) => state !== 'ready')).toEqual([])
	})

	it('tells an account CloudFront has not verified, with a request that can create nothing', async () => {
		const finding = await stateOf('CloudFront', {
			'aws cloudfront create-distribution': refused(UNVERIFIED),
		})

		expect(finding?.state).toBe('blocked')
		expect(finding?.detail).toContain("hosting: 'cloudflare'")

		const probe = JSON.parse(refusedDistribution('123456789012').at(-1) ?? '')

		expect(probe.Enabled).toBe(false)
		expect(probe.ViewerCertificate.ACMCertificateArn).toContain(
			'certificate/00000000-0000-0000-0000-000000000000',
		)
	})

	it('does not guess what it could not read', async () => {
		expect(
			await stateOf('CloudFront', {
				'aws cloudfront create-distribution': refused('not authorized'),
			}),
		).toMatchObject({
			detail: 'not authorized',
			state: 'unknown',
		})
		expect(
			await stateOf('CloudFront', {
				'aws sts get-caller-identity': refused('expired token'),
			}),
		).toMatchObject({
			state: 'unknown',
		})
		expect(
			await stateOf('SES', {
				'aws sesv2 get-account': refused('not authorized'),
			}),
		).toMatchObject({
			state: 'unknown',
		})
		expect(
			await stateOf('Lambda', {
				'aws service-quotas': new Error('no network'),
			}),
		).toMatchObject({
			detail: 'Error: no network',
			state: 'unknown',
		})
	})

	it("tells SES's sandbox and a cut-down Lambda, and a service that refuses", async () => {
		expect(
			await stateOf('SES', {
				'aws sesv2 get-account': 'False\n',
			}),
		).toMatchObject({
			state: 'blocked',
		})
		expect(
			await stateOf('Lambda', {
				'aws service-quotas': '10.0\n',
			}),
		).toMatchObject({
			state: 'limited',
		})
		expect(
			await stateOf('SQS', {
				'aws sqs': refused('SubscriptionRequiredException'),
			}),
		).toMatchObject({
			state: 'blocked',
		})
	})

	it('counts the vCPUs of the hosts, and of the API on Fargate', async () => {
		expect(
			await stateOf(
				'EC2',
				{
					'aws service-quotas': '1.0\n',
				},
				ACME_HOST,
			),
		).toMatchObject({
			state: 'blocked',
		})
		expect(await stateOf('EC2', {}, ACME_HOST)).toMatchObject({
			state: 'ready',
		})

		const onFargate = {
			...ACME,
			api: service({
				app: 'api',
				migrate: 'x',
				runtime: 'fargate',
			}),
		}

		expect(
			await stateOf(
				'Fargate',
				{
					'aws service-quotas': '1.0\n',
				},
				onFargate,
			),
		).toMatchObject({
			state: 'limited',
		})
		expect(await stateOf('Fargate', {}, onFargate)).toMatchObject({
			state: 'ready',
		})
	})

	it('asks only about what the project uses', async () => {
		const { commands, shell } = aws()

		await accountFindings(
			{
				...ACME,
				api: undefined,
				blueprint: undefined,
				database: undefined,
				domain: undefined,
				email: undefined,
				pages: undefined,
				sites: {},
				storage: undefined,
				workers: undefined,
			},
			shell,
		)

		expect(commands.every((line) => line.startsWith('aws ecr'))).toBe(true)
	})
})

describe('accountReport', () => {
	it('puts what is blocked first', () => {
		expect(
			accountReport([
				{
					detail: 'answers',
					name: 'SQS',
					state: 'ready',
				},
				{
					detail: '10 at once',
					name: 'Lambda',
					state: 'limited',
				},
				{
					detail: 'in the sandbox',
					name: 'SES',
					state: 'blocked',
				},
			]),
		).toBe('✗ SES: in the sandbox\n! Lambda: 10 at once\n✓ SQS: answers')
	})
})
