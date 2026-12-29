import { describe, expect, it } from 'vitest'

import { ACME } from './__fixtures__/declaration.js'
import type { Shell } from './commands.js'
import {
	deployRoleWorkflows,
	githubEnvironments,
	githubRulesets,
	jobWorkflowRefs,
	notifyStage,
	testEnvironmentName,
	testRoleWorkflows,
} from './github.js'
import { configureGitHubRepository } from './github-settings.js'

describe('the environments', () => {
	it('limits each environment to the refs of the workflows its role trusts, and only the approval has reviewers', () => {
		expect(
			githubEnvironments('main').map(
				(environment) =>
					`${environment.name}: ${[
						...environment.branches.map((name) => `branch ${name}`),
						...environment.tags.map((name) => `tag ${name}`),
					].join(', ')}${environment.reviewers ? ' · reviewers' : ''}`,
			),
		).toEqual([
			'dev: branch main',
			'dev-tests: branch main',
			'stg: branch main, tag v*',
			'stg-tests: branch main, tag v*',
			'prd: branch main, tag v*',
			'prd-tests: branch main, tag v*',
			'prd-approval: tag v* · reviewers',
		])
	})

	it('names only the declared stages, and lets Main build with prd when it is the only one', () => {
		expect(
			githubEnvironments('main', [
				'prd',
			]).map(
				(environment) =>
					`${environment.name}: ${[
						...environment.branches.map((name) => `branch ${name}`),
						...environment.tags.map((name) => `tag ${name}`),
					].join(', ')}${environment.reviewers ? ' · reviewers' : ''}`,
			),
		).toEqual([
			'prd: branch main, tag v*',
			'prd-tests: branch main, tag v*',
			'prd-approval: tag v* · reviewers',
		])
		expect(
			deployRoleWorkflows('prd', [
				'prd',
			]),
		).toEqual([
			'main',
			'release',
			'rollback',
		])
		expect(deployRoleWorkflows('prd')).toEqual([
			'release',
			'rollback',
		])
		expect(
			deployRoleWorkflows('stg', [
				'stg',
				'prd',
			]),
		).toEqual([
			'main',
			'nightly',
			'release',
			'rollback',
		])
		expect(
			githubEnvironments('main', [
				'dev',
			]).map((environment) => environment.name),
		).toEqual([
			'dev',
			'dev-tests',
		])
		expect(notifyStage()).toBe('dev')
		expect(
			notifyStage([
				'prd',
			]),
		).toBeUndefined()
	})

	it('names every workflow at the ref it runs on', () => {
		expect(
			jobWorkflowRefs({
				baseBranch: 'trunk',
				repository: 'acme-org/acme',
				workflows: [
					...deployRoleWorkflows('stg'),
					...testRoleWorkflows('dev'),
				],
			}),
		).toEqual([
			'acme-org/acme/.github/workflows/main.yml@refs/heads/trunk',
			'acme-org/acme/.github/workflows/nightly.yml@refs/heads/trunk',
			'acme-org/acme/.github/workflows/release.yml@refs/tags/v*',
			'acme-org/acme/.github/workflows/rollback.yml@refs/heads/trunk',
		])
		expect(testEnvironmentName('prd')).toBe('prd-tests')
	})

	it('keeps the base branch to reviewed pull requests and the v* tags to the approvers', () => {
		const [branch, tags] = githubRulesets({
			approverIds: [
				42,
			],
			baseBranch: 'main',
		})

		expect(branch?.conditions.ref_name.include).toEqual([
			'refs/heads/main',
		])
		expect(branch?.rules.map((rule) => rule.type)).toEqual([
			'deletion',
			'non_fast_forward',
			'pull_request',
		])
		expect(tags?.conditions.ref_name.include).toEqual([
			'refs/tags/v*',
		])
		expect(tags?.rules.map((rule) => rule.type)).toEqual([
			'creation',
			'update',
			'deletion',
		])
		expect(tags?.bypass_actors).toEqual([
			{
				actor_id: 42,
				actor_type: 'User',
				bypass_mode: 'always',
			},
		])
	})
})

/** A `gh` that answers from a table and records every call with its body. */
function fakeGitHub(answers: Record<string, string>) {
	const calls: {
		command: string
		input?: unknown
	}[] = []
	const shell: Shell = {
		async run(command, options = {}) {
			const line = command.join(' ')

			calls.push({
				command: line,
				input:
					options.input === undefined ? undefined : JSON.parse(options.input),
			})

			return answers[line] ?? ''
		},
	}

	return {
		calls,
		shell,
	}
}

/** The fixture, with the repository bootstrap needs. */
const DECLARATION = {
	...ACME,
	repository: 'acme-org/acme',
}

const POLICIES = (environment: string) =>
	`gh api --paginate repos/acme-org/acme/environments/${environment}/deployment-branch-policies --jq .branch_policies[] | "\\(.id) \\(.type) \\(.name)"`

describe('configureGitHubRepository', () => {
	it('writes every environment, brings its policies to the declared ones, and updates a ruleset that exists', async () => {
		const { calls, shell } = fakeGitHub({
			'gh api --paginate repos/acme-org/acme/rulesets --jq .[] | "\\(.id) \\(.name)"':
				'7 Release Tags\n',
			'gh api --paginate user --jq .login': 'owner\n',
			'gh api --paginate users/owner --jq .id': '42\n',
			// prd already allows main, and someone added every branch.
			[POLICIES('prd')]: '1 branch main\n2 branch *\n',
		})
		const lines: string[] = []

		await configureGitHubRepository({
			declaration: DECLARATION,
			log: (line) => lines.push(line),
			shell,
		})

		const writes = calls.filter((call) => call.command.includes('--method'))

		expect(writes.map((call) => call.command)).toEqual([
			'gh api --method PUT repos/acme-org/acme/environments/dev --input -',
			'gh api --method POST repos/acme-org/acme/environments/dev/deployment-branch-policies --input -',
			'gh api --method PUT repos/acme-org/acme/environments/dev-tests --input -',
			'gh api --method POST repos/acme-org/acme/environments/dev-tests/deployment-branch-policies --input -',
			'gh api --method PUT repos/acme-org/acme/environments/stg --input -',
			'gh api --method POST repos/acme-org/acme/environments/stg/deployment-branch-policies --input -',
			'gh api --method POST repos/acme-org/acme/environments/stg/deployment-branch-policies --input -',
			'gh api --method PUT repos/acme-org/acme/environments/stg-tests --input -',
			'gh api --method POST repos/acme-org/acme/environments/stg-tests/deployment-branch-policies --input -',
			'gh api --method POST repos/acme-org/acme/environments/stg-tests/deployment-branch-policies --input -',
			'gh api --method PUT repos/acme-org/acme/environments/prd --input -',
			'gh api --method DELETE repos/acme-org/acme/environments/prd/deployment-branch-policies/2',
			'gh api --method POST repos/acme-org/acme/environments/prd/deployment-branch-policies --input -',
			'gh api --method PUT repos/acme-org/acme/environments/prd-tests --input -',
			'gh api --method POST repos/acme-org/acme/environments/prd-tests/deployment-branch-policies --input -',
			'gh api --method POST repos/acme-org/acme/environments/prd-tests/deployment-branch-policies --input -',
			'gh api --method PUT repos/acme-org/acme/environments/prd-approval --input -',
			'gh api --method POST repos/acme-org/acme/environments/prd-approval/deployment-branch-policies --input -',
			'gh api --method POST repos/acme-org/acme/rulesets --input -',
			'gh api --method PUT repos/acme-org/acme/rulesets/7 --input -',
		])
		expect(
			writes
				.filter((call) => call.command.includes('environments/prd/'))
				.map((call) => call.input),
		).toEqual([
			undefined,
			{
				name: 'v*',
				type: 'tag',
			},
		])

		const settings = (environment: string) =>
			writes.find(
				(call) =>
					call.command ===
					`gh api --method PUT repos/acme-org/acme/environments/${environment} --input -`,
			)?.input

		expect(settings('prd-approval')).toEqual({
			deployment_branch_policy: {
				custom_branch_policies: true,
				protected_branches: false,
			},
			prevent_self_review: false,
			reviewers: [
				{
					id: 42,
					type: 'User',
				},
			],
			wait_timer: 0,
		})
		expect(settings('prd')).toMatchObject({
			reviewers: [],
		})
		expect(lines.at(-1)).toBe('Release approvers: owner')
	})

	it('names the declared approvers instead of the person running it, and fails on a login GitHub does not know', async () => {
		const { calls, shell } = fakeGitHub({
			'gh api --paginate users/release-lead --jq .id': '9\n',
		})

		await expect(
			configureGitHubRepository({
				declaration: {
					...DECLARATION,
					releaseApprovers: [
						'release-lead',
						'nobody',
					],
				},
				log: () => undefined,
				shell,
			}),
		).rejects.toThrow('GitHub has no user nobody')
		expect(calls.map((call) => call.command)).not.toContain(
			'gh api --paginate user --jq .login',
		)
		expect(calls.some((call) => call.command.includes('--method'))).toBe(false)
	})
})
