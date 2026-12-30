import * as aws from '@pulumi/aws'
import * as pulumi from '@pulumi/pulumi'
import type { Stage } from '@turystack/nestjs-config/env'

import {
	AMPLIFY_BUILD_TIMEOUT_MINUTES,
	AMPLIFY_BUILD_TIMEOUT_VARIABLE,
	type AmplifyPiece,
	amplifyAppRoot,
	amplifyBuildSpec,
	amplifyHost,
	amplifyPieces,
	blueprintPiece,
	MONOREPO_APP_ROOT_VARIABLE,
	servesApex,
} from './amplify.js'
import {
	apiRuntime,
	declaredStages,
	dynamodbMigration,
	type InfraDeclaration,
	stageUsesHost,
} from './declaration.js'
import {
	DEFAULT_BASE_BRANCH,
	deployRoleWorkflows,
	testEnvironmentName,
	testRoleWorkflows,
} from './github.js'
import {
	apexRedirectHost,
	apexValidationRecordPatterns,
	deployGuardrailsName,
	deployHostName,
	deployPublishName,
	deployRoleName,
	deployWorkersName,
	domainNameServersParameter,
	e2eParameterKeys,
	emailDkimRecordPattern,
	emailDmarcRecordName,
	hostName,
	MOBILE_DEVELOPMENT_RETENTION_DAYS,
	PROJECT_TAG,
	parameterName,
	permissionsBoundaryName,
	previewRoleName,
	resourceName,
	sharedNames,
	stageEmailIdentity,
	stageTags,
	TEST_INBOX_RETENTION_DAYS,
	testEmailDomain,
	testInboxBucketName,
	testInboxIndexerName,
	testInboxRuleName,
	testInboxRuleSetName,
	testRoleName,
} from './names.js'
import { budgetStack } from './notice-program.js'
import {
	artifactsBucketPolicy,
	deployGuardrailsPolicy,
	deployHostPolicy,
	deployPolicy,
	deployPublishPolicy,
	deployWorkersPolicy,
	GITHUB_OIDC_HOST,
	githubTrustPolicy,
	permissionsBoundaryPolicy,
	previewPolicy,
	serviceTrustPolicy,
	testInboxBucketPolicy,
	testInboxIndexerPolicy,
	testInboxRuleArn,
	testRolePolicy,
} from './policies.js'
import {
	TEST_INBOX_RAW_PREFIX,
	TEST_INBOX_SENDER_DOMAIN_VARIABLE,
	testInboxIndexerSource,
} from './test-inbox.js'

/**
 * Every DNS name a stage writes in the zone: each host it serves and the
 * ACM validation record beside it, and, with `email()`, its sending
 * identity's DKIM records and (below `prd`) its DMARC policy. Its deploy
 * role may change these and nothing else in the zone.
 */
export function stageHostNames(
	declaration: InfraDeclaration,
	stage: Stage,
): string[] {
	const zone = declaration.domain?.zone

	if (!zone) {
		return []
	}

	const subdomains = [
		declaration.api?.subdomain,
		...Object.values(declaration.sites).map((site) => site.subdomain),
		// Kept while a site is off, so turning it back on needs no bootstrap.
		...(declaration.disabledSites ?? []).map((site) => site.subdomain),
		declaration.storage?.subdomain,
	].filter((subdomain): subdomain is string => subdomain !== undefined)
	const pieces = amplifyPieces(declaration)
	const hosts = [
		...subdomains.map((subdomain) => hostName(stage, subdomain, zone)),
		...pieces
			.filter(({ declared }) => !servesApex(declared, stage))
			.map(({ declared }) => amplifyHost(declared, stage, zone)),
	]
	const apex = pieces.some(({ declared }) => servesApex(declared, stage))

	if (apex) {
		hosts.push(apexRedirectHost(zone))
	}

	const sender = declaration.email
		? stageEmailIdentity(declaration.email.identity, stage)
		: undefined

	return [
		...hosts.flatMap((host) => [
			host,
			`_*.${host}`,
		]),
		...(apex
			? [
					zone,
					...apexValidationRecordPatterns(zone),
				]
			: []),
		// The sending identity's DKIM records, and below prd its DMARC policy.
		...(sender
			? [
					emailDkimRecordPattern(sender),
					...(stage === 'prd'
						? []
						: [
								emailDmarcRecordName(sender),
							]),
				]
			: []),
	].sort()
}

/** The id of one Amplify app, by stage. */
type StageApps = Partial<Record<Stage, pulumi.Output<string>>>

export type SharedOutputs = {
	artifactsBucket: pulumi.Output<string>
	/** With `domain.create`: the zone's name servers, for the registrar. */
	domainNameServers?: pulumi.Output<string[]>
	/** The blueprint's Amplify app of each declared stage, when the project has one. */
	blueprintApps?: StageApps
	/** One per declared stage. */
	deployRoles: Partial<Record<Stage, pulumi.Output<string>>>
	imageRepository: pulumi.Output<string>
	mobileArtifactsBucket: pulumi.Output<string>
	/** Each page's Amplify app of each declared stage, by the page's key. */
	pageApps?: Record<string, StageApps>
	/** Only when `dev` is declared: the role reads the `dev` stack. */
	previewRole?: pulumi.Output<string>
	/** One per declared stage. */
	testRoles: Partial<Record<Stage, pulumi.Output<string>>>
}

/**
 * The account-wide resources of a project, created once by `bootstrap`
 * with a person's credentials: GitHub's OIDC provider, one deploy role per
 * stage (scoped to its prefix) and the permissions boundary every role it
 * creates must carry, the read-only preview role, the image
 * repository, the artifacts every stage promotes from, and the mobile
 * builds — `dev/` kept 30 days — and, with a blueprint or pages, the
 * Amplify app of each in each stage.
 *
 * The Amplify apps are the project's, not a stage's, for two reasons the
 * Amplify API sets. Creating an app connected to GitHub takes a personal
 * access token ("You must specify either `accessToken` or `oauthToken`
 * when you create a new app"; the token "is not stored"), which a person
 * holds, not a deploy job. And `StartJob` authorizes on the job's ARN,
 * `apps/<app id>/branches/<branch>/jobs/<job id>`, which takes no tag
 * condition — so a stage's role is held to its own app by the app's id,
 * known here before the role's policy is written. The stage's `up` owns
 * the branch, its variables and the domain on top of the app.
 *
 * The Pulumi state bucket and its KMS key exist before this program runs —
 * `bootstrap` creates them with the AWS CLI, since the state cannot live in
 * a bucket its own stack creates.
 */
export function sharedProgram(
	declaration: InfraDeclaration,
	options: {
		/** The stages whose blueprint app this keeps; every declared one by default. */
		blueprintStages?: readonly Stage[]
		/**
		 * The GitHub token the Amplify apps are created with, read by
		 * `bootstrap` from `githubAccessTokenParameter`. Only creation sends
		 * it; once the apps exist it is ignored and may be absent.
		 */
		githubAccessToken?: string
		/** `blueprintStages` of each page, by its key. */
		pageStages?: Readonly<Record<string, readonly Stage[]>>
		repository: string
		secretsKeyArn: string
		/** How GitHub's tokens name the repository (`readGitHubRepository`). */
		subjectPrefix: string
	},
): () => Promise<SharedOutputs> {
	return async () => {
		const { project, region } = declaration
		const stages = declaredStages(declaration)
		const provider = new aws.Provider(`${project}-aws`, {
			defaultTags: {
				tags: {
					[PROJECT_TAG]: project,
				},
			},
			region: region as aws.Region,
		})
		const opts = {
			provider,
		}
		const keep = {
			protect: true,
			provider,
			retainOnDelete: true,
		}
		const account = aws.getCallerIdentityOutput({}, opts).accountId
		const names = account.apply((id) =>
			sharedNames({
				account: id,
				project,
				region,
			}),
		)
		// A domain bought outside AWS: its public hosted zone is the
		// project's, made once here and kept — deleting it would lose the
		// name servers the registrar points at. Otherwise it already exists.
		const createdZone = declaration.domain?.create
			? new aws.route53.Zone(
					`${project}-zone`,
					{
						comment: `${project}: created by turystack-infra bootstrap; its name servers go to the domain's registrar`,
						name: declaration.domain.zone,
					},
					keep,
				)
			: undefined
		const zoneId = createdZone
			? createdZone.zoneId
			: declaration.domain
				? aws.route53.getZoneOutput(
						{
							name: declaration.domain.zone,
							privateZone: false,
						},
						opts,
					).zoneId
				: pulumi.output<string | undefined>(undefined)

		if (createdZone) {
			new aws.ssm.Parameter(
				`${project}-domain-name-servers`,
				{
					description: `The name servers of ${declaration.domain?.zone}: set them at the domain's registrar`,
					name: domainNameServersParameter(project),
					type: 'StringList',
					value: createdZone.nameServers.apply((servers) => servers.join(',')),
				},
				opts,
			)
		}

		new aws.iam.OpenIdConnectProvider(
			`${project}-github`,
			{
				clientIdLists: [
					'sts.amazonaws.com',
				],
				url: `https://${GITHUB_OIDC_HOST}`,
			},
			opts,
		)

		const repository = new aws.ecr.Repository(
			`${project}-api`,
			{
				imageScanningConfiguration: {
					scanOnPush: true,
				},
				// A tag is a commit: pushing it twice would be two artifacts under one name.
				imageTagMutability: 'IMMUTABLE',
				name: names.apply((all) => all.imageRepository),
			},
			keep,
		)

		const privateBucket = (
			id: string,
			bucketName: pulumi.Input<string>,
		): aws.s3.Bucket => {
			const bucket = new aws.s3.Bucket(
				id,
				{
					bucket: bucketName,
				},
				keep,
			)

			new aws.s3.BucketPublicAccessBlock(
				id,
				{
					blockPublicAcls: true,
					blockPublicPolicy: true,
					bucket: bucket.id,
					ignorePublicAcls: true,
					restrictPublicBuckets: true,
				},
				opts,
			)

			return bucket
		}

		const artifacts = privateBucket(
			`${project}-artifacts`,
			names.apply((all) => all.artifactsBucket),
		)

		// A commit's artifact is written once and never replaced nor removed,
		// whoever asks: what a Release promotes is what Main built.
		new aws.s3.BucketPolicy(
			`${project}-artifacts`,
			{
				bucket: artifacts.id,
				policy: account.apply((id) =>
					JSON.stringify(
						artifactsBucketPolicy({
							account: id,
							project,
							region,
						}),
					),
				),
			},
			opts,
		)
		const mobile = privateBucket(
			`${project}-mobile-artifacts`,
			names.apply((all) => all.mobileArtifactsBucket),
		)

		new aws.s3.BucketLifecycleConfiguration(
			`${project}-mobile-artifacts`,
			{
				bucket: mobile.id,
				rules: [
					{
						expiration: {
							days: MOBILE_DEVELOPMENT_RETENTION_DAYS,
						},
						filter: {
							prefix: 'dev/',
						},
						id: 'expire-development-builds',
						status: 'Enabled',
					},
				],
			},
			opts,
		)

		const blueprint = declaration.blueprint
		const pages = amplifyPieces(declaration).flatMap((piece) =>
			piece.page === undefined
				? []
				: [
						{
							...piece,
							page: piece.page,
						},
					],
		)
		const appsOf = (piece: AmplifyPiece, kept?: readonly Stage[]): StageApps =>
			Object.fromEntries(
				(kept ?? stages).map((stage) => [
					stage,
					amplifyApp(piece, {
						githubAccessToken: options.githubAccessToken,
						opts,
						project,
						repository: options.repository,
						stage,
						zone: declaration.domain?.zone,
					}),
				]),
			)
		const blueprintApps = blueprint
			? appsOf(blueprintPiece(blueprint), options.blueprintStages)
			: undefined
		const pageApps: Record<string, StageApps> = Object.fromEntries(
			pages.map((piece) => [
				piece.page,
				appsOf(piece, options.pageStages?.[piece.page]),
			]),
		)
		const deployRoles: Partial<Record<Stage, pulumi.Output<string>>> = {}
		const testRoles: Partial<Record<Stage, pulumi.Output<string>>> = {}
		const baseBranch = declaration.baseBranch ?? DEFAULT_BASE_BRANCH
		// SES keeps one receipt rule set active per account and region: the
		// project's, holding one rule per stage.
		const testInboxRuleSet =
			declaration.email && declaration.domain
				? new aws.ses.ReceiptRuleSet(
						testInboxRuleSetName(project),
						{
							ruleSetName: testInboxRuleSetName(project),
						},
						opts,
					)
				: undefined

		if (testInboxRuleSet) {
			new aws.ses.ActiveReceiptRuleSet(
				testInboxRuleSetName(project),
				{
					ruleSetName: testInboxRuleSet.ruleSetName,
				},
				opts,
			)
		}

		for (const stage of stages) {
			const sesIdentity = declaration.email
				? stageEmailIdentity(declaration.email.identity, stage)
				: undefined

			// Exists before the stage's first `up`, and outside what its
			// deploy role may change.
			new aws.iam.Policy(
				permissionsBoundaryName(stage, project),
				{
					description: `The most a role of the ${stage} stage may do, whatever its own policies say.`,
					name: permissionsBoundaryName(stage, project),
					policy: account.apply((id) =>
						JSON.stringify(
							permissionsBoundaryPolicy({
								account: id,
								dynamodbMigration: dynamodbMigration(declaration) !== undefined,
								host: stageUsesHost(declaration, stage),
								project,
								region,
								sesIdentity,
								stage,
							}),
						),
					),
					tags: stageTags(stage, project),
				},
				opts,
			)

			if (declaration.email && declaration.domain) {
				testInbox({
					account,
					identity: declaration.email.identity,
					opts,
					project,
					region,
					ruleSetName: testInboxRuleSet?.ruleSetName,
					stage,
					zoneId,
				})
			}

			const role = new aws.iam.Role(
				deployRoleName(stage, project),
				{
					assumeRolePolicy: account.apply((id) =>
						JSON.stringify(
							githubTrustPolicy({
								account: id,
								baseBranch,
								repository: options.repository,
								subject: {
									environment: stage,
									workflows: deployRoleWorkflows(stage, stages),
								},
								subjectPrefix: options.subjectPrefix,
							}),
						),
					),
					maxSessionDuration: 3600,
					name: deployRoleName(stage, project),
				},
				opts,
			)

			const policyContext = pulumi
				.all([
					account,
					zoneId,
					blueprintApps?.[stage] ?? pulumi.output(undefined),
					pulumi.all(
						pages.flatMap(({ page, declared }) => {
							const appId = pageApps[page]?.[stage]

							return appId
								? [
										{
											appId,
											branch: declared.branch,
										},
									]
								: []
						}),
					),
				])
				.apply(([id, zone, blueprintAppId, stagePages]) => ({
					account: id,
					apiFunctions: apiRuntime(declaration, stage) === 'serverless',
					blueprint:
						blueprint && blueprintAppId
							? {
									appId: blueprintAppId,
									branch: blueprint.branch,
								}
							: undefined,
					budget: declaration.budget !== undefined,
					dynamodbMigration: dynamodbMigration(declaration) !== undefined,
					host: stageUsesHost(declaration, stage),
					...(declaration.api &&
						declaration.domain && {
							apiHost: hostName(
								stage,
								declaration.api.subdomain,
								declaration.domain.zone,
							),
						}),
					hostNames: stageHostNames(declaration, stage),
					pages: stagePages,
					project,
					region,
					secretsKeyArn: options.secretsKeyArn,
					sesIdentity,
					stage,
					stages,
					workers: declaration.workers !== undefined,
					zoneId: zone,
				}))

			// The denies: a managed policy, since IAM caps a role's inline
			// policies at 10,240 characters; the role cannot detach it.
			const guardrails = new aws.iam.Policy(
				deployGuardrailsName(stage, project),
				{
					description: `What the ${stage} deploy role may never do, whatever it is granted.`,
					name: deployGuardrailsName(stage, project),
					policy: policyContext.apply((context) =>
						JSON.stringify(deployGuardrailsPolicy(context)),
					),
					tags: stageTags(stage, project),
				},
				opts,
			)

			new aws.iam.RolePolicyAttachment(
				deployGuardrailsName(stage, project),
				{
					policyArn: guardrails.arn,
					role: role.name,
				},
				opts,
			)

			const publish = new aws.iam.Policy(
				deployPublishName(stage, project),
				{
					description: `What the ${stage} deploy role publishes: DNS records, email, the blueprint, native apps.`,
					name: deployPublishName(stage, project),
					policy: policyContext.apply((context) =>
						JSON.stringify(deployPublishPolicy(context)),
					),
					tags: stageTags(stage, project),
				},
				opts,
			)

			const publishAttached = new aws.iam.RolePolicyAttachment(
				deployPublishName(stage, project),
				{
					policyArn: publish.arn,
					role: role.name,
				},
				opts,
			)

			const attached: aws.iam.RolePolicyAttachment[] = [
				publishAttached,
			]

			if (stageUsesHost(declaration, stage)) {
				const hostGrants = new aws.iam.Policy(
					deployHostName(stage, project),
					{
						description: `What the ${stage} deploy role needs to create the stage's host.`,
						name: deployHostName(stage, project),
						policy: policyContext.apply((context) =>
							JSON.stringify(deployHostPolicy(context)),
						),
						tags: stageTags(stage, project),
					},
					opts,
				)

				attached.push(
					new aws.iam.RolePolicyAttachment(
						deployHostName(stage, project),
						{
							policyArn: hostGrants.arn,
							role: role.name,
						},
						opts,
					),
				)
			}

			if (declaration.workers) {
				const workers = new aws.iam.Policy(
					deployWorkersName(stage, project),
					{
						description: `What the ${stage} deploy role needs to deploy the workers' SST stack.`,
						name: deployWorkersName(stage, project),
						policy: policyContext.apply((context) =>
							JSON.stringify(deployWorkersPolicy(context)),
						),
						tags: stageTags(stage, project),
					},
					opts,
				)

				attached.push(
					new aws.iam.RolePolicyAttachment(
						deployWorkersName(stage, project),
						{
							policyArn: workers.arn,
							role: role.name,
						},
						opts,
					),
				)
			}

			// The grants inline, written only once every managed policy that
			// takes some of them over is attached: a bootstrap that moves
			// grants out of the inline policy never leaves the role without
			// them, even for a moment.
			new aws.iam.RolePolicy(
				deployRoleName(stage, project),
				{
					policy: policyContext.apply((context) =>
						JSON.stringify(deployPolicy(context)),
					),
					role: role.id,
				},
				{
					...opts,
					dependsOn: attached,
				},
			)
			deployRoles[stage] = role.arn

			// The E2E jobs, the Test Sweeper and the failure notice run the
			// suite's code and its dependencies: never with the deploy role.
			const testRole = new aws.iam.Role(
				testRoleName(stage, project),
				{
					assumeRolePolicy: account.apply((id) =>
						JSON.stringify(
							githubTrustPolicy({
								account: id,
								baseBranch,
								repository: options.repository,
								subject: {
									environment: testEnvironmentName(stage),
									workflows: testRoleWorkflows(stage),
								},
								subjectPrefix: options.subjectPrefix,
							}),
						),
					),
					maxSessionDuration: 3600,
					name: testRoleName(stage, project),
					tags: stageTags(stage, project),
				},
				opts,
			)

			new aws.iam.RolePolicy(
				testRoleName(stage, project),
				{
					policy: account.apply((id) =>
						JSON.stringify(
							testRolePolicy({
								account: id,
								parameterKeys: e2eParameterKeys(declaration),
								project,
								region,
								stage,
								workers: declaration.workers !== undefined,
							}),
						),
					),
					role: testRole.id,
				},
				opts,
			)
			testRoles[stage] = testRole.arn
		}

		if (declaration.budget) {
			budgetStack({
				account,
				budget: declaration.budget,
				opts,
				project,
				region,
			})
		}

		// A pull request's Infra Preview reads the `dev` stack: without `dev`
		// there is none, and no pull request ever reads another stage's state.
		const preview = stages.includes('dev')
			? previewRole({
					account,
					baseBranch,
					opts,
					project,
					region,
					repository: options.repository,
					secretsKeyArn: options.secretsKeyArn,
					subjectPrefix: options.subjectPrefix,
				})
			: undefined

		return {
			artifactsBucket: artifacts.bucket,
			...(createdZone
				? {
						domainNameServers: createdZone.nameServers,
					}
				: {}),
			...(blueprintApps
				? {
						blueprintApps,
					}
				: {}),
			deployRoles,
			imageRepository: repository.repositoryUrl,
			mobileArtifactsBucket: mobile.bucket,
			...(pages.length > 0
				? {
						pageApps,
					}
				: {}),
			...(preview
				? {
						previewRole: preview.arn,
					}
				: {}),
			testRoles,
		}
	}
}

/** The Amplify app of one piece in one stage, and the parameter its `up` finds it by. */
function amplifyApp(
	piece: AmplifyPiece,
	context: {
		githubAccessToken?: string
		opts: {
			provider: aws.Provider
		}
		project: string
		repository: string
		stage: Stage
		zone?: string
	},
): pulumi.Output<string> {
	const { opts, project, stage, zone } = context
	const appName = resourceName(stage, project, piece.declared.app)
	const app = new aws.amplify.App(
		appName,
		{
			accessToken: context.githubAccessToken
				? pulumi.secret(context.githubAccessToken)
				: undefined,
			buildSpec: amplifyBuildSpec(piece),
			...(zone && servesApex(piece.declared, stage)
				? {
						// Amplify appends the path to a rule that names a domain alone.
						customRules: [
							{
								source: `https://${apexRedirectHost(zone)}`,
								status: '301',
								target: `https://${zone}`,
							},
						],
					}
				: {}),
			// Amplify builds only when the deploy command asks.
			enableAutoBranchCreation: false,
			enableBranchAutoBuild: false,
			enableBranchAutoDeletion: false,
			environmentVariables: {
				[AMPLIFY_BUILD_TIMEOUT_VARIABLE]: String(AMPLIFY_BUILD_TIMEOUT_MINUTES),
				[MONOREPO_APP_ROOT_VARIABLE]: amplifyAppRoot(piece.declared),
			},
			name: appName,
			platform: 'WEB_COMPUTE',
			repository: `https://github.com/${context.repository}`,
			tags: stageTags(stage, project),
		},
		{
			...opts,
			// The token only creates the connection; Amplify keeps none.
			ignoreChanges: [
				'accessToken',
			],
			// Replacing an app would take a new token and a new id in
			// every stage role: never by accident.
			protect: true,
		},
	)

	new aws.ssm.Parameter(
		`${appName}-app-id`,
		{
			name: parameterName(stage, project, piece.appIdParameter),
			tags: stageTags(stage, project),
			type: 'String',
			value: app.id,
		},
		opts,
	)

	return app.id
}

/**
 * One stage's test inbox, `bootstrap`'s because SES's receipt rules take no
 * resource narrower than `*` (no stage's deploy role may manage them):
 *
 * - the domain `e2e.<stage identity>`, verified by its DKIM records, and its
 *   MX to SES's inbound endpoint of the region;
 * - the bucket `<stage>-<project>-test-inbox-<hash>`, private, every message
 *   expired after 7 days, written by SES under `raw/` only for this stage's
 *   rule;
 * - the indexer, which files each message under `inbox/<recipient>/`, with
 *   a role that reads `raw/` and writes `inbox/` of that bucket alone —
 *   both named `<stage>-<project>-test-inbox-indexer`, which the stage's
 *   deploy role is denied;
 * - the stage's rule in the project's rule set: the domain's recipients,
 *   spam and virus scan, written raw, then indexed.
 */
function testInbox(context: {
	account: pulumi.Output<string>
	identity: string
	opts: {
		provider: aws.Provider
	}
	project: string
	region: string
	ruleSetName: pulumi.Output<string> | undefined
	stage: Stage
	zoneId: pulumi.Output<string | undefined>
}): void {
	const { account, opts, project, region, stage } = context
	const tags = stageTags(stage, project)
	const domain = testEmailDomain(context.identity, stage)
	const ruleName = testInboxRuleName(stage, project)
	const indexerName = testInboxIndexerName(stage, project)
	const scope = account.apply((id) => ({
		account: id,
		project,
		region,
		stage,
	}))
	const bucketName = scope.apply(testInboxBucketName)
	const zoneId = context.zoneId.apply((id) => id ?? '')

	const identity = new aws.sesv2.EmailIdentity(
		`${ruleName}-domain`,
		{
			emailIdentity: domain,
			tags,
		},
		opts,
	)

	for (const index of [
		0,
		1,
		2,
	]) {
		const token = identity.dkimSigningAttributes.apply(
			(attributes) => attributes?.tokens?.[index] ?? '',
		)

		new aws.route53.Record(
			`${ruleName}-dkim-${index}`,
			{
				name: pulumi.interpolate`${token}._domainkey.${domain}`,
				records: [
					pulumi.interpolate`${token}.dkim.amazonses.com`,
				],
				ttl: 1800,
				type: 'CNAME',
				zoneId,
			},
			opts,
		)
	}

	new aws.route53.Record(
		`${ruleName}-mx`,
		{
			name: domain,
			records: [
				`10 inbound-smtp.${region}.amazonaws.com`,
			],
			ttl: 300,
			type: 'MX',
			zoneId,
		},
		opts,
	)

	const bucket = new aws.s3.Bucket(
		ruleName,
		{
			bucket: bucketName,
			forceDestroy: true,
			tags,
		},
		opts,
	)

	new aws.s3.BucketPublicAccessBlock(
		ruleName,
		{
			blockPublicAcls: true,
			blockPublicPolicy: true,
			bucket: bucket.id,
			ignorePublicAcls: true,
			restrictPublicBuckets: true,
		},
		opts,
	)

	new aws.s3.BucketLifecycleConfiguration(
		ruleName,
		{
			bucket: bucket.id,
			rules: [
				{
					expiration: {
						days: TEST_INBOX_RETENTION_DAYS,
					},
					filter: {},
					id: 'expire-test-messages',
					status: 'Enabled',
				},
			],
		},
		opts,
	)

	const bucketPolicy = new aws.s3.BucketPolicy(
		ruleName,
		{
			bucket: bucket.id,
			policy: scope.apply((names) =>
				JSON.stringify(testInboxBucketPolicy(names)),
			),
		},
		opts,
	)

	const role = new aws.iam.Role(
		indexerName,
		{
			assumeRolePolicy: JSON.stringify(
				serviceTrustPolicy('lambda.amazonaws.com'),
			),
			name: indexerName,
			tags,
		},
		opts,
	)

	new aws.iam.RolePolicy(
		indexerName,
		{
			policy: scope.apply((names) =>
				JSON.stringify(testInboxIndexerPolicy(names)),
			),
			role: role.id,
		},
		opts,
	)

	const logGroup = new aws.cloudwatch.LogGroup(
		indexerName,
		{
			name: `/aws/lambda/${indexerName}`,
			retentionInDays: TEST_INBOX_RETENTION_DAYS,
			tags,
		},
		opts,
	)

	const indexer = new aws.lambda.Function(
		indexerName,
		{
			architectures: [
				'arm64',
			],
			code: new pulumi.asset.AssetArchive({
				'index.mjs': new pulumi.asset.StringAsset(testInboxIndexerSource()),
			}),
			environment: {
				variables: {
					TEST_INBOX_BUCKET: bucketName,
					// Only mail the stage itself sent, signed for this domain, is filed.
					[TEST_INBOX_SENDER_DOMAIN_VARIABLE]: stageEmailIdentity(
						context.identity,
						stage,
					),
				},
			},
			handler: 'index.handler',
			name: indexerName,
			role: role.arn,
			runtime: 'nodejs22.x',
			tags,
			timeout: 30,
		},
		{
			...opts,
			dependsOn: [
				logGroup,
			],
		},
	)

	const invocation = new aws.lambda.Permission(
		indexerName,
		{
			action: 'lambda:InvokeFunction',
			function: indexer.name,
			principal: 'ses.amazonaws.com',
			sourceAccount: account,
			sourceArn: scope.apply(testInboxRuleArn),
		},
		opts,
	)

	if (!context.ruleSetName) {
		return
	}

	new aws.ses.ReceiptRule(
		ruleName,
		{
			enabled: true,
			lambdaActions: [
				{
					functionArn: indexer.arn,
					invocationType: 'Event',
					position: 2,
				},
			],
			name: ruleName,
			recipients: [
				domain,
			],
			ruleSetName: context.ruleSetName,
			s3Actions: [
				{
					bucketName: bucket.bucket,
					objectKeyPrefix: TEST_INBOX_RAW_PREFIX,
					position: 1,
				},
			],
			scanEnabled: true,
			tlsPolicy: 'Require',
		},
		{
			...opts,
			// SES writes a test object when the rule is created: the bucket
			// policy and the function's permission must already hold.
			dependsOn: [
				bucketPolicy,
				identity,
				invocation,
			],
		},
	)
}

/** The read-only role a pull request's Infra Preview assumes. */
function previewRole(context: {
	account: pulumi.Output<string>
	baseBranch: string
	opts: pulumi.CustomResourceOptions
	project: string
	region: string
	repository: string
	secretsKeyArn: string
	subjectPrefix: string
}): aws.iam.Role {
	const { account, baseBranch, opts, project, region } = context
	const preview = new aws.iam.Role(
		previewRoleName(project),
		{
			assumeRolePolicy: account.apply((id) =>
				JSON.stringify(
					githubTrustPolicy({
						account: id,
						baseBranch,
						repository: context.repository,
						subject: 'pull_request',
						subjectPrefix: context.subjectPrefix,
					}),
				),
			),
			maxSessionDuration: 3600,
			name: previewRoleName(project),
		},
		opts,
	)

	new aws.iam.RolePolicy(
		previewRoleName(project),
		{
			policy: account.apply((id) =>
				JSON.stringify(
					previewPolicy({
						account: id,
						project,
						region,
						secretsKeyArn: context.secretsKeyArn,
					}),
				),
			),
			role: preview.id,
		},
		opts,
	)

	return preview
}
