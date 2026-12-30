import type { Stage } from '@turystack/nestjs-config/env'

import type { Shell } from './commands.js'
import { parameterName, STAGE_TAG } from './names.js'
import { SITE_CONFIG_FILE } from './site-config.js'

/**
 * The AWS CLI calls the deploy commands make, as argument lists. They are
 * built here, apart from running them, so what a deploy does is read and
 * tested without an AWS account; the GitHub runner has the AWS CLI.
 */
export type Command = readonly string[]

/** What `aws ecs describe-task-definition` returns under `taskDefinition`. */
export type DescribedTaskDefinition = {
	containerDefinitions: ({
		image: string
		name: string
	} & Record<string, unknown>)[]
	family: string
} & Record<string, unknown>

/** Fields ECS returns but refuses on registration. */
const READ_ONLY_FIELDS = [
	'compatibilities',
	'deregisteredAt',
	'registeredAt',
	'registeredBy',
	'requiresAttributes',
	'revision',
	'status',
	'taskDefinitionArn',
]

/**
 * The input of `register-task-definition` for the same definition with the
 * API container on another image — what a deploy and a rollback register.
 * Everything else (environment, secrets, size) is the latest revision's,
 * which `turystack-infra up` registered.
 */
export function taskDefinitionWithImage(
	described: DescribedTaskDefinition,
	image: string,
	stage: Stage,
): Record<string, unknown> {
	const input: Record<string, unknown> = {
		...described,
	}

	for (const field of READ_ONLY_FIELDS) {
		delete input[field]
	}

	return {
		...input,
		containerDefinitions: described.containerDefinitions.map((container) =>
			container.name === 'api'
				? {
						...container,
						image,
					}
				: container,
		),
		tags: [
			{
				key: STAGE_TAG,
				value: stage,
			},
		],
	}
}

/** The image a tag names, in the project's repository. */
export function imageUri(options: {
	account: string
	region: string
	repository: string
	tag: string
}): string {
	return `${options.account}.dkr.ecr.${options.region}.amazonaws.com/${options.repository}:${options.tag}`
}

export function describeTaskDefinition(family: string): Command {
	return [
		'aws',
		'ecs',
		'describe-task-definition',
		'--task-definition',
		family,
		'--query',
		'taskDefinition',
		'--output',
		'json',
	]
}

export function registerTaskDefinition(inputFile: string): Command {
	return [
		'aws',
		'ecs',
		'register-task-definition',
		'--cli-input-json',
		`file://${inputFile}`,
		'--query',
		'taskDefinition.taskDefinitionArn',
		'--output',
		'text',
	]
}

export function updateService(options: {
	cluster: string
	service: string
	taskDefinitionArn: string
}): Command {
	return [
		'aws',
		'ecs',
		'update-service',
		'--cluster',
		options.cluster,
		'--service',
		options.service,
		'--task-definition',
		options.taskDefinitionArn,
	]
}

export function waitServiceStable(options: {
	cluster: string
	service: string
}): Command {
	return [
		'aws',
		'ecs',
		'wait',
		'services-stable',
		'--cluster',
		options.cluster,
		'--services',
		options.service,
	]
}

/**
 * The migration: a one-off task with the API's image — on Fargate in the
 * private subnets, with the API's security group, or, when the API runs on
 * the host, on the host in bridge mode (no network configuration) — since a
 * GitHub runner cannot reach the database.
 */
export function runMigrationTask(
	options:
		| {
				cluster: string
				family: string
				launchType?: 'FARGATE'
				securityGroup: string
				subnets: readonly string[]
		  }
		| {
				cluster: string
				family: string
				launchType: 'EC2'
		  },
): Command {
	return [
		'aws',
		'ecs',
		'run-task',
		'--cluster',
		options.cluster,
		'--task-definition',
		options.family,
		'--launch-type',
		options.launchType ?? 'FARGATE',
		...(options.launchType === 'EC2'
			? []
			: [
					'--network-configuration',
					`awsvpcConfiguration={subnets=[${options.subnets.join(',')}],securityGroups=[${options.securityGroup}],assignPublicIp=DISABLED}`,
				]),
		'--query',
		'tasks[0].taskArn',
		'--output',
		'text',
	]
}

export function waitTaskStopped(options: {
	cluster: string
	task: string
}): Command {
	return [
		'aws',
		'ecs',
		'wait',
		'tasks-stopped',
		'--cluster',
		options.cluster,
		'--tasks',
		options.task,
	]
}

export function taskExitCode(options: {
	cluster: string
	task: string
}): Command {
	return [
		'aws',
		'ecs',
		'describe-tasks',
		'--cluster',
		options.cluster,
		'--tasks',
		options.task,
		'--query',
		'tasks[0].containers[0].exitCode',
		'--output',
		'text',
	]
}

/**
 * A site's files into its bucket: `assets/*` (hashed names) cached for a
 * year, everything else revalidated on each load. `config.json` is the
 * infra's and is neither overwritten nor deleted.
 */
export function syncSite(options: {
	bucket: string
	directory: string
}): Command[] {
	const target = `s3://${options.bucket}`

	return [
		[
			'aws',
			's3',
			'sync',
			options.directory,
			target,
			'--exclude',
			'*',
			'--include',
			'assets/*',
			'--cache-control',
			'public, max-age=31536000, immutable',
		],
		[
			'aws',
			's3',
			'sync',
			options.directory,
			target,
			'--delete',
			'--exclude',
			'assets/*',
			'--exclude',
			SITE_CONFIG_FILE,
			'--cache-control',
			'no-cache',
		],
	]
}

export function invalidateDistribution(distribution: string): Command {
	return [
		'aws',
		'cloudfront',
		'create-invalidation',
		'--distribution-id',
		distribution,
		'--paths',
		'/*',
	]
}

/** The branch a Pages project serves at its own address and at the site's host. */
export const CLOUDFLARE_PRODUCTION_BRANCH = 'main'

/** Cloudflare Pages reads the headers of the files from this one, at the root. */
export const CLOUDFLARE_HEADERS_FILE = '_headers'

/**
 * `assets/*` (hashed names) cached for four hours; Pages has the browser ask
 * again for everything else. Never `immutable`, as in the bucket: Pages
 * answers an asset it does not have with `index.html`, under this rule too.
 */
export const CLOUDFLARE_HEADERS = `/assets/*
  Cache-Control: public, max-age=14400
`

/** `/config.json` out of the site's bucket, where `up` writes it. */
export function siteConfigFromBucket(options: {
	bucket: string
	directory: string
}): Command {
	return copyToS3(
		`s3://${options.bucket}/${SITE_CONFIG_FILE}`,
		`${options.directory}/${SITE_CONFIG_FILE}`,
	)
}

/**
 * A folder as the production deployment of a Pages project, with the
 * project's own `wrangler`. The account and the token go in its environment.
 */
export function uploadToPages(options: {
	directory: string
	project: string
	sha?: string
}): Command {
	return [
		'pnpm',
		'exec',
		'wrangler',
		'pages',
		'deploy',
		options.directory,
		'--project-name',
		options.project,
		'--branch',
		CLOUDFLARE_PRODUCTION_BRANCH,
		...(options.sha
			? [
					'--commit-hash',
					options.sha,
				]
			: []),
		'--commit-dirty=true',
	]
}

/** The variables of an Amplify app's branch, as a JSON map. */
export function amplifyBranchVariables(options: {
	appId: string
	branch: string
}): Command {
	return [
		'aws',
		'amplify',
		'get-branch',
		'--app-id',
		options.appId,
		'--branch-name',
		options.branch,
		'--query',
		'branch.environmentVariables',
		'--output',
		'json',
	]
}

/**
 * The branch updated from a JSON file — its variables hold the app's
 * secrets, which never go on a command line.
 */
export function updateAmplifyBranch(inputFile: string): Command {
	return [
		'aws',
		'amplify',
		'update-branch',
		'--cli-input-json',
		`file://${inputFile}`,
		'--output',
		'json',
	]
}

/**
 * A build of an app's branch: job type `RELEASE`, the commit recorded
 * on the job. Prints the job's id.
 */
export function startAmplifyJob(options: {
	appId: string
	branch: string
	/** The `turystack-infra` command that asks for it, in the job's message. */
	command: string
	sha: string
}): Command {
	return [
		'aws',
		'amplify',
		'start-job',
		'--app-id',
		options.appId,
		'--branch-name',
		options.branch,
		'--job-type',
		'RELEASE',
		'--commit-id',
		options.sha,
		'--commit-message',
		`turystack-infra ${options.command} ${options.sha}`,
		'--query',
		'jobSummary.jobId',
		'--output',
		'text',
	]
}

/** The status of one job: `PENDING`, `RUNNING`, `SUCCEED`, `FAILED`, … */
export function amplifyJobStatus(options: {
	appId: string
	branch: string
	jobId: string
}): Command {
	return [
		'aws',
		'amplify',
		'get-job',
		'--app-id',
		options.appId,
		'--branch-name',
		options.branch,
		'--job-id',
		options.jobId,
		'--query',
		'job.summary.status',
		'--output',
		'text',
	]
}

/** A job given up on, stopped so it does not ship later. */
export function stopAmplifyJob(options: {
	appId: string
	branch: string
	jobId: string
}): Command {
	return [
		'aws',
		'amplify',
		'stop-job',
		'--app-id',
		options.appId,
		'--branch-name',
		options.branch,
		'--job-id',
		options.jobId,
		'--output',
		'json',
	]
}

/**
 * Creates or replaces a parameter from a file, so its value is in no argument:
 * a process list and a log show the command.
 */
export function putParameter(inputFile: string, region: string): Command {
	return [
		'aws',
		'ssm',
		'put-parameter',
		'--region',
		region,
		'--cli-input-json',
		`file://${inputFile}`,
	]
}

/**
 * A SecureString a person put, decrypted — `None` when it does not exist,
 * so only a real failure fails.
 */
export function readSecureParameter(name: string, region: string): Command {
	return [
		'aws',
		'ssm',
		'get-parameters',
		'--region',
		region,
		'--names',
		name,
		'--with-decryption',
		'--query',
		'Parameters[0].Value',
		'--output',
		'text',
	]
}

/** The names of every Amplify app of the account in a region, on one line. */
export function amplifyAppNames(region: string): Command {
	return [
		'aws',
		'amplify',
		'list-apps',
		'--region',
		region,
		'--query',
		'apps[].name',
		'--output',
		'text',
	]
}

/** A read of the region that needs nothing to exist: whether the account may use it. */
export function regionRead(region: string): Command {
	return [
		'aws',
		'ecr',
		'describe-repositories',
		'--region',
		region,
		'--max-items',
		'1',
	]
}

/** The same for the certificates CloudFront reads, always in `us-east-1`. */
export function certificatesRead(): Command {
	return [
		'aws',
		'acm',
		'list-certificates',
		'--region',
		'us-east-1',
		'--max-items',
		'1',
	]
}

/**
 * The name of the receipt rule set active in the region: `None` (from
 * `--output text`) when no rule set is active, since SES then answers
 * without `Metadata`.
 */
export function activeReceiptRuleSet(region: string): Command {
	return [
		'aws',
		'ses',
		'describe-active-receipt-rule-set',
		'--region',
		region,
		'--query',
		'Metadata.Name',
		'--output',
		'text',
	]
}

/**
 * One file into a zip at its root, as Lambda reads a bundle: `-j` drops the
 * folders, `-X` the extra attributes that would change the archive's hash
 * from one machine to another.
 */
export function zipFile(options: { archive: string; file: string }): Command {
	return [
		'zip',
		'-j',
		'-X',
		'-q',
		options.archive,
		options.file,
	]
}

/** A function's code, replaced by a zip on this machine. */
export function updateFunctionCode(options: {
	archive: string
	functionName: string
}): Command {
	return [
		'aws',
		'lambda',
		'update-function-code',
		'--function-name',
		options.functionName,
		'--zip-file',
		`fileb://${options.archive}`,
		'--output',
		'text',
		'--query',
		'CodeSha256',
	]
}

/** Waits until Lambda serves a function's last update. */
export function waitFunctionUpdated(functionName: string): Command {
	return [
		'aws',
		'lambda',
		'wait',
		'function-updated-v2',
		'--function-name',
		functionName,
	]
}

const lambda = (
	action: string,
	functionName: string,
	...parameters: string[]
): Command => [
	'aws',
	'lambda',
	action,
	'--function-name',
	functionName,
	...parameters,
]

const text = (query: string) => [
	'--query',
	query,
	'--output',
	'text',
]

/** The code and the variables of now as a version. Prints its number. */
export function publishFunctionVersion(functionName: string): Command {
	return lambda('publish-version', functionName, ...text('Version'))
}

export function waitVersionActive(
	functionName: string,
	version: string,
): Command {
	return [
		'aws',
		'lambda',
		'wait',
		'published-version-active',
		'--function-name',
		functionName,
		'--qualifier',
		version,
	]
}

/** Prints the version an alias answers with. */
export function functionAliasVersion(
	functionName: string,
	alias: string,
): Command {
	return lambda(
		'get-alias',
		functionName,
		'--name',
		alias,
		...text('FunctionVersion'),
	)
}

export function moveFunctionAlias(
	functionName: string,
	alias: string,
	version: string,
): Command {
	return lambda(
		'update-alias',
		functionName,
		'--name',
		alias,
		'--function-version',
		version,
		...text('FunctionVersion'),
	)
}

/** Prints every version, `$LATEST` first. */
export function functionVersions(functionName: string): Command {
	return lambda(
		'list-versions-by-function',
		functionName,
		...text('Versions[].Version'),
	)
}

/** One version, never the function: the qualifier says which. */
export function deleteFunctionVersion(
	functionName: string,
	version: string,
): Command {
	return lambda('delete-function', functionName, '--qualifier', version)
}

/**
 * One call to a version of a function, its answer in a file. Prints `None`, or what
 * failed inside it: the call itself succeeds either way.
 */
export function invokeFunction(options: {
	answerFile: string
	functionName: string
	payload: unknown
	version: string
}): Command {
	return [
		'aws',
		'lambda',
		'invoke',
		'--function-name',
		options.functionName,
		'--qualifier',
		options.version,
		'--cli-binary-format',
		'raw-in-base64-out',
		'--payload',
		JSON.stringify(options.payload),
		'--query',
		'FunctionError',
		'--output',
		'text',
		options.answerFile,
	]
}

export function copyToS3(source: string, destination: string): Command {
	return [
		'aws',
		's3',
		'cp',
		source,
		destination,
		'--only-show-errors',
	]
}

/**
 * One object written only if its key is free: `put-object --if-none-match
 * '*'` (S3 answers 412 Precondition Failed when the key exists). A single
 * `PutObject`, never a multipart upload, whose parts carry no conditional
 * header — the artifacts bucket refuses those.
 */
export function putObjectOnce(options: {
	body: string
	bucket: string
	key: string
}): Command {
	return [
		'aws',
		's3api',
		'put-object',
		'--bucket',
		options.bucket,
		'--key',
		options.key,
		'--body',
		options.body,
		'--if-none-match',
		'*',
	]
}

export function callerAccount(): Command {
	return [
		'aws',
		'sts',
		'get-caller-identity',
		'--query',
		'Account',
		'--output',
		'text',
	]
}

/** Which of a stage's declared secrets exist in SSM. */
export function existingParameters(names: readonly string[]): Command {
	return [
		'aws',
		'ssm',
		'get-parameters',
		'--names',
		...names,
		'--query',
		'Parameters[].Name',
		'--output',
		'json',
	]
}

/** The most names one `ssm get-parameters` takes. */
const PARAMETERS_PER_READ = 10

/** Which of the parameters exist, however many are asked. */
export async function parametersThatExist(
	shell: Shell,
	names: readonly string[],
): Promise<Set<string>> {
	const found = new Set<string>()

	for (let from = 0; from < names.length; from += PARAMETERS_PER_READ) {
		const answer = await shell.run(
			existingParameters(names.slice(from, from + PARAMETERS_PER_READ)),
			{
				capture: true,
			},
		)

		for (const name of JSON.parse(answer) as string[]) {
			found.add(name)
		}
	}

	return found
}

/**
 * Why `up` stops when a declared secret is missing, with the command that
 * puts each one — the same message the workers stack of
 * `@turystack/nestjs-events` gives.
 */
export function missingSecretsMessage(options: {
	missing: readonly string[]
	project: string
	region: string
	stage: Stage
}): string {
	return [
		`${options.missing.length} declared secret(s) missing in SSM for ${options.stage}:`,
		...options.missing.map(
			(key) =>
				`  aws ssm put-parameter --region ${options.region} --type SecureString --name ${parameterName(options.stage, options.project, key)} --value '<value>'`,
		),
	].join('\n')
}

/**
 * The deploys of a stage, newest last, kept in the artifacts bucket: what
 * Rollback reads to find the artifact before the current one.
 */
export type DeploymentRecord = {
	deployments: {
		/** Set when the API ran as functions: no rollback crosses the change. */
		apiFunctions?: true
		at: string
		sha: string
	}[]
}

/** The record with one more deploy; the last 50 are kept. */
export function recordDeployment(
	record: DeploymentRecord | undefined,
	sha: string,
	at: string,
	apiFunctions = false,
): DeploymentRecord {
	const deployments = [
		...(record?.deployments ?? []),
	]

	if (deployments.at(-1)?.sha !== sha) {
		deployments.push({
			at,
			sha,
			...(apiFunctions && {
				apiFunctions,
			}),
		})
	}

	return {
		deployments: deployments.slice(-50),
	}
}

/**
 * The record after a rollback to `sha`: every deploy after the last one of
 * `sha` is dropped, so the stage's current deploy is `sha` again and the
 * next rollback goes further back, never forward to what was rolled back.
 */
export function rollBackDeployment(
	record: DeploymentRecord | undefined,
	sha: string,
): DeploymentRecord {
	const deployments = [
		...(record?.deployments ?? []),
	]
	const last = deployments.map((deployment) => deployment.sha).lastIndexOf(sha)

	if (last === -1) {
		throw new Error(
			`${sha} was never deployed to this stage — nothing to roll back to`,
		)
	}

	return {
		deployments: deployments.slice(0, last + 1),
	}
}

/**
 * The sha before the one running now: the artifact a rollback redeploys.
 * Undefined when the stage was deployed once or never.
 */
export function previousDeployment(
	record: DeploymentRecord | undefined,
): string | undefined {
	const current = record?.deployments.at(-1)?.sha

	return [
		...(record?.deployments ?? []),
	]
		.reverse()
		.find((deployment) => deployment.sha !== current)?.sha
}

/**
 * How the API's container starts: Node in the background under `sh`, which
 * holds SIGTERM for `deregistrationDelaySeconds` before passing it on, so
 * the task is out of Cloud Map — and out of API Gateway's view of it —
 * before the server starts refusing connections; then it waits for the
 * drain to finish and exits with Node's status.
 */
export function apiStartCommand(deregistrationDelaySeconds: number): string[] {
	return [
		'sh',
		'-c',
		[
			'node dist/main.js & child=$!',
			`trap 'sleep ${deregistrationDelaySeconds}; kill -TERM "$child"' TERM`,
			'wait "$child"; status=$?',
			'if kill -0 "$child" 2>/dev/null; then wait "$child"; status=$?; fi',
			'exit "$status"',
		].join('\n'),
	]
}

/** What a package needs to build, and nothing at run time. */
const BUILD_ONLY = [
	'src',
	'e2e',
	'test',
	'tests',
	'openapi',
	'README.md',
	'.gitignore',
	'biome.json*',
	'tsconfig*.json',
	'vitest*',
	'openapi-sdk.config.*',
].join(' ')

/**
 * The API's image, built once per commit and run with the API's start command.
 * It carries the API, the workspace packages it depends on, compiled, and their
 * production dependencies: no other app, source or development tool. The
 * migration runs from it too, so its tool is a production dependency of the
 * package that migrates. Written by the library, not kept in the project: every
 * Turystack API is packaged the same way.
 */
export function apiDockerfile(options: {
	app: string
	deregistrationDelaySeconds: number
	node: string
	port: number
}): string {
	const api = `--filter "{./apps/${options.app}}..."`

	return [
		`FROM node:${options.node}-slim AS build`,
		'RUN corepack enable',
		'WORKDIR /repository',
		'COPY . .',
		`RUN pnpm install --frozen-lockfile ${api}`,
		`RUN pnpm ${api} run --if-present build`,
		'RUN find . -name node_modules -type d -prune -exec rm -rf {} + \\',
		` && pnpm install --prod --offline --frozen-lockfile ${api}`,
		'RUN mkdir /release \\',
		' && cp -a package.json pnpm-workspace.yaml pnpm-lock.yaml node_modules /release/ \\',
		` && for folder in $(pnpm ${api} list --depth -1 --parseable); do \\`,
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell expansion
		'      target="/release/${folder#/repository/}" \\',
		'      && mkdir -p "$target" && cp -a "$folder/." "$target/" \\',
		`      && ( cd "$target" && rm -rf ${BUILD_ONLY} ) || exit 1; \\`,
		'    done',
		'',
		`FROM node:${options.node}-slim`,
		'RUN corepack enable',
		'WORKDIR /repository',
		'COPY --from=build /release .',
		// The migration calls pnpm: it is in the image, not downloaded by the task.
		'RUN pnpm --version',
		'ENV NODE_ENV=production',
		`WORKDIR /repository/apps/${options.app}`,
		`EXPOSE ${options.port}`,
		`CMD ${JSON.stringify(apiStartCommand(options.deregistrationDelaySeconds))}`,
		'',
	].join('\n')
}

/** What the image build never sends to Docker. */
export const DOCKER_IGNORE = [
	'**/node_modules',
	'**/dist',
	'**/coverage',
	'.git',
	'.env',
	'**/.env',
	'',
].join('\n')
