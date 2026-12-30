import type { Stage } from '@turystack/nestjs-config/env'

import type { AmplifyDeclaration, InfraDeclaration } from './declaration.js'
import { hostName, pageParameters, siteParameter } from './names.js'

/**
 * The branch variable `deploy-blueprint` sets to the commit it asks Amplify
 * to build. Amplify's `StartJob` with job type `RELEASE` "starts a new job
 * with the latest change from the specified branch" (Amplify API reference,
 * `StartJob`); its `commitId` is only recorded on the job. The build spec
 * checks this commit out and fails when it cannot, so a stage is built from
 * the commit the pipeline named and never from a newer head of the branch.
 */
export const BLUEPRINT_COMMIT_VARIABLE = 'BLUEPRINT_COMMIT'

/** {@link BLUEPRINT_COMMIT_VARIABLE} of a page, set by `deploy-page`. */
export const PAGE_COMMIT_VARIABLE = 'PAGE_COMMIT'

/**
 * What Amplify reads to find the app in the monorepo; it "must exist, and
 * have the same value as" the build spec's `appRoot` (Amplify user guide,
 * "Monorepo build settings").
 */
export const MONOREPO_APP_ROOT_VARIABLE = 'AMPLIFY_MONOREPO_APP_ROOT'

/**
 * The branch variable naming the secrets the build writes for the server,
 * space-separated: the stage's `up` sets it from `amplify({ secrets })`, so
 * the build spec — `bootstrap`'s — never goes stale when the list changes.
 */
export const BLUEPRINT_SECRETS_VARIABLE = 'BLUEPRINT_SECRETS'

/** {@link BLUEPRINT_SECRETS_VARIABLE} of a page. */
export const PAGE_SECRETS_VARIABLE = 'PAGE_SECRETS'

/**
 * Amplify's own limit on one build, `_BUILD_TIMEOUT` ("The build timeout
 * duration in minutes", 5 to 120, 30 by default) — set on each app.
 */
export const AMPLIFY_BUILD_TIMEOUT_MINUTES = 35
export const AMPLIFY_BUILD_TIMEOUT_VARIABLE = '_BUILD_TIMEOUT'

/**
 * How long `deploy-blueprint` and `deploy-page` wait for Amplify's build
 * before they stop the job and give up: past Amplify's own limit, so the wait
 * never cuts a build Amplify would still finish. The pipeline's deploy jobs
 * outlast it.
 */
export const BLUEPRINT_BUILD_TIMEOUT_MINUTES = 40

/** The Node and pnpm majors the blueprint and the pages build with — the pipeline's defaults. */
export const BLUEPRINT_NODE_VERSION = '24'
export const BLUEPRINT_PNPM_VERSION = '10'

/** One Next.js app on Amplify, whatever entry of `infra/infra.ts` declares it. */
export type AmplifyPiece = {
	/** The parameter `bootstrap` writes the app's id to. */
	appIdParameter: string
	/** The branch variable holding the commit to build. */
	commitVariable: string
	declared: AmplifyDeclaration
	/** What its messages call it: `blueprint`, or the page's key. */
	label: string
	/** Its key in `pages`; undefined for the blueprint. */
	page?: string
	/** The branch variable naming the secrets. */
	secretsVariable: string
	/** The parameter the stage writes its address to. */
	urlParameter: string
	/** The entry as a person finds it in the file: `blueprint`, `pages.landing`. */
	where: string
}

/** The blueprint as the shared Amplify code reads it. */
export function blueprintPiece(blueprint: AmplifyDeclaration): AmplifyPiece {
	return {
		appIdParameter: 'BLUEPRINT_AMPLIFY_APP_ID',
		commitVariable: BLUEPRINT_COMMIT_VARIABLE,
		declared: blueprint,
		label: 'blueprint',
		secretsVariable: BLUEPRINT_SECRETS_VARIABLE,
		urlParameter: 'BLUEPRINT_URL',
		where: 'blueprint',
	}
}

/** Every Amplify app of a declaration: the blueprint, then each page as declared. */
export function amplifyPieces(
	declaration: Pick<InfraDeclaration, 'blueprint' | 'pages'>,
): AmplifyPiece[] {
	return [
		...(declaration.blueprint
			? [
					blueprintPiece(declaration.blueprint),
				]
			: []),
		...Object.entries(declaration.pages ?? {}).map(([page, declared]) => {
			const parameters = pageParameters(declared.app)

			return {
				appIdParameter: parameters.appId,
				commitVariable: PAGE_COMMIT_VARIABLE,
				declared,
				label: page,
				page,
				secretsVariable: PAGE_SECRETS_VARIABLE,
				urlParameter: parameters.url,
				where: `pages.${page}`,
			}
		}),
	]
}

/**
 * The variables of an Amplify app a person puts in SSM: all but the addresses
 * the stage itself writes.
 */
export function amplifySettings(
	declared: Pick<AmplifyDeclaration, 'variables'>,
	declaration: Pick<InfraDeclaration, 'sites'>,
): string[] {
	const written = Object.values(declaration.sites).map((entry) =>
		siteParameter(entry.app, entry.signIn),
	)

	return (declared.variables ?? []).filter((key) => !written.includes(key))
}

/** Whether a page answers at the zone itself in a stage: with `apex`, in `prd` alone. */
export function servesApex(
	declared: Pick<AmplifyDeclaration, 'apex'>,
	stage: Stage,
): boolean {
	return declared.apex === true && stage === 'prd'
}

/** The host an Amplify app answers at in a stage. */
export function amplifyHost(
	declared: Pick<AmplifyDeclaration, 'apex' | 'subdomain'>,
	stage: Stage,
	zone: string,
): string {
	return servesApex(declared, stage)
		? zone
		: hostName(stage, declared.subdomain, zone)
}

/**
 * The folder of an Amplify app inside the repository: for the blueprint, the
 * one the root `package.json` resolves (`loadValidInfra` writes it); else
 * `apps/<app>`.
 */
export function amplifyAppRoot(declared: AmplifyDeclaration): string {
	return declared.folder ?? `apps/${declared.app}`
}

/**
 * The command that writes the secrets `secretsVariable` names into the
 * app's `.env.production`, failing when one is empty. Next.js expands
 * `$NAME` in an env file and cuts an unquoted value at ` #`, so each value
 * is quoted — single, else backtick, else double quotes, the first it does
 * not contain (double only without a line break or a literal `\n`) — with
 * `$` escaped: that form reads back byte for byte through `@next/env`. A
 * value holding all three quotes fails the job rather than being garbled.
 */
export function writeSecretsCommand(
	file: string,
	piece: Pick<AmplifyPiece, 'label' | 'secretsVariable'> = {
		label: 'blueprint',
		secretsVariable: BLUEPRINT_SECRETS_VARIABLE,
	},
): string {
	const script = [
		'const fs = require("node:fs")',
		`const keys = (process.env.${piece.secretsVariable} ?? "").split(" ").filter(Boolean)`,
		'const missing = keys.filter((key) => !process.env[key])',
		`if (missing.length > 0) { console.error("${piece.label} secrets missing in the branch " + missing.join(" ")); process.exit(1) }`,
		'const quotes = [39, 96, 34].map((code) => String.fromCharCode(code))',
		'const usable = (value, quote) => !value.includes(quote) && (quote !== quotes[2] || !/\\\\n|\\n/.test(value))',
		'const lines = keys.map((key) => { const value = process.env[key]; const quote = quotes.find((candidate) => usable(value, candidate)); if (quote === undefined) { console.error("' +
			piece.label +
			' secret " + key + " holds every quote character and cannot be written"); process.exit(1) } return key + "=" + quote + value.replaceAll("$", "\\\\$") + quote + "\\n" })',
		`fs.appendFileSync(${JSON.stringify(file)}, lines.join(""))`,
	].join('; ')

	return `node -e '${script}'`
}

/**
 * The build spec of a piece's Amplify apps, one for every stage:
 *
 * 1. the commit its deploy named (`BLUEPRINT_COMMIT`, `PAGE_COMMIT`), checked
 *    out and compared with `HEAD` — a mismatch fails the job;
 * 2. the secrets `BLUEPRINT_SECRETS` or `PAGE_SECRETS` names written into the
 *    app's `.env.production` (`writeSecretsCommand`) — a Next.js server "doesn't
 *    have access to those environment variables by default", and in a
 *    monorepo the file is prefixed with the app root (Amplify user guide,
 *    "Making environment variables accessible to server-side runtimes") —
 *    or the job fails, before it installs anything, on an empty one;
 * 3. Node and pnpm installed (pnpm "is not included in the Amplify default
 *    build container"), `node-linker=hoisted` added to the root `.npmrc` as
 *    Amplify requires for a pnpm workspace — in the build only, so the
 *    repository's own install is untouched;
 * 4. the app and the workspace packages it imports built from the root
 *    (`buildPath: /`), the artifact `.next` of the app.
 */
export function amplifyBuildSpec(piece: AmplifyPiece): string {
	const root = amplifyAppRoot(piece.declared)
	const commit = `"$${piece.commitVariable}"`

	return [
		'version: 1',
		'applications:',
		`  - appRoot: ${root}`,
		'    frontend:',
		'      buildPath: /',
		'      phases:',
		'        preBuild:',
		'          commands:',
		`            - test -n ${commit}`,
		`            - git checkout --detach ${commit} || { git fetch --no-tags origin ${commit} && git checkout --detach FETCH_HEAD; }`,
		`            - test "$(git rev-parse HEAD)" = ${commit}`,
		// A JSON string is a YAML scalar: the script's quotes stay intact.
		`            - ${JSON.stringify(writeSecretsCommand(`${root}/.env.production`, piece))}`,
		`            - nvm install ${BLUEPRINT_NODE_VERSION}`,
		`            - npm install --global pnpm@${BLUEPRINT_PNPM_VERSION}`,
		"            - echo 'node-linker=hoisted' >> .npmrc",
		'            - pnpm install --frozen-lockfile',
		'        build:',
		'          commands:',
		`            - pnpm --filter "{./${root}}..." run --if-present build`,
		'      artifacts:',
		`        baseDirectory: ${root}/.next`,
		'        files:',
		"          - '**/*'",
		'      cache:',
		'        paths:',
		"          - 'node_modules/**/*'",
		'',
	].join('\n')
}

/** {@link amplifyBuildSpec} of the blueprint. */
export function blueprintBuildSpec(blueprint: AmplifyDeclaration): string {
	return amplifyBuildSpec(blueprintPiece(blueprint))
}

/**
 * What `up` leaves out of its diff on an app's branch: the commit variable is
 * the deploy command's, so the Nightly's drift check does not
 * count it as a change. An `up` that does change the branch's variables
 * sends them without it, which is harmless — every deploy sets it again
 * before its job.
 */
export function amplifyBranchIgnoredChanges(
	piece: Pick<AmplifyPiece, 'commitVariable'>,
): string[] {
	return [
		`environmentVariables["${piece.commitVariable}"]`,
	]
}

/** {@link amplifyBranchIgnoredChanges} of the blueprint. */
export const BLUEPRINT_BRANCH_IGNORED_CHANGES = amplifyBranchIgnoredChanges({
	commitVariable: BLUEPRINT_COMMIT_VARIABLE,
})
