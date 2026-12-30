import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { readApiVariables, readsStorage } from './api-variables.js'
import {
	type InfraDeclaration,
	infraProblems,
	isEnabled,
} from './declaration.js'
import { readPublicStoragePaths } from './storage-contexts.js'

/** Where the blueprint is when the root `package.json` does not say. */
export const DEFAULT_BLUEPRINT = 'blueprint'

/** Where projects made before the blueprint moved to the root keep it. */
export const LEGACY_BLUEPRINT = 'apps/blueprint'

/**
 * The blueprint's folder: the root `package.json`'s `turystack.blueprint`
 * (a relative path inside the repository); without it `blueprint`, unless
 * the repository has no `blueprint/` and still has `apps/blueprint/`. The
 * same rule the gates read (`@turystack/proof-mode-gates`).
 */
export function resolveBlueprintFolder(root: string): string {
	let configured: unknown

	try {
		const manifest = JSON.parse(
			readFileSync(join(root, 'package.json'), 'utf8'),
		) as {
			turystack?: {
				blueprint?: unknown
			}
		}

		configured = manifest.turystack?.blueprint
	} catch {
		configured = undefined
	}

	if (typeof configured === 'string') {
		const folder = configured.trim().replace(/^\.\//, '').replace(/\/+$/, '')
		const inside =
			folder !== '' &&
			!folder.startsWith('/') &&
			!folder.split('/').some((segment) => segment === '..' || segment === '')

		if (inside) {
			return folder
		}
	}

	const atDefault = existsSync(join(root, DEFAULT_BLUEPRINT))

	if (atDefault) {
		return DEFAULT_BLUEPRINT
	}

	return existsSync(join(root, LEGACY_BLUEPRINT))
		? LEGACY_BLUEPRINT
		: DEFAULT_BLUEPRINT
}

/** Where a repository declares its infrastructure, from its root. */
export const INFRA_FILE = 'infra/infra.ts'

/**
 * Reads `infra/infra.ts` by importing it: Node strips its types (22.18 and
 * later), and its `@turystack/infra` import resolves from the repository's
 * own `node_modules` — to this package's entry, which loads no Pulumi.
 */
export async function loadInfra(root: string): Promise<unknown> {
	const file = join(root, INFRA_FILE)

	if (!existsSync(file)) {
		throw new Error(
			`${INFRA_FILE} not found in ${root} — every Turystack repository declares its infrastructure there`,
		)
	}

	const loaded = (await import(pathToFileURL(file).href)) as {
		default?: unknown
	}

	return loaded.default
}

/**
 * The declaration as written — a piece that is off included, which
 * `enabledInfra` takes out — or an error listing everything wrong with it.
 */
export async function loadValidInfra(root: string): Promise<InfraDeclaration> {
	const loaded = await loadInfra(root)
	const problems = infraProblems(loaded)

	if (problems.length > 0) {
		throw new Error(
			[
				`${INFRA_FILE} is not a valid declaration:`,
				...problems.map((problem) => `  ${problem}`),
			].join('\n'),
		)
	}

	const declaration = loaded as InfraDeclaration
	const api =
		declaration.api && isEnabled(declaration.api) ? declaration.api : undefined

	if (api && !declaration.storage && readsStorage(root, api.app)) {
		throw new Error(
			`${INFRA_FILE} declares no storage, and apps/${api.app} reads BUCKET_NAME: it would not boot — add storage: storage()`,
		)
	}

	return {
		...declaration,
		...(api && {
			api: {
				...api,
				variables: readApiVariables(root, api.app),
			},
		}),
		...(api &&
			declaration.storage && {
				storage: {
					...declaration.storage,
					publicPaths: readPublicStoragePaths(root, api.app),
				},
			}),
		...(declaration.blueprint && {
			blueprint: {
				...declaration.blueprint,
				folder: declaration.blueprint.folder ?? resolveBlueprintFolder(root),
			},
		}),
	}
}
