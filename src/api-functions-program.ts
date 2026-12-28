import { createHash } from 'node:crypto'

import * as aws from '@pulumi/aws'
import * as pulumi from '@pulumi/pulumi'
import type { Stage } from '@turystack/nestjs-config/env'

import {
	API_FUNCTION_TIMEOUT_SECONDS,
	type ApiFunction,
	apiFunctionName,
	LIVE_ALIAS,
	WARMUP_EVENT,
} from './api-functions.js'
import { awsResourceName } from './names.js'
import { ATTACHABLE_MANAGED_POLICIES } from './policies.js'

/** What a function answers until `deploy-api` puts a commit's code in it. */
export const API_FUNCTION_PLACEHOLDER =
	'export const handler = async () => ({ statusCode: 503 })\n'

/** Lambda's limit on a function's variables, names and values together. */
export const FUNCTION_ENVIRONMENT_LIMIT_BYTES = 4096

/**
 * The start of the name every resource below has in the stack: what
 * `deploy-api` limits its own update to, with the `$default` route.
 */
export const API_FUNCTIONS_PREFIX = 'api-functions'

/** @throws {Error} when Lambda would refuse the variables, the largest named. */
export function requireEnvironmentFits(
	variables: Record<string, string>,
): Record<string, string> {
	const sizes = Object.entries(variables)
		.map(([key, value]) => ({
			bytes: Buffer.byteLength(key) + Buffer.byteLength(value),
			key,
		}))
		.sort((left, right) => right.bytes - left.bytes)
	const total = sizes.reduce((sum, { bytes }) => sum + bytes, 0)

	if (total > FUNCTION_ENVIRONMENT_LIMIT_BYTES) {
		throw new Error(
			`The API's variables take ${total} bytes and a function holds ${FUNCTION_ENVIRONMENT_LIMIT_BYTES}: ${sizes
				.slice(0, 5)
				.map(({ bytes, key }) => `${key} ${bytes}`)
				.join(', ')}`,
		)
	}

	return variables
}

/**
 * The API as functions: per function its log group, its Lambda
 * in the private subnets, the routes it answers and a call every minute that
 * keeps one instance started.
 */
export function apiFunctionsStack(context: {
	environment: pulumi.Input<Record<string, pulumi.Input<string>>>
	functions: readonly ApiFunction[]
	gateway: aws.apigatewayv2.Api
	logRetentionDays: number
	memory: number
	name: (suffix: string) => string
	opts: {
		provider: aws.Provider
	}
	privateSubnetIds: pulumi.Output<string[]>
	project: string
	/** The API's: Lambda runs every function as it, Scheduler calls them with it. */
	role: aws.iam.Role
	securityGroup: aws.ec2.SecurityGroup
	stage: Stage
}): void {
	const { gateway, opts, project, stage } = context
	const name = (suffix: string) =>
		context.name(`${API_FUNCTIONS_PREFIX}-${suffix}`)
	const { role } = context
	const grants = ATTACHABLE_MANAGED_POLICIES.map(
		(policyArn) =>
			new aws.iam.RolePolicyAttachment(
				name(`role-${policyArn.split('/').at(-1)}`),
				{
					policyArn,
					role: role.name,
				},
				opts,
			),
	)
	const variables = pulumi.secret(
		pulumi.output(context.environment).apply(requireEnvironmentFits),
	)
	const functionArns = context.functions.map(({ name: group, routeKeys }) => {
		const functionName = apiFunctionName(stage, project, group)
		const logGroup = new aws.cloudwatch.LogGroup(
			name(group),
			{
				name: `/aws/lambda/${functionName}`,
				retentionInDays: context.logRetentionDays,
			},
			opts,
		)
		const lambda = new aws.lambda.Function(
			name(group),
			{
				architectures: [
					'arm64',
				],
				code: new pulumi.asset.AssetArchive({
					'index.mjs': new pulumi.asset.StringAsset(API_FUNCTION_PLACEHOLDER),
				}),
				environment: {
					variables,
				},
				handler: 'index.handler',
				memorySize: context.memory,
				name: functionName,
				// A version holds its code and its variables: what is live keeps both
				// until deploy-api moves the alias.
				publish: true,
				role: role.arn,
				runtime: 'nodejs22.x',
				timeout: API_FUNCTION_TIMEOUT_SECONDS,
				vpcConfig: {
					securityGroupIds: [
						context.securityGroup.id,
					],
					subnetIds: context.privateSubnetIds,
				},
			},
			{
				...opts,
				dependsOn: [
					logGroup,
					...grants,
				],
				// The code is deploy-api's.
				ignoreChanges: [
					'code',
					'sourceCodeHash',
				],
			},
		)
		const live = new aws.lambda.Alias(
			name(group),
			{
				functionName: lambda.name,
				functionVersion: lambda.version,
				name: LIVE_ALIAS,
			},
			{
				...opts,
				// The version is deploy-api's.
				ignoreChanges: [
					'functionVersion',
				],
			},
		)
		const permission = new aws.lambda.Permission(
			name(group),
			{
				action: 'lambda:InvokeFunction',
				function: lambda.name,
				principal: 'apigateway.amazonaws.com',
				qualifier: live.name,
				sourceArn: pulumi.interpolate`${gateway.executionArn}/*`,
			},
			opts,
		)
		const integration = new aws.apigatewayv2.Integration(
			name(group),
			{
				apiId: gateway.id,
				integrationType: 'AWS_PROXY',
				integrationUri: live.invokeArn,
				payloadFormatVersion: '2.0',
			},
			opts,
		)

		for (const routeKey of routeKeys) {
			new aws.apigatewayv2.Route(
				// By its key alone: a route that changes function is updated in
				// place, never deleted and created. `$default` has the name the
				// containers' has, so a change of runtime updates it too.
				routeKey === '$default'
					? context.name('api')
					: name(
							`route-${createHash('sha256').update(routeKey).digest('hex').slice(0, 12)}`,
						),
				{
					apiId: gateway.id,
					routeKey,
					target: pulumi.interpolate`integrations/${integration.id}`,
				},
				{
					...opts,
					dependsOn: [
						permission,
					],
				},
			)
		}

		return {
			arn: live.arn,
			group,
		}
	})
	const invoke = new aws.iam.RolePolicy(
		name('warmup'),
		{
			policy: pulumi.interpolate`{"Version":"2012-10-17","Statement":[{"Sid":"Warmup","Effect":"Allow","Action":["lambda:InvokeFunction"],"Resource":"arn:aws:lambda:*:*:function:${context.name('api-')}*"}]}`,
			role: role.id,
		},
		opts,
	)

	for (const { arn, group } of functionArns) {
		new aws.scheduler.Schedule(
			name(group),
			{
				flexibleTimeWindow: {
					mode: 'OFF',
				},
				name: awsResourceName(stage, project, `api-${group}`, 'sch'),
				scheduleExpression: 'rate(1 minute)',
				target: {
					arn,
					input: JSON.stringify(WARMUP_EVENT),
					// The next minute calls again.
					retryPolicy: {
						maximumRetryAttempts: 0,
					},
					roleArn: role.arn,
				},
			},
			{
				...opts,
				dependsOn: [
					invoke,
				],
			},
		)
	}
}
