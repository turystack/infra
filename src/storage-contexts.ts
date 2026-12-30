import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Where an API keeps the catalogue of its files, from its folder. */
const CONTEXTS_FILE = 'src/storage/storage.contexts.ts'

/** The first folder of a key, by owner, as `@turystack/nestjs-storage` builds it. */
const OWNER_ROOTS: Readonly<Record<string, string>> = {
	organization: 'organizations',
	user: 'users',
}
const ENTRY = /^\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))\s*:([\s\S]*)$/
const TEXT = /^\s*(?:'([^']*)'|"([^"]*)")\s*(?:as\s+const\s*)?$/

/** The source with comments and strings blanked in place: every offset still holds. */
function blanked(source: string): string {
	return source.replace(
		/\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g,
		(match) => ' '.repeat(match.length),
	)
}

/** The source without its comments, in place. */
function uncommented(source: string): string {
	return source.replace(
		/('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
		(match, text: string | undefined) => text ?? ' '.repeat(match.length),
	)
}

/** The entries of the object literal opening at `open`: name, and where its value is. */
function entriesAt(
	source: string,
	code: string,
	open: number,
): {
	name: string
	start: number
	value: string
}[] {
	const ranges: [
		number,
		number,
	][] = []
	let depth = 0
	let from = open + 1

	for (let index = open; index < code.length; index += 1) {
		const character = code[index] ?? ''

		if ('({['.includes(character)) {
			depth += 1
		} else if (')}]'.includes(character)) {
			depth -= 1

			if (depth === 0) {
				ranges.push([
					from,
					index,
				])
				break
			}
		} else if (character === ',' && depth === 1) {
			ranges.push([
				from,
				index,
			])
			from = index + 1
		}
	}

	return ranges.flatMap(([start, end]) => {
		const text = source.slice(start, end)

		if (text.trim() === '') {
			return []
		}

		const [, single, double, plain, value = ''] = ENTRY.exec(text) ?? []
		const name = single ?? double ?? plain

		if (!name) {
			throw new Error(
				`${JSON.stringify(text.trim().slice(0, 40))} is not \`name: value\` — write each context out`,
			)
		}

		return [
			{
				name,
				start: end - value.length,
				value,
			},
		]
	})
}

/**
 * The objects anyone may read, of the catalogue an API declares with
 * `defineStorageContexts({ … })`: one pattern per public context,
 * `<organizations|users>/<owner>/<slug>/…`, as `@turystack/nestjs-storage`
 * builds its keys. A private one never appears.
 *
 * Read from the file's text, never imported: `up` runs on a checkout with no
 * build. What cannot be read there is an error, never a guess.
 */
export function publicStoragePathsOf(text: string): string[] {
	const source = uncommented(text)
	const code = blanked(source)
	const call = /\bdefineStorageContexts\s*\(\s*\{/.exec(code)

	if (!call) {
		throw new Error('no defineStorageContexts({ … }) in it')
	}

	return entriesAt(source, code, call.index + call[0].length - 1)
		.flatMap(({ name, start, value }) => {
			const open = start + value.search(/\S/)

			if (code[open] !== '{') {
				throw new Error(`${name} is not an object written out`)
			}

			const fields = new Map(
				entriesAt(source, code, open).map((field) => [
					field.name,
					field.value,
				]),
			)
			const textOf = (field: string): string | undefined => {
				const written = fields.get(field)

				if (written === undefined) {
					return undefined
				}

				const [, single, double] = TEXT.exec(written) ?? []
				const read = single ?? double

				if (read === undefined) {
					throw new Error(`${name}.${field} is not a text written out`)
				}

				return read
			}
			const visibility = textOf('visibility')?.toLowerCase()

			if (visibility === 'private') {
				return []
			}

			if (visibility !== 'public') {
				throw new Error(`${name}.visibility is neither 'public' nor 'private'`)
			}

			const root = OWNER_ROOTS[textOf('owner') ?? '']

			if (!root || fields.has('buildFinalKey')) {
				throw new Error(
					`${name} is public with no \`owner\`, or with a key of its own: which objects it opens is unknown`,
				)
			}

			const slug =
				textOf('slug') ??
				name
					.replace(/([a-z0-9])([A-Z])/gu, '$1-$2')
					.replace(/[\s_]+/gu, '-')
					.toLowerCase()

			return [
				`${root}/*/${slug}/*`,
			]
		})
		.sort()
}

/** `publicStoragePathsOf` the catalogue of `apps/<app>`, or an error naming the file. */
export function readPublicStoragePaths(root: string, app: string): string[] {
	const file = join('apps', app, CONTEXTS_FILE)

	if (!existsSync(join(root, file))) {
		throw new Error(
			`${file} not found: storage() opens the public contexts it declares, and only those`,
		)
	}

	try {
		return publicStoragePathsOf(readFileSync(join(root, file), 'utf8'))
	} catch (error) {
		throw new Error(
			`${file}: ${error instanceof Error ? error.message : String(error)}`,
		)
	}
}
