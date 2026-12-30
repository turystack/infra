import { expect, it } from 'vitest'

import { ACME } from './__fixtures__/declaration.js'
import {
	mockPulumi,
	type Registered,
	resolvedValue,
	settle,
} from './__fixtures__/mocks.js'
import { email, type InfraDeclaration } from './declaration.js'
import { sharedProgram } from './shared-program.js'
import { stageProgram } from './stage-program.js'

const PULUMI_PROGRAM_TIMEOUT_MILLISECONDS = 60_000

const DECLARED: InfraDeclaration = {
	...ACME,
	domain: {
		zone: 'acme.com',
	},
	email: email({
		identity: 'acme.com',
	}),
}

/** Every resource by type and name, and in full what a page could touch. */
function described(registered: Registered[]): string[] {
	return registered
		.map(({ inputs, name, type }) => {
			const inFull =
				type.startsWith('aws:amplify/') ||
				type.startsWith('aws:ssm/') ||
				/-deploy(-guardrails|-publish)?$/.test(name)

			return inFull
				? `${type} ${name} ${JSON.stringify(inputs)}`
				: `${type} ${name}`
		})
		.sort()
}

/** Written before `pages` existed: a declaration without them keeps every byte. */
it('keeps what a declaration without pages deploys, to the byte', {
	timeout: PULUMI_PROGRAM_TIMEOUT_MILLISECONDS,
}, async () => {
	const shared = mockPulumi('shared')
	const sharedOutputs = await sharedProgram(DECLARED, {
		githubAccessToken: 'github-token',
		repository: 'acme-org/acme',
		secretsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/state',
		subjectPrefix: 'repo:acme-org@11/acme@22',
	})()

	await resolvedValue(sharedOutputs.previewRole)
	await settle(shared)

	const lines = [
		`outputs ${Object.keys(sharedOutputs).join(' ')}`,
		...described(shared),
	]

	for (const stage of [
		'dev',
		'prd',
	]) {
		const registered = mockPulumi(stage)
		const outputs = await stageProgram(DECLARED, stage, {
			apiImage: 'abc123',
		})()

		await resolvedValue(outputs.apiUrl)
		await settle(registered)
		lines.push(
			`outputs ${Object.keys(outputs).join(' ')}`,
			...described(registered),
		)
	}

	await expect(`${lines.join('\n')}\n`).toMatchFileSnapshot(
		'./__snapshots__/without-pages.txt',
	)
})
