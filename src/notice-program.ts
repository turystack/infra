import * as aws from '@pulumi/aws'
import * as pulumi from '@pulumi/pulumi'
import type { Stage } from '@turystack/nestjs-config/env'

import {
	ALERTS_WEBHOOK_PARAMETER,
	alarmNoticesSource,
	DEAD_LETTERS_METRIC,
	FUNCTION_ERRORS_METRIC,
	WORKERS_NAMESPACE,
	WORKERS_WATCH_MINUTES,
} from './alarm-notices.js'
import { budgetReportSource } from './budget-report.js'
import type { BudgetDeclaration } from './declaration.js'
import {
	budgetName,
	budgetWebhookParameter,
	parameterName,
	runtimeRoleNames,
} from './names.js'
import {
	alarmNoticesPolicy,
	budgetPolicy,
	noticeTopicPolicy,
	type PolicyDocument,
	permissionsBoundaryArn,
	serviceTrustPolicy,
	WORKERS_TRUSTED_SERVICES,
} from './policies.js'

/** Days a notice function's log is kept. */
const NOTICE_LOG_RETENTION_DAYS = 30

/**
 * A topic AWS publishes to, and the Lambda that turns each message into a
 * Discord notice: its role, its log, its code. A schedule may call it too.
 */
function noticeFunction(context: {
	account: pulumi.Output<string>
	environment: Record<string, string>
	/** What the topic lets publish: `cloudwatch` or `budgets`. */
	from: 'budgets' | 'cloudwatch'
	/** The name of everything here. */
	name: string
	opts: {
		provider: aws.Provider
	}
	permissionsBoundary?: pulumi.Output<string>
	policy: pulumi.Output<PolicyDocument>
	region: string
	source: string
	tags?: Record<string, string>
}) {
	const { account, name, opts, region, tags } = context
	const role = new aws.iam.Role(
		name,
		{
			assumeRolePolicy: JSON.stringify(
				serviceTrustPolicy(WORKERS_TRUSTED_SERVICES),
			),
			name,
			permissionsBoundary: context.permissionsBoundary,
			tags,
		},
		opts,
	)
	const grants = new aws.iam.RolePolicy(
		name,
		{
			policy: context.policy.apply((policy) => JSON.stringify(policy)),
			role: role.id,
		},
		opts,
	)
	const logGroup = new aws.cloudwatch.LogGroup(
		name,
		{
			name: `/aws/lambda/${name}`,
			retentionInDays: NOTICE_LOG_RETENTION_DAYS,
			tags,
		},
		opts,
	)
	const lambda = new aws.lambda.Function(
		name,
		{
			architectures: [
				'arm64',
			],
			code: new pulumi.asset.AssetArchive({
				'index.mjs': new pulumi.asset.StringAsset(context.source),
			}),
			environment: {
				variables: context.environment,
			},
			handler: 'index.handler',
			name,
			role: role.arn,
			runtime: 'nodejs22.x',
			tags,
			timeout: 60,
		},
		{
			...opts,
			dependsOn: [
				grants,
				logGroup,
			],
		},
	)
	const topic = new aws.sns.Topic(
		name,
		{
			name,
			tags,
		},
		opts,
	)

	new aws.sns.TopicPolicy(
		name,
		{
			arn: topic.arn,
			policy: account.apply((id) =>
				JSON.stringify(
					noticeTopicPolicy({
						account: id,
						from: context.from,
						region,
						topic: name,
					}),
				),
			),
		},
		opts,
	)

	const permission = new aws.lambda.Permission(
		name,
		{
			action: 'lambda:InvokeFunction',
			function: lambda.name,
			principal: 'sns.amazonaws.com',
			sourceArn: topic.arn,
		},
		opts,
	)

	new aws.sns.TopicSubscription(
		name,
		{
			endpoint: lambda.arn,
			protocol: 'lambda',
			topic: topic.arn,
		},
		{
			...opts,
			dependsOn: [
				permission,
			],
		},
	)

	return {
		grants,
		lambda,
		role,
		topic,
	}
}

/** What every stage's alarms publish to, and the alarms outside the host. */
export function alarmNotices(context: {
	account: pulumi.Output<string>
	/** Whether SES sends for the project: the account's reputation is watched. */
	email: boolean
	name: (suffix: string) => string
	opts: {
		provider: aws.Provider
	}
	project: string
	region: string
	stage: Stage
	/** Whether the stage has queues and functions to look at. */
	workers: boolean
}): pulumi.Output<string> {
	const { account, name, opts, project, region, stage } = context
	const functionName = runtimeRoleNames(stage, project).alarms
	const { grants, lambda, role, topic } = noticeFunction({
		account,
		environment: {
			PARAMETER: parameterName(stage, project, ALERTS_WEBHOOK_PARAMETER),
			PROJECT: project,
			STAGE: stage,
		},
		from: 'cloudwatch',
		name: functionName,
		opts,
		permissionsBoundary: account.apply((id) =>
			permissionsBoundaryArn({
				account: id,
				project,
				stage,
			}),
		),
		policy: account.apply((id) =>
			alarmNoticesPolicy({
				account: id,
				project,
				region,
				stage,
				workers: context.workers,
			}),
		),
		region,
		source: alarmNoticesSource(),
	})
	const alarm = (
		suffix: string,
		args: Omit<aws.cloudwatch.MetricAlarmArgs, 'name'>,
	) =>
		new aws.cloudwatch.MetricAlarm(
			name(suffix),
			{
				...args,
				alarmActions: [
					topic.arn,
				],
				name: name(suffix),
				okActions: [
					topic.arn,
				],
			},
			opts,
		)

	if (context.workers) {
		new aws.scheduler.Schedule(
			functionName,
			{
				flexibleTimeWindow: {
					mode: 'OFF',
				},
				name: functionName,
				scheduleExpression: `rate(${WORKERS_WATCH_MINUTES} minutes)`,
				target: {
					arn: lambda.arn,
					input: '{}',
					// The next look comes on its own.
					retryPolicy: {
						maximumRetryAttempts: 0,
					},
					roleArn: role.arn,
				},
			},
			{
				...opts,
				dependsOn: [
					grants,
				],
			},
		)

		for (const [suffix, metricName, alarmDescription] of [
			[
				'workers-dead-letters',
				DEAD_LETTERS_METRIC,
				'A message failed every try and waits in a dead-letter queue: nobody handles it until a person does',
			],
			[
				'workers-function-errors',
				FUNCTION_ERRORS_METRIC,
				'A Lambda function of the stage failed',
			],
		] as const) {
			alarm(suffix, {
				alarmDescription,
				comparisonOperator: 'GreaterThanOrEqualToThreshold',
				dimensions: {
					Project: project,
					Stage: stage,
				},
				evaluationPeriods: 1,
				// The watch reports a zero too: silence is the watch itself down.
				insufficientDataActions: [
					topic.arn,
				],
				metricName,
				namespace: WORKERS_NAMESPACE,
				period: WORKERS_WATCH_MINUTES * 60,
				statistic: 'Maximum',
				threshold: 1,
				treatMissingData: 'missing',
			})
		}
	}

	if (context.email) {
		// Of the whole account in the region, as AWS judges it: a review comes
		// at 5% of bounces or 0.1% of complaints.
		for (const [suffix, metricName, threshold, alarmDescription] of [
			[
				'email-bounces',
				'Reputation.BounceRate',
				0.04,
				'SES: more than 4% of the mail bounces, and AWS reviews the account at 5%',
			],
			[
				'email-complaints',
				'Reputation.ComplaintRate',
				0.0008,
				'SES: more than 0.08% of the mail is marked as spam, and AWS reviews the account at 0.1%',
			],
		] as const) {
			alarm(suffix, {
				alarmDescription,
				comparisonOperator: 'GreaterThanOrEqualToThreshold',
				evaluationPeriods: 1,
				metricName,
				namespace: 'AWS/SES',
				period: 3600,
				statistic: 'Average',
				threshold,
				treatMissingData: 'ignore',
			})
		}
	}

	return topic.arn
}

/** The alarm on the API's 5xx answers, at the gateway: a container that is down counts. */
export function apiAlarm(context: {
	gateway: aws.apigatewayv2.Api
	name: (suffix: string) => string
	opts: {
		provider: aws.Provider
	}
	topicArn: pulumi.Output<string>
}): void {
	const { name, opts, topicArn } = context

	new aws.cloudwatch.MetricAlarm(
		name('api-errors'),
		{
			alarmActions: [
				topicArn,
			],
			alarmDescription: 'The API answered 5xx five times or more in 5 minutes',
			comparisonOperator: 'GreaterThanOrEqualToThreshold',
			dimensions: {
				ApiId: context.gateway.id,
			},
			evaluationPeriods: 1,
			metricName: '5xx',
			name: name('api-errors'),
			namespace: 'AWS/ApiGateway',
			okActions: [
				topicArn,
			],
			period: 300,
			statistic: 'Sum',
			threshold: 5,
			treatMissingData: 'notBreaching',
		},
		opts,
	)
}

/** The account's budget: AWS Budgets' warnings, and the daily report. */
export function budgetStack(context: {
	account: pulumi.Output<string>
	budget: BudgetDeclaration
	opts: {
		provider: aws.Provider
	}
	project: string
	region: string
}): void {
	const { account, budget, opts, project, region } = context
	const name = budgetName(project)
	const { grants, lambda, role, topic } = noticeFunction({
		account,
		environment: {
			PARAMETER: budgetWebhookParameter(project),
		},
		from: 'budgets',
		name,
		opts,
		policy: account.apply((id) =>
			budgetPolicy({
				account: id,
				project,
				region,
			}),
		),
		region,
		source: budgetReportSource({
			anomaly: budget.anomaly,
			monthlyLimitUsd: budget.monthlyLimitUsd,
			project,
			topServices: budget.dailyReport.topServices,
		}),
	})

	new aws.scheduler.Schedule(
		name,
		{
			flexibleTimeWindow: {
				mode: 'OFF',
			},
			name,
			scheduleExpression: `cron(0 ${budget.dailyReport.hour} * * ? *)`,
			scheduleExpressionTimezone: budget.dailyReport.timeZone,
			target: {
				arn: lambda.arn,
				input: '{}',
				retryPolicy: {
					maximumRetryAttempts: 2,
				},
				roleArn: role.arn,
			},
		},
		{
			...opts,
			dependsOn: [
				grants,
			],
		},
	)
	new aws.budgets.Budget(
		name,
		{
			budgetType: 'COST',
			// Credits hide what is spent until they run out, and the bill comes at once.
			costTypes: {
				includeCredit: false,
				includeRefund: false,
			},
			limitAmount: String(budget.monthlyLimitUsd),
			limitUnit: 'USD',
			name,
			notifications: budget.alertAtPercent.map((threshold) => ({
				comparisonOperator: 'GREATER_THAN',
				notificationType: 'ACTUAL',
				subscriberSnsTopicArns: [
					topic.arn,
				],
				threshold,
				thresholdType: 'PERCENTAGE',
			})),
			timeUnit: 'MONTHLY',
		},
		opts,
	)
}
