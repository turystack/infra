import { describe, expect, it } from 'vitest'

import { ACME, ACME_FUNCTIONS } from './__fixtures__/declaration.js'
import {
	mockPulumi,
	ofType,
	type Registered,
	resolvedValue,
	settle,
} from './__fixtures__/mocks.js'
import { infraArchitectureOf } from './architecture.js'
import {
	blueprintAccessToken,
	keptBlueprintStages,
	type Shell,
	upCommand,
} from './commands.js'
import {
	amplify,
	enabledInfra,
	type InfraDeclaration,
	infraProblems,
	realtime,
	type SiteDeclaration,
	service,
	site,
	workers,
} from './declaration.js'
import { e2eParameterKeys } from './names.js'
import { sharedProgram, stageHostNames } from './shared-program.js'
import { stageProgram } from './stage-program.js'

const PULUMI_PROGRAM_TIMEOUT_MILLISECONDS = 60_000

const ON: InfraDeclaration = {
	...ACME,
	domain: {
		zone: 'acme.com',
	},
	workers: workers({
		app: 'workers',
	}),
}

/** `ON` with the named pieces off: `blueprint`, `workers`, `api`, or a site. */
function off(...names: string[]): InfraDeclaration {
	const turn = <TPiece extends object>(name: string, piece: TPiece): TPiece =>
		names.includes(name)
			? {
					...piece,
					enabled: false,
				}
			: piece

	return {
		...ON,
		api: turn('api', ON.api as NonNullable<InfraDeclaration['api']>),
		blueprint: turn(
			'blueprint',
			ON.blueprint as NonNullable<InfraDeclaration['blueprint']>,
		),
		sites: Object.fromEntries(
			Object.entries(ON.sites).map(([name, entry]) => [
				name,
				turn<SiteDeclaration>(name, entry),
			]),
		),
		workers: turn(
			'workers',
			ON.workers as NonNullable<InfraDeclaration['workers']>,
		),
	}
}

const EVERY_SITE = Object.keys(ON.sites)

async function deploy(declaration: InfraDeclaration): Promise<Registered[]> {
	const registered = mockPulumi('dev')
	const outputs = await stageProgram(enabledInfra(declaration), 'dev', {
		apiImage: 'abc123',
	})()

	await resolvedValue(outputs.apiUrl)
	await settle(registered)

	return registered
}

/** What the stage writes to SSM, by the last part of its name. */
function written(registered: Registered[]): Record<string, unknown> {
	return Object.fromEntries(
		ofType(registered, 'aws:ssm/parameter:Parameter').map((entry) => [
			String(entry.inputs.name).split('/').at(-1),
			entry.inputs.value,
		]),
	)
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

describe('enabled in the declaration', () => {
	it('is left out unless written, and carried as written by each constructor', () => {
		expect(
			[
				ACME.api,
				ACME.blueprint,
				ACME_FUNCTIONS.workers,
				...Object.values(ACME.sites),
			].filter((piece) => piece && 'enabled' in piece),
		).toEqual([])

		const options = {
			app: 'some',
			enabled: false,
		}

		for (const piece of [
			amplify(options),
			service({
				...options,
				migrate: 'migrate',
			}),
			site(options),
			workers(options),
		]) {
			expect(piece.enabled).toBe(false)
		}
	})

	it('changes nothing when every piece is on', () => {
		expect(enabledInfra(ACME)).toEqual(ACME)
		expect(enabledInfra(ACME_FUNCTIONS)).toEqual(ACME_FUNCTIONS)
	})

	it('refuses what is not a boolean, naming the entry', () => {
		expect(
			infraProblems({
				...ON,
				blueprint: {
					...ON.blueprint,
					enabled: 'no',
				},
				sites: {
					...ON.sites,
					console: {
						...ON.sites.console,
						enabled: 0,
					},
				},
			}),
		).toEqual([
			'sites.console.enabled: expected true or false, got 0',
			'blueprint.enabled: expected true or false, got "no"',
		])
	})

	it('accepts the blueprint, the workers, a site, or the API with its sites off', () => {
		for (const declaration of [
			off('blueprint'),
			off('workers'),
			off('console'),
			off('api', ...EVERY_SITE),
			off(...EVERY_SITE),
			off('api', 'blueprint', 'workers', ...EVERY_SITE),
		]) {
			expect(infraProblems(declaration)).toEqual([])
		}
	})

	it('refuses what cannot run without the piece that is off, saying which line to change', () => {
		expect(infraProblems(off('api', 'auth', 'backoffice', 'customer'))).toEqual(
			[
				"api: enabled: false, but sites.console reads the API's address from /config.json — set enabled: false there too, or turn api on",
			],
		)
		expect(infraProblems(off('auth'))).toEqual([
			'sites.auth: enabled: false, but sites.backoffice, sites.console, sites.customer send people to it to sign in — set enabled: false there too, or turn sites.auth on',
		])
		expect(
			infraProblems({
				...off('console'),
				domain: undefined,
			}),
		).toEqual([
			'sites.console: enabled: false, but the API reads its address (CONSOLE_ORIGIN), and without a domain only a deployed site has one — declare domain: { zone }, or turn sites.console on',
		])
		expect(
			infraProblems({
				...off('workers'),
				api: ACME_FUNCTIONS.api,
				realtime: realtime({
					authorizer: {
						bundle: 'dist/realtime-authorizer.mjs',
					},
				}),
			}),
		).toEqual([
			"workers: enabled: false, but realtime's authorizer runs as the workers' role, from their artifact — take realtime out, or turn workers on",
			"workers: enabled: false, but api.runtime 'serverless' deploys with the workers' grants — change the runtime, or turn workers on",
		])
	})

	it('leaves what is off out of the architecture document', () => {
		const ids = (declaration: InfraDeclaration) =>
			infraArchitectureOf(declaration).items.map((item) => item.id)

		expect(ids(off('blueprint', 'console', 'workers'))).toEqual(
			ids(ON).filter(
				(id) =>
					![
						'blueprint',
						'site:console',
						'workers',
					].includes(id),
			),
		)
	})
})

describe('a stage with a piece off', {
	timeout: PULUMI_PROGRAM_TIMEOUT_MILLISECONDS,
}, () => {
	it('has no resource of the blueprint, and every other one it had', async () => {
		const names = (registered: Registered[]) =>
			registered.map((entry) => `${entry.type} ${entry.name}`).sort()
		const before = names(await deploy(ON))
		const after = names(await deploy(off('blueprint')))
		const removed = before.filter((name) => !after.includes(name))

		expect(after.filter((name) => !before.includes(name))).toEqual([])
		expect(removed).toHaveLength(3)
		expect(removed.every((name) => /blueprint/i.test(name))).toBe(true)
	})

	it('has no role and no security group of the workers', async () => {
		const registered = await deploy(off('workers'))

		expect(
			registered.filter((entry) => entry.name.includes('workers')),
		).toEqual([])
		expect(Object.keys(written(registered))).not.toContain('WORKERS_ROLE_ARN')
	})

	it('has no bucket nor host of a site, and still tells the API where it will live', async () => {
		const registered = await deploy(off('console'))

		expect(
			ofType(registered, 'aws:cloudfront/distribution:Distribution'),
		).toHaveLength(3)
		expect(
			registered.filter(
				(entry) =>
					entry.type !== 'aws:ssm/parameter:Parameter' &&
					/console/.test(
						JSON.stringify([
							entry.name,
							entry.type.startsWith('aws:s3/bucketObject')
								? ''
								: entry.inputs.name,
						]),
					),
			),
		).toEqual([])
		expect(written(registered).CONSOLE_ORIGIN).toMatchObject({
			value: 'https://dev-console.acme.com',
		})
		expect(e2eParameterKeys(enabledInfra(off('console')))).toEqual(
			e2eParameterKeys(ON),
		)
	})

	it('keeps the database and runs no API and no migration', async () => {
		const registered = await deploy(off('api', ...EVERY_SITE))

		expect(ofType(registered, 'aws:rds/instance:Instance')).toHaveLength(1)
		expect(ofType(registered, 'aws:ecs/taskDefinition:TaskDefinition')).toEqual(
			[],
		)
		expect(ofType(registered, 'aws:apigatewayv2/api:Api')).toEqual([])
	})
})

describe('bootstrap and up with the blueprint off', {
	timeout: PULUMI_PROGRAM_TIMEOUT_MILLISECONDS,
}, () => {
	it('asks for no token and creates no Amplify app', async () => {
		const { commands, shell } = fakeShell({})
		const declaration = enabledInfra(off('blueprint'))

		expect(await blueprintAccessToken(declaration, shell)).toBeUndefined()
		expect(commands).toEqual([])
		expect(await keptBlueprintStages(off('blueprint'), shell)).toEqual([])
		expect(await bootstrappedApps(declaration)).toEqual([])
	})

	it('keeps the apps an earlier bootstrap made, and creates none for the other stages', async () => {
		const { shell } = fakeShell({
			'aws amplify list-apps': 'dev-acme-blueprint\tother-app\n',
		})

		expect(await keptBlueprintStages(ON, shell)).toEqual([])

		const kept = await keptBlueprintStages(off('blueprint'), shell)

		expect(kept).toEqual([
			'dev',
		])
		expect(await bootstrappedApps(ON, kept)).toEqual([
			'dev-acme-blueprint',
		])
	})

	it('puts no secret of the blueprint among what up asks for', async () => {
		const { commands, shell } = fakeShell({
			'aws ssm get-parameters': JSON.stringify([
				...ACME.secrets.map((name) => `/dev/acme/${name}`),
				'/sst/bootstrap',
			]),
		})
		const deployed: string[] = []

		await upCommand(
			{
				declaration: enabledInfra(off('blueprint')),
				engine: {
					drift: async () => false,
					outputs: async () => ({}),
					preview: async () => ({
						changes: false,
						summary: '',
					}),
					up: async (stage) => {
						deployed.push(stage)

						return {}
					},
				},
				fetch,
				log: () => undefined,
				shell,
				sleep: async () => undefined,
			},
			'dev',
			'abc123',
		)

		expect(deployed).toEqual([
			'dev',
		])
		expect(commands.join('\n')).not.toMatch(/BLUEPRINT/)
	})

	it("keeps a site's host in the stage's grants, so turning it on needs no bootstrap", () => {
		expect(stageHostNames(enabledInfra(off('console')), 'dev')).toEqual(
			stageHostNames(ON, 'dev'),
		)
	})
})

/** The Amplify apps `bootstrap` registers. */
async function bootstrappedApps(
	declaration: InfraDeclaration,
	blueprintStages?: readonly string[],
): Promise<string[]> {
	const registered = mockPulumi('shared')
	const outputs = await sharedProgram(declaration, {
		blueprintStages,
		repository: 'acme-org/acme',
		secretsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/state',
		subjectPrefix: 'repo:acme-org@11/acme@22',
	})()

	await resolvedValue(outputs.previewRole)
	await settle(registered)

	return ofType(registered, 'aws:amplify/app:App').map((entry) => entry.name)
}
