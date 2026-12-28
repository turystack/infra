import { describe, expect, it } from 'vitest'

import {
	artifactKey,
	awsResourceName,
	bucketSuffix,
	busName,
	DOMAIN_CODE_PATTERN,
	deploymentsKey,
	deployRoleName,
	HANDLER_NAME_MAX_LENGTH,
	hostName,
	idempotencyTableName,
	LIBRARY_DOMAIN_CODES,
	mobileArtifactPrefix,
	mobileSigningSecretName,
	mobileStoreParameterName,
	PROJECT_NAME_MAX_LENGTH,
	PROJECT_NAME_PATTERN,
	parameterName,
	previewRoleName,
	REALTIME_ENVIRONMENT_KEYS,
	RESOURCE_NAME_HASH_LENGTH,
	RESOURCE_NAME_LIMITS,
	type ResourceType,
	realtimeApiName,
	realtimeAuthorizerName,
	resourceName,
	runtimeRoleNames,
	sharedNames,
	siteParameter,
	stageEmailIdentity,
	stageNames,
	testEmailDomain,
	testInboxBucketName,
	testInboxIndexerName,
	testInboxRuleName,
	testInboxRuleSetName,
	workersBundleName,
	workersResourceName,
	workersRoleName,
} from './names.js'

describe('the name catalogue', () => {
	it('puts the stage first, as the workers stack does', () => {
		expect(resourceName('dev', 'acme', 'api')).toBe('dev-acme-api')
		expect(parameterName('prd', 'acme', 'DATABASE_URL')).toBe(
			'/prd/acme/DATABASE_URL',
		)
		expect(deployRoleName('stg', 'acme')).toBe('stg-acme-deploy')
		expect(previewRoleName('acme')).toBe('acme-preview')
	})

	it('hashes bucket names like @turystack/nestjs-events: same input, same six hex digits', () => {
		expect(bucketSuffix('123456789012', 'us-east-1', 'acme')).toMatch(
			/^[0-9a-f]{6}$/,
		)
		expect(bucketSuffix('123456789012', 'us-east-1', 'acme')).toBe(
			bucketSuffix('123456789012', 'us-east-1', 'acme'),
		)
		expect(bucketSuffix('123456789012', 'us-east-1', 'acme')).not.toBe(
			bucketSuffix('123456789012', 'sa-east-1', 'acme'),
		)

		const shared = sharedNames({
			account: '123456789012',
			project: 'acme',
			region: 'us-east-1',
		})
		const suffix = bucketSuffix('123456789012', 'us-east-1', 'acme')

		expect(shared).toEqual({
			artifactsBucket: `acme-artifacts-${suffix}`,
			imageRepository: 'acme-api',
			mobileArtifactsBucket: `acme-mobile-artifacts-${suffix}`,
			secretsKeyAlias: 'alias/acme-pulumi-secrets',
			stateBucket: `acme-pulumi-state-${suffix}`,
		})
		expect(
			stageNames({
				account: '123456789012',
				project: 'acme',
				region: 'us-east-1',
				stage: 'dev',
			}).siteBucket('console'),
		).toBe(`dev-acme-site-console-${suffix}`)
	})

	it('prefixes hosts outside prd, and names the parameter a site writes', () => {
		expect(hostName('prd', 'api', 'acme.com')).toBe('api.acme.com')
		expect(hostName('dev', 'api', 'acme.com')).toBe('dev-api.acme.com')
		expect(siteParameter('auth', true)).toBe('AUTH_APP_URL')
		expect(siteParameter('back-office', false)).toBe('BACK_OFFICE_ORIGIN')
	})

	it('keeps artifacts by commit and mobile builds by stage', () => {
		expect(artifactKey('abc123', 'console')).toBe('abc123/console.tar.gz')
		expect(deploymentsKey('prd')).toBe('deployments/prd.json')
		expect(mobileArtifactPrefix('dev', 'ios', '1.2.0', '45')).toBe(
			'dev/ios/1.2.0+45/',
		)
	})

	it("keeps a publishing stage's store credentials outside the parameters its running code reads", () => {
		expect(
			mobileStoreParameterName('prd', 'acme', 'APP_STORE_CONNECT_API_KEY'),
		).toBe('/prd-mobile/acme/APP_STORE_CONNECT_API_KEY')
		expect(
			mobileStoreParameterName('dev', 'acme', 'GOOGLE_PLAY_SERVICE_ACCOUNT'),
		).not.toContain(parameterName('dev', 'acme', ''))
	})

	it("names a native app's signing secret by stage, project and app, with slashes no project name holds", () => {
		expect(mobileSigningSecretName('dev', 'acme', 'customer-ios')).toBe(
			'dev/acme/signing/customer-ios',
		)
	})

	it("names each stage's sender and test inbox: e2e.<stage identity>, a hashed bucket, the indexer outside the prefix", () => {
		expect(stageEmailIdentity('acme.com', 'prd')).toBe('acme.com')
		expect(stageEmailIdentity('acme.com', 'dev')).toBe('dev.acme.com')
		expect(testEmailDomain('acme.com', 'prd')).toBe('e2e.acme.com')
		expect(testEmailDomain('acme.com', 'stg')).toBe('e2e.stg.acme.com')

		const scope = {
			account: '123456789012',
			project: 'acme',
			region: 'us-east-1',
		}

		expect(
			testInboxBucketName({
				...scope,
				stage: 'dev',
			}),
		).toBe(
			`dev-acme-test-inbox-${bucketSuffix('123456789012', 'us-east-1', 'acme')}`,
		)
		expect(
			stageNames({
				...scope,
				stage: 'dev',
			}).testInboxBucket,
		).toBe(
			testInboxBucketName({
				...scope,
				stage: 'dev',
			}),
		)
		expect(testInboxRuleSetName('acme')).toBe('acme-test-inbox')
		expect(testInboxRuleName('dev', 'acme')).toBe('dev-acme-test-inbox')
		expect(testInboxIndexerName('dev', 'acme')).toBe(
			'acme-test-inbox-indexer-dev',
		)
		expect(testInboxIndexerName('dev', 'acme').startsWith('dev-acme-')).toBe(
			false,
		)
	})
})

describe('awsResourceName: every name ends in its type, abbreviated past the limit', () => {
	const worst = {
		project: 'acme-marketplace',
		stage: 'christopher1',
	}

	it('spells <stage>-<project>-<dom>-<handler>-<type>, the bus and the role included', () => {
		expect(busName('dev', 'acme')).toBe('dev-acme-bus')
		expect(workersRoleName('joao', 'acme')).toBe('joao-acme-workers-role')
		expect(workersResourceName('dev', 'acme', 'eml', 'send-email', 'fn')).toBe(
			'dev-acme-eml-send-email-fn',
		)
		expect(workersResourceName('dev', 'acme', 'eml', 'send-email', 'q')).toBe(
			'dev-acme-eml-send-email-q',
		)
		expect(workersResourceName('dev', 'acme', 'eml', 'send-email', 'dlq')).toBe(
			'dev-acme-eml-send-email-dlq',
		)
		expect(
			workersResourceName('dev', 'acme', 'eml', 'send-email', 'rule'),
		).toBe('dev-acme-eml-send-email-rule')
		expect(workersResourceName('dev', 'acme', 'iam', 'nightly', 'sch')).toBe(
			'dev-acme-iam-nightly-sch',
		)
		expect(runtimeRoleNames('dev', 'acme').workers).toBe(
			'dev-acme-workers-role',
		)
	})

	it('spells the owner’s examples', () => {
		const schedule = workersResourceName(
			'christopher1',
			'bookingshop',
			'bil',
			'expire-checkout-sessions',
			'sch',
		)

		expect(schedule).toBe(
			'christopher1-bookingshop-bil-expire-checkout-sessions-sch',
		)
		expect(schedule).toHaveLength(57)
		expect(
			workersResourceName('prd', 'bookingshop', 'eml', 'send-email', 'fn'),
		).toBe('prd-bookingshop-eml-send-email-fn')
		expect(
			workersResourceName(
				'prd',
				'bookingshop',
				'trl',
				'translate-content',
				'q',
			),
		).toBe('prd-bookingshop-trl-translate-content-q')
	})

	it.each(
		(Object.keys(RESOURCE_NAME_LIMITS) as ResourceType[]).filter(
			(type) =>
				type !== 'bucket' &&
				type !== 'bus' &&
				type !== 'role' &&
				type !== 'table',
		) as Array<'dlq' | 'fn' | 'q' | 'rule' | 'sch'>,
	)(
		'fits a %s of a 25-character handler whole, at the longest stage and project',
		(type) => {
			const handler = 'a'.repeat(HANDLER_NAME_MAX_LENGTH)
			const name = workersResourceName(
				worst.stage,
				worst.project,
				'bil',
				handler,
				type,
			)

			expect(name).toBe(
				`${worst.stage}-${worst.project}-bil-${handler}-${type}`,
			)
			expect(name.length).toBeLessThanOrEqual(RESOURCE_NAME_LIMITS[type])
		},
	)

	it('abbreviates a handler over 25 characters at the worst case to 64/64, keeping the prefix and the suffix', () => {
		const name = workersResourceName(
			worst.stage,
			worst.project,
			'ntf',
			'notify-organization-members-daily',
			'fn',
		)

		expect(name).toBe(
			'christopher1-acme-marketplace-ntf-notify-organization-me-e86e-fn',
		)
		expect(name).toHaveLength(64)
	})

	it.each(
		Object.entries(RESOURCE_NAME_LIMITS) as [
			ResourceType,
			number,
		][],
	)(
		'keeps a %s name within %i, with its prefix and its suffix',
		(type, limit) => {
			for (const length of [
				1,
				limit - 20,
				limit,
				limit + 1,
				limit * 2,
			]) {
				const middle = 'a'.repeat(Math.max(1, length))
				const name = awsResourceName(worst.stage, worst.project, middle, type)

				expect(name.length).toBeLessThanOrEqual(limit)
				expect(name.startsWith(`${worst.stage}-${worst.project}-`)).toBe(true)
				expect(name.endsWith(`-${type}`)).toBe(true)
				expect(name).not.toContain('--')
			}
		},
	)

	it('leaves a name at the limit as it is, and hashes one past it', () => {
		const prefix = `${worst.stage}-${worst.project}-`
		const room = 64 - prefix.length - '-fn'.length
		const exact = awsResourceName(
			worst.stage,
			worst.project,
			'a'.repeat(room),
			'fn',
		)
		const over = awsResourceName(
			worst.stage,
			worst.project,
			'a'.repeat(room + 1),
			'fn',
		)

		expect(exact).toBe(`${prefix}${'a'.repeat(room)}-fn`)
		expect(over).toMatch(
			new RegExp(
				`^${prefix}a{${room - 5}}-[0-9a-f]{${RESOURCE_NAME_HASH_LENGTH}}-fn$`,
			),
		)
	})

	it('keeps the code and 20 characters of the handler readable in the worst schedule', () => {
		const name = workersResourceName(
			worst.stage,
			worst.project,
			'bil',
			'recompute-organization-usage-totals',
			'sch',
		)

		expect(name).toHaveLength(64)
		expect(name).toMatch(
			/^christopher1-acme-marketplace-bil-recompute-organizati[a-z-]*-[0-9a-f]{4}-sch$/,
		)
		expect(name.slice(30, 54)).toBe('bil-recompute-organizati')
	})

	it('is deterministic', () => {
		const first = workersResourceName(
			worst.stage,
			worst.project,
			'ntf',
			'notify-organization-members-daily',
			'rule',
		)

		expect(
			workersResourceName(
				worst.stage,
				worst.project,
				'ntf',
				'notify-organization-members-daily',
				'rule',
			),
		).toBe(first)
	})

	it('gives two names that differ only past the cut two names', () => {
		const names = [
			'notify-organization-members-joined',
			'notify-organization-members-left',
			'notify-organization-members-invited',
			'notify-organization-members-removed',
		].map((handler) =>
			workersResourceName(worst.stage, worst.project, 'ntf', handler, 'fn'),
		)

		expect(new Set(names.map((name) => name.slice(0, -8))).size).toBe(1)
		expect(new Set(names).size).toBe(names.length)
	})

	it('drops a hyphen the cut would leave before the hash', () => {
		const name = workersResourceName(
			worst.stage,
			worst.project,
			'ntf',
			'notify-organization-x-members',
			'fn',
		)

		expect(name).not.toContain('--')
		expect(name.endsWith('-fn')).toBe(true)
	})

	it.each([
		[
			'christopher12',
			'acme',
			'a stage over 12 characters',
		],
		[
			'joao-g',
			'acme',
			'a stage with a hyphen',
		],
		[
			'Joao',
			'acme',
			'an uppercase stage',
		],
		[
			'prod',
			'acme',
			'a stage that reads as a deploy stage',
		],
		[
			'joao',
			'acme-marketplace1',
			'a project over 16 characters',
		],
		[
			'joao',
			'Acme',
			'an uppercase project',
		],
		[
			'joao',
			'acme-',
			'a project ending in -',
		],
		[
			'joao',
			'acme--x',
			'a project with a double -',
		],
	])('refuses %s / %s: %s', (stage, project) => {
		expect(() => awsResourceName(stage, project, 'workers', 'role')).toThrow()
	})

	it('refuses a name middle outside lowercase letters, digits and -', () => {
		expect(() => awsResourceName('dev', 'acme', 'SendEmail', 'fn')).toThrow(
			/lowercase/,
		)
	})

	it('refuses a handler not in kebab-case and a domain code not of three letters', () => {
		expect(() =>
			workersResourceName('dev', 'acme', 'eml', 'SendEmail', 'fn'),
		).toThrow(/kebab-case/)
		expect(() =>
			workersResourceName('dev', 'acme', 'eml', 'send--email', 'fn'),
		).toThrow(/kebab-case/)
		expect(() =>
			workersResourceName('dev', 'acme', 'email', 'send-email', 'fn'),
		).toThrow(/three lowercase letters/)
		expect(() =>
			workersResourceName('dev', 'acme', 'EML', 'send-email', 'fn'),
		).toThrow(/three lowercase letters/)
	})

	it('caps the project at 16 characters', () => {
		expect(PROJECT_NAME_MAX_LENGTH).toBe(16)
		expect(PROJECT_NAME_PATTERN.test('acme-marketplace')).toBe(true)
	})
})

describe('the realtime names', () => {
	it('names the API, its authorizer and what the stage writes for it', () => {
		expect(realtimeApiName('dev', 'acme')).toBe('dev-acme-realtime')
		expect(realtimeAuthorizerName('prd', 'acme')).toBe(
			'prd-acme-realtime-authorizer-fn',
		)
		// The longest project still fits Lambda's 64 and AppSync's 50, whole.
		expect(realtimeAuthorizerName('prd', 'a'.repeat(16))).toBe(
			`prd-${'a'.repeat(16)}-realtime-authorizer-fn`,
		)
		expect(realtimeApiName('prd', 'a'.repeat(16)).length).toBeLessThanOrEqual(
			50,
		)
		expect(REALTIME_ENVIRONMENT_KEYS).toEqual([
			'REALTIME_EVENTS_ENDPOINT',
			'REALTIME_EVENTS_NAMESPACES',
			'REALTIME_EVENTS_REGION',
			'REALTIME_EVENTS_WEBSOCKET_ENDPOINT',
		])
	})
})

describe('workersBundleName: one handler’s slug, its resources’ middle and its bundle', () => {
	it('is <dom>-<handler>, without a dot', () => {
		expect(workersBundleName('bil', 'expire-checkout-sessions')).toBe(
			'bil-expire-checkout-sessions',
		)
		expect(workersBundleName('eml', 'send-email')).not.toContain('.')
	})

	it('is the middle of every resource name of the handler', () => {
		expect(
			workersResourceName('dev', 'acme', 'trl', 'translate-content', 'fn'),
		).toBe(`dev-acme-${workersBundleName('trl', 'translate-content')}-fn`)
	})

	it('gives the library consumers their fixed codes', () => {
		expect(LIBRARY_DOMAIN_CODES).toEqual({
			'database-translation': 'trl',
			'event-outbox': 'obx',
			notifications: 'ntf',
		})
		for (const code of Object.values(LIBRARY_DOMAIN_CODES)) {
			expect(DOMAIN_CODE_PATTERN.test(code)).toBe(true)
		}
	})

	it('names the idempotency table <stage>-<project>-idempotency-table', () => {
		expect(idempotencyTableName('dev', 'bookingshop')).toBe(
			'dev-bookingshop-idempotency-table',
		)
		expect(
			idempotencyTableName('christopher1', 'acme-marketplace').length,
		).toBeLessThanOrEqual(RESOURCE_NAME_LIMITS.table)
	})

	it('caps a handler name at 25 characters', () => {
		expect(HANDLER_NAME_MAX_LENGTH).toBe(25)
	})
})
