import {
	inPromotionOrder,
	STAGES,
	type Stage,
} from '@turystack/nestjs-config/env'

/**
 * What the AWS side knows of the GitHub side: the workflow files the
 * pipeline generates, the refs each one runs on, the environments their
 * jobs name, and which of them each role trusts. The deploy roles' trust
 * policies, the environments `bootstrap` creates and the workflows
 * `@turystack/pipeline` renders all read this one table, so the three
 * cannot drift apart.
 */

/** The workflow files `@turystack/pipeline` writes under `.github/workflows/`. */
export const WORKFLOW_FILES = {
	main: 'main.yml',
	nightly: 'nightly.yml',
	'pull-request': 'pull-request.yml',
	release: 'release.yml',
	rollback: 'rollback.yml',
} as const

export type WorkflowId = keyof typeof WORKFLOW_FILES

/** The branch every commit lands on (roadmap 29, decision 9): trunk-based. */
export const DEFAULT_BASE_BRANCH = 'main'

/** The tags a Release runs on. */
export const RELEASE_TAG_PATTERN = 'v*'

/**
 * The GitHub environment whose required reviewers approve a release into
 * `prd`, apart from `prd` itself — which the production deploy jobs name for
 * their role — so the approval is asked once, not once per job.
 */
export const APPROVAL_ENVIRONMENT = 'prd-approval'

/** The stage whose Discord webhook the Nightly posts a failure to. */
export const NOTIFY_STAGE: Stage = 'dev'

/**
 * The environment of a stage's E2E jobs and Test Sweeper, `<stage>-tests`:
 * apart from the deploy jobs' `<stage>`, so the OIDC token of a job that
 * runs the suite's code names another subject and cannot assume the deploy
 * role.
 */
export function testEnvironmentName(stage: Stage): string {
	return `${stage}-tests`
}

/**
 * The workflows whose jobs may assume a stage's test role: E2E Smoke after
 * Main's deploy of `dev` and a Release's of every other stage, and the
 * Nightly's Test Sweeper of every stage — `prd` too, where a smoke leaves
 * test data as anywhere else — and E2E Full of `dev`.
 */
export function testRoleWorkflows(stage: Stage): readonly WorkflowId[] {
	if (stage === 'dev') {
		return [
			'main',
			'nightly',
		]
	}

	return [
		'nightly',
		'release',
	]
}

/**
 * The workflows whose jobs may assume a stage's deploy role: `dev` is
 * deployed by Main, every other stage by a Release; each but `prd` is
 * drift-checked by the Nightly — which reaches `prd` with its test role
 * alone, never this one — and Rollback reaches all of them — `prd`
 * without approval, by design, but only from the base branch. Without `dev`
 * among `stages`, the build stage trusts Main too: its App Build stores the
 * commit's artifacts with that stage's role, without deploying it.
 */
export function deployRoleWorkflows(
	stage: Stage,
	stages: readonly Stage[] = STAGES,
): readonly WorkflowId[] {
	const workflows: readonly WorkflowId[] = [
		...testRoleWorkflows(stage).filter(
			(workflow) => stage !== 'prd' || workflow !== 'nightly',
		),
		'rollback',
	]
	const builds = inPromotionOrder(stages)[0]

	return stage === builds && !workflows.includes('main')
		? [
				'main',
				...workflows,
			]
		: workflows
}

/**
 * The stage whose Discord webhook the Nightly posts a failure to, among the
 * declared ones: `dev`, whose test environment the base branch reaches.
 * Undefined without `dev`: the Nightly then only fails, with GitHub's own
 * notice.
 */
export function notifyStage(
	stages: readonly Stage[] = STAGES,
): Stage | undefined {
	return stages.includes(NOTIFY_STAGE) ? NOTIFY_STAGE : undefined
}

/**
 * The ref a workflow runs on: a Release on its `v*` tag, the Pull Request on
 * the pull request's merge ref, every other workflow on the base branch —
 * Main is pushed to it, the Nightly's schedule runs on the default branch,
 * and Rollback is dispatched from it.
 */
export function workflowRunRef(
	workflow: WorkflowId,
	baseBranch: string,
): string {
	if (workflow === 'release') {
		return `refs/tags/${RELEASE_TAG_PATTERN}`
	}

	if (workflow === 'pull-request') {
		return 'refs/pull/*/merge'
	}

	return `refs/heads/${baseBranch}`
}

/**
 * The `job_workflow_ref` claims of GitHub's OIDC token a role trusts:
 * `<owner>/<repository>/.github/workflows/<file>@<ref>`, the workflow file
 * the job runs and the ref it was read at. A job outside these workflows,
 * or one of them run from another branch, names another ref.
 */
export function jobWorkflowRefs(options: {
	baseBranch: string
	repository: string
	workflows: readonly WorkflowId[]
}): string[] {
	return [
		...new Set(
			options.workflows.map(
				(workflow) =>
					`${options.repository}/.github/workflows/${WORKFLOW_FILES[workflow]}@${workflowRunRef(workflow, options.baseBranch)}`,
			),
		),
	].sort()
}

/** One environment as `bootstrap` writes it on GitHub. */
export type GitHubEnvironment = {
	/** The branches its jobs may run on. */
	branches: string[]
	name: string
	/** Whether a job naming it waits for one of the release approvers. */
	reviewers: boolean
	/** The tag patterns its jobs may run on. */
	tags: string[]
}

function environmentOf(
	name: string,
	workflows: readonly WorkflowId[],
	baseBranch: string,
	reviewers = false,
): GitHubEnvironment {
	return {
		branches: workflows.some((workflow) => workflow !== 'release')
			? [
					baseBranch,
				]
			: [],
		name,
		reviewers,
		tags: workflows.includes('release')
			? [
					RELEASE_TAG_PATTERN,
				]
			: [],
	}
}

/**
 * Every environment the generated workflows name, each limited to the refs
 * its role trusts: a declared stage's deploy environment, its test
 * environment, and the release approval, which only a `v*` tag reaches and
 * a reviewer opens.
 */
export function githubEnvironments(
	baseBranch: string,
	stages: readonly Stage[] = STAGES,
): GitHubEnvironment[] {
	const declared = inPromotionOrder(stages)

	return [
		...declared.flatMap((stage) => [
			environmentOf(stage, deployRoleWorkflows(stage, declared), baseBranch),
			environmentOf(
				testEnvironmentName(stage),
				testRoleWorkflows(stage),
				baseBranch,
			),
		]),
		// Promote waits for the approval before `prd` only.
		...(declared.includes('prd')
			? [
					environmentOf(
						APPROVAL_ENVIRONMENT,
						[
							'release',
						],
						baseBranch,
						true,
					),
				]
			: []),
	]
}

/** A repository ruleset, as GitHub's REST API takes it. */
export type GitHubRuleset = {
	bypass_actors: {
		actor_id: number
		actor_type: 'User'
		bypass_mode: 'always'
	}[]
	conditions: {
		ref_name: {
			exclude: string[]
			include: string[]
		}
	}
	enforcement: 'active'
	name: string
	rules: {
		parameters?: Record<string, boolean | number>
		type: string
	}[]
	target: 'branch' | 'tag'
}

/**
 * The two rulesets that make the trust policies mean what they say. A
 * workflow file is trusted by its path and ref, so whoever writes the base
 * branch or a `v*` tag writes what the deploy roles run: the base branch
 * takes changes only through a reviewed pull request, never a force push or
 * a deletion; a `v*` tag is created, moved or deleted only by a release
 * approver. The approvers bypass both.
 */
export function githubRulesets(options: {
	approverIds: readonly number[]
	baseBranch: string
}): GitHubRuleset[] {
	const bypass = options.approverIds.map((id) => ({
		actor_id: id,
		actor_type: 'User' as const,
		bypass_mode: 'always' as const,
	}))

	return [
		{
			bypass_actors: bypass,
			conditions: {
				ref_name: {
					exclude: [],
					include: [
						`refs/heads/${options.baseBranch}`,
					],
				},
			},
			enforcement: 'active',
			name: 'Base Branch',
			rules: [
				{
					type: 'deletion',
				},
				{
					type: 'non_fast_forward',
				},
				{
					parameters: {
						dismiss_stale_reviews_on_push: true,
						require_code_owner_review: false,
						require_last_push_approval: false,
						required_approving_review_count: 1,
						required_review_thread_resolution: false,
					},
					type: 'pull_request',
				},
			],
			target: 'branch',
		},
		{
			bypass_actors: bypass,
			conditions: {
				ref_name: {
					exclude: [],
					include: [
						`refs/tags/${RELEASE_TAG_PATTERN}`,
					],
				},
			},
			enforcement: 'active',
			name: 'Release Tags',
			rules: [
				{
					type: 'creation',
				},
				{
					parameters: {
						update_allows_fetch_and_merge: false,
					},
					type: 'update',
				},
				{
					type: 'deletion',
				},
			],
			target: 'tag',
		},
	]
}
