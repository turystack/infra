import { existsSync, readFileSync, readlinkSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import type { Shell } from './commands.js'
import { type InfraDeclaration, workers } from './declaration.js'
import { ensureWorkersStorage } from './workers-storage.js'

const DECLARATION = {
	project: 'acme',
	region: 'us-east-2',
	workers: workers({
		app: 'workers',
	}),
} as InfraDeclaration

type Run = {
	command: string
	cwd?: string
	environment?: Readonly<Record<string, string>>
}

function fake(options: { creates: boolean; exists?: boolean }) {
	const runs: Run[] = []
	const seen: {
		aws?: string
		config?: string
	} = {}
	let exists = options.exists ?? false
	const shell: Shell = {
		run(command, { cwd, environment } = {}) {
			runs.push({
				command: command.join(' '),
				cwd,
				environment,
			})

			if (command[0] === 'aws') {
				return Promise.resolve(
					JSON.stringify(
						exists
							? [
									'/sst/bootstrap',
								]
							: [],
					),
				)
			}

			seen.config = readFileSync(path.join(cwd ?? '', 'sst.config.ts'), 'utf8')
			seen.aws = readlinkSync(path.join(environment?.HOME ?? '', '.aws'))
			exists = options.creates

			// What SST answers of an app with no secret.
			return Promise.reject(new Error('sst exited 1'))
		},
	}

	return {
		runs,
		seen,
		shell,
	}
}

const options = {
	home: '/people/ada',
	log: () => undefined,
	root: '/repo',
}

describe('ensureWorkersStorage', () => {
	it('has SST create it, from an empty app and a home with only the AWS configuration', async () => {
		const { runs, seen, shell } = fake({
			creates: true,
		})

		await ensureWorkersStorage(DECLARATION, shell, options)

		const sst = runs[1]

		expect(runs.map(({ command }) => command)).toEqual([
			'aws ssm get-parameters --region us-east-2 --names /sst/bootstrap --query Parameters[].Name --output json',
			'/repo/apps/workers/node_modules/.bin/sst secret list --stage bootstrap',
			'aws ssm get-parameters --region us-east-2 --names /sst/bootstrap --query Parameters[].Name --output json',
		])
		expect(sst?.environment?.AWS_REGION).toBe('us-east-2')
		expect(seen.aws).toBe('/people/ada/.aws')
		expect(seen.config).toContain('async run() {}')
		expect(existsSync(sst?.cwd ?? '')).toBe(false)
	})

	it('does nothing when the account has it, or the project no workers', async () => {
		const there = fake({
			creates: true,
			exists: true,
		})
		const none = fake({
			creates: true,
		})

		await ensureWorkersStorage(DECLARATION, there.shell, options)
		await ensureWorkersStorage(
			{
				...DECLARATION,
				workers: undefined,
			},
			none.shell,
			options,
		)

		expect(there.runs).toHaveLength(1)
		expect(none.runs).toEqual([])
	})

	it('fails with what to do when SST created nothing', async () => {
		const { shell } = fake({
			creates: false,
		})

		await expect(
			ensureWorkersStorage(DECLARATION, shell, options),
		).rejects.toThrow('/sst/bootstrap is still missing in us-east-2')
	})
})
