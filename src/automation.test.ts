import * as pulumi from '@pulumi/pulumi'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ACME } from './__fixtures__/declaration.js'
import { pulumiEngine } from './automation.js'

const { LocalWorkspace, PulumiCommand } = pulumi.automation

afterEach(() => {
	vi.restoreAllMocks()
})

describe('pulumiEngine', () => {
	it('opens a stack that exists with the key its secrets are under', async () => {
		const open = vi
			.spyOn(LocalWorkspace, 'createOrSelectStack')
			.mockRejectedValue(new Error('opened'))

		vi.spyOn(PulumiCommand, 'install').mockResolvedValue({} as never)

		const engine = await pulumiEngine(
			ACME,
			{
				run: async () => '123456789012\n',
			},
			() => {},
		)

		await expect(engine.outputs('prd')).rejects.toThrow('opened')

		const options = open.mock.calls[0]?.[1]
		const secretsProvider =
			'awskms://alias/acme-pulumi-secrets?region=us-east-1'

		expect(options?.secretsProvider).toBe(secretsProvider)
		expect(options?.stackSettings).toEqual({
			prd: {
				secretsProvider,
			},
		})
	})
})
