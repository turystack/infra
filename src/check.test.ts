import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ACME } from './__fixtures__/declaration.js'
import { checkInfra } from './check.js'
import { loadInfra, loadValidInfra, resolveBlueprintFolder } from './load.js'

const roots: string[] = []

function repository(apps: string[]): string {
	const root = mkdtempSync(join(tmpdir(), 'infra-check-'))

	roots.push(root)

	for (const app of apps) {
		mkdirSync(join(root, 'apps', app), {
			recursive: true,
		})
		writeFileSync(join(root, 'apps', app, 'package.json'), '{}')
	}

	return root
}

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, {
			force: true,
			recursive: true,
		})
	}
})

/** The API's config schema, which names the project's own variables. */
function writeApiSchema(root: string): void {
	const folder = join(root, 'apps', 'api', 'src', 'config')

	mkdirSync(folder, {
		recursive: true,
	})
	writeFileSync(
		join(folder, 'config.schema.ts'),
		"export const configSchema = defineConfigSchema({ ...envSchema('STAGE'), PARTNER_KEY: z.string() })\n",
	)
}

describe('checkInfra', () => {
	it('passes when every app it deploys has a folder', () => {
		expect(
			checkInfra(
				repository([
					'api',
					'auth',
					'backoffice',
					'blueprint',
					'console',
					'customer',
				]),
				ACME,
			),
		).toEqual([])
	})

	it('names each app it deploys that has no folder', () => {
		expect(
			checkInfra(
				repository([
					'api',
					'auth',
					'backoffice',
					'blueprint',
				]),
				ACME,
			),
		).toEqual([
			'infra/infra.ts: deploys apps/console (site), which is not a project folder (no package.json)',
			'infra/infra.ts: deploys apps/customer (site), which is not a project folder (no package.json)',
		])
	})
})

describe('loadInfra', () => {
	it('imports infra/infra.ts, and refuses a missing or invalid one', async () => {
		const root = repository([])

		await expect(loadInfra(root)).rejects.toThrow('infra/infra.ts not found')

		mkdirSync(join(root, 'infra'))
		writeFileSync(
			join(root, 'infra', 'infra.ts'),
			"export default { project: 'Acme' }\n",
		)

		await expect(loadValidInfra(root)).rejects.toThrow(
			"infra/infra.ts is not a valid declaration:\n  project: expected a lowercase name of at most 16 characters ('acme')",
		)

		// A module is imported once per path: the valid one lives elsewhere.
		const valid = repository([])

		mkdirSync(join(valid, 'infra'))
		writeFileSync(
			join(valid, 'infra', 'infra.ts'),
			`export default ${JSON.stringify(ACME)}\n`,
		)

		await expect(loadValidInfra(valid)).rejects.toThrow(
			"the API's config schema is in none of",
		)

		writeApiSchema(valid)

		expect(await loadValidInfra(valid)).toEqual({
			...ACME,
			api: ACME.api && {
				...ACME.api,
				variables: [
					{
						name: 'PARTNER_KEY',
						optional: false,
					},
				],
			},
			blueprint: ACME.blueprint && {
				...ACME.blueprint,
				folder: 'blueprint',
			},
		})
	})
})

describe('the blueprint folder', () => {
	it("is the root package.json's, else blueprint, else apps/blueprint when only that one exists", () => {
		const root = repository([])

		expect(resolveBlueprintFolder(root)).toBe('blueprint')

		mkdirSync(join(root, 'apps', 'blueprint'), {
			recursive: true,
		})
		expect(resolveBlueprintFolder(root)).toBe('apps/blueprint')

		mkdirSync(join(root, 'blueprint'))
		expect(resolveBlueprintFolder(root)).toBe('blueprint')

		writeFileSync(
			join(root, 'package.json'),
			JSON.stringify({
				turystack: {
					blueprint: 'docs/site/',
				},
			}),
		)
		expect(resolveBlueprintFolder(root)).toBe('docs/site')

		writeFileSync(
			join(root, 'package.json'),
			JSON.stringify({
				turystack: {
					blueprint: '../outside',
				},
			}),
		)
		expect(resolveBlueprintFolder(root)).toBe('blueprint')
	})

	it('is where loadValidInfra points the blueprint, and where checkInfra looks for it', async () => {
		const root = repository([
			'api',
			'auth',
			'backoffice',
			'console',
			'customer',
		])

		mkdirSync(join(root, 'infra'))
		writeFileSync(
			join(root, 'infra', 'infra.ts'),
			`export default ${JSON.stringify(ACME)}\n`,
		)
		mkdirSync(join(root, 'blueprint'))
		writeApiSchema(root)

		const loaded = await loadValidInfra(root)

		expect(loaded.blueprint?.folder).toBe('blueprint')
		expect(checkInfra(root, loaded)).toEqual([
			'infra/infra.ts: deploys blueprint (amplify), which is not a project folder (no package.json)',
		])

		writeFileSync(join(root, 'blueprint', 'package.json'), '{}')

		expect(checkInfra(root, loaded)).toEqual([])
	})
})
