import { readFileSync, statSync } from 'node:fs'

import { expect, it } from 'vitest'

import { type CommandContext, discordCommand } from './commands.js'
import { budget } from './declaration.js'

const ADDRESS = 'https://discord.example/webhooks/1/secret'

/** A shell that reads the file each command names, while it exists. */
function fake(withBudget: boolean, failure?: Error) {
	const commands: string[][] = []
	const files: string[] = []
	const inputs: unknown[] = []
	const lines: string[] = []
	const context = {
		declaration: {
			budget: withBudget
				? budget({
						monthlyLimitUsd: 80,
					})
				: undefined,
			project: 'acme',
			region: 'us-east-1',
		},
		log: (line: string) => lines.push(line),
		shell: {
			run: async (command: string[]) => {
				const file = (command.at(-1) ?? '').replace('file://', '')

				commands.push(command)
				files.push(file)
				inputs.push(JSON.parse(readFileSync(file, 'utf8')))
				expect(statSync(file).mode & 0o777).toBe(0o600)

				if (failure) {
					throw failure
				}

				return ''
			},
		},
	} as unknown as CommandContext

	return {
		commands,
		context,
		files,
		inputs,
		lines,
	}
}

it('writes both addresses as SecureStrings, in no argument, line or file left behind', async () => {
	const { commands, context, files, inputs, lines } = fake(true)

	await expect(
		discordCommand(context, 'prd', {
			DISCORD_WEBHOOK_ALERTS: ` ${ADDRESS}\n`,
			DISCORD_WEBHOOK_BUDGET: ADDRESS,
		}),
	).resolves.toEqual([
		'/prd/acme/DISCORD_WEBHOOK_ALERTS',
		'/acme/DISCORD_WEBHOOK_BUDGET',
	])
	expect(inputs[0]).toEqual({
		Name: '/prd/acme/DISCORD_WEBHOOK_ALERTS',
		Overwrite: true,
		Type: 'SecureString',
		Value: ADDRESS,
	})
	expect(commands[0]?.slice(0, 5)).toEqual([
		'aws',
		'ssm',
		'put-parameter',
		'--region',
		'us-east-1',
	])
	expect(
		JSON.stringify([
			commands,
			lines,
		]),
	).not.toContain('secret')

	for (const file of files) {
		expect(() => statSync(file)).toThrow('ENOENT')
	}
})

it('leaves SSM as it is for a missing address, and never asks for a budget nobody declared', async () => {
	const { commands, context, lines } = fake(true)

	// What a job gets for a secret that does not exist is an empty text.
	await expect(
		discordCommand(context, 'dev', {
			DISCORD_WEBHOOK_ALERTS: '',
		}),
	).resolves.toEqual([])
	expect(commands).toEqual([])
	expect(lines).toEqual([
		'DISCORD_WEBHOOK_ALERTS is not in the environment: /dev/acme/DISCORD_WEBHOOK_ALERTS stays as it is in SSM',
		'DISCORD_WEBHOOK_BUDGET is not in the environment: /acme/DISCORD_WEBHOOK_BUDGET stays as it is in SSM',
	])

	const without = fake(false)

	await discordCommand(without.context, 'dev', {
		DISCORD_WEBHOOK_BUDGET: ADDRESS,
	})
	expect(without.commands).toEqual([])
	expect(without.lines).toHaveLength(1)
})

it('removes the file when AWS refuses', async () => {
	const { context, files } = fake(true, new Error('refused'))

	await expect(
		discordCommand(context, 'dev', {
			DISCORD_WEBHOOK_ALERTS: ADDRESS,
		}),
	).rejects.toThrow('refused')
	expect(() => statSync(files[0] ?? '')).toThrow('ENOENT')
})
