import type { Stage } from '@turystack/nestjs-config/env'

import { awsResourceName } from './names.js'

/**
 * One Lambda of an API that runs as functions, as the `plan.json` of
 * `nestjs-serverless build` lists it, with the API Gateway routes it answers.
 */
export type ApiFunction = {
	name: string
	routeKeys: string[]
}

/** The artifact of a commit holding every function's bundle and the plan. */
export const apiFunctionsArtifact = (app: string) => `${app}-functions`

/** The plan, inside the artifact and the build's folder. */
export const API_FUNCTIONS_PLAN = 'plan.json'

/** The folder of the API app `nestjs-serverless build` writes to. */
export const API_FUNCTIONS_DIRECTORY = 'dist-functions'

/** What every function answers `{ warm: true }` to, once it started. */
export const WARMUP_EVENT = {
	source: 'turystack.warmup',
}

/** The alias every caller of a function goes through: the version that is live. */
export const LIVE_ALIAS = 'live'

/** API Gateway gives up on a function after 30 s: it stops just before. */
export const API_FUNCTION_TIMEOUT_SECONDS = 29

const FUNCTION_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** `<stage>-<project>-api-<audience>-<domain>-fn`. */
export function apiFunctionName(
	stage: Stage,
	project: string,
	name: string,
): string {
	return awsResourceName(stage, project, `api-${name}`, 'fn')
}

/** @throws {Error} when the file is not a plan. */
export function parseApiFunctions(json: string): ApiFunction[] {
	const { functions } = JSON.parse(json) as {
		functions?: ApiFunction[]
	}
	const isPlan =
		Array.isArray(functions) &&
		functions.length > 0 &&
		functions.every(
			({ name, routeKeys }) =>
				FUNCTION_NAME.test(name) &&
				Array.isArray(routeKeys) &&
				routeKeys.every((key) => typeof key === 'string'),
		)

	if (!isPlan) {
		throw new Error(
			`${API_FUNCTIONS_PLAN}: expected the functions nestjs-serverless build writes`,
		)
	}

	return functions
}

/**
 * The stage before a commit's code is in its functions: the new ones exist
 * and no route leads to them, the ones that leave still answer.
 */
export function withNewFunctions(
	current: readonly ApiFunction[],
	next: readonly ApiFunction[],
): ApiFunction[] {
	const names = new Set(current.map(({ name }) => name))

	return [
		...current,
		...next
			.filter(({ name }) => !names.has(name))
			.map(({ name }) => ({
				name,
				routeKeys: [],
			})),
	]
}

/** The functions a commit gives a route to: their code is live before it is. */
export function gainingFunctions(
	current: readonly ApiFunction[],
	next: readonly ApiFunction[],
): Set<string> {
	return new Set(
		next
			.filter(({ name, routeKeys }) => {
				const before = current.find((one) => one.name === name)?.routeKeys

				return routeKeys.some((key) => !before?.includes(key))
			})
			.map(({ name }) => name),
	)
}
