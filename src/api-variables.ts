import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { isCatalogued } from '@turystack/nestjs-config/env'

/** One variable of the project's own the API's config schema declares. */
export type ApiVariable = {
	name: string
	/** The schema has a default or takes it unset: the API boots without it. */
	optional: boolean
}

/** Where an API keeps its config schema, from the repository's root. */
const SCHEMA_FILES = [
	'src/config/config.schema.ts',
	'src/config.schema.ts',
]
const ENTRY = /^\s*([A-Z][A-Z0-9_]*)\s*:([\s\S]*)$/
const BOOTS_WITHOUT = /\.(?:default|nullish|optional|prefault)\s*\(/
const IDENTIFIER = /^\s*([A-Za-z_$][\w$]*)\s*$/

/** The source with its comments blanked and its strings emptied: only structure is left to read. */
function structureOf(source: string): string {
	return source.replace(
		/\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g,
		(match) => (match.startsWith('/') ? ' ' : "''"),
	)
}

/** The entries of the object literal opening at `open`, split at its own commas. */
function entriesAt(code: string, open: number): string[] {
	const entries: string[] = []
	let depth = 0
	let from = open + 1

	for (let index = open; index < code.length; index += 1) {
		const character = code[index] ?? ''

		if ('({['.includes(character)) {
			depth += 1
		} else if (')}]'.includes(character)) {
			depth -= 1

			if (depth === 0) {
				entries.push(code.slice(from, index))

				return entries
			}
		} else if (character === ',' && depth === 1) {
			entries.push(code.slice(from, index))
			from = index + 1
		}
	}

	throw new Error('the object of defineConfigSchema never closes')
}

/** A validator kept in a constant of the file reads as what the constant holds. */
function validatorOf(code: string, value: string): string {
	const name = IDENTIFIER.exec(value)?.[1]
	const declaration = name
		? new RegExp(`\\bconst\\s+${name.replaceAll('$', '\\$')}\\b`).exec(code)
		: null

	if (!declaration) {
		return value
	}

	const rest = code.slice(declaration.index)
	const next = /\n(?=(?:export|const|declare|function|type)\b)/.exec(rest)

	return rest.slice(0, next?.index)
}

/**
 * The names an API's `defineConfigSchema({ … })` declares outside the
 * catalogue of `@turystack/nestjs-config`: the project's own, such as a
 * payment provider's key. The catalogued ones are the stage's or `secrets`'.
 *
 * Read from the file's text, never imported: `up` runs on a checkout with no
 * build, and the schema may import a domain.
 */
export function apiVariablesOf(source: string): ApiVariable[] {
	const code = structureOf(source)
	const call = /\bdefineConfigSchema\s*\(\s*\{/.exec(code)

	if (!call) {
		throw new Error('no defineConfigSchema({ … }) in it')
	}

	return entriesAt(code, call.index + call[0].length - 1).flatMap((entry) => {
		const [, name = '', value = ''] = ENTRY.exec(entry) ?? []

		return name === '' || isCatalogued(name)
			? []
			: [
					{
						name,
						optional: BOOTS_WITHOUT.test(validatorOf(code, value)),
					},
				]
	})
}

/** The config schema of `apps/<app>`, from the repository's root. */
function schemaFile(root: string, app: string): string | undefined {
	return SCHEMA_FILES.map((file) => join('apps', app, file)).find((candidate) =>
		existsSync(join(root, candidate)),
	)
}

/** Whether the API's schema takes the bucket's name, without which it does not boot. */
export function readsStorage(root: string, app: string): boolean {
	const file = schemaFile(root, app)

	return (
		file !== undefined &&
		/^\s*(?:[^/*\n]*[\s,(])?['"]BUCKET_NAME['"]/m.test(
			readFileSync(join(root, file), 'utf8'),
		)
	)
}

/** `apiVariablesOf` the schema of `apps/<app>`, or an error naming where it was looked for. */
export function readApiVariables(root: string, app: string): ApiVariable[] {
	const files = SCHEMA_FILES.map((file) => join('apps', app, file))
	const file = schemaFile(root, app)

	if (!file) {
		throw new Error(
			`the API's config schema is in none of ${files.join(', ')} — it names the variables the stage hands the API`,
		)
	}

	try {
		return apiVariablesOf(readFileSync(join(root, file), 'utf8'))
	} catch (error) {
		throw new Error(
			`${file}: ${error instanceof Error ? error.message : String(error)}`,
		)
	}
}
