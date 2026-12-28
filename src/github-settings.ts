import type { Shell } from './commands.js'
import { declaredStages, type InfraDeclaration } from './declaration.js'
import {
	DEFAULT_BASE_BRANCH,
	type GitHubEnvironment,
	type GitHubRuleset,
	githubEnvironments,
	githubRulesets,
} from './github.js'

/**
 * The repository's side of the deploy roles' trust, which only GitHub
 * holds: every environment the workflows name, limited to the branches and
 * tags its role trusts, the release approval's reviewers, and the rulesets
 * that keep the base branch and the `v*` tags to reviewed changes. Written
 * by `bootstrap` with the GitHub CLI of the person running it (`gh auth
 * login`, an administrator of the repository) — no token is kept anywhere.
 *
 * It converges: an environment is replaced with the declared settings, a
 * branch policy nobody declared is removed, a ruleset of the same name is
 * updated rather than added again. Running it twice changes nothing.
 */
export async function configureGitHubRepository(options: {
	declaration: InfraDeclaration
	log: (line: string) => void
	shell: Shell
}): Promise<void> {
	const { declaration, log, shell } = options
	const repository = declaration.repository

	if (!repository) {
		throw new Error(
			'repository: infra/infra.ts names no GitHub repository — bootstrap needs it',
		)
	}

	const baseBranch = declaration.baseBranch ?? DEFAULT_BASE_BRANCH
	const approvers =
		declaration.releaseApprovers && declaration.releaseApprovers.length > 0
			? [
					...declaration.releaseApprovers,
				]
			: [
					(await capture(shell, githubApi('user', '.login'))).trim(),
				]
	const approverIds: number[] = []

	for (const login of approvers) {
		const id = Number(
			(await capture(shell, githubApi(`users/${login}`, '.id'))).trim(),
		)

		if (!Number.isInteger(id) || id <= 0) {
			throw new Error(`GitHub has no user ${login}`)
		}

		approverIds.push(id)
	}

	for (const environment of githubEnvironments(
		baseBranch,
		declaredStages(declaration),
	)) {
		await writeEnvironment(shell, repository, environment, approverIds)
		log(
			`GitHub environment ${environment.name}: ${describeEnvironment(environment)}`,
		)
	}

	const existing = await existingRulesets(shell, repository)

	for (const ruleset of githubRulesets({
		approverIds,
		baseBranch,
	})) {
		const id = existing.get(ruleset.name)

		await shell.run(
			id === undefined
				? githubWrite('POST', `repos/${repository}/rulesets`)
				: githubWrite('PUT', `repos/${repository}/rulesets/${id}`),
			{
				capture: true,
				input: JSON.stringify(ruleset),
			},
		)
		log(`GitHub ruleset ${ruleset.name}: ${describeRuleset(ruleset)}`)
	}

	log(`Release approvers: ${approvers.join(', ')}`)
}

/** `gh api <path>`, its answer narrowed by a jq filter. */
export function githubApi(path: string, jq: string): string[] {
	return [
		'gh',
		'api',
		'--paginate',
		path,
		'--jq',
		jq,
	]
}

/** `gh api --method <method> <path>`, the body read from stdin. */
export function githubWrite(
	method: 'DELETE' | 'POST' | 'PUT',
	path: string,
): string[] {
	return [
		'gh',
		'api',
		'--method',
		method,
		path,
		...(method === 'DELETE'
			? []
			: [
					'--input',
					'-',
				]),
	]
}

async function capture(shell: Shell, command: string[]): Promise<string> {
	return await shell.run(command, {
		capture: true,
	})
}

/**
 * One environment: its settings replaced, then its branch and tag policies
 * brought to exactly the declared ones.
 */
async function writeEnvironment(
	shell: Shell,
	repository: string,
	environment: GitHubEnvironment,
	approverIds: readonly number[],
): Promise<void> {
	const path = `repos/${repository}/environments/${environment.name}`

	await shell.run(githubWrite('PUT', path), {
		capture: true,
		input: JSON.stringify({
			deployment_branch_policy: {
				custom_branch_policies: true,
				protected_branches: false,
			},
			prevent_self_review: false,
			reviewers: environment.reviewers
				? approverIds.map((id) => ({
						id,
						type: 'User',
					}))
				: [],
			wait_timer: 0,
		}),
	})

	const wanted = [
		...environment.branches.map((name) => `branch ${name}`),
		...environment.tags.map((name) => `tag ${name}`),
	]
	const present = (
		await capture(
			shell,
			githubApi(
				`${path}/deployment-branch-policies`,
				'.branch_policies[] | "\\(.id) \\(.type) \\(.name)"',
			),
		)
	)
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => {
			const [id = '', ...rest] = line.split(' ')

			return {
				id,
				policy: rest.join(' '),
			}
		})

	for (const entry of present) {
		if (!wanted.includes(entry.policy)) {
			await shell.run(
				githubWrite('DELETE', `${path}/deployment-branch-policies/${entry.id}`),
				{
					capture: true,
				},
			)
		}
	}

	for (const policy of wanted) {
		if (present.some((entry) => entry.policy === policy)) {
			continue
		}

		const [type = '', ...name] = policy.split(' ')

		await shell.run(githubWrite('POST', `${path}/deployment-branch-policies`), {
			capture: true,
			input: JSON.stringify({
				name: name.join(' '),
				type,
			}),
		})
	}
}

/** The repository's rulesets by name. */
async function existingRulesets(
	shell: Shell,
	repository: string,
): Promise<Map<string, string>> {
	const lines = (
		await capture(
			shell,
			githubApi(`repos/${repository}/rulesets`, '.[] | "\\(.id) \\(.name)"'),
		)
	)
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean)

	return new Map(
		lines.map((line) => {
			const [id = '', ...name] = line.split(' ')

			return [
				name.join(' '),
				id,
			]
		}),
	)
}

function describeEnvironment(environment: GitHubEnvironment): string {
	const refs = [
		...environment.branches.map((name) => `branch ${name}`),
		...environment.tags.map((name) => `tag ${name}`),
	].join(', ')

	return environment.reviewers ? `${refs}, approved by a reviewer` : refs
}

function describeRuleset(ruleset: GitHubRuleset): string {
	return `${ruleset.conditions.ref_name.include.join(', ')} — ${ruleset.rules
		.map((rule) => rule.type)
		.join(', ')}`
}
