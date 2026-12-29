/**
 * What the infra's own Lambdas post to Discord, and how. These functions
 * are shipped as the code of a Lambda (`Function.toString()`): plain
 * JavaScript once compiled, each reaching only its arguments and the other
 * functions its source lists.
 */

/** One message: the bar's colour, a title and the lines under it. */
export type DiscordNotice = {
	color: number
	lines: string[]
	title: string
}

/** The bar beside a message. */
export const DISCORD_COLORS = {
	bad: 0xd92d20,
	good: 0x12b76a,
	waiting: 0xf79009,
} as const

/** What the shipped code reads an address with. */
export type ReadParameter = (name: string) => Promise<string | undefined>

/**
 * Posts to the channel whose address `parameter` holds. Without the
 * parameter it says so in the log and ends well. When Discord refuses, it
 * throws, and whoever called the Lambda tries again. No error holds the
 * address.
 */
export async function postNotice(
	parameter: string,
	notice: DiscordNotice,
	read: ReadParameter,
	send: typeof fetch,
	log: (line: string) => void,
): Promise<boolean> {
	const address = (await read(parameter))?.trim()

	if (!address) {
		log(`${parameter} is not in SSM: nothing was sent`)

		return false
	}

	let status: number

	try {
		const response = await send(address, {
			body: JSON.stringify({
				allowed_mentions: {
					parse: [],
				},
				embeds: [
					{
						color: notice.color,
						description: notice.lines.join('\n').slice(0, 4000),
						title: notice.title.slice(0, 250),
					},
				],
			}),
			headers: {
				'content-type': 'application/json',
			},
			method: 'POST',
			signal: AbortSignal.timeout(10_000),
		})

		status = response.status
	} catch {
		throw new Error(`The address in ${parameter} could not be reached`)
	}

	if (status >= 300) {
		throw new Error(`Discord answered ${status} to the address in ${parameter}`)
	}

	log(`sent: ${notice.title}`)

	return true
}

/** The start of a shipped module: the SSM reader, from the runtime's own SDK. */
export function readParameterSource(): string[] {
	return [
		"import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'",
		'',
		'const ssm = new SSMClient({})',
		'const readParameter = (name) =>',
		'  ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true })).then(',
		'    (answer) => answer.Parameter?.Value,',
		'    (error) => {',
		"      if (error.name === 'ParameterNotFound') return undefined",
		'      throw error',
		'    },',
		'  )',
		`const postNotice = ${postNotice.toString()}`,
	]
}
