import { describe, expect, it } from 'vitest'

import { ACME, ACME_HOST } from './__fixtures__/declaration.js'
import {
	mockPulumi,
	ofType,
	resolvedValue,
	settle,
} from './__fixtures__/mocks.js'
import { blueprintBuildSpec } from './amplify.js'
import { budget, email, type InfraDeclaration, workers } from './declaration.js'
import {
	deployGuardrailsArn,
	deployGuardrailsPolicy,
	deployPolicy,
	deployWorkersArn,
	deployWorkersPolicy,
	permissionsBoundaryArn,
	permissionsBoundaryPolicy,
} from './policies.js'
import { sharedProgram, stageHostNames } from './shared-program.js'

/** How Pulumi's runtime marks a secret value it serialises. */
const PULUMI_SECRET_SIGNATURE = '4dabf18193072939515e22adb298388d'
const PULUMI_SECRET_VALUE = '1b47061264138c4ac30d75fd1eb44270'

type Statement = {
	Action: string[]
	Effect: string
	NotResource?: string
	Resource?: string
	Sid: string
}

/** A deploy role's statements: its inline grants, then its guardrails' denies. */
function deployStatements(
	registered: Awaited<ReturnType<typeof bootstrap>>['registered'],
	role: string,
): Statement[] {
	const parse = (policy: unknown) =>
		(
			JSON.parse(String(policy)) as {
				Statement: Statement[]
			}
		).Statement

	return [
		...parse(
			ofType(registered, 'aws:iam/rolePolicy:RolePolicy').find(
				(policy) => policy.name === role,
			)?.inputs.policy,
		),
		...parse(
			ofType(registered, 'aws:iam/policy:Policy').find(
				(policy) => policy.name === `${role}-publish`,
			)?.inputs.policy,
		),
		...parse(
			ofType(registered, 'aws:iam/policy:Policy').find(
				(policy) => policy.name === `${role}-guardrails`,
			)?.inputs.policy,
		),
	]
}

async function bootstrap(
	declaration: InfraDeclaration = ACME,
	githubAccessToken: string | null = 'github-token',
) {
	const registered = mockPulumi('shared')
	const outputs = await sharedProgram(
		{
			...declaration,
			domain: {
				zone: 'acme.com',
			},
		},
		{
			githubAccessToken: githubAccessToken ?? undefined,
			repository: 'acme-org/acme',
			secretsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/state',
			subjectPrefix: 'repo:acme-org@11/acme@22',
		},
	)()

	await resolvedValue(outputs.previewRole)
	await settle(registered)

	return {
		outputs,
		registered,
	}
}

describe('sharedProgram', () => {
	it('creates one deploy role and one test role per stage and one read-only preview role, each trusting its own environment and workflows', async () => {
		const { registered } = await bootstrap()
		const roles = ofType(registered, 'aws:iam/role:Role').sort((left, right) =>
			String(left.inputs.name).localeCompare(String(right.inputs.name)),
		)
		const trust = (role: (typeof roles)[number]) =>
			(
				JSON.parse(String(role.inputs.assumeRolePolicy)) as {
					Statement: {
						Condition: {
							StringEquals: Record<string, string>
							StringLike: Record<string, string[]>
						}
					}[]
				}
			).Statement[0]?.Condition

		expect(roles.map((role) => role.inputs.name)).toEqual([
			'acme-preview',
			'dev-acme-deploy',
			'dev-acme-tests',
			'prd-acme-deploy',
			'prd-acme-tests',
			'stg-acme-deploy',
			'stg-acme-tests',
		])
		expect(
			roles.map(
				(role) =>
					`${trust(role)?.StringEquals['token.actions.githubusercontent.com:sub']} ← ${trust(
						role,
					)
						?.StringLike[
							'token.actions.githubusercontent.com:job_workflow_ref'
						]?.map((reference) =>
							reference.replace('acme-org/acme/.github/workflows/', ''),
						)
						.join(' ')}`,
			),
		).toEqual([
			'repo:acme-org@11/acme@22:pull_request ← pull-request.yml@refs/pull/*/merge',
			'repo:acme-org@11/acme@22:environment:dev ← main.yml@refs/heads/main nightly.yml@refs/heads/main rollback.yml@refs/heads/main',
			'repo:acme-org@11/acme@22:environment:dev-tests ← main.yml@refs/heads/main nightly.yml@refs/heads/main',
			'repo:acme-org@11/acme@22:environment:prd ← release.yml@refs/heads/main rollback.yml@refs/heads/main',
			'repo:acme-org@11/acme@22:environment:prd-tests ← nightly.yml@refs/heads/main release.yml@refs/heads/main',
			'repo:acme-org@11/acme@22:environment:stg ← nightly.yml@refs/heads/main release.yml@refs/heads/main rollback.yml@refs/heads/main',
			'repo:acme-org@11/acme@22:environment:stg-tests ← nightly.yml@refs/heads/main release.yml@refs/heads/main',
		])
		expect(
			ofType(
				registered,
				'aws:iam/openIdConnectProvider:OpenIdConnectProvider',
			)[0]?.inputs,
		).toMatchObject({
			clientIdLists: [
				'sts.amazonaws.com',
			],
			url: 'https://token.actions.githubusercontent.com',
		})

		const policies = ofType(registered, 'aws:iam/policy:Policy')
		const production = JSON.parse(
			String(
				policies.find((policy) => policy.name === 'prd-acme-deploy-publish')
					?.inputs.policy,
			),
		) as {
			Statement: {
				Sid: string
			}[]
		}

		expect(production.Statement.map((statement) => statement.Sid)).toContain(
			'StageRecords',
		)
	})

	it('creates only the declared stages, no preview role without dev, and lets prd build alone', async () => {
		const { outputs, registered } = await bootstrap({
			...ACME,
			stages: [
				'prd',
			],
		})
		const roles = ofType(registered, 'aws:iam/role:Role')

		expect(roles.map((role) => role.inputs.name).sort()).toEqual([
			'prd-acme-deploy',
			'prd-acme-tests',
		])
		expect(outputs.previewRole).toBeUndefined()
		expect(Object.keys(outputs.deployRoles)).toEqual([
			'prd',
		])
		expect(
			String(
				roles.find((role) => role.inputs.name === 'prd-acme-deploy')?.inputs
					.assumeRolePolicy,
			),
		).toContain('main.yml@refs/heads/main')

		const grants = JSON.parse(
			String(
				ofType(registered, 'aws:iam/rolePolicy:RolePolicy').find(
					(policy) => policy.name === 'prd-acme-deploy',
				)?.inputs.policy,
			),
		) as {
			Statement: {
				Sid: string
			}[]
		}

		expect(grants.Statement.map((statement) => statement.Sid)).toContain(
			'ArtifactsWrittenOnce',
		)
		expect(
			ofType(registered, 'aws:iam/policy:Policy').map(
				(policy) => policy.inputs.name,
			),
		).not.toContain('dev-acme-permissions-boundary')
	})

	it('creates the account’s budget only when it is declared: one report a day, and AWS’s own warnings', async () => {
		const { registered } = await bootstrap({
			...ACME,
			budget: budget({
				dailyReport: {
					hour: 7,
					timeZone: 'America/Sao_Paulo',
				},
				monthlyLimitUsd: 80,
			}),
		})
		const [created] = ofType(registered, 'aws:budgets/budget:Budget')
		const topic =
			'arn:aws:mock:us-east-1:123456789012:aws:sns/topic:Topic/acme-budget'

		expect(created?.inputs).toMatchObject({
			costTypes: {
				includeCredit: false,
				includeRefund: false,
			},
			limitAmount: '80',
			limitUnit: 'USD',
			name: 'acme-budget',
			timeUnit: 'MONTHLY',
		})
		expect(created?.inputs.notifications).toMatchObject(
			[
				50,
				80,
				100,
			].map((threshold) => ({
				notificationType: 'ACTUAL',
				subscriberSnsTopicArns: [
					topic,
				],
				threshold,
			})),
		)
		expect(
			ofType(registered, 'aws:scheduler/schedule:Schedule')[0]?.inputs,
		).toMatchObject({
			scheduleExpression: 'cron(0 7 * * ? *)',
			scheduleExpressionTimezone: 'America/Sao_Paulo',
		})
		expect(
			ofType(registered, 'aws:lambda/function:Function')[0]?.inputs.environment,
		).toEqual({
			variables: {
				PARAMETER: '/acme/DISCORD_WEBHOOK_BUDGET',
			},
		})

		const deployPolicyOf = (resources: typeof registered) =>
			ofType(resources, 'aws:iam/rolePolicy:RolePolicy').find(
				(policy) => policy.name === 'prd-acme-deploy',
			)?.inputs.policy

		expect(deployPolicyOf(registered)).toContain('"Sid":"BudgetAddress"')

		const without = await bootstrap()

		expect(deployPolicyOf(without.registered)).toContain('StageParameters')
		expect(deployPolicyOf(without.registered)).not.toContain('BudgetAddress')
		expect(ofType(without.registered, 'aws:budgets/budget:Budget')).toEqual([])
	})

	it("gives each test role the stage's suite parameters by name", async () => {
		const { registered } = await bootstrap({
			...ACME,
			workers: workers({
				app: 'workers',
			}),
		})
		const policyOf = (role: string) =>
			JSON.parse(
				String(
					ofType(registered, 'aws:iam/rolePolicy:RolePolicy').find(
						(policy) => policy.name === role,
					)?.inputs.policy,
				),
			) as {
				Statement: {
					Action: string[]
					Resource: string | string[]
					Sid: string
				}[]
			}
		const parameters = (stage: string) =>
			[
				policyOf(`${stage}-acme-tests`).Statement.find(
					(statement) => statement.Sid === 'TestParameters',
				)?.Resource,
			]
				.flat()
				.map(
					(resource) => String(resource).split(`parameter/${stage}/acme/`)[1],
				)

		expect(parameters('dev')).toEqual([
			'API_URL',
			'AUTH_APP_URL',
			'BACKOFFICE_ORIGIN',
			'CONSOLE_ORIGIN',
			'CUSTOMER_ORIGIN',
			'TEST_API_KEY',
		])
		expect(parameters('prd')).toEqual([
			'API_URL',
			'AUTH_APP_URL',
			'BACKOFFICE_ORIGIN',
			'CONSOLE_ORIGIN',
			'CUSTOMER_ORIGIN',
			'TEST_API_KEY',
		])
		expect(
			policyOf('stg-acme-tests').Statement.map((statement) => statement.Sid),
		).toEqual([
			'TestParameters',
			'TestSecureParameters',
			'TestHandlers',
			'NoTestInboxIndexer',
		])
	})

	it('keeps every artifact of a commit as it was first written, for every principal', async () => {
		const { registered } = await bootstrap()
		const bucketPolicy = ofType(
			registered,
			'aws:s3/bucketPolicy:BucketPolicy',
		).find((policy) => policy.name === 'acme-artifacts')
		const document = JSON.parse(String(bucketPolicy?.inputs.policy)) as {
			Statement: {
				Condition?: unknown
				Effect: string
				Principal: unknown
				Sid: string
			}[]
		}

		expect(
			document.Statement.map(
				(statement) =>
					`${statement.Effect} ${statement.Sid} ${JSON.stringify(statement.Principal)} ${JSON.stringify(statement.Condition ?? {})}`,
			),
		).toEqual([
			'Deny ArtifactsWrittenOnce "*" {"Null":{"s3:if-none-match":"true"}}',
			'Deny ArtifactsKept "*" {}',
		])
	})

	it("creates the blueprint's Amplify app of each stage connected to the repository through the GitHub token, never building on its own", async () => {
		const { outputs, registered } = await bootstrap()
		const apps = ofType(registered, 'aws:amplify/app:App')

		expect(apps.map((app) => app.name)).toEqual([
			'dev-acme-blueprint',
			'stg-acme-blueprint',
			'prd-acme-blueprint',
		])

		for (const app of apps) {
			const stage = app.name.split('-')[0]

			expect(app.inputs, app.name).toMatchObject({
				accessToken: {
					[PULUMI_SECRET_SIGNATURE]: PULUMI_SECRET_VALUE,
					value: 'github-token',
				},
				buildSpec: blueprintBuildSpec(ACME.blueprint ?? (undefined as never)),
				enableAutoBranchCreation: false,
				enableBranchAutoBuild: false,
				enableBranchAutoDeletion: false,
				environmentVariables: {
					_BUILD_TIMEOUT: '35',
					AMPLIFY_MONOREPO_APP_ROOT: 'apps/blueprint',
				},
				name: app.name,
				platform: 'WEB_COMPUTE',
				repository: 'https://github.com/acme-org/acme',
				tags: {
					'turystack:project': 'acme',
					'turystack:stage': stage,
				},
			})
		}

		// Where each stage's `up` finds its app. The provider keeps every
		// parameter value as a secret in the state, a plain String in SSM.
		expect(
			ofType(registered, 'aws:ssm/parameter:Parameter').map((parameter) => [
				parameter.inputs.name,
				parameter.inputs.type,
				(parameter.inputs.value as Record<string, unknown>).value,
			]),
		).toEqual([
			[
				'/dev/acme/BLUEPRINT_AMPLIFY_APP_ID',
				'String',
				'dev-acme-blueprint-id',
			],
			[
				'/stg/acme/BLUEPRINT_AMPLIFY_APP_ID',
				'String',
				'stg-acme-blueprint-id',
			],
			[
				'/prd/acme/BLUEPRINT_AMPLIFY_APP_ID',
				'String',
				'prd-acme-blueprint-id',
			],
		])
		expect(await resolvedValue(outputs.blueprintApps?.stg)).toBe(
			'stg-acme-blueprint-id',
		)
	})

	it("creates each stage's permissions boundary, and attaches the deploy role's denies as a policy it cannot detach", async () => {
		const { registered } = await bootstrap()
		const policies = ofType(registered, 'aws:iam/policy:Policy')

		expect(policies.map((policy) => String(policy.inputs.name)).sort()).toEqual(
			[
				'dev-acme-deploy-guardrails',
				'dev-acme-deploy-publish',
				'dev-acme-permissions-boundary',
				'prd-acme-deploy-guardrails',
				'prd-acme-deploy-publish',
				'prd-acme-permissions-boundary',
				'stg-acme-deploy-guardrails',
				'stg-acme-deploy-publish',
				'stg-acme-permissions-boundary',
			],
		)

		for (const stage of [
			'dev',
			'stg',
			'prd',
		] as const) {
			const named = {
				account: '123456789012',
				project: 'acme',
				stage,
			}
			const boundary = policies.find(
				(policy) => policy.inputs.name === `${stage}-acme-permissions-boundary`,
			)
			const context = {
				account: '123456789012',
				apiHost: stage === 'prd' ? 'api.acme.com' : `${stage}-api.acme.com`,
				blueprint: {
					appId: `${stage}-acme-blueprint-id`,
					branch: 'main',
				},
				hostNames: stageHostNames(
					{
						...ACME,
						domain: {
							zone: 'acme.com',
						},
					},
					stage,
				),
				project: 'acme',
				region: 'us-east-1',
				secretsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/state',
				stage,
				zoneId: 'Z0123456789',
			}

			// The ARN the deploy role's conditions name is the one created.
			expect(
				ofType(registered, 'aws:iam/policy:Policy').map(
					(policy) => `arn:aws:iam::123456789012:policy/${policy.inputs.name}`,
				),
			).toEqual(
				expect.arrayContaining([
					permissionsBoundaryArn(named),
					deployGuardrailsArn(named),
				]),
			)
			expect(JSON.parse(String(boundary?.inputs.policy))).toEqual(
				permissionsBoundaryPolicy({
					account: '123456789012',
					project: 'acme',
					region: 'us-east-1',
					stage,
				}),
			)
			expect(
				JSON.parse(
					String(
						policies.find(
							(policy) =>
								policy.inputs.name === `${stage}-acme-deploy-guardrails`,
						)?.inputs.policy,
					),
				),
			).toEqual(deployGuardrailsPolicy(context))
			expect(
				JSON.parse(
					String(
						ofType(registered, 'aws:iam/rolePolicy:RolePolicy').find(
							(policy) => policy.name === `${stage}-acme-deploy`,
						)?.inputs.policy,
					),
				),
			).toEqual(deployPolicy(context))
			expect(
				ofType(
					registered,
					'aws:iam/rolePolicyAttachment:RolePolicyAttachment',
				).find(
					(attachment) => attachment.name === `${stage}-acme-deploy-guardrails`,
				)?.inputs,
			).toEqual({
				policyArn: deployGuardrailsArn(named),
				role: `${stage}-acme-deploy`,
			})
		}
	})

	it("attaches the workers' deploy grants to each stage's role only when the project has workers", async () => {
		const { registered } = await bootstrap({
			...ACME,
			workers: workers({
				app: 'workers',
			}),
		})

		for (const stage of [
			'dev',
			'stg',
			'prd',
		] as const) {
			const named = {
				account: '123456789012',
				project: 'acme',
				stage,
			}
			const policy = ofType(registered, 'aws:iam/policy:Policy').find(
				(entry) => entry.inputs.name === `${stage}-acme-deploy-workers`,
			)
			const document = JSON.parse(String(policy?.inputs.policy)) as {
				Statement: {
					Sid: string
				}[]
			}

			expect(document.Statement.map((statement) => statement.Sid)).toEqual(
				deployWorkersPolicy({
					account: '123456789012',
					hostNames: [],
					project: 'acme',
					region: 'us-east-1',
					secretsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/state',
					stage,
					workers: true,
				}).Statement.map((statement) => statement.Sid),
			)
			expect(document.Statement.length).toBeGreaterThan(5)
			expect(
				ofType(
					registered,
					'aws:iam/rolePolicyAttachment:RolePolicyAttachment',
				).find(
					(attachment) => attachment.name === `${stage}-acme-deploy-workers`,
				)?.inputs,
			).toEqual({
				policyArn: deployWorkersArn(named),
				role: `${stage}-acme-deploy`,
			})
		}

		const { registered: withoutWorkers } = await bootstrap()

		expect(
			ofType(withoutWorkers, 'aws:iam/policy:Policy').map(
				(entry) => entry.inputs.name,
			),
		).not.toContain('dev-acme-deploy-workers')
	})

	it("attaches the host's grants to the deploy role of a stage on the host, and its boundary holds the host roles' grants", async () => {
		const { registered } = await bootstrap(ACME_HOST)
		const policies = ofType(registered, 'aws:iam/policy:Policy')
		const host = policies.find(
			(entry) => entry.inputs.name === 'prd-acme-deploy-host',
		)
		const boundary = policies.find(
			(entry) => entry.inputs.name === 'prd-acme-permissions-boundary',
		)
		const sids = (entry: (typeof policies)[number] | undefined) =>
			(
				JSON.parse(String(entry?.inputs.policy)) as {
					Statement: {
						Sid: string
					}[]
				}
			).Statement.map((statement) => statement.Sid)

		expect(sids(host)).toContain('HostPassRoleToInstance')
		expect(sids(boundary)).toContain('BoundaryHostBackups')
		expect(
			ofType(
				registered,
				'aws:iam/rolePolicyAttachment:RolePolicyAttachment',
			).find((attachment) => attachment.name === 'prd-acme-deploy-host')?.inputs
				.role,
		).toBe('prd-acme-deploy')

		const { registered: plain } = await bootstrap()

		expect(
			ofType(plain, 'aws:iam/policy:Policy').map((entry) => entry.inputs.name),
		).not.toContain('prd-acme-deploy-host')
	})

	it('writes the inline grants only after every managed policy that takes some of them over is attached', async () => {
		const { registered } = await bootstrap(ACME_HOST)
		const at = (type: string, name: string) =>
			registered.findIndex(
				(entry) => entry.type === type && entry.name === name,
			)
		const inline = at('aws:iam/rolePolicy:RolePolicy', 'prd-acme-deploy')

		// Pulumi registers a resource once its dependencies are; the inline
		// policy depends on the attachments (dependsOn), so it comes after.
		for (const attachment of [
			'prd-acme-deploy-publish',
			'prd-acme-deploy-host',
		]) {
			expect(
				at('aws:iam/rolePolicyAttachment:RolePolicyAttachment', attachment),
				attachment,
			).toBeGreaterThan(-1)
			expect(
				at('aws:iam/rolePolicyAttachment:RolePolicyAttachment', attachment),
				attachment,
			).toBeLessThan(inline)
		}
	})

	it("lets each stage's role start and read builds of its own Amplify app only", async () => {
		const { registered } = await bootstrap()

		for (const stage of [
			'dev',
			'stg',
			'prd',
		]) {
			const jobs = deployStatements(registered, `${stage}-acme-deploy`).filter(
				(statement) => statement.Action.includes('amplify:StartJob'),
			)

			expect(jobs, stage).toEqual([
				{
					Action: [
						'amplify:GetJob',
						'amplify:StartJob',
						'amplify:StopJob',
					],
					// The mocks' app id holds the stage prefix, so the project's tag
					// is asked for too; a real id (`d1…`) holds none.
					Condition: {
						StringEqualsIfExists: {
							'aws:ResourceTag/turystack:project': 'acme',
						},
					},
					Effect: 'Allow',
					Resource: `arn:aws:amplify:us-east-1:123456789012:apps/${stage}-acme-blueprint-id/branches/main/jobs/*`,
					Sid: 'BlueprintJobs',
				},
				{
					Action: [
						'amplify:GetJob',
						'amplify:StartJob',
						'amplify:StopJob',
					],
					Effect: 'Deny',
					NotResource: `arn:aws:amplify:us-east-1:123456789012:apps/${stage}-acme-blueprint-id/branches/main/jobs/*`,
					Sid: 'NoOtherBlueprintJobs',
				},
			])
		}
	})

	it('creates the apps without a token once they exist, and none without a blueprint', async () => {
		const later = await bootstrap(ACME, null)

		expect(
			ofType(later.registered, 'aws:amplify/app:App')[0]?.inputs,
		).not.toHaveProperty('accessToken')

		const without = await bootstrap({
			...ACME,
			blueprint: undefined,
		})

		expect(ofType(without.registered, 'aws:amplify/app:App')).toEqual([])
		expect(without.outputs.blueprintApps).toBeUndefined()
		expect(
			deployStatements(without.registered, 'dev-acme-deploy').find(
				(statement) => statement.Sid === 'NoBlueprintJobs',
			)?.Effect,
		).toBe('Deny')
	})

	it('keeps one immutable image repository, the artifacts, and the mobile builds with dev/ expiring in 30 days', async () => {
		const { outputs, registered } = await bootstrap()

		expect(
			ofType(registered, 'aws:ecr/repository:Repository')[0]?.inputs,
		).toMatchObject({
			imageTagMutability: 'IMMUTABLE',
			name: 'acme-api',
		})
		expect(await resolvedValue(outputs.artifactsBucket)).toMatch(
			/^acme-artifacts-[0-9a-f]{6}$/,
		)
		expect(await resolvedValue(outputs.mobileArtifactsBucket)).toMatch(
			/^acme-mobile-artifacts-[0-9a-f]{6}$/,
		)
		expect(
			ofType(
				registered,
				'aws:s3/bucketLifecycleConfiguration:BucketLifecycleConfiguration',
			)[0]?.inputs.rules,
		).toEqual([
			{
				expiration: {
					days: 30,
				},
				filter: {
					prefix: 'dev/',
				},
				id: 'expire-development-builds',
				status: 'Enabled',
			},
		])
		expect(
			ofType(
				registered,
				'aws:s3/bucketPublicAccessBlock:BucketPublicAccessBlock',
			),
		).toHaveLength(2)
	})
})

describe('sharedProgram without a zone, with email', () => {
	it('grants each stage its own SES identity and no record changes', async () => {
		const registered = mockPulumi('shared')
		const outputs = await sharedProgram(
			{
				...ACME,
				email: {
					identity: 'mail.acme.com',
					kind: 'email',
				},
			},
			{
				repository: 'acme-org/acme',
				secretsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/state',
				subjectPrefix: 'repo:acme-org@11/acme@22',
			},
		)()

		await resolvedValue(outputs.previewRole)
		await settle(registered)

		const policies = new Map(
			[
				...ofType(registered, 'aws:iam/rolePolicy:RolePolicy'),
				...ofType(registered, 'aws:iam/policy:Policy'),
			].map((policy) => [
				policy.name,
				String(policy.inputs.policy),
			]),
		)

		expect(policies.get('prd-acme-deploy-publish')).toContain(
			'identity/mail.acme.com',
		)
		expect(policies.get('dev-acme-deploy-publish')).toContain(
			'identity/dev.mail.acme.com',
		)

		for (const policy of policies.values()) {
			expect(policy).not.toContain('StageRecords')
		}
	})
})

describe('stageHostNames', () => {
	it('lists each host of the stage and its validation record, none without a zone', () => {
		expect(
			stageHostNames(
				{
					...ACME,
					domain: {
						zone: 'acme.com',
					},
				},
				'prd',
			),
		).toEqual([
			'_*.api.acme.com',
			'_*.auth.acme.com',
			'_*.backoffice.acme.com',
			'_*.blueprint.acme.com',
			'_*.console.acme.com',
			'_*.customer.acme.com',
			'api.acme.com',
			'auth.acme.com',
			'backoffice.acme.com',
			'blueprint.acme.com',
			'console.acme.com',
			'customer.acme.com',
		])
		expect(stageHostNames(ACME, 'dev')).toEqual([])
	})

	it("adds the sending identity's DKIM records, and its DMARC policy below prd", () => {
		const withEmail = {
			...ACME,
			api: undefined,
			blueprint: undefined,
			domain: {
				zone: 'acme.com',
			},
			email: email({
				identity: 'acme.com',
			}),
			sites: {},
		}

		expect(stageHostNames(withEmail, 'dev')).toEqual([
			'*._domainkey.dev.acme.com',
			'_dmarc.dev.acme.com',
		])
		expect(stageHostNames(withEmail, 'prd')).toEqual([
			'*._domainkey.acme.com',
		])
	})

	it('creates the zone of a domain bought outside AWS, once, and keeps its name servers in SSM for the registrar', async () => {
		const registered = mockPulumi('shared')
		const outputs = await sharedProgram(
			{
				...ACME,
				domain: {
					create: true,
					zone: 'acme.com',
				},
				email: email({
					identity: 'acme.com',
				}),
				secrets: ACME.secrets.filter((name) => name !== 'TEST_EMAIL_DOMAIN'),
			},
			{
				githubAccessToken: 'github-token',
				repository: 'acme-org/acme',
				secretsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/state',
				subjectPrefix: 'repo:acme-org@11/acme@22',
			},
		)()

		await resolvedValue(outputs.previewRole)
		await settle(registered)

		const zones = ofType(registered, 'aws:route53/zone:Zone')
		const parameter = ofType(registered, 'aws:ssm/parameter:Parameter').find(
			(entry) => entry.inputs.name === '/acme/DOMAIN_NAME_SERVERS',
		)

		expect(zones.map((zone) => zone.inputs.name)).toEqual([
			'acme.com',
		])
		const value = parameter?.inputs.value as
			| string
			| {
					value: string
			  }

		expect(parameter?.inputs.type).toBe('StringList')
		// The provider marks every parameter value secret in the state.
		expect(typeof value === 'string' ? value : value?.value).toBe(
			'ns-1.awsdns-01.org,ns-2.awsdns-02.co.uk,ns-3.awsdns-03.com,ns-4.awsdns-04.net',
		)
		expect(await resolvedValue(outputs.domainNameServers)).toHaveLength(4)
		// The test inbox's records go in the zone just created.
		expect(
			new Set(
				ofType(registered, 'aws:route53/record:Record').map(
					(record) => record.inputs.zoneId,
				),
			),
		).toEqual(
			new Set([
				'ZCREATED0123',
			]),
		)

		// Without create, the zone is found, never made.
		const { registered: found, outputs: plain } = await bootstrap()

		expect(ofType(found, 'aws:route53/zone:Zone')).toEqual([])
		expect(plain.domainNameServers).toBeUndefined()
	})

	it('gives each stage a test inbox: its domain verified and routed to SES, a 7-day bucket only its rule writes, and the indexer', async () => {
		const { registered } = await bootstrap({
			...ACME,
			email: email({
				identity: 'acme.com',
			}),
			secrets: ACME.secrets.filter((name) => name !== 'TEST_EMAIL_DOMAIN'),
		})
		const records = ofType(registered, 'aws:route53/record:Record')
		const rules = ofType(registered, 'aws:ses/receiptRule:ReceiptRule')

		expect(
			ofType(registered, 'aws:ses/receiptRuleSet:ReceiptRuleSet').map(
				(set) => set.inputs.ruleSetName,
			),
		).toEqual([
			'acme-test-inbox',
		])
		expect(
			ofType(
				registered,
				'aws:ses/activeReceiptRuleSet:ActiveReceiptRuleSet',
			).map((active) => active.inputs.ruleSetName),
		).toEqual([
			'acme-test-inbox',
		])
		expect(
			ofType(registered, 'aws:sesv2/emailIdentity:EmailIdentity').map(
				(identity) => identity.inputs.emailIdentity,
			),
		).toEqual([
			'e2e.dev.acme.com',
			'e2e.stg.acme.com',
			'e2e.acme.com',
		])
		expect(
			records
				.filter((record) => record.inputs.type === 'MX')
				.map((record) => [
					record.inputs.name,
					record.inputs.records,
				]),
		).toEqual([
			[
				'e2e.dev.acme.com',
				[
					'10 inbound-smtp.us-east-1.amazonaws.com',
				],
			],
			[
				'e2e.stg.acme.com',
				[
					'10 inbound-smtp.us-east-1.amazonaws.com',
				],
			],
			[
				'e2e.acme.com',
				[
					'10 inbound-smtp.us-east-1.amazonaws.com',
				],
			],
		])
		expect(
			records
				.filter((record) => record.inputs.type === 'CNAME')
				.map((record) => record.inputs.name)
				.slice(0, 3),
		).toEqual([
			'token-a._domainkey.e2e.dev.acme.com',
			'token-b._domainkey.e2e.dev.acme.com',
			'token-c._domainkey.e2e.dev.acme.com',
		])
		expect(
			rules.map((rule) => ({
				bucket: (
					rule.inputs.s3Actions as {
						bucketName: string
						objectKeyPrefix: string
					}[]
				)[0],
				name: rule.inputs.name,
				recipients: rule.inputs.recipients,
			})),
		).toEqual([
			{
				bucket: expect.objectContaining({
					bucketName: expect.stringMatching(
						/^dev-acme-test-inbox-[0-9a-f]{6}$/u,
					),
					objectKeyPrefix: 'raw/',
				}),
				name: 'dev-acme-test-inbox',
				recipients: [
					'e2e.dev.acme.com',
				],
			},
			{
				bucket: expect.objectContaining({
					bucketName: expect.stringMatching(
						/^stg-acme-test-inbox-[0-9a-f]{6}$/u,
					),
				}),
				name: 'stg-acme-test-inbox',
				recipients: [
					'e2e.stg.acme.com',
				],
			},
			{
				bucket: expect.objectContaining({
					bucketName: expect.stringMatching(
						/^prd-acme-test-inbox-[0-9a-f]{6}$/u,
					),
				}),
				name: 'prd-acme-test-inbox',
				recipients: [
					'e2e.acme.com',
				],
			},
		])
		expect(
			ofType(
				registered,
				'aws:s3/bucketLifecycleConfiguration:BucketLifecycleConfiguration',
			)
				.filter((lifecycle) => lifecycle.name.endsWith('-test-inbox'))
				.map(
					(lifecycle) =>
						(
							lifecycle.inputs.rules as {
								expiration: {
									days: number
								}
							}[]
						)[0]?.expiration.days,
				),
		).toEqual([
			7,
			7,
			7,
		])

		const functions = ofType(registered, 'aws:lambda/function:Function')

		expect(functions.map((entry) => entry.inputs.name)).toEqual([
			'dev-acme-test-inbox-indexer',
			'stg-acme-test-inbox-indexer',
			'prd-acme-test-inbox-indexer',
		])
		// Each files only what its stage's sending identity sent.
		expect(
			functions.map(
				(entry) =>
					(
						entry.inputs.environment as {
							variables: Record<string, string>
						}
					).variables.TEST_INBOX_SENDER_DOMAIN,
			),
		).toEqual([
			'dev.acme.com',
			'stg.acme.com',
			'acme.com',
		])
		expect(
			ofType(registered, 'aws:lambda/permission:Permission').map(
				(permission) => [
					permission.inputs.principal,
					permission.inputs.sourceArn,
				],
			)[0],
		).toEqual([
			'ses.amazonaws.com',
			'arn:aws:ses:us-east-1:123456789012:receipt-rule-set/acme-test-inbox:receipt-rule/dev-acme-test-inbox',
		])
	})

	it('creates no test inbox without email', async () => {
		const { registered } = await bootstrap()

		expect(ofType(registered, 'aws:ses/receiptRule:ReceiptRule')).toEqual([])
		expect(ofType(registered, 'aws:lambda/function:Function')).toEqual([])
	})
})
