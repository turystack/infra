import { STAGES, type Stage } from '@turystack/nestjs-config/env'
import { describe, expect, it } from 'vitest'

import { ACME } from './__fixtures__/declaration.js'
import { amplify, defineInfra, email } from './declaration.js'
import { deployRoleWorkflows, testRoleWorkflows } from './github.js'
import {
	MOBILE_PUBLISHING_STAGES,
	MOBILE_STORE_PARAMETER_KEYS,
	mobileSigningSecretName,
	mobileStoreParameterName,
	sharedNames,
	stageEmailIdentity,
	testInboxBucketName,
	testInboxIndexerName,
} from './names.js'
import {
	ATTACHABLE_MANAGED_POLICIES,
	applicationPolicy,
	artifactsBucketPolicy,
	deployGuardrailsArn,
	deployGuardrailsPolicy,
	deployHostPolicy,
	deployPolicy,
	deployPublishPolicy,
	deployWorkersPolicy,
	dynamodbMigrationPolicy,
	githubTrustPolicy,
	hostRolePolicy,
	hostSnapshotsPolicy,
	type PolicyDocument,
	type PolicyStatement,
	permissionsBoundaryArn,
	permissionsBoundaryPolicy,
	previewPolicy,
	TAGGING_ACTION_PATTERNS,
	TAGGING_ACTIONS,
	type TrustPolicyDocument,
	testInboxBucketPolicy,
	testInboxIndexerPolicy,
	testInboxRuleArn,
	testRolePolicy,
} from './policies.js'
import { stageHostNames } from './shared-program.js'

/**
 * A small IAM evaluator, enough for the statements these policies write:
 * actions and resources with `*` and `?`, `NotResource`, and the condition
 * operators they use — the string, ARN and `Null` operators, `IfExists`,
 * `ForAnyValue:` and `ForAllValues:`. Condition keys are matched ignoring
 * case, as IAM does. An explicit deny in any document wins; otherwise the
 * identity's documents must allow and, when the role has one, so must its
 * permissions boundary.
 *
 * It is not AWS: it proves what the documents say, not how each service
 * fills the request context. That part is listed in the README.
 */
type RequestContext = Record<string, string | string[]>

type AuthorizationRequest = {
	action: string
	context?: RequestContext
	resource: string
}

type Decision =
	| {
			decision: 'Allow'
	  }
	| {
			decision: 'ExplicitDeny'
			statements: string[]
	  }
	| {
			decision: 'ImplicitDeny'
	  }

// biome-ignore lint/suspicious/noTemplateCurlyInString: an IAM variable
const LITERAL_ASTERISK = '${*}'

function wildcardMatches(
	pattern: string,
	value: string,
	ignoreCase: boolean,
): boolean {
	// `${*}` is IAM's literal asterisk.
	const expression = (pattern.match(/\$\{\*\}|./gs) ?? [])
		.map((character) =>
			character === '*'
				? '.*'
				: character === LITERAL_ASTERISK
					? '\\*'
					: character === '?'
						? '.'
						: character.replace(/[.+^${}()|[\]\\/]/g, '\\$&'),
		)
		.join('')

	return new RegExp(`^${expression}$`, ignoreCase ? 'i' : '').test(value)
}

function asList(value: string | string[] | undefined): string[] {
	if (value === undefined) {
		return []
	}

	return Array.isArray(value)
		? value
		: [
				value,
			]
}

function lookup(
	context: RequestContext,
	key: string,
): string | string[] | undefined {
	const found = Object.keys(context).find(
		(candidate) => candidate.toLowerCase() === key.toLowerCase(),
	)

	return found === undefined ? undefined : context[found]
}

function valueMatches(
	baseOperator: string,
	policyValues: string[],
	contextValue: string,
): boolean {
	switch (baseOperator) {
		case 'StringEquals':
		case 'StringNotEquals':
		case 'ArnEquals':
		case 'ArnNotEquals':
			return policyValues.some((policyValue) =>
				baseOperator.startsWith('Arn')
					? wildcardMatches(policyValue, contextValue, false)
					: policyValue === contextValue,
			)
		case 'StringEqualsIgnoreCase':
		case 'StringNotEqualsIgnoreCase':
			return policyValues.some(
				(policyValue) =>
					policyValue.toLowerCase() === contextValue.toLowerCase(),
			)
		case 'StringLike':
		case 'StringNotLike':
		case 'ArnLike':
		case 'ArnNotLike':
			return policyValues.some((policyValue) =>
				wildcardMatches(policyValue, contextValue, false),
			)
		default:
			throw new Error(`The evaluator does not know ${baseOperator}`)
	}
}

function conditionHolds(
	operator: string,
	key: string,
	policyValue: string | string[],
	context: RequestContext,
): boolean {
	const setOperator = operator.startsWith('ForAnyValue:')
		? 'ForAnyValue'
		: operator.startsWith('ForAllValues:')
			? 'ForAllValues'
			: undefined
	const withoutSet = operator.replace(/^For(Any|All)Values?:/, '')
	const ifExists = withoutSet.endsWith('IfExists')
	const baseOperator = withoutSet.replace(/IfExists$/, '')
	const contextValue = lookup(context, key)
	const policyValues = asList(policyValue)

	if (baseOperator === 'Null') {
		const absent = contextValue === undefined

		return policyValues.includes(absent ? 'true' : 'false')
	}

	const negated = baseOperator.includes('Not')

	if (contextValue === undefined) {
		if (ifExists || setOperator === 'ForAllValues') {
			return true
		}

		return setOperator === 'ForAnyValue' ? false : negated
	}

	const holdsFor = (value: string) =>
		negated
			? !valueMatches(baseOperator, policyValues, value)
			: valueMatches(baseOperator, policyValues, value)
	const contextValues = asList(contextValue)

	if (setOperator === 'ForAllValues') {
		return contextValues.every(holdsFor)
	}

	if (setOperator === 'ForAnyValue') {
		return contextValues.some(holdsFor)
	}

	if (contextValues.length !== 1) {
		throw new Error(`${key} has many values: use ForAnyValue or ForAllValues`)
	}

	return holdsFor(contextValues[0] as string)
}

function statementApplies(
	statement: PolicyStatement,
	request: AuthorizationRequest,
): boolean {
	// NotAction: every action but those listed.
	const actionMatches =
		statement.NotAction !== undefined
			? !statement.NotAction.some((action) =>
					wildcardMatches(action, request.action, true),
				)
			: (statement.Action ?? []).some((action) =>
					wildcardMatches(action, request.action, true),
				)
	const resourceMatches =
		statement.NotResource !== undefined
			? !asList(statement.NotResource).some((resource) =>
					wildcardMatches(resource, request.resource, false),
				)
			: asList(statement.Resource).some((resource) =>
					wildcardMatches(resource, request.resource, false),
				)
	const conditionsHold = Object.entries(statement.Condition ?? {}).every(
		([operator, keys]) =>
			Object.entries(keys).every(([key, value]) =>
				conditionHolds(operator, key, value, request.context ?? {}),
			),
	)

	return actionMatches && resourceMatches && conditionsHold
}

function authorize(
	principal: {
		boundary?: PolicyDocument
		identity: PolicyDocument[]
	},
	request: AuthorizationRequest,
): Decision {
	const every = [
		...principal.identity,
		...(principal.boundary
			? [
					principal.boundary,
				]
			: []),
	].flatMap((document) => document.Statement)
	const denies = every.filter(
		(statement) =>
			statement.Effect === 'Deny' && statementApplies(statement, request),
	)

	if (denies.length > 0) {
		return {
			decision: 'ExplicitDeny',
			statements: denies.map((statement) => statement.Sid),
		}
	}

	const allows = (documents: PolicyDocument[]) =>
		documents
			.flatMap((document) => document.Statement)
			.some(
				(statement) =>
					statement.Effect === 'Allow' && statementApplies(statement, request),
			)
	const identityAllows = allows(principal.identity)
	const boundaryAllows = principal.boundary
		? allows([
				principal.boundary,
			])
		: true

	return identityAllows && boundaryAllows
		? {
				decision: 'Allow',
			}
		: {
				decision: 'ImplicitDeny',
			}
}

const ACCOUNT = '123456789012'
const REGION = 'us-east-1'
const STAGE_TAG = 'turystack:stage'
const PROJECT_TAG = 'turystack:project'

function policyContext(stage: Stage) {
	return {
		account: ACCOUNT,
		apiHost: `${stage}-api.acme.com`,
		blueprint: {
			appId: `${stage}-blueprint-app-id`,
			branch: 'main',
		},
		hostNames: [
			`${stage}-api.acme.com`,
			`_*.${stage}-api.acme.com`,
		],
		project: 'acme',
		region: REGION,
		secretsKeyArn: `arn:aws:kms:${REGION}:${ACCOUNT}:key/state`,
		sesIdentity: `${stage}.mail.acme.com`,
		stage,
		zoneId: 'Z0123456789',
	}
}

/** A stage's deploy role, as IAM sees it: the inline grants and the attached guardrails. */
function deployRole(stage: Stage) {
	return {
		identity: [
			deployPolicy(policyContext(stage)),
			deployGuardrailsPolicy(policyContext(stage)),
			deployPublishPolicy(policyContext(stage)),
		],
	}
}

/** The same role of a project with workers: its workers grants attached too. */
function deployRoleWithWorkers(stage: Stage) {
	const context = {
		...policyContext(stage),
		workers: true,
	}

	return {
		identity: [
			deployPolicy(context),
			deployGuardrailsPolicy(context),
			deployPublishPolicy(context),
			deployWorkersPolicy(context),
		],
	}
}

function boundaryOf(stage: Stage): PolicyDocument {
	return permissionsBoundaryPolicy(policyContext(stage))
}

const role = (name: string) => `arn:aws:iam::${ACCOUNT}:role/${name}`
const boundaryArn = (stage: Stage) =>
	permissionsBoundaryArn({
		account: ACCOUNT,
		project: 'acme',
		stage,
	})
const ADMINISTRATOR_ACCESS = 'arn:aws:iam::aws:policy/AdministratorAccess'

/** A request that writes the stage tag, as AWS fills the context of one. */
function tagging(value: string, key = STAGE_TAG): RequestContext {
	return {
		[`aws:RequestTag/${key}`]: value,
		'aws:TagKeys': [
			key,
		],
	}
}

/** What every request of the project carries, as Pulumi's default tags send it. */
function createdBy(stage: Stage, project = 'acme'): RequestContext {
	return {
		[`aws:RequestTag/${PROJECT_TAG}`]: project,
		[`aws:RequestTag/${STAGE_TAG}`]: stage,
		'aws:TagKeys': [
			PROJECT_TAG,
			STAGE_TAG,
		],
	}
}

function taggedWith(stage: Stage, project = 'acme'): RequestContext {
	return {
		[`aws:ResourceTag/${PROJECT_TAG}`]: project,
		[`aws:ResourceTag/${STAGE_TAG}`]: stage,
	}
}

function expectDeniedBy(decision: Decision, statement: string) {
	expect(decision.decision).toBe('ExplicitDeny')
	expect(
		decision.decision === 'ExplicitDeny' ? decision.statements : [],
	).toContain(statement)
}

describe('a deploy role cannot escalate through the roles it creates', () => {
	it('creates a role only under its prefix and only with its stage boundary', () => {
		for (const stage of STAGES) {
			const deploy = deployRole(stage)
			const escalation = role(`${stage}-acme-escalation`)

			expectDeniedBy(
				authorize(deploy, {
					action: 'iam:CreateRole',
					resource: escalation,
				}),
				'RolesBounded',
			)
			expectDeniedBy(
				authorize(deploy, {
					action: 'iam:CreateRole',
					context: {
						'iam:PermissionsBoundary': ADMINISTRATOR_ACCESS,
					},
					resource: escalation,
				}),
				'RolesBounded',
			)

			for (const other of STAGES.filter((candidate) => candidate !== stage)) {
				expectDeniedBy(
					authorize(deploy, {
						action: 'iam:CreateRole',
						context: {
							'iam:PermissionsBoundary': boundaryArn(other),
						},
						resource: escalation,
					}),
					'RolesBounded',
				)
			}

			expectDeniedBy(
				authorize(deploy, {
					action: 'iam:CreateRole',
					context: {
						'iam:PermissionsBoundary': boundaryArn(stage),
					},
					resource: role('administrator'),
				}),
				'RolesUnderPrefix',
			)
			expectDeniedBy(
				authorize(deploy, {
					action: 'iam:UpdateAssumeRolePolicy',
					resource: role('administrator'),
				}),
				'RolesUnderPrefix',
			)
			expect(
				authorize(deploy, {
					action: 'iam:CreateRole',
					context: {
						...createdBy(stage),
						'iam:PermissionsBoundary': boundaryArn(stage),
					},
					resource: escalation,
				}),
			).toEqual({
				decision: 'Allow',
			})
		}
	})

	it('gives permissions only to a role that carries the boundary, and attaches no managed policy but the listed ones', () => {
		const deploy = deployRole('dev')
		const unbounded = role('dev-acme-unbounded')
		const bounded = {
			'iam:PermissionsBoundary': boundaryArn('dev'),
		}

		for (const action of [
			'iam:PutRolePolicy',
			'iam:AttachRolePolicy',
		]) {
			expectDeniedBy(
				authorize(deploy, {
					action,
					context: {
						'iam:PolicyARN': ATTACHABLE_MANAGED_POLICIES[0] as string,
					},
					resource: unbounded,
				}),
				'RolesBounded',
			)
		}

		expect(
			authorize(deploy, {
				action: 'iam:AttachRolePolicy',
				context: {
					...bounded,
					'iam:PolicyARN': ADMINISTRATOR_ACCESS,
				},
				resource: role('dev-acme-workers-role'),
			}),
		).toEqual({
			decision: 'ImplicitDeny',
		})
		expect(
			authorize(deploy, {
				action: 'iam:AttachRolePolicy',
				context: {
					...bounded,
					'iam:PolicyARN': ATTACHABLE_MANAGED_POLICIES[0] as string,
				},
				resource: role('dev-acme-workers-role'),
			}),
		).toEqual({
			decision: 'Allow',
		})
		expect(
			authorize(deploy, {
				action: 'iam:PutRolePolicy',
				context: bounded,
				resource: role('dev-acme-workers-role'),
			}),
		).toEqual({
			decision: 'Allow',
		})
	})

	it('grants no unbounded role even without its guardrails: the grants themselves name the boundary', () => {
		const grantsOnly = {
			identity: [
				deployPolicy(policyContext('dev')),
			],
		}

		for (const action of [
			'iam:AttachRolePolicy',
			'iam:CreateRole',
			'iam:PutRolePermissionsBoundary',
			'iam:PutRolePolicy',
		]) {
			expect(
				authorize(grantsOnly, {
					action,
					context: {
						'iam:PolicyARN': ATTACHABLE_MANAGED_POLICIES[0] as string,
					},
					resource: role('dev-acme-escalation'),
				}),
				action,
			).toEqual({
				decision: 'ImplicitDeny',
			})
		}
	})

	it('never removes nor swaps a boundary, nor edits the boundary or its own guardrails', () => {
		const deploy = deployRole('dev')
		const bounded = role('dev-acme-api-task')

		expectDeniedBy(
			authorize(deploy, {
				action: 'iam:DeleteRolePermissionsBoundary',
				context: {
					'iam:PermissionsBoundary': boundaryArn('dev'),
				},
				resource: bounded,
			}),
			'BoundaryKept',
		)
		expectDeniedBy(
			authorize(deploy, {
				action: 'iam:PutRolePermissionsBoundary',
				context: {
					'iam:PermissionsBoundary': ADMINISTRATOR_ACCESS,
				},
				resource: bounded,
			}),
			'RolesBounded',
		)

		for (const policy of [
			boundaryArn('dev'),
			deployGuardrailsArn({
				account: ACCOUNT,
				project: 'acme',
				stage: 'dev',
			}),
		]) {
			for (const action of [
				'iam:CreatePolicyVersion',
				'iam:DeletePolicy',
				'iam:SetDefaultPolicyVersion',
			]) {
				expectDeniedBy(
					authorize(deploy, {
						action,
						resource: policy,
					}),
					'ManagedPoliciesUnchanged',
				)
			}
		}
	})

	it('leaves its own role and the preview role untouched, and detaches nothing from them', () => {
		for (const stage of STAGES) {
			const deploy = deployRole(stage)

			for (const target of [
				role(`${stage}-acme-deploy`),
				role('acme-preview'),
			]) {
				for (const action of [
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
				]) {
					expectDeniedBy(
						authorize(deploy, {
							action,
							context: {
								'iam:PassedToService': 'lambda.amazonaws.com',
								'iam:PermissionsBoundary': boundaryArn(stage),
								'iam:PolicyARN': ATTACHABLE_MANAGED_POLICIES[0] as string,
							},
							resource: target,
						}),
						'OwnRoleUnchanged',
					)
				}
			}
		}
	})

	it('passes the role that syncs the DynamoDB tables only when the project declares it, and only to a container', () => {
		const pass = (dynamodbMigration: boolean, service: string) => {
			const context = {
				...policyContext('dev'),
				dynamodbMigration,
			}

			return authorize(
				{
					identity: [
						deployPolicy(context),
						deployGuardrailsPolicy(context),
						deployPublishPolicy(context),
					],
				},
				{
					action: 'iam:PassRole',
					context: {
						'iam:PassedToService': service,
					},
					resource: role('dev-acme-api-migration-dynamodb'),
				},
			)
		}

		expect(pass(true, 'ecs-tasks.amazonaws.com')).toEqual({
			decision: 'Allow',
		})
		expect(pass(true, 'lambda.amazonaws.com').decision).not.toBe('Allow')
		expectDeniedBy(
			pass(false, 'ecs-tasks.amazonaws.com'),
			'PassOnlyRuntimeRoles',
		)
	})

	it('lets the sync create and update its own tables, read the names of the others, and delete none', () => {
		const sync = {
			boundary: permissionsBoundaryPolicy({
				...policyContext('dev'),
				dynamodbMigration: true,
			}),
			identity: [
				dynamodbMigrationPolicy({
					account: ACCOUNT,
					project: 'acme',
					region: REGION,
					stage: 'dev',
					tables: [
						'idempotent-requests',
					],
				}),
			],
		}
		const decisionOf = (action: string, table: string) =>
			authorize(sync, {
				action: `dynamodb:${action}`,
				resource: `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${table}`,
			}).decision

		for (const action of [
			'CreateTable',
			'DescribeContinuousBackups',
			'DescribeTable',
			'DescribeTimeToLive',
			'ListTagsOfResource',
			'TagResource',
			'UpdateContinuousBackups',
			'UpdateTable',
			'UpdateTimeToLive',
		]) {
			expect(decisionOf(action, 'dev-acme-idempotent-requests'), action).toBe(
				'Allow',
			)
		}

		expect(
			authorize(sync, {
				action: 'dynamodb:ListTables',
				resource: '*',
			}).decision,
		).toBe('Allow')
		expect(decisionOf('DescribeTable', 'dev-acme-idempotency-table')).toBe(
			'Allow',
		)

		for (const [action, table] of [
			[
				'DeleteTable',
				'dev-acme-idempotent-requests',
			],
			[
				'GetItem',
				'dev-acme-idempotent-requests',
			],
			[
				'UpdateTable',
				'dev-acme-idempotency-table',
			],
			[
				'CreateTable',
				'prd-acme-idempotent-requests',
			],
			[
				'DescribeTable',
				'prd-acme-idempotent-requests',
			],
		] as const) {
			expect(decisionOf(action, table), `${action} ${table}`).not.toBe('Allow')
		}
	})

	it("passes only the stage's runtime roles, each to its own service", () => {
		const deploy = deployRole('dev')
		const pass = (name: string, service: string) =>
			authorize(deploy, {
				action: 'iam:PassRole',
				context: {
					'iam:PassedToService': service,
				},
				resource: role(name),
			})

		expect(pass('dev-acme-api-task', 'ecs-tasks.amazonaws.com')).toEqual({
			decision: 'Allow',
		})
		expect(pass('dev-acme-api-execution', 'ecs-tasks.amazonaws.com')).toEqual({
			decision: 'Allow',
		})
		expect(pass('dev-acme-workers-role', 'lambda.amazonaws.com')).toEqual({
			decision: 'Allow',
		})
		// the one workers role, to Scheduler too: no role per schedule
		expect(pass('dev-acme-workers-role', 'scheduler.amazonaws.com')).toEqual({
			decision: 'Allow',
		})
		expect(pass('dev-acme-api-task', 'scheduler.amazonaws.com')).toEqual({
			decision: 'ImplicitDeny',
		})
		expect(pass('dev-acme-api-task', 'ec2.amazonaws.com')).toEqual({
			decision: 'ImplicitDeny',
		})
		expect(pass('dev-acme-workers-role', 'ecs-tasks.amazonaws.com')).toEqual({
			decision: 'ImplicitDeny',
		})
		expectDeniedBy(
			pass('dev-acme-escalation', 'lambda.amazonaws.com'),
			'PassOnlyRuntimeRoles',
		)
		expectDeniedBy(
			pass('stg-acme-api-task', 'ecs-tasks.amazonaws.com'),
			'PassOnlyRuntimeRoles',
		)
	})

	it('holds a role it creates and gives everything to inside the stage, with no IAM at all', () => {
		// The escalation: a role under the prefix, with the boundary, whose
		// own policy allows everything, assumed by the deploy role.
		const escalated = {
			boundary: boundaryOf('dev'),
			identity: [
				{
					Statement: [
						{
							Action: [
								'*',
							],
							Effect: 'Allow' as const,
							Resource: '*',
							Sid: 'Everything',
						},
					],
					Version: '2012-10-17' as const,
				},
			],
		}

		for (const action of [
			'iam:AttachRolePolicy',
			'iam:CreateAccessKey',
			'iam:CreateRole',
			'iam:CreateUser',
			'iam:DeleteRolePermissionsBoundary',
			'iam:PassRole',
			'iam:PutRolePolicy',
			'iam:UpdateAssumeRolePolicy',
		]) {
			expectDeniedBy(
				authorize(escalated, {
					action,
					resource: role('dev-acme-api-task'),
				}),
				'NoIdentityChanges',
			)
		}

		for (const request of [
			{
				action: 's3:GetObject',
				resource: 'arn:aws:s3:::stg-acme-files-abc123/report.csv',
			},
			{
				action: 'dynamodb:Scan',
				resource: `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/prd-acme-orders`,
			},
			{
				action: 'ssm:GetParameter',
				resource: `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/prd/acme/DATABASE_URL`,
			},
			{
				action: 'ec2:CreateTags',
				context: {
					...tagging('dev'),
					...taggedWith('stg'),
				},
				resource: `arn:aws:ec2:${REGION}:${ACCOUNT}:vpc/vpc-stg`,
			},
			{
				action: 'ec2:RunInstances',
				resource: `arn:aws:ec2:${REGION}:${ACCOUNT}:instance/*`,
			},
			{
				action: 'organizations:LeaveOrganization',
				resource: '*',
			},
			{
				action: 'kms:Decrypt',
				resource: `arn:aws:kms:${REGION}:${ACCOUNT}:key/state`,
			},
		]) {
			expect(authorize(escalated, request), request.action).toEqual({
				decision: 'ImplicitDeny',
			})
		}

		expect(
			authorize(escalated, {
				action: 's3:GetObject',
				resource: 'arn:aws:s3:::dev-acme-files-abc123/report.csv',
			}),
		).toEqual({
			decision: 'Allow',
		})
		expectDeniedBy(
			authorize(escalated, {
				action: 'sqs:TagQueue',
				context: tagging('stg'),
				resource: `arn:aws:sqs:${REGION}:${ACCOUNT}:dev-acme-orders`,
			}),
			'StageTagOwnValue',
		)
	})

	it("keeps every grant the stage's running code has: the boundary cuts none of them", () => {
		const stage = 'dev'
		const sample = (resource: string) => resource.replaceAll('*', 'sample')
		const application = applicationPolicy({
			account: ACCOUNT,
			project: 'acme',
			region: REGION,
			sesIdentity: `${stage}.mail.acme.com`,
			stage,
		})
		const granted = application.Statement.filter(
			(statement) => statement.Effect === 'Allow',
		).flatMap((statement) =>
			(statement.Action ?? []).flatMap((action) =>
				asList(statement.Resource).map((resource) => ({
					action,
					context: Object.fromEntries(
						Object.entries(statement.Condition?.StringEquals ?? {}).map(
							([key, value]) => [
								key,
								asList(value)[0] as string,
							],
						),
					),
					resource: sample(resource),
				})),
			),
		)
		// The execution role (stage program), AWSLambdaVPCAccessExecutionRole
		// and the workers' stack (nestjs-events), as their resources resolve.
		const runtime = [
			...granted,
			{
				action: 'ecr:GetAuthorizationToken',
				resource: '*',
			},
			{
				action: 'ecr:BatchGetImage',
				resource: `arn:aws:ecr:${REGION}:${ACCOUNT}:repository/acme-api`,
			},
			{
				action: 'logs:PutLogEvents',
				resource: `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/ecs/dev-acme-api:log-stream:api/1`,
			},
			{
				action: 'logs:CreateLogGroup',
				resource: `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/aws/lambda/dev-acme-order-created`,
			},
			{
				action: 'ec2:CreateNetworkInterface',
				resource: '*',
			},
			{
				action: 'sqs:ReceiveMessage',
				resource: `arn:aws:sqs:${REGION}:${ACCOUNT}:dev-acme-order-created-queue`,
			},
			{
				action: 'dynamodb:GetRecords',
				resource: `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/dev-acme-orders/stream/2026-11-23T00:00:00.000`,
			},
			{
				action: 'dynamodb:ListStreams',
				resource: '*',
			},
		]

		expect(granted.length).toBeGreaterThan(10)

		for (const request of runtime) {
			expect(
				authorize(
					{
						boundary: boundaryOf(stage),
						identity: [
							{
								Statement: [
									{
										Action: [
											request.action,
										],
										Effect: 'Allow',
										Resource: request.resource,
										Sid: 'Granted',
									},
								],
								Version: '2012-10-17',
							},
						],
					},
					request,
				),
				`${request.action} ${request.resource}`,
			).toEqual({
				decision: 'Allow',
			})
		}
	})
})

describe("a deploy role cannot take another stage's resource by its tag", () => {
	const otherStageResources = [
		`arn:aws:ec2:${REGION}:${ACCOUNT}:vpc/vpc-stg`,
		`arn:aws:cloudfront::${ACCOUNT}:distribution/E2STG`,
		`arn:aws:amplify:${REGION}:${ACCOUNT}:apps/stg-blueprint-app-id`,
		`arn:aws:servicediscovery:${REGION}:${ACCOUNT}:namespace/ns-stg`,
		`arn:aws:acm:${REGION}:${ACCOUNT}:certificate/stg`,
		`arn:aws:ecs:${REGION}:${ACCOUNT}:service/stg-acme-cluster/stg-acme-api`,
	]

	it("never retags a resource that carries another stage's tag, with any tagging action", () => {
		const deploy = deployRole('dev')

		for (const action of TAGGING_ACTIONS) {
			for (const resource of otherStageResources) {
				for (const context of [
					tagging('dev'),
					tagging('dev', 'TURYSTACK:STAGE'),
					{
						'aws:TagKeys': [
							STAGE_TAG,
						],
					},
				]) {
					expectDeniedBy(
						authorize(deploy, {
							action,
							context: {
								...context,
								...taggedWith('stg'),
							},
							resource,
						}),
						'OtherStageTagsUnchanged',
					)
				}
			}
		}
	})

	it("touches nothing of another stage's even while its request carries its own tag", () => {
		const deploy = deployRole('dev')

		for (const action of [
			'ec2:CreateNetworkInterface',
			'ec2:DeleteVpc',
			'cloudfront:UpdateDistribution',
			'amplify:UpdateApp',
			'servicediscovery:DeleteNamespace',
		]) {
			// The request carries every tag a real create of the stage sends.
			for (const owner of [
				taggedWith('stg'),
				taggedWith('dev', 'acme-x'),
			]) {
				expect(
					authorize(deploy, {
						action,
						context: {
							...createdBy('dev'),
							...owner,
						},
						resource: `arn:aws:ec2:${REGION}:${ACCOUNT}:subnet/subnet-other`,
					}),
					action,
				).toEqual({
					decision: 'ImplicitDeny',
				})
			}
		}
	})

	it('claims no existing network resource without the stage tag, but tags what it creates', () => {
		const deploy = deployRole('dev')

		expectDeniedBy(
			authorize(deploy, {
				action: 'ec2:CreateTags',
				context: tagging('dev'),
				resource: `arn:aws:ec2:${REGION}:${ACCOUNT}:vpc/vpc-default`,
			}),
			'UntaggedNetworkUnclaimed',
		)
		expect(
			authorize(deploy, {
				action: 'ec2:CreateTags',
				context: {
					...createdBy('dev'),
					'ec2:CreateAction': 'CreateVpc',
				},
				resource: `arn:aws:ec2:${REGION}:${ACCOUNT}:vpc/*`,
			}),
		).toEqual({
			decision: 'Allow',
		})
	})

	it('sets the stage tag only to its own value, and never removes it', () => {
		const deploy = deployRole('dev')

		for (const other of [
			'stg',
			'prd',
			'Dev',
		]) {
			expectDeniedBy(
				authorize(deploy, {
					action: 'ec2:CreateVpc',
					context: tagging(other),
					resource: `arn:aws:ec2:${REGION}:${ACCOUNT}:vpc/*`,
				}),
				'StageTagOwnValue',
			)
		}

		expectDeniedBy(
			authorize(deploy, {
				action: 'cloudfront:TagResource',
				context: {
					...tagging('stg', 'Turystack:Stage'),
					...taggedWith('dev'),
				},
				resource: `arn:aws:cloudfront::${ACCOUNT}:distribution/E1DEV`,
			}),
			'StageTagOwnValue',
		)
		expectDeniedBy(
			authorize(deploy, {
				action: 'cloudfront:UntagResource',
				context: {
					'aws:TagKeys': [
						STAGE_TAG,
					],
					...taggedWith('dev'),
				},
				resource: `arn:aws:cloudfront::${ACCOUNT}:distribution/E1DEV`,
			}),
			'StageTagOwnValue',
		)
		expectDeniedBy(
			authorize(deploy, {
				action: 'apigateway:PUT',
				context: tagging('dev'),
				resource: `arn:aws:apigateway:${REGION}::/tags/arn%3Aaws%3Aapigateway%3Aus-east-1%3A%3A%2Fapis%2Fstg-api`,
			}),
			'ApiTagsUnchanged',
		)
	})

	it('creates what a first deploy needs and takes no tag', () => {
		const context = {
			...policyContext('dev'),
			host: true,
		}
		const deploy = {
			identity: [
				...deployRole('dev').identity,
				deployHostPolicy(context),
			],
		}

		for (const request of [
			{
				action: 'cloudfront:CreateOriginAccessControl',
				resource: `arn:aws:cloudfront::${ACCOUNT}:origin-access-control/*`,
			},
			{
				action: 'route53:CreateHostedZone',
				resource: '*',
			},
			{
				action: 'ec2:RunInstances',
				resource: `arn:aws:ec2:${REGION}::image/ami-1`,
			},
			{
				action: 'ec2:RunInstances',
				resource: `arn:aws:ec2:${REGION}:${ACCOUNT}:volume/*`,
			},
		]) {
			expect(authorize(deploy, request), request.resource).toEqual({
				decision: 'Allow',
			})
		}

		// The instance itself still has to carry the stage's tags.
		expect(
			authorize(deploy, {
				action: 'ec2:RunInstances',
				resource: `arn:aws:ec2:${REGION}:${ACCOUNT}:instance/*`,
			}),
		).toEqual({
			decision: 'ImplicitDeny',
		})
	})

	it('creates an API and its stage with their tags, which API Gateway authorizes on /tags with a literal * for the id', () => {
		const deploy = deployRole('dev')

		for (const created of [
			'apis%2F*',
			'apis%2Fdev-api%2Fstages%2F*',
			'vpclinks%2F*',
		]) {
			expect(
				authorize(deploy, {
					action: 'apigateway:POST',
					context: createdBy('dev'),
					resource: `arn:aws:apigateway:${REGION}::/tags/arn%3Aaws%3Aapigateway%3Aus-east-1%3A%3A%2Fv2%2F${created}`,
				}),
				created,
			).toEqual({
				decision: 'Allow',
			})
		}
	})

	it("creates the API's domain name with its tags, and tags no other", () => {
		const deploy = deployRole('dev')
		const tag = (host: string) =>
			authorize(deploy, {
				action: 'apigateway:PUT',
				context: createdBy('dev'),
				resource: `arn:aws:apigateway:${REGION}::/tags/arn%3Aaws%3Aapigateway%3Aus-east-1%3A%3A%2Fdomainnames%2F${host}`,
			})

		expect(tag('dev-api.acme.com')).toEqual({
			decision: 'Allow',
		})

		for (const other of [
			'stg-api.acme.com',
			'api.acme.com',
			'other-dev-api.acme.com',
		]) {
			expectDeniedBy(tag(other), 'ApiTagsUnchanged')
		}
	})

	it('still creates, tags and manages what is its own', () => {
		const deploy = deployRole('dev')
		const created = createdBy('dev')

		for (const request of [
			{
				action: 'ec2:CreateVpc',
				context: created,
				resource: `arn:aws:ec2:${REGION}:${ACCOUNT}:vpc/*`,
			},
			{
				action: 'cloudfront:CreateDistributionWithTags',
				context: created,
				resource: `arn:aws:cloudfront::${ACCOUNT}:distribution/*`,
			},
			{
				action: 'cloudfront:UpdateDistribution',
				context: taggedWith('dev'),
				resource: `arn:aws:cloudfront::${ACCOUNT}:distribution/E1DEV`,
			},
			{
				action: 'cloudfront:TagResource',
				context: {
					...taggedWith('dev'),
					[`aws:RequestTag/${PROJECT_TAG}`]: 'acme',
					'aws:TagKeys': [
						PROJECT_TAG,
					],
				},
				resource: `arn:aws:cloudfront::${ACCOUNT}:distribution/E1DEV`,
			},
			{
				action: 'iam:CreateRole',
				context: {
					...created,
					'iam:PermissionsBoundary': boundaryArn('dev'),
				},
				resource: role('dev-acme-api-task'),
			},
			{
				action: 'iam:TagRole',
				context: created,
				resource: role('dev-acme-api-task'),
			},
			{
				action: 'iam:GetRole',
				resource: role('dev-acme-api-task'),
			},
			{
				action: 'ecs:RegisterTaskDefinition',
				context: created,
				resource: '*',
			},
			{
				action: 'amplify:StartJob',
				resource: `arn:aws:amplify:${REGION}:${ACCOUNT}:apps/dev-blueprint-app-id/branches/main/jobs/*`,
			},
		]) {
			expect(authorize(deploy, request), request.action).toEqual({
				decision: 'Allow',
			})
		}
	})
})

describe("a deploy role cannot touch a longer project's resources in the same account", () => {
	// `acme-x` shares the account: its names start with `dev-acme-` too.
	const other = 'acme-x'

	it("changes, passes and retags none of the other project's roles", () => {
		for (const deploy of [
			deployRole('dev'),
			deployRoleWithWorkers('dev'),
		]) {
			for (const target of [
				'dev-acme-x-deploy',
				'dev-acme-x-api-task',
				'dev-acme-x-Nightly-scheduler',
			]) {
				for (const action of [
					'iam:AttachRolePolicy',
					'iam:DeleteRolePermissionsBoundary',
					'iam:PassRole',
					'iam:PutRolePolicy',
					'iam:TagRole',
					'iam:UpdateAssumeRolePolicy',
				]) {
					expectDeniedBy(
						authorize(deploy, {
							action,
							context: {
								...taggedWith('dev', other),
								'iam:PassedToService': 'scheduler.amazonaws.com',
								'iam:PermissionsBoundary': boundaryArn('dev'),
								'iam:PolicyARN': ATTACHABLE_MANAGED_POLICIES[0] as string,
							},
							resource: role(target),
						}),
						'OtherProjectRolesUnchanged',
					)
				}
			}
		}
	})

	it("creates no role carrying the other project's tag, and claims none of its resources by tagging", () => {
		const deploy = deployRole('dev')

		expectDeniedBy(
			authorize(deploy, {
				action: 'iam:CreateRole',
				context: {
					...createdBy('dev', other),
					'iam:PermissionsBoundary': boundaryArn('dev'),
				},
				resource: role('dev-acme-x-impostor'),
			}),
			'ProjectTagOwnValue',
		)

		for (const action of TAGGING_ACTIONS) {
			expectDeniedBy(
				authorize(deploy, {
					action,
					context: {
						...createdBy('dev'),
						...taggedWith('dev', other),
					},
					resource: `arn:aws:ec2:${REGION}:${ACCOUNT}:vpc/vpc-acme-x`,
				}),
				'OtherProjectTagsUnchanged',
			)
		}
	})

	it("manages none of the other project's resources of the same stage, by tag or by a name its prefix matches", () => {
		const deploy = deployRoleWithWorkers('dev')
		const owned = taggedWith('dev', other)

		for (const request of [
			{
				action: 'ec2:DeleteVpc',
				resource: `arn:aws:ec2:${REGION}:${ACCOUNT}:vpc/vpc-acme-x`,
			},
			{
				action: 'cloudfront:UpdateDistribution',
				resource: `arn:aws:cloudfront::${ACCOUNT}:distribution/E3ACMEX`,
			},
			{
				action: 'ecs:UpdateService',
				resource: `arn:aws:ecs:${REGION}:${ACCOUNT}:service/dev-acme-x-cluster/dev-acme-x-api`,
			},
			{
				action: 'rds:DeleteDBInstance',
				resource: `arn:aws:rds:${REGION}:${ACCOUNT}:db:dev-acme-x-database`,
			},
			{
				action: 'logs:DeleteLogGroup',
				resource: `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/ecs/dev-acme-x-api`,
			},
			{
				action: 's3:DeleteBucket',
				resource: 'arn:aws:s3:::dev-acme-x-site-console-abc123',
			},
			{
				action: 'lambda:UpdateFunctionCode',
				resource: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:dev-acme-x-OrderCreated`,
			},
			{
				action: 'sqs:PurgeQueue',
				resource: `arn:aws:sqs:${REGION}:${ACCOUNT}:dev-acme-x-orders`,
			},
			{
				action: 'events:PutRule',
				resource: `arn:aws:events:${REGION}:${ACCOUNT}:rule/dev-acme-x-bus/dev-acme-x-ntf-notify-rule`,
			},
		]) {
			expect(
				authorize(deploy, {
					...request,
					context: owned,
				}),
				request.action,
			).toEqual({
				decision: 'ImplicitDeny',
			})
		}
	})

	it("keeps a role made with the boundary off the other project's resources too", () => {
		const escalated = {
			boundary: boundaryOf('dev'),
			identity: [
				{
					Statement: [
						{
							Action: [
								'*',
							],
							Effect: 'Allow' as const,
							Resource: '*',
							Sid: 'Everything',
						},
					],
					Version: '2012-10-17' as const,
				},
			],
		}

		expect(
			authorize(escalated, {
				action: 'dynamodb:DeleteTable',
				context: taggedWith('dev', other),
				resource: `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/dev-acme-x-orders`,
			}),
		).toEqual({
			decision: 'ImplicitDeny',
		})
	})

	it('leaves one gap, by name alone: what carries no tag in the request, like an S3 object', () => {
		// S3 puts no resource tag in an object's request context, so a longer
		// project's object is told apart only by the name: the README says so.
		expect(
			authorize(deployRole('dev'), {
				action: 's3:GetObject',
				resource: 'arn:aws:s3:::dev-acme-x-files-abc123/report.csv',
			}),
		).toEqual({
			decision: 'Allow',
		})
	})
})

describe("a deploy role deploys its stage's workers, and nothing of another stage's", () => {
	const regional = (service: string, resource: string) =>
		`arn:aws:${service}:${REGION}:${ACCOUNT}:${resource}`

	it('reads and deletes a mapping that is already gone, and never one of another function', () => {
		const deploy = deployRoleWithWorkers('dev')
		const resource = regional('lambda', 'event-source-mapping:an-id')

		for (const action of [
			'lambda:DeleteEventSourceMapping',
			'lambda:GetEventSourceMapping',
		]) {
			const decided = (name?: string) =>
				authorize(deploy, {
					action,
					context:
						name === undefined
							? {}
							: {
									'lambda:FunctionArn': regional('lambda', `function:${name}`),
								},
					resource,
				}).decision

			expect(decided()).toBe('Allow')
			expect(decided('dev-acme-ord-order-created-fn')).toBe('Allow')
			expect(decided('prd-acme-ord-order-created-fn')).not.toBe('Allow')
			expect(decided('dev-other-ord-order-created-fn')).not.toBe('Allow')
		}
	})

	it('creates what the SST stack of its stage needs', () => {
		const deploy = deployRoleWithWorkers('dev')
		const created = createdBy('dev')

		for (const request of [
			{
				action: 'lambda:CreateFunction',
				context: created,
				resource: regional('lambda', 'function:dev-acme-ord-order-created-fn'),
			},
			{
				action: 'iam:PassRole',
				context: {
					'iam:PassedToService': 'lambda.amazonaws.com',
				},
				resource: role('dev-acme-workers-role'),
			},
			{
				action: 'lambda:CreateEventSourceMapping',
				context: {
					...created,
					'lambda:FunctionArn': regional(
						'lambda',
						'function:dev-acme-ord-order-created-fn',
					),
				},
				resource: '*',
			},
			{
				action: 'sqs:CreateQueue',
				context: created,
				resource: regional('sqs', 'dev-acme-ord-order-created-dlq'),
			},
			{
				action: 'events:CreateEventBus',
				context: created,
				resource: regional('events', 'event-bus/dev-acme-bus'),
			},
			{
				action: 'events:PutRule',
				context: created,
				resource: regional(
					'events',
					'rule/dev-acme-bus/dev-acme-ntf-notify-order-rule',
				),
			},
			{
				// an S3 rule, on the default bus
				action: 'events:PutRule',
				context: created,
				resource: regional('events', 'rule/dev-acme-fil-uploaded-rule'),
			},
			{
				action: 'scheduler:CreateSchedule',
				resource: regional(
					'scheduler',
					'schedule/default/dev-acme-ord-nightly-sch',
				),
			},
			{
				// Scheduler invokes the function as the one workers role
				action: 'iam:PassRole',
				context: {
					'iam:PassedToService': 'scheduler.amazonaws.com',
				},
				resource: role('dev-acme-workers-role'),
			},
			{
				action: 's3:PutObject',
				resource: 'arn:aws:s3:::sst-state-abc123/app/acme-workers/dev.json',
			},
			{
				action: 's3:PutObject',
				resource:
					'arn:aws:s3:::sst-state-abc123/snapshot/acme-workers/dev/0001.json',
			},
			{
				action: 's3:PutObject',
				resource:
					'arn:aws:s3:::sst-asset-abc123/assets/OrderCreated-code-0f1e2d.zip',
			},
			{
				action: 's3:PutObjectTagging',
				resource:
					'arn:aws:s3:::sst-asset-abc123/assets/OrderCreated-code-0f1e2d.zip',
			},
			{
				action: 's3:GetObjectTagging',
				resource:
					'arn:aws:s3:::sst-asset-abc123/assets/OrderCreated-code-0f1e2d.zip',
			},
			{
				action: 's3:DeleteObject',
				resource:
					'arn:aws:s3:::sst-asset-abc123/assets/OrderCreated-code-0f1e2d.zip',
			},
			{
				action: 's3:PutObject',
				resource: `arn:aws:s3:::sst-asset-abc123/sourcemap/arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/aws/lambda/dev-acme-ord-order-created-fn/0f1e2d.bundle.mjs.map`,
			},
			{
				action: 's3:PutObjectTagging',
				resource: `arn:aws:s3:::sst-asset-abc123/sourcemap/arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/aws/lambda/dev-acme-ord-order-created-fn/0f1e2d.bundle.mjs.map`,
			},
			{
				action: 'ssm:PutParameter',
				resource: regional('ssm', 'parameter/sst/passphrase/acme-workers/dev'),
			},
			{
				action: 'ssm:GetParameters',
				resource: regional('ssm', 'parameter/sst/bootstrap'),
			},
		]) {
			expect(
				authorize(deploy, request),
				`${request.action} ${request.resource}`,
			).toEqual({
				decision: 'Allow',
			})
		}
	})

	it("reaches no other stage's workers, and does not bootstrap SST", () => {
		const deploy = deployRoleWithWorkers('dev')

		for (const request of [
			{
				action: 's3:PutObject',
				resource: `arn:aws:s3:::sst-asset-abc123/sourcemap/arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/aws/lambda/prd-acme-ord-order-created-fn/0f1e2d.bundle.mjs.map`,
			},
			{
				action: 'lambda:UpdateFunctionCode',
				resource: regional('lambda', 'function:stg-acme-ord-order-created-fn'),
			},
			{
				action: 'lambda:CreateEventSourceMapping',
				context: {
					'lambda:FunctionArn': regional(
						'lambda',
						'function:prd-acme-ord-order-created-fn',
					),
				},
				resource: '*',
			},
			{
				action: 'sqs:PurgeQueue',
				resource: regional('sqs', 'prd-acme-ord-order-created-dlq'),
			},
			{
				action: 'events:PutRule',
				resource: regional(
					'events',
					'rule/prd-acme-bus/prd-acme-ntf-notify-order-rule',
				),
			},
			{
				action: 'events:DeleteRule',
				resource: regional('events', 'rule/prd-acme-fil-uploaded-rule'),
			},
			{
				action: 'scheduler:DeleteSchedule',
				resource: regional(
					'scheduler',
					'schedule/default/stg-acme-ord-nightly-sch',
				),
			},
			{
				// a schedule of a longer project, under dev-acme- too
				action: 'scheduler:DeleteSchedule',
				context: {
					'aws:ResourceTag/turystack:project': 'acme-x',
				},
				resource: regional(
					'scheduler',
					'schedule/default/dev-acme-x-ord-nightly-sch',
				),
			},
			{
				action: 's3:PutObject',
				resource: 'arn:aws:s3:::sst-state-abc123/app/acme-workers/prd.json',
			},
			{
				action: 's3:PutObject',
				resource: 'arn:aws:s3:::sst-state-abc123/app/acme-x-workers/dev.json',
			},
			{
				action: 'ssm:GetParameter',
				resource: regional('ssm', 'parameter/sst/passphrase/acme-workers/prd'),
			},
			{
				action: 'ssm:PutParameter',
				resource: regional('ssm', 'parameter/sst/bootstrap'),
			},
			{
				action: 's3:CreateBucket',
				resource: 'arn:aws:s3:::sst-state-abc123',
			},
			{
				action: 'iam:PassRole',
				context: {
					'iam:PassedToService': 'lambda.amazonaws.com',
				},
				resource: role('dev-acme-Nightly-scheduler'),
			},
			{
				// no role but the one workers role reaches Scheduler
				action: 'iam:PassRole',
				context: {
					'iam:PassedToService': 'scheduler.amazonaws.com',
				},
				resource: role('dev-acme-Nightly-scheduler'),
			},
		] as AuthorizationRequest[]) {
			expect(
				authorize(deploy, request),
				`${request.action} ${request.resource}`,
			).not.toEqual({
				decision: 'Allow',
			})
		}

		expectDeniedBy(
			authorize(deploy, {
				action: 'iam:CreateRole',
				context: createdBy('dev'),
				resource: role('dev-acme-Nightly-scheduler'),
			}),
			'RolesBounded',
		)
	})

	it('grants nothing of the workers to a project without them', () => {
		expect(deployWorkersPolicy(policyContext('dev')).Statement).toEqual([])
		expect(
			authorize(deployRole('dev'), {
				action: 'lambda:CreateFunction',
				context: createdBy('dev'),
				resource: regional('lambda', 'function:dev-acme-OrderCreated'),
			}),
		).toEqual({
			decision: 'ImplicitDeny',
		})
	})

	it("lets the scheduler's role invoke the stage's functions through the boundary", () => {
		for (const request of [
			{
				action: 'lambda:InvokeFunction',
				resource: regional('lambda', 'function:dev-acme-Nightly'),
			},
			{
				action: 'sqs:SendMessage',
				resource: regional('sqs', 'dev-acme-Nightly-dlq'),
			},
		]) {
			expect(
				authorize(
					{
						boundary: boundaryOf('dev'),
						identity: [
							{
								Statement: [
									{
										Action: [
											request.action,
										],
										Effect: 'Allow',
										Resource: request.resource,
										Sid: 'SchedulerInline',
									},
								],
								Version: '2012-10-17',
							},
						],
					},
					request,
				),
			).toEqual({
				decision: 'Allow',
			})
		}
	})
})

describe('the tagging patterns', () => {
	it('match every tagging action, and each pattern one of them at least', () => {
		for (const action of TAGGING_ACTIONS) {
			expect(
				TAGGING_ACTION_PATTERNS.some((pattern) =>
					wildcardMatches(pattern, action, true),
				),
				action,
			).toBe(true)
		}

		for (const pattern of TAGGING_ACTION_PATTERNS) {
			expect(
				TAGGING_ACTIONS.some((action) =>
					wildcardMatches(pattern, action, true),
				),
				pattern,
			).toBe(true)
		}
	})
})

describe('the evaluator', () => {
	it('reads the operators as IAM does: a missing key fails a positive test and passes a negated one', () => {
		expect(conditionHolds('StringEquals', 'k', 'v', {})).toBe(false)
		expect(conditionHolds('StringNotEquals', 'k', 'v', {})).toBe(true)
		expect(conditionHolds('StringEqualsIfExists', 'k', 'v', {})).toBe(true)
		expect(
			conditionHolds('StringEqualsIfExists', 'k', 'v', {
				K: 'w',
			}),
		).toBe(false)
		expect(conditionHolds('Null', 'k', 'true', {})).toBe(true)
		expect(
			conditionHolds('Null', 'k', 'false', {
				k: 'v',
			}),
		).toBe(true)
		expect(
			conditionHolds('ForAnyValue:StringEqualsIgnoreCase', 'k', 'A', {
				k: [
					'b',
					'a',
				],
			}),
		).toBe(true)
		expect(conditionHolds('ForAnyValue:StringEquals', 'k', 'a', {})).toBe(false)
		expect(conditionHolds('ForAllValues:StringEquals', 'k', 'a', {})).toBe(true)
		expect(
			conditionHolds('ArnEquals', 'k', 'arn:aws:iam::aws:policy/*', {
				k: 'arn:aws:iam::aws:policy/AdministratorAccess',
			}),
		).toBe(true)
		expect(() =>
			conditionHolds('NumericEquals', 'k', '1', {
				k: '1',
			}),
		).toThrow('NumericEquals')
	})

	it('lets an explicit deny win, and needs the boundary to allow too', () => {
		const allowEverything: PolicyDocument = {
			Statement: [
				{
					Action: [
						's3:*',
					],
					Effect: 'Allow',
					Resource: '*',
					Sid: 'Everything',
				},
			],
			Version: '2012-10-17',
		}
		const request = {
			action: 's3:GetObject',
			resource: 'arn:aws:s3:::bucket/key',
		}

		expect(
			authorize(
				{
					identity: [
						allowEverything,
					],
				},
				request,
			),
		).toEqual({
			decision: 'Allow',
		})
		expect(
			authorize(
				{
					boundary: {
						Statement: [],
						Version: '2012-10-17',
					},
					identity: [
						allowEverything,
					],
				},
				request,
			),
		).toEqual({
			decision: 'ImplicitDeny',
		})
		expect(
			authorize(
				{
					identity: [
						allowEverything,
						{
							Statement: [
								{
									Action: [
										's3:Get*',
									],
									Effect: 'Deny',
									NotResource: 'arn:aws:s3:::other/*',
									Sid: 'NotOther',
								},
							],
							Version: '2012-10-17',
						},
					],
				},
				request,
			),
		).toEqual({
			decision: 'ExplicitDeny',
			statements: [
				'NotOther',
			],
		})
	})
})

describe('the test inbox is read by its own stage and project only', () => {
	const inboxOf = (stage: Stage, project = 'acme') =>
		`arn:aws:s3:::${testInboxBucketName({
			account: ACCOUNT,
			project,
			region: REGION,
			stage,
		})}`
	const runtimeOf = (stage: Stage, testInboxReader: boolean) => ({
		boundary: boundaryOf(stage),
		identity: [
			applicationPolicy({
				account: ACCOUNT,
				project: 'acme',
				region: REGION,
				sesIdentity: `${stage}.mail.acme.com`,
				stage,
				testInboxReader,
			}),
		],
	})
	const message = (bucket: string) =>
		`${bucket}/inbox/e2e+dev-e2e-202611231200-1a2b3c4d-member@e2e.dev.mail.acme.com/2026-11-23T12:00:00.000Z-m.eml`

	it("lets the stage's API list, read, keep and remove under inbox/", () => {
		const api = runtimeOf('dev', true)
		const inbox = inboxOf('dev')

		for (const action of [
			's3:GetObject',
			's3:PutObject',
			's3:DeleteObject',
		]) {
			expect(
				authorize(api, {
					action,
					resource: message(inbox),
				}),
			).toEqual({
				decision: 'Allow',
			})
		}

		expect(
			authorize(api, {
				action: 's3:ListBucket',
				context: {
					's3:prefix':
						'inbox/e2e+dev-e2e-202611231200-1a2b3c4d-member@e2e.dev.mail.acme.com/',
				},
				resource: inbox,
			}),
		).toEqual({
			decision: 'Allow',
		})
	})

	it('keeps the API out of what SES wrote raw, and from listing outside inbox/', () => {
		const api = runtimeOf('dev', true)
		const inbox = inboxOf('dev')

		expectDeniedBy(
			authorize(api, {
				action: 's3:GetObject',
				resource: `${inbox}/raw/m`,
			}),
			'TestInboxRawUntouched',
		)
		expectDeniedBy(
			authorize(api, {
				action: 's3:ListBucket',
				context: {
					's3:prefix': 'raw/',
				},
				resource: inbox,
			}),
			'TestInboxListedByAddress',
		)
		expectDeniedBy(
			authorize(api, {
				action: 's3:ListBucket',
				resource: inbox,
			}),
			'TestInboxListedByAddress',
		)
	})

	it("denies another stage's inbox and a longer project's, and the workers every inbox", () => {
		const api = runtimeOf('dev', true)

		expect(
			authorize(api, {
				action: 's3:GetObject',
				resource: message(inboxOf('stg')),
			}),
		).toEqual({
			decision: 'ImplicitDeny',
		})
		expectDeniedBy(
			authorize(api, {
				action: 's3:GetObject',
				resource: message(inboxOf('dev', 'acme-x')),
			}),
			'OtherProjectTestInboxes',
		)
		expectDeniedBy(
			authorize(runtimeOf('dev', false), {
				action: 's3:GetObject',
				resource: message(inboxOf('dev')),
			}),
			'NoTestInbox',
		)
	})

	it("lets SES write raw only through the stage's own rule", () => {
		const bucket = inboxOf('dev')
		const policy = testInboxBucketPolicy({
			account: ACCOUNT,
			project: 'acme',
			region: REGION,
			stage: 'dev',
		})
		const ses = {
			identity: [
				policy,
			],
		}
		const fromRule = (stage: Stage, account = ACCOUNT) => ({
			'aws:SourceAccount': account,
			'aws:SourceArn': testInboxRuleArn({
				account,
				project: 'acme',
				region: REGION,
				stage,
			}),
		})

		expect(policy.Statement.map((statement) => statement.Principal)).toEqual([
			{
				Service: 'ses.amazonaws.com',
			},
		])
		expect(
			authorize(ses, {
				action: 's3:PutObject',
				context: fromRule('dev'),
				resource: `${bucket}/raw/m`,
			}),
		).toEqual({
			decision: 'Allow',
		})

		for (const request of [
			{
				action: 's3:PutObject',
				context: fromRule('stg'),
				resource: `${bucket}/raw/m`,
			},
			{
				action: 's3:PutObject',
				context: fromRule('dev', '999999999999'),
				resource: `${bucket}/raw/m`,
			},
			{
				action: 's3:PutObject',
				context: fromRule('dev'),
				resource: message(bucket),
			},
			{
				action: 's3:GetObject',
				context: fromRule('dev'),
				resource: `${bucket}/raw/m`,
			},
		]) {
			expect(authorize(ses, request)).toEqual({
				decision: 'ImplicitDeny',
			})
		}
	})

	it("lets the indexer copy raw/ to inbox/ of its stage's bucket, nothing else", () => {
		const indexer = {
			identity: [
				testInboxIndexerPolicy({
					account: ACCOUNT,
					project: 'acme',
					region: REGION,
					stage: 'dev',
				}),
			],
		}
		const bucket = inboxOf('dev')

		expect(
			authorize(indexer, {
				action: 's3:GetObject',
				resource: `${bucket}/raw/m`,
			}),
		).toEqual({
			decision: 'Allow',
		})
		expect(
			authorize(indexer, {
				action: 's3:PutObject',
				resource: message(bucket),
			}),
		).toEqual({
			decision: 'Allow',
		})

		for (const request of [
			{
				action: 's3:PutObject',
				resource: `${bucket}/raw/m`,
			},
			{
				action: 's3:GetObject',
				resource: message(bucket),
			},
			{
				action: 's3:GetObject',
				resource: `${inboxOf('stg')}/raw/m`,
			},
			{
				action: 's3:DeleteObject',
				resource: `${bucket}/raw/m`,
			},
		]) {
			expect(authorize(indexer, request)).toEqual({
				decision: 'ImplicitDeny',
			})
		}
	})

	it("keeps the stage's deploy role off what bootstrap owns: the bucket's policy and lifecycle, the indexer", () => {
		const deploy = deployRoleWithWorkers('dev')
		const bucket = inboxOf('dev')
		const indexer = testInboxIndexerName('dev', 'acme')

		for (const action of [
			's3:PutBucketPolicy',
			's3:DeleteBucketPolicy',
			's3:PutLifecycleConfiguration',
			's3:DeleteBucket',
			's3:PutEncryptionConfiguration',
		]) {
			expectDeniedBy(
				authorize(deploy, {
					action,
					resource: bucket,
				}),
				'TestInboxBootstrapOwned',
			)
		}

		for (const { sid, ...request } of [
			{
				action: 'lambda:UpdateFunctionCode',
				resource: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${indexer}`,
				sid: 'TestInboxBootstrapOwned',
			},
			{
				action: 'iam:PutRolePolicy',
				context: {
					'iam:PermissionsBoundary': boundaryArn('dev'),
				},
				resource: role(indexer),
				sid: 'OwnRoleUnchanged',
			},
		]) {
			expectDeniedBy(authorize(deploy, request), sid)
		}

		const functionArn = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${indexer}`
		const mapping = (name: string) =>
			authorize(deploy, {
				action: 'lambda:CreateEventSourceMapping',
				context: {
					'lambda:FunctionArn': `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${name}`,
				},
				resource: `arn:aws:lambda:${REGION}:${ACCOUNT}:event-source-mapping:*`,
			}).decision

		expect(mapping('dev-acme-send-birthday')).toBe('Allow')
		expect(mapping(indexer)).not.toBe('Allow')

		// Nor a role it creates, whatever that role is given.
		const created = {
			boundary: boundaryOf('dev'),
			identity: [
				{
					Statement: [
						{
							Action: [
								'*',
							],
							Effect: 'Allow' as const,
							Resource: '*',
							Sid: 'Everything',
						},
					],
					Version: '2012-10-17' as const,
				},
			],
		}

		expectDeniedBy(
			authorize(created, {
				action: 'lambda:UpdateFunctionCode',
				resource: functionArn,
			}),
			'NoTestInboxIndexer',
		)

		// Nor the E2E jobs, which invoke the stage's handlers.
		expectDeniedBy(
			authorize(
				{
					identity: [
						testRolePolicy({
							account: ACCOUNT,
							parameterKeys: [],
							project: 'acme',
							region: REGION,
							stage: 'dev',
							workers: true,
						}),
					],
				},
				{
					action: 'lambda:InvokeFunction',
					resource: functionArn,
				},
			),
			'NoTestInboxIndexer',
		)

		// The workers' deploy manages the stage's functions, and no other
		// stage's (the E2E jobs invoke them with the test role instead).
		expect(
			authorize(deploy, {
				action: 'lambda:InvokeFunction',
				resource: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:dev-acme-send-birthday`,
			}),
		).toEqual({
			decision: 'Allow',
		})
		expect(
			authorize(deploy, {
				action: 'lambda:InvokeFunction',
				resource: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:stg-acme-send-birthday`,
			}).decision,
		).not.toBe('Allow')
	})
})

describe("a commit's artifact is written once, by dev, and never replaced", () => {
	const bucket = `arn:aws:s3:::${
		sharedNames({
			account: ACCOUNT,
			project: 'acme',
			region: REGION,
		}).artifactsBucket
	}`
	const tarball = `${bucket}/abc123/console.tar.gz`
	const onlyIfAbsent = {
		's3:if-none-match': '*',
	}
	/** A principal as S3 evaluates it: its own documents and the bucket's policy. */
	const withBucket = (principal: { identity: PolicyDocument[] }) => ({
		identity: [
			...principal.identity,
			artifactsBucketPolicy({
				account: ACCOUNT,
				project: 'acme',
				region: REGION,
			}),
		],
	})

	it('lets dev write a new artifact, with If-None-Match, and read it back', () => {
		const deploy = withBucket(deployRoleWithWorkers('dev'))

		expect(
			authorize(deploy, {
				action: 's3:PutObject',
				context: onlyIfAbsent,
				resource: tarball,
			}),
		).toEqual({
			decision: 'Allow',
		})
		expect(
			authorize(deploy, {
				action: 's3:GetObject',
				resource: tarball,
			}),
		).toEqual({
			decision: 'Allow',
		})
		// The stage's record is rewritten on every deploy: no condition there.
		expect(
			authorize(deploy, {
				action: 's3:PutObject',
				resource: `${bucket}/deployments/dev.json`,
			}),
		).toEqual({
			decision: 'Allow',
		})
	})

	it('refuses an overwrite, a delete or a copy of an artifact: by the role, and by the bucket for anyone', () => {
		for (const stage of STAGES) {
			const deploy = withBucket(deployRoleWithWorkers(stage))

			for (const action of [
				's3:PutObject',
				's3:DeleteObject',
				's3:DeleteObjectVersion',
			]) {
				const decision = authorize(deploy, {
					action,
					resource: tarball,
				})

				expectDeniedBy(decision, 'ArtifactsNeverReplaced')
				expectDeniedBy(
					decision,
					action === 's3:PutObject' ? 'ArtifactsWrittenOnce' : 'ArtifactsKept',
				)
			}
		}

		// A principal granted everything — a person, a role made by a deploy
		// role — still cannot replace one: the bucket's policy names no one.
		const administrator = withBucket({
			identity: [
				{
					Statement: [
						{
							Action: [
								's3:*',
							],
							Effect: 'Allow',
							Resource: '*',
							Sid: 'Everything',
						},
					],
					Version: '2012-10-17',
				},
			],
		})

		expectDeniedBy(
			authorize(administrator, {
				action: 's3:PutObject',
				resource: tarball,
			}),
			'ArtifactsWrittenOnce',
		)
		expectDeniedBy(
			authorize(administrator, {
				action: 's3:DeleteObject',
				resource: tarball,
			}),
			'ArtifactsKept',
		)
	})

	it('lets stg and prd only read artifacts and write their own record', () => {
		for (const stage of [
			'stg',
			'prd',
		] as const) {
			const deploy = withBucket(deployRole(stage))

			expect(
				authorize(deploy, {
					action: 's3:PutObject',
					context: onlyIfAbsent,
					resource: tarball,
				}),
			).toEqual({
				decision: 'ImplicitDeny',
			})
			expect(
				authorize(deploy, {
					action: 's3:PutObject',
					resource: `${bucket}/deployments/dev.json`,
				}),
			).toEqual({
				decision: 'ImplicitDeny',
			})
		}
	})
})

describe("a native app's release is signed by its own stage, with its own project's secret", () => {
	const signing = (stage: Stage, project: string, app: string) =>
		`arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${mobileSigningSecretName(stage, project, app)}-AbCdEf`

	it("lets each stage read the signing secret of each of its project's apps", () => {
		for (const stage of STAGES) {
			for (const app of [
				'customer-android',
				'customer-ios',
			]) {
				expect(
					authorize(deployRole(stage), {
						action: 'secretsmanager:GetSecretValue',
						resource: signing(stage, 'acme', app),
					}),
					`${stage} › ${app}`,
				).toEqual({
					decision: 'Allow',
				})
			}
		}
	})

	it("gives no stage another stage's secret, a longer project's, a change or any other secret", () => {
		const refused: [
			Stage,
			AuthorizationRequest,
		][] = [
			[
				'dev',
				{
					action: 'secretsmanager:GetSecretValue',
					resource: signing('stg', 'acme', 'customer-ios'),
				},
			],
			[
				'stg',
				{
					action: 'secretsmanager:GetSecretValue',
					resource: signing('prd', 'acme', 'customer-ios'),
				},
			],
			[
				'prd',
				{
					action: 'secretsmanager:GetSecretValue',
					resource: signing('dev', 'acme', 'customer-ios'),
				},
			],
			[
				'dev',
				{
					action: 'secretsmanager:GetSecretValue',
					resource: signing('dev', 'acme-x', 'customer-ios'),
				},
			],
			// A project named after the prefix: dashes would make its secret ours.
			[
				'dev',
				{
					action: 'secretsmanager:GetSecretValue',
					resource: signing('dev', 'acme-signing', 'customer-ios'),
				},
			],
			[
				'prd',
				{
					action: 'secretsmanager:PutSecretValue',
					resource: signing('prd', 'acme', 'customer-ios'),
				},
			],
			[
				'dev',
				{
					action: 'secretsmanager:GetSecretValue',
					resource: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:dev/acme/other-AbCdEf`,
				},
			],
		]

		for (const [stage, request] of refused) {
			expect(
				authorize(deployRole(stage), request).decision,
				`${stage} › ${request.action} ${request.resource}`,
			).not.toBe('Allow')
		}
	})

	it('keeps every signing secret from the test role', () => {
		const tests = {
			identity: [
				testRolePolicy({
					account: ACCOUNT,
					parameterKeys: [
						'API_URL',
						'TEST_API_KEY',
					],
					project: 'acme',
					region: REGION,
					stage: 'dev',
					workers: true,
				}),
			],
		}

		expect(
			authorize(tests, {
				action: 'secretsmanager:GetSecretValue',
				resource: signing('dev', 'acme', 'customer-ios'),
			}).decision,
		).not.toBe('Allow')
	})
})

describe('the store credentials are read by the deploy role of a publishing stage alone', () => {
	const credential = (stage: Stage, project: string, key: string) =>
		`arn:aws:ssm:${REGION}:${ACCOUNT}:parameter${mobileStoreParameterName(stage, project, key)}`
	const keys = Object.values(MOBILE_STORE_PARAMETER_KEYS)

	it('lets dev and prd read and decrypt their own App Store Connect key and Play service account', () => {
		for (const stage of MOBILE_PUBLISHING_STAGES) {
			for (const key of keys) {
				expect(
					authorize(deployRole(stage), {
						action: 'ssm:GetParameter',
						resource: credential(stage, 'acme', key),
					}),
					`${stage} › ${key}`,
				).toEqual({
					decision: 'Allow',
				})
			}

			expect(
				authorize(deployRole(stage), {
					action: 'kms:Decrypt',
					context: {
						'kms:ViaService': `ssm.${REGION}.amazonaws.com`,
					},
					resource: `arn:aws:kms:${REGION}:${ACCOUNT}:key/any`,
				}),
			).toEqual({
				decision: 'Allow',
			})
		}

		expect(MOBILE_PUBLISHING_STAGES).toEqual([
			'dev',
			'prd',
		])
	})

	it("refuses them to stg, to another stage's or project's role, to a write, to the running code, the test role and the preview role", () => {
		const key = MOBILE_STORE_PARAMETER_KEYS.appStoreConnectKey
		const runtime = (stage: Stage) => ({
			boundary: permissionsBoundaryPolicy({
				account: ACCOUNT,
				project: 'acme',
				region: REGION,
				stage,
			}),
			identity: [
				applicationPolicy({
					account: ACCOUNT,
					project: 'acme',
					region: REGION,
					stage,
				}),
			],
		})
		const refused: [
			string,
			{
				boundary?: PolicyDocument
				identity: PolicyDocument[]
			},
			AuthorizationRequest,
		][] = [
			[
				'stg reads its own',
				deployRole('stg'),
				{
					action: 'ssm:GetParameter',
					resource: credential('stg', 'acme', key),
				},
			],
			[
				"dev reads prd's",
				deployRole('dev'),
				{
					action: 'ssm:GetParameter',
					resource: credential('prd', 'acme', key),
				},
			],
			[
				"prd reads a longer project's",
				deployRole('prd'),
				{
					action: 'ssm:GetParameter',
					resource: credential('prd', 'acme-x', key),
				},
			],
			[
				'dev writes its own',
				deployRole('dev'),
				{
					action: 'ssm:PutParameter',
					resource: credential('dev', 'acme', key),
				},
			],
			[
				'the dev API reads it',
				runtime('dev'),
				{
					action: 'ssm:GetParameter',
					resource: credential('dev', 'acme', key),
				},
			],
			[
				'the prd API reads it',
				runtime('prd'),
				{
					action: 'ssm:GetParameter',
					resource: credential('prd', 'acme', key),
				},
			],
			[
				'the dev test role reads it',
				{
					identity: [
						testRolePolicy({
							account: ACCOUNT,
							parameterKeys: [
								'API_URL',
								'TEST_API_KEY',
							],
							project: 'acme',
							region: REGION,
							stage: 'dev',
							workers: true,
						}),
					],
				},
				{
					action: 'ssm:GetParameter',
					resource: credential('dev', 'acme', key),
				},
			],
			[
				'the preview role reads it',
				{
					identity: [
						previewPolicy(policyContext('dev')),
					],
				},
				{
					action: 'ssm:GetParameter',
					resource: credential('dev', 'acme', key),
				},
			],
		]

		for (const [label, principal, request] of refused) {
			expect(authorize(principal, request).decision, label).not.toBe('Allow')
		}
	})
})

describe('a test role runs a suite, and deploys nothing', () => {
	const parameter = (stage: Stage, key: string) =>
		`arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/${stage}/acme/${key}`
	const testRole = (stage: Stage) => ({
		identity: [
			testRolePolicy({
				account: ACCOUNT,
				parameterKeys: [
					'API_URL',
					'TEST_API_KEY',
					'CONSOLE_ORIGIN',
				],
				project: 'acme',
				region: REGION,
				stage,
				workers: true,
			}),
			artifactsBucketPolicy({
				account: ACCOUNT,
				project: 'acme',
				region: REGION,
			}),
		],
	})

	it("reads the suite's parameters, decrypts them through SSM and invokes the stage's handlers", () => {
		const tests = testRole('dev')

		for (const request of [
			{
				action: 'ssm:GetParameter',
				resource: parameter('dev', 'TEST_API_KEY'),
			},
			{
				action: 'ssm:GetParameter',
				resource: parameter('dev', 'CONSOLE_ORIGIN'),
			},
			{
				action: 'kms:Decrypt',
				context: {
					'kms:ViaService': `ssm.${REGION}.amazonaws.com`,
				},
				resource: `arn:aws:kms:${REGION}:${ACCOUNT}:key/any`,
			},
			{
				action: 'lambda:InvokeFunction',
				resource: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:dev-acme-send-birthday`,
			},
		]) {
			expect(authorize(tests, request), request.action).toEqual({
				decision: 'Allow',
			})
		}
	})

	it('reads no other secret, writes no artifact, deploys nothing and reaches no other stage', () => {
		const tests = testRole('dev')
		const bucket = `arn:aws:s3:::${
			sharedNames({
				account: ACCOUNT,
				project: 'acme',
				region: REGION,
			}).artifactsBucket
		}`

		const refused: AuthorizationRequest[] = [
			{
				action: 'ssm:GetParameter',
				resource: parameter('dev', 'DATABASE_URL'),
			},
			{
				action: 'ssm:GetParameter',
				resource: parameter('dev', 'ACCESS_SECRET'),
			},
			{
				action: 'ssm:GetParametersByPath',
				resource: parameter('dev', ''),
			},
			{
				action: 'ssm:GetParameter',
				resource: parameter('stg', 'TEST_API_KEY'),
			},
			{
				action: 'ssm:PutParameter',
				resource: parameter('dev', 'API_URL'),
			},
			{
				action: 'kms:Decrypt',
				resource: `arn:aws:kms:${REGION}:${ACCOUNT}:key/any`,
			},
			{
				action: 's3:PutObject',
				context: {
					's3:if-none-match': '*',
				},
				resource: `${bucket}/future-sha/console.tar.gz`,
			},
			{
				action: 's3:PutObject',
				resource: `${bucket}/deployments/dev.json`,
			},
			{
				action: 'ecr:PutImage',
				resource: `arn:aws:ecr:${REGION}:${ACCOUNT}:repository/acme-api`,
			},
			{
				action: 'lambda:UpdateFunctionCode',
				resource: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:dev-acme-send-birthday`,
			},
			{
				action: 'lambda:InvokeFunction',
				resource: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:stg-acme-send-birthday`,
			},
			{
				action: 'lambda:InvokeFunction',
				context: {
					[`aws:ResourceTag/${PROJECT_TAG}`]: 'acme-x',
				},
				resource: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:dev-acme-x-send`,
			},
			{
				action: 'ecs:UpdateService',
				resource: `arn:aws:ecs:${REGION}:${ACCOUNT}:service/dev-acme-cluster/dev-acme-api`,
			},
			{
				action: 'iam:PassRole',
				resource: role('dev-acme-api-task'),
			},
		]

		for (const request of refused) {
			expect(
				authorize(tests, request).decision,
				`${request.action} ${request.resource}`,
			).not.toBe('Allow')
		}
	})
})

describe('a role is assumed only by its environment, its workflows and their refs', () => {
	const REPOSITORY = 'acme-org/acme'
	const SUBJECT_PREFIX = 'repo:acme-org@11/acme@22'
	const workflow = (file: string, ref: string) =>
		`${REPOSITORY}/.github/workflows/${file}@${ref}`
	const MAIN = 'refs/heads/main'
	const TAG = 'refs/tags/v1.4.0'

	/** A trust policy as the evaluator reads it: the role is the resource. */
	function trusting(document: TrustPolicyDocument) {
		return {
			identity: [
				{
					Statement: document.Statement.map((statement) => ({
						Action: statement.Action ?? [],
						Condition: statement.Condition,
						Effect: statement.Effect,
						Resource: '*',
						Sid: statement.Sid,
					})),
					Version: '2012-10-17' as const,
				},
			],
		}
	}

	/** What GitHub's token says of a job, as STS fills the request context. */
	function token(claims: {
		environment?: string
		jobWorkflowRef: string
		pullRequest?: boolean
	}) {
		return {
			action: 'sts:AssumeRoleWithWebIdentity',
			context: {
				'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
				'token.actions.githubusercontent.com:job_workflow_ref':
					claims.jobWorkflowRef,
				'token.actions.githubusercontent.com:sub': claims.pullRequest
					? `${SUBJECT_PREFIX}:pull_request`
					: `${SUBJECT_PREFIX}:environment:${claims.environment}`,
			},
			resource: 'arn:aws:iam::123456789012:role/any',
		}
	}

	const deployTrust = (stage: Stage) =>
		trusting(
			githubTrustPolicy({
				account: ACCOUNT,
				baseBranch: 'main',
				repository: REPOSITORY,
				subject: {
					environment: stage,
					workflows: deployRoleWorkflows(stage),
				},
				subjectPrefix: SUBJECT_PREFIX,
			}),
		)
	const testTrust = (stage: Stage) =>
		trusting(
			githubTrustPolicy({
				account: ACCOUNT,
				baseBranch: 'main',
				repository: REPOSITORY,
				subject: {
					environment: `${stage}-tests`,
					workflows: testRoleWorkflows(stage),
				},
				subjectPrefix: SUBJECT_PREFIX,
			}),
		)

	it('lets the release and the rollback, from main, assume the prd deploy role', () => {
		for (const jobWorkflowRef of [
			workflow('release.yml', MAIN),
			workflow('rollback.yml', MAIN),
		]) {
			expect(
				authorize(
					deployTrust('prd'),
					token({
						environment: 'prd',
						jobWorkflowRef,
					}),
				),
				jobWorkflowRef,
			).toEqual({
				decision: 'Allow',
			})
		}
	})

	it('refuses the prd deploy role to any other workflow, ref or environment', () => {
		for (const [environment, jobWorkflowRef] of [
			// Rollback, or a Release, edited on a branch and dispatched from it.
			[
				'prd',
				workflow('rollback.yml', 'refs/heads/feature'),
			],
			[
				'prd',
				workflow('release.yml', 'refs/heads/v1'),
			],
			// A Release read at a tag: nothing runs on one.
			[
				'prd',
				workflow('release.yml', TAG),
			],
			// Main, the Nightly, the Pull Request and any new workflow file.
			[
				'prd',
				workflow('main.yml', MAIN),
			],
			[
				'prd',
				workflow('nightly.yml', MAIN),
			],
			[
				'prd',
				workflow('pull-request.yml', 'refs/pull/7/merge'),
			],
			[
				'prd',
				workflow('deploy-anything.yml', MAIN),
			],
			// Another repository's release workflow.
			[
				'prd',
				`acme-org/fork/.github/workflows/release.yml@${MAIN}`,
			],
			// The right workflow in the test environment: its token names another subject.
			[
				'prd-tests',
				workflow('release.yml', MAIN),
			],
			[
				'stg',
				workflow('release.yml', MAIN),
			],
		] as const) {
			expect(
				authorize(
					deployTrust('prd'),
					token({
						environment,
						jobWorkflowRef,
					}),
				),
				`${environment} ${jobWorkflowRef}`,
			).toEqual({
				decision: 'ImplicitDeny',
			})
		}

		expect(
			authorize(
				deployTrust('prd'),
				token({
					jobWorkflowRef: workflow('rollback.yml', MAIN),
					pullRequest: true,
				}),
			),
		).toEqual({
			decision: 'ImplicitDeny',
		})
	})

	it('keeps the E2E jobs off every deploy role: their environment is the test one', () => {
		for (const stage of STAGES) {
			for (const file of testRoleWorkflows(stage)) {
				const jobWorkflowRef = workflow(`${file}.yml`, MAIN)

				expect(
					authorize(
						testTrust(stage),
						token({
							environment: `${stage}-tests`,
							jobWorkflowRef,
						}),
					),
					`${stage} ${jobWorkflowRef}`,
				).toEqual({
					decision: 'Allow',
				})
				expect(
					authorize(
						deployTrust(stage),
						token({
							environment: `${stage}-tests`,
							jobWorkflowRef,
						}),
					),
					`${stage} deploy role from ${jobWorkflowRef}`,
				).toEqual({
					decision: 'ImplicitDeny',
				})
			}
		}

		// The Rollback runs no suite: no test role trusts it.
		for (const stage of STAGES) {
			expect(
				authorize(
					testTrust(stage),
					token({
						environment: `${stage}-tests`,
						jobWorkflowRef: workflow('rollback.yml', MAIN),
					}),
				),
			).toEqual({
				decision: 'ImplicitDeny',
			})
		}
	})

	it('lets Main deploy dev from main only, never from another branch', () => {
		expect(
			authorize(
				deployTrust('dev'),
				token({
					environment: 'dev',
					jobWorkflowRef: workflow('main.yml', MAIN),
				}),
			),
		).toEqual({
			decision: 'Allow',
		})
		expect(
			authorize(
				deployTrust('dev'),
				token({
					environment: 'dev',
					jobWorkflowRef: workflow('main.yml', 'refs/heads/other'),
				}),
			),
		).toEqual({
			decision: 'ImplicitDeny',
		})
	})
})

describe("a deploy role writes its stage's mail records, and no one else's", () => {
	const declaration = {
		...ACME,
		domain: {
			zone: 'acme.com',
		},
		email: email({
			identity: 'acme.com',
		}),
	}
	const zone = 'arn:aws:route53:::hostedzone/Z0123456789'
	const roleOf = (stage: Stage) => {
		const context = {
			...policyContext(stage),
			hostNames: stageHostNames(declaration, stage),
			sesIdentity: stageEmailIdentity('acme.com', stage),
		}

		return {
			identity: [
				deployPolicy(context),
				deployPublishPolicy(context),
				deployGuardrailsPolicy(context),
			],
		}
	}
	/** One change batch, as Route 53 fills its context: every name, normalised. */
	const change = (...names: string[]) => ({
		action: 'route53:ChangeResourceRecordSets',
		context: {
			'route53:ChangeResourceRecordSetsNormalizedRecordNames': names,
		},
		resource: zone,
	})

	it('writes the DKIM records of its own sending identity and, below prd, its DMARC policy', () => {
		for (const request of [
			change('token-a._domainkey.dev.acme.com', '_dmarc.dev.acme.com'),
			change('dev-api.acme.com', 'token-b._domainkey.dev.acme.com'),
		]) {
			expect(authorize(roleOf('dev'), request)).toEqual({
				decision: 'Allow',
			})
		}

		expect(
			authorize(roleOf('prd'), change('token-a._domainkey.acme.com')),
		).toEqual({
			decision: 'Allow',
		})
	})

	it("writes no other stage's mail records, no test inbox's, and no DMARC policy of the project's domain", () => {
		for (const [stage, name] of [
			// Another stage's identity, either way.
			[
				'dev',
				'token-a._domainkey.stg.acme.com',
			],
			[
				'dev',
				'_dmarc.stg.acme.com',
			],
			[
				'prd',
				'token-a._domainkey.dev.acme.com',
			],
			[
				'prd',
				'_dmarc.dev.acme.com',
			],
			// The organisation's policy and mail, which prd sends from.
			[
				'prd',
				'_dmarc.acme.com',
			],
			[
				'prd',
				'acme.com',
			],
			// The test inbox's domain records are bootstrap's.
			[
				'dev',
				'token-a._domainkey.e2e.dev.acme.com',
			],
			[
				'dev',
				'e2e.dev.acme.com',
			],
			[
				'prd',
				'token-a._domainkey.e2e.acme.com',
			],
			// Its own identity's other names.
			[
				'dev',
				'dev.acme.com',
			],
		] as const) {
			expect(
				authorize(roleOf(stage), change(name)).decision,
				`${stage} → ${name}`,
			).not.toBe('Allow')
		}

		// One foreign name in a batch refuses the whole batch.
		expect(
			authorize(
				roleOf('dev'),
				change('token-a._domainkey.dev.acme.com', '_dmarc.acme.com'),
			).decision,
		).not.toBe('Allow')
	})
})

describe("a page on Amplify: each role reaches its own stage's, and prd the zone itself", () => {
	const declaration = defineInfra({
		...ACME,
		domain: {
			zone: 'acme.com',
		},
		email: email({
			identity: 'acme.com',
		}),
		pages: {
			landing: amplify({
				apex: true,
				app: 'landing',
			}),
		},
	})
	const roleOf = (stage: Stage) => {
		const context = {
			...policyContext(stage),
			hostNames: stageHostNames(declaration, stage),
			pages: [
				{
					appId: `${stage}-landing-app-id`,
					branch: 'main',
				},
			],
		}

		return {
			identity: [
				deployPolicy(context),
				deployPublishPolicy(context),
				deployGuardrailsPolicy(context),
			],
		}
	}
	const start = (app: string) => ({
		action: 'amplify:StartJob',
		resource: `arn:aws:amplify:${REGION}:${ACCOUNT}:apps/${app}/branches/main/jobs/*`,
	})
	const change = (name: string) => ({
		action: 'route53:ChangeResourceRecordSets',
		context: {
			'route53:ChangeResourceRecordSetsNormalizedRecordNames': [
				name,
			],
		},
		resource: 'arn:aws:route53:::hostedzone/Z0123456789',
	})

	it("starts builds of the stage's two apps, and is denied any other's", () => {
		for (const app of [
			'dev-blueprint-app-id',
			'dev-landing-app-id',
		]) {
			expect(authorize(roleOf('dev'), start(app)).decision, app).toBe('Allow')
		}

		for (const app of [
			'prd-landing-app-id',
			'stg-blueprint-app-id',
			'another-app-id',
		]) {
			expect(authorize(roleOf('dev'), start(app)).decision, app).toBe(
				'ExplicitDeny',
			)
		}
	})

	it("writes the zone's own records in prd, and neither its DMARC policy nor another stage's validation", () => {
		const hash = 'a79865eb4cd1a6ab990a45779b4e0b96'

		for (const name of [
			'acme.com',
			'www.acme.com',
			`_${hash}.acme.com`,
			`_${hash}.www.acme.com`,
		]) {
			expect(authorize(roleOf('prd'), change(name)).decision, name).toBe(
				'Allow',
			)
			expect(authorize(roleOf('dev'), change(name)).decision, name).not.toBe(
				'Allow',
			)
		}

		for (const name of [
			'_dmarc.acme.com',
			'_dmarc.dev.acme.com',
			'dev-landing.acme.com',
			`_${hash}.dev-landing.acme.com`,
			'e2e.acme.com',
		]) {
			expect(authorize(roleOf('prd'), change(name)).decision, name).not.toBe(
				'Allow',
			)
		}
	})
})

describe('the host: each role reaches its own part, under the stage boundary', () => {
	const hostContext = (stage: Stage) => ({
		...policyContext(stage),
		host: true,
	})
	const hostDeployRole = (stage: Stage) => ({
		identity: [
			deployPolicy(hostContext(stage)),
			deployGuardrailsPolicy(hostContext(stage)),
			deployHostPolicy(hostContext(stage)),
			deployPublishPolicy(hostContext(stage)),
		],
	})
	const instance = (stage: Stage) => ({
		boundary: permissionsBoundaryPolicy(hostContext(stage)),
		identity: [
			hostRolePolicy(hostContext(stage)),
		],
	})
	const bucket = (stage: Stage) =>
		`arn:aws:s3:::${stage}-acme-database-backup-1a2b3c/pgbackrest/archive/x`

	it('lets the deploy role pass the host roles only to their services, and no other role', () => {
		const deploy = hostDeployRole('prd')

		expect(
			authorize(deploy, {
				action: 'iam:PassRole',
				context: {
					'iam:PassedToService': 'ec2.amazonaws.com',
				},
				resource: role('prd-acme-host'),
			}).decision,
		).toBe('Allow')
		expect(
			authorize(deploy, {
				action: 'iam:PassRole',
				context: {
					'iam:PassedToService': 'dlm.amazonaws.com',
				},
				resource: role('prd-acme-host-snapshots'),
			}).decision,
		).toBe('Allow')
		expect(
			authorize(deploy, {
				action: 'iam:PassRole',
				context: {
					'iam:PassedToService': 'ec2.amazonaws.com',
				},
				resource: role('prd-acme-api-task'),
			}).decision,
		).not.toBe('Allow')
		expectDeniedBy(
			authorize(deploy, {
				action: 'iam:PassRole',
				context: {
					'iam:PassedToService': 'ec2.amazonaws.com',
				},
				resource: role('prd-acme-administrator'),
			}),
			'PassOnlyRuntimeRoles',
		)
		// Without a host, the host roles are passed to nothing.
		expectDeniedBy(
			authorize(deployRole('prd'), {
				action: 'iam:PassRole',
				context: {
					'iam:PassedToService': 'ec2.amazonaws.com',
				},
				resource: role('prd-acme-host'),
			}),
			'PassOnlyRuntimeRoles',
		)
	})

	it("lets the deploy role manage its own alarms and instance profile, not another stage's", () => {
		const deploy = hostDeployRole('prd')

		// What up reads to know bootstrap attached the host's grants.
		expect(
			authorize(deploy, {
				action: 'iam:ListAttachedRolePolicies',
				resource: role('prd-acme-deploy'),
			}).decision,
		).toBe('Allow')

		expect(
			authorize(deploy, {
				action: 'cloudwatch:PutMetricAlarm',
				resource: `arn:aws:cloudwatch:${REGION}:${ACCOUNT}:alarm:prd-acme-host-memory`,
			}).decision,
		).toBe('Allow')
		expect(
			authorize(deploy, {
				action: 'cloudwatch:PutMetricAlarm',
				resource: `arn:aws:cloudwatch:${REGION}:${ACCOUNT}:alarm:dev-acme-host-memory`,
			}).decision,
		).not.toBe('Allow')
		expect(
			authorize(deploy, {
				action: 'iam:CreateInstanceProfile',
				resource: `arn:aws:iam::${ACCOUNT}:instance-profile/prd-acme-host`,
			}).decision,
		).toBe('Allow')
		expect(
			authorize(deploy, {
				action: 'iam:CreateInstanceProfile',
				resource: `arn:aws:iam::${ACCOUNT}:instance-profile/dev-acme-host`,
			}).decision,
		).not.toBe('Allow')
	})

	it('lets the instance write its backups, register with its cluster and publish its metrics — nothing else', () => {
		const role = instance('prd')

		expect(
			authorize(role, {
				action: 's3:PutObject',
				resource: bucket('prd'),
			}).decision,
		).toBe('Allow')
		expect(
			authorize(role, {
				action: 's3:PutObject',
				resource: bucket('dev'),
			}).decision,
		).not.toBe('Allow')
		expect(
			authorize(role, {
				action: 'ecs:RegisterContainerInstance',
				resource: `arn:aws:ecs:${REGION}:${ACCOUNT}:cluster/prd-acme-cluster`,
			}).decision,
		).toBe('Allow')
		expect(
			authorize(role, {
				action: 'ecs:RegisterContainerInstance',
				resource: `arn:aws:ecs:${REGION}:${ACCOUNT}:cluster/dev-acme-cluster`,
			}).decision,
		).not.toBe('Allow')
		expect(
			authorize(role, {
				action: 'cloudwatch:PutMetricData',
				context: {
					'cloudwatch:namespace': 'Turystack/Database',
				},
				resource: '*',
			}).decision,
		).toBe('Allow')
		expect(
			authorize(role, {
				action: 'cloudwatch:PutMetricData',
				context: {
					'cloudwatch:namespace': 'AWS/Billing',
				},
				resource: '*',
			}).decision,
		).not.toBe('Allow')
		expect(
			authorize(role, {
				action: 'ec2:DeleteSnapshot',
				context: taggedWith('prd'),
				resource: 'arn:aws:ec2:us-east-1::snapshot/snap-1',
			}).decision,
		).not.toBe('Allow')
		expect(
			authorize(role, {
				action: 'ssm:GetParameter',
				resource: `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/prd/acme/DATABASE_URL`,
			}).decision,
		).not.toBe('Allow')
	})

	it("keeps the running code off the backups, and DLM's role to its stage's snapshots", () => {
		const api = {
			boundary: permissionsBoundaryPolicy(hostContext('prd')),
			identity: [
				applicationPolicy({
					account: ACCOUNT,
					project: 'acme',
					region: REGION,
					stage: 'prd',
				}),
			],
		}

		expectDeniedBy(
			authorize(api, {
				action: 's3:GetObject',
				resource: bucket('prd'),
			}),
			'NoDatabaseBackupBucket',
		)

		const snapshots = {
			boundary: permissionsBoundaryPolicy(hostContext('prd')),
			identity: [
				hostSnapshotsPolicy(hostContext('prd')),
			],
		}

		expect(
			authorize(snapshots, {
				action: 'ec2:DeleteSnapshot',
				context: taggedWith('prd'),
				resource: 'arn:aws:ec2:us-east-1::snapshot/snap-1',
			}).decision,
		).toBe('Allow')
		expect(
			authorize(snapshots, {
				action: 'ec2:DeleteSnapshot',
				context: taggedWith('dev'),
				resource: 'arn:aws:ec2:us-east-1::snapshot/snap-1',
			}).decision,
		).not.toBe('Allow')
		expect(
			authorize(snapshots, {
				action: 's3:GetObject',
				resource: bucket('prd'),
			}).decision,
		).not.toBe('Allow')
	})

	it('adds nothing to a stage without a host', () => {
		const statements = [
			...deployPolicy(policyContext('prd')).Statement,
			...permissionsBoundaryPolicy(policyContext('prd')).Statement,
		].map((statement) => statement.Sid)

		expect(statements.filter((sid) => sid.includes('Host'))).toEqual([])
	})

	it('lets the deploy role configure the backup bucket and nothing more: no object, no deletion, no policy', () => {
		const deploy = hostDeployRole('prd')
		const bucketArn = 'arn:aws:s3:::prd-acme-database-backup-1a2b3c'

		for (const action of [
			's3:CreateBucket',
			's3:PutBucketVersioning',
			's3:PutLifecycleConfiguration',
			's3:PutEncryptionConfiguration',
			's3:PutBucketPublicAccessBlock',
			's3:GetBucketVersioning',
		]) {
			expect(
				authorize(deploy, {
					action,
					resource: bucketArn,
				}).decision,
				action,
			).toBe('Allow')
		}

		for (const action of [
			's3:DeleteBucket',
			's3:PutBucketPolicy',
			's3:PutBucketAcl',
		]) {
			expectDeniedBy(
				authorize(deploy, {
					action,
					resource: bucketArn,
				}),
				'HostBackupBucketConfigOnly',
			)
		}

		for (const action of [
			's3:GetObject',
			's3:DeleteObject',
			's3:DeleteObjectVersion',
			's3:PutObject',
		]) {
			expectDeniedBy(
				authorize(deploy, {
					action,
					resource: bucket('prd'),
				}),
				'HostBackupObjectsUntouched',
			)
		}

		// Other buckets of the stage keep what they had.
		expect(
			authorize(deploy, {
				action: 's3:DeleteBucket',
				resource: 'arn:aws:s3:::prd-acme-site-console-1a2b3c',
			}).decision,
		).toBe('Allow')
		// The stage's own topic and its subscription, and no other.
		for (const [resource, decision] of [
			[
				'prd-acme-alarms',
				'Allow',
			],
			[
				'prd-acme-alarms:0f3c',
				'Allow',
			],
			[
				'dev-acme-alarms',
				'ImplicitDeny',
			],
			[
				'prd-acme-alarms-of-another',
				'ImplicitDeny',
			],
		]) {
			expect(
				authorize(deploy, {
					action: 'sns:SetTopicAttributes',
					resource: `arn:aws:sns:${REGION}:${ACCOUNT}:${resource}`,
				}).decision,
				resource,
			).toBe(decision)
		}
	})

	it('keeps the host secrets from the running code, by name and by path', () => {
		const api = {
			identity: [
				applicationPolicy({
					account: ACCOUNT,
					project: 'acme',
					region: REGION,
					stage: 'prd',
				}),
			],
		}
		const parameter = (name: string) =>
			`arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/prd/acme/${name}`

		expectDeniedBy(
			authorize(api, {
				action: 'ssm:GetParameter',
				resource: parameter('host/backup-cipher'),
			}),
			'NoHostSecrets',
		)
		expectDeniedBy(
			authorize(api, {
				action: 'ssm:GetParametersByPath',
				resource: parameter('host'),
			}),
			'NoHostSecrets',
		)
		expectDeniedBy(
			authorize(api, {
				action: 'ssm:GetParametersByPath',
				context: {
					'ssm:Recursive': 'Recursive',
				},
				resource: `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/prd/acme`,
			}),
			'NoRecursiveParameters',
		)
		expect(
			authorize(api, {
				action: 'ssm:GetParameter',
				resource: parameter('DATABASE_URL'),
			}).decision,
		).toBe('Allow')
	})
})

describe('the realtime API', () => {
	const namespaceArn = (name = 'user', api = 'realtimeid') =>
		`arn:aws:appsync:${REGION}:${ACCOUNT}:apis/${api}/channelNamespace/${name}`
	const runtimeRole = (stage: Stage) => ({
		boundary: boundaryOf(stage),
		identity: [
			applicationPolicy({
				account: ACCOUNT,
				project: 'acme',
				realtime: {
					apiId: 'realtimeid',
					namespaces: [
						'user',
						'chat',
					],
				},
				region: REGION,
				stage,
			}),
		],
	})

	it("lets the stage's running code publish to its own namespaces, and nowhere else", () => {
		for (const stage of STAGES) {
			const running = runtimeRole(stage)

			for (const namespace of [
				'user',
				'chat',
			]) {
				expect(
					authorize(running, {
						action: 'appsync:EventPublish',
						context: taggedWith(stage),
						resource: namespaceArn(namespace),
					}).decision,
					`${stage} ${namespace}`,
				).toBe('Allow')
			}

			for (const other of STAGES.filter((candidate) => candidate !== stage)) {
				expect(
					authorize(running, {
						action: 'appsync:EventPublish',
						context: taggedWith(other),
						resource: namespaceArn(),
					}).decision,
				).toBe('ImplicitDeny')
			}

			// AppSync refused publishes to a tagged namespace: with no tag to
			// compare, the API's id alone holds the role to its stage.
			expect(
				authorize(running, {
					action: 'appsync:EventPublish',
					context: {},
					resource: namespaceArn(),
				}).decision,
			).toBe('Allow')

			// Another API, another project's namespace, another namespace of the
			// stage, and connecting or subscribing — the apps' part, by the
			// authorizer.
			for (const request of [
				{
					action: 'appsync:EventPublish',
					context: {},
					resource: namespaceArn('user', 'anotherid'),
				},
				{
					action: 'appsync:EventPublish',
					context: taggedWith(stage, 'other'),
					resource: namespaceArn(),
				},
				{
					action: 'appsync:EventPublish',
					context: taggedWith(stage),
					resource: namespaceArn('other'),
				},
				{
					action: 'appsync:EventSubscribe',
					context: taggedWith(stage),
					resource: namespaceArn(),
				},
				{
					action: 'appsync:EventConnect',
					context: taggedWith(stage),
					resource: `arn:aws:appsync:${REGION}:${ACCOUNT}:apis/realtimeid`,
				},
			]) {
				expect(
					authorize(running, request).decision,
					`${stage} ${request.action} ${request.resource}`,
				).toBe('ImplicitDeny')
			}
		}
	})

	it('holds a role that grants itself every namespace to the stage by the boundary', () => {
		const escalated = {
			boundary: boundaryOf('dev'),
			identity: [
				{
					Statement: [
						{
							Action: [
								'appsync:*',
							],
							Effect: 'Allow' as const,
							Resource: '*',
							Sid: 'Everything',
						},
					],
					Version: '2012-10-17' as const,
				},
			],
		}

		expect(
			authorize(escalated, {
				action: 'appsync:EventPublish',
				context: taggedWith('dev'),
				resource: namespaceArn('anything'),
			}).decision,
		).toBe('Allow')
		expect(
			authorize(escalated, {
				action: 'appsync:EventPublish',
				context: taggedWith('prd'),
				resource: namespaceArn(),
			}).decision,
		).toBe('ImplicitDeny')
		expect(
			authorize(escalated, {
				action: 'appsync:DeleteApi',
				context: taggedWith('dev'),
				resource: `arn:aws:appsync:${REGION}:${ACCOUNT}:apis/realtimeid`,
			}).decision,
		).toBe('ImplicitDeny')
	})

	it("lets a deploy role create its stage's API and namespace by their tags, and change no other stage's", () => {
		for (const stage of STAGES) {
			const deploy = deployRoleWithWorkers(stage)

			for (const request of [
				{
					action: 'appsync:CreateApi',
					context: createdBy(stage),
					resource: '*',
				},
				{
					action: 'appsync:CreateChannelNamespace',
					context: createdBy(stage),
					resource: namespaceArn(),
				},
				{
					action: 'appsync:UpdateApi',
					context: taggedWith(stage),
					resource: `arn:aws:appsync:${REGION}:${ACCOUNT}:apis/realtimeid`,
				},
				{
					action: 'lambda:AddPermission',
					resource: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${stage}-acme-realtime-authorizer-fn`,
				},
			]) {
				expect(
					authorize(deploy, request).decision,
					`${stage} ${request.action}`,
				).toBe('Allow')
			}

			for (const other of STAGES.filter((candidate) => candidate !== stage)) {
				expect(
					authorize(deploy, {
						action: 'appsync:CreateApi',
						context: createdBy(other),
						resource: '*',
					}).decision,
				).not.toBe('Allow')
				expect(
					authorize(deploy, {
						action: 'appsync:DeleteApi',
						context: taggedWith(other),
						resource: `arn:aws:appsync:${REGION}:${ACCOUNT}:apis/realtimeid`,
					}).decision,
				).not.toBe('Allow')
				expectDeniedBy(
					authorize(deploy, {
						action: 'appsync:TagResource',
						context: {
							...taggedWith(other),
							...tagging(stage),
						},
						resource: `arn:aws:appsync:${REGION}:${ACCOUNT}:apis/realtimeid`,
					}),
					'OtherStageTagsUnchanged',
				)
			}
		}
	})
})
