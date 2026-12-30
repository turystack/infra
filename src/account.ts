import { CommandFailure, type Shell } from './commands.js'
import {
	apiRuntime,
	databaseRuntime,
	declaredStages,
	forStage,
	type InfraDeclaration,
	siteHostings,
	stageUsesHost,
} from './declaration.js'
import type { Command } from './deploy-commands.js'

/** What AWS lets the account do, for one thing the declaration uses. */
export type AccountFinding = {
	detail: string
	name: string
	/**
	 * `blocked`: the deploy, or something it serves, fails until AWS frees it.
	 * `limited`: it works, and stops working under load. `unknown`: AWS did
	 * not say.
	 */
	state: 'blocked' | 'limited' | 'ready' | 'unknown'
}

/** Lambda's default for an account AWS did not cut down. */
const DEFAULT_LAMBDA_CONCURRENCY = 1000

/** The least a host has: every instance type it takes has two vCPUs or more. */
const HOST_VCPUS = 2

const QUOTA_CASE =
	'ask for more in Service Quotas; a new account may wait days for the answer'

function quota(service: string, code: string, region: string): Command {
	return [
		'aws',
		'service-quotas',
		'get-service-quota',
		'--region',
		region,
		'--service-code',
		service,
		'--quota-code',
		code,
		'--query',
		'Quota.Value',
		'--output',
		'text',
	]
}

/**
 * A distribution CloudFront always refuses: it names a certificate that does
 * not exist, so nothing is created whatever the account may do. AWS has no
 * read that tells an account it has not verified, and answers that before it
 * looks at the certificate.
 */
export function refusedDistribution(account: string): Command {
	return [
		'aws',
		'cloudfront',
		'create-distribution',
		'--distribution-config',
		JSON.stringify({
			Aliases: {
				Items: [
					'account-check.invalid',
				],
				Quantity: 1,
			},
			CallerReference: 'turystack-account-check',
			Comment: 'turystack-infra account: refused by design',
			DefaultCacheBehavior: {
				// AWS's managed CachingOptimized.
				CachePolicyId: '658327ea-f89d-4fab-a63d-7e88639e58f6',
				TargetOriginId: 'none',
				ViewerProtocolPolicy: 'https-only',
			},
			Enabled: false,
			Origins: {
				Items: [
					{
						CustomOriginConfig: {
							HTTPPort: 80,
							HTTPSPort: 443,
							OriginProtocolPolicy: 'https-only',
						},
						DomainName: 'example.com',
						Id: 'none',
					},
				],
				Quantity: 1,
			},
			ViewerCertificate: {
				ACMCertificateArn: `arn:aws:acm:us-east-1:${account}:certificate/00000000-0000-0000-0000-000000000000`,
				MinimumProtocolVersion: 'TLSv1.2_2021',
				SSLSupportMethod: 'sni-only',
			},
		}),
	]
}

/** One read of each service the declaration uses: whether AWS answers it at all. */
function reads(declaration: InfraDeclaration): {
	command: string[]
	name: string
}[] {
	const stages = declaredStages(declaration)

	return [
		{
			command: [
				'ecr',
				'describe-repositories',
				'--max-items',
				'1',
			],
			name: `Region ${declaration.region}`,
			used: true,
		},
		{
			command: [
				'apigatewayv2',
				'get-apis',
				'--max-items',
				'1',
			],
			name: 'API Gateway',
			used: declaration.api !== undefined,
		},
		{
			command: [
				'ecs',
				'list-clusters',
				'--max-items',
				'1',
			],
			name: 'ECS',
			used: declaration.api !== undefined,
		},
		{
			command: [
				'rds',
				'describe-db-instances',
				'--max-items',
				'1',
			],
			name: 'RDS',
			used: stages.some(
				(stage) => databaseRuntime(declaration, stage) === 'rds',
			),
		},
		{
			command: [
				'sqs',
				'list-queues',
				'--max-items',
				'1',
			],
			name: 'SQS',
			used: declaration.workers !== undefined,
		},
		{
			command: [
				'events',
				'list-event-buses',
				'--limit',
				'1',
			],
			name: 'EventBridge',
			used: declaration.workers !== undefined,
		},
		{
			command: [
				'amplify',
				'list-apps',
				'--max-items',
				'1',
			],
			name: 'Amplify',
			used:
				declaration.blueprint !== undefined ||
				Object.keys(declaration.pages ?? {}).length > 0,
		},
		{
			command: [
				'route53',
				'list-hosted-zones',
				'--max-items',
				'1',
			],
			name: 'Route 53',
			used: declaration.domain !== undefined,
		},
	]
		.filter(({ used }) => used)
		.map(({ command, name }) => ({
			command: [
				'aws',
				...command,
				'--region',
				declaration.region,
			],
			name,
		}))
}

type Answer = {
	failed: boolean
	text: string
}

async function ask(shell: Shell, command: Command): Promise<Answer> {
	try {
		return {
			failed: false,
			text: (
				await shell.run(command, {
					capture: true,
					captureErrors: true,
				})
			).trim(),
		}
	} catch (error) {
		return {
			failed: true,
			text: (error instanceof CommandFailure ? error.output : String(error))
				.trim()
				.replace(/\s+/g, ' '),
		}
	}
}

/** A finding read from a number: `unknown` when AWS did not answer one. */
function fromNumber(
	name: string,
	answer: Answer,
	judge: (value: number) => Omit<AccountFinding, 'name'>,
): AccountFinding {
	const value = Number(answer.text)

	return answer.failed || answer.text === '' || Number.isNaN(value)
		? {
				detail: answer.text,
				name,
				state: 'unknown',
			}
		: {
				...judge(value),
				name,
			}
}

function cloudFrontFinding({ text }: Answer): AccountFinding {
	const name = 'CloudFront'

	if (/must be verified/i.test(text)) {
		return {
			detail:
				'AWS has not verified the account, and refuses every distribution: open a case (Account and billing) with its message, "Your account must be verified before you can add new CloudFront resources". Until then a site or the storage can be served by Cloudflare: hosting: \'cloudflare\'',
			name,
			state: 'blocked',
		}
	}

	return /InvalidViewerCertificate/.test(text)
		? {
				detail: 'the account may create distributions',
				name,
				state: 'ready',
			}
		: {
				detail: text,
				name,
				state: 'unknown',
			}
}

/**
 * What the account may do of what `infra/infra.ts` uses, asked to AWS: a new
 * account refuses CloudFront, sends e-mail only to verified addresses and has
 * a few Lambdas at once, and each takes AWS hours or days to free. Creates
 * nothing. For a person's credentials: no deploy role reads all of it.
 */
export async function accountFindings(
	declaration: InfraDeclaration,
	shell: Shell,
): Promise<AccountFinding[]> {
	const { region } = declaration
	const stages = declaredStages(declaration)
	const findings: AccountFinding[] = []

	for (const { command, name } of reads(declaration)) {
		const answer = await ask(shell, command)

		findings.push({
			detail: answer.failed
				? `refused, to these credentials or to the account — ${answer.text}`
				: 'answers',
			name,
			state: answer.failed ? 'blocked' : 'ready',
		})
	}

	if (
		Object.values(declaration.sites).some((site) =>
			siteHostings(site).includes('cloudfront'),
		) ||
		(declaration.storage &&
			(declaration.storage.hosting ?? 'cloudfront') === 'cloudfront')
	) {
		const account = await ask(shell, [
			'aws',
			'sts',
			'get-caller-identity',
			'--query',
			'Account',
			'--output',
			'text',
		])

		findings.push(
			cloudFrontFinding(
				account.failed
					? account
					: await ask(shell, refusedDistribution(account.text)),
			),
		)
	}

	if (declaration.email) {
		const answer = await ask(shell, [
			'aws',
			'sesv2',
			'get-account',
			'--region',
			region,
			'--query',
			'ProductionAccessEnabled',
			'--output',
			'text',
		])
		const name = 'SES'

		if (/^true$/i.test(answer.text)) {
			findings.push({
				detail: 'sends to any address',
				name,
				state: 'ready',
			})
		} else if (/^false$/i.test(answer.text)) {
			findings.push({
				detail:
					'in the sandbox: it sends only to verified addresses, 200 messages a day. Request production access in the SES console (Account dashboard)',
				name,
				state: 'blocked',
			})
		} else {
			findings.push({
				detail: answer.text,
				name,
				state: 'unknown',
			})
		}
	}

	if (
		declaration.workers ||
		stages.some((stage) => apiRuntime(declaration, stage) === 'serverless')
	) {
		findings.push(
			fromNumber(
				'Lambda',
				await ask(shell, quota('lambda', 'L-B99A9384', region)),
				(value) => ({
					detail: `${value} at once, for every function of the account${value < DEFAULT_LAMBDA_CONCURRENCY ? ` (AWS's default is ${DEFAULT_LAMBDA_CONCURRENCY}): ${QUOTA_CASE} ("Concurrent executions")` : ''}`,
					state: value < DEFAULT_LAMBDA_CONCURRENCY ? 'limited' : 'ready',
				}),
			),
		)
	}

	const hosts = stages.filter((stage) => stageUsesHost(declaration, stage))

	if (hosts.length > 0) {
		const needed = hosts.length * HOST_VCPUS

		findings.push(
			fromNumber(
				'EC2',
				await ask(shell, quota('ec2', 'L-1216C47A', region)),
				(value) => ({
					detail: `${value} vCPUs at once, and the hosts of ${hosts.join(', ')} take ${needed} or more${value < needed ? `: ${QUOTA_CASE} ("Running On-Demand Standard instances")` : ''}`,
					state: value < needed ? 'blocked' : 'ready',
				}),
			),
		)
	}

	const api = declaration.api
	const tasks = api
		? stages
				.filter((stage) => apiRuntime(declaration, stage) === 'fargate')
				.reduce(
					(sum, stage) =>
						sum + forStage(api.count, stage).maximum * (api.cpu / 1024),
					0,
				)
		: 0

	if (tasks > 0) {
		findings.push(
			fromNumber(
				'Fargate',
				await ask(shell, quota('fargate', 'L-3032A538', region)),
				(value) => ({
					detail: `${value} vCPUs at once, and the API takes ${tasks} at its most${value < tasks ? `: ${QUOTA_CASE} ("Fargate On-Demand vCPU resource count")` : ''}`,
					state: value < tasks ? 'limited' : 'ready',
				}),
			),
		)
	}

	return findings
}

const MARKS: Record<AccountFinding['state'], string> = {
	blocked: '✗',
	limited: '!',
	ready: '✓',
	unknown: '?',
}

/** One line for each finding, the ones to act on first. */
export function accountReport(findings: readonly AccountFinding[]): string {
	const order: AccountFinding['state'][] = [
		'blocked',
		'limited',
		'unknown',
		'ready',
	]

	return order
		.flatMap((state) => findings.filter((finding) => finding.state === state))
		.map(({ detail, name, state }) => `${MARKS[state]} ${name}: ${detail}`)
		.join('\n')
}
