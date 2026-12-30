import type { Stage } from '@turystack/nestjs-config/env'

import type { CommandContext } from './commands.js'
import { SST_BOOTSTRAP_PARAMETER, workersStackName } from './names.js'

/**
 * How long a deploy of the workers may hold the lock: the job of a deploy
 * ends at 30 minutes, so an older one was left by a run that died.
 */
export const WORKERS_LOCK_MINUTES = 30

/**
 * Releases the lock SST left on a stage's workers when the machine deploying
 * them died: until then every deploy is refused. A lock still within a
 * deploy's time is kept and the command fails, since that deploy may be
 * running; `force` is the person's word that it is not.
 */
export async function releaseWorkersLockCommand(
	context: CommandContext,
	stage: Stage,
	options: {
		force?: boolean
		now?: Date
	} = {},
): Promise<void> {
	const { project, region } = context.declaration

	if (!context.declaration.workers) {
		throw new Error('release-lock: infra/infra.ts declares no workers')
	}

	const read = async (command: string[]) =>
		(
			await context.shell.run(
				[
					'aws',
					...command,
					'--region',
					region,
				],
				{
					capture: true,
				},
			)
		).trim()
	const bootstrap = await read([
		'ssm',
		'get-parameter',
		'--name',
		SST_BOOTSTRAP_PARAMETER,
		'--query',
		'Parameter.Value',
		'--output',
		'text',
	])
	const { state } = JSON.parse(bootstrap) as {
		state?: string
	}

	if (!state) {
		throw new Error(`${SST_BOOTSTRAP_PARAMETER} names no state bucket`)
	}

	const key = `lock/${workersStackName(project)}/${stage}.json`
	const found = await read([
		's3api',
		'list-objects-v2',
		'--bucket',
		state,
		'--prefix',
		key,
		'--query',
		'Contents[0].Key',
		'--output',
		'text',
	])

	if (found !== key) {
		context.log(`no deploy holds the workers of ${stage}`)

		return
	}

	const lock = JSON.parse(
		await read([
			's3',
			'cp',
			`s3://${state}/${key}`,
			'-',
		]),
	) as {
		command?: string
		created: string
		updateID?: string
	}
	const minutes = Math.floor(
		((options.now ?? new Date()).getTime() - Date.parse(lock.created)) / 60_000,
	)
	const holder = `${lock.command ?? 'a deploy'} ${lock.updateID ?? ''} holds the workers of ${stage} since ${lock.created}, ${minutes} minute(s) ago`

	// An unreadable date is not an old one.
	if (!options.force && !(minutes >= WORKERS_LOCK_MINUTES)) {
		throw new Error(
			`${holder}: it may still be running, and a deploy takes up to ${WORKERS_LOCK_MINUTES}. Wait for it; or, sure that it died, turystack-infra release-lock --stage ${stage} --force`,
		)
	}

	await context.shell.run([
		'aws',
		's3api',
		'delete-object',
		'--bucket',
		state,
		'--key',
		key,
		'--region',
		region,
	])
	context.log(`${holder}: released`)
}
