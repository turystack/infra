import { STAGES, type Stage } from '@turystack/nestjs-config/env'
import { describe, expect, it } from 'vitest'

import { deployRoleWorkflows, testRoleWorkflows } from './github.js'
import { PROJECT_NAME_MAX_LENGTH, sharedNames } from './names.js'
import {
	applicationPolicy,
	deployGuardrailsPolicy,
	deployHostPolicy,
	deployPolicy,
	deployPublishPolicy,
	deployWorkersPolicy,
	githubTrustPolicy,
	type PolicyDocument,
	type PolicyStatement,
	permissionsBoundaryPolicy,
	previewPolicy,
	READ_ACTIONS,
	serviceTrustPolicy,
} from './policies.js'

const CONTEXT = {
	account: '123456789012',
	project: 'acme',
	region: 'us-east-1',
	secretsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/state',
}
const SHARED = sharedNames(CONTEXT)

/** The blueprint's Amplify app of each stage, as bootstrap created it. */
const BLUEPRINT_APPS: Record<Stage, string> = {
	dev: 'd1aaaaaaaaaaaa',
	prd: 'd3cccccccccccc',
	stg: 'd2bbbbbbbbbbbb',
}

function policyContext(stage: Stage) {
	return {
		...CONTEXT,
		apiHost: `${stage}-api.acme.com`,
		blueprint: {
			appId: BLUEPRINT_APPS[stage],
			branch: 'main',
		},
		hostNames: [
			`${stage}-api.acme.com`,
			`_*.${stage}-api.acme.com`,
		],
		sesIdentity: `${stage}.mail.acme.com`,
		stage,
		zoneId: 'Z0123456789',
	}
}

/** A deploy role's inline policy: its grants. */
function policy(stage: Stage): PolicyDocument {
	return deployPolicy(policyContext(stage))
}

/** A deploy role's grants and its guardrails' denies, as IAM evaluates them together. */
function deployDocuments(stage: Stage): PolicyDocument {
	return {
		Statement: [
			...policy(stage).Statement,
			...deployPublishPolicy(policyContext(stage)).Statement,
			...deployGuardrailsPolicy(policyContext(stage)).Statement,
		],
		Version: '2012-10-17',
	}
}

function resources(statement: PolicyStatement): string[] {
	const named = statement.Resource ?? statement.NotResource ?? []

	return Array.isArray(named)
		? named
		: [
				named,
			]
}

/** The statements that grant: a deny narrows, it never widens. */
function allowing(document: PolicyDocument): PolicyStatement[] {
	return document.Statement.filter((statement) => statement.Effect === 'Allow')
}

const READ_ONLY = /^[a-z0-9-]+:(Describe|List|Get|GET)/

/** Whether every action of a statement only reads. */
function readsOnly(statement: PolicyStatement): boolean {
	return (statement.Action ?? []).every(
		(action) =>
			READ_ONLY.test(action) || action === 'ecr:GetAuthorizationToken',
	)
}

describe('deployPolicy', () => {
	it('grants no write action on every resource unless a condition narrows it to the stage', () => {
		for (const stage of STAGES) {
			for (const statement of allowing(policy(stage))) {
				const everywhere = resources(statement).includes('*')

				if (!everywhere || readsOnly(statement)) {
					continue
				}

				expect(statement.Condition, `${stage} › ${statement.Sid}`).toBeDefined()
				expect(JSON.stringify(statement.Condition), statement.Sid).toContain(
					stage,
				)
			}
		}
	})

	it('writes the address of the budget, and never reads it, only with budget()', () => {
		const reaching = (budget: boolean) =>
			deployPolicy({
				...policyContext('prd'),
				budget,
			}).Statement.filter((statement) =>
				resources(statement).some((resource) =>
					resource.endsWith('/acme/DISCORD_WEBHOOK_BUDGET'),
				),
			)

		expect(reaching(false)).toEqual([])
		expect(reaching(true)).toEqual([
			{
				Action: [
					'ssm:PutParameter',
				],
				Effect: 'Allow',
				Resource: [
					'arn:aws:ssm:us-east-1:123456789012:parameter/acme/DISCORD_WEBHOOK_BUDGET',
				],
				Sid: 'BudgetAddress',
			},
		])
	})

	it('scopes every named resource to the stage prefix, the stage parameters or the shared names', () => {
		for (const stage of STAGES) {
			const allowed = [
				`${stage}-acme-`,
				`/${stage}/acme/`,
				`${SHARED.stateBucket}`,
				SHARED.artifactsBucket,
				`${SHARED.mobileArtifactsBucket}/${stage}/`,
				`secret:${stage}/acme/signing/`,
				`parameter/${stage}-mobile/acme/`,
				SHARED.imageRepository,
				CONTEXT.secretsKeyArn,
				'hostedzone/Z0123456789',
				`identity/${stage}.mail.acme.com`,
				':key/*',
				'aws-service-role/*',
				`apps/${BLUEPRINT_APPS[stage]}/`,
				// What the guardrails hold besides the stage's own.
				'role/acme-preview',
				'arn:aws:apigateway:*::/',
			]

			for (const statement of deployDocuments(stage).Statement) {
				for (const resource of resources(statement)) {
					if (resource === '*') {
						continue
					}

					expect(
						allowed.some((part) => resource.includes(part)),
						`${stage} › ${statement.Sid} › ${resource}`,
					).toBe(true)
				}
			}
		}
	})

	it('never reaches another stage', () => {
		for (const stage of STAGES) {
			const text = JSON.stringify(deployDocuments(stage))

			for (const other of STAGES.filter((candidate) => candidate !== stage)) {
				expect(text, `${stage} → ${other}`).not.toContain(`${other}-acme-`)
				expect(text, `${stage} → ${other}`).not.toContain(`/${other}/acme/`)
				expect(text, `${stage} → ${other}`).not.toContain(`"${other}"`)
				expect(text, `${stage} → ${other}`).not.toContain(BLUEPRINT_APPS[other])
			}
		}
	})

	it('grants no wildcard service, and nothing on IAM beyond the stage roles', () => {
		for (const stage of STAGES) {
			for (const statement of allowing(policy(stage))) {
				expect(statement.Action).not.toContain('*')
				expect(statement.Action).not.toContain('iam:*')

				for (const action of (statement.Action ?? []).filter((entry) =>
					entry.startsWith('iam:'),
				)) {
					if (READ_ONLY.test(action)) {
						continue
					}

					for (const resource of resources(statement)) {
						expect(resource, `${statement.Sid} › ${action}`).toMatch(
							new RegExp(
								`role/(${stage}-acme-(\\*|alarms|api-execution|api-task|workers-role)|aws-service-role/\\*)$`,
							),
						)
					}
				}
			}
		}
	})

	it('lets only dev write artifacts and push images: stg and prd promote what dev built', () => {
		const writes = (stage: Stage) =>
			policy(stage)
				.Statement.filter((statement) =>
					[
						'ArtifactsRecord',
						'ArtifactsWrittenOnce',
						'Images',
					].includes(statement.Sid),
				)
				.flatMap((statement) =>
					(statement.Action ?? [])
						.filter(
							(action) =>
								action === 's3:PutObject' || action === 'ecr:PutImage',
						)
						.flatMap((action) =>
							resources(statement).map((resource) => `${action} ${resource}`),
						),
				)

		expect(writes('dev')).toEqual([
			`ecr:PutImage arn:aws:ecr:us-east-1:123456789012:repository/acme-api`,
			`s3:PutObject arn:aws:s3:::${SHARED.artifactsBucket}/deployments/dev.json`,
			`s3:PutObject arn:aws:s3:::${SHARED.artifactsBucket}/*.tar.gz`,
		])
		// The tarballs only as a conditional write: never over an existing one.
		expect(
			policy('dev').Statement.find(
				(statement) => statement.Sid === 'ArtifactsWrittenOnce',
			)?.Condition,
		).toEqual({
			Null: {
				's3:if-none-match': 'false',
			},
		})

		for (const stage of [
			'stg',
			'prd',
		] as const) {
			expect(writes(stage)).toEqual([
				`s3:PutObject arn:aws:s3:::${SHARED.artifactsBucket}/deployments/${stage}.json`,
			])
		}
	})

	it('lets prd build when it is the only declared stage', () => {
		const actions = (stages: readonly Stage[]) =>
			deployPolicy({
				...policyContext('prd'),
				stages,
			})
				.Statement.filter((statement) =>
					[
						'ArtifactsWrittenOnce',
						'Images',
					].includes(statement.Sid),
				)
				.flatMap((statement) => statement.Action ?? [])

		expect(
			actions([
				'prd',
			]),
		).toEqual(
			expect.arrayContaining([
				'ecr:PutImage',
				's3:PutObject',
			]),
		)
		expect(
			actions([
				'dev',
				'prd',
			]),
		).not.toContain('ecr:PutImage')
		expect(
			actions([
				'dev',
				'prd',
			]),
		).not.toContain('s3:PutObject')
	})

	it('writes only its own stack in the Pulumi state', () => {
		const state = policy('stg').Statement.find(
			(statement) => statement.Sid === 'StateObjects',
		)

		expect(resources(state as PolicyStatement)).toEqual([
			`arn:aws:s3:::${SHARED.stateBucket}/.pulumi/meta.yaml`,
			`arn:aws:s3:::${SHARED.stateBucket}/.pulumi/stacks/acme/stg.json*`,
			`arn:aws:s3:::${SHARED.stateBucket}/.pulumi/history/acme/stg/*`,
			`arn:aws:s3:::${SHARED.stateBucket}/.pulumi/backups/acme/stg/*`,
			`arn:aws:s3:::${SHARED.stateBucket}/.pulumi/locks/organization/acme/stg/*`,
		])
	})

	it('changes only the stage records of the zone', () => {
		const records = deployPublishPolicy(policyContext('dev')).Statement.find(
			(statement) => statement.Sid === 'StageRecords',
		)

		expect(records?.Condition).toEqual({
			'ForAllValues:StringLike': {
				'route53:ChangeResourceRecordSetsNormalizedRecordNames': [
					'_*.dev-api.acme.com',
					'dev-api.acme.com',
				],
			},
		})
		expect(
			deployPublishPolicy({
				...CONTEXT,
				hostNames: [],
				stage: 'dev',
			}).Statement.map((statement) => statement.Sid),
		).not.toContain('StageRecords')
		// It grows with the sites: never inline.
		expect(
			policy('dev').Statement.map((statement) => statement.Sid),
		).not.toContain('StageRecords')
	})

	it("starts and reads the blueprint's builds on the stage's own app and branch only", () => {
		const jobs = `arn:aws:amplify:us-east-1:123456789012:apps/${BLUEPRINT_APPS.stg}/branches/main/jobs/*`
		const statements = deployDocuments('stg').Statement.filter((statement) =>
			(statement.Action ?? []).some((action) =>
				/^amplify:(StartJob|GetJob)$/.test(action),
			),
		)

		expect(statements).toEqual([
			{
				Action: [
					'amplify:GetJob',
					'amplify:StartJob',
					'amplify:StopJob',
				],
				Effect: 'Allow',
				Resource: jobs,
				Sid: 'BlueprintJobs',
			},
			{
				Action: [
					'amplify:GetJob',
					'amplify:StartJob',
					'amplify:StopJob',
				],
				Effect: 'Deny',
				NotResource: jobs,
				Sid: 'NoOtherBlueprintJobs',
			},
		])
		expect(
			deployGuardrailsPolicy({
				...CONTEXT,
				hostNames: [],
				stage: 'dev',
			}).Statement.find((statement) => statement.Sid === 'NoBlueprintJobs'),
		).toEqual({
			Action: [
				'amplify:GetJob',
				'amplify:StartJob',
				'amplify:StopJob',
			],
			Effect: 'Deny',
			Resource: '*',
			Sid: 'NoBlueprintJobs',
		})
	})

	it("creates and keeps the domain of the stage's own app, which takes no tag to be scoped by", () => {
		expect(
			deployDocuments('stg').Statement.find(
				(statement) => statement.Sid === 'BlueprintDomain',
			),
		).toEqual({
			Action: [
				'amplify:CreateDomainAssociation',
				'amplify:DeleteDomainAssociation',
				'amplify:GetDomainAssociation',
				'amplify:UpdateDomainAssociation',
			],
			Effect: 'Allow',
			Resource: `arn:aws:amplify:us-east-1:123456789012:apps/${BLUEPRINT_APPS.stg}/domains/*`,
			Sid: 'BlueprintDomain',
		})
	})

	it("reads Amplify only through the stage's tag: a branch's variables are the blueprint's secrets", () => {
		for (const stage of STAGES) {
			for (const statement of allowing(policy(stage))) {
				const amplify = (statement.Action ?? []).filter((action) =>
					action.startsWith('amplify:'),
				)

				// The job and the domain take no tag: they are held to the app's id.
				if (
					amplify.length === 0 ||
					[
						'BlueprintDomain',
						'BlueprintJobs',
					].includes(statement.Sid)
				) {
					expect(resources(statement).join(' '), statement.Sid).toMatch(
						amplify.length === 0
							? /.*/
							: new RegExp(`apps/${BLUEPRINT_APPS[stage]}/`),
					)
					continue
				}

				expect(statement.Condition?.StringEquals, statement.Sid).toEqual(
					expect.objectContaining({
						[`aws:${statement.Sid === 'StageTaggedManage' ? 'Resource' : 'Request'}Tag/turystack:project`]:
							'acme',
						[`aws:${statement.Sid === 'StageTaggedManage' ? 'Resource' : 'Request'}Tag/turystack:stage`]:
							stage,
					}),
				)
			}
		}

		expect(
			READ_ACTIONS.filter((action) => action.startsWith('amplify:')),
		).toEqual([])
		expect(JSON.stringify(previewPolicy(CONTEXT))).not.toContain('amplify:')
	})

	it("never lets a deploy role change its own role, which its stage prefix matches, nor the preview role or the tests' roles", () => {
		for (const stage of STAGES) {
			const document = deployDocuments(stage)
			const own = `arn:aws:iam::123456789012:role/${stage}-acme-deploy`
			const editable = allowing(document).filter(
				(statement) =>
					(statement.Action ?? []).includes('iam:PutRolePolicy') &&
					resources(statement).some((resource) =>
						new RegExp(
							`^${resource.replaceAll('*', '.*').replaceAll('/', '\\/')}$`,
						).test(own),
					),
			)
			const deny = document.Statement.find(
				(statement) => statement.Sid === 'OwnRoleUnchanged',
			)

			// The stage's roles are editable, and their pattern covers the deploy role…
			expect(editable.map((statement) => statement.Sid)).toEqual([
				'StageRolesBounded',
			])
			// …which an explicit deny takes back, with the preview role.
			expect(deny?.Effect).toBe('Deny')
			expect(deny?.Resource).toEqual([
				own,
				'arn:aws:iam::123456789012:role/acme-preview',
				`arn:aws:iam::123456789012:role/${stage}-acme-test*`,
			])
			expect(deny?.Condition).toBeUndefined()
			expect(deny?.Action).toEqual([
				'iam:AttachRolePolicy',
				'iam:DeleteRole',
				'iam:DeleteRolePermissionsBoundary',
				'iam:DeleteRolePolicy',
				'iam:DetachRolePolicy',
				'iam:PassRole',
				'iam:PutRolePermissionsBoundary',
				'iam:PutRolePolicy',
				'iam:TagRole',
				'iam:UntagRole',
				'iam:UpdateAssumeRolePolicy',
				'iam:UpdateRole',
				'iam:UpdateRoleDescription',
			])
		}
	})

	it('fits the 10,240 characters IAM allows inline on a role, and the 6,144 of a managed policy', () => {
		for (const stage of STAGES) {
			expect(JSON.stringify(policy(stage)).length, stage).toBeLessThan(10_240)
			expect(
				JSON.stringify(deployGuardrailsPolicy(policyContext(stage))).length,
				stage,
			).toBeLessThan(6_144)
			expect(
				JSON.stringify(permissionsBoundaryPolicy(policyContext(stage))).length,
				stage,
			).toBeLessThan(6_144)

			const withWorkers = {
				...policyContext(stage),
				workers: true,
			}

			expect(JSON.stringify(deployPolicy(withWorkers)).length).toBeLessThan(
				10_240,
			)
			expect(
				JSON.stringify(deployGuardrailsPolicy(withWorkers)).length,
			).toBeLessThan(6_144)
			expect(
				JSON.stringify(deployWorkersPolicy(withWorkers)).length,
			).toBeLessThan(6_144)

			// A stage on the host, the workers too: every document still fits.
			const onHost = {
				...withWorkers,
				host: true,
			}

			expect(JSON.stringify(deployPolicy(onHost)).length, stage).toBeLessThan(
				10_240,
			)
			expect(
				JSON.stringify(deployHostPolicy(onHost)).length,
				stage,
			).toBeLessThan(6_144)
			expect(
				JSON.stringify(deployGuardrailsPolicy(onHost)).length,
				stage,
			).toBeLessThan(6_144)
			expect(
				JSON.stringify(permissionsBoundaryPolicy(onHost)).length,
				stage,
			).toBeLessThan(6_144)
		}
	})

	it('fits IAM with a tenth to spare in the worst case: the longest project, twenty sites, every piece on', () => {
		const project = 'p'.repeat(PROJECT_NAME_MAX_LENGTH)
		const zone = 'a-rather-long-zone-name.com.br'

		for (const stage of STAGES) {
			const hostNames = [
				'api',
				'blueprint',
				...Array.from(
					{
						length: 20,
					},
					(_, index) => `site-number-${index}`,
				),
			].flatMap((app) => {
				const host =
					stage === 'prd' ? `${app}.${zone}` : `${stage}-${app}.${zone}`

				return [
					host,
					`_*.${host}`,
				]
			})
			const worst = {
				account: '123456789012',
				blueprint: {
					appId: 'd1234567890abc',
					branch: 'main',
				},
				budget: true,
				dynamodbMigration: true,
				host: true,
				hostNames,
				project,
				region: 'sa-east-1',
				secretsKeyArn:
					'arn:aws:kms:sa-east-1:123456789012:key/12345678-1234-1234-1234-123456789012',
				sesIdentity: stage === 'prd' ? zone : `${stage}.${zone}`,
				stage,
				workers: true,
				zoneId: 'Z0123456789ABCDEFGHIJ',
			}
			const size = (document: PolicyDocument) => JSON.stringify(document).length

			// IAM quotas: 10,240 characters inline per role, 6,144 per managed
			// policy, whitespace not counted (JSON.stringify writes none).
			expect(size(deployPolicy(worst)), stage).toBeLessThan(10_240 * 0.9)

			for (const [name, document] of [
				[
					'guardrails',
					deployGuardrailsPolicy(worst),
				],
				[
					'publish',
					deployPublishPolicy(worst),
				],
				[
					'host',
					deployHostPolicy(worst),
				],
				[
					'workers',
					deployWorkersPolicy(worst),
				],
				[
					'boundary',
					permissionsBoundaryPolicy(worst),
				],
			] as const) {
				expect(size(document), `${stage} ${name}`).toBeLessThan(6_144 * 0.9)
			}

			// Two pages more, in what is left.
			const withPages = {
				...worst,
				hostNames: [
					...hostNames,
					...Array.from(
						{
							length: 2,
						},
						(_, index) => `${stage}-page-number-${index}.${zone}`,
					).flatMap((host) => [
						host,
						`_*.${host}`,
					]),
				],
				pages: Array.from(
					{
						length: 2,
					},
					() => worst.blueprint,
				),
			}

			for (const [name, document] of [
				[
					'guardrails',
					deployGuardrailsPolicy(withPages),
				],
				[
					'publish',
					deployPublishPolicy(withPages),
				],
			] as const) {
				expect(size(document), `${stage} ${name}, pages`).toBeLessThan(6_144)
			}
		}
	})

	it('lets the workers deploy create the idempotency table by its exact name, never delete it', () => {
		const statement = deployWorkersPolicy({
			...policyContext('dev'),
			workers: true,
		}).Statement.find((item) => item.Sid === 'WorkersIdempotencyTable')

		expect(statement?.Effect).toBe('Allow')
		expect(statement?.Resource).toMatch(
			/:table\/dev-[a-z0-9-]+-idempotency-table$/,
		)
		expect(statement?.Action).toContain('dynamodb:CreateTable')
		expect(statement?.Action).toContain('dynamodb:UpdateTimeToLive')
		expect(statement?.Action).not.toContain('dynamodb:DeleteTable')
	})

	it('lets the workers deploy adopt a retained idempotency table: the CLI check and the import reads, on that table only', () => {
		for (const stage of STAGES) {
			const statement = deployWorkersPolicy({
				...policyContext(stage),
				workers: true,
			}).Statement.find((item) => item.Sid === 'WorkersIdempotencyTable')

			expect(statement?.Resource).toMatch(
				new RegExp(`:table/${stage}-[a-z0-9-]+-idempotency-table$`),
			)
			expect(statement?.Action).toEqual(
				expect.arrayContaining([
					'dynamodb:DescribeContinuousBackups',
					'dynamodb:DescribeTable',
					'dynamodb:DescribeTimeToLive',
					'dynamodb:ListTagsOfResource',
				]),
			)
			expect(statement?.Action).not.toContain('dynamodb:DeleteTable')
			expect(statement?.Action).not.toContain('dynamodb:*')
		}
	})

	it('keeps the grants and the denies apart: the inline policy only allows, the guardrails only deny', () => {
		for (const stage of STAGES) {
			expect(
				new Set(policy(stage).Statement.map((statement) => statement.Effect)),
			).toEqual(
				new Set([
					'Allow',
				]),
			)
			expect(
				new Set(
					deployGuardrailsPolicy(policyContext(stage)).Statement.map(
						(statement) => statement.Effect,
					),
				),
			).toEqual(
				new Set([
					'Deny',
				]),
			)
		}
	})

	it('reads with actions that change nothing', () => {
		expect(
			READ_ACTIONS.filter(
				(action) =>
					!READ_ONLY.test(action) &&
					action !== 'ecr:GetAuthorizationToken' &&
					action !== 'sts:GetCallerIdentity',
			),
		).toEqual([])
	})
})

describe('previewPolicy', () => {
	it('reads the dev stack and writes nothing, not even the lock', () => {
		const document = previewPolicy(CONTEXT)

		for (const statement of document.Statement) {
			expect(
				(statement.Action ?? []).filter(
					(action) =>
						!READ_ONLY.test(action) &&
						action !== 'kms:Decrypt' &&
						action !== 'ecr:GetAuthorizationToken' &&
						action !== 'sts:GetCallerIdentity',
				),
				statement.Sid,
			).toEqual([])
		}

		expect(JSON.stringify(document)).not.toMatch(/stg|prd/)
	})
})

describe('trust policies', () => {
	it('trusts one repository in one environment, its listed workflows at their refs, for the STS audience only', () => {
		expect(
			githubTrustPolicy({
				account: '123456789012',
				baseBranch: 'main',
				repository: 'acme-org/acme',
				subject: {
					environment: 'prd',
					workflows: deployRoleWorkflows('prd'),
				},
				subjectPrefix: 'repo:acme-org@11/acme@22',
			}).Statement,
		).toEqual([
			{
				Action: [
					'sts:AssumeRoleWithWebIdentity',
				],
				Condition: {
					StringEquals: {
						'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
						'token.actions.githubusercontent.com:sub':
							'repo:acme-org@11/acme@22:environment:prd',
					},
					StringLike: {
						'token.actions.githubusercontent.com:job_workflow_ref': [
							'acme-org/acme/.github/workflows/release.yml@refs/heads/main',
							'acme-org/acme/.github/workflows/rollback.yml@refs/heads/main',
						],
					},
				},
				Effect: 'Allow',
				Principal: {
					Federated:
						'arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com',
				},
				Sid: 'GitHubActions',
			},
		])

		const preview = githubTrustPolicy({
			account: '123456789012',
			baseBranch: 'main',
			repository: 'acme-org/acme',
			subject: 'pull_request',
			subjectPrefix: 'repo:acme-org@11/acme@22',
		}).Statement[0]

		expect(preview?.Condition).toEqual({
			StringEquals: {
				'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
				'token.actions.githubusercontent.com:sub':
					'repo:acme-org@11/acme@22:pull_request',
			},
			StringLike: {
				'token.actions.githubusercontent.com:job_workflow_ref': [
					'acme-org/acme/.github/workflows/pull-request.yml@refs/pull/*/merge',
				],
			},
		})
		expect(serviceTrustPolicy('ecs-tasks.amazonaws.com').Statement[0]).toEqual({
			Action: [
				'sts:AssumeRole',
			],
			Effect: 'Allow',
			Principal: {
				Service: 'ecs-tasks.amazonaws.com',
			},
			Sid: 'Service',
		})
	})

	it('lets each role be assumed by the workflows that need it and no other', () => {
		const roles = (stage: Stage) => [
			deployRoleWorkflows(stage).join(' '),
			testRoleWorkflows(stage).join(' '),
		]

		expect(roles('dev')).toEqual([
			'main nightly rollback',
			'main nightly',
		])
		expect(roles('prd')).toEqual([
			'release rollback',
			'nightly release',
		])

		for (const stage of [
			'stg',
			'qa',
		]) {
			expect(roles(stage), stage).toEqual([
				'nightly release rollback',
				'nightly release',
			])
		}
	})

	it("trusts Main with the build stage alone when that is a stage of the project's own", () => {
		const stages = [
			'prd',
			'qa',
		]

		expect(deployRoleWorkflows('qa', stages)).toContain('main')
		expect(deployRoleWorkflows('prd', stages)).not.toContain('main')
	})
})

describe('applicationPolicy', () => {
	function application(stage: Stage, sesIdentity?: string): PolicyDocument {
		return applicationPolicy({
			...CONTEXT,
			sesIdentity,
			stage,
		})
	}

	/** Every resource an allowing statement names belongs to the stage. */
	function scopedToStage(document: PolicyDocument, stage: Stage): string[] {
		return document.Statement.filter(
			(statement) => statement.Effect === 'Allow',
		).flatMap((statement) =>
			resources(statement)
				.filter(
					(resource) =>
						!(
							resource.includes(`${stage}-acme-`) ||
							resource.includes(`parameter/${stage}/acme/`) ||
							resource.endsWith(':key/*') ||
							resource.includes(`identity/${stage}.mail.acme.com`)
						),
				)
				.map((resource) => `${statement.Sid} › ${resource}`),
		)
	}

	it('reaches only the stage: its bus, tables, buckets, parameters and email, nothing on *', () => {
		for (const stage of STAGES) {
			const document = application(stage, `${stage}.mail.acme.com`)

			expect(scopedToStage(document, stage), stage).toEqual([])
			expect(document.Statement.flatMap(resources), stage).not.toContain('*')

			for (const other of STAGES.filter((candidate) => candidate !== stage)) {
				expect(JSON.stringify(document)).not.toContain(`${other}-acme-`)
			}
		}
	})

	it('fails the scope check on a resource broader than the stage', () => {
		const document = application('dev')

		document.Statement.push({
			Action: [
				'dynamodb:GetItem',
			],
			Effect: 'Allow',
			Resource: 'arn:aws:dynamodb:us-east-1:123456789012:table/*',
			Sid: 'TooBroad',
		})

		expect(scopedToStage(document, 'dev')).toEqual([
			'TooBroad › arn:aws:dynamodb:us-east-1:123456789012:table/*',
		])
	})

	it("never lets the running code write a site's bucket", () => {
		const deny = application('dev').Statement.find(
			(statement) => statement.Effect === 'Deny',
		)

		expect(deny).toEqual({
			Action: [
				's3:*',
			],
			Effect: 'Deny',
			Resource: [
				'arn:aws:s3:::dev-acme-site-*',
				'arn:aws:s3:::dev-acme-site-*/*',
			],
			Sid: 'NoSiteBuckets',
		})
	})

	it('sends email only through the stage identity and configuration set, when the project sends any', () => {
		expect(
			application('dev').Statement.some(
				(statement) => statement.Sid === 'StageEmail',
			),
		).toBe(false)
		expect(
			application('prd', 'mail.acme.com').Statement.find(
				(statement) => statement.Sid === 'StageEmail',
			),
		).toEqual({
			Action: [
				'ses:SendEmail',
				'ses:SendRawEmail',
			],
			Effect: 'Allow',
			Resource: [
				'arn:aws:ses:us-east-1:123456789012:configuration-set/prd-acme-email',
				'arn:aws:ses:us-east-1:123456789012:identity/mail.acme.com',
			],
			Sid: 'StageEmail',
		})
	})

	it("publishes to the stage's realtime namespaces only when it has them, held to the stage by their tags", () => {
		expect(JSON.stringify(application('dev'))).not.toContain('appsync')

		const document = applicationPolicy({
			...CONTEXT,
			realtimeNamespaces: [
				'user',
				'chat',
			],
			stage: 'stg',
		})

		expect(
			document.Statement.filter((statement) =>
				JSON.stringify(statement).includes('appsync'),
			),
		).toEqual([
			{
				Action: [
					'appsync:EventPublish',
				],
				Condition: {
					StringEquals: {
						'aws:ResourceTag/turystack:project': 'acme',
						'aws:ResourceTag/turystack:stage': 'stg',
					},
				},
				Effect: 'Allow',
				Resource: [
					'arn:aws:appsync:us-east-1:123456789012:apis/*/channelNamespace/user',
					'arn:aws:appsync:us-east-1:123456789012:apis/*/channelNamespace/chat',
				],
				Sid: 'StageRealtimePublish',
			},
		])
	})
})
