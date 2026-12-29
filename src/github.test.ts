import { describe, expect, it } from 'vitest'

import { ACME } from './__fixtures__/declaration.js'
import { CommandFailure, type Shell } from './commands.js'
import {
	deployRoleWorkflows,
	githubEnvironments,
	githubRulesets,
	jobWorkflowRefs,
	testEnvironmentName,
	testRoleWorkflows,
} from './github.js'
import {
	configureGitHubRepository,
	readGitHubRepository,
	unprotectedNotice,
} from './github-settings.js'

describe('the environments', () => {
	it('limits each environment to the base branch, where every workflow a role trusts runs', () => {
		expect(
			githubEnvironments('main').map(
				(environment) => `${environment.name}: ${environment.branch}`,
			),
		).toEqual([
			'dev: main',
			'dev-tests: main',
			'stg: main',
			'stg-tests: main',
			'prd: main',
			'prd-tests: main',
		])
	})

	it('names only the declared stages, and lets Main build with prd when it is the only one', () => {
		expect(
			githubEnvironments('main', [
				'prd',
			]).map((environment) => `${environment.name}: ${environment.branch}`),
		).toEqual([
			'prd: main',
			'prd-tests: main',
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
			'acme-org/acme/.github/workflows/release.yml@refs/heads/trunk',
			'acme-org/acme/.github/workflows/rollback.yml@refs/heads/trunk',
		])
		expect(testEnvironmentName('prd')).toBe('prd-tests')
	})

	it('keeps the base branch to reviewed pull requests, and a v* tag, which a Release creates, where it is', () => {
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
function fakeGitHub(answers: Record<string, string | Error>) {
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

			const answer = answers[line] ?? ''

			if (answer instanceof Error) {
				throw answer
			}

			return answer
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
			// prd already allows main, and still the tags a Release ran on.
			[POLICIES('prd')]: '1 branch main\n2 tag v*\n',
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
			'gh api --method PUT repos/acme-org/acme/environments/stg-tests --input -',
			'gh api --method POST repos/acme-org/acme/environments/stg-tests/deployment-branch-policies --input -',
			'gh api --method PUT repos/acme-org/acme/environments/prd --input -',
			'gh api --method DELETE repos/acme-org/acme/environments/prd/deployment-branch-policies/2',
			'gh api --method PUT repos/acme-org/acme/environments/prd-tests --input -',
			'gh api --method POST repos/acme-org/acme/environments/prd-tests/deployment-branch-policies --input -',
			'gh api --method POST repos/acme-org/acme/rulesets --input -',
			'gh api --method PUT repos/acme-org/acme/rulesets/7 --input -',
		])
		expect(
			writes
				.filter((call) => call.command.includes('environments/stg/'))
				.map((call) => call.input),
		).toEqual([
			{
				name: 'main',
				type: 'branch',
			},
		])

		const settings = (environment: string) =>
			writes.find(
				(call) =>
					call.command ===
					`gh api --method PUT repos/acme-org/acme/environments/${environment} --input -`,
			)?.input

		expect(settings('prd')).toEqual({
			deployment_branch_policy: {
				custom_branch_policies: true,
				protected_branches: false,
			},
			prevent_self_review: false,
			reviewers: [],
			wait_timer: 0,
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

const RULESETS =
	'gh api --paginate repos/acme-org/acme/rulesets --jq .[] | "\\(.id) \\(.name)"'
const SUBJECT = 'gh api repos/acme-org/acme/actions/oidc/customization/sub'

/** What gh prints, and exits 1, in a private repository on the Free plan. */
const FREE_PLAN = new CommandFailure(
	'gh api exited 1',
	'{"message":"Upgrade to GitHub Pro or make this repository public to enable this feature.","status":"403"}',
)

describe('readGitHubRepository', () => {
	it('takes the name GitHub gives the repository in its tokens, ids included', async () => {
		const { shell } = fakeGitHub({
			[SUBJECT]:
				'{"use_default":true,"use_immutable_subject":true,"sub_claim_prefix":"repo:acme-org@11/acme@22"}',
		})

		await expect(readGitHubRepository('acme-org/acme', shell)).resolves.toEqual(
			{
				hasRulesets: true,
				subjectPrefix: 'repo:acme-org@11/acme@22',
			},
		)
	})

	it('falls back to the plain name, and says when the plan has no rulesets', async () => {
		const { shell } = fakeGitHub({
			[RULESETS]: FREE_PLAN,
			[SUBJECT]: '{"use_default":true}',
		})

		await expect(readGitHubRepository('acme-org/acme', shell)).resolves.toEqual(
			{
				hasRulesets: false,
				subjectPrefix: 'repo:acme-org/acme',
			},
		)
	})

	it('refuses a customised subject, and any failure that is not the plan', async () => {
		await expect(
			readGitHubRepository(
				'acme-org/acme',
				fakeGitHub({
					[SUBJECT]: '{"use_default":false}',
				}).shell,
			),
		).rejects.toThrow('customises the subject of its OIDC tokens')
		await expect(
			readGitHubRepository(
				'acme-org/acme',
				fakeGitHub({
					[RULESETS]: new CommandFailure('exited 1', '{"message":"Not Found"}'),
					[SUBJECT]: '{"use_default":true}',
				}).shell,
			),
		).rejects.toThrow('exited 1')
	})
})

describe('configureGitHubRepository on a plan without protection', () => {
	it('goes on, and says each thing left unprotected', async () => {
		const { calls, shell } = fakeGitHub({
			'gh api --method POST repos/acme-org/acme/environments/prd/deployment-branch-policies --input -':
				FREE_PLAN,
			'gh api --paginate user --jq .login': 'owner\n',
			'gh api --paginate users/owner --jq .id': '42\n',
			[RULESETS]: FREE_PLAN,
		})
		const lines: string[] = []

		await configureGitHubRepository({
			declaration: DECLARATION,
			log: (line) => lines.push(line),
			shell,
		})

		expect(lines.filter((line) => line.startsWith('NOT PROTECTED'))).toEqual([
			"NOT PROTECTED — GitHub environment prd: the repository's plan cannot limit it to main.",
			unprotectedNotice('main'),
		])
		expect(
			calls.some((call) =>
				call.command.includes('--method POST repos/acme-org/acme/rulesets'),
			),
		).toBe(false)
	})

	it('still fails on any other refusal', async () => {
		const { shell } = fakeGitHub({
			'gh api --method PUT repos/acme-org/acme/environments/dev --input -':
				new CommandFailure('exited 1', '{"message":"Must have admin rights"}'),
			'gh api --paginate user --jq .login': 'owner\n',
			'gh api --paginate users/owner --jq .id': '42\n',
		})

		await expect(
			configureGitHubRepository({
				declaration: DECLARATION,
				log: () => undefined,
				shell,
			}),
		).rejects.toThrow('exited 1')
	})
})
