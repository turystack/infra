import { randomBytes } from 'node:crypto'
import {
	appendFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
	ENV,
	type EnvName,
	isCatalogued,
	type Stage,
} from '@turystack/nestjs-config/env'

import { ALERTS_WEBHOOK_PARAMETER } from './alarm-notices.js'
import {
	type AmplifyPiece,
	amplifyPieces,
	amplifySettings,
	BLUEPRINT_BUILD_TIMEOUT_MINUTES,
	blueprintPiece,
} from './amplify.js'
import {
	API_FUNCTIONS_PLAN,
	type ApiFunction,
	apiFunctionName,
	apiFunctionsArtifact,
	gainingFunctions,
	LIVE_ALIAS,
	parseApiFunctions,
	WARMUP_EVENT,
	withNewFunctions,
} from './api-functions.js'
import { BUDGET_WEBHOOK_PARAMETER } from './budget-report.js'
import {
	apiArchitecture,
	apiRuntime,
	DEREGISTRATION_DELAY_SECONDS,
	databaseRuntime,
	declaredStages,
	type InfraDeclaration,
	isEnabled,
	type Migration,
	type PostgresDeclaration,
	realtimeAuthorizerHandler,
	type ServiceRuntime,
	sitePublicKeys,
	stageUsesHost,
	usesCloudflare,
} from './declaration.js'
import {
	activeReceiptRuleSet,
	amplifyAppNames,
	amplifyBranchVariables,
	amplifyJobStatus,
	apiDockerfile,
	CLOUDFLARE_HEADERS,
	CLOUDFLARE_HEADERS_FILE,
	type Command,
	callerAccount,
	certificatesRead,
	copyToS3,
	type DeploymentRecord,
	type DescribedTaskDefinition,
	DOCKER_IGNORE,
	deleteFunctionVersion,
	describeTaskDefinition,
	functionAliasVersion,
	functionVersions,
	imageUri,
	invalidateDistribution,
	invokeFunction,
	missingSecretsMessage,
	moveFunctionAlias,
	parametersThatExist,
	previousDeployment,
	publishFunctionVersion,
	putObjectOnce,
	putParameter,
	readSecureParameter,
	recordDeployment,
	regionRead,
	registerTaskDefinition,
	rollBackDeployment,
	runMigrationTask,
	siteConfigFromBucket,
	startAmplifyJob,
	stopAmplifyJob,
	syncSite,
	taskDefinitionWithImage,
	taskExitCode,
	updateAmplifyBranch,
	updateFunctionCode,
	updateService,
	uploadToPages,
	waitFunctionUpdated,
	waitServiceStable,
	waitTaskStopped,
	waitVersionActive,
	zipFile,
} from './deploy-commands.js'
import {
	type NameServerResolver,
	publicNameServers,
	requireDelegation,
} from './domain.js'
import { hostPostgresDockerfile, hostPostgresImageTag } from './host-config.js'
import {
	amplifyGitHubAppInstallUrl,
	artifactKey,
	budgetWebhookParameter,
	CLOUDFLARE_ACCOUNT_ID_KEY,
	CLOUDFLARE_API_TOKEN_KEY,
	deployHostName,
	deploymentsKey,
	deployRoleName,
	githubAccessTokenParameter,
	MOBILE_STORE_PARAMETER_KEYS,
	type MobilePlatform,
	mobileArtifactPrefix,
	mobileSigningSecretName,
	mobileStoreParameterName,
	parameterName,
	resourceName,
	SST_BOOTSTRAP_PARAMETER,
	sharedNames,
	testInboxRuleSetName,
} from './names.js'
import {
	renderSiteConfig,
	SITE_CONFIG_FILE,
	socialProviderKeys,
	socialProvidersOf,
} from './site-config.js'
import { STORAGE_WORKER_FILE, storageWorker } from './storage-worker.js'

/** Runs one command; throws when it exits non-zero. */
export type Shell = {
	run(
		command: Command,
		options?: {
			/** Return stdout instead of streaming it. */
			capture?: boolean
			/** With `capture`, its stderr too: to read why AWS refused. */
			captureErrors?: boolean
			/** The directory it runs in: this one by default. */
			cwd?: string
			/** Added to the command's environment: a credential, never an argument. */
			environment?: Readonly<Record<string, string>>
			/** Written to the command's stdin. */
			input?: string
		},
	): Promise<string>
}

/** A command that failed; `output` is what it printed, when it was captured. */
export class CommandFailure extends Error {
	constructor(
		message: string,
		readonly output: string,
	) {
		super(message)
	}
}

/** What a stage's stack exported, as the deploy commands read it. */
export type StageStackOutputs = {
	apiFunctions?: ApiFunction[]
	apiRuntime?: ServiceRuntime
	/** `bootstrap`'s, with `domain.create`: the zone's name servers. */
	domainNameServers?: string[]
	apiService?: string
	apiTaskFamily?: string
	apiUrl?: string
	blueprintAppId?: string
	blueprintBranch?: string
	cluster?: string
	dynamodbMigrationTaskFamily?: string
	migrationTaskFamily?: string
	seedTaskFamily?: string
	pages?: Record<
		string,
		{
			appId: string
			branch: string
			url: string
		}
	>
	privateSubnets?: string[]
	realtimeApiId?: string
	realtimeAuthorizer?: string
	serviceSecurityGroup?: string
	sites?: Record<
		string,
		{
			bucket: string
			distribution?: string
			pagesProject?: string
			url: string
		}
	>
	storage?: {
		bucket: string
		pagesProject?: string
		url: string
	}
}

/** The Pulumi side, behind an interface so the commands run without it. */
export type Engine = {
	drift(stage: Stage): Promise<boolean>
	outputs(stage: Stage): Promise<StageStackOutputs>
	preview(stage: Stage): Promise<{
		changes: boolean
		summary: string
	}>
	up(
		stage: Stage,
		apiImage: string | undefined,
		options?: {
			/** The API's functions; those of the last deploy when left out. */
			functions?: readonly ApiFunction[]
			/** Touch nothing of the stage but the API's functions. */
			functionsOnly?: boolean
		},
	): Promise<StageStackOutputs>
}

export type CommandContext = {
	declaration: InfraDeclaration
	engine: Engine
	/** Where the API's health check is polled; `fetch` outside tests. */
	fetch: typeof fetch
	log: (line: string) => void
	/**
	 * How the domain's name servers are looked up before `up` on a zone
	 * `bootstrap` created; the public resolvers outside tests.
	 */
	resolveNameServers?: NameServerResolver
	shell: Shell
	/** Waits between health checks; a timer outside tests. */
	sleep: (milliseconds: number) => Promise<void>
}

function required<T>(value: T | undefined, what: string): T {
	if (value === undefined) {
		throw new Error(
			`${what} is not in the stage's outputs — run turystack-infra up for the stage first`,
		)
	}

	return value
}

async function account(context: CommandContext): Promise<string> {
	return (
		await context.shell.run(callerAccount(), {
			capture: true,
		})
	).trim()
}

async function shared(context: CommandContext) {
	return sharedNames({
		account: await account(context),
		project: context.declaration.project,
		region: context.declaration.region,
	})
}

/**
 * `up`: refuses while a declared secret is missing in SSM, then deploys
 * the stage. `--image` is the commit whose image the API's task
 * definitions are registered with — and whose plan lists the functions of an
 * API that runs as them: the new ones are created here and get their routes
 * in `deploy-api`, once they hold the commit's code.
 */
export async function upCommand(
	context: CommandContext,
	stage: Stage,
	apiImage: string | undefined,
): Promise<StageStackOutputs> {
	const { declaration } = context
	const amplified = amplifyPieces(declaration)
	// The secrets of the Amplify apps are read from SSM by the stage too.
	const secrets = [
		...new Set([
			...declaration.secrets,
			...amplified.flatMap(({ declared }) => [
				...declared.secrets,
				...amplifySettings(declared, declaration),
			]),
			...(usesCloudflare(declaration)
				? [
						CLOUDFLARE_ACCOUNT_ID_KEY,
						CLOUDFLARE_API_TOKEN_KEY,
					]
				: []),
		]),
	]
	const variables = declaration.api?.variables ?? []
	const publicKeys = sitePublicKeys(declaration)
	const names = secrets.map((key) =>
		parameterName(stage, declaration.project, key),
	)
	// Each app is bootstrap's: the stage finds it by this parameter.
	const amplifyApps = amplified.map((piece) => ({
		parameter: parameterName(stage, declaration.project, piece.appIdParameter),
		piece,
	}))
	const wanted = [
		...names,
		...variables.map(({ name }) =>
			parameterName(stage, declaration.project, name),
		),
		...publicKeys.map((key) => parameterName(stage, declaration.project, key)),
		...amplifyApps.map(({ parameter }) => parameter),
		...(declaration.workers
			? [
					SST_BOOTSTRAP_PARAMETER,
				]
			: []),
	]

	if (wanted.length > 0) {
		const found = await parametersThatExist(context.shell, wanted)
		const isMissing = (key: string) =>
			!found.has(parameterName(stage, declaration.project, key))
		const missing = [
			...secrets.filter(isMissing),
			...variables
				.filter(({ name, optional }) => !optional && isMissing(name))
				.map(({ name }) => name),
		]
		const unset = variables
			.filter(({ name, optional }) => optional && isMissing(name))
			.map(({ name }) => name)

		if (unset.length > 0) {
			context.log(
				`⚠ not in SSM for ${stage}, so the API starts without them: ${unset.join(', ')}`,
			)
		}

		const absent = publicKeys.filter(
			(key) => !secrets.some((secret) => secret === key) && isMissing(key),
		)

		if (absent.length > 0) {
			context.log(
				`⚠ not in SSM for ${stage}, so /config.json leaves them out: ${absent.join(', ')}`,
			)
		}

		if (missing.length > 0) {
			throw new Error(
				missingSecretsMessage({
					missing,
					project: declaration.project,
					region: declaration.region,
					stage,
				}),
			)
		}

		const missingApps = amplifyApps.filter(
			({ parameter }) => !found.has(parameter),
		)

		if (missingApps.length > 0) {
			throw new Error(
				missingApps
					.map(
						({ parameter, piece }) =>
							`${parameter} is missing: ${ownerOf(piece)} Amplify app is created by turystack-infra bootstrap — run it (the infra README, "The blueprint on Amplify") before up`,
					)
					.join('\n'),
			)
		}

		if (declaration.workers && !found.has(SST_BOOTSTRAP_PARAMETER)) {
			throw new Error(
				`${SST_BOOTSTRAP_PARAMETER} is missing: the storage SST deploys the workers through is created by turystack-infra bootstrap — run it with an administrator's credentials before up`,
			)
		}
	}

	if (stageUsesHost(declaration, stage)) {
		await requireHostGrants(context, stage)
	}

	// A zone bootstrap created: nothing validates until the registrar
	// points the domain at it.
	if (declaration.domain?.create) {
		await requireDelegation({
			log: context.log,
			resolve: context.resolveNameServers ?? publicNameServers,
			shell: context.shell,
			zone: declaration.domain.zone,
		})
	}

	if (apiRuntime(declaration, stage) !== 'serverless') {
		return withStorageHost(
			context,
			stage,
			await context.engine.up(stage, apiImage),
		)
	}

	if (!apiImage) {
		throw new Error(
			`${stage} runs the API as functions, listed by a commit's plan — pass --image <sha>`,
		)
	}

	const { functions } = await downloadApiFunctions(context, apiImage)
	const { apiFunctions = [] } = await context.engine.outputs(stage)

	return withStorageHost(
		context,
		stage,
		await context.engine.up(stage, apiImage, {
			functions: withNewFunctions(apiFunctions, functions),
		}),
	)
}

/** On Cloudflare, the code that answers the storage's host, for the bucket and the public paths of now. */
async function withStorageHost(
	context: CommandContext,
	stage: Stage,
	outputs: StageStackOutputs,
): Promise<StageStackOutputs> {
	const { region, storage } = context.declaration

	if (storage && outputs.storage?.pagesProject) {
		const directory = await mkdtemp(join(tmpdir(), 'turystack-infra-storage-'))

		await writeFile(
			join(directory, STORAGE_WORKER_FILE),
			storageWorker({
				bucket: outputs.storage.bucket,
				publicPaths: storage.publicPaths ?? [],
				region,
			}),
		)
		await context.shell.run(
			uploadToPages({
				directory,
				project: outputs.storage.pagesProject,
			}),
			{
				environment: await cloudflareEnvironment(context, stage),
			},
		)
	}

	return outputs
}

/** The functions a commit's API was cut into, and where their bundles are. */
async function downloadApiFunctions(
	context: CommandContext,
	sha: string,
): Promise<{
	directory: string
	functions: ApiFunction[]
}> {
	const api = required(context.declaration.api, 'api')
	const directory = await mkdtemp(join(tmpdir(), 'turystack-infra-functions-'))

	await downloadArtifactCommand(context, {
		app: apiFunctionsArtifact(api.app),
		sha,
		to: directory,
	})

	return {
		directory,
		functions: parseApiFunctions(
			await readFile(join(directory, API_FUNCTIONS_PLAN), 'utf8'),
		),
	}
}

/** Functions updated at once: Lambda's API takes 15 calls a second. */
const PARALLEL_FUNCTIONS = 5

/**
 * A commit's code as a version of one function, started once. What is live
 * is another version, and stays as it is.
 *
 * @throws {Error} when it does not start.
 */
async function publishApiFunction(
	context: CommandContext,
	options: {
		directory: string
		functionName: string
		name: string
		sha: string
	},
): Promise<string> {
	const { directory, functionName, name, sha } = options
	const archive = join(directory, `${name}.zip`)
	const read = async (command: Command) =>
		(
			await context.shell.run(command, {
				capture: true,
			})
		).trim()

	await context.shell.run(
		zipFile({
			archive,
			file: join(directory, name, 'index.mjs'),
		}),
	)
	await context.shell.run(
		updateFunctionCode({
			archive,
			functionName,
		}),
	)
	await context.shell.run(waitFunctionUpdated(functionName))

	const version = await read(publishFunctionVersion(functionName))

	await context.shell.run(waitVersionActive(functionName, version))

	const failure = await read(
		invokeFunction({
			answerFile: join(directory, `${name}.json`),
			functionName,
			payload: WARMUP_EVENT,
			version,
		}),
	)

	if (failure !== 'None') {
		throw new Error(
			`${functionName} did not start on ${sha} (${failure}), and nothing changed for who calls it — see /aws/lambda/${functionName}`,
		)
	}

	return version
}

/** Makes a version the live one, and removes all but it and the one before. */
async function goLive(
	context: CommandContext,
	functionName: string,
	version: string,
): Promise<void> {
	const read = async (command: Command) =>
		(
			await context.shell.run(command, {
				capture: true,
			})
		).trim()
	const before = await read(functionAliasVersion(functionName, LIVE_ALIAS))

	await context.shell.run(moveFunctionAlias(functionName, LIVE_ALIAS, version))

	const kept = [
		'$LATEST',
		before,
		version,
	]

	for (const old of (await read(functionVersions(functionName))).split(/\s+/)) {
		if (old !== '' && !kept.includes(old)) {
			await context.shell.run(deleteFunctionVersion(functionName, old))
		}
	}
}

/**
 * The API's functions on another commit. Every one gets the code as a version
 * that nobody calls yet and starts once: one that does not start stops the
 * deploy with nothing changed. Then the ones that gain a route go live, the
 * routes move, and the others go live — so a controller that changes function
 * is answered by the old one until the new one has it.
 */
async function deployApiFunctions(
	context: CommandContext,
	stage: Stage,
	sha: string,
): Promise<StageStackOutputs> {
	const { project } = context.declaration
	const { directory, functions } = await downloadApiFunctions(context, sha)
	const outputs = await context.engine.outputs(stage)
	const { apiFunctions: current = [] } = outputs

	required(outputs.apiUrl, 'apiUrl')

	if (outputs.apiRuntime !== 'serverless') {
		throw new Error(
			`${stage} does not run the API as functions yet — run turystack-infra up --image ${sha} first`,
		)
	}

	const created = withNewFunctions(current, functions)

	if (created.length > current.length) {
		await context.engine.up(stage, sha, {
			functions: created,
			functionsOnly: true,
		})
	}

	const inTurns = async (
		names: readonly string[],
		act: (name: string, functionName: string) => Promise<void>,
	) => {
		for (let index = 0; index < names.length; index += PARALLEL_FUNCTIONS) {
			await Promise.all(
				names
					.slice(index, index + PARALLEL_FUNCTIONS)
					.map((name) => act(name, apiFunctionName(stage, project, name))),
			)
		}
	}
	const names = functions.map(({ name }) => name)
	const versions = new Map<string, string>()

	await inTurns(names, async (name, functionName) => {
		versions.set(
			name,
			await publishApiFunction(context, {
				directory,
				functionName,
				name,
				sha,
			}),
		)
	})

	const gaining = gainingFunctions(current, functions)
	const makeLive = (name: string, functionName: string) =>
		goLive(context, functionName, required(versions.get(name), name))

	await inTurns(
		names.filter((name) => gaining.has(name)),
		makeLive,
	)

	// Even with the same routes: the outputs say what a deploy meant to leave,
	// not that it got there.
	const left = await context.engine.up(stage, sha, {
		functions,
		functionsOnly: true,
	})

	await inTurns(
		names.filter((name) => !gaining.has(name)),
		makeLive,
	)

	return left
}

/**
 * Stops `up` on a stage that runs on the host before its deploy role holds
 * the host's grants: `bootstrap` attaches `<stage>-<project>-deploy-host`, so
 * a stage moved to the host needs `bootstrap` again — without it the deploy
 * fails halfway on an AccessDenied.
 */
async function requireHostGrants(
	context: CommandContext,
	stage: Stage,
): Promise<void> {
	const { project } = context.declaration
	const policy = deployHostName(stage, project)
	const attached = (
		await context.shell.run(
			[
				'aws',
				'iam',
				'list-attached-role-policies',
				'--role-name',
				deployRoleName(stage, project),
				'--query',
				'AttachedPolicies[].PolicyName',
				'--output',
				'text',
			],
			{
				capture: true,
			},
		)
	)
		.split(/\s+/)
		.filter(Boolean)

	if (!attached.includes(policy)) {
		throw new Error(
			`${stage} runs on the host, and its deploy role does not hold ${policy} yet: run turystack-infra bootstrap with an administrator's credentials (the infra README, "The host"), then up again`,
		)
	}
}

/** Each named migration: its step's name, and the output holding its task. */
const MIGRATION_TASKS = {
	dynamodb: {
		family: 'dynamodbMigrationTaskFamily',
		title: 'Migrate DynamoDB',
	},
	postgres: {
		family: 'migrationTaskFamily',
		title: 'Migrate Postgres',
	},
} as const

/**
 * The migration: one task with the API's image in the private subnets;
 * fails with the task's exit code. With no name, every one the stage has,
 * Postgres first.
 */
export async function migrateCommand(
	context: CommandContext,
	stage: Stage,
	migration?: Migration,
): Promise<void> {
	const outputs = await context.engine.outputs(stage)

	if (migration) {
		await runOneOffTask(
			context,
			outputs,
			MIGRATION_TASKS[migration].family,
			MIGRATION_TASKS[migration].title,
		)

		return
	}

	await runOneOffTask(
		context,
		outputs,
		'migrationTaskFamily',
		outputs.dynamodbMigrationTaskFamily
			? MIGRATION_TASKS.postgres.title
			: 'the migration',
	)

	if (outputs.dynamodbMigrationTaskFamily) {
		await runOneOffTask(
			context,
			outputs,
			MIGRATION_TASKS.dynamodb.family,
			MIGRATION_TASKS.dynamodb.title,
		)
	}
}

/**
 * The platform's own records, after the migration: one task with the API's
 * image; fails with the task's exit code.
 */
export async function seedCommand(
	context: CommandContext,
	stage: Stage,
): Promise<void> {
	await runOneOffTask(
		context,
		await context.engine.outputs(stage),
		'seedTaskFamily',
		'the seed',
	)
}

async function runOneOffTask(
	context: CommandContext,
	outputs: StageStackOutputs,
	familyOutput:
		| 'dynamodbMigrationTaskFamily'
		| 'migrationTaskFamily'
		| 'seedTaskFamily',
	title: string,
): Promise<void> {
	const cluster = required(outputs.cluster, 'cluster')
	const family = required(outputs[familyOutput], familyOutput)
	const task = (
		await context.shell.run(
			outputs.apiRuntime === 'host'
				? runMigrationTask({
						cluster,
						family,
						launchType: 'EC2',
					})
				: runMigrationTask({
						cluster,
						family,
						securityGroup: required(
							outputs.serviceSecurityGroup,
							'serviceSecurityGroup',
						),
						subnets: required(outputs.privateSubnets, 'privateSubnets'),
					}),
			{
				capture: true,
			},
		)
	).trim()

	context.log(
		`${familyOutput === 'seedTaskFamily' ? 'seed' : 'migration'} task ${task}`,
	)
	await context.shell.run(
		waitTaskStopped({
			cluster,
			task,
		}),
	)

	const code = (
		await context.shell.run(
			taskExitCode({
				cluster,
				task,
			}),
			{
				capture: true,
			},
		)
	).trim()

	if (code !== '0') {
		throw new Error(`${title} exited ${code} — see its log group`)
	}
}

/** Polls the API's health check until it answers 200, for five minutes. */
export async function waitForHealth(
	context: CommandContext,
	url: string,
	attempts = 60,
): Promise<void> {
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		const status = await context
			.fetch(url)
			.then((response) => response.status)
			.catch(() => 0)

		if (status === 200) {
			context.log(`${url} answered 200`)

			return
		}

		await context.sleep(5000)
	}

	throw new Error(`${url} did not answer 200 in ${attempts} attempts`)
}

/**
 * The API on another image: the latest revision `up` registered, with the
 * image swapped when it differs, becomes the service's; it waits for the
 * service to settle and for `/health`. A rollback is the same command with
 * the previous commit.
 */
export async function deployApiCommand(
	context: CommandContext,
	stage: Stage,
	image: string,
): Promise<void> {
	const { declaration } = context
	const api = required(declaration.api, 'api')

	if (apiRuntime(declaration, stage) === 'serverless') {
		const { apiUrl } = await deployApiFunctions(context, stage, image)

		return waitForHealth(context, `${required(apiUrl, 'apiUrl')}${api.health}`)
	}

	const outputs = await context.engine.outputs(stage)

	if (outputs.apiRuntime === 'serverless') {
		throw new Error(
			`${stage} runs the API as functions and this commit as containers — run turystack-infra up --image ${image} first`,
		)
	}

	const cluster = required(outputs.cluster, 'cluster')
	const service = required(outputs.apiService, 'apiService')
	const names = await shared(context)
	const uri = imageUri({
		account: await account(context),
		region: declaration.region,
		repository: names.imageRepository,
		tag: image,
	})
	const described = JSON.parse(
		await context.shell.run(
			describeTaskDefinition(required(outputs.apiTaskFamily, 'apiTaskFamily')),
			{
				capture: true,
			},
		),
	) as DescribedTaskDefinition
	const directory = await mkdtemp(join(tmpdir(), 'turystack-infra-'))
	const input = join(directory, 'task-definition.json')

	await writeFile(
		input,
		JSON.stringify(taskDefinitionWithImage(described, uri, stage)),
	)

	const taskDefinitionArn = (
		await context.shell.run(registerTaskDefinition(input), {
			capture: true,
		})
	).trim()

	await context.shell.run(
		updateService({
			cluster,
			service,
			taskDefinitionArn,
		}),
	)
	await context.shell.run(
		waitServiceStable({
			cluster,
			service,
		}),
	)
	await waitForHealth(
		context,
		`${required(outputs.apiUrl, 'apiUrl')}${api.health}`,
	)
}

/**
 * An artifact of one commit into the artifacts bucket, as a tarball, written
 * once: the upload carries `If-None-Match: *`, so S3 refuses it with 412 when
 * the commit already has that artifact, and the bucket's policy refuses any
 * upload without the header. A second build of a commit fails loudly instead
 * of replacing what a Release would promote.
 */
export async function uploadArtifactCommand(
	context: CommandContext,
	options: {
		app: string
		from: string
		/**
		 * Globs under `from` to pack instead of all of it — the workers pack
		 * their `dist` with every package's.
		 */
		include?: readonly string[]
		sha: string
	},
): Promise<void> {
	const names = await shared(context)
	const directory = await mkdtemp(join(tmpdir(), 'turystack-infra-'))
	const archive = join(directory, `${options.app}.tar.gz`)

	await context.shell.run(
		options.include && options.include.length > 0
			? [
					'sh',
					'-c',
					`tar -czf '${archive}' -C '${options.from}' ${options.include.join(' ')}`,
				]
			: [
					'tar',
					'-czf',
					archive,
					'-C',
					options.from,
					'.',
				],
	)
	await context.shell.run(
		putObjectOnce({
			body: archive,
			bucket: names.artifactsBucket,
			key: artifactKey(options.sha, options.app),
		}),
	)
}

/** An artifact of one commit, unpacked into a directory. */
export async function downloadArtifactCommand(
	context: CommandContext,
	options: {
		app: string
		sha: string
		to: string
	},
): Promise<void> {
	const names = await shared(context)
	const directory = await mkdtemp(join(tmpdir(), 'turystack-infra-'))
	const archive = join(directory, `${options.app}.tar.gz`)

	await context.shell.run(
		copyToS3(
			`s3://${names.artifactsBucket}/${artifactKey(options.sha, options.app)}`,
			archive,
		),
	)
	await mkdir(options.to, {
		recursive: true,
	})
	await context.shell.run([
		'tar',
		'-xzf',
		archive,
		'-C',
		options.to,
	])
}

/**
 * A site from the artifact of a commit: synced into its bucket around its
 * `config.json`, then the distribution invalidated and, on Cloudflare, the
 * same files uploaded with that `config.json` — each where the site is
 * published.
 */
export async function deploySiteCommand(
	context: CommandContext,
	stage: Stage,
	options: {
		app: string
		sha: string
	},
): Promise<void> {
	const outputs = await context.engine.outputs(stage)
	const site = required(outputs.sites?.[options.app], `sites.${options.app}`)
	const directory = await mkdtemp(join(tmpdir(), 'turystack-infra-site-'))

	await downloadArtifactCommand(context, {
		app: options.app,
		sha: options.sha,
		to: directory,
	})

	for (const command of syncSite({
		bucket: site.bucket,
		directory,
	})) {
		await context.shell.run(command)
	}

	if (site.distribution) {
		await context.shell.run(invalidateDistribution(site.distribution))
	}

	if (site.pagesProject) {
		await deployToPages(context, stage, {
			bucket: site.bucket,
			directory,
			project: site.pagesProject,
			sha: options.sha,
		})
	}
}

/** The account and the token `wrangler` reads, from the stage's SSM. */
async function cloudflareEnvironment(
	{ declaration, shell }: CommandContext,
	stage: Stage,
) {
	const parameter = async (key: string): Promise<string> => {
		const value = await shell.run(
			[
				'aws',
				'ssm',
				'get-parameter',
				'--name',
				parameterName(stage, declaration.project, key),
				'--with-decryption',
				'--query',
				'Parameter.Value',
				'--output',
				'text',
			],
			{
				capture: true,
			},
		)

		return value.trim()
	}

	return {
		CLOUDFLARE_ACCOUNT_ID: await parameter(CLOUDFLARE_ACCOUNT_ID_KEY),
		CLOUDFLARE_API_TOKEN: await parameter(CLOUDFLARE_API_TOKEN_KEY),
	}
}

/** The site's folder, with its `config.json` and headers, on Cloudflare Pages. */
async function deployToPages(
	context: CommandContext,
	stage: Stage,
	options: {
		bucket: string
		directory: string
		project: string
		sha: string
	},
): Promise<void> {
	const { shell } = context
	const environment = await cloudflareEnvironment(context, stage)

	await shell.run(siteConfigFromBucket(options))
	await writeFile(
		join(options.directory, CLOUDFLARE_HEADERS_FILE),
		CLOUDFLARE_HEADERS,
	)
	await shell.run(uploadToPages(options), {
		environment,
	})
}

/**
 * The realtime authorizer from the workers artifact of a commit: its bundle
 * zipped alone and put in the function `up` created, then waited on until
 * Lambda serves it. Until the first one, the function refuses everyone.
 */
export async function deployRealtimeCommand(
	context: CommandContext,
	stage: Stage,
	sha: string,
): Promise<void> {
	const { realtime, workers } = context.declaration

	if (!realtime || !workers) {
		throw new Error(
			'deploy-realtime: infra/infra.ts declares no realtime (with workers) — nothing to deploy',
		)
	}

	const outputs = await context.engine.outputs(stage)
	const functionName = required(
		outputs.realtimeAuthorizer,
		'realtimeAuthorizer',
	)
	const directory = await mkdtemp(join(tmpdir(), 'turystack-infra-realtime-'))
	const { file } = realtimeAuthorizerHandler(realtime)
	const archive = join(directory, `${file}.zip`)

	// The workers artifact is packed from the repository's root.
	await downloadArtifactCommand(context, {
		app: workers.app,
		sha,
		to: directory,
	})
	await context.shell.run(
		zipFile({
			archive,
			file: join(directory, 'apps', workers.app, realtime.authorizer.bundle),
		}),
	)
	await context.shell.run(
		updateFunctionCode({
			archive,
			functionName,
		}),
	)
	await context.shell.run(waitFunctionUpdated(functionName))
}

/** Whose app a message is about: `the blueprint's`, `pages.landing's`. */
function ownerOf({ page, where }: AmplifyPiece): string {
	return page === undefined ? "the blueprint's" : `${where}'s`
}

/** How often `deploy-blueprint` and `deploy-page` ask Amplify how a job is doing. */
export const BLUEPRINT_POLL_MILLISECONDS = 15_000

/** A commit's full sha: what `git rev-parse HEAD` prints, which the build spec compares. */
const FULL_SHA = /^[0-9a-f]{40}$/

/** What Amplify reports for a job that is over and did not succeed. */
const FAILED_JOB_STATUSES = [
	'CANCELLED',
	'FAILED',
]

/** The blueprint of one commit on the stage's Amplify app ({@link deployAmplifyApp}). */
export async function deployBlueprintCommand(
	context: CommandContext,
	stage: Stage,
	sha: string,
): Promise<void> {
	const blueprint = required(context.declaration.blueprint, 'blueprint')

	await deployAmplifyApp(context, stage, {
		command: 'deploy-blueprint',
		piece: blueprintPiece(blueprint),
		sha,
	})
}

/** One of `pages`, by its key, on the stage's Amplify app ({@link deployAmplifyApp}). */
export async function deployPageCommand(
	context: CommandContext,
	stage: Stage,
	options: {
		page: string
		sha: string
	},
): Promise<void> {
	const pages = amplifyPieces(context.declaration).filter(
		({ page }) => page !== undefined,
	)
	const piece = pages.find(({ page }) => page === options.page)

	if (!piece) {
		throw new Error(
			pages.length === 0
				? `--page ${options.page}: infra/infra.ts has no page on (pages)`
				: `--page ${options.page}: expected one of ${pages.map(({ page }) => page).join(', ')} (pages in infra/infra.ts that are on)`,
		)
	}

	await deployAmplifyApp(context, stage, {
		command: `deploy-page ${options.page}`,
		piece,
		sha: options.sha,
	})
}

/**
 * One commit of a Next.js app on the stage's Amplify app. Amplify builds
 * SSR apps itself — it "does not support manual deploys for server-side
 * rendered (SSR) apps" — so the deploy is a build the pipeline starts:
 *
 * 1. the branch's commit variable set to the commit, beside its other
 *    variables (from a file: they hold the secrets);
 * 2. a `RELEASE` job started. Amplify clones the branch's head; the build
 *    spec checks the commit out and fails when `HEAD` is not it;
 * 3. the job followed until it succeeds, fails or the wait runs out.
 *
 * A rollback is the same command with the previous commit.
 */
async function deployAmplifyApp(
	context: CommandContext,
	stage: Stage,
	options: {
		command: string
		piece: AmplifyPiece
		sha: string
	},
): Promise<void> {
	const { piece, sha } = options
	const { label } = piece

	if (!FULL_SHA.test(sha)) {
		throw new Error(
			`--sha ${sha}: expected a full 40-character commit sha — the build checks out exactly this commit`,
		)
	}

	const outputs = await context.engine.outputs(stage)
	const served =
		piece.page === undefined
			? {
					appId: required(outputs.blueprintAppId, 'blueprintAppId'),
					branch: required(outputs.blueprintBranch, 'blueprintBranch'),
				}
			: required(outputs.pages?.[piece.page], piece.where)
	const { appId, branch } = served
	const variables = JSON.parse(
		await context.shell.run(
			amplifyBranchVariables({
				appId,
				branch,
			}),
			{
				capture: true,
			},
		),
	) as Record<string, string> | null
	const directory = await mkdtemp(join(tmpdir(), `turystack-infra-${label}-`))
	const input = join(directory, 'branch.json')

	try {
		await writeFile(
			input,
			JSON.stringify({
				appId,
				branchName: branch,
				enableAutoBuild: false,
				environmentVariables: {
					...(variables ?? {}),
					[piece.commitVariable]: sha,
				},
			}),
			{
				mode: 0o600,
			},
		)
		await context.shell.run(updateAmplifyBranch(input), {
			capture: true,
		})
	} finally {
		await rm(directory, {
			force: true,
			recursive: true,
		})
	}

	const jobId = (
		await context.shell.run(
			startAmplifyJob({
				appId,
				branch,
				command: options.command,
				sha,
			}),
			{
				capture: true,
			},
		)
	).trim()

	context.log(
		`${label}: Amplify job ${jobId} of ${appId}/${branch} builds ${sha}`,
	)

	const job = {
		appId,
		branch,
		jobId,
	}
	const attempts =
		(BLUEPRINT_BUILD_TIMEOUT_MINUTES * 60_000) / BLUEPRINT_POLL_MILLISECONDS
	let unanswered = 0

	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		await context.sleep(BLUEPRINT_POLL_MILLISECONDS)

		const status = await context.shell
			.run(amplifyJobStatus(job), {
				capture: true,
			})
			.then((value) => value.trim())
			.catch(() => undefined)

		// One unanswered question is a blip; three in a row, a job nobody follows.
		if (status === undefined) {
			unanswered += 1

			if (unanswered < BLUEPRINT_STATUS_ATTEMPTS) {
				continue
			}

			await stopAmplifyBuild(context, label, job)
			throw new Error(
				`${label}: Amplify did not answer for job ${jobId} of ${appId}/${branch} ${BLUEPRINT_STATUS_ATTEMPTS} times in a row — the job was stopped`,
			)
		}

		unanswered = 0

		if (status === 'SUCCEED') {
			context.log(`${label}: job ${jobId} succeeded`)

			return
		}

		if (FAILED_JOB_STATUSES.includes(status)) {
			throw new Error(
				`${label}: Amplify job ${jobId} of ${appId}/${branch} ended ${status} — see its log in the Amplify console`,
			)
		}
	}

	// A build left running would ship a commit no record names.
	await stopAmplifyBuild(context, label, job)
	throw new Error(
		`${label}: Amplify job ${jobId} of ${appId}/${branch} did not finish in ${BLUEPRINT_BUILD_TIMEOUT_MINUTES} minutes — the job was stopped`,
	)
}

/** How many unanswered status questions in a row end the wait. */
const BLUEPRINT_STATUS_ATTEMPTS = 3

/** Stops a job the deploy gave up on; a job already over refuses, which is fine. */
async function stopAmplifyBuild(
	context: CommandContext,
	label: string,
	job: {
		appId: string
		branch: string
		jobId: string
	},
): Promise<void> {
	await context.shell
		.run(stopAmplifyJob(job), {
			capture: true,
		})
		.catch(() => {
			context.log(
				`${label}: could not stop job ${job.jobId} — stop it in the Amplify console`,
			)
		})
}

/** The names of the Amplify apps the region has. */
async function existingAmplifyApps(
	declaration: InfraDeclaration,
	shell: Shell,
): Promise<string[]> {
	return (
		await shell.run(amplifyAppNames(declaration.region), {
			capture: true,
		})
	)
		.split(/\s+/)
		.filter(Boolean)
}

/**
 * The stages whose Amplify app an earlier `bootstrap` made of a blueprint
 * that is now off. They stay: the apps are protected, and each stage's role
 * needs its grant for `up` to remove the branch and the domain.
 */
export async function keptBlueprintStages(
	declaration: InfraDeclaration,
	shell: Shell,
): Promise<Stage[]> {
	const { blueprint } = declaration

	return blueprint
		? keptStages(declaration, blueprintPiece(blueprint), shell)
		: []
}

/** {@link keptBlueprintStages} of each page that is off, by its key; one with no app is left out. */
export async function keptPageStages(
	declaration: InfraDeclaration,
	shell: Shell,
): Promise<Record<string, Stage[]>> {
	const kept: Record<string, Stage[]> = {}

	for (const piece of amplifyPieces(declaration)) {
		const stages =
			piece.page === undefined
				? []
				: await keptStages(declaration, piece, shell)

		if (piece.page !== undefined && stages.length > 0) {
			kept[piece.page] = stages
		}
	}

	return kept
}

/** The stages that already have the app of a piece that is off. */
async function keptStages(
	declaration: InfraDeclaration,
	{ declared }: AmplifyPiece,
	shell: Shell,
): Promise<Stage[]> {
	if (isEnabled(declared)) {
		return []
	}

	const existing = await existingAmplifyApps(declaration, shell)

	return declaredStages(declaration).filter((stage) =>
		existing.includes(resourceName(stage, declaration.project, declared.app)),
	)
}

/**
 * The GitHub token `bootstrap` creates the project's Amplify apps with,
 * from `githubAccessTokenParameter`. Undefined when the parameter is gone
 * and every app already exists — the token is only sent on creation. Fails
 * with the steps to take when an app is still to be created and there is
 * no token.
 */
export async function blueprintAccessToken(
	declaration: InfraDeclaration,
	shell: Shell,
): Promise<string | undefined> {
	const pieces = amplifyPieces(declaration)

	if (pieces.length === 0) {
		return undefined
	}

	const parameter = githubAccessTokenParameter(declaration.project)
	// `get-parameters` answers a missing name with None instead of failing,
	// so any other failure — no access, no network — stops bootstrap.
	const token = (
		await shell.run(readSecureParameter(parameter, declaration.region), {
			capture: true,
		})
	).trim()

	if (token !== '' && token !== 'None') {
		return token
	}

	const existing = await existingAmplifyApps(declaration, shell)
	const missing = pieces
		.map((piece) => ({
			names: declaredStages(declaration)
				.map((stage) =>
					resourceName(stage, declaration.project, piece.declared.app),
				)
				.filter((name) => !existing.includes(name)),
			piece,
		}))
		.filter(({ names }) => names.length > 0)

	if (missing.length === 0) {
		return undefined
	}

	throw new Error(
		[
			...missing.map(
				({ names, piece }) =>
					`${names.join(', ')}: ${ownerOf(piece)} Amplify app is created connected to GitHub, which takes a personal access token once.`,
			),
			`  1. Install the Amplify GitHub App on the repository's GitHub account: ${amplifyGitHubAppInstallUrl(declaration.region)}`,
			'  2. Allow deploy keys on the repository (an organization has them off: Settings, Member privileges, Deploy keys) and keep them on.',
			'  3. Create a GitHub personal access token (classic) with the admin:repo_hook scope, and repo when the repository is private.',
			`  4. aws ssm put-parameter --region ${declaration.region} --type SecureString --name ${parameter} --value '<token>'`,
			'  5. Run bootstrap again. Amplify does not store the token: once the apps exist, delete the parameter and the token.',
		].join('\n'),
	)
}

/**
 * Stops `bootstrap` when the account may not use the project's region, before
 * anything is created: an account opened with AWS's new sign-up works in the
 * region chosen there and refuses the others. A domain's sites also need
 * `us-east-1`, where CloudFront reads their certificates.
 */
export async function checkRegions(
	declaration: InfraDeclaration,
	shell: Shell,
): Promise<void> {
	const { region } = declaration
	const reads = [
		{
			command: regionRead(region),
			hint: `Could not read ${region}; AWS's answer is above. If it denies the region, a new account may work in one only: set region in infra/infra.ts to the account's own, or have ${region} allowed, then run bootstrap again.`,
		},
		...(declaration.domain
			? [
					{
						command: certificatesRead(),
						hint: "Could not read ACM in us-east-1; AWS's answer is above. CloudFront reads the certificates of every site there, whatever the project's region: if the region is denied, have it allowed, then run bootstrap again.",
					},
				]
			: []),
	]

	for (const { command, hint } of reads) {
		try {
			await shell.run(command, {
				capture: true,
			})
		} catch (error) {
			throw new Error(
				`${hint}\n  ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}
}

/**
 * Stops `bootstrap` while a receipt rule set other than the project's
 * `<project>-test-inbox` is active in the region: SES keeps one active per
 * account and region, and activating the test inbox's would silently stop
 * the other one receiving. Only with `email()` and a domain — the test
 * inbox exists only then. The project's own set, active from an earlier
 * run, passes.
 */
export async function checkActiveReceiptRuleSet(
	declaration: InfraDeclaration,
	shell: Shell,
): Promise<void> {
	if (!declaration.email || !declaration.domain) {
		return
	}

	const own = testInboxRuleSetName(declaration.project)
	// Any failure to read it — no access, no network — stops bootstrap
	// rather than taking the region for free.
	const active = (
		await shell.run(activeReceiptRuleSet(declaration.region), {
			capture: true,
		})
	).trim()

	if (active === '' || active === 'None' || active === own) {
		return
	}

	throw new Error(
		[
			`SES receipt rule set ${active} is active in ${declaration.region}: SES keeps one active per account and region, and bootstrap would replace it with ${own}, stopping the mail ${active} receives.`,
			`  - If nothing needs ${active} any more: aws ses set-active-receipt-rule-set --region ${declaration.region} (no name deactivates it), then run bootstrap again.`,
			`  - If another project or service still receives with it: deploy this project to another region (region in infra/infra.ts), or leave email() out until it can.`,
		].join('\n'),
	)
}

/** Whether the repository already holds an image under `tag`. */
function isImageStored(
	context: CommandContext,
	repository: string,
	tag: string,
): Promise<boolean> {
	return context.shell
		.run(
			[
				'aws',
				'ecr',
				'describe-images',
				'--region',
				context.declaration.region,
				'--repository-name',
				repository,
				'--image-ids',
				`imageTag=${tag}`,
				'--query',
				'imageDetails[0].imageTags[0]',
				'--output',
				'text',
			],
			{
				capture: true,
			},
		)
		.then(
			(text) => text.trim() === tag,
			() => false,
		)
}

/**
 * The API's image of a commit, built once and pushed to the project's
 * repository under the commit's sha. Its Dockerfile is the library's. The
 * repository's tags are immutable, so a run repeated on a commit whose image
 * is already there keeps it.
 */
export async function imageCommand(
	context: CommandContext,
	options: {
		root: string
		sha: string
	},
): Promise<string> {
	const api = required(context.declaration.api, 'api')
	const names = await shared(context)
	const registry = `${await account(context)}.dkr.ecr.${context.declaration.region}.amazonaws.com`
	const uri = imageUri({
		account: registry.split('.')[0] ?? '',
		region: context.declaration.region,
		repository: names.imageRepository,
		tag: options.sha,
	})
	const directory = await mkdtemp(join(tmpdir(), 'turystack-infra-image-'))
	const dockerfile = join(directory, 'Dockerfile')

	await writeFile(
		dockerfile,
		apiDockerfile({
			app: api.app,
			deregistrationDelaySeconds: DEREGISTRATION_DELAY_SECONDS,
			node: '24',
			port: api.port,
		}),
	)
	// BuildKit reads `<Dockerfile>.dockerignore` beside the Dockerfile.
	await writeFile(`${dockerfile}.dockerignore`, DOCKER_IGNORE)

	const password = await context.shell.run(
		[
			'aws',
			'ecr',
			'get-login-password',
			'--region',
			context.declaration.region,
		],
		{
			capture: true,
		},
	)

	await context.shell.run(
		[
			'docker',
			'login',
			'--username',
			'AWS',
			'--password-stdin',
			registry,
		],
		{
			input: password,
		},
	)
	// For the host (Graviton), arm64 — built on an arm64 runner; else the
	// runner's own platform, as before.
	const platform =
		apiArchitecture(context.declaration) === 'arm64'
			? [
					'--platform',
					'linux/arm64',
				]
			: []

	if (await isImageStored(context, names.imageRepository, options.sha)) {
		context.log(`${uri}: already in the repository`)
	} else {
		await context.shell.run([
			'docker',
			'build',
			...platform,
			'--file',
			dockerfile,
			'--tag',
			uri,
			options.root,
		])
		await context.shell.run([
			'docker',
			'push',
			uri,
		])
	}

	const database = context.declaration.database

	if (
		database &&
		declaredStages(context.declaration).some(
			(stage) => databaseRuntime(context.declaration, stage) === 'host',
		)
	) {
		await hostPostgresImage(context, {
			database,
			directory,
			repository: names.imageRepository,
			uri: imageUri({
				account: registry.split('.')[0] ?? '',
				region: context.declaration.region,
				repository: names.imageRepository,
				tag: hostPostgresImageTag(database.engineVersion),
			}),
		})
	}

	return uri
}

/**
 * The host's Postgres image — the official image plus pgBackRest — built and
 * pushed once per Dockerfile: its tag carries the Dockerfile's hash and the
 * repository's tags are immutable, so an image already there is kept.
 */
async function hostPostgresImage(
	context: CommandContext,
	options: {
		database: PostgresDeclaration
		directory: string
		repository: string
		uri: string
	},
): Promise<void> {
	const tag = hostPostgresImageTag(options.database.engineVersion)

	if (await isImageStored(context, options.repository, tag)) {
		context.log(`${options.uri}: already in the repository`)

		return
	}

	const dockerfile = join(options.directory, 'Dockerfile.postgres')

	await writeFile(
		dockerfile,
		hostPostgresDockerfile(options.database.engineVersion),
	)
	await context.shell.run([
		'docker',
		'build',
		'--platform',
		'linux/arm64',
		'--file',
		dockerfile,
		'--tag',
		options.uri,
		options.directory,
	])
	await context.shell.run([
		'docker',
		'push',
		options.uri,
	])
}

async function readRecord(
	context: CommandContext,
	stage: Stage,
): Promise<DeploymentRecord | undefined> {
	const names = await shared(context)
	const text = await context.shell
		.run(
			copyToS3(`s3://${names.artifactsBucket}/${deploymentsKey(stage)}`, '-'),
			{
				capture: true,
			},
		)
		.catch(() => undefined)

	return text ? (JSON.parse(text) as DeploymentRecord) : undefined
}

/**
 * Appends the commit to the stage's deployments, after every deploy job
 * passed — or, after a rollback, drops the deploys that were rolled back.
 */
export async function recordCommand(
	context: CommandContext,
	stage: Stage,
	sha: string,
	at: string,
	options: {
		/** A rollback to `sha`: the deploys after it leave the record. */
		rollback?: boolean
	} = {},
): Promise<void> {
	const names = await shared(context)
	const stored = await readRecord(context, stage)
	const record = options.rollback
		? rollBackDeployment(stored, sha)
		: recordDeployment(
				stored,
				sha,
				at,
				apiRuntime(context.declaration, stage) === 'serverless',
			)
	const directory = await mkdtemp(join(tmpdir(), 'turystack-infra-'))
	const file = join(directory, `${stage}.json`)

	await writeFile(file, `${JSON.stringify(record, null, 2)}\n`)
	await context.shell.run(
		copyToS3(file, `s3://${names.artifactsBucket}/${deploymentsKey(stage)}`),
	)
}

/** The commit a rollback redeploys: the one before the stage's current. */
export async function previousCommand(
	context: CommandContext,
	stage: Stage,
): Promise<string> {
	const record = await readRecord(context, stage)
	const previous = previousDeployment(record)

	if (!previous) {
		throw new Error(
			`${stage} has no deploy before the current one — nothing to roll back to`,
		)
	}

	const hadFunctions = (sha: string | undefined) =>
		record?.deployments.filter((deployment) => deployment.sha === sha).at(-1)
			?.apiFunctions === true

	if (
		hadFunctions(previous) !== hadFunctions(record?.deployments.at(-1)?.sha)
	) {
		throw new Error(
			`${stage} changed the API's runtime after ${previous}: a rollback moves code, not what it runs on — fix forward`,
		)
	}

	return previous
}

/** The commit the stage runs now: what a rollback leaves. */
export async function currentCommand(
	context: CommandContext,
	stage: Stage,
): Promise<string> {
	return (await readRecord(context, stage))?.deployments.at(-1)?.sha ?? ''
}

/** `/config.json` of a site, as the infra writes it for the stage. */
export async function configJsonCommand(
	context: CommandContext,
	stage: Stage,
	options: {
		app: string
		out?: string
	},
): Promise<string> {
	const declared = required(
		Object.values(context.declaration.sites).find(
			(site) => site.app === options.app,
		),
		`sites → ${options.app}`,
	)

	const outputs = await context.engine.outputs(stage)
	const parameter = async (key: string): Promise<string> =>
		(
			await context.shell.run(
				[
					'aws',
					'ssm',
					'get-parameter',
					'--name',
					parameterName(stage, context.declaration.project, key),
					'--with-decryption',
					'--query',
					'Parameter.Value',
					'--output',
					'text',
				],
				{
					capture: true,
				},
			)
		).trim()
	const socialEnvironment: Record<string, string> = {}
	const publicKeys: Record<string, string> = {}

	if (declared.signIn) {
		for (const key of socialProviderKeys(context.declaration.secrets)) {
			socialEnvironment[key] = await parameter(key)
		}
	}

	const declaredKeys = Object.entries(declared.publicKeys)
	const { project } = context.declaration
	const stored =
		declaredKeys.length > 0
			? await parametersThatExist(
					context.shell,
					declaredKeys.map(([, key]) => parameterName(stage, project, key)),
				)
			: new Set<string>()

	for (const [field, key] of declaredKeys) {
		if (stored.has(parameterName(stage, project, key))) {
			publicKeys[field] = await parameter(key)
		}
	}

	const text = renderSiteConfig(
		{
			apiBaseUrl: required(outputs.apiUrl, 'apiUrl'),
			origins: Object.fromEntries(
				Object.entries(outputs.sites ?? {}).map(([app, site]) => [
					app,
					site.url,
				]),
			),
			socialProviders: declared.signIn
				? socialProvidersOf(socialEnvironment)
				: undefined,
			stage,
		},
		publicKeys,
	)

	if (options.out) {
		await writeFile(
			options.out.endsWith('.json')
				? options.out
				: join(options.out, SITE_CONFIG_FILE),
			text,
		)
	}

	return text
}

/**
 * Values of the stage from SSM into a job's environment (`GITHUB_ENV`),
 * secrets masked in the log first: what E2E Smoke and the Test Sweeper read.
 * Only catalogued names.
 */
export async function envCommand(
	context: CommandContext,
	stage: Stage,
	options: {
		githubEnv: string
		keys: readonly string[]
	},
): Promise<string[]> {
	const lines: string[] = []

	for (const key of options.keys) {
		if (!isCatalogued(key)) {
			throw new Error(
				`${key} is not in the catalogue of @turystack/nestjs-config/env`,
			)
		}

		const value = (
			await context.shell.run(
				[
					'aws',
					'ssm',
					'get-parameter',
					'--name',
					parameterName(stage, context.declaration.project, key),
					'--with-decryption',
					'--query',
					'Parameter.Value',
					'--output',
					'text',
				],
				{
					capture: true,
				},
			)
		).trim()

		const secret = Object.hasOwn(ENV, key) && ENV[key as EnvName].secret

		if (secret) {
			context.log(`::add-mask::${value}`)
		}

		lines.push(`${key}=${value}`)
	}

	await appendFile(options.githubEnv, `${lines.join('\n')}\n`)

	return lines.map((line) => line.split('=')[0] ?? '')
}

/**
 * `discord`: the addresses the infra's own Lambdas post to, from the job's
 * environment into SSM. One that is not in the environment is told in the log
 * and left as SSM has it. No value reaches an argument or the log.
 */
export async function discordCommand(
	context: CommandContext,
	stage: Stage,
	environment: Record<string, string | undefined>,
): Promise<string[]> {
	const { budget, project, region } = context.declaration
	const parameters: [
		string,
		string,
	][] = [
		[
			ALERTS_WEBHOOK_PARAMETER,
			parameterName(stage, project, ALERTS_WEBHOOK_PARAMETER),
		],
	]

	if (budget) {
		parameters.push([
			BUDGET_WEBHOOK_PARAMETER,
			budgetWebhookParameter(project),
		])
	}

	const written: string[] = []

	for (const [key, name] of parameters) {
		const value = environment[key]?.trim()

		if (!value) {
			context.log(
				`${key} is not in the environment: ${name} stays as it is in SSM`,
			)
			continue
		}

		const directory = await mkdtemp(join(tmpdir(), 'turystack-infra-discord-'))
		const input = join(directory, 'parameter.json')

		try {
			await writeFile(
				input,
				JSON.stringify({
					Name: name,
					Overwrite: true,
					Type: 'SecureString',
					Value: value,
				}),
				{
					mode: 0o600,
				},
			)
			await context.shell.run(putParameter(input, region), {
				capture: true,
			})
		} finally {
			await rm(directory, {
				force: true,
				recursive: true,
			})
		}

		context.log(`${name} written`)
		written.push(name)
	}

	return written
}

/** A store version: `<major>.<minor>.<patch>`, what both stores accept. */
const MOBILE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/

/** A build number: the run number of the workflow that built it. */
const MOBILE_BUILD = /^[0-9]+$/

/**
 * `mobile upload`: a native app's release build into the mobile artifacts
 * bucket, under `<stage>/<platform>/<version>+<build>/` — the version from
 * the app's `package.json`, the build the run's number, the same pair the
 * stores receive. Every file of `from` is written once (`If-None-Match`):
 * a second build with that version and number fails instead of replacing
 * the first. Returns the keys written.
 */
export async function mobileUploadCommand(
	context: CommandContext,
	stage: Stage,
	options: {
		app: string
		build: string
		from: string
		platform: MobilePlatform
		/** The repository root, where `apps/<app>/package.json` is read. */
		root: string
	},
): Promise<string[]> {
	if (!MOBILE_BUILD.test(options.build)) {
		throw new Error(
			`--build ${options.build}: expected the run's number (digits only)`,
		)
	}

	const manifest = join(options.root, 'apps', options.app, 'package.json')
	const text = await readFile(manifest, 'utf8').catch(() => undefined)

	if (text === undefined) {
		throw new Error(
			`apps/${options.app}/package.json: missing — a native app's version is read from it`,
		)
	}

	const version = (
		JSON.parse(text) as {
			version?: unknown
		}
	).version

	if (typeof version !== 'string' || !MOBILE_VERSION.test(version)) {
		throw new Error(
			`apps/${options.app}/package.json: version ${JSON.stringify(version)} — expected <major>.<minor>.<patch>, the version both stores show`,
		)
	}

	const entries = await readdir(options.from, {
		withFileTypes: true,
	}).catch(() => [])
	const files = entries
		.filter((entry) => entry.isFile())
		.map((entry) => entry.name)
		.sort()

	if (files.length === 0) {
		throw new Error(
			`${options.from}: no file to store — the release build writes its .ipa or .aab there`,
		)
	}

	const names = await shared(context)
	const prefix = mobileArtifactPrefix(
		stage,
		options.platform,
		version,
		options.build,
	)
	const keys: string[] = []

	for (const file of files) {
		const key = `${prefix}${file}`

		await context.shell.run(
			putObjectOnce({
				body: join(options.from, file),
				bucket: names.mobileArtifactsBucket,
				key,
			}),
		)
		context.log(`stored s3://${names.mobileArtifactsBucket}/${key}`)
		keys.push(key)
	}

	return keys
}

/** The fields of a signing secret, by platform: README, "Signing a native app". */
export const MOBILE_SIGNING_FIELDS = {
	android: [
		'keyAlias',
		'keyPassword',
		'keystore',
		'keystorePassword',
	],
	ios: [
		'certificate',
		'certificatePassword',
		'provisioningProfiles',
	],
} as const satisfies Record<MobilePlatform, readonly string[]>

/**
 * Where Xcode 16 and later read the provisioning profiles, under the
 * runner's home.
 */
export const PROVISIONING_PROFILES_DIRECTORY =
	'Library/Developer/Xcode/UserData/Provisioning Profiles'

/** The secret's JSON, every field of the platform present and non-empty. */
function signingFields(
	text: string,
	secret: string,
	platform: MobilePlatform,
): Record<string, unknown> {
	let fields: Record<string, unknown>

	try {
		fields = JSON.parse(text) as Record<string, unknown>
	} catch {
		throw new Error(
			`${secret}: not a JSON object — README, "Signing a native app"`,
		)
	}

	const missing = MOBILE_SIGNING_FIELDS[platform].filter((field) => {
		const value = fields[field]

		if (field === 'provisioningProfiles') {
			return (
				!Array.isArray(value) ||
				value.length === 0 ||
				value.some((profile) => typeof profile !== 'string' || !profile)
			)
		}

		return typeof value !== 'string' || !value
	})

	if (missing.length > 0) {
		throw new Error(
			`${secret}: missing ${missing.join(', ')} — README, "Signing a native app"`,
		)
	}

	return fields
}

/**
 * `mobile signing`: what the release build of a native app signs with,
 * read from the stage's secret (`mobileSigningSecretName`) by the deploy
 * role, every secret value masked before anything else prints.
 *
 * - **android:** the keystore written to `directory`, and its path,
 *   passwords and alias handed to the job as `ANDROID_SIGNING_*`.
 * - **ios:** a keychain of the run, in `directory`, holding the
 *   certificate, first in the search list; each provisioning profile where
 *   Xcode reads them; the keychain's path handed to the job as
 *   `IOS_SIGNING_KEYCHAIN`.
 *
 * A GitHub-hosted runner is thrown away after the job, and the files with
 * it. Returns the names handed to the job.
 */
export async function mobileSigningCommand(
	context: CommandContext,
	stage: Stage,
	options: {
		app: string
		/** A directory of the run, never the repository: `RUNNER_TEMP`. */
		directory: string
		githubEnv: string
		/** The runner's home, under which Xcode reads the profiles. */
		home: string
		platform: MobilePlatform
	},
): Promise<string[]> {
	const secret = mobileSigningSecretName(
		stage,
		context.declaration.project,
		options.app,
	)
	const text = await context.shell.run(
		[
			'aws',
			'secretsmanager',
			'get-secret-value',
			'--secret-id',
			secret,
			'--query',
			'SecretString',
			'--output',
			'text',
		],
		{
			capture: true,
		},
	)
	const fields = signingFields(text.trim(), secret, options.platform)
	const value = (field: string) => String(fields[field])

	if (options.platform === 'android') {
		for (const field of [
			'keyPassword',
			'keystorePassword',
		]) {
			context.log(`::add-mask::${value(field)}`)
		}

		const keystore = join(options.directory, `${options.app}.keystore`)

		await writeFile(keystore, Buffer.from(value('keystore'), 'base64'))

		const lines = [
			`ANDROID_SIGNING_KEYSTORE_FILE=${keystore}`,
			`ANDROID_SIGNING_KEYSTORE_PASSWORD=${value('keystorePassword')}`,
			`ANDROID_SIGNING_KEY_ALIAS=${value('keyAlias')}`,
			`ANDROID_SIGNING_KEY_PASSWORD=${value('keyPassword')}`,
		]

		await appendFile(options.githubEnv, `${lines.join('\n')}\n`)

		return lines.map((line) => line.split('=')[0] ?? '')
	}

	const keychainPassword = randomBytes(32).toString('hex')

	for (const secretValue of [
		value('certificatePassword'),
		keychainPassword,
	]) {
		context.log(`::add-mask::${secretValue}`)
	}

	const keychain = join(options.directory, `${options.app}-signing.keychain-db`)
	const certificate = join(options.directory, `${options.app}-signing.p12`)

	await writeFile(certificate, Buffer.from(value('certificate'), 'base64'))

	const security = (...args: string[]) =>
		context.shell.run(
			[
				'security',
				...args,
			],
			{
				capture: true,
			},
		)

	await security('create-keychain', '-p', keychainPassword, keychain)
	// Locked again after six hours, never on sleep: longer than any job.
	await security('set-keychain-settings', '-lut', '21600', keychain)
	await security('unlock-keychain', '-p', keychainPassword, keychain)
	await security(
		'import',
		certificate,
		'-P',
		value('certificatePassword'),
		'-A',
		'-t',
		'cert',
		'-f',
		'pkcs12',
		'-k',
		keychain,
	)
	// codesign reads the key without a prompt nobody would answer.
	await security(
		'set-key-partition-list',
		'-S',
		'apple-tool:,apple:',
		'-s',
		'-k',
		keychainPassword,
		keychain,
	)

	const searchList = (await security('list-keychains', '-d', 'user'))
		.split('\n')
		.map((line) => line.trim().replace(/^"|"$/g, ''))
		.filter((path) => path && path !== keychain)

	await security('list-keychains', '-d', 'user', '-s', keychain, ...searchList)

	const profiles = join(options.home, PROVISIONING_PROFILES_DIRECTORY)
	const provisioningProfiles = fields.provisioningProfiles as string[]

	await mkdir(profiles, {
		recursive: true,
	})

	for (const [index, profile] of provisioningProfiles.entries()) {
		await writeFile(
			join(profiles, `${options.app}-${index + 1}.mobileprovision`),
			Buffer.from(profile, 'base64'),
		)
	}

	await appendFile(options.githubEnv, `IOS_SIGNING_KEYCHAIN=${keychain}\n`)

	return [
		'IOS_SIGNING_KEYCHAIN',
	]
}

/** What a publishing stage sends its native build to: dev the testers, prd the review. */
export const MOBILE_PUBLISH_TARGETS: Readonly<
	Partial<Record<Stage, Record<MobilePlatform, string>>>
> = {
	dev: {
		android: 'the Play internal track',
		ios: 'TestFlight',
	},
	prd: {
		android: 'a draft release on the Play production track',
		ios: 'App Store review',
	},
}

/** The release file each platform's build writes, and the store takes. */
const RELEASE_FILE: Record<MobilePlatform, string> = {
	android: '.aab',
	ios: '.ipa',
}

/** A bundle id or application id: reverse DNS, each part a letter first. */
const APP_IDENTIFIER = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*)+$/

/** fastlane's options that keep a store's listing as the people left it. */
const SKIP_PLAY_LISTING = [
	'--skip_upload_metadata',
	'true',
	'--skip_upload_changelogs',
	'true',
	'--skip_upload_images',
	'true',
	'--skip_upload_screenshots',
	'true',
]

/**
 * `mobile publish`: a stage's native build to the store, with fastlane —
 * `dev` to the testers (`pilot upload` to TestFlight; `supply` to the Play
 * internal track, completed), `prd` to the review (`deliver
 * --submit_for_review`, released by a person once approved; `supply` to a
 * draft release on the production track, which a person sends for review
 * from the Play Console). `stg` publishes nothing.
 *
 * The store credentials are read from the stage's SSM
 * (`mobileStoreParameterName`), every secret line masked before anything
 * prints, and written to `directory` for fastlane; the store's listing —
 * metadata, screenshots, changelogs — is never touched. Returns the
 * fastlane command it ran.
 */
export async function mobilePublishCommand(
	context: CommandContext,
	stage: Stage,
	options: {
		app: string
		/** A directory of the run, never the repository: `RUNNER_TEMP`. */
		directory: string
		/** Where `build:release` left the `.ipa` or the `.aab`. */
		from: string
		/** The bundle id or application id of the stage's build. */
		identifier: string
		platform: MobilePlatform
	},
): Promise<string[]> {
	const targets = MOBILE_PUBLISH_TARGETS[stage]

	if (!targets) {
		throw new Error(
			`--stage ${stage}: its build is stored, never published — dev goes to the testers, prd to the review`,
		)
	}

	if (!APP_IDENTIFIER.test(options.identifier)) {
		throw new Error(
			`--identifier ${options.identifier}: expected a reverse-DNS id (com.acme.customer)`,
		)
	}

	const extension = RELEASE_FILE[options.platform]
	const releases = (
		await readdir(options.from, {
			withFileTypes: true,
		}).catch(() => [])
	)
		.filter((entry) => entry.isFile() && entry.name.endsWith(extension))
		.map((entry) => join(options.from, entry.name))

	if (releases.length !== 1) {
		throw new Error(
			`${options.from}: expected one ${extension}, found ${releases.length} — the store takes the one build:release wrote`,
		)
	}

	const release = releases[0] ?? ''
	const parameter = async (key: string) =>
		(
			await context.shell.run(
				[
					'aws',
					'ssm',
					'get-parameter',
					'--name',
					mobileStoreParameterName(stage, context.declaration.project, key),
					'--with-decryption',
					'--query',
					'Parameter.Value',
					'--output',
					'text',
				],
				{
					capture: true,
				},
			)
		).trim()
	const mask = (text: string) => {
		for (const line of text.split('\n')) {
			if (line.trim()) {
				context.log(`::add-mask::${line.trim()}`)
			}
		}
	}
	const testers = stage === 'dev'
	let command: string[]

	if (options.platform === 'ios') {
		const encoded = await parameter(
			MOBILE_STORE_PARAMETER_KEYS.appStoreConnectKey,
		)

		mask(encoded)

		const key = Buffer.from(encoded, 'base64').toString('utf8')

		mask(key)

		const keyFile = join(
			options.directory,
			`${options.app}-app-store-connect.json`,
		)

		await writeFile(
			keyFile,
			JSON.stringify({
				in_house: false,
				issuer_id: await parameter(
					MOBILE_STORE_PARAMETER_KEYS.appStoreConnectIssuerId,
				),
				key,
				key_id: await parameter(
					MOBILE_STORE_PARAMETER_KEYS.appStoreConnectKeyId,
				),
			}),
			{
				mode: 0o600,
			},
		)
		command = testers
			? [
					'fastlane',
					'pilot',
					'upload',
					'--api_key_path',
					keyFile,
					'--app_identifier',
					options.identifier,
					'--ipa',
					release,
					'--skip_waiting_for_build_processing',
					'true',
				]
			: [
					'fastlane',
					'deliver',
					'--api_key_path',
					keyFile,
					'--app_identifier',
					options.identifier,
					'--ipa',
					release,
					'--submit_for_review',
					'true',
					'--automatic_release',
					'false',
					'--skip_metadata',
					'true',
					'--skip_screenshots',
					'true',
					'--force',
					'true',
				]
	} else {
		const encoded = await parameter(
			MOBILE_STORE_PARAMETER_KEYS.googlePlayServiceAccount,
		)

		mask(encoded)

		const account = Buffer.from(encoded, 'base64').toString('utf8')
		let fields: Record<string, unknown>

		try {
			fields = JSON.parse(account) as Record<string, unknown>
		} catch {
			throw new Error(
				`${mobileStoreParameterName(stage, context.declaration.project, MOBILE_STORE_PARAMETER_KEYS.googlePlayServiceAccount)}: not a base64 service account JSON — README, "Publishing a native app"`,
			)
		}

		for (const field of [
			'private_key',
			'private_key_id',
		]) {
			if (typeof fields[field] === 'string') {
				mask(fields[field])
			}
		}

		const keyFile = join(options.directory, `${options.app}-google-play.json`)

		await writeFile(keyFile, account, {
			mode: 0o600,
		})
		command = [
			'fastlane',
			'supply',
			'--json_key',
			keyFile,
			'--package_name',
			options.identifier,
			'--aab',
			release,
			'--track',
			testers ? 'internal' : 'production',
			'--release_status',
			testers ? 'completed' : 'draft',
			...SKIP_PLAY_LISTING,
		]
	}

	await context.shell.run(command)
	context.log(`${options.app}: sent to ${targets[options.platform]}`)

	return command
}
