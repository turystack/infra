import * as pulumi from '@pulumi/pulumi'
import type { Stage } from '@turystack/nestjs-config/env'

import type { ApiFunction } from './api-functions.js'
import { API_FUNCTIONS_PREFIX } from './api-functions-program.js'
import type { Engine, Shell, StageStackOutputs } from './commands.js'
import { type InfraDeclaration, sitePublicKeys } from './declaration.js'
import { callerAccount, parametersThatExist } from './deploy-commands.js'
import {
	parameterName,
	resourceName,
	SHARED_STACK,
	sharedNames,
} from './names.js'
import { sharedProgram } from './shared-program.js'
import { stageProgram } from './stage-program.js'

const { LocalWorkspace, PulumiCommand } = pulumi.automation

/** The stack config key holding the image tag the API was last deployed with. */
const API_IMAGE_KEY = 'turystack:apiImage'

/**
 * The API's functions and routes among a stage's resources, for `--target`:
 * patterns, since Pulumi refuses an exact name the stack does not hold yet.
 */
export const apiFunctionsTargets = (stage: Stage, project: string) => [
	`urn:pulumi:${stage}::${project}::**::${resourceName(stage, project, API_FUNCTIONS_PREFIX)}-**`,
	`urn:pulumi:${stage}::${project}::aws:apigatewayv2/route:*::${resourceName(stage, project, 'api')}`,
]

/**
 * Pulumi through its Automation API: an inline program, the state in the
 * project's S3 bucket, its secrets under the project's KMS key. The project
 * writes no `Pulumi.yaml` and no program — only `infra/infra.ts`. The CLI the
 * SDK needs is installed on first use, at the SDK's own version.
 */
export async function pulumiEngine(
	declaration: InfraDeclaration,
	shell: Shell,
	log: (line: string) => void,
): Promise<
	Engine & {
		bootstrap(
			repository: string,
			subjectPrefix: string,
			githubAccessToken: string | undefined,
			kept?: {
				blueprintStages?: readonly Stage[]
				pageStages?: Readonly<Record<string, readonly Stage[]>>
			},
		): Promise<Record<string, unknown>>
	}
> {
	const account = (
		await shell.run(callerAccount(), {
			capture: true,
		})
	).trim()
	const names = sharedNames({
		account,
		project: declaration.project,
		region: declaration.region,
	})
	const command = await PulumiCommand.install()
	const backend = `s3://${names.stateBucket}?region=${declaration.region}`
	const secretsProvider = `awskms://${names.secretsKeyAlias}?region=${declaration.region}`
	const workspace = (stackName: string, program: pulumi.automation.PulumiFn) =>
		LocalWorkspace.createOrSelectStack(
			{
				program,
				projectName: declaration.project,
				stackName,
			},
			{
				envVars: {
					AWS_REGION: declaration.region,
				},
				projectSettings: {
					backend: {
						url: backend,
					},
					name: declaration.project,
					runtime: 'nodejs',
				},
				pulumiCommand: command,
				// `secretsProvider` is read when the stack is created alone. A stack
				// that exists is opened in a new folder, with no settings: without
				// these, Pulumi asks for a passphrase.
				secretsProvider,
				stackSettings: {
					[stackName]: {
						secretsProvider,
					},
				},
			},
		)
	const stageStack = async (
		stage: Stage,
		apiImage?: string,
		functions?: readonly ApiFunction[],
		functionsOnly = false,
	) => {
		const probe = await workspace(stage, async () => ({}))
		const saved = await probe
			.getConfig(API_IMAGE_KEY)
			.then((value) => value.value)
			.catch(() => undefined)
		const image = apiImage ?? saved ?? 'unset'
		const variables = (declaration.api?.variables ?? []).map(({ name }) => name)
		const publicKeys = sitePublicKeys(declaration)
		const parameters = await parametersThatExist(
			shell,
			[
				...variables,
				...publicKeys,
			].map((name) => parameterName(stage, declaration.project, name)),
		)
		const isStored = (name: string) =>
			parameters.has(parameterName(stage, declaration.project, name))
		const stack = await workspace(
			stage,
			stageProgram(declaration, stage, {
				// A run that names none keeps the ones the stage has.
				apiFunctions:
					functions ??
					((await probe.outputs()).apiFunctions?.value as
						| ApiFunction[]
						| undefined),
				apiImage: image,
				apiVariables: variables.filter(isStored),
				sitePublicKeys: new Set(publicKeys.filter(isStored)),
			}),
		)

		await stack.setConfig('aws:region', {
			value: declaration.region,
		})

		// Limited to the functions, the migration keeps the image it has.
		if (apiImage && !functionsOnly) {
			await stack.setConfig(API_IMAGE_KEY, {
				value: apiImage,
			})
		}

		return stack
	}
	const plain = (outputs: pulumi.automation.OutputMap) =>
		Object.fromEntries(
			Object.entries(outputs).map(([key, output]) => [
				key,
				output.value,
			]),
		) as StageStackOutputs

	return {
		async bootstrap(repository, subjectPrefix, githubAccessToken, kept) {
			const stack = await workspace(
				SHARED_STACK,
				sharedProgram(declaration, {
					...kept,
					githubAccessToken,
					repository,
					secretsKeyArn: (
						await shell.run(
							[
								'aws',
								'kms',
								'describe-key',
								'--key-id',
								names.secretsKeyAlias,
								'--query',
								'KeyMetadata.Arn',
								'--output',
								'text',
							],
							{
								capture: true,
							},
						)
					).trim(),
					subjectPrefix,
				}),
			)
			const result = await stack.up({
				onOutput: log,
			})

			return plain(result.outputs)
		},
		async drift(stage) {
			const stack = await stageStack(stage)
			const refreshed = await stack.preview({
				expectNoChanges: false,
				onOutput: log,
				refresh: true,
			})
			const changed = Object.entries(refreshed.changeSummary).some(
				([operation, count]) => operation !== 'same' && (count ?? 0) > 0,
			)

			return changed
		},
		async outputs(stage) {
			const stack = await stageStack(stage)

			return plain(await stack.outputs())
		},
		async preview(stage) {
			const stack = await stageStack(stage)
			const result = await stack.preview({
				onOutput: log,
			})
			const changes = Object.entries(result.changeSummary).filter(
				([operation, count]) => operation !== 'same' && (count ?? 0) > 0,
			)

			return {
				changes: changes.length > 0,
				summary:
					changes.length > 0
						? changes
								.map(([operation, count]) => `${operation}: ${count}`)
								.join(', ')
						: 'no changes',
			}
		},
		async up(stage, apiImage, { functions, functionsOnly } = {}) {
			const stack = await stageStack(stage, apiImage, functions, functionsOnly)
			const result = await stack.up({
				onOutput: log,
				...(functionsOnly && {
					target: apiFunctionsTargets(stage, declaration.project),
				}),
			})

			return plain(result.outputs)
		},
	}
}

/**
 * Before the shared stack can exist, its state needs a bucket and its
 * secrets a key: created here with the AWS CLI when missing, never
 * replaced.
 */
export async function ensureStateBackend(
	declaration: InfraDeclaration,
	shell: Shell,
): Promise<void> {
	const account = (
		await shell.run(callerAccount(), {
			capture: true,
		})
	).trim()
	const names = sharedNames({
		account,
		project: declaration.project,
		region: declaration.region,
	})
	const region = declaration.region
	const bucketExists = await shell
		.run(
			[
				'aws',
				's3api',
				'head-bucket',
				'--bucket',
				names.stateBucket,
			],
			{
				capture: true,
			},
		)
		.then(() => true)
		.catch(() => false)

	if (!bucketExists) {
		await shell.run([
			'aws',
			's3api',
			'create-bucket',
			'--bucket',
			names.stateBucket,
			'--region',
			region,
			...(region === 'us-east-1'
				? []
				: [
						'--create-bucket-configuration',
						`LocationConstraint=${region}`,
					]),
		])
		await shell.run([
			'aws',
			's3api',
			'put-bucket-versioning',
			'--bucket',
			names.stateBucket,
			'--versioning-configuration',
			'Status=Enabled',
		])
		await shell.run([
			'aws',
			's3api',
			'put-public-access-block',
			'--bucket',
			names.stateBucket,
			'--public-access-block-configuration',
			'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true',
		])
	}

	const keyExists = await shell
		.run(
			[
				'aws',
				'kms',
				'describe-key',
				'--key-id',
				names.secretsKeyAlias,
			],
			{
				capture: true,
			},
		)
		.then(() => true)
		.catch(() => false)

	if (!keyExists) {
		const keyId = (
			await shell.run(
				[
					'aws',
					'kms',
					'create-key',
					'--description',
					`${declaration.project} Pulumi state secrets`,
					'--query',
					'KeyMetadata.KeyId',
					'--output',
					'text',
				],
				{
					capture: true,
				},
			)
		).trim()

		await shell.run([
			'aws',
			'kms',
			'create-alias',
			'--alias-name',
			names.secretsKeyAlias,
			'--target-key-id',
			keyId,
		])
	}
}
