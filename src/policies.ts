import {
	inPromotionOrder,
	STAGES,
	type Stage,
} from '@turystack/nestjs-config/env'

import { ALERTS_WEBHOOK_PARAMETER } from './alarm-notices.js'
import { jobWorkflowRefs, type WorkflowId } from './github.js'
import {
	budgetName,
	budgetWebhookParameter,
	deployGuardrailsName,
	deployHostName,
	deployPublishName,
	deployRoleName,
	deployWorkersName,
	dynamodbMigrationRoleName,
	idempotencyTableName,
	MOBILE_PUBLISHING_STAGES,
	mobileSigningSecretName,
	mobileStoreParameterPrefix,
	PROJECT_TAG,
	parameterName,
	parameterPrefix,
	permissionsBoundaryName,
	previewRoleName,
	resourceName,
	runtimeRoleNames,
	STAGE_TAG,
	sharedNames,
	testInboxBucketName,
	testInboxIndexerName,
	testInboxRuleName,
	testInboxRuleSetName,
	workersStackName,
} from './names.js'
import { TEST_INBOX_PREFIX, TEST_INBOX_RAW_PREFIX } from './test-inbox.js'

export type PolicyStatement = {
	Action?: string[]
	/** Every action but these: what a deny keeps a role to. */
	NotAction?: string[]
	Condition?: Record<string, Record<string, string | string[]>>
	Effect: 'Allow' | 'Deny'
	/** Every resource but these: what a deny holds a role to. */
	NotResource?: string | string[]
	Resource?: string | string[]
	Sid: string
}

export type PolicyDocument = {
	Statement: PolicyStatement[]
	Version: '2012-10-17'
}

/** The GitHub OIDC issuer the deploy roles trust. */
export const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com'

/**
 * The objects of the artifacts bucket a commit's build writes,
 * `<sha>/<app>.tar.gz`: written once, never replaced nor removed.
 */
export const ARTIFACT_OBJECTS = '*.tar.gz'

/**
 * The services whose resources carry no name in their ARN — a VPC, an API,
 * a distribution are ids — so a stage's role reaches them by the
 * `turystack:stage` tag every resource of the stage is created with.
 */
export const TAG_SCOPED_SERVICES = [
	'acm',
	'amplify',
	'apigateway',
	'application-autoscaling',
	'appsync',
	'cloudfront',
	'dlm',
	'ec2',
	'servicediscovery',
]

/**
 * What any role may read anywhere: describing and listing change nothing,
 * and most of these actions accept no resource narrower than `*`. Amplify
 * is not among them: `GetBranch`, `ListBranches`, `ListApps` and
 * `GetArtifactUrl` return the blueprint's secrets and its build — a stage
 * reads its own apps and branches through their `turystack:stage` tag.
 */
export const READ_ACTIONS = [
	'acm:Describe*',
	'acm:List*',
	'apigateway:GET',
	'application-autoscaling:Describe*',
	'cloudfront:Get*',
	'cloudfront:List*',
	'cloudwatch:DescribeAlarms',
	'dlm:GetLifecyclePolicies',
	'ec2:Describe*',
	'ecr:GetAuthorizationToken',
	'ecs:Describe*',
	'ecs:List*',
	'elasticache:Describe*',
	'elasticache:List*',
	'iam:GetOpenIDConnectProvider',
	'kms:DescribeKey',
	'logs:Describe*',
	'rds:Describe*',
	'rds:List*',
	'route53:Get*',
	'route53:List*',
	'servicediscovery:Get*',
	'servicediscovery:List*',
	'ses:Get*',
	'ses:List*',
	'ssm:DescribeParameters',
	'sts:GetCallerIdentity',
]

/**
 * What `deploy-blueprint` and `deploy-page` do to a build: start it, follow
 * it, stop it when the wait runs out. Each authorizes on the job's ARN alone.
 */
export const BLUEPRINT_JOB_ACTIONS = [
	'amplify:GetJob',
	'amplify:StartJob',
	'amplify:StopJob',
]

/**
 * Every action that sets or removes a tag in the services a stage's role
 * reaches. A stage owns what carries its `turystack:stage` tag, so these are
 * the actions that could move a resource from one stage to another. SNS is
 * not here: a deploy role reaches its stage's one topic, by its whole name. Each
 * service is spelled out: IAM documents no wildcard for the service prefix.
 */
export const TAGGING_ACTIONS = [
	'acm:AddTagsToCertificate',
	'acm:RemoveTagsFromCertificate',
	'amplify:TagResource',
	'amplify:UntagResource',
	'application-autoscaling:TagResource',
	'application-autoscaling:UntagResource',
	'appsync:TagResource',
	'appsync:UntagResource',
	'cloudfront:TagResource',
	'cloudfront:UntagResource',
	'dlm:TagResource',
	'dlm:UntagResource',
	'ec2:CreateTags',
	'ec2:DeleteTags',
	'ecs:TagResource',
	'ecs:UntagResource',
	'elasticache:AddTagsToResource',
	'elasticache:RemoveTagsFromResource',
	'events:TagResource',
	'events:UntagResource',
	'iam:TagRole',
	'iam:UntagRole',
	'lambda:TagResource',
	'lambda:UntagResource',
	'logs:TagLogGroup',
	'logs:TagResource',
	'logs:UntagLogGroup',
	'logs:UntagResource',
	'rds:AddTagsToResource',
	'rds:RemoveTagsFromResource',
	's3:DeleteBucketTagging',
	's3:PutBucketTagging',
	'scheduler:TagResource',
	'scheduler:UntagResource',
	'servicediscovery:TagResource',
	'servicediscovery:UntagResource',
	'ses:TagResource',
	'ses:UntagResource',
	'ssm:AddTagsToResource',
	'ssm:RemoveTagsFromResource',
	'sqs:TagQueue',
	'sqs:UntagQueue',
]

/**
 * What changes a role or hands it to a service: what a deploy role may
 * never do to its own role, the preview role, or another project's role.
 */
export const ROLE_CHANGE_ACTIONS = [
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
]

/**
 * {@link TAGGING_ACTIONS} as the policies write them: one wildcard per
 * service, so the denies that name them twice fit a managed policy's 6,144
 * characters. Each pattern matches only its service's tagging actions and
 * their tag reads.
 */
export const TAGGING_ACTION_PATTERNS = [
	'acm:*Tags*Certificate',
	'amplify:*TagResource',
	'application-autoscaling:*TagResource',
	'appsync:*TagResource',
	'cloudfront:*TagResource',
	'dlm:*TagResource',
	'ec2:*Tags',
	'ecs:*TagResource',
	'elasticache:*TagsFromResource',
	'elasticache:*TagsToResource',
	'events:*TagResource',
	'iam:*TagRole',
	'lambda:*TagResource',
	'logs:*Tag*',
	'rds:*TagsFromResource',
	'rds:*TagsToResource',
	's3:*BucketTagging',
	'scheduler:*TagResource',
	'servicediscovery:*TagResource',
	'ses:*TagResource',
	'sqs:*TagQueue',
	'ssm:*TagsFromResource',
	'ssm:*TagsToResource',
]

/**
 * The managed policies a stage's role may have attached: the ones the
 * stage program attaches, nothing else.
 */
export const ATTACHABLE_MANAGED_POLICIES = [
	'arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole',
]

/** The permissions boundary of a stage, as `bootstrap` creates it. */
export function permissionsBoundaryArn(context: {
	account: string
	project: string
	stage: Stage
}): string {
	return `arn:aws:iam::${context.account}:policy/${permissionsBoundaryName(context.stage, context.project)}`
}

/**
 * The denies that keep a scoping tag on its own value: no request may set
 * `turystack:stage` to another stage or `turystack:project` to another
 * project, nor remove either — whatever the key's case, which tag
 * conditions ignore.
 */
function tagsOwnValue(stage: Stage, project: string): PolicyStatement[] {
	return [
		[
			STAGE_TAG,
			stage,
			'StageTagOwnValue',
		],
		[
			PROJECT_TAG,
			project,
			'ProjectTagOwnValue',
		],
	].map(([key, value, sid]) => ({
		Action: [
			'*',
		],
		Condition: {
			'ForAnyValue:StringEqualsIgnoreCase': {
				'aws:TagKeys': [
					key as string,
				],
			},
			StringNotEquals: {
				[`aws:RequestTag/${key}`]: value as string,
			},
		},
		Effect: 'Deny',
		Resource: '*',
		Sid: sid as string,
	}))
}

/**
 * A grant on `<stage>-<project>-*` also requires the project's tag where the
 * resource carries one: the pattern matches a longer project's names too
 * (`dev-acme-*` is also `dev-acme-x-…`), and the tag tells them apart. The
 * other names cannot collide — `/<stage>/<project>/` ends in a slash, the
 * shared ones carry a hash of the project, the rest are exact.
 */
function ownProjectOnly(
	statement: PolicyStatement,
	project: string,
	prefix: string,
): PolicyStatement {
	const ambiguous = [
		statement.Resource,
	]
		.flat()
		.some((resource) => resource?.includes(prefix))

	if (statement.Effect !== 'Allow' || !ambiguous) {
		return statement
	}

	return {
		...statement,
		Condition: {
			...statement.Condition,
			StringEqualsIfExists: {
				...statement.Condition?.StringEqualsIfExists,
				[`aws:ResourceTag/${PROJECT_TAG}`]: project,
			},
		},
	}
}

export type PolicyContext = {
	account: string
	/** Whether the stage runs the API as functions. */
	apiFunctions?: boolean
	/** Whether the project declares `budget()`: the role writes the address of `#budget`. */
	budget?: boolean
	/**
	 * The stage's blueprint on Amplify, when the project has one: the app
	 * `bootstrap` created for the stage and the branch it builds.
	 */
	blueprint?: {
		appId: string
		branch: string
	}
	/** Whether the project syncs its DynamoDB tables: the role that does it is passed too. */
	dynamodbMigration?: boolean
	/**
	 * Whether the stage has a host (`runtime: 'host'`, `natGateways:
	 * 'host'`): its deploy role then also creates the instance, its
	 * instance profile, the data volume's snapshot policy and its alarms.
	 */
	host?: boolean
	/** The host the stage's API answers at, when the project has a domain. */
	apiHost?: string
	/** Every DNS name the stage owns in the zone: its records and their ACM validation. */
	hostNames: readonly string[]
	/** The stage's pages on Amplify, each as `blueprint` is. */
	pages?: readonly {
		appId: string
		branch: string
	}[]
	project: string
	region: string
	/** The ARN of the KMS key the Pulumi state's secrets are encrypted with. */
	secretsKeyArn: string
	/** The SES identity of the stage, when the project sends email. */
	sesIdentity?: string
	stage: Stage
	/**
	 * The stages the project declares (every one by default): the first one
	 * builds — its role alone writes artifacts and pushes images.
	 */
	stages?: readonly Stage[]
	/**
	 * Whether the project has workers: the deploy role then also deploys
	 * their SST stack (`nestjs-events deploy`).
	 */
	workers?: boolean
	/** The Route 53 zone, when the project has one. */
	zoneId?: string
}

function arn(
	context: Pick<PolicyContext, 'account' | 'region'>,
	service: string,
	resource: string,
): string {
	return `arn:aws:${service}:${context.region}:${context.account}:${resource}`
}

/**
 * The Pulumi state objects of one stack: what it reads, writes and locks. An S3
 * backend names a lock after the stack's full name, `organization/<project>/<stack>`,
 * and its other objects after the project and the stack alone.
 */
function stateObjects(stateBucket: string, project: string, stack: string) {
	return [
		`arn:aws:s3:::${stateBucket}/.pulumi/stacks/${project}/${stack}.json*`,
		`arn:aws:s3:::${stateBucket}/.pulumi/history/${project}/${stack}/*`,
		`arn:aws:s3:::${stateBucket}/.pulumi/backups/${project}/${stack}/*`,
		`arn:aws:s3:::${stateBucket}/.pulumi/locks/organization/${project}/${stack}/*`,
	]
}

function stateStatements(
	context: PolicyContext,
	stack: Stage,
	access: 'read' | 'write',
): PolicyStatement[] {
	const shared = sharedNames(context)

	return [
		{
			Action: [
				's3:ListBucket',
			],
			Condition: {
				StringLike: {
					's3:prefix': [
						'.pulumi/*',
					],
				},
			},
			Effect: 'Allow',
			Resource: `arn:aws:s3:::${shared.stateBucket}`,
			Sid: 'StateList',
		},
		{
			Action:
				access === 'write'
					? [
							's3:DeleteObject',
							's3:GetObject',
							's3:PutObject',
						]
					: [
							's3:GetObject',
						],
			Effect: 'Allow',
			Resource: [
				`arn:aws:s3:::${shared.stateBucket}/.pulumi/meta.yaml`,
				...stateObjects(shared.stateBucket, context.project, stack),
			],
			Sid: 'StateObjects',
		},
		{
			Action:
				access === 'write'
					? [
							'kms:Decrypt',
							'kms:Encrypt',
							'kms:GenerateDataKey',
						]
					: [
							'kms:Decrypt',
						],
			Effect: 'Allow',
			Resource: context.secretsKeyArn,
			Sid: 'StateSecrets',
		},
	]
}

/**
 * The inline policy of a stage's deploy role, its grants: everything
 * `turystack-infra up` and the deploy jobs do, and only on the stage's own
 * resources — `<stage>-<project>-*` by name, `/<stage>/<project>/*` for
 * parameters, the `turystack:stage` tag where an ARN carries no name. No
 * write action is granted on `*` without a condition that narrows it to
 * the stage.
 *
 * The build stage — `dev`, or the first declared stage without it — is
 * where a commit is built: its role alone writes artifacts and pushes
 * images. The later stages read them.
 */
export function deployPolicy(context: PolicyContext): PolicyDocument {
	return {
		Statement: deployStatements(context).filter(
			(statement) =>
				statement.Effect === 'Allow' &&
				!statement.Sid.startsWith('Workers') &&
				!statement.Sid.startsWith('Host') &&
				!PUBLISH_STATEMENTS.includes(statement.Sid),
		),
		Version: '2012-10-17',
	}
}

/**
 * The managed policy attached to a stage's deploy role when the project has
 * workers: what `nestjs-events deploy` (SST) does for the stage — its
 * functions, queues, bus and rules, schedules, and SST's own state and
 * assets. Apart from the inline grants for the same
 * 10,240-character cap.
 */
export function deployWorkersPolicy(context: PolicyContext): PolicyDocument {
	return {
		Statement: deployStatements(context).filter((statement) =>
			statement.Sid.startsWith('Workers'),
		),
		Version: '2012-10-17',
	}
}

/**
 * The grants a stage's deploy role holds in its `deploy-publish` managed
 * policy rather than inline: the ones that grow with the project — a DNS
 * name per site — or come with an optional piece. IAM caps a role's inline
 * policies at 10,240 characters and a managed policy at 6,144 (IAM quotas).
 */
export const PUBLISH_STATEMENTS = [
	'BlueprintDomain',
	'BlueprintJobs',
	'MobileArtifacts',
	'MobileSigningRead',
	'MobileStoreCredentialsRead',
	'StageAlarms',
	'StageAlarmTopic',
	'StageEmail',
	'StageRecords',
	'StageUntagged',
	'TestInboxBootstrapOwned',
]

/** The managed policy that holds a stage's deploy role's publishing grants. */
export function deployPublishPolicy(context: PolicyContext): PolicyDocument {
	return {
		Statement: deployStatements(context).filter((statement) =>
			PUBLISH_STATEMENTS.includes(statement.Sid),
		),
		Version: '2012-10-17',
	}
}

/** The ARN of a stage's `deploy-publish` managed policy. */
export function deployPublishArn(context: {
	account: string
	project: string
	stage: Stage
}): string {
	return `arn:aws:iam::${context.account}:policy/${deployPublishName(context.stage, context.project)}`
}

/**
 * The managed policy attached to a stage's deploy role when the stage has a
 * host: the host's grants (instance profile, passing its roles, the AMI
 * parameter) and its denies (the backup bucket). Apart
 * from the inline grants and the guardrails for IAM's size caps.
 */
export function deployHostPolicy(context: PolicyContext): PolicyDocument {
	return {
		Statement: deployStatements(context).filter((statement) =>
			statement.Sid.startsWith('Host'),
		),
		Version: '2012-10-17',
	}
}

/** The managed policy that holds a stage's deploy role's host grants. */
export function deployHostArn(context: {
	account: string
	project: string
	stage: Stage
}): string {
	return `arn:aws:iam::${context.account}:policy/${deployHostName(context.stage, context.project)}`
}

/** The managed policy that holds a stage's deploy role's workers grants. */
export function deployWorkersArn(context: {
	account: string
	project: string
	stage: Stage
}): string {
	return `arn:aws:iam::${context.account}:policy/${deployWorkersName(context.stage, context.project)}`
}

/**
 * The managed policy attached to a stage's deploy role, its denies: what
 * no grant may reach — its own role and the preview role, a role without
 * the stage's boundary, the boundary itself, a role outside the prefix,
 * another stage's tag, another stage's blueprint. Apart from the grants
 * because IAM caps a role's inline policies at 10,240 characters; the role
 * can neither detach nor edit it.
 */
export function deployGuardrailsPolicy(context: PolicyContext): PolicyDocument {
	return {
		Statement: deployStatements(context).filter(
			(statement) =>
				statement.Effect === 'Deny' &&
				!statement.Sid.startsWith('Host') &&
				!PUBLISH_STATEMENTS.includes(statement.Sid),
		),
		Version: '2012-10-17',
	}
}

/** The managed policy that holds a stage's deploy role's denies. */
export function deployGuardrailsArn(context: {
	account: string
	project: string
	stage: Stage
}): string {
	return `arn:aws:iam::${context.account}:policy/${deployGuardrailsName(context.stage, context.project)}`
}

/** A single resource as a string, several as a list. */
function oneOrMany(resources: string[]): string | string[] {
	const [first = ''] = resources

	return resources.length === 1 ? first : resources
}

function deployStatements(context: PolicyContext): PolicyStatement[] {
	const { account, project, region, stage } = context
	const prefix = resourceName(stage, project, '')
	const shared = sharedNames(context)
	// The first declared stage builds: `dev`, or the next one without it.
	const builds = stage === inPromotionOrder(context.stages ?? STAGES)[0]
	const tagged = {
		StringEquals: {
			[`aws:ResourceTag/${PROJECT_TAG}`]: project,
			[`aws:ResourceTag/${STAGE_TAG}`]: stage,
		},
	}
	// A create carries the stage's and the project's tags, and touches no
	// resource that already carries another's: retagging one is no way in.
	const tagging = {
		StringEquals: {
			[`aws:RequestTag/${PROJECT_TAG}`]: project,
			[`aws:RequestTag/${STAGE_TAG}`]: stage,
		},
		StringEqualsIfExists: {
			[`aws:ResourceTag/${PROJECT_TAG}`]: project,
			[`aws:ResourceTag/${STAGE_TAG}`]: stage,
		},
	}
	const workersStack = workersStackName(project)
	const roleArn = (name: string) => `arn:aws:iam::${account}:role/${name}`
	const stageRoles = roleArn(`${prefix}*`)
	const runtime = runtimeRoleNames(stage, project)
	const boundary = permissionsBoundaryArn(context)
	const bounded = {
		StringEquals: {
			'iam:PermissionsBoundary': boundary,
		},
	}

	const statements: PolicyStatement[] = [
		...stateStatements(context, stage, 'write'),
		{
			Action: READ_ACTIONS,
			Effect: 'Allow',
			Resource: '*',
			Sid: 'Read',
		},
		{
			Action: [
				's3:*',
			],
			Effect: 'Allow',
			Resource: [
				`arn:aws:s3:::${prefix}*`,
				`arn:aws:s3:::${prefix}*/*`,
			],
			Sid: 'StageBuckets',
		},
		{
			Action: [
				'ssm:AddTagsToResource',
				'ssm:DeleteParameter',
				'ssm:GetParameter',
				'ssm:GetParameters',
				'ssm:GetParametersByPath',
				'ssm:ListTagsForResource',
				'ssm:PutParameter',
				'ssm:RemoveTagsFromResource',
			],
			Effect: 'Allow',
			Resource: [
				arn(context, 'ssm', `parameter${parameterPrefix(stage, project)}*`),
			],
			Sid: 'StageParameters',
		},
		...(context.budget
			? [
					{
						// Outside every stage: written, never read.
						Action: [
							'ssm:PutParameter',
						],
						Effect: 'Allow' as const,
						Resource: [
							arn(
								context,
								'ssm',
								`parameter${budgetWebhookParameter(project)}`,
							),
						],
						Sid: 'BudgetAddress',
					},
				]
			: []),
		{
			Action: [
				'kms:Decrypt',
				'kms:Encrypt',
			],
			Condition: {
				StringEquals: {
					'kms:ViaService': `ssm.${region}.amazonaws.com`,
				},
			},
			Effect: 'Allow',
			Resource: arn(context, 'kms', 'key/*'),
			Sid: 'StageSecureParameters',
		},
		{
			// What gives a role its permissions, only on a role that carries
			// the stage's boundary: the boundary caps whatever it is given.
			Action: [
				'iam:CreateRole',
			],
			Condition: {
				StringEquals: {
					...bounded.StringEquals,
					[`aws:RequestTag/${PROJECT_TAG}`]: project,
					[`aws:RequestTag/${STAGE_TAG}`]: stage,
				},
			},
			Effect: 'Allow',
			Resource: stageRoles,
			Sid: 'StageRolesCreated',
		},
		{
			Action: [
				'iam:PutRolePermissionsBoundary',
				'iam:PutRolePolicy',
			],
			Condition: bounded,
			Effect: 'Allow',
			Resource: stageRoles,
			Sid: 'StageRolesBounded',
		},
		{
			Action: [
				'iam:AttachRolePolicy',
			],
			Condition: {
				...bounded,
				ArnEquals: {
					'iam:PolicyARN': ATTACHABLE_MANAGED_POLICIES,
				},
			},
			Effect: 'Allow',
			Resource: stageRoles,
			Sid: 'StageRolesManagedPolicies',
		},
		{
			Action: [
				'iam:DeleteRole',
				'iam:DeleteRolePolicy',
				'iam:DetachRolePolicy',
				'iam:GetRole',
				'iam:GetRolePolicy',
				'iam:ListAttachedRolePolicies',
				'iam:ListInstanceProfilesForRole',
				'iam:ListRolePolicies',
				'iam:TagRole',
				'iam:UntagRole',
				'iam:UpdateAssumeRolePolicy',
				'iam:UpdateRole',
				'iam:UpdateRoleDescription',
			],
			Effect: 'Allow',
			Resource: stageRoles,
			Sid: 'StageRoles',
		},
		{
			Action: [
				'iam:PassRole',
			],
			Condition: {
				StringEquals: {
					'iam:PassedToService': 'ecs-tasks.amazonaws.com',
				},
			},
			Effect: 'Allow',
			Resource: [
				roleArn(runtime.apiExecution),
				roleArn(runtime.apiTask),
				...(context.dynamodbMigration
					? [
							roleArn(dynamodbMigrationRoleName(stage, project)),
						]
					: []),
			],
			Sid: 'StagePassRoleToContainers',
		},
		{
			// The workers' role, and the API's when it runs as functions, to
			// Lambda (every function) and to Scheduler (every schedule): no other
			// role is passed to either.
			Action: [
				'iam:PassRole',
			],
			Condition: {
				StringEquals: {
					'iam:PassedToService': [
						...WORKERS_TRUSTED_SERVICES,
					],
				},
			},
			Effect: 'Allow',
			Resource: [
				...(context.apiFunctions
					? [
							roleArn(runtime.apiTask),
						]
					: []),
				roleArn(runtime.alarms),
				roleArn(runtime.workers),
			],
			Sid: 'StagePassRoleToFunctions',
		},
		{
			Action: [
				'cloudwatch:DeleteAlarms',
				'cloudwatch:DescribeAlarms',
				'cloudwatch:ListTagsForResource',
				'cloudwatch:PutMetricAlarm',
				'cloudwatch:TagResource',
				'cloudwatch:UntagResource',
			],
			Effect: 'Allow',
			Resource: arn(context, 'cloudwatch', `alarm:${prefix}*`),
			Sid: 'StageAlarms',
		},
		{
			// The topic the alarms publish to, and its one subscription (whose
			// ARN is the topic's and an id).
			Action: [
				'sns:CreateTopic',
				'sns:DeleteTopic',
				'sns:GetSubscriptionAttributes',
				'sns:GetTopicAttributes',
				'sns:ListTagsForResource',
				'sns:SetSubscriptionAttributes',
				'sns:SetTopicAttributes',
				'sns:Subscribe',
				'sns:TagResource',
				'sns:Unsubscribe',
				'sns:UntagResource',
			],
			Effect: 'Allow',
			Resource: [
				arn(context, 'sns', runtime.alarms),
				arn(context, 'sns', `${runtime.alarms}:*`),
			],
			Sid: 'StageAlarmTopic',
		},
		{
			Action: [
				'lambda:*',
			],
			Effect: 'Allow',
			Resource: arn(context, 'lambda', `function:${runtime.alarms}`),
			Sid: 'StageAlarmFunction',
		},
		{
			Action: [
				'iam:CreateServiceLinkedRole',
			],
			Condition: {
				StringEquals: {
					'iam:AWSServiceName': [
						'ecs.amazonaws.com',
						'elasticache.amazonaws.com',
						'ops.apigateway.amazonaws.com',
						'rds.amazonaws.com',
					],
				},
			},
			Effect: 'Allow',
			Resource: `arn:aws:iam::${account}:role/aws-service-role/*`,
			Sid: 'ServiceLinkedRoles',
		},
		{
			// Each service's actions authorize only on that service's ARNs, so
			// one statement holds them all: logs, containers, database, cache.
			Action: [
				'ecs:*',
				'elasticache:*',
				'logs:*',
				'rds:*',
			],
			Effect: 'Allow',
			Resource: [
				arn(context, 'ecs', `cluster/${prefix}*`),
				arn(context, 'ecs', `service/${prefix}*/*`),
				arn(context, 'ecs', `task/${prefix}*/*`),
				arn(context, 'ecs', `task-definition/${prefix}*:*`),
				arn(context, 'elasticache', `cluster:${prefix}*`),
				arn(context, 'elasticache', `replicationgroup:${prefix}*`),
				arn(context, 'elasticache', `subnetgroup:${prefix}*`),
				// `*` holds the `:*` of a log group's streams too.
				arn(context, 'logs', `log-group:/aws/lambda/${prefix}*`),
				arn(context, 'logs', `log-group:/ecs/${prefix}*`),
				arn(context, 'rds', `db:${prefix}*`),
				arn(context, 'rds', `snapshot:${prefix}*`),
				arn(context, 'rds', `subgrp:${prefix}*`),
			],
			Sid: 'StageServices',
		},
		{
			Action: [
				'ecs:RegisterTaskDefinition',
				'ecs:TagResource',
			],
			Condition: tagging,
			Effect: 'Allow',
			Resource: '*',
			Sid: 'StageTaskDefinitions',
		},
		{
			Action: TAG_SCOPED_SERVICES.map((service) => `${service}:*`),
			Condition: tagging,
			Effect: 'Allow',
			Resource: '*',
			Sid: 'StageTaggedCreate',
		},
		{
			Action: TAG_SCOPED_SERVICES.map((service) => `${service}:*`),
			Condition: tagged,
			Effect: 'Allow',
			Resource: '*',
			Sid: 'StageTaggedManage',
		},
		{
			// What takes no tag, so no condition can scope it. An origin access
			// control in use cannot be deleted; Cloud Map creates the zone of the
			// stage's private namespace in the caller's name.
			Action: [
				'cloudfront:CreateOriginAccessControl',
				'cloudfront:DeleteOriginAccessControl',
				'route53:CreateHostedZone',
			],
			Effect: 'Allow',
			Resource: '*',
			Sid: 'StageUntagged',
		},
		{
			Action: [
				'ecr:BatchCheckLayerAvailability',
				'ecr:BatchGetImage',
				'ecr:DescribeImages',
				'ecr:GetDownloadUrlForLayer',
				...(builds
					? [
							'ecr:CompleteLayerUpload',
							'ecr:InitiateLayerUpload',
							'ecr:PutImage',
							'ecr:UploadLayerPart',
						]
					: []),
			],
			Effect: 'Allow',
			Resource: arn(context, 'ecr', `repository/${shared.imageRepository}`),
			Sid: 'Images',
		},
		{
			Action: [
				's3:ListBucket',
			],
			Effect: 'Allow',
			Resource: `arn:aws:s3:::${shared.artifactsBucket}`,
			Sid: 'ArtifactsList',
		},
		{
			Action: [
				's3:GetObject',
			],
			Effect: 'Allow',
			Resource: `arn:aws:s3:::${shared.artifactsBucket}/*`,
			Sid: 'ArtifactsRead',
		},
		{
			Action: [
				's3:PutObject',
			],
			Effect: 'Allow',
			Resource: `arn:aws:s3:::${shared.artifactsBucket}/deployments/${stage}.json`,
			Sid: 'ArtifactsRecord',
		},
		...(builds
			? [
					{
						// A commit's artifact is written once: only a request that
						// carries `If-None-Match: *`, which S3 refuses with 412 when
						// the key exists. What a Release promotes is what Main built.
						Action: [
							's3:PutObject',
						],
						Condition: {
							Null: {
								's3:if-none-match': 'false',
							},
						},
						Effect: 'Allow' as const,
						Resource: `arn:aws:s3:::${shared.artifactsBucket}/${ARTIFACT_OBJECTS}`,
						Sid: 'ArtifactsWrittenOnce',
					},
				]
			: []),
		{
			Action: [
				's3:GetObject',
				's3:PutObject',
			],
			Effect: 'Allow',
			Resource: `arn:aws:s3:::${shared.mobileArtifactsBucket}/${stage}/*`,
			Sid: 'MobileArtifacts',
		},
		{
			// Every stage builds its own native release (it carries the
			// stage's config): the signing material of its own apps, read by
			// name — the default `aws/secretsmanager` key needs no KMS grant.
			Action: [
				'secretsmanager:GetSecretValue',
			],
			Effect: 'Allow',
			Resource: arn(
				context,
				'secretsmanager',
				`secret:${mobileSigningSecretName(stage, project, '*')}`,
			),
			Sid: 'MobileSigningRead',
		},
		...(MOBILE_PUBLISHING_STAGES.includes(stage)
			? [
					{
						// The store credentials of a stage that publishes, outside
						// the parameters the running code reads; decrypted
						// through SSM by StageSecureParameters.
						Action: [
							'ssm:GetParameter',
						],
						Effect: 'Allow' as const,
						Resource: arn(
							context,
							'ssm',
							`parameter${mobileStoreParameterPrefix(stage, project)}*`,
						),
						Sid: 'MobileStoreCredentialsRead',
					},
				]
			: []),
	]

	if (context.host) {
		statements.push(...hostDeployStatements(context))
	}

	if (context.sesIdentity) {
		statements.push({
			// The test inbox is bootstrap's: who may write into it (the bucket
			// policy) and how long it keeps (the lifecycle) are not the
			// stage's to change, and its bucket is not the stage's to drop. Nor
			// is its indexer, which carries the stage's prefix.
			Action: [
				'lambda:*',
				'logs:*',
				's3:DeleteBucket*',
				's3:PutBucket*',
				's3:PutEncryptionConfiguration',
				's3:PutLifecycleConfiguration',
			],
			Effect: 'Deny',
			Resource: [
				`arn:aws:s3:::${testInboxBucketName(context)}`,
				...testInboxIndexerArns(context),
			],
			Sid: 'TestInboxBootstrapOwned',
		})
	}

	statements.push(
		{
			// A role that rewrites its own policy is scoped to nothing: the
			// stage's roles match its prefix, and its own deploy role is one
			// of them. The preview role and the test inbox's are held the same way.
			Action: ROLE_CHANGE_ACTIONS,
			Effect: 'Deny',
			Resource: [
				roleArn(deployRoleName(stage, project)),
				roleArn(previewRoleName(project)),
				// The tests' and the test inbox indexer's: one pattern for the two
				// keeps the policy under IAM's size.
				roleArn(`${prefix}test*`),
			],
			Sid: 'OwnRoleUnchanged',
		},
		{
			// No grant overwrites or removes a commit's artifact, whatever it
			// says: the bucket's own policy holds the same for every principal.
			Action: [
				's3:DeleteObject',
				's3:DeleteObjectVersion',
				's3:PutObject',
			],
			Condition: {
				Null: {
					's3:if-none-match': 'true',
				},
			},
			Effect: 'Deny',
			Resource: `arn:aws:s3:::${shared.artifactsBucket}/${ARTIFACT_OBJECTS}`,
			Sid: 'ArtifactsNeverReplaced',
		},
		{
			// Without the stage's boundary a role it creates could be given
			// anything, and then assumed.
			Action: [
				'iam:AttachRolePolicy',
				'iam:CreateRole',
				'iam:PutRolePermissionsBoundary',
				'iam:PutRolePolicy',
			],
			Condition: {
				StringNotEquals: {
					'iam:PermissionsBoundary': boundary,
				},
			},
			Effect: 'Deny',
			Resource: '*',
			Sid: 'RolesBounded',
		},
		{
			Action: [
				'iam:DeleteRolePermissionsBoundary',
			],
			Effect: 'Deny',
			Resource: '*',
			Sid: 'BoundaryKept',
		},
		{
			Action: [
				'iam:CreatePolicy',
				'iam:CreatePolicyVersion',
				'iam:DeletePolicy',
				'iam:DeletePolicyVersion',
				'iam:SetDefaultPolicyVersion',
				'iam:TagPolicy',
				'iam:UntagPolicy',
			],
			Effect: 'Deny',
			Resource: [
				boundary,
				deployGuardrailsArn(context),
				deployPublishArn(context),
				...(context.workers
					? [
							deployWorkersArn(context),
						]
					: []),
				...(context.host
					? [
							deployHostArn(context),
						]
					: []),
			],
			Sid: 'ManagedPoliciesUnchanged',
		},
		{
			// A trust policy cannot be conditioned on what it trusts: the
			// prefix holds where a role lives, the boundary what it can do.
			Action: [
				'iam:CreateRole',
				'iam:UpdateAssumeRolePolicy',
			],
			Effect: 'Deny',
			NotResource: stageRoles,
			Sid: 'RolesUnderPrefix',
		},
		{
			Action: [
				'iam:PassRole',
			],
			Effect: 'Deny',
			NotResource: [
				// One pattern for the three keeps the policy under IAM's size; the
				// grants above name each role in full.
				...(context.dynamodbMigration
					? [
							roleArn(`${resourceName(stage, project, 'api')}-*`),
						]
					: [
							roleArn(runtime.apiExecution),
							roleArn(runtime.apiTask),
						]),
				...(context.host
					? [
							roleArn(runtime.host),
							roleArn(runtime.hostExecution),
							roleArn(runtime.hostSnapshots),
						]
					: []),
				roleArn(runtime.alarms),
				roleArn(runtime.workers),
			],
			Sid: 'PassOnlyRuntimeRoles',
		},
		{
			// `<stage>-<project>-*` also names a longer project's roles: one
			// that carries another project's tag stays as it is.
			Action: ROLE_CHANGE_ACTIONS,
			Condition: {
				Null: {
					[`aws:ResourceTag/${PROJECT_TAG}`]: 'false',
				},
				StringNotEquals: {
					[`aws:ResourceTag/${PROJECT_TAG}`]: project,
				},
			},
			Effect: 'Deny',
			Resource: '*',
			Sid: 'OtherProjectRolesUnchanged',
		},
		{
			// The tag of a resource another stage owns stays as it is.
			Action: TAGGING_ACTION_PATTERNS,
			Condition: {
				Null: {
					[`aws:ResourceTag/${STAGE_TAG}`]: 'false',
				},
				StringNotEquals: {
					[`aws:ResourceTag/${STAGE_TAG}`]: stage,
				},
			},
			Effect: 'Deny',
			Resource: '*',
			Sid: 'OtherStageTagsUnchanged',
		},
		{
			// …nor of a resource another project owns.
			Action: TAGGING_ACTION_PATTERNS,
			Condition: {
				Null: {
					[`aws:ResourceTag/${PROJECT_TAG}`]: 'false',
				},
				StringNotEquals: {
					[`aws:ResourceTag/${PROJECT_TAG}`]: project,
				},
			},
			Effect: 'Deny',
			Resource: '*',
			Sid: 'OtherProjectTagsUnchanged',
		},
		{
			// An existing network resource without the stage's tag — the
			// default VPC, anything not Turystack's — cannot be claimed by
			// tagging it: EC2 tags a resource it creates with ec2:CreateAction.
			Action: [
				'ec2:CreateTags',
			],
			Condition: {
				Null: {
					'ec2:CreateAction': 'true',
				},
				StringNotEquals: {
					[`aws:ResourceTag/${STAGE_TAG}`]: stage,
				},
			},
			Effect: 'Deny',
			Resource: '*',
			Sid: 'UntaggedNetworkUnclaimed',
		},
		{
			// API Gateway tags through `/tags/<arn>`, a resource that is no
			// API: no tag of the API it names can scope it. What is created
			// with its tags is authorized there too, its id a literal `*`
			// (`${*}`): that is let through. A domain name is its own id, so the
			// stage's own is named here. Nothing else that exists is retagged.
			// Short, for the policy's 6,144 characters: `/?p*` is `/apis` and
			// `/vpclinks`, `/d*` is `/domainnames`.
			Action: [
				'apigateway:DELETE',
				'apigateway:P*',
			],
			Effect: 'Deny',
			NotResource: [
				// biome-ignore lint/suspicious/noTemplateCurlyInString: an IAM variable
				'/tags/*${*}',
				'/?p*',
				'/d*',
				...(context.apiHost
					? [
							`/tags/*%2F${context.apiHost}`,
						]
					: []),
			].map((path) => `arn:aws:apigateway:*::${path}`),
			Sid: 'ApiTagsUnchanged',
		},
		...tagsOwnValue(stage, project),
	)

	const amplifyApps = [
		...(context.blueprint
			? [
					context.blueprint,
				]
			: []),
		...(context.pages ?? []),
	]

	if (amplifyApps.length > 0) {
		// StartJob and GetJob authorize on the job, which takes no tag
		// condition: the stage's own apps and branches, by id, are the scope.
		const jobs = oneOrMany(
			amplifyApps.map(({ appId, branch }) =>
				arn(context, 'amplify', `apps/${appId}/branches/${branch}/jobs/*`),
			),
		)

		statements.push(
			{
				Action: BLUEPRINT_JOB_ACTIONS,
				Effect: 'Allow',
				Resource: jobs,
				Sid: 'BlueprintJobs',
			},
			{
				// A domain association takes no tags: its app's id scopes it.
				Action: [
					'amplify:CreateDomainAssociation',
					'amplify:DeleteDomainAssociation',
					'amplify:GetDomainAssociation',
					'amplify:UpdateDomainAssociation',
				],
				Effect: 'Allow',
				Resource: oneOrMany(
					amplifyApps.map(({ appId }) =>
						arn(context, 'amplify', `apps/${appId}/domains/*`),
					),
				),
				Sid: 'BlueprintDomain',
			},
			{
				Action: BLUEPRINT_JOB_ACTIONS,
				Effect: 'Deny',
				NotResource: jobs,
				Sid: 'NoOtherBlueprintJobs',
			},
		)
	} else {
		statements.push({
			Action: BLUEPRINT_JOB_ACTIONS,
			Effect: 'Deny',
			Resource: '*',
			Sid: 'NoBlueprintJobs',
		})
	}

	if (context.zoneId && context.hostNames.length > 0) {
		statements.push({
			Action: [
				'route53:ChangeResourceRecordSets',
			],
			Condition: {
				'ForAllValues:StringLike': {
					'route53:ChangeResourceRecordSetsNormalizedRecordNames': [
						...context.hostNames,
					].sort(),
				},
			},
			Effect: 'Allow',
			Resource: `arn:aws:route53:::hostedzone/${context.zoneId}`,
			Sid: 'StageRecords',
		})
	}

	if (context.sesIdentity) {
		statements.push({
			Action: [
				'ses:*',
			],
			Effect: 'Allow',
			Resource: [
				arn(context, 'ses', `configuration-set/${prefix}*`),
				arn(context, 'ses', `identity/${context.sesIdentity}`),
			],
			Sid: 'StageEmail',
		})
	}

	if (context.workers) {
		statements.push(...workersStatements(context, workersStack))
	}

	return statements.map((statement) =>
		ownProjectOnly(statement, project, prefix),
	)
}

/**
 * What `nestjs-events deploy` creates for a stage: every name is
 * `<stage>-<project>-…` and ends in its type — the bus `-bus`, each
 * handler's `-<dom>-<handler>-fn`, `-q`, `-dlq`, `-rule` and `-sch` (the
 * stack names them all, rules and schedules included). The grants below are
 * scoped by the `<stage>-<project>-` prefix alone, so the domain code and
 * the type in the middle never widen nor narrow them.
 * Functions and schedules run as the one workers role this stage program
 * creates; the stack creates no role. SST keeps its state in `sst-state-*`
 * under `<kind>/<app>/<stage>`, its passphrase in
 * `/sst/passphrase/<app>/<stage>`, and the function bundles in
 * `sst-asset-*` under `assets/` — a bucket every SST app of the account
 * shares. Creating those (SST's bootstrap) is a person's, once.
 */
function workersStatements(
	context: PolicyContext,
	workersStack: string,
): PolicyStatement[] {
	const { account, project, region, stage } = context
	const prefix = resourceName(stage, project, '')
	const regional = (service: string, resource: string) =>
		`arn:aws:${service}:${region}:${account}:${resource}`
	const ownTags = {
		StringEqualsIfExists: {
			[`aws:ResourceTag/${PROJECT_TAG}`]: project,
			[`aws:ResourceTag/${STAGE_TAG}`]: stage,
		},
	}

	return [
		{
			Action: [
				'lambda:*',
			],
			Effect: 'Allow',
			Resource: regional('lambda', `function:${prefix}*`),
			Sid: 'WorkersFunctions',
		},
		{
			// A mapping's ARN is an id: the function it feeds scopes it.
			Action: [
				'lambda:CreateEventSourceMapping',
				'lambda:UpdateEventSourceMapping',
			],
			Condition: {
				...ownTags,
				ArnLike: {
					'lambda:FunctionArn': regional('lambda', `function:${prefix}*`),
				},
				ArnNotLike: {
					'lambda:FunctionArn': regional(
						'lambda',
						`function:${testInboxIndexerName(stage, project)}*`,
					),
				},
			},
			Effect: 'Allow',
			Resource: '*',
			Sid: 'WorkersEventSourceMappings',
		},
		{
			// One already deleted has no function to compare: refused, it reads as
			// denied and not as gone, and the deploy that deleted it fails.
			Action: [
				'lambda:DeleteEventSourceMapping',
				'lambda:GetEventSourceMapping',
			],
			Condition: {
				...ownTags,
				ArnLikeIfExists: {
					'lambda:FunctionArn': regional('lambda', `function:${prefix}*`),
				},
				ArnNotLike: {
					'lambda:FunctionArn': regional(
						'lambda',
						`function:${testInboxIndexerName(stage, project)}*`,
					),
				},
			},
			Effect: 'Allow',
			Resource: '*',
			Sid: 'WorkersEventSourceMappingsGone',
		},
		{
			Action: [
				'lambda:ListTags',
				'lambda:TagResource',
				'lambda:UntagResource',
			],
			Condition: ownTags,
			Effect: 'Allow',
			Resource: regional('lambda', 'event-source-mapping:*'),
			Sid: 'WorkersEventSourceMappingTags',
		},
		{
			Action: [
				'events:DescribeEventBus',
				'lambda:ListEventSourceMappings',
			],
			Effect: 'Allow',
			Resource: '*',
			Sid: 'WorkersRead',
		},
		{
			Action: [
				'sqs:*',
			],
			Effect: 'Allow',
			Resource: regional('sqs', `${prefix}*`),
			Sid: 'WorkersQueues',
		},
		{
			Action: [
				'events:*',
			],
			Effect: 'Allow',
			Resource: [
				regional('events', `event-bus/${prefix}*`),
				regional('events', `rule/${prefix}*/*`),
				regional('events', `rule/${prefix}*`),
			],
			Sid: 'WorkersEvents',
		},
		{
			// The idempotency table every consumer deduplicates through, by its
			// exact name: created, read back and kept in shape — never deleted
			// (the stack retains it; it holds what ran). A stage removed and
			// deployed again adopts the retained table (Pulumi import): the CLI
			// checks it with DescribeTable, the import reads it with the Describe*
			// and ListTagsOfResource actions below.
			Action: [
				'dynamodb:CreateTable',
				'dynamodb:DescribeContinuousBackups',
				'dynamodb:DescribeTable',
				'dynamodb:DescribeTimeToLive',
				'dynamodb:ListTagsOfResource',
				'dynamodb:TagResource',
				'dynamodb:UntagResource',
				'dynamodb:UpdateTable',
				'dynamodb:UpdateTimeToLive',
			],
			Effect: 'Allow',
			Resource: regional(
				'dynamodb',
				`table/${idempotencyTableName(stage, project)}`,
			),
			Sid: 'WorkersIdempotencyTable',
		},
		{
			// Schedules take no tags: their name, under the prefix, is their
			// only scope.
			Action: [
				'scheduler:*',
			],
			Effect: 'Allow',
			Resource: regional('scheduler', `schedule/default/${prefix}*`),
			Sid: 'WorkersSchedules',
		},
		{
			Action: [
				's3:ListBucket',
				's3:ListBucketVersions',
			],
			Effect: 'Allow',
			Resource: [
				'arn:aws:s3:::sst-asset-*',
				'arn:aws:s3:::sst-state-*',
			],
			Sid: 'WorkersStateList',
		},
		{
			Action: [
				's3:DeleteObject',
				's3:DeleteObjectVersion',
				's3:GetObject',
				's3:GetObjectVersion',
				's3:PutObject',
			],
			Effect: 'Allow',
			Resource: [
				`arn:aws:s3:::sst-state-*/*/${workersStack}/${stage}.json`,
				`arn:aws:s3:::sst-state-*/*/${workersStack}/${stage}/*`,
			],
			Sid: 'WorkersState',
		},
		{
			// Each bundle is written with the stack's default tags, and the one it
			// replaces is deleted.
			Action: [
				's3:DeleteObject',
				's3:GetObject',
				's3:GetObjectTagging',
				's3:PutObject',
				's3:PutObjectTagging',
			],
			Effect: 'Allow',
			Resource: 'arn:aws:s3:::sst-asset-*/assets/*',
			Sid: 'WorkersAssets',
		},
		{
			// A function's source map is filed under its log group's ARN, which
			// names the stage.
			Action: [
				's3:GetObject',
				's3:GetObjectTagging',
				's3:PutObject',
				's3:PutObjectTagging',
			],
			Effect: 'Allow',
			Resource: `arn:aws:s3:::sst-asset-*/sourcemap/${regional('logs', `log-group:/aws/lambda/${prefix}*`)}`,
			Sid: 'WorkersSourceMaps',
		},
		{
			Action: [
				'ssm:GetParameter',
				'ssm:GetParameters',
				'ssm:PutParameter',
			],
			Effect: 'Allow',
			Resource: regional(
				'ssm',
				`parameter/sst/passphrase/${workersStack}/${stage}`,
			),
			Sid: 'WorkersPassphrase',
		},
		{
			Action: [
				'ssm:GetParameter',
				'ssm:GetParameters',
			],
			Effect: 'Allow',
			Resource: regional('ssm', 'parameter/sst/bootstrap'),
			Sid: 'WorkersBootstrapRead',
		},
	]
}

/**
 * The permissions boundary of a stage: the most any role its deploy role
 * creates may do, whatever policies that role is given. A deploy role can
 * create a role, write its trust and assume it — IAM has no condition on
 * what a trust policy trusts — so this boundary, which every such role must
 * carry, is the real limit: the stage's named resources, the few actions
 * the running code needs on `*`, and no IAM at all, so no such role can
 * create another, change a boundary or loosen its own.
 *
 * It holds what the API's roles and the workers' role are given by the
 * stage program and by the workers' stack: a grant outside it is cut.
 */
export function permissionsBoundaryPolicy(context: {
	account: string
	/** Whether the project syncs its DynamoDB tables, which lists the account's. */
	dynamodbMigration?: boolean
	/** Whether the stage has a host: its roles' grants then fit too. */
	host?: boolean
	project: string
	region: string
	sesIdentity?: string
	stage: Stage
}): PolicyDocument {
	const { account, project, region, stage } = context
	const prefix = resourceName(stage, project, '')
	const shared = sharedNames(context)
	const regional = (service: string, resource: string) =>
		`arn:aws:${service}:${region}:${account}:${resource}`

	return {
		Statement: [
			{
				Action: [
					'*',
				],
				// A longer project's names match the prefix too: its tag tells.
				Condition: {
					StringEqualsIfExists: {
						[`aws:ResourceTag/${PROJECT_TAG}`]: project,
					},
				},
				Effect: 'Allow',
				Resource: [
					`arn:aws:s3:::${prefix}*`,
					regional('dynamodb', `table/${prefix}*`),
					regional('events', `event-bus/${prefix}*`),
					regional('lambda', `function:${prefix}*`),
					regional('logs', `log-group:/aws/lambda/${prefix}*`),
					regional('logs', `log-group:/ecs/${prefix}*`),
					regional('ses', `configuration-set/${prefix}*`),
					regional('sqs', `${prefix}*`),
					regional('ssm', `parameter${parameterPrefix(stage, project)}*`),
					...(context.sesIdentity
						? [
								regional('ses', `identity/${context.sesIdentity}`),
							]
						: []),
				],
				Sid: 'StageResources',
			},
			{
				// Actions that take no resource narrower than `*`: the registry's
				// token, a function's network interfaces, the table's streams, the
				// watch over the queues and the functions' errors.
				Action: [
					'cloudwatch:GetMetricData',
					'dynamodb:ListStreams',
					...(context.dynamodbMigration
						? [
								'dynamodb:ListTables',
							]
						: []),
					'ec2:AssignPrivateIpAddresses',
					'ec2:CreateNetworkInterface',
					'ec2:DeleteNetworkInterface',
					'ec2:DescribeNetworkInterfaces',
					'ec2:DescribeSubnets',
					'ec2:UnassignPrivateIpAddresses',
					'ecr:GetAuthorizationToken',
					'sqs:ListQueues',
				],
				Effect: 'Allow',
				Resource: '*',
				Sid: 'RuntimeEverywhere',
			},
			{
				Action: [
					'ecr:BatchCheckLayerAvailability',
					'ecr:BatchGetImage',
					'ecr:GetDownloadUrlForLayer',
				],
				Effect: 'Allow',
				Resource: regional('ecr', `repository/${shared.imageRepository}`),
				Sid: 'ProjectImage',
			},
			{
				// The realtime API's ARN is an id: its namespaces are the stage's
				// by their tags. Publishing only — the apps connect and subscribe
				// through the authorizer, never as a role of the stage.
				Action: [
					'appsync:EventPublish',
				],
				Condition: {
					StringEquals: {
						[`aws:ResourceTag/${PROJECT_TAG}`]: project,
						[`aws:ResourceTag/${STAGE_TAG}`]: stage,
					},
				},
				Effect: 'Allow',
				Resource: regional('appsync', 'apis/*/channelNamespace/*'),
				Sid: 'StageRealtimePublish',
			},
			{
				Action: [
					'kms:Decrypt',
				],
				Condition: {
					StringEquals: {
						'kms:ViaService': `ssm.${region}.amazonaws.com`,
					},
				},
				Effect: 'Allow',
				Resource: regional('kms', 'key/*'),
				Sid: 'SecureParameters',
			},
			...(context.host
				? hostRuntimeStatements(context).map((statement) => ({
						...statement,
						Sid: `Boundary${statement.Sid}`,
					}))
				: []),
			{
				Action: [
					'iam:*',
				],
				Effect: 'Deny',
				Resource: '*',
				Sid: 'NoIdentityChanges',
			},
			...(context.sesIdentity
				? [
						{
							Action: [
								'lambda:*',
								'logs:*',
							],
							Effect: 'Deny' as const,
							Resource: testInboxIndexerArns(context),
							Sid: 'NoTestInboxIndexer',
						},
					]
				: []),
			...tagsOwnValue(stage, project),
		],
		Version: '2012-10-17',
	}
}

/**
 * What the sync of the project's DynamoDB tables may do: create and update
 * the declared ones, and read the names and tags of the stage's others, to
 * report what left the definition. Never an item, never a deletion.
 */
export function dynamodbMigrationPolicy(context: {
	account: string
	project: string
	region: string
	stage: Stage
	tables: readonly string[]
}): PolicyDocument {
	const { project, stage } = context

	return {
		Statement: [
			{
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
				Resource: context.tables.map((table) =>
					arn(
						context,
						'dynamodb',
						`table/${resourceName(stage, project, table)}`,
					),
				),
				Sid: 'DeclaredTables',
			},
			{
				Action: [
					'dynamodb:DescribeTable',
					'dynamodb:ListTagsOfResource',
				],
				Effect: 'Allow',
				Resource: arn(
					context,
					'dynamodb',
					`table/${resourceName(stage, project, '')}*`,
				),
				Sid: 'StageTablesRead',
			},
			{
				// Takes no resource narrower than `*`: names only.
				Action: [
					'dynamodb:ListTables',
				],
				Effect: 'Allow',
				Resource: '*',
				Sid: 'TableNames',
			},
		],
		Version: '2012-10-17',
	}
}

/**
 * The policy of the read-only role a pull request's Infra Preview assumes:
 * it reads the `dev` stack and its parameters, and writes nothing — not even
 * the state's lock.
 */
export function previewPolicy(
	context: Omit<PolicyContext, 'hostNames' | 'stage'>,
): PolicyDocument {
	const full: PolicyContext = {
		...context,
		hostNames: [],
		stage: 'dev',
	}

	return {
		Statement: [
			...stateStatements(full, 'dev', 'read'),
			{
				Action: READ_ACTIONS,
				Effect: 'Allow',
				Resource: '*',
				Sid: 'Read',
			},
			{
				Action: [
					'ssm:GetParameter',
					'ssm:GetParameters',
				],
				Effect: 'Allow',
				Resource: arn(
					full,
					'ssm',
					`parameter${parameterPrefix('dev', context.project)}*`,
				),
				Sid: 'DevelopmentParameters',
			},
		],
		Version: '2012-10-17',
	}
}

export type TrustPolicyDocument = {
	Statement: {
		Action: string[]
		Condition?: Record<string, Record<string, string | string[]>>
		Effect: 'Allow'
		Principal: {
			Federated?: string
			Service?: string | string[]
		}
		Sid: string
	}[]
	Version: '2012-10-17'
}

/**
 * Who may assume a role: jobs of one repository's generated workflows,
 * through GitHub's OIDC token — for the STS audience only, and only when
 * both of these hold:
 *
 * - `sub`: the job names the role's environment (`<subject prefix>:
 *   environment:<name>`), or, for the preview role, runs for a pull request.
 *   The prefix is what GitHub answers for the repository: with the ids of the
 *   owner and the repository in those created after July 15, 2026;
 * - `job_workflow_ref`: the job runs one of `workflows`, read at the ref
 *   that workflow runs on, the base branch
 *   (`<repository>/.github/workflows/release.yml@refs/heads/main`). A job of
 *   another workflow, or of one of these dispatched from another branch,
 *   is refused even in the right environment.
 *
 * IAM reads `job_workflow_ref` from GitHub's token as a condition key of
 * `sts:AssumeRoleWithWebIdentity` (IAM user guide, "Available keys for AWS
 * web identity federation", the GitHub tab). Whoever writes the base branch
 * still writes what these workflows run: the ruleset `bootstrap` creates on
 * GitHub keeps it to reviewed changes.
 */
export function githubTrustPolicy(options: {
	account: string
	baseBranch: string
	repository: string
	/** How the repository's tokens name it: `repo:<owner>@<id>/<name>@<id>`. */
	subjectPrefix: string
	subject:
		| 'pull_request'
		| {
				environment: string
				workflows: readonly WorkflowId[]
		  }
}): TrustPolicyDocument {
	const { subject, workflows } =
		options.subject === 'pull_request'
			? {
					subject: `${options.subjectPrefix}:pull_request`,
					workflows: [
						'pull-request',
					] as const,
				}
			: {
					subject: `${options.subjectPrefix}:environment:${options.subject.environment}`,
					workflows: options.subject.workflows,
				}

	return {
		Statement: [
			{
				Action: [
					'sts:AssumeRoleWithWebIdentity',
				],
				Condition: {
					StringEquals: {
						[`${GITHUB_OIDC_HOST}:aud`]: 'sts.amazonaws.com',
						[`${GITHUB_OIDC_HOST}:sub`]: subject,
					},
					StringLike: {
						[`${GITHUB_OIDC_HOST}:job_workflow_ref`]: jobWorkflowRefs({
							baseBranch: options.baseBranch,
							repository: options.repository,
							workflows,
						}),
					},
				},
				Effect: 'Allow',
				Principal: {
					Federated: `arn:aws:iam::${options.account}:oidc-provider/${GITHUB_OIDC_HOST}`,
				},
				Sid: 'GitHubActions',
			},
		],
		Version: '2012-10-17',
	}
}

/**
 * The policy of a stage's test role (`<stage>-<project>-tests`), what its
 * E2E jobs, Test Sweeper and failure notice assume: they run the suite's
 * code and every dependency it installs, so they get what a suite reads and
 * nothing that deploys — the listed parameters of the stage by their exact
 * names (`turystack-infra env`), their decryption through SSM, and, with
 * workers, invoking the stage's handlers. No artifact, image, state, role
 * or other parameter of the stage.
 */
export function testRolePolicy(context: {
	account: string
	parameterKeys: readonly string[]
	project: string
	region: string
	stage: Stage
	workers?: boolean
}): PolicyDocument {
	const prefix = resourceName(context.stage, context.project, '')
	const statements: PolicyStatement[] = [
		{
			Action: [
				'ssm:GetParameter',
			],
			Effect: 'Allow',
			Resource: [
				...new Set(context.parameterKeys),
			]
				.sort()
				.map((key) =>
					arn(
						context,
						'ssm',
						`parameter${parameterPrefix(context.stage, context.project)}${key}`,
					),
				),
			Sid: 'TestParameters',
		},
		{
			Action: [
				'kms:Decrypt',
			],
			Condition: {
				StringEquals: {
					'kms:ViaService': `ssm.${context.region}.amazonaws.com`,
				},
			},
			Effect: 'Allow',
			Resource: arn(context, 'kms', 'key/*'),
			Sid: 'TestSecureParameters',
		},
	]

	if (context.workers) {
		statements.push(
			ownProjectOnly(
				{
					Action: [
						'lambda:InvokeFunction',
					],
					Effect: 'Allow',
					Resource: arn(context, 'lambda', `function:${prefix}*`),
					Sid: 'TestHandlers',
				},
				context.project,
				prefix,
			),
			{
				Action: [
					'lambda:InvokeFunction',
				],
				Effect: 'Deny',
				Resource: arn(
					context,
					'lambda',
					`function:${testInboxIndexerName(context.stage, context.project)}*`,
				),
				Sid: 'NoTestInboxIndexer',
			},
		)
	}

	return {
		Statement: statements,
		Version: '2012-10-17',
	}
}

/**
 * The artifacts bucket's own policy: for every principal of every account —
 * a deploy role, a role one of them made, a person — a commit's artifact is
 * written only by a request that carries `If-None-Match`, which S3 answers
 * with 412 when the key exists, and is never deleted. So `<sha>/<app>.tar.gz`
 * holds what Main's App Build wrote first, and a Release or a Rollback
 * deploys those bytes. A multipart upload's parts carry no conditional
 * header and are refused with it: the artifacts go up in one `PutObject`.
 * Copying onto the bucket is refused too (S3 answers a conditional
 * `CopyObject` with 501).
 *
 * The pattern is S3's own for enforcing conditional writes (S3 user guide,
 * "Enforce conditional writes on Amazon S3 buckets").
 */
export function artifactsBucketPolicy(context: {
	account: string
	project: string
	region: string
}): ResourcePolicyDocument {
	const bucket = `arn:aws:s3:::${sharedNames(context).artifactsBucket}`

	return {
		Statement: [
			{
				Action: [
					's3:PutObject',
				],
				Condition: {
					Null: {
						's3:if-none-match': 'true',
					},
				},
				Effect: 'Deny',
				Principal: '*',
				Resource: `${bucket}/${ARTIFACT_OBJECTS}`,
				Sid: 'ArtifactsWrittenOnce',
			},
			{
				Action: [
					's3:DeleteObject',
					's3:DeleteObjectVersion',
				],
				Effect: 'Deny',
				Principal: '*',
				Resource: `${bucket}/${ARTIFACT_OBJECTS}`,
				Sid: 'ArtifactsKept',
			},
		],
		Version: '2012-10-17',
	}
}

/** The data actions the API and the handlers use on the stage's DynamoDB tables. */
export const TABLE_ACTIONS = [
	'dynamodb:BatchGetItem',
	'dynamodb:BatchWriteItem',
	'dynamodb:ConditionCheckItem',
	'dynamodb:DeleteItem',
	'dynamodb:DescribeTable',
	'dynamodb:GetItem',
	'dynamodb:PutItem',
	'dynamodb:Query',
	'dynamodb:TransactGetItems',
	'dynamodb:TransactWriteItems',
	'dynamodb:UpdateItem',
]

/**
 * What the running code of a stage may touch — the API's task role, or the
 * workers' role — and nothing of another stage: the stage's EventBridge bus,
 * its DynamoDB tables and their indexes, its buckets but never a site's (the
 * infra owns those), its parameters, and, when the project sends email, its
 * SES identity and configuration set. Every resource is under
 * `<stage>-<project>-`; nothing is `*`.
 *
 * The workers' stack (`nestjs-events deploy`) adds what only it knows on top
 * — its queues, streams and dead-letter queues — as its own inline policy.
 */
export function applicationPolicy(context: {
	account: string
	project: string
	/**
	 * The channel namespaces of the stage's realtime API, when it has one:
	 * the role then publishes to each, by IAM — never connects nor
	 * subscribes.
	 */
	realtimeNamespaces?: readonly string[]
	region: string
	sesIdentity?: string
	stage: Stage
	/**
	 * Whether the role reads the stage's test inbox: the API's does (the test
	 * mailbox), the workers' does not. Only with email, which brings the inbox.
	 */
	testInboxReader?: boolean
}): PolicyDocument {
	const prefix = resourceName(context.stage, context.project, '')
	const statements: PolicyStatement[] = [
		{
			Action: [
				'events:PutEvents',
			],
			Effect: 'Allow',
			Resource: arn(context, 'events', `event-bus/${prefix}*`),
			Sid: 'StageBus',
		},
		{
			Action: TABLE_ACTIONS,
			Effect: 'Allow',
			Resource: [
				arn(context, 'dynamodb', `table/${prefix}*`),
				arn(context, 'dynamodb', `table/${prefix}*/index/*`),
			],
			Sid: 'StageTables',
		},
		{
			Action: [
				's3:ListBucket',
			],
			Effect: 'Allow',
			Resource: `arn:aws:s3:::${prefix}*`,
			Sid: 'StageBuckets',
		},
		{
			Action: [
				's3:DeleteObject',
				's3:GetObject',
				's3:PutObject',
			],
			Effect: 'Allow',
			Resource: `arn:aws:s3:::${prefix}*/*`,
			Sid: 'StageObjects',
		},
		{
			// A site's bucket matches the stage prefix too; what it serves is
			// the deploy's to write, never the running code's.
			Action: [
				's3:*',
			],
			Effect: 'Deny',
			Resource: [
				`arn:aws:s3:::${prefix}site-*`,
				`arn:aws:s3:::${prefix}site-*/*`,
			],
			Sid: 'NoSiteBuckets',
		},
		{
			// …and so does the host's database backup bucket: the instance's
			// alone, never the running code's.
			Action: [
				's3:*',
			],
			Effect: 'Deny',
			Resource: [
				`arn:aws:s3:::${prefix}database-backup-*`,
				`arn:aws:s3:::${prefix}database-backup-*/*`,
			],
			Sid: 'NoDatabaseBackupBucket',
		},
		{
			Action: [
				'ssm:GetParameter',
				'ssm:GetParameters',
				'ssm:GetParametersByPath',
			],
			Effect: 'Allow',
			Resource: arn(
				context,
				'ssm',
				`parameter${parameterPrefix(context.stage, context.project)}*`,
			),
			Sid: 'StageParameters',
		},
		{
			// The host's own secrets — Postgres's password and the backups'
			// passphrase — are under the stage's parameters too, and the
			// running code reads neither: not by name, not by path.
			Action: [
				'ssm:GetParameter',
				'ssm:GetParameterHistory',
				'ssm:GetParameters',
				'ssm:GetParametersByPath',
			],
			Effect: 'Deny',
			Resource: [
				arn(
					context,
					'ssm',
					`parameter${parameterPrefix(context.stage, context.project)}host`,
				),
				arn(
					context,
					'ssm',
					`parameter${parameterPrefix(context.stage, context.project)}host/*`,
				),
			],
			Sid: 'NoHostSecrets',
		},
		{
			// A recursive read of the stage's path would list them too.
			Action: [
				'ssm:GetParametersByPath',
			],
			Condition: {
				StringEquals: {
					'ssm:Recursive': 'Recursive',
				},
			},
			Effect: 'Deny',
			Resource: [
				arn(
					context,
					'ssm',
					`parameter${parameterPrefix(context.stage, context.project).replace(/\/$/, '')}`,
				),
				arn(
					context,
					'ssm',
					`parameter${parameterPrefix(context.stage, context.project)}*`,
				),
			],
			Sid: 'NoRecursiveParameters',
		},
		{
			Action: [
				'kms:Decrypt',
			],
			Condition: {
				StringEquals: {
					'kms:ViaService': `ssm.${context.region}.amazonaws.com`,
				},
			},
			Effect: 'Allow',
			Resource: arn(context, 'kms', 'key/*'),
			Sid: 'SecureParameters',
		},
	]

	if (context.sesIdentity) {
		statements.push({
			Action: [
				'ses:SendEmail',
				'ses:SendRawEmail',
			],
			Effect: 'Allow',
			Resource: [
				arn(context, 'ses', `configuration-set/${prefix}email`),
				arn(context, 'ses', `identity/${context.sesIdentity}`),
			],
			Sid: 'StageEmail',
		})
		statements.push(...testInboxStatements(context))
	}

	if (context.realtimeNamespaces && context.realtimeNamespaces.length > 0) {
		statements.push(
			realtimePublishStatement(context, context.realtimeNamespaces),
		)
	}

	return {
		Statement: statements,
		Version: '2012-10-17',
	}
}

/**
 * Publishing to the stage's realtime namespaces. An AppSync API's ARN holds
 * its id, never its name (`apis/<id>/channelNamespace/<name>`), so each
 * namespace is reached by name under any API and held to the stage by the
 * tags every resource of it is created with — another stage's or another
 * project's namespace of the same name carries other tags.
 */
function realtimePublishStatement(
	context: {
		account: string
		project: string
		region: string
		stage: Stage
	},
	namespaces: readonly string[],
): PolicyStatement {
	return {
		Action: [
			'appsync:EventPublish',
		],
		Condition: {
			StringEquals: {
				[`aws:ResourceTag/${PROJECT_TAG}`]: context.project,
				[`aws:ResourceTag/${STAGE_TAG}`]: context.stage,
			},
		},
		Effect: 'Allow',
		Resource: namespaces.map((namespace) =>
			arn(context, 'appsync', `apis/*/channelNamespace/${namespace}`),
		),
		Sid: 'StageRealtimePublish',
	}
}

/**
 * The running code and the stage's test inbox. The bucket matches the
 * stage's prefix, so `StageObjects` already reaches it; these hold it to
 * what the API's mailbox does — list, read, keep and remove under `inbox/`
 * — and keep everyone else out:
 *
 * - `raw/` is what SES wrote; no running code touches it;
 * - the workers' role reaches nothing of the inbox;
 * - a longer project's inbox (`dev-acme-x-test-inbox-…` also matches
 *   `dev-acme-*`) is denied by its name, which carries `-test-inbox-`
 *   after more than this project's prefix.
 */
function testInboxStatements(context: {
	account: string
	project: string
	region: string
	stage: Stage
	testInboxReader?: boolean
}): PolicyStatement[] {
	const prefix = resourceName(context.stage, context.project, '')
	const bucket = `arn:aws:s3:::${testInboxBucketName(context)}`

	return [
		{
			Action: [
				's3:*',
			],
			Effect: 'Deny',
			Resource: [
				`arn:aws:s3:::${prefix}*-test-inbox-*`,
				`arn:aws:s3:::${prefix}*-test-inbox-*/*`,
			],
			Sid: 'OtherProjectTestInboxes',
		},
		...(context.testInboxReader
			? [
					{
						Action: [
							's3:*',
						],
						Effect: 'Deny' as const,
						Resource: `${bucket}/${TEST_INBOX_RAW_PREFIX}*`,
						Sid: 'TestInboxRawUntouched',
					},
					{
						Action: [
							's3:ListBucket',
						],
						Condition: {
							StringNotLike: {
								's3:prefix': `${TEST_INBOX_PREFIX}*`,
							},
						},
						Effect: 'Deny' as const,
						Resource: bucket,
						Sid: 'TestInboxListedByAddress',
					},
				]
			: [
					{
						Action: [
							's3:*',
						],
						Effect: 'Deny' as const,
						Resource: [
							bucket,
							`${bucket}/*`,
						],
						Sid: 'NoTestInbox',
					},
				]),
	]
}

/** A statement of a resource's own policy: who, besides the actions. */
export type ResourcePolicyStatement = PolicyStatement & {
	Principal:
		| '*'
		| {
				Service: string
		  }
}

export type ResourcePolicyDocument = {
	Statement: ResourcePolicyStatement[]
	Version: '2012-10-17'
}

/** The stage's test inbox indexer and its log group, versions and streams included. */
function testInboxIndexerArns(context: {
	account: string
	project: string
	region: string
	stage: Stage
}): string[] {
	const name = testInboxIndexerName(context.stage, context.project)

	return [
		arn(context, 'lambda', `function:${name}*`),
		arn(context, 'logs', `log-group:/aws/lambda/${name}*`),
	]
}

/** The ARN of a stage's receipt rule, inside the project's rule set. */
export function testInboxRuleArn(context: {
	account: string
	project: string
	region: string
	stage: Stage
}): string {
	return arn(
		context,
		'ses',
		`receipt-rule-set/${testInboxRuleSetName(context.project)}:receipt-rule/${testInboxRuleName(context.stage, context.project)}`,
	)
}

/**
 * The test inbox bucket's own policy: SES writes under `raw/`, and only
 * for this account's receipt rule of this stage — a rule of another
 * account or stage cannot fill it.
 */
export function testInboxBucketPolicy(context: {
	account: string
	project: string
	region: string
	stage: Stage
}): ResourcePolicyDocument {
	return {
		Statement: [
			{
				Action: [
					's3:PutObject',
				],
				Condition: {
					ArnLike: {
						'aws:SourceArn': testInboxRuleArn(context),
					},
					StringEquals: {
						'aws:SourceAccount': context.account,
					},
				},
				Effect: 'Allow',
				Principal: {
					Service: 'ses.amazonaws.com',
				},
				Resource: `arn:aws:s3:::${testInboxBucketName(context)}/${TEST_INBOX_RAW_PREFIX}*`,
				Sid: 'ReceiptRuleWritesRaw',
			},
		],
		Version: '2012-10-17',
	}
}

/**
 * The indexer's role: read what SES wrote under `raw/`, file it under
 * `inbox/`, log. Nothing else, of this stage or any other.
 */
export function testInboxIndexerPolicy(context: {
	account: string
	project: string
	region: string
	stage: Stage
}): PolicyDocument {
	const bucket = `arn:aws:s3:::${testInboxBucketName(context)}`

	return {
		Statement: [
			{
				Action: [
					's3:GetObject',
				],
				Effect: 'Allow',
				Resource: `${bucket}/${TEST_INBOX_RAW_PREFIX}*`,
				Sid: 'ReadReceived',
			},
			{
				Action: [
					's3:PutObject',
				],
				Effect: 'Allow',
				Resource: `${bucket}/${TEST_INBOX_PREFIX}*`,
				Sid: 'FileByAddress',
			},
			{
				Action: [
					'logs:CreateLogStream',
					'logs:PutLogEvents',
				],
				Effect: 'Allow',
				Resource: arn(
					context,
					'logs',
					`log-group:/aws/lambda/${testInboxIndexerName(context.stage, context.project)}:*`,
				),
				Sid: 'Logs',
			},
		],
		Version: '2012-10-17',
	}
}

/** Reads one SecureString by its name, and writes one function's log. */
function noticeStatements(
	context: {
		account: string
		region: string
	},
	parameter: string,
	functionName: string,
): PolicyStatement[] {
	return [
		{
			Action: [
				'ssm:GetParameter',
			],
			Effect: 'Allow',
			Resource: arn(context, 'ssm', `parameter${parameter}`),
			Sid: 'WebhookAddress',
		},
		{
			Action: [
				'kms:Decrypt',
			],
			Condition: {
				StringEquals: {
					'kms:ViaService': `ssm.${context.region}.amazonaws.com`,
				},
			},
			Effect: 'Allow',
			Resource: arn(context, 'kms', 'key/*'),
			Sid: 'SecureParameters',
		},
		{
			Action: [
				'logs:CreateLogStream',
				'logs:PutLogEvents',
			],
			Effect: 'Allow',
			Resource: arn(context, 'logs', `log-group:/aws/lambda/${functionName}:*`),
			Sid: 'Logs',
		},
		{
			// Its own schedule calls it with this very role.
			Action: [
				'lambda:InvokeFunction',
			],
			Effect: 'Allow',
			Resource: arn(context, 'lambda', `function:${functionName}`),
			Sid: 'Schedule',
		},
	]
}

/**
 * What the stage's alarm notices run as: the address of `#alerts`, their
 * log and, with workers, how many messages each dead-letter queue holds and
 * how many errors each function had. No message is ever read.
 */
export function alarmNoticesPolicy(context: {
	account: string
	project: string
	region: string
	stage: Stage
	workers: boolean
}): PolicyDocument {
	const { project, stage } = context

	return {
		Statement: [
			...noticeStatements(
				context,
				parameterName(stage, project, ALERTS_WEBHOOK_PARAMETER),
				runtimeRoleNames(stage, project).alarms,
			),
			...(context.workers
				? [
						{
							Action: [
								'cloudwatch:GetMetricData',
								'sqs:ListQueues',
							],
							Effect: 'Allow' as const,
							Resource: '*',
							Sid: 'WorkersCounts',
						},
						{
							Action: [
								'sqs:GetQueueAttributes',
							],
							Effect: 'Allow' as const,
							Resource: arn(
								context,
								'sqs',
								`${resourceName(stage, project, '')}*`,
							),
							Sid: 'DeadLetterCounts',
						},
					]
				: []),
		],
		Version: '2012-10-17',
	}
}

/** What the account's budget report runs as: the address of `#budget`, its log and the costs. */
export function budgetPolicy(context: {
	account: string
	project: string
	region: string
}): PolicyDocument {
	return {
		Statement: [
			...noticeStatements(
				context,
				budgetWebhookParameter(context.project),
				budgetName(context.project),
			),
			{
				Action: [
					'ce:GetCostAndUsage',
					'ce:UpdateCostAllocationTagsStatus',
				],
				Effect: 'Allow',
				Resource: '*',
				Sid: 'Costs',
			},
		],
		Version: '2012-10-17',
	}
}

/** Who may publish to a notice topic: one AWS service, for this account alone. */
export function noticeTopicPolicy(context: {
	account: string
	from: 'budgets' | 'cloudwatch'
	region: string
	topic: string
}) {
	const { account, from, region } = context

	return {
		Statement: [
			{
				Action: 'sns:Publish',
				Condition: {
					ArnLike: {
						'aws:SourceArn':
							from === 'budgets'
								? `arn:aws:budgets::${account}:*`
								: arn(context, 'cloudwatch', 'alarm:*'),
					},
					StringEquals: {
						'aws:SourceAccount': account,
					},
				},
				Effect: 'Allow',
				Principal: {
					Service: `${from}.amazonaws.com`,
				},
				Resource: `arn:aws:sns:${region}:${account}:${context.topic}`,
				Sid: 'Notices',
			},
		],
		Version: '2012-10-17',
	}
}

/**
 * The services the one workers role trusts: Lambda runs every function as
 * it, and EventBridge Scheduler invokes the scheduled ones with it — one
 * role for the whole workers app, never one per function or schedule.
 */
export const WORKERS_TRUSTED_SERVICES = [
	'lambda.amazonaws.com',
	'scheduler.amazonaws.com',
] as const

/**
 * A role AWS services assume: `ecs-tasks.amazonaws.com`, or the workers'
 * {@link WORKERS_TRUSTED_SERVICES}.
 */
export function serviceTrustPolicy(
	service: string | readonly string[],
): TrustPolicyDocument {
	return {
		Statement: [
			{
				Action: [
					'sts:AssumeRole',
				],
				Effect: 'Allow',
				Principal: {
					Service:
						typeof service === 'string'
							? service
							: [
									...service,
								].sort(),
				},
				Sid: 'Service',
			},
		],
		Version: '2012-10-17',
	}
}

/**
 * What the deploy role may do to the backup bucket: create it and set its
 * configuration, read it back — Pulumi's bucket, versioning, encryption,
 * lifecycle, public access block and tags.
 */
export const HOST_BACKUP_BUCKET_DEPLOY_ACTIONS = [
	's3:CreateBucket',
	's3:Get*',
	's3:ListBucket*',
	's3:PutBucketPublicAccessBlock',
	's3:PutBucketTagging',
	's3:PutBucketVersioning',
	's3:PutEncryptionConfiguration',
	's3:PutLifecycleConfiguration',
]

/** The CloudWatch namespaces the host publishes to. */
export const HOST_METRIC_NAMESPACES = [
	'CWAgent',
	'Turystack/Database',
	'Turystack/Host',
]

/**
 * What the deploy role of a stage with a host adds: the instance profile
 * (by name), passing the host's roles to the services that use them, the
 * AMI's public parameter, and the service-linked
 * role CloudWatch's EC2 alarm actions (recover, reboot) run as. The
 * instance, its network interface, volume and Elastic IP, and the snapshot
 * policy are tag-scoped (`ec2`, `dlm` in {@link TAG_SCOPED_SERVICES}).
 */
function hostDeployStatements(context: PolicyContext): PolicyStatement[] {
	const { account, project, region, stage } = context
	const prefix = resourceName(stage, project, '')
	const runtime = runtimeRoleNames(stage, project)
	const role = (name: string) => `arn:aws:iam::${account}:role/${name}`

	return [
		{
			Action: [
				'iam:AddRoleToInstanceProfile',
				'iam:CreateInstanceProfile',
				'iam:DeleteInstanceProfile',
				'iam:GetInstanceProfile',
				'iam:RemoveRoleFromInstanceProfile',
				'iam:TagInstanceProfile',
				'iam:UntagInstanceProfile',
			],
			Effect: 'Allow',
			Resource: `arn:aws:iam::${account}:instance-profile/${prefix}*`,
			Sid: 'HostInstanceProfile',
		},
		{
			// The instance carries the stage's tags (`StageTaggedCreate`); the
			// image is Amazon's, and the root volume, gone with the instance,
			// is launched with none.
			Action: [
				'ec2:RunInstances',
			],
			Effect: 'Allow',
			Resource: [
				`arn:aws:ec2:${region}::image/*`,
				`arn:aws:ec2:${region}:${account}:volume/*`,
			],
			Sid: 'HostInstanceLaunch',
		},
		{
			Action: [
				'iam:PassRole',
			],
			Condition: {
				StringEquals: {
					'iam:PassedToService': 'ec2.amazonaws.com',
				},
			},
			Effect: 'Allow',
			Resource: role(runtime.host),
			Sid: 'HostPassRoleToInstance',
		},
		{
			Action: [
				'iam:PassRole',
			],
			Condition: {
				StringEquals: {
					'iam:PassedToService': 'ecs-tasks.amazonaws.com',
				},
			},
			Effect: 'Allow',
			Resource: role(runtime.hostExecution),
			Sid: 'HostPassRoleToContainers',
		},
		{
			Action: [
				'iam:PassRole',
			],
			Condition: {
				StringEquals: {
					'iam:PassedToService': 'dlm.amazonaws.com',
				},
			},
			Effect: 'Allow',
			Resource: role(runtime.hostSnapshots),
			Sid: 'HostPassRoleToSnapshots',
		},
		{
			// The backup bucket matches StageBuckets' `s3:*` too: the deploy
			// role keeps only what creating and configuring it takes — never
			// an object, never its deletion, never its policy.
			Effect: 'Deny',
			NotAction: HOST_BACKUP_BUCKET_DEPLOY_ACTIONS,
			Resource: [
				`arn:aws:s3:::${prefix}database-backup-*`,
			],
			Sid: 'HostBackupBucketConfigOnly',
		},
		{
			Action: [
				's3:*',
			],
			Effect: 'Deny',
			Resource: [
				`arn:aws:s3:::${prefix}database-backup-*/*`,
			],
			Sid: 'HostBackupObjectsUntouched',
		},
		{
			// The AMI's id, from the public parameter AWS keeps current.
			Action: [
				'ssm:GetParameter',
				'ssm:GetParameters',
			],
			Effect: 'Allow',
			Resource: `arn:aws:ssm:${region}::parameter/aws/service/ecs/*`,
			Sid: 'HostImageParameter',
		},
		{
			Action: [
				'iam:CreateServiceLinkedRole',
			],
			Condition: {
				StringEquals: {
					'iam:AWSServiceName': 'events.amazonaws.com',
				},
			},
			Effect: 'Allow',
			Resource: `arn:aws:iam::${account}:role/aws-service-role/events.amazonaws.com/*`,
			Sid: 'HostAlarmActions',
		},
	]
}

/**
 * What the host's roles reach at run time, granted to them and held by the
 * stage's boundary alike:
 *
 * - the instance (`<stage>-<project>-host`): the ECS agent on the stage's
 *   cluster, Session Manager (no SSH), the CloudWatch agent's and the
 *   backups' metrics, and the database backup bucket — pgBackRest reads the
 *   instance profile's credentials (`repo-s3-key-type=auto`);
 * - the snapshots (`<stage>-<project>-host-snapshots`, Data Lifecycle
 *   Manager's): snapshots of the stage's tagged volumes, and deleting its
 *   own.
 */
export function hostRuntimeStatements(context: {
	account: string
	project: string
	region: string
	stage: Stage
}): PolicyStatement[] {
	const { project, stage } = context
	const prefix = resourceName(stage, project, '')
	const ownTags = {
		StringEquals: {
			[`aws:ResourceTag/${PROJECT_TAG}`]: project,
			[`aws:ResourceTag/${STAGE_TAG}`]: stage,
		},
	}

	return [
		{
			Action: [
				'ecs:DeregisterContainerInstance',
				'ecs:RegisterContainerInstance',
				'ecs:SubmitAttachmentStateChanges',
				'ecs:SubmitContainerStateChange',
				'ecs:SubmitTaskStateChange',
			],
			Effect: 'Allow',
			Resource: arn(context, 'ecs', `cluster/${prefix}*`),
			Sid: 'HostContainerAgentCluster',
		},
		{
			Action: [
				'ecs:Poll',
				'ecs:StartTelemetrySession',
				'ecs:UpdateContainerInstancesState',
			],
			Effect: 'Allow',
			Resource: arn(context, 'ecs', `container-instance/${prefix}*/*`),
			Sid: 'HostContainerAgentInstance',
		},
		{
			// Actions that take no resource narrower than `*`.
			Action: [
				'ecs:DiscoverPollEndpoint',
				'ssm:UpdateInstanceInformation',
				'ssmmessages:CreateControlChannel',
				'ssmmessages:CreateDataChannel',
				'ssmmessages:OpenControlChannel',
				'ssmmessages:OpenDataChannel',
			],
			Effect: 'Allow',
			Resource: '*',
			Sid: 'HostAgents',
		},
		{
			Action: [
				'cloudwatch:PutMetricData',
			],
			Condition: {
				StringEquals: {
					'cloudwatch:namespace': HOST_METRIC_NAMESPACES,
				},
			},
			Effect: 'Allow',
			Resource: '*',
			Sid: 'HostMetrics',
		},
		{
			Action: [
				's3:DeleteObject',
				's3:GetBucketLocation',
				's3:GetObject',
				's3:ListBucket',
				's3:PutObject',
			],
			Effect: 'Allow',
			Resource: [
				`arn:aws:s3:::${prefix}database-backup-*`,
				`arn:aws:s3:::${prefix}database-backup-*/*`,
			],
			Sid: 'HostBackups',
		},
		{
			Action: [
				'ec2:CreateSnapshot',
				'ec2:CreateSnapshots',
			],
			Condition: ownTags,
			Effect: 'Allow',
			Resource: [
				'arn:aws:ec2:*:*:volume/*',
				'arn:aws:ec2:*:*:instance/*',
			],
			Sid: 'HostSnapshotsOfVolumes',
		},
		{
			Action: [
				'ec2:CreateSnapshot',
				'ec2:CreateSnapshots',
				'ec2:CreateTags',
			],
			Effect: 'Allow',
			Resource: 'arn:aws:ec2:*::snapshot/*',
			Sid: 'HostSnapshotsCreated',
		},
		{
			Action: [
				'ec2:DeleteSnapshot',
			],
			Condition: ownTags,
			Effect: 'Allow',
			Resource: 'arn:aws:ec2:*::snapshot/*',
			Sid: 'HostSnapshotsExpired',
		},
		{
			Action: [
				'ec2:DescribeInstances',
				'ec2:DescribeSnapshots',
				'ec2:DescribeVolumes',
			],
			Effect: 'Allow',
			Resource: '*',
			Sid: 'HostSnapshotsRead',
		},
	]
}

/** The host instance's role: its part of {@link hostRuntimeStatements}. */
export function hostRolePolicy(context: {
	account: string
	project: string
	region: string
	stage: Stage
}): PolicyDocument {
	return {
		Statement: hostRuntimeStatements(context)
			.filter((statement) => !statement.Sid.startsWith('HostSnapshots'))
			.map((statement) =>
				ownProjectOnly(
					statement,
					context.project,
					resourceName(context.stage, context.project, ''),
				),
			),
		Version: '2012-10-17',
	}
}

/**
 * Data Lifecycle Manager's role for the host's data volume: its part of
 * {@link hostRuntimeStatements}, the snapshots and nothing else (the
 * `AWSDataLifecycleManagerServiceRole` managed policy narrowed to the stage).
 */
export function hostSnapshotsPolicy(context: {
	account: string
	project: string
	region: string
	stage: Stage
}): PolicyDocument {
	return {
		Statement: hostRuntimeStatements(context).filter((statement) =>
			statement.Sid.startsWith('HostSnapshots'),
		),
		Version: '2012-10-17',
	}
}
