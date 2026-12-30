import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ACME } from './__fixtures__/declaration.js'
import {
	BLUEPRINT_BRANCH_IGNORED_CHANGES,
	blueprintBuildSpec,
	writeSecretsCommand,
} from './amplify.js'
import { amplify } from './declaration.js'

const BLUEPRINT =
	ACME.blueprint ??
	amplify({
		app: 'blueprint',
	})

/** The commands of one phase of the build spec, in order. */
function phase(spec: string, name: 'build' | 'preBuild'): string[] {
	const lines = spec.split('\n')
	const start = lines.indexOf(`        ${name}:`)
	const commands: string[] = []

	for (const line of lines.slice(start + 2)) {
		if (!line.startsWith('            - ')) {
			break
		}

		const command = line.slice('            - '.length)

		// A double-quoted YAML scalar is JSON: the writer's line.
		commands.push(command.startsWith('"') ? JSON.parse(command) : command)
	}

	return commands
}

const directories: string[] = []

afterEach(() => {
	for (const directory of directories.splice(0)) {
		rmSync(directory, {
			force: true,
			recursive: true,
		})
	}
})

function git(directory: string, ...args: string[]): string {
	return execFileSync('git', args, {
		cwd: directory,
		encoding: 'utf8',
		env: {
			...process.env,
			GIT_AUTHOR_EMAIL: 'test@example.com',
			GIT_AUTHOR_NAME: 'test',
			GIT_COMMITTER_EMAIL: 'test@example.com',
			GIT_COMMITTER_NAME: 'test',
		},
	}).trim()
}

/**
 * A clone like Amplify's: the repository with two commits on main, cloned
 * at its head. Returns the clone and both commits.
 */
function cloneWithHistory(): {
	clone: string
	first: string
	head: string
} {
	const root = mkdtempSync(join(tmpdir(), 'turystack-infra-amplify-'))

	directories.push(root)

	const origin = join(root, 'origin')

	execFileSync('git', [
		'init',
		'--quiet',
		'--initial-branch',
		'main',
		origin,
	])
	writeFileSync(join(origin, 'file.txt'), 'one')
	git(origin, 'add', '.')
	git(origin, 'commit', '--quiet', '--message', 'one')

	const first = git(origin, 'rev-parse', 'HEAD')

	writeFileSync(join(origin, 'file.txt'), 'two')
	git(origin, 'commit', '--quiet', '--all', '--message', 'two')

	const head = git(origin, 'rev-parse', 'HEAD')
	const clone = join(root, 'clone')

	execFileSync('git', [
		'clone',
		'--quiet',
		origin,
		clone,
	])

	return {
		clone,
		first,
		head,
	}
}

/** The commit checkout of the preBuild phase, run by `sh` as Amplify would. */
function checkout(clone: string, commit: string) {
	const commands = phase(blueprintBuildSpec(BLUEPRINT), 'preBuild').slice(0, 3)

	return spawnSync(
		'sh',
		[
			'-e',
			'-c',
			commands.join('\n'),
		],
		{
			cwd: clone,
			encoding: 'utf8',
			env: {
				...process.env,
				BLUEPRINT_COMMIT: commit,
			},
		},
	)
}

describe('blueprintBuildSpec', () => {
	it('builds the app from the monorepo root, its .next the artifact, appRoot the app folder', () => {
		const spec = blueprintBuildSpec(BLUEPRINT)

		expect(spec).toContain('  - appRoot: apps/blueprint\n')
		expect(spec).toContain('      buildPath: /\n')
		expect(spec).toContain('        baseDirectory: apps/blueprint/.next\n')
		expect(phase(spec, 'preBuild').slice(3)).toEqual([
			writeSecretsCommand('apps/blueprint/.env.production'),
			'nvm install 24',
			'npm install --global pnpm@10',
			"echo 'node-linker=hoisted' >> .npmrc",
			'pnpm install --frozen-lockfile',
		])
		expect(phase(spec, 'build')).toEqual([
			'pnpm --filter "{./apps/blueprint}..." run --if-present build',
		])
		// The spec names no secret: the branch's BLUEPRINT_SECRETS does.
		expect(spec).not.toContain('BLUEPRINT_PASSWORD')
	})

	it('builds the blueprint from the folder the root package.json resolved', () => {
		const spec = blueprintBuildSpec({
			...BLUEPRINT,
			folder: 'blueprint',
		})

		expect(spec).toContain('  - appRoot: blueprint\n')
		expect(spec).toContain('        baseDirectory: blueprint/.next\n')
		expect(phase(spec, 'build')).toEqual([
			'pnpm --filter "{./blueprint}..." run --if-present build',
		])
	})

	it('builds the commit it was asked for, not the head of the branch Amplify cloned', () => {
		const { clone, first, head } = cloneWithHistory()
		const result = checkout(clone, first)

		expect(result.status, result.stderr).toBe(0)
		expect(git(clone, 'rev-parse', 'HEAD')).toBe(first)
		expect(first).not.toBe(head)
	})

	it('fails the job when the commit is missing, unknown or abbreviated', () => {
		const { clone, first } = cloneWithHistory()

		expect(checkout(clone, '').status).not.toBe(0)
		expect(checkout(clone, 'f'.repeat(40)).status).not.toBe(0)
		// An abbreviated sha checks out, but HEAD is not the text asked for.
		expect(checkout(clone, first.slice(0, 12)).status).not.toBe(0)
	})

	/** The writer of the preBuild phase, run by `sh` with this environment. */
	function writeSecrets(environment: Record<string, string>) {
		const root = mkdtempSync(join(tmpdir(), 'turystack-infra-amplify-'))

		directories.push(root)

		const write = phase(blueprintBuildSpec(BLUEPRINT), 'preBuild')[3] ?? ''
		const result = spawnSync(
			'sh',
			[
				'-e',
				'-c',
				`mkdir -p apps/blueprint && ${write}`,
			],
			{
				cwd: root,
				encoding: 'utf8',
				env: {
					...environment,
					PATH: process.env.PATH ?? '',
				},
			},
		)

		return {
			file: join(root, 'apps/blueprint/.env.production'),
			result,
		}
	}

	it("hands the server the secrets the branch names only, quoted with $ escaped in the app's .env.production", () => {
		const { file, result } = writeSecrets({
			BLUEPRINT_PASSWORD: `pa$$word #1 "q" it's \\ end`,
			BLUEPRINT_SECRETS: 'BLUEPRINT_PASSWORD BLUEPRINT_SESSION_SECRET',
			BLUEPRINT_SESSION_SECRET: 'line one\nline two',
			OTHER: 'kept out',
		})

		expect(result.status, result.stderr).toBe(0)
		// The form @next/env 16 reads back byte for byte (probed with it).
		expect(readFileSync(file, 'utf8')).toBe(
			[
				// It holds a single quote: backticks.
				`BLUEPRINT_PASSWORD=\`pa\\$\\$word #1 "q" it's \\ end\``,
				`BLUEPRINT_SESSION_SECRET='line one\nline two'`,
				'',
			].join('\n'),
		)
	})

	it('fails the job rather than garble a secret holding every quote character', () => {
		const { result } = writeSecrets({
			BLUEPRINT_PASSWORD: `'"\`all three`,
			BLUEPRINT_SECRETS: 'BLUEPRINT_PASSWORD',
		})

		expect(result.status).not.toBe(0)
		expect(result.stderr).toContain(
			'blueprint secret BLUEPRINT_PASSWORD holds every quote character',
		)
	})

	it('fails the job before it installs anything when a named secret is empty', () => {
		const { result } = writeSecrets({
			BLUEPRINT_PASSWORD: 'password',
			BLUEPRINT_SECRETS: 'BLUEPRINT_PASSWORD BLUEPRINT_SESSION_SECRET',
		})

		expect(result.status).not.toBe(0)
		expect(result.stderr).toContain(
			'blueprint secrets missing in the branch BLUEPRINT_SESSION_SECRET',
		)
	})

	it('leaves the commit variable to deploy-blueprint when up updates the branch', () => {
		expect(BLUEPRINT_BRANCH_IGNORED_CHANGES).toEqual([
			'environmentVariables["BLUEPRINT_COMMIT"]',
		])
	})
})
