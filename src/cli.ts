#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import process from 'node:process'
import { setTimeout } from 'node:timers/promises'
import { parseArgs } from 'node:util'

import type { Stage } from '@turystack/nestjs-config/env'

import { accountFindings, accountReport } from './account.js'
import { ensureStateBackend, pulumiEngine } from './automation.js'
import { checkInfra } from './check.js'
import {
	blueprintAccessToken,
	type CommandContext,
	CommandFailure,
	checkActiveReceiptRuleSet,
	checkRegions,
	configJsonCommand,
	currentCommand,
	deployApiCommand,
	deployBlueprintCommand,
	deployPageCommand,
	deployRealtimeCommand,
	deploySiteCommand,
	discordCommand,
	downloadArtifactCommand,
	envCommand,
	imageCommand,
	keptBlueprintStages,
	keptPageStages,
	migrateCommand,
	mobilePublishCommand,
	mobileSigningCommand,
	mobileUploadCommand,
	previousCommand,
	recordCommand,
	type Shell,
	seedCommand,
	upCommand,
	uploadArtifactCommand,
} from './commands.js'
import {
	declaredStages,
	enabledInfra,
	MIGRATIONS,
	type Migration,
	withKeptAmplifyApps,
} from './declaration.js'
import {
	delegation,
	delegationLine,
	normaliseNameServer,
	publicNameServers,
	registrarInstructions,
	withExistingZone,
	zoneNameServers,
} from './domain.js'
import { DEFAULT_BASE_BRANCH } from './github.js'
import {
	configureGitHubRepository,
	readGitHubRepository,
	unprotectedNotice,
} from './github-settings.js'
import { loadValidInfra } from './load.js'
import {
	domainNameServersParameter,
	githubAccessTokenParameter,
	MOBILE_PLATFORMS,
	type MobilePlatform,
} from './names.js'
import { releaseWorkersLockCommand } from './workers-lock.js'
import { ensureWorkersStorage } from './workers-storage.js'

const USAGE = `Usage: turystack-infra <command> --stage <stage> [options]

Every command that deploys or reads a stage takes --stage; there is no
default. bootstrap and check are the project's; artifact and image, a commit's.

  bootstrap                       once per account, with a person's credentials:
                                  the state bucket and key, the OIDC roles, the
                                  image repository, the artifact buckets and the
                                  blueprint's and each page's Amplify app of
                                  each stage; then, with the person's gh, the
                                  repository's environments and rulesets
  check                           fail when infra/infra.ts is invalid or deploys
                                  an app folder that does not exist
  account                         what AWS lets the account do of what infra/infra.ts
                                  uses; exit 1 while something is blocked
  domain                          the domain zone's name servers, and whether
                                  the domain answers through them yet
  preview  [--comment <file>]     what up would change; --comment writes it as
                                  Markdown for the pull request
  up       [--image <sha>]        deploy the stage; --image is the API's commit
  drift                           exit 1 when the stage differs from its state
  outputs                         the stage's outputs, as JSON
  config-json --app <name> [--out <path>]
                                  the /config.json the infra writes for a site
  migrate [postgres|dynamodb]     run the migration task and wait for it; every one
                                  the stage has when none is named
  seed                            run the seed task and wait for it
  deploy-api --image <sha>        move the API to a commit's image — or functions —
                                  and wait for /health
  deploy-site --app <name> --sha <sha>
                                  a site from a commit's artifact
  deploy-blueprint --sha <sha>    Amplify builds the blueprint of that commit;
                                  waits for the job to succeed or fail
  deploy-page --page <key> --sha <sha>
                                  the same for one of pages, by its key
  deploy-realtime --sha <sha>     the realtime authorizer from a commit's
                                  workers artifact
  release-lock [--force]          release the lock a dead deploy left on the
                                  workers; one still in time is kept, and exits 1
  record --sha <sha> [--rollback] append a successful deploy to the stage's
                                  record; --rollback drops the deploys after it
  previous                        the commit before the stage's current one
  env --keys <A,B>                catalogued values of the stage from SSM into
                                  the job's environment, secrets masked
  discord                         DISCORD_WEBHOOK_ALERTS and, with budget(),
                                  DISCORD_WEBHOOK_BUDGET from the environment
                                  into SSM; one that is missing changes nothing

  artifact upload --app <name> --from <dir> --sha <sha> [--include '<globs>']
  artifact download --app <name> --to <dir> --sha <sha>
  image --sha <sha>               build and push the API's image of a commit

  mobile signing --app <name> --platform <ios|android>
                                  the stage's signing secret of a native app,
                                  installed for its release build (a keychain
                                  and the profiles, or the keystore)
  mobile upload --app <name> --platform <ios|android> --build <n> --from <dir>
                                  a native release build into the mobile
                                  artifacts, under <stage>/<platform>/<version>+<n>/
  mobile publish --app <name> --platform <ios|android> --identifier <id> --from <dir>
                                  the build to the store with fastlane: dev to
                                  TestFlight or Play's internal track, prd to
                                  App Store review or a Play production draft`

/** Runs commands with the runner's own stdio; `capture` keeps stdout. */
const shell: Shell = {
	run(command, options = {}) {
		const [program = '', ...args] = command

		return new Promise((resolve, reject) => {
			const child = spawn(program, args, {
				...(options.cwd && {
					cwd: options.cwd,
				}),
				env: {
					...process.env,
					...options.environment,
				},
				stdio: [
					options.input === undefined ? 'inherit' : 'pipe',
					options.capture ? 'pipe' : 'inherit',
					options.capture && options.captureErrors ? 'pipe' : 'inherit',
				],
			})
			let output = ''

			child.stdout?.on('data', (chunk: Buffer) => {
				output += chunk.toString()
			})
			child.stderr?.on('data', (chunk: Buffer) => {
				output += chunk.toString()
			})
			child.on('error', reject)
			child.on('exit', (code) => {
				if (code === 0) {
					resolve(output)
				} else {
					reject(
						new CommandFailure(`${command.join(' ')} exited ${code}`, output),
					)
				}
			})

			if (options.input !== undefined) {
				child.stdin?.end(options.input)
			}
		})
	},
}

/** The `--stage` of a command: one the declaration deploys, never a default. */
function stageOf(value: string | undefined, stages: readonly Stage[]): Stage {
	if (!value) {
		throw new Error(
			`--stage is required — one of ${stages.join(', ')}; there is no default`,
		)
	}

	if (!stages.includes(value)) {
		throw new Error(
			`--stage ${value}: infra/infra.ts declares only ${stages.join(', ')} (stages)`,
		)
	}

	return value
}

function platformOf(value: string | undefined): MobilePlatform {
	if (!value) {
		throw new Error(
			`--platform is required — one of ${MOBILE_PLATFORMS.join(', ')}`,
		)
	}

	if (!(MOBILE_PLATFORMS as readonly string[]).includes(value)) {
		throw new Error(
			`--platform ${value}: expected one of ${MOBILE_PLATFORMS.join(', ')}`,
		)
	}

	return value as MobilePlatform
}

function migrationOf(value: string): Migration {
	const migration = MIGRATIONS.find((name) => name === value)

	if (!migration) {
		throw new Error(`migrate ${value}: expected ${MIGRATIONS.join(' or ')}`)
	}

	return migration
}

function option(value: string | undefined, name: string): string {
	if (!value) {
		throw new Error(`--${name} is required`)
	}

	return value
}

async function main(): Promise<number> {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		options: {
			app: {
				type: 'string',
			},
			build: {
				type: 'string',
			},
			comment: {
				type: 'string',
			},
			force: {
				type: 'boolean',
			},
			from: {
				type: 'string',
			},
			help: {
				type: 'boolean',
			},
			identifier: {
				type: 'string',
			},
			image: {
				type: 'string',
			},
			include: {
				type: 'string',
			},
			keys: {
				type: 'string',
			},
			out: {
				type: 'string',
			},
			page: {
				type: 'string',
			},
			platform: {
				type: 'string',
			},
			rollback: {
				type: 'boolean',
			},
			root: {
				type: 'string',
			},
			sha: {
				type: 'string',
			},
			stage: {
				type: 'string',
			},
			to: {
				type: 'string',
			},
		},
	})
	const [command, subcommand] = positionals
	const root = values.root ?? process.cwd()

	if (values.help || !command) {
		process.stdout.write(`${USAGE}\n`)

		return values.help ? 0 : 1
	}

	const declared = await loadValidInfra(root)
	const declaration = enabledInfra(declared)
	const log = (line: string) => process.stdout.write(line)

	if (command === 'check') {
		const problems = checkInfra(root, declared)

		for (const problem of problems) {
			process.stdout.write(`${problem}\n`)
		}

		if (problems.length === 0) {
			process.stdout.write('infra/infra.ts deploys every app it names\n')
		}

		return problems.length === 0 ? 0 : 1
	}

	if (command === 'account') {
		const findings = await accountFindings(declaration, shell)

		process.stdout.write(`${accountReport(findings)}\n`)

		return findings.some(({ state }) => state === 'blocked') ? 1 : 0
	}

	// The zone's name servers and whether the domain answers through them.
	if (command === 'domain') {
		const zone = declaration.domain?.zone

		if (!zone) {
			throw new Error('domain: infra/infra.ts declares no domain')
		}

		const expected = await zoneNameServers(shell, zone)
		const status = await delegation({
			expected,
			resolve: publicNameServers,
			zone,
		})

		process.stdout.write(`${registrarInstructions(zone, expected)}\n`)
		process.stdout.write(`${delegationLine(zone, status)}\n`)

		return status.state === 'delegated' ? 0 : 1
	}

	if (command === 'bootstrap') {
		const repository = option(
			declaration.repository,
			'repository in infra/infra.ts',
		)

		// Before anything is created: the region the account may use, and what
		// GitHub answers of the repository — how its tokens name it, which the
		// roles trust, and whether its plan protects the base branch.
		await checkRegions(declaration, shell)

		// Said now, not when a deploy fails: AWS takes days to free some of it.
		process.stdout.write(
			`What AWS lets this account do:\n${accountReport(await accountFindings(declaration, shell))}\n\n`,
		)

		const github = await readGitHubRepository(repository, shell)

		if (!github.hasRulesets) {
			process.stdout.write(
				`${unprotectedNotice(declaration.baseBranch ?? DEFAULT_BASE_BRANCH)}\n`,
			)
		}

		// Before anything is created: another project's active SES rule set
		// would be replaced by the test inbox's, so bootstrap refuses.
		await checkActiveReceiptRuleSet(declaration, shell)

		// Before anything is created: an Amplify app still to make needs the token.
		const githubAccessToken = await blueprintAccessToken(declaration, shell)

		const kept = await keptBlueprintStages(declared, shell)
		const keptPages = await keptPageStages(declared, shell)

		await ensureStateBackend(declaration, shell)

		const engine = await pulumiEngine(
			await withExistingZone(
				withKeptAmplifyApps(declared, {
					blueprint: kept,
					pages: keptPages,
				}),
				shell,
			),
			shell,
			log,
		)

		const shared = await engine.bootstrap(
			repository,
			github.subjectPrefix,
			githubAccessToken,
			{
				blueprintStages: kept.length > 0 ? kept : undefined,
				pageStages: keptPages,
			},
		)

		if (kept.length > 0) {
			process.stdout.write(
				`The blueprint is off (enabled: false): its Amplify app of ${kept.join(', ')} stays, with nothing deployed to it, and serves again once it is turned on.\n`,
			)
		}

		for (const [page, stages] of Object.entries(keptPages)) {
			process.stdout.write(
				`pages.${page} is off (enabled: false): its Amplify app of ${stages.join(', ')} stays, with nothing deployed to it, and serves again once it is turned on.\n`,
			)
		}

		process.stdout.write(`${JSON.stringify(shared, null, 2)}\n`)

		await ensureWorkersStorage(declaration, shell, {
			home: homedir(),
			log: (line) => process.stdout.write(`${line}\n`),
			root: process.cwd(),
		})

		// GitHub's side of the roles' trust: the environments their jobs name
		// and the rulesets — with the person's own `gh`.
		await configureGitHubRepository({
			declaration,
			log: (line) => process.stdout.write(`${line}\n`),
			shell,
		})

		// The zone bootstrap created: what the person sets at the registrar.
		const nameServers = shared.domainNameServers

		if (declaration.domain?.create && Array.isArray(nameServers)) {
			process.stdout.write(
				`\n${registrarInstructions(declaration.domain.zone, nameServers.map((server) => normaliseNameServer(String(server))).sort())}\nThey are also in SSM: ${domainNameServersParameter(declaration.project)}.\n\n`,
			)
		}

		if (githubAccessToken) {
			process.stdout.write(
				`${declaration.pages ? 'The' : "The blueprint's"} Amplify apps exist and Amplify keeps no token: delete ${githubAccessTokenParameter(declaration.project)} and revoke the GitHub token.\n`,
			)
		}

		return 0
	}

	// Pulumi is installed and the account read only by the commands that need it.
	let started: ReturnType<typeof pulumiEngine> | undefined
	const engine = () => {
		started ??= pulumiEngine(declaration, shell, log)

		return started
	}
	const context: CommandContext = {
		declaration,
		engine: {
			drift: async (stage) => (await engine()).drift(stage),
			outputs: async (stage) => (await engine()).outputs(stage),
			preview: async (stage) => (await engine()).preview(stage),
			up: async (stage, image, options) =>
				(await engine()).up(stage, image, options),
		},
		fetch,
		log: (line) => process.stdout.write(`${line}\n`),
		shell,
		sleep: (milliseconds) => setTimeout(milliseconds),
	}

	// Artifacts belong to a commit, not a stage: built once, promoted as they are.
	if (command === 'artifact') {
		if (subcommand === 'upload') {
			await uploadArtifactCommand(context, {
				app: option(values.app, 'app'),
				from: option(values.from, 'from'),
				include: values.include?.split(' ').filter(Boolean),
				sha: option(values.sha, 'sha'),
			})

			return 0
		}

		if (subcommand === 'download') {
			await downloadArtifactCommand(context, {
				app: option(values.app, 'app'),
				sha: option(values.sha, 'sha'),
				to: option(values.to, 'to'),
			})

			return 0
		}

		throw new Error('artifact: expected upload or download')
	}

	if (command === 'image') {
		process.stdout.write(
			`${await imageCommand(context, {
				root,
				sha: option(values.sha, 'sha'),
			})}\n`,
		)

		return 0
	}

	const stage = stageOf(values.stage, declaredStages(declaration))

	switch (command) {
		case 'preview': {
			const result = await context.engine.preview(stage)

			if (values.comment) {
				await writeFile(
					values.comment,
					[
						`### Infra Preview · ${stage}`,
						'',
						result.changes
							? `\`turystack-infra up --stage ${stage}\` would change: ${result.summary}.`
							: 'No change to the infrastructure.',
						'',
					].join('\n'),
				)
			}

			return 0
		}
		case 'up':
			await upCommand(context, stage, values.image)

			return 0
		case 'drift': {
			const drifted = await context.engine.drift(stage)

			process.stdout.write(
				drifted
					? `${stage} differs from its declared state\n`
					: `${stage} matches its declared state\n`,
			)

			return drifted ? 1 : 0
		}
		case 'outputs':
			process.stdout.write(
				`${JSON.stringify(await context.engine.outputs(stage), null, 2)}\n`,
			)

			return 0
		case 'config-json':
			process.stdout.write(
				await configJsonCommand(context, stage, {
					app: option(values.app, 'app'),
					out: values.out,
				}),
			)

			return 0
		case 'migrate':
			await migrateCommand(
				context,
				stage,
				positionals[1] === undefined ? undefined : migrationOf(positionals[1]),
			)

			return 0
		case 'release-lock':
			await releaseWorkersLockCommand(context, stage, {
				force: values.force,
			})

			return 0
		case 'seed':
			await seedCommand(context, stage)

			return 0
		case 'deploy-api':
			await deployApiCommand(context, stage, option(values.image, 'image'))

			return 0
		case 'deploy-site':
			await deploySiteCommand(context, stage, {
				app: option(values.app, 'app'),
				sha: option(values.sha, 'sha'),
			})

			return 0
		case 'deploy-blueprint':
			await deployBlueprintCommand(context, stage, option(values.sha, 'sha'))

			return 0
		case 'deploy-page':
			await deployPageCommand(context, stage, {
				page: option(values.page, 'page'),
				sha: option(values.sha, 'sha'),
			})

			return 0
		case 'deploy-realtime':
			await deployRealtimeCommand(context, stage, option(values.sha, 'sha'))

			return 0
		case 'record':
			await recordCommand(
				context,
				stage,
				option(values.sha, 'sha'),
				new Date().toISOString(),
				{
					rollback: values.rollback,
				},
			)

			return 0
		case 'previous': {
			const previous = await previousCommand(context, stage)

			process.stdout.write(`${previous}\n`)

			if (process.env.GITHUB_OUTPUT) {
				await writeFile(
					process.env.GITHUB_OUTPUT,
					`sha=${previous}\ncurrent=${await currentCommand(context, stage)}\n`,
					{
						flag: 'a',
					},
				)
			}

			return 0
		}
		case 'env':
			await envCommand(context, stage, {
				githubEnv: option(
					process.env.GITHUB_ENV,
					'GITHUB_ENV (a GitHub Actions job)',
				),
				keys: option(values.keys, 'keys').split(',').filter(Boolean),
			})

			return 0
		case 'discord':
			await discordCommand(context, stage, process.env)

			return 0
		case 'mobile': {
			const platform = platformOf(values.platform)

			if (subcommand === 'signing') {
				await mobileSigningCommand(context, stage, {
					app: option(values.app, 'app'),
					directory: option(
						process.env.RUNNER_TEMP,
						'RUNNER_TEMP (a GitHub Actions job)',
					),
					githubEnv: option(
						process.env.GITHUB_ENV,
						'GITHUB_ENV (a GitHub Actions job)',
					),
					home: homedir(),
					platform,
				})

				return 0
			}

			if (subcommand === 'upload') {
				await mobileUploadCommand(context, stage, {
					app: option(values.app, 'app'),
					build: option(values.build, 'build'),
					from: option(values.from, 'from'),
					platform,
					root,
				})

				return 0
			}

			if (subcommand === 'publish') {
				await mobilePublishCommand(context, stage, {
					app: option(values.app, 'app'),
					directory: option(
						process.env.RUNNER_TEMP,
						'RUNNER_TEMP (a GitHub Actions job)',
					),
					from: option(values.from, 'from'),
					identifier: option(values.identifier, 'identifier'),
					platform,
				})

				return 0
			}

			throw new Error('mobile: expected signing, upload or publish')
		}
		default:
			process.stderr.write(`Unknown command: ${command}\n${USAGE}\n`)

			return 1
	}
}

main().then(
	(code) => {
		process.exitCode = code
	},
	(error: unknown) => {
		process.stderr.write(
			`${error instanceof Error ? error.message : String(error)}\n`,
		)
		process.exitCode = 1
	},
)
