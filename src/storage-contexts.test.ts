import { describe, expect, it } from 'vitest'

import { publicStoragePathsOf } from './storage-contexts.js'

const catalogue = (entries: string) =>
	`const { console: consoleKey } = PERMISSION
// defineStorageContexts reads: visibility: 'public'
export const storageContexts = defineStorageContexts({
${entries}
})
declare module 'x' { interface Y {} }`

describe('publicStoragePathsOf', () => {
	it('opens each public context by its owner and slug, and never a private one', () => {
		expect(
			publicStoragePathsOf(
				catalogue(`
  inspection_photo: {
    // visibility: 'public',
    download: { console: consoleKey.stay.read, member: [a.b, c.d] },
    owner: 'organization',
    visibility: 'private',
  },
  partnerLogo: {
    maxSizeBytes: mebibytes(5),
    owner: 'organization',
    visibility: 'public',
  },
  user_avatar: { owner: 'user', slug: 'avatar', visibility: 'public' },`),
			),
		).toEqual([
			'organizations/*/partner-logo/*',
			'users/*/avatar/*',
		])
	})

	it.each([
		[
			'a visibility kept in a constant',
			"a: { owner: 'user', visibility: OPEN }",
			'a.visibility is not a text',
		],
		[
			'no visibility',
			"a: { owner: 'user' }",
			'a.visibility is neither',
		],
		[
			'a key of its own',
			"a: { buildFinalKey: (x) => x, owner: 'user', visibility: 'public' }",
			'a is public with no `owner`',
		],
		[
			'contexts spread from elsewhere',
			'...others',
			'write each context out',
		],
		[
			'a context kept in a constant',
			'a: other',
			'a is not an object',
		],
	])('refuses %s instead of guessing', (_case, entries, message) => {
		expect(() => publicStoragePathsOf(catalogue(entries))).toThrow(message)
	})
})
