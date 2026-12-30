import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { amplifyAppRoot, amplifyPieces } from './amplify.js'
import { deployedApps, type InfraDeclaration } from './declaration.js'
import { INFRA_FILE } from './load.js'

/**
 * Everything that keeps the declaration from deploying this repository,
 * one line each: an app it deploys that has no folder. Which apps must be
 * deployed is the pipeline's to say — `turystack-pipeline check` holds every
 * deployable app of `pipeline/pipeline.ts` to an entry here.
 */
export function checkInfra(
	root: string,
	declaration: InfraDeclaration,
): string[] {
	const amplifyFolders = new Map(
		amplifyPieces(declaration).map(({ declared }) => [
			declared.app,
			amplifyAppRoot(declared),
		]),
	)

	return deployedApps(declaration)
		.map(({ app, kind }) => ({
			folder: amplifyFolders.get(app) ?? `apps/${app}`,
			kind,
		}))
		.filter(({ folder }) => !existsSync(join(root, folder, 'package.json')))
		.map(
			({ folder, kind }) =>
				`${INFRA_FILE}: deploys ${folder} (${kind}), which is not a project folder (no package.json)`,
		)
}
