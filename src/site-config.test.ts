import { describe, expect, it } from 'vitest'

import {
	parseSiteConfig,
	renderSiteConfig,
	SITE_CONFIG_FILE,
	siteConfig,
	socialProviderKeys,
	socialProvidersOf,
} from './site-config.js'

const CONFIG = {
	apiBaseUrl: 'https://api.dev.acme.com',
	origins: {
		auth: 'https://dev-auth.acme.com',
		console: 'https://dev-console.acme.com',
	},
	stage: 'dev',
} as const

describe('the site config', () => {
	it('renders the same text every time, origins sorted by app', () => {
		expect(SITE_CONFIG_FILE).toBe('config.json')
		expect(renderSiteConfig(CONFIG)).toBe(
			'{\n  "apiBaseUrl": "https://api.dev.acme.com",\n  "origins": {\n    "auth": "https://dev-auth.acme.com",\n    "console": "https://dev-console.acme.com"\n  },\n  "stage": "dev"\n}\n',
		)
	})

	it('reads back what it renders', () => {
		expect(parseSiteConfig(JSON.parse(renderSiteConfig(CONFIG)))).toEqual(
			siteConfig(CONFIG),
		)
	})

	it.each([
		[
			null,
			'config.json is not an object',
		],
		[
			[],
			'config.json is not an object',
		],
		[
			{
				...CONFIG,
				apiBaseUrl: '/api',
			},
			'apiBaseUrl is not an absolute URL',
		],
		[
			{
				...CONFIG,
				stage: '',
			},
			'stage is empty',
		],
		[
			{
				...CONFIG,
				origins: undefined,
			},
			'origins is not an object',
		],
		[
			{
				...CONFIG,
				origins: {
					console: 'console',
				},
			},
			'origins.console is not an absolute URL',
		],
	])('refuses %j, saying what is wrong', (value, problem) => {
		expect(() => parseSiteConfig(value)).toThrow(problem)
	})

	it.each([
		[
			{
				...CONFIG,
				socialProviders: 'google',
			},
			'socialProviders is not a list',
		],
		[
			{
				...CONFIG,
				socialProviders: [
					{
						clientId: 'x',
						provider: 'github',
					},
				],
			},
			'socialProviders[0].provider is not one of google, apple, microsoft, facebook',
		],
		[
			{
				...CONFIG,
				socialProviders: [
					{
						clientId: '',
						provider: 'google',
					},
				],
			},
			'socialProviders[0].clientId is empty',
		],
		[
			{
				...CONFIG,
				socialProviders: [
					{
						clientId: 'a',
						provider: 'google',
					},
					{
						clientId: 'b',
						provider: 'google',
					},
				],
			},
			'socialProviders[1].provider repeats google',
		],
		[
			{
				...CONFIG,
				socialProviders: [
					{
						clientId: 'a',
						provider: 'google',
						tenantId: 'common',
					},
				],
			},
			'socialProviders[0].tenantId is for microsoft only, and not empty',
		],
	])(
		'refuses the social providers %j, saying what is wrong',
		(value, problem) => {
			expect(() => parseSiteConfig(value)).toThrow(problem)
		},
	)
})

describe('the social providers', () => {
	it('turns on each provider whose public id is set, in the order the buttons show, and never carries a secret', () => {
		expect(
			socialProvidersOf({
				APPLE_CLIENT_ID: 'com.acme.web',
				FACEBOOK_APP_ID: '1234',
				FACEBOOK_APP_SECRET: 'never-in-the-browser',
				GOOGLE_CLIENT_ID: '',
				MICROSOFT_CLIENT_ID: 'b3c1',
				MICROSOFT_TENANT_ID: 'organizations',
			}),
		).toEqual([
			{
				clientId: 'com.acme.web',
				provider: 'apple',
			},
			{
				clientId: 'b3c1',
				provider: 'microsoft',
				tenantId: 'organizations',
			},
			{
				clientId: '1234',
				provider: 'facebook',
			},
		])
		expect(socialProvidersOf({})).toEqual([])
	})

	it('reads only the declared keys that name a provider', () => {
		expect(
			socialProviderKeys([
				'ACCESS_SECRET',
				'FACEBOOK_APP_SECRET',
				'GOOGLE_CLIENT_ID',
				'MICROSOFT_TENANT_ID',
			]),
		).toEqual([
			'GOOGLE_CLIENT_ID',
			'MICROSOFT_TENANT_ID',
		])
	})

	it('renders them in button order, leaves them out when there are none, and reads them back', () => {
		const config = {
			...CONFIG,
			socialProviders: [
				{
					clientId: '1234',
					provider: 'facebook' as const,
				},
				{
					clientId: 'abc.apps.googleusercontent.com',
					provider: 'google' as const,
				},
			],
		}
		const text = renderSiteConfig(config)

		expect(
			JSON.parse(text).socialProviders.map(
				(setting: { provider: string }) => setting.provider,
			),
		).toEqual([
			'google',
			'facebook',
		])
		expect(parseSiteConfig(JSON.parse(text))).toEqual(siteConfig(config))
		expect(
			renderSiteConfig({
				...CONFIG,
				socialProviders: [],
			}),
		).toBe(renderSiteConfig(CONFIG))
	})

	it('writes the public keys a site declares after the shared fields', () => {
		const text = renderSiteConfig(CONFIG, {
			stripePublishableKey: 'pk_test_1',
		})

		expect(JSON.parse(text)).toEqual({
			...siteConfig(CONFIG),
			stripePublishableKey: 'pk_test_1',
		})
		expect(parseSiteConfig(JSON.parse(text))).toEqual(siteConfig(CONFIG))
	})
})
