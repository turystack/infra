import { CommandFailure, type Shell } from './commands.js'
import { declaredStages, type InfraDeclaration } from './declaration.js'
import {
	DEFAULT_BASE_BRANCH,
	type GitHubEnvironment,
	type GitHubRuleset,
	githubEnvironments,
	githubRulesets,
} from './github.js'

/** What GitHub refuses with when the repository's plan lacks a feature. */
const PLAN_REFUSAL = /upgrade to github|billing plan/i

/** What `bootstrap` must know of the repository before it creates anything. */
export type GitHubRepository = {
	/** Whether the plan has rulesets; a private repository on the Free plan has none. */
	hasRulesets: boolean
	/**
	 * What the `sub` of the repository's tokens starts with. A repository
	 * created after July 15, 2026 carries ids: `repo:<owner>@<id>/<name>@<id>`.
	 */
	subjectPrefix: string
}

/**
 * Reads the repository with the person's own `gh`, before anything exists on
 * AWS: no login, no access or a customised token stops `bootstrap` here.
 */
export async function readGitHubRepository(
	repository: string,
	shell: Shell,
): Promise<GitHubRepository> {
	const subject = JSON.parse(
		await capture(shell, [
			'gh',
			'api',
			`repos/${repository}/actions/oidc/customization/sub`,
		]),
	) as {
		sub_claim_prefix?: string
		use_default: boolean
	}

	if (!subject.use_default) {
		throw new Error(
			`${repository} customises the subject of its OIDC tokens, and the roles trust the default one: gh api --method PUT repos/${repository}/actions/oidc/customization/sub -F use_default=true, then run bootstrap again.`,
		)
	}

	return {
		hasRulesets: (await existingRulesets(shell, repository)) !== undefined,
		subjectPrefix: subject.sub_claim_prefix ?? `repo:${repository}`,
	}
}

/**
 * The repository's side of the deploy roles' trust, which only GitHub
 * holds: every environment the workflows name, limited to the base branch,
 * and the rulesets that keep that branch to reviewed changes and a `v*` tag
 * on the commit it was created on. Written
 * by `bootstrap` with the GitHub CLI of the person running it (`gh auth
 * login`, an administrator of the repository) — no token is kept anywhere.
 *
 * A private repository on GitHub's Free plan has no rulesets and no branch
 * limit on an environment. What the plan refuses is said, line by line, and
 * the rest goes on: the roles still trust only the generated workflows.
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
		if (await planAllows(writeEnvironment(shell, repository, environment))) {
			log(
				`GitHub environment ${environment.name}: branch ${environment.branch}`,
			)
		} else {
			log(
				`NOT PROTECTED — GitHub environment ${environment.name}: the repository's plan cannot limit it to ${environment.branch}.`,
			)
		}
	}

	const existing = await existingRulesets(shell, repository)

	if (!existing) {
		log(unprotectedNotice(baseBranch))

		return
	}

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

/** What a repository without rulesets is left open to. */
export function unprotectedNotice(baseBranch: string): string {
	return `NOT PROTECTED — the repository's plan has no rulesets: whoever has write access can push to ${baseBranch} with no review, and so change what the workflows deploy, and can move or delete a v* tag. GitHub Pro, Team or a public repository has them; run bootstrap again after the change.`
}

/** Whether the plan took a write; any other failure is thrown. */
async function planAllows(write: Promise<void>): Promise<boolean> {
	try {
		await write

		return true
	} catch (error) {
		if (isPlanRefusal(error)) {
			return false
		}

		throw error
	}
}

function isPlanRefusal(error: unknown): boolean {
	return error instanceof CommandFailure && PLAN_REFUSAL.test(error.output)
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
 * One environment: its settings replaced, then its policies brought to the
 * base branch alone.
 */
async function writeEnvironment(
	shell: Shell,
	repository: string,
	environment: GitHubEnvironment,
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
			reviewers: [],
			wait_timer: 0,
		}),
	})

	const wanted = `branch ${environment.branch}`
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
		if (entry.policy !== wanted) {
			await shell.run(
				githubWrite('DELETE', `${path}/deployment-branch-policies/${entry.id}`),
				{
					capture: true,
				},
			)
		}
	}

	if (present.every((entry) => entry.policy !== wanted)) {
		await shell.run(githubWrite('POST', `${path}/deployment-branch-policies`), {
			capture: true,
			input: JSON.stringify({
				name: environment.branch,
				type: 'branch',
			}),
		})
	}
}

/** The repository's rulesets by name; `undefined` when its plan has none. */
async function existingRulesets(
	shell: Shell,
	repository: string,
): Promise<Map<string, string> | undefined> {
	let answer: string

	try {
		answer = await capture(
			shell,
			githubApi(`repos/${repository}/rulesets`, '.[] | "\\(.id) \\(.name)"'),
		)
	} catch (error) {
		if (isPlanRefusal(error)) {
			return undefined
		}

		throw error
	}

	const lines = answer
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

function describeRuleset(ruleset: GitHubRuleset): string {
	return `${ruleset.conditions.ref_name.include.join(', ')} — ${ruleset.rules
		.map((rule) => rule.type)
		.join(', ')}`
}
