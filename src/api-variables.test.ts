import { describe, expect, it } from 'vitest'

import { apiVariablesOf } from './api-variables.js'

const SCHEMA = `
import { z } from 'zod'

const LIST = z
  .string()
  .default('')

const REQUIRED = z.string()

export const configSchema = defineConfigSchema({
  ...envSchema('STAGE', 'ACCESS_SECRET'),
  // STRIPE_OLD_KEY: z.string(), no longer read
  CONSOLE_ORIGIN: ORIGIN_SCHEMA,
  STRIPE_SECRET_KEY: z.preprocess(unsetWhenEmpty, z.string().optional()),
  SEARCH_PROVIDER: z.enum(['local, {', 'google']).default('local'),
  CLIENT_IDS: LIST,
  PARTNER_KEY: REQUIRED,
  PARTNER_URL: z.url(),
})
`

describe('apiVariablesOf', () => {
	it("names the project's own variables, and which the API boots without", () => {
		expect(apiVariablesOf(SCHEMA)).toEqual([
			{
				name: 'STRIPE_SECRET_KEY',
				optional: true,
			},
			{
				name: 'SEARCH_PROVIDER',
				optional: true,
			},
			{
				name: 'CLIENT_IDS',
				optional: true,
			},
			{
				name: 'PARTNER_KEY',
				optional: false,
			},
			{
				name: 'PARTNER_URL',
				optional: false,
			},
		])
	})

	it('refuses a file that declares no schema', () => {
		expect(() => apiVariablesOf('export const configSchema = {}')).toThrow(
			'no defineConfigSchema',
		)
	})
})
