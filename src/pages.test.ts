import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Stage } from '@turystack/nestjs-config/env'
import { afterEach, describe, expect, it } from 'vitest'

import { ACME } from './__fixtures__/declaration.js'
import {
	mockPulumi,
	ofType,
	type Registered,
	resolvedValue,
	settle,
} from './__fixtures__/mocks.js'
import {
	amplifyBuildSpec,
	amplifyPieces,
	amplifySettings,
	blueprintBuildSpec,
} from './amplify.js'
import { infraArchitectureOf } from './architecture.js'
import { checkInfra } from './check.js'
import {
	blueprintAccessToken,
	type CommandContext,
	deployPageCommand,
	keptPageStages,
	type Shell,
	upCommand,
} from './commands.js'
import {
	type AmplifyDeclaration,
	amplify,
	defineInfra,
	deployedApps,
	enabledInfra,
	type InfraDeclaration,
	infraProblems,
	site,
	withKeptAmplifyApps,
} from './declaration.js'
import { sharedProgram, stageHostNames } from './shared-program.js'
import { stageProgram } from './stage-program.js'

const PULUMI_PROGRAM_TIMEOUT_MILLISECONDS = 60_000
const SHA = '0123456789abcdef0123456789abcdef01234567'

const WITHOUT_PAGES: InfraDeclaration = {
	...ACME,
	domain: {
		zone: 'acme.com',
	},
}

function withPages(
	pages: Record<string, AmplifyDeclaration>,
	base: InfraDeclaration = WITHOUT_PAGES,
): InfraDeclaration {
	return defineInfra({
		...base,
		pages,
	})
}

const LANDING = withPages({
	landing: amplify({
		apex: true,
		app: 'landing',
	}),
})

const LANDING_OFF = withPages({
	landing: amplify({
		apex: true,
		app: 'landing',
		enabled: false,
	}),
})

async function bootstrap(
	declaration: InfraDeclaration,
	pageStages?: Record<string, readonly Stage[]>,
) {
	const registered = mockPulumi('shared')
	const outputs = await sharedProgram(declaration, {
		githubAccessToken: 'github-token',
		pageStages,
		repository: 'acme-org/acme',
		secretsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/state',
		subjectPrefix: 'repo:acme-org@11/acme@22',
	})()

	await resolvedValue(outputs.previewRole)
	await settle(registered)

	return {
		outputs,
		registered,
	}
}

async function deploy(declaration: InfraDeclaration, stage: Stage) {
	const registered = mockPulumi(stage)
	const outputs = await stageProgram(declaration, stage, {
		apiImage: 'abc123',
	})()

	await resolvedValue(outputs.apiUrl)
	await settle(registered)

	return {
		outputs,
		registered,
	}
}

function named(registered: Registered[], type: string, name: string) {
	return ofType(registered, type).find((entry) => entry.name === name)?.inputs
}

/** A shell that answers by the start of the command and records every one. */
function fakeShell(answers: Record<string, string>): {
	commands: string[]
	shell: Shell
} {
	const commands: string[] = []

	return {
		commands,
		shell: {
			async run(command) {
				const line = command.join(' ')

				commands.push(line)

				return (
					Object.entries(answers).find(([start]) =>
						line.startsWith(start),
					)?.[1] ?? ''
				)
			},
		},
	}
}

function contextOf(
	declaration: InfraDeclaration,
	answers: Record<string, string>,
): {
	commands: string[]
	context: CommandContext
	lines: string[]
} {
	const { commands, shell } = fakeShell(answers)
	const lines: string[] = []

	return {
		commands,
		context: {
			declaration,
			engine: {
				drift: async () => false,
				outputs: async () => ({
					blueprintAppId: 'app-blueprint',
					blueprintBranch: 'main',
					pages: {
						landing: {
							appId: 'app-landing',
							branch: 'main',
							url: 'https://acme.com',
						},
					},
				}),
				preview: async () => ({
					changes: false,
					summary: '',
				}),
				up: async () => ({}),
			},
			fetch,
			log: (line) => {
				lines.push(line)
			},
			shell,
			sleep: async () => undefined,
		},
		lines,
	}
}

describe('pages in the declaration', () => {
	it('gives a page without secrets none, keeps the ones it names, and leaves the blueprint its own', () => {
		const declared = withPages({
			careers: amplify({
				app: 'careers',
				secrets: [
					'BLUEPRINT_PASSWORD',
					'BLUEPRINT_SESSION_SECRET',
				],
			}),
			landing: amplify({
				app: 'landing',
			}),
		})

		expect(declared.pages?.landing?.secrets).toEqual([])
		expect(declared.pages?.careers?.secrets).toEqual([
			'BLUEPRINT_PASSWORD',
			'BLUEPRINT_SESSION_SECRET',
		])
		expect(declared.blueprint?.secrets).toEqual([
			'BLUEPRINT_PASSWORD',
			'BLUEPRINT_SESSION_SECRET',
		])
		expect(infraProblems(declared)).toEqual([])
		// Exported around defineInfra it would still hold the blueprint's.
		expect(
			infraProblems({
				...WITHOUT_PAGES,
				pages: {
					landing: amplify({
						app: 'landing',
					}),
				},
			}),
		).toEqual([
			"pages.landing.secrets: the blueprint's — export the declaration through defineInfra, which gives a page without secrets none",
		])
	})

	it('is deployed as the blueprint is, and is not declared at all once off', () => {
		expect(deployedApps(LANDING)).toContainEqual({
			app: 'landing',
			kind: 'amplify',
		})
		expect(enabledInfra(LANDING)).toEqual(LANDING)
		expect(enabledInfra(LANDING_OFF)).toEqual({
			...enabledInfra(WITHOUT_PAGES),
			disabledPages: [
				LANDING_OFF.pages?.landing,
			],
		})
		expect(infraProblems(LANDING_OFF)).toEqual([])
		expect(
			infraProblems(
				withPages(
					{
						landing: amplify({
							app: 'landing',
							enabled: false,
						}),
					},
					{
						...WITHOUT_PAGES,
						domain: undefined,
					},
				),
			),
		).toEqual([
			'pages.landing: enabled: false, but the API reads its address (LANDING_ORIGIN), and without a domain only a deployed page has one — declare domain: { zone }, or turn pages.landing on',
		])
	})

	it('refuses what is no page, naming the entry', () => {
		expect(
			infraProblems({
				...WITHOUT_PAGES,
				pages: [],
			}),
		).toEqual([
			'pages: expected { <name>: amplify({ app }) }',
		])
		expect(
			infraProblems({
				...WITHOUT_PAGES,
				pages: {
					'the landing': site({
						app: 'landing',
					}),
				},
			}),
		).toEqual([
			'pages: "the landing" is not a name of letters, digits and -',
			'pages.the landing: expected amplify({ app })',
		])
		expect(
			infraProblems({
				...LANDING,
				pages: {
					landing: {
						...LANDING.pages?.landing,
						apex: 'yes',
						branch: '',
						secrets: [
							'LANDING_KEY',
						],
					},
				},
			}),
		).toEqual([
			`pages.landing.branch: expected the Git branch Amplify builds ('main'), got ""`,
			'pages.landing.apex: expected true or false, got "yes"',
			'pages.landing.secrets: "LANDING_KEY" is not in the catalogue of @turystack/nestjs-config/env',
		])
		expect(
			infraProblems(
				withPages({
					docs: amplify({
						app: 'database',
					}),
				}),
			),
		).toEqual([
			'pages.docs.app: database would write its address to DATABASE_URL, which already means something else — name the folder otherwise',
		])
	})

	it('refuses two claims to the zone, a zone that is not there, and the blueprint at it', () => {
		expect(
			infraProblems(
				withPages({
					careers: amplify({
						apex: true,
						app: 'careers',
					}),
					landing: amplify({
						apex: true,
						app: 'landing',
					}),
				}),
			),
		).toEqual([
			'pages: careers and landing both say apex — one page answers at the zone itself',
		])
		expect(
			infraProblems({
				...LANDING,
				domain: undefined,
			}),
		).toEqual([
			'pages.landing.apex: there is no zone to answer at — declare domain: { zone }',
		])
		expect(
			infraProblems({
				...WITHOUT_PAGES,
				blueprint: amplify({
					apex: true,
					app: 'blueprint',
				}),
			}),
		).toEqual([
			'blueprint.apex: only one of pages answers at the zone itself — take it out of blueprint',
		])
	})

	it('refuses a host another piece has: its subdomain, the www of apex, one stage spelling another', () => {
		const siteAt = (subdomain: string): InfraDeclaration => ({
			...LANDING,
			sites: {
				...ACME.sites,
				console: site({
					app: 'console',
					subdomain,
				}),
			},
		})

		expect(infraProblems(siteAt('landing'))).toEqual([
			"pages.landing.subdomain: landing is already sites.console's",
		])
		expect(infraProblems(siteAt('www'))).toEqual([
			"pages.landing: www.acme.com (prd) is already sites.console's (prd) — one host, one piece",
		])
		expect(infraProblems(siteAt('dev-landing'))).toEqual([
			"pages.landing: dev-landing.acme.com (dev) is already sites.console's (prd) — one host, one piece",
		])
		// Two apps of one folder is a clash as well.
		expect(
			infraProblems(
				withPages({
					landing: amplify({
						app: 'console',
						subdomain: 'landing',
					}),
				}),
			),
		).toEqual([
			'pages.landing.app: apps/console is already deployed by sites.console',
		])
	})

	it('is an item of the architecture document, at the host of each stage', () => {
		const itemsOf = (declaration: InfraDeclaration) =>
			infraArchitectureOf(declaration).items

		expect(itemsOf(LANDING).find(({ id }) => id === 'page:landing')).toEqual({
			app: 'landing',
			id: 'page:landing',
			kind: 'amplify',
			stages: {
				dev: {
					branch: 'main',
					host: 'dev-landing.acme.com',
					secrets: [],
				},
				prd: {
					branch: 'main',
					host: 'acme.com',
					secrets: [],
				},
				stg: {
					branch: 'main',
					host: 'stg-landing.acme.com',
					secrets: [],
				},
			},
		})
		expect(itemsOf(LANDING_OFF)).toEqual(itemsOf(WITHOUT_PAGES))
	})
})

describe('checkInfra with a page', () => {
	const roots: string[] = []

	afterEach(() => {
		for (const root of roots.splice(0)) {
			rmSync(root, {
				force: true,
				recursive: true,
			})
		}
	})

	it('looks for it under apps/', () => {
		const root = mkdtempSync(join(tmpdir(), 'infra-pages-'))

		roots.push(root)

		for (const app of [
			'api',
			'auth',
			'backoffice',
			'blueprint',
			'console',
			'customer',
		]) {
			mkdirSync(join(root, 'apps', app), {
				recursive: true,
			})
			writeFileSync(join(root, 'apps', app, 'package.json'), '{}')
		}

		expect(checkInfra(root, LANDING)).toEqual([
			'infra/infra.ts: deploys apps/landing (amplify), which is not a project folder (no package.json)',
		])

		mkdirSync(join(root, 'apps', 'landing'))
		writeFileSync(join(root, 'apps', 'landing', 'package.json'), '{}')

		expect(checkInfra(root, LANDING)).toEqual([])
	})
})

describe("a page's build spec", () => {
	it("is the blueprint's, with the page's own folder, commit and secrets", () => {
		const [, landing] = amplifyPieces(LANDING)
		const declared = amplify({
			app: 'landing',
		})

		if (!landing) {
			throw new Error('no landing')
		}

		expect(amplifyBuildSpec(landing)).toBe(
			blueprintBuildSpec(declared)
				.replaceAll('BLUEPRINT_COMMIT', 'PAGE_COMMIT')
				.replaceAll('BLUEPRINT_SECRETS', 'PAGE_SECRETS')
				.replaceAll('blueprint secret', 'landing secret'),
		)
	})
})

describe('bootstrap with a page', {
	timeout: PULUMI_PROGRAM_TIMEOUT_MILLISECONDS,
}, () => {
	it('makes its app in every stage beside the blueprint, and www redirect to the zone in prd alone', async () => {
		const { outputs, registered } = await bootstrap(LANDING)

		expect(
			ofType(registered, 'aws:amplify/app:App')
				.map((entry) => entry.name)
				.sort(),
		).toEqual([
			'dev-acme-blueprint',
			'dev-acme-landing',
			'prd-acme-blueprint',
			'prd-acme-landing',
			'stg-acme-blueprint',
			'stg-acme-landing',
		])
		expect(
			ofType(registered, 'aws:amplify/app:App')
				.filter((entry) => 'customRules' in entry.inputs)
				.map((entry) => [
					entry.name,
					entry.inputs.customRules,
				]),
		).toEqual([
			[
				'prd-acme-landing',
				[
					{
						source: 'https://www.acme.com',
						status: '301',
						target: 'https://acme.com',
					},
				],
			],
		])
		expect(
			named(
				registered,
				'aws:ssm/parameter:Parameter',
				'prd-acme-landing-app-id',
			),
		).toMatchObject({
			name: '/prd/acme/LANDING_AMPLIFY_APP_ID',
			value: {
				value: 'prd-acme-landing-id',
			},
		})
		expect(await resolvedValue(outputs.pageApps?.landing?.dev)).toBe(
			'dev-acme-landing-id',
		)
	})

	it('changes nothing else of what bootstrap makes, but the grants of the page', async () => {
		const linesOf = (registered: Registered[]) =>
			registered
				.filter(({ name }) => !name.includes('landing'))
				.filter(({ name }) => !/-deploy-(guardrails|publish)$/.test(name))
				.map((entry) => JSON.stringify(entry))
				.sort()
		const before = await bootstrap(WITHOUT_PAGES)
		const after = await bootstrap(LANDING)

		expect(linesOf(after.registered)).toEqual(linesOf(before.registered))
		expect(before.outputs.pageApps).toBeUndefined()
	})

	it("lets each stage's role build its own apps only, and denies every other app", async () => {
		const { registered } = await bootstrap(LANDING)

		for (const stage of [
			'dev',
			'stg',
			'prd',
		]) {
			const statements = [
				'publish',
				'guardrails',
			].flatMap(
				(policy) =>
					(
						JSON.parse(
							String(
								named(
									registered,
									'aws:iam/policy:Policy',
									`${stage}-acme-deploy-${policy}`,
								)?.policy,
							),
						) as {
							Statement: {
								NotResource?: string[]
								Resource?: string[]
								Sid: string
							}[]
						}
					).Statement,
			)
			const jobs = [
				'blueprint',
				'landing',
			].map(
				(app) =>
					`arn:aws:amplify:us-east-1:123456789012:apps/${stage}-acme-${app}-id/branches/main/jobs/*`,
			)

			expect(
				statements.find(({ Sid }) => Sid === 'BlueprintJobs')?.Resource,
			).toEqual(jobs)
			expect(
				statements.find(({ Sid }) => Sid === 'NoOtherBlueprintJobs')
					?.NotResource,
			).toEqual(jobs)
			expect(
				statements.find(({ Sid }) => Sid === 'BlueprintDomain')?.Resource,
			).toEqual([
				`arn:aws:amplify:us-east-1:123456789012:apps/${stage}-acme-blueprint-id/domains/*`,
				`arn:aws:amplify:us-east-1:123456789012:apps/${stage}-acme-landing-id/domains/*`,
			])
		}
	})

	it('gives prd the zone, its www and their validation records, and the others the host of the stage', () => {
		const added = (stage: Stage) =>
			stageHostNames(LANDING, stage).filter(
				(host) => !stageHostNames(WITHOUT_PAGES, stage).includes(host),
			)

		expect(added('dev')).toEqual([
			'_*.dev-landing.acme.com',
			'dev-landing.acme.com',
		])
		expect(added('prd')).toEqual([
			'_*.www.acme.com',
			`_${'?'.repeat(31)}.acme.com`,
			`_${'?'.repeat(32)}.acme.com`,
			'acme.com',
			'www.acme.com',
		])
	})

	it('keeps the app of a page that is off where an earlier bootstrap made it, and creates no other', async () => {
		const { shell } = fakeShell({
			'aws amplify list-apps': 'dev-acme-landing\tother-app\n',
		})

		expect(await keptPageStages(LANDING, shell)).toEqual({})

		const kept = await keptPageStages(LANDING_OFF, shell)

		expect(kept).toEqual({
			landing: [
				'dev',
			],
		})

		const declaration = withKeptAmplifyApps(LANDING_OFF, {
			blueprint: [],
			pages: kept,
		})
		const { registered } = await bootstrap(declaration, kept)

		expect(
			ofType(registered, 'aws:amplify/app:App')
				.map((entry) => entry.name)
				.filter((name) => name.endsWith('landing')),
		).toEqual([
			'dev-acme-landing',
		])
		expect(
			withKeptAmplifyApps(LANDING_OFF, {
				blueprint: [],
				pages: {},
			}),
		).toEqual(enabledInfra(LANDING_OFF))
	})

	it('asks for the token only while an app is missing, naming whose', async () => {
		const missing = fakeShell({
			'aws amplify list-apps':
				'dev-acme-blueprint stg-acme-blueprint prd-acme-blueprint dev-acme-landing',
			'aws ssm get-parameters': 'None',
		})
		const failure = blueprintAccessToken(LANDING, missing.shell)

		await expect(failure).rejects.toThrow(
			"stg-acme-landing, prd-acme-landing: pages.landing's Amplify app is created connected to GitHub, which takes a personal access token once.",
		)
		await expect(failure).rejects.not.toThrow("the blueprint's")

		const complete = fakeShell({
			'aws amplify list-apps': [
				'blueprint',
				'landing',
			]
				.flatMap((app) =>
					[
						'dev',
						'stg',
						'prd',
					].map((stage) => `${stage}-acme-${app}`),
				)
				.join(' '),
			'aws ssm get-parameters': 'None',
		})

		expect(await blueprintAccessToken(LANDING, complete.shell)).toBeUndefined()
	})
})

describe('up with a page', {
	timeout: PULUMI_PROGRAM_TIMEOUT_MILLISECONDS,
}, () => {
	it('connects its branch and its host, the zone and www in prd, and writes its address', async () => {
		const development = await deploy(LANDING, 'dev')
		const production = await deploy(LANDING, 'prd')
		const association = ({ registered }: typeof production, stage: string) =>
			named(
				registered,
				'aws:amplify/domainAssociation:DomainAssociation',
				`${stage}-acme-landing`,
			)

		expect(association(development, 'dev')).toMatchObject({
			domainName: 'dev-landing.acme.com',
			subDomains: [
				{
					branchName: 'main',
					prefix: '',
				},
			],
		})
		expect(association(production, 'prd')).toMatchObject({
			appId: 'value-of-/prd/acme/LANDING_AMPLIFY_APP_ID',
			domainName: 'acme.com',
			subDomains: [
				{
					branchName: 'main',
					prefix: '',
				},
				{
					branchName: 'main',
					prefix: 'www',
				},
			],
		})
		expect(
			named(
				production.registered,
				'aws:amplify/branch:Branch',
				'prd-acme-landing',
			),
		).toMatchObject({
			appId: 'value-of-/prd/acme/LANDING_AMPLIFY_APP_ID',
			environmentVariables: {
				PAGE_SECRETS: 'API_URL',
			},
			stage: 'PRODUCTION',
		})
		expect(
			named(
				production.registered,
				'aws:ssm/parameter:Parameter',
				'prd-acme-parameter-landing-url',
			),
		).toMatchObject({
			name: '/prd/acme/LANDING_URL',
			value: {
				value: 'https://acme.com',
			},
		})
		expect(await resolvedValue(production.outputs.pages?.landing?.appId)).toBe(
			'value-of-/prd/acme/LANDING_AMPLIFY_APP_ID',
		)
	})

	it("gives the page the API's address, the API the page's, and the blueprint neither", async () => {
		const { registered } = await deploy(LANDING, 'prd')
		const branchOf = (app: string) =>
			named(registered, 'aws:amplify/branch:Branch', `prd-acme-${app}`)
				?.environmentVariables
		const parameterOf = (key: string) =>
			named(
				registered,
				'aws:ssm/parameter:Parameter',
				`prd-acme-parameter-${key}`,
			)

		expect(branchOf('landing')).toMatchObject({
			API_URL: 'https://api.acme.com',
		})
		expect(branchOf('blueprint')).not.toHaveProperty('API_URL')
		expect(parameterOf('landing-origin')).toMatchObject({
			name: '/prd/acme/LANDING_ORIGIN',
			value: {
				value: 'https://acme.com',
			},
		})
		expect(parameterOf('blueprint-origin')).toBeUndefined()
		expect(
			JSON.stringify(
				ofType(registered, 'aws:ecs/taskDefinition:TaskDefinition'),
			),
		).toContain('LANDING_ORIGIN')
	})

	it('hands a page its plain values: the ones the stage writes, and the others from SSM', async () => {
		const declaration = withPages({
			landing: amplify({
				app: 'landing',
				variables: [
					'CONSOLE_ORIGIN',
					'CONTACT_EMAIL',
				],
			}),
		})
		const { registered } = await deploy(declaration, 'dev')
		const branch = named(
			registered,
			'aws:amplify/branch:Branch',
			'dev-acme-landing',
		)

		expect(branch?.environmentVariables).toEqual({
			API_URL: 'https://dev-api.acme.com',
			CONSOLE_ORIGIN: 'https://dev-console.acme.com',
			CONTACT_EMAIL: 'value-of-/dev/acme/CONTACT_EMAIL',
			PAGE_SECRETS: 'API_URL CONSOLE_ORIGIN CONTACT_EMAIL',
		})

		const [, landing] = amplifyPieces(declaration)

		expect(landing && amplifySettings(landing.declared, declaration)).toEqual([
			'CONTACT_EMAIL',
		])
	})

	it('refuses a variable that names a secret, is no name, or is the blueprint’s', () => {
		expect(
			infraProblems({
				...withPages({
					landing: amplify({
						app: 'landing',
						variables: [
							'contact-email',
							'STRIPE_SECRET_KEY',
						],
					}),
				}),
				blueprint: amplify({
					app: 'blueprint',
					variables: [
						'CONTACT_EMAIL',
					],
				}),
			}),
		).toEqual([
			'blueprint.variables: only one of pages takes them — take them out of blueprint',
			'pages.landing.variables: expected an environment name, got "contact-email"',
			'pages.landing.variables: STRIPE_SECRET_KEY names a secret, and every visitor reads what a page prints',
		])
	})

	it('tells the API where a page that is off will live, and where one without a domain does', async () => {
		const originIn = async (declaration: InfraDeclaration) =>
			named(
				(await deploy(declaration, 'dev')).registered,
				'aws:ssm/parameter:Parameter',
				'dev-acme-parameter-landing-origin',
			)?.value

		expect(await originIn(LANDING_OFF)).toMatchObject({
			value: 'https://dev-landing.acme.com',
		})
		expect(
			await originIn(
				withPages(
					{
						landing: amplify({
							app: 'landing',
						}),
					},
					{
						...WITHOUT_PAGES,
						domain: undefined,
					},
				),
			),
		).toMatchObject({
			value:
				'https://main.value-of-/dev/acme/LANDING_AMPLIFY_APP_ID.amplifyapp.com',
		})
	})

	it('adds only the resources of the page to a stage, and its address to what the API reads', async () => {
		const lines = (registered: Registered[]) =>
			registered
				.filter(({ name }) => !name.includes('landing'))
				.map((entry) =>
					JSON.stringify(entry)
						.replaceAll(/\{[^{}]*LANDING_ORIGIN[^{}]*\},?/g, '')
						.replaceAll(/,?\\?"[^"]*LANDING_ORIGIN\\?"/g, ''),
				)
				.sort()
		const before = await deploy(WITHOUT_PAGES, 'dev')
		const after = await deploy(LANDING, 'dev')

		expect(lines(after.registered)).toEqual(lines(before.registered))
		expect(before.outputs).not.toHaveProperty('pages')
	})

	it('stops before Pulumi while its app or a secret of it is missing', async () => {
		const present = [
			...ACME.secrets,
			'BLUEPRINT_PASSWORD',
			'BLUEPRINT_SESSION_SECRET',
			'BLUEPRINT_AMPLIFY_APP_ID',
		].map((name) => `/dev/acme/${name}`)
		const { context } = contextOf(LANDING, {
			'aws ssm get-parameters': JSON.stringify(present),
		})

		await expect(upCommand(context, 'dev', 'abc123')).rejects.toThrow(
			"/dev/acme/LANDING_AMPLIFY_APP_ID is missing: pages.landing's Amplify app is created by turystack-infra bootstrap",
		)

		const withSecret = contextOf(
			withPages({
				landing: amplify({
					app: 'landing',
					secrets: [
						'ANTHROPIC_API_KEY',
					],
				}),
			}),
			{
				'aws ssm get-parameters': JSON.stringify(present),
			},
		)

		await expect(
			upCommand(withSecret.context, 'dev', 'abc123'),
		).rejects.toThrow('ANTHROPIC_API_KEY')
	})
})

describe('deployPageCommand', () => {
	it("builds the commit on the page's own app, under its own names", async () => {
		const { commands, context, lines } = contextOf(LANDING, {
			'aws amplify get-branch': '{}',
			'aws amplify get-job': 'SUCCEED\n',
			'aws amplify start-job': '7\n',
		})

		await deployPageCommand(context, 'prd', {
			page: 'landing',
			sha: SHA,
		})

		expect(commands[0]).toContain('--app-id app-landing')
		expect(commands[2]).toContain(
			`--commit-message turystack-infra deploy-page landing ${SHA}`,
		)
		expect(lines).toEqual([
			`landing: Amplify job 7 of app-landing/main builds ${SHA}`,
			'landing: job 7 succeeded',
		])
	})

	it('refuses a page that is not declared, or is off', async () => {
		const command = (declaration: InfraDeclaration, page: string) =>
			deployPageCommand(contextOf(declaration, {}).context, 'prd', {
				page,
				sha: SHA,
			})

		await expect(command(LANDING, 'careers')).rejects.toThrow(
			'--page careers: expected one of landing',
		)
		await expect(command(enabledInfra(LANDING_OFF), 'landing')).rejects.toThrow(
			'--page landing: infra/infra.ts has no page on',
		)
	})
})
