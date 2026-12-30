import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { Shell } from './commands.js'
import type { InfraDeclaration } from './declaration.js'
import { SST_BOOTSTRAP_PARAMETER } from './names.js'

const REGISTRY = 'https://registry.npmjs.org'

// `run` deploys nothing: SST creates the account's storage before it reads it.
const EMPTY_APP = `export default $config({
  app() {
    return { home: 'aws', name: 'turystack-bootstrap', removal: 'retain' }
  },
  async run() {},
})
`

async function hasStorage(shell: Shell, region: string): Promise<boolean> {
	const answer = await shell.run(
		[
			'aws',
			'ssm',
			'get-parameters',
			'--region',
			region,
			'--names',
			SST_BOOTSTRAP_PARAMETER,
			'--query',
			'Parameters[].Name',
			'--output',
			'json',
		],
		{
			capture: true,
		},
	)

	return (JSON.parse(answer) as string[]).includes(SST_BOOTSTRAP_PARAMETER)
}

/**
 * Creates what SST, which deploys the workers, keeps once per account and
 * region: its state and asset buckets, the `sst-asset` repository and
 * `/sst/bootstrap`. SST itself creates them, from an empty app, so its own
 * version decides their shape. No stage's deploy role may: `bootstrap` runs
 * this with an administrator's credentials. Nothing happens without workers,
 * or when the account has them.
 *
 * SST installs packages of its own, with the person's npm configuration: a
 * registry or a token there makes it fail. It runs in a temporary home that
 * holds nothing but the AWS configuration.
 */
export async function ensureWorkersStorage(
	declaration: InfraDeclaration,
	shell: Shell,
	options: {
		/** The person's home, which holds the AWS configuration. */
		home: string
		log: (line: string) => void
		/** The project's root. */
		root: string
	},
): Promise<void> {
	const { region, workers } = declaration

	if (!workers || (await hasStorage(shell, region))) {
		return
	}

	options.log(
		"Creating SST's storage of this account, which the workers' deploy needs once…",
	)

	const directory = await mkdtemp(path.join(tmpdir(), 'turystack-sst-'))
	const app = path.join(directory, 'app')
	const home = path.join(directory, 'home')
	let failure: unknown

	try {
		await mkdir(app)
		await mkdir(home)
		await symlink(path.join(options.home, '.aws'), path.join(home, '.aws'))
		await writeFile(path.join(app, 'package.json'), '{"private":true}\n')
		await writeFile(path.join(app, 'sst.config.ts'), EMPTY_APP)
		await shell.run(
			[
				path.resolve(
					options.root,
					'apps',
					workers.app,
					'node_modules/.bin/sst',
				),
				'secret',
				'list',
				'--stage',
				'bootstrap',
			],
			{
				capture: true,
				cwd: app,
				environment: {
					AWS_REGION: region,
					HOME: home,
					NPM_REGISTRY: REGISTRY,
				},
				input: '',
			},
		)
	} catch (error) {
		// An app with no secret ends in an error too: the parameter tells.
		failure = error
	} finally {
		await rm(directory, {
			force: true,
			recursive: true,
		})
	}

	if (!(await hasStorage(shell, region))) {
		throw new Error(
			`SST did not create its storage (${SST_BOOTSTRAP_PARAMETER} is still missing in ${region}): install the workers' packages, check that these credentials are an administrator's and run bootstrap again`,
			{
				cause: failure,
			},
		)
	}
}
