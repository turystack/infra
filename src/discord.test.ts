import { expect, it } from 'vitest'

import { DISCORD_COLORS, postNotice } from './discord.js'

const NOTICE = {
	color: DISCORD_COLORS.bad,
	lines: [
		'one',
		'two',
	],
	title: 'x'.repeat(300),
}

async function post(address: string | undefined, answer: number | Error) {
	const logged: string[] = []
	const sent: string[] = []
	const result = await postNotice(
		'/acme/ADDRESS',
		NOTICE,
		async () => address,
		(async (
			_: string,
			init: {
				body: string
			},
		) => {
			sent.push(init.body)

			if (answer instanceof Error) {
				throw answer
			}

			return new Response(null, {
				status: answer,
			})
		}) as unknown as typeof fetch,
		(line) => logged.push(line),
	).catch((error: Error) => error.message)

	return {
		logged,
		result,
		sent,
	}
}

it('posts one embed inside Discord’s limits, that mentions nobody', async () => {
	const { result, sent } = await post(' https://discord.example/x\n', 204)

	expect(result).toBe(true)
	expect(JSON.parse(sent[0] ?? '')).toEqual({
		allowed_mentions: {
			parse: [],
		},
		embeds: [
			{
				color: DISCORD_COLORS.bad,
				description: 'one\ntwo',
				title: 'x'.repeat(250),
			},
		],
	})
})

it.each([
	undefined,
	'  ',
])('sends nothing without an address (%j), and says so', async (address) => {
	expect(await post(address, 204)).toEqual({
		logged: [
			'/acme/ADDRESS is not in SSM: nothing was sent',
		],
		result: false,
		sent: [],
	})
})

it.each([
	[
		401,
		'Discord answered 401 to the address in /acme/ADDRESS',
	],
	[
		new TypeError('fetch failed: secret'),
		'The address in /acme/ADDRESS could not be reached',
	],
])('fails without telling the address', async (answer, message) => {
	expect((await post('https://secret', answer)).result).toBe(message)
})
