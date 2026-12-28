// `@turystack/infra/site-config`: the one shape of `/config.json`, written by
// the infra and read by every single-page app at boot. It imports nothing at
// runtime, so a browser bundle takes this file and nothing of Pulumi.
import type { EnvName, Stage } from '@turystack/nestjs-config/env'

/**
 * The social providers a sign-in app may offer, in the order it shows
 * them — the four `@turystack/nestjs-social-auth` verifies.
 */
export const SOCIAL_PROVIDERS = [
	'google',
	'apple',
	'microsoft',
	'facebook',
] as const

export type SocialProvider = (typeof SOCIAL_PROVIDERS)[number]

/**
 * The environment key holding each provider's public id: the same key the
 * API verifies that provider's credential against, so one value turns the
 * provider on in both. Facebook's is the app id; its secret never leaves
 * the API.
 */
export const SOCIAL_PROVIDER_CLIENT_ID_KEYS = {
	apple: 'APPLE_CLIENT_ID',
	facebook: 'FACEBOOK_APP_ID',
	google: 'GOOGLE_CLIENT_ID',
	microsoft: 'MICROSOFT_CLIENT_ID',
} as const satisfies Record<SocialProvider, EnvName>

/** The key narrowing Microsoft to one tenant; unset, any tenant signs in. */
export const MICROSOFT_TENANT_ID_KEY = 'MICROSOFT_TENANT_ID' satisfies EnvName

/**
 * The keys a stage's social providers are read from: each provider's public
 * id, and Microsoft's tenant, among the keys the stage declares.
 */
export function socialProviderKeys(declared: readonly string[]): EnvName[] {
	const candidates: readonly EnvName[] = [
		...Object.values(SOCIAL_PROVIDER_CLIENT_ID_KEYS),
		MICROSOFT_TENANT_ID_KEY,
	]

	return candidates.filter((key) => declared.includes(key))
}

/** One provider the sign-in app offers, with what its browser flow needs. */
export type SocialProviderSetting = {
	provider: SocialProvider
	/** The public id the provider issued the app (Facebook: the app id). */
	clientId: string
	/** Microsoft only: the tenant its sign-in is narrowed to. */
	tenantId?: string
}

/**
 * What a single-page app reads from `/config.json` when it boots: the values
 * that differ by stage. The build is the same bytes in every stage (roadmap
 * 29, decision 6), so nothing stage-specific is compiled in; the infra
 * writes this file into each site's bucket, `deploy-site` never overwrites
 * or deletes it, and in development the Vite server answers it.
 */
export type SiteConfig = {
	/** The API's origin, which the SDK and the auth client call. */
	apiBaseUrl: string
	/**
	 * Every site of the stage by app folder — `{ console: 'https://…' }` — for
	 * an app that sends the browser to another (the sign-in app opens an
	 * invitation in the organization's app).
	 */
	origins: Record<string, string>
	/**
	 * The sign-in app's social providers, each one whose public id the stage
	 * holds; absent or empty, the app offers none.
	 */
	socialProviders?: SocialProviderSetting[]
	stage: Stage
}

/** The file the infra writes at the root of every site. */
export const SITE_CONFIG_FILE = 'config.json'

/**
 * The providers an environment turns on: each one whose public id is set,
 * in {@link SOCIAL_PROVIDERS} order — the same rule the API registers its
 * adapters by. The infra reads the stage's values, the Vite server the
 * app's `.env`.
 */
export function socialProvidersOf(
	environment: Readonly<Record<string, string | undefined>>,
): SocialProviderSetting[] {
	return SOCIAL_PROVIDERS.flatMap((provider) => {
		const clientId = environment[SOCIAL_PROVIDER_CLIENT_ID_KEYS[provider]]

		if (!clientId) {
			return []
		}

		const tenantId =
			provider === 'microsoft'
				? environment[MICROSOFT_TENANT_ID_KEY]
				: undefined

		return [
			tenantId
				? {
						clientId,
						provider,
						tenantId,
					}
				: {
						clientId,
						provider,
					},
		]
	})
}

export function siteConfig(options: SiteConfig): SiteConfig {
	const socialProviders = [
		...(options.socialProviders ?? []),
	].sort(
		(left, right) =>
			SOCIAL_PROVIDERS.indexOf(left.provider) -
			SOCIAL_PROVIDERS.indexOf(right.provider),
	)

	return {
		apiBaseUrl: options.apiBaseUrl,
		origins: Object.fromEntries(
			Object.entries(options.origins).sort(([left], [right]) =>
				left.localeCompare(right),
			),
		),
		...(socialProviders.length > 0
			? {
					socialProviders: socialProviders.map((setting) =>
						setting.tenantId
							? {
									clientId: setting.clientId,
									provider: setting.provider,
									tenantId: setting.tenantId,
								}
							: {
									clientId: setting.clientId,
									provider: setting.provider,
								},
					),
				}
			: {}),
		stage: options.stage,
	}
}

/** The fields this file already gives a meaning: no public key takes one. */
export const SITE_CONFIG_FIELDS: readonly string[] = [
	'apiBaseUrl',
	'origins',
	'socialProviders',
	'stage',
]

/**
 * The file's text: two-space JSON and a final newline, the same every time.
 * `publicKeys` are the fields a site declares for itself, written after the
 * shared ones, in name order.
 */
export function renderSiteConfig(
	config: SiteConfig,
	publicKeys: Readonly<Record<string, string>> = {},
): string {
	const own = Object.fromEntries(
		Object.entries(publicKeys).sort(([left], [right]) =>
			left.localeCompare(right),
		),
	)

	return `${JSON.stringify(
		{
			...siteConfig(config),
			...own,
		},
		null,
		2,
	)}\n`
}

function filledString(value: unknown): value is string {
	return typeof value === 'string' && value.trim() !== ''
}

/** What is wrong with `socialProviders`: each one known, once, with its id. */
function socialProviderProblems(value: unknown): string[] {
	if (value === undefined) {
		return []
	}

	if (!Array.isArray(value)) {
		return [
			'socialProviders is not a list',
		]
	}

	const problems: string[] = []
	const seen = new Set<unknown>()

	for (const [index, entry] of value.entries()) {
		const where = `socialProviders[${index}]`
		const setting =
			typeof entry === 'object' && entry !== null && !Array.isArray(entry)
				? (entry as Record<string, unknown>)
				: undefined

		if (!setting) {
			problems.push(`${where} is not an object`)
			continue
		}

		const known = SOCIAL_PROVIDERS.some(
			(provider) => provider === setting.provider,
		)

		if (!known) {
			problems.push(
				`${where}.provider is not one of ${SOCIAL_PROVIDERS.join(', ')}`,
			)
		}

		if (seen.has(setting.provider)) {
			problems.push(`${where}.provider repeats ${String(setting.provider)}`)
		}

		seen.add(setting.provider)

		if (!filledString(setting.clientId)) {
			problems.push(`${where}.clientId is empty`)
		}

		const tenantGiven = setting.tenantId !== undefined

		if (
			tenantGiven &&
			(setting.provider !== 'microsoft' || !filledString(setting.tenantId))
		) {
			problems.push(`${where}.tenantId is for microsoft only, and not empty`)
		}
	}

	return problems
}

function absoluteUrl(value: unknown): value is string {
	return typeof value === 'string' && URL.canParse(value)
}

/**
 * The file as an app reads it: the parsed JSON, checked against the shape
 * the infra writes. Anything else throws with what was wrong, so a site
 * served with a stale or hand-edited file fails at boot, not at its first
 * request.
 */
export function parseSiteConfig(value: unknown): SiteConfig {
	const problems: string[] = []
	const record =
		typeof value === 'object' && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined

	if (!record) {
		throw new Error(`${SITE_CONFIG_FILE} is not an object`)
	}

	if (!absoluteUrl(record.apiBaseUrl)) {
		problems.push('apiBaseUrl is not an absolute URL')
	}

	if (!filledString(record.stage)) {
		problems.push('stage is empty')
	}

	const origins =
		typeof record.origins === 'object' &&
		record.origins !== null &&
		!Array.isArray(record.origins)
			? (record.origins as Record<string, unknown>)
			: undefined

	if (!origins) {
		problems.push('origins is not an object')
	}

	for (const [app, origin] of Object.entries(origins ?? {})) {
		if (!absoluteUrl(origin)) {
			problems.push(`origins.${app} is not an absolute URL`)
		}
	}

	problems.push(...socialProviderProblems(record.socialProviders))

	if (problems.length > 0) {
		throw new Error(`${SITE_CONFIG_FILE}: ${problems.join('; ')}`)
	}

	return siteConfig(record as SiteConfig)
}
