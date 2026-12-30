import { describe, expect, it } from 'vitest'

import { ACME } from './__fixtures__/declaration.js'
import type { CommandContext } from './commands.js'
import { workers } from './declaration.js'
import { releaseWorkersLockCommand } from './workers-lock.js'

const KEY = 'lock/acme-workers/prd.json'
const NOW = new Date('2026-12-30T22:10:00Z')

/** `lock`: what the bucket holds; `null` when no deploy holds the workers. */
function fake(
	lock: Record<string, string> | null,
	options: {
		bootstrap?: string
		workers?: boolean
	} = {},
) {
	const commands: string[] = []
	const lines: string[] = []
	const context = {
		declaration: {
			...ACME,
			workers:
				options.workers === false
					? undefined
					: workers({
							app: 'workers',
						}),
		},
		log: (line: string) => lines.push(line),
		shell: {
			async run(command: readonly string[]) {
				const line = command.join(' ')

				commands.push(line)

				if (line.startsWith('aws ssm')) {
					return options.bootstrap ?? '{"state":"sst-state-abc"}\n'
				}

				if (line.startsWith('aws s3api list-objects-v2')) {
					return lock ? `${KEY}\n` : 'None\n'
				}

				return line.startsWith('aws s3 cp') ? JSON.stringify(lock) : ''
			},
		},
	} as unknown as CommandContext

	return {
		context,
		deletes: () => commands.filter((line) => line.includes('delete-object')),
		lines,
	}
}

describe('releaseWorkersLockCommand', () => {
	it('does nothing when no deploy holds the workers', async () => {
		const { context, deletes, lines } = fake(null)

		await releaseWorkersLockCommand(context, 'prd')

		expect(deletes()).toEqual([])
		expect(lines).toEqual([
			'no deploy holds the workers of prd',
		])
	})

	it("releases the stage's lock a dead deploy left, and says whose it was", async () => {
		const { context, deletes, lines } = fake({
			command: 'deploy',
			created: '2026-12-30T21:34:19.827771912Z',
			updateID: 'fe5d',
		})

		await releaseWorkersLockCommand(context, 'prd', {
			now: NOW,
		})

		expect(deletes()).toEqual([
			`aws s3api delete-object --bucket sst-state-abc --key ${KEY} --region us-east-1`,
		])
		expect(lines[0]).toContain('deploy fe5d holds the workers of prd')
		expect(lines[0]).toContain('35 minute(s) ago: released')
	})

	it('keeps a lock a deploy may still hold, or whose date it cannot read, unless forced', async () => {
		for (const created of [
			'2026-12-30T22:00:00Z',
			'not a date',
		]) {
			const { context, deletes } = fake({
				created,
			})

			await expect(
				releaseWorkersLockCommand(context, 'prd', {
					now: NOW,
				}),
			).rejects.toThrow('--force')
			expect(deletes()).toEqual([])
		}

		const forced = fake({
			created: new Date().toISOString(),
		})

		await releaseWorkersLockCommand(forced.context, 'prd', {
			force: true,
		})

		expect(forced.deletes()).toHaveLength(1)
	})

	it('refuses a project without workers, and an account without the bucket', async () => {
		await expect(
			releaseWorkersLockCommand(
				fake(null, {
					workers: false,
				}).context,
				'prd',
			),
		).rejects.toThrow('declares no workers')
		await expect(
			releaseWorkersLockCommand(
				fake(null, {
					bootstrap: '{}',
				}).context,
				'prd',
			),
		).rejects.toThrow('no state bucket')
	})
})
