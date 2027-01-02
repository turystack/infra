import * as aws from '@pulumi/aws'
import * as cloudflare from '@pulumi/cloudflare'
import * as pulumi from '@pulumi/pulumi'
import * as random from '@pulumi/random'
import { ENV, type EnvName, type Stage } from '@turystack/nestjs-config/env'

import {
	type AmplifyPiece,
	amplifyBranchIgnoredChanges,
	amplifyHost,
	amplifyPieces,
	servesApex,
} from './amplify.js'
import type { ApiFunction } from './api-functions.js'
import { apiFunctionsStack } from './api-functions-program.js'
import {
	type AmplifyDeclaration,
	apiArchitecture,
	apiRuntime,
	containerInsightsOf,
	databaseRuntime,
	dynamodbMigration,
	forStage,
	type InfraDeclaration,
	type RealtimeDeclaration,
	realtimeAuthorizerHandler,
	type ServiceDeclaration,
	type ServiceRuntime,
	siteHostings,
	stageUsesHost,
	stopTimeoutSeconds,
	usesCloudflare,
} from './declaration.js'
import { CLOUDFLARE_PRODUCTION_BRANCH } from './deploy-commands.js'
import { type HostOutputs, hostStack, VPC_CIDR } from './host-program.js'
import {
	busName,
	CLOUDFLARE_ACCOUNT_ID_KEY,
	CLOUDFLARE_API_TOKEN_KEY,
	dynamodbMigrationRoleName,
	EMAIL_DMARC_POLICY,
	emailDmarcRecordName,
	hostName,
	pageParameters,
	parameterName,
	REALTIME_ENVIRONMENT_KEYS,
	realtimeApiName,
	realtimeAuthorizerName,
	resourceName,
	runtimeRoleNames,
	sharedNames,
	siteName,
	siteParameter,
	stageEmailIdentity,
	stageNames,
	stageTags,
	testEmailDomain,
} from './names.js'
import { alarmNotices, apiAlarm } from './notice-program.js'
import {
	ATTACHABLE_MANAGED_POLICIES,
	applicationPolicy,
	dynamodbMigrationPolicy,
	permissionsBoundaryArn,
	type RealtimePublishTarget,
	serviceTrustPolicy,
	WORKERS_TRUSTED_SERVICES,
} from './policies.js'
import {
	renderSiteConfig,
	SITE_CONFIG_FILE,
	socialProviderKeys,
	socialProvidersOf,
} from './site-config.js'
import { storageProgram } from './storage-program.js'

/**
 * CloudFront's managed cache policy that keeps the `Cache-Control` each
 * object was uploaded with: `assets/*` immutable, `index.html` and
 * `config.json` revalidated on every load.
 */
export const USE_ORIGIN_CACHE_CONTROL_POLICY =
	'83da9c7e-98b4-4e11-a168-04f0df8e2c65'

/** Where a stage's branch of an Amplify app is, and answers. */
type AmplifyBranchOutputs = {
	appId: pulumi.Output<string>
	branch: pulumi.Output<string>
	url: pulumi.Output<string>
}

/** What a stage's stack exports: what the deploy commands read. */
export type StageOutputs = {
	/** The API's functions and their routes, as this deploy left them. */
	apiFunctions?: ApiFunction[]
	/** Where the API runs: the migration runs there too, or on Fargate. */
	apiRuntime?: ServiceRuntime
	apiService?: pulumi.Output<string>
	apiTaskFamily?: pulumi.Output<string>
	apiUrl?: pulumi.Output<string>
	blueprintAppId?: pulumi.Output<string>
	blueprintBranch?: pulumi.Output<string>
	blueprintUrl?: pulumi.Output<string>
	cluster?: pulumi.Output<string>
	/** The sync of the DynamoDB tables, when the API declares one. */
	dynamodbMigrationTaskFamily?: pulumi.Output<string>
	egressIps: pulumi.Output<string>
	migrationTaskFamily?: pulumi.Output<string>
	seedTaskFamily?: pulumi.Output<string>
	/** Each page's Amplify app, by the page's key: what `deploy-page` builds. */
	pages?: Record<string, AmplifyBranchOutputs>
	privateSubnets: pulumi.Output<string[]>
	/** The realtime API's id, when the project declares `realtime`. */
	realtimeApiId?: pulumi.Output<string>
	/** The realtime authorizer's function name: what `deploy-realtime` updates. */
	realtimeAuthorizer?: pulumi.Output<string>
	serviceSecurityGroup?: pulumi.Output<string>
	sites: Record<
		string,
		{
			bucket: pulumi.Output<string>
			/** The CloudFront distribution, when the site is published there. */
			distribution?: pulumi.Output<string>
			/** The Cloudflare Pages project, when it is published there. */
			pagesProject?: pulumi.Output<string>
			url: pulumi.Output<string>
		}
	>
	/** The files' bucket and, on Cloudflare, the Pages project `up` uploads their host's code to. */
	storage?: {
		bucket: pulumi.Output<string>
		pagesProject?: pulumi.Output<string>
		url: pulumi.Output<string>
	}
}

/**
 * The realtime authorizer's code until `deploy-realtime` puts a commit's
 * bundle in it: every connect and subscribe is refused.
 */
export const REALTIME_AUTHORIZER_PLACEHOLDER =
	'export const handler = async () => ({ isAuthorized: false })\n'

/**
 * What `up` leaves as `deploy-realtime` set it on the authorizer: its code,
 * as the ECS service's task definition is `deploy-api`'s.
 */
export const REALTIME_AUTHORIZER_IGNORED_CHANGES = [
	'code',
	'sourceCodeHash',
]

/**
 * The two endpoints of an AppSync Events API, from its DNS records — the
 * HTTP host (`<id>.appsync-api.<region>.amazonaws.com`) and the realtime
 * one (`<id>.appsync-realtime-api.<region>.amazonaws.com`) — told apart by
 * their host, whatever the map's keys: `https://<http>/event`, where the
 * API and the workers publish, and `wss://<realtime>/event/realtime`, where
 * the apps connect.
 *
 * @throws {Error} when either host is missing.
 */
export function realtimeEndpoints(dns: Record<string, string> | undefined): {
	http: string
	websocket: string
} {
	const hosts = Object.values(dns ?? {})
	const websocketHost = hosts.find((host) =>
		host.includes('.appsync-realtime-api.'),
	)
	const httpHost = hosts.find((host) => host.includes('.appsync-api.'))

	if (!httpHost || !websocketHost) {
		throw new Error(
			`The realtime API's DNS has no HTTP and realtime hosts: ${JSON.stringify(dns)}`,
		)
	}

	return {
		http: `https://${httpHost}/event`,
		websocket: `wss://${websocketHost}/event/realtime`,
	}
}

/**
 * The keys the realtime authorizer is given, sorted: those it declares.
 *
 * @throws {Error} when one is neither written by the stage nor a declared
 * secret — nothing would hold its value.
 */
export function realtimeAuthorizerKeys(
	realtime: RealtimeDeclaration,
	written: ReadonlyMap<string, unknown>,
	secrets: readonly string[],
): string[] {
	const keys = [
		...new Set(realtime.authorizer.environment),
	].sort()
	const missing = keys.filter(
		(key) => !written.has(key) && !secrets.includes(key),
	)

	if (missing.length > 0) {
		throw new Error(
			`realtime.authorizer.environment: ${missing.join(', ')} is neither written by the stage nor declared in secrets`,
		)
	}

	return keys
}

/** A parameter value the stage writes: plain, or a SecureString. */
type Written = {
	secure: boolean
	value: pulumi.Input<string>
}

/**
 * The resources of one stage, as a Pulumi program: the network, the
 * database, the cache, the API without a load balancer, one CloudFront site
 * per SPA, the blueprint and the pages on Amplify, the workers' role, SES, and every value
 * an app reads written to `/<stage>/<project>/<KEY>`.
 *
 * `apiImage` is the image tag the API's task definitions are registered
 * with: the commit `Deploy · Infra` deploys. The ECS service ignores its task
 * definition — `deploy-api` moves it, after the migration ran.
 *
 * `apiFunctions` are the functions of an API with `runtime: 'serverless'`,
 * which a commit's plan lists.
 */
export function stageProgram(
	declaration: InfraDeclaration,
	stage: Stage,
	options: {
		apiFunctions?: readonly ApiFunction[]
		apiImage: string
		/** The project's own variables SSM holds for the stage. */
		apiVariables?: readonly string[]
		/** The sites' public keys SSM holds for the stage; left out, all of them. */
		sitePublicKeys?: ReadonlySet<string>
	},
): () => Promise<StageOutputs> {
	return async () => {
		const { project, region } = declaration
		const tags = stageTags(stage, project)
		const provider = new aws.Provider(resourceName(stage, project, 'aws'), {
			defaultTags: {
				tags,
			},
			region: region as aws.Region,
		})
		const global = new aws.Provider(
			resourceName(stage, project, 'aws-us-east-1'),
			{
				defaultTags: {
					tags,
				},
				region: 'us-east-1',
			},
		)
		const opts = {
			provider,
		}
		/** Resources holding data: never replaced by accident, kept on removal. */
		const keep = {
			protect: true,
			provider,
			retainOnDelete: true,
		}
		const name = (suffix: string) => resourceName(stage, project, suffix)
		const account = aws.getCallerIdentityOutput({}, opts).accountId
		// The stage's SES identity, as the email block below creates it.
		const sesIdentity = declaration.email
			? stageEmailIdentity(declaration.email.identity, stage)
			: undefined
		const names = account.apply((id) =>
			stageNames({
				account: id,
				project,
				region,
				stage,
			}),
		)
		const shared = account.apply((id) =>
			sharedNames({
				account: id,
				project,
				region,
			}),
		)
		const alarmsTopicArn = alarmNotices({
			account,
			email: declaration.email !== undefined,
			name,
			opts,
			project,
			region,
			stage,
			workers: declaration.workers !== undefined,
		})
		const written = new Map<string, Written>()
		// Settled once every value is written: what reads `written` as a
		// whole, later than the code that creates it, waits for it.
		let writtenSettled: () => void = () => undefined
		const everythingWritten = new Promise<void>((resolve) => {
			writtenSettled = resolve
		})
		const write = (
			key: EnvName | string,
			value: pulumi.Input<string>,
			secure = false,
		) => {
			written.set(key, {
				secure,
				// A SecureString is a Pulumi secret too: encrypted in the state.
				value: secure ? pulumi.secret(value) : value,
			})
		}
		const zone = declaration.domain
			? aws.route53.getZoneOutput(
					{
						name: declaration.domain.zone,
						privateZone: false,
					},
					opts,
				)
			: undefined

		write('STAGE', stage)
		// The workers read it from SSM, as they read STAGE. Without it their
		// config falls back to development.
		write('NODE_ENV', 'production')

		// Network: public subnets hold the NAT gateways, private ones everything else.
		const zones = aws.getAvailabilityZonesOutput(
			{
				state: 'available',
			},
			opts,
		).names
		const vpc = new aws.ec2.Vpc(
			name('vpc'),
			{
				cidrBlock: VPC_CIDR,
				enableDnsHostnames: true,
				enableDnsSupport: true,
				tags: {
					Name: name('vpc'),
				},
			},
			opts,
		)
		const gateway = new aws.ec2.InternetGateway(
			name('internet'),
			{
				vpcId: vpc.id,
			},
			opts,
		)
		const publicRoutes = new aws.ec2.RouteTable(
			name('public'),
			{
				routes: [
					{
						cidrBlock: '0.0.0.0/0',
						gatewayId: gateway.id,
					},
				],
				vpcId: vpc.id,
			},
			opts,
		)
		const natGateways = forStage(declaration.network.natGateways, stage)
		const perZone = natGateways === 'per-zone'
		// The host is the NAT: one route table, its route added once the
		// host's network interface exists.
		const hostNat = natGateways === 'host'
		const usesHost = stageUsesHost(declaration, stage)
		const publicSubnets: aws.ec2.Subnet[] = []
		const privateSubnets: aws.ec2.Subnet[] = []
		const natAddresses: aws.ec2.Eip[] = []
		const privateRouteTables: aws.ec2.RouteTable[] = []

		for (
			let index = 0;
			index < declaration.network.availabilityZones;
			index += 1
		) {
			const availabilityZone = zones.apply((list) => list[index] ?? '')
			const publicSubnet = new aws.ec2.Subnet(
				name(`public-${index + 1}`),
				{
					availabilityZone,
					cidrBlock: `10.0.${index}.0/24`,
					mapPublicIpOnLaunch: false,
					vpcId: vpc.id,
				},
				opts,
			)

			new aws.ec2.RouteTableAssociation(
				name(`public-${index + 1}`),
				{
					routeTableId: publicRoutes.id,
					subnetId: publicSubnet.id,
				},
				opts,
			)
			publicSubnets.push(publicSubnet)

			const ownNat = perZone || index === 0

			if (hostNat && index === 0) {
				privateRouteTables.push(
					new aws.ec2.RouteTable(
						name(`private-${index + 1}`),
						{
							vpcId: vpc.id,
						},
						opts,
					),
				)
			} else if (ownNat && !hostNat) {
				const address = new aws.ec2.Eip(
					name(`nat-${index + 1}`),
					{
						domain: 'vpc',
					},
					opts,
				)
				const nat = new aws.ec2.NatGateway(
					name(`nat-${index + 1}`),
					{
						allocationId: address.id,
						subnetId: publicSubnet.id,
					},
					opts,
				)

				natAddresses.push(address)
				privateRouteTables.push(
					new aws.ec2.RouteTable(
						name(`private-${index + 1}`),
						{
							routes: [
								{
									cidrBlock: '0.0.0.0/0',
									natGatewayId: nat.id,
								},
							],
							vpcId: vpc.id,
						},
						opts,
					),
				)
			}

			const privateSubnet = new aws.ec2.Subnet(
				name(`private-${index + 1}`),
				{
					availabilityZone,
					cidrBlock: `10.0.${100 + index}.0/24`,
					vpcId: vpc.id,
				},
				opts,
			)
			const routeTable =
				privateRouteTables[perZone ? index : 0] ?? privateRouteTables[0]

			new aws.ec2.RouteTableAssociation(
				name(`private-${index + 1}`),
				{
					routeTableId: routeTable?.id ?? publicRoutes.id,
					subnetId: privateSubnet.id,
				},
				opts,
			)
			privateSubnets.push(privateSubnet)
		}

		// S3 without the NAT: the gateway endpoint is free. The host's
		// backups, from the public subnet, take it too.
		new aws.ec2.VpcEndpoint(
			name('s3'),
			{
				routeTableIds: [
					...privateRouteTables,
					...(usesHost
						? [
								publicRoutes,
							]
						: []),
				].map((table) => table.id),
				serviceName: `com.amazonaws.${region}.s3`,
				vpcEndpointType: 'Gateway',
				vpcId: vpc.id,
			},
			opts,
		)

		// Filled once the host exists: its Elastic IP is an outbound address
		// too, the only one when it is the NAT.
		let hostOutputs: HostOutputs | undefined
		const egressAddresses: pulumi.Output<string | undefined>[] = [
			...natAddresses.map((address) => address.publicIp),
		]
		const privateSubnetIds = pulumi.all(
			privateSubnets.map((subnet) => subnet.id),
		)
		const securityGroup = (
			suffix: string,
			description: string,
			ingress: aws.types.input.ec2.SecurityGroupIngress[] = [],
		) =>
			new aws.ec2.SecurityGroup(
				name(suffix),
				{
					description,
					egress: [
						{
							cidrBlocks: [
								'0.0.0.0/0',
							],
							fromPort: 0,
							protocol: '-1',
							toPort: 0,
						},
					],
					ingress,
					name: name(suffix),
					vpcId: vpc.id,
				},
				opts,
			)

		const isServerless = apiRuntime(declaration, stage) === 'serverless'
		const vpcLinkGroup =
			declaration.api && !isServerless
				? securityGroup('vpc-link', 'The API Gateway VPC Link')
				: undefined
		const serviceGroup =
			declaration.api && vpcLinkGroup
				? securityGroup(
						'api',
						'The API tasks: only the VPC Link reaches them',
						[
							{
								fromPort: declaration.api.port,
								protocol: 'tcp',
								securityGroups: [
									vpcLinkGroup.id,
								],
								toPort: declaration.api.port,
							},
						],
					)
				: isServerless
					? // The tasks' description: EC2 changes none, and a group in use is
						// not replaced.
						securityGroup(
							'api',
							'The API tasks: only the VPC Link reaches them',
						)
					: undefined
		const workersGroup = declaration.workers
			? securityGroup('workers', 'The workers Lambdas')
			: undefined
		const clients = [
			serviceGroup,
			workersGroup,
		].filter((group): group is aws.ec2.SecurityGroup => group !== undefined)
		// The API's cluster, and the host's: one per stage.
		const cluster =
			declaration.api || usesHost
				? new aws.ecs.Cluster(
						name('cluster'),
						{
							name: name('cluster'),
							settings: [
								{
									name: 'containerInsights',
									value: containerInsightsOf(declaration, stage),
								},
							],
						},
						opts,
					)
				: undefined

		// The host: one instance for what runs `runtime: 'host'`, and the NAT.
		if (usesHost && cluster && publicSubnets[0]) {
			hostOutputs = hostStack({
				account,
				alarmsTopicArn,
				bucketName: names.apply((all) => all.databaseBackupBucket),
				cluster,
				databaseClients: clients,
				declaration,
				fargateMigration:
					apiRuntime(declaration, stage) !== 'host' ? serviceGroup : undefined,
				keep,
				name,
				opts,
				privateSubnetCidrs: privateSubnets.map(
					(_, index) => `10.0.${100 + index}.0/24`,
				),
				project,
				publicSubnet: publicSubnets[0],
				region,
				shared,
				stage,
				vpc,
				vpcLinkGroup,
				write,
			})
			egressAddresses.push(hostOutputs.publicIp)

			if (hostNat && privateRouteTables[0]) {
				new aws.ec2.Route(
					name('private-1-host'),
					{
						destinationCidrBlock: '0.0.0.0/0',
						networkInterfaceId: hostOutputs.networkInterfaceId,
						routeTableId: privateRouteTables[0].id,
					},
					opts,
				)
			}
		}

		const egressIps = pulumi.all(egressAddresses).apply((ips) =>
			[
				...new Set(ips.filter((ip): ip is string => Boolean(ip))),
			].join(','),
		)

		write('EGRESS_IPS', egressIps)

		// Database: RDS PostgreSQL, private, encrypted, kept on removal. On
		// the host, hostStack above runs it.
		if (declaration.database && databaseRuntime(declaration, stage) === 'rds') {
			const database = declaration.database
			const databaseGroup = securityGroup(
				'database',
				'Postgres: the API, its migration and the workers',
				[
					{
						fromPort: 5432,
						protocol: 'tcp',
						securityGroups: clients.map((group) => group.id),
						toPort: 5432,
					},
				],
			)
			const subnets = new aws.rds.SubnetGroup(
				name('database'),
				{
					name: name('database'),
					subnetIds: privateSubnetIds,
				},
				opts,
			)
			const password = new random.RandomPassword(
				name('database-password'),
				{
					length: 40,
					special: false,
				},
				{
					protect: true,
				},
			)
			const instance = new aws.rds.Instance(
				name('database'),
				{
					allocatedStorage: database.storageGigabytes,
					backupRetentionPeriod: forStage(database.backupRetentionDays, stage),
					copyTagsToSnapshot: true,
					dbName: project.replaceAll('-', '_'),
					dbSubnetGroupName: subnets.name,
					deletionProtection: stage === 'prd',
					engine: 'postgres',
					engineVersion: database.engineVersion,
					finalSnapshotIdentifier: name('database-final'),
					identifier: name('database'),
					instanceClass: forStage(database.instanceClass, stage),
					multiAz: forStage(database.multipleAvailabilityZones, stage),
					password: password.result,
					publiclyAccessible: false,
					skipFinalSnapshot: false,
					storageEncrypted: true,
					username: 'turystack',
					vpcSecurityGroupIds: [
						databaseGroup.id,
					],
				},
				keep,
			)

			write(
				'DATABASE_URL',
				pulumi.interpolate`postgresql://turystack:${password.result}@${instance.address}:${instance.port}/${instance.dbName}`,
				true,
			)
		}

		// Cache: Valkey or Redis, TLS in transit, one node.
		if (declaration.cache) {
			const cacheGroup = securityGroup(
				'cache',
				'Redis: the API and the workers',
				[
					{
						fromPort: 6379,
						protocol: 'tcp',
						securityGroups: clients.map((group) => group.id),
						toPort: 6379,
					},
				],
			)
			const subnets = new aws.elasticache.SubnetGroup(
				name('cache'),
				{
					name: name('cache'),
					subnetIds: privateSubnetIds,
				},
				opts,
			)
			const cache = new aws.elasticache.ReplicationGroup(
				name('cache'),
				{
					atRestEncryptionEnabled: true,
					description: `${project} ${stage} cache`,
					engine: declaration.cache.engine,
					nodeType: forStage(declaration.cache.nodeType, stage),
					numCacheClusters: 1,
					port: 6379,
					replicationGroupId: name('cache'),
					securityGroupIds: [
						cacheGroup.id,
					],
					subnetGroupName: subnets.name,
					transitEncryptionEnabled: true,
				},
				opts,
			)

			write(
				'REDIS_URL',
				pulumi.interpolate`rediss://${cache.primaryEndpointAddress}:6379`,
				true,
			)
		}

		// SES: one configuration set and one sender per stage.
		if (declaration.email) {
			const configurationSet = new aws.sesv2.ConfigurationSet(
				name('email'),
				{
					configurationSetName: name('email'),
				},
				opts,
			)

			const sender = sesIdentity ?? declaration.email.identity
			const identity = new aws.sesv2.EmailIdentity(
				name('email'),
				{
					configurationSetName: configurationSet.configurationSetName,
					emailIdentity: sender,
				},
				opts,
			)

			// Easy DKIM: SES verifies the identity, and signs its mail with
			// d=<identity> — what DMARC aligns with the From address and the
			// test inbox files by — once these three CNAMEs resolve.
			// No custom MAIL FROM: DMARC passes on the aligned DKIM signature
			// alone (SES developer guide, "Complying with DMARC").
			if (zone) {
				for (const index of [
					0,
					1,
					2,
				]) {
					const token = identity.dkimSigningAttributes.apply(
						(attributes) => attributes?.tokens?.[index] ?? '',
					)

					new aws.route53.Record(
						name(`email-dkim-${index}`),
						{
							name: pulumi.interpolate`${token}._domainkey.${sender}`,
							records: [
								pulumi.interpolate`${token}.dkim.amazonses.com`,
							],
							ttl: 1800,
							type: 'CNAME',
							zoneId: zone.zoneId,
						},
						opts,
					)
				}

				// A stage's own sending subdomain rejects what it did not sign;
				// prd sends from the project's domain, whose policy is the
				// organisation's to publish.
				if (stage !== 'prd') {
					new aws.route53.Record(
						name('email-dmarc'),
						{
							name: emailDmarcRecordName(sender),
							records: [
								EMAIL_DMARC_POLICY,
							],
							ttl: 300,
							type: 'TXT',
							zoneId: zone.zoneId,
						},
						opts,
					)
				}
			}
			write('SES_CONFIGURATION_SET', configurationSet.configurationSetName)
			write('EMAIL_FROM', `no-reply@${sesIdentity}`)
			// The test inbox `bootstrap` created for the stage: the mailbox the
			// API's test audience reads, at the domain its runs live under.
			write(
				'TEST_EMAIL_DOMAIN',
				testEmailDomain(declaration.email.identity, stage),
			)
			write(
				'TEST_INBOX_BUCKET',
				names.apply((all) => all.testInboxBucket),
			)
		}

		// The workers' role and what it needs before a function runs as it:
		// the realtime authorizer below runs as it too.
		let realtimeOutputs: Pick<
			StageOutputs,
			'realtimeApiId' | 'realtimeAuthorizer'
		> = {}
		let workersRuntime:
			| {
					attachments: aws.iam.RolePolicyAttachment[]
					role: aws.iam.Role
			  }
			| undefined

		// The workers: the role and the network their SST stack reads from SSM.
		if (declaration.workers && workersGroup) {
			const workersRole = runtimeRoleNames(stage, project).workers
			const role = new aws.iam.Role(
				workersRole,
				{
					// Lambda runs every function as it, Scheduler invokes the
					// scheduled ones with it: one role for the whole workers app.
					assumeRolePolicy: JSON.stringify(
						serviceTrustPolicy(WORKERS_TRUSTED_SERVICES),
					),
					name: workersRole,
					permissionsBoundary: account.apply((id) =>
						permissionsBoundaryArn({
							account: id,
							project,
							stage,
						}),
					),
				},
				opts,
			)

			const attachments = ATTACHABLE_MANAGED_POLICIES.map(
				(policyArn) =>
					new aws.iam.RolePolicyAttachment(
						`${workersRole}-${policyArn.split('/').at(-1)}`,
						{
							policyArn,
							role: role.name,
						},
						opts,
					),
			)
			write('WORKERS_ROLE_ARN', role.arn)
			// The bus the workers' stack creates, by its catalogue name: the
			// API's publisher reads it from here, so an API task that starts
			// before the first workers deploy finds it.
			write('EVENT_BUS_NAME', busName(stage, project))
			write(
				'WORKERS_VPC_SUBNETS',
				privateSubnetIds.apply((ids) => ids.join(',')),
			)
			write('WORKERS_VPC_SECURITY_GROUPS', workersGroup.id)
			workersRuntime = {
				attachments,
				role,
			}
		}

		// Realtime: one AppSync Events API and its namespaces. IAM publishes;
		// connecting and subscribing go through the authorizer.
		if (declaration.realtime && workersRuntime && workersGroup) {
			const realtime = declaration.realtime
			const authorizerName = realtimeAuthorizerName(stage, project)
			const { file, handler } = realtimeAuthorizerHandler(realtime)
			const logGroup = new aws.cloudwatch.LogGroup(
				authorizerName,
				{
					name: `/aws/lambda/${authorizerName}`,
					retentionInDays: forStage(
						declaration.api?.logRetentionDays ?? {
							default: 7,
							prd: 30,
						},
						stage,
					),
				},
				opts,
			)
			// The keys it declares, from what the stage writes — every value,
			// once the program wrote them all — or from SSM for a secret a
			// person put there.
			const variables = pulumi
				.output(everythingWritten.then(() => stage))
				.apply(() =>
					pulumi
						.all(
							Object.fromEntries(
								realtimeAuthorizerKeys(
									realtime,
									written,
									declaration.secrets,
								).map((key) => [
									key,
									written.get(key)?.value ??
										aws.ssm.getParameterOutput(
											{
												name: parameterName(stage, project, key),
												withDecryption: true,
											},
											opts,
										).value,
								]),
							),
						)
						.apply((values) => ({
							...values,
							NODE_ENV: 'production',
							STAGE: stage,
						})),
				)
			const authorizer = new aws.lambda.Function(
				authorizerName,
				{
					architectures: [
						'arm64',
					],
					// Until `deploy-realtime` puts a commit's bundle in it, the
					// function refuses everyone.
					code: new pulumi.asset.AssetArchive({
						[file]: new pulumi.asset.StringAsset(
							REALTIME_AUTHORIZER_PLACEHOLDER,
						),
					}),
					environment: {
						variables: pulumi.secret(variables),
					},
					handler,
					memorySize: realtime.authorizer.memory,
					name: authorizerName,
					role: workersRuntime.role.arn,
					runtime: 'nodejs22.x',
					timeout: realtime.authorizer.timeoutSeconds,
					vpcConfig: {
						securityGroupIds: [
							workersGroup.id,
						],
						subnetIds: privateSubnetIds,
					},
				},
				{
					...opts,
					dependsOn: [
						logGroup,
						...workersRuntime.attachments,
					],
					// The code is deploy-realtime's, as the API's image is deploy-api's.
					ignoreChanges: REALTIME_AUTHORIZER_IGNORED_CHANGES,
				},
			)
			const api = new aws.appsync.Api(
				name('realtime'),
				{
					eventConfig: {
						authProviders: [
							{
								authType: 'AWS_IAM',
							},
							{
								authType: 'AWS_LAMBDA',
								lambdaAuthorizerConfig: {
									authorizerResultTtlInSeconds:
										realtime.authorizer.cacheSeconds,
									authorizerUri: authorizer.arn,
								},
							},
						],
						connectionAuthModes: [
							{
								authType: 'AWS_LAMBDA',
							},
						],
						defaultPublishAuthModes: [
							{
								authType: 'AWS_IAM',
							},
						],
						defaultSubscribeAuthModes: [
							{
								authType: 'AWS_LAMBDA',
							},
						],
					},
					name: realtimeApiName(stage, project),
				},
				opts,
			)

			// One namespace per declared entry, each with the same rules: IAM
			// publishes, the authorizer lets apps subscribe.
			for (const namespace of realtime.namespaces) {
				new aws.appsync.ChannelNamespace(
					name(`realtime-${namespace.toLowerCase()}`),
					{
						apiId: api.apiId,
						name: namespace,
						publishAuthModes: [
							{
								authType: 'AWS_IAM',
							},
						],
						subscribeAuthModes: [
							{
								authType: 'AWS_LAMBDA',
							},
						],
					},
					opts,
				)
			}
			// AppSync calls the authorizer by this grant, and only for this API.
			new aws.lambda.Permission(
				authorizerName,
				{
					action: 'lambda:InvokeFunction',
					function: authorizer.name,
					principal: 'appsync.amazonaws.com',
					sourceArn: api.apiArn,
				},
				opts,
			)

			const endpoints = api.dns.apply(realtimeEndpoints)

			write(
				'REALTIME_EVENTS_ENDPOINT',
				endpoints.apply((all) => all.http),
			)
			// The publisher signs for it; the endpoint's host names it too, but
			// the key spares a custom domain or an emulator from parsing it.
			write('REALTIME_EVENTS_REGION', region)
			write(
				'REALTIME_EVENTS_WEBSOCKET_ENDPOINT',
				endpoints.apply((all) => all.websocket),
			)
			write('REALTIME_EVENTS_NAMESPACES', realtime.namespaces.join(','))
			realtimeOutputs = {
				realtimeApiId: api.apiId,
				realtimeAuthorizer: authorizer.name,
			}
		}

		// The API's and the workers' roles publish to it.
		const realtimeNamespaces = declaration.realtime?.namespaces
		const realtime: pulumi.Output<RealtimePublishTarget | undefined> =
			realtimeOutputs.realtimeApiId && realtimeNamespaces
				? realtimeOutputs.realtimeApiId.apply((apiId) => ({
						apiId,
						namespaces: realtimeNamespaces,
					}))
				: pulumi.output(undefined)

		if (workersRuntime) {
			// What the handlers' code reaches; the workers' stack adds its
			// queues, streams and bus wiring as its own inline policy.
			new aws.iam.RolePolicy(
				name('workers-application'),
				{
					policy: pulumi
						.all([
							account,
							realtime,
						])
						.apply(([id, target]) =>
							JSON.stringify(
								applicationPolicy({
									account: id,
									project,
									realtime: target,
									region,
									sesIdentity,
									stage,
								}),
							),
						),
					role: workersRuntime.role.id,
				},
				opts,
			)
		}

		const certificate = (
			suffix: string,
			domainName: string,
			certificateProvider: aws.Provider,
		) => {
			if (!zone) {
				return undefined
			}

			const requested = new aws.acm.Certificate(
				name(`${suffix}-certificate`),
				{
					domainName,
					validationMethod: 'DNS',
				},
				{
					provider: certificateProvider,
				},
			)
			const record = new aws.route53.Record(
				name(`${suffix}-certificate`),
				{
					name: requested.domainValidationOptions.apply(
						(options) => options[0]?.resourceRecordName ?? '',
					),
					records: [
						requested.domainValidationOptions.apply(
							(options) => options[0]?.resourceRecordValue ?? '',
						),
					],
					ttl: 60,
					type: requested.domainValidationOptions.apply(
						(options) => options[0]?.resourceRecordType ?? 'CNAME',
					),
					zoneId: zone.zoneId,
				},
				opts,
			)

			return new aws.acm.CertificateValidation(
				name(`${suffix}-certificate`),
				{
					certificateArn: requested.arn,
					validationRecordFqdns: [
						record.fqdn,
					],
				},
				{
					provider: certificateProvider,
				},
			)
		}

		const outputs: StageOutputs = {
			egressIps,
			privateSubnets: privateSubnetIds,
			sites: {},
			...realtimeOutputs,
		}

		const cloudflareParameter = (key: string) =>
			aws.ssm.getParameterOutput(
				{
					name: parameterName(stage, project, key),
					withDecryption: true,
				},
				opts,
			).value
		const cloudflareAccount = usesCloudflare(declaration)
			? {
					accountId: cloudflareParameter(CLOUDFLARE_ACCOUNT_ID_KEY),
					provider: new cloudflare.Provider(name('cloudflare'), {
						apiToken: pulumi.secret(
							cloudflareParameter(CLOUDFLARE_API_TOKEN_KEY),
						),
					}),
				}
			: undefined

		// Sites: a private bucket with the files and /config.json, served by
		// CloudFront, by Cloudflare Pages — which `deploy-site` uploads them to —
		// or by one with the other ready.
		for (const declared of Object.values(declaration.sites).sort(
			(left, right) => left.app.localeCompare(right.app),
		)) {
			const site = name(siteName(declared.app))
			const bucket = new aws.s3.Bucket(
				site,
				{
					bucket: names.apply((all) => all.siteBucket(declared.app)),
					forceDestroy: true,
				},
				opts,
			)

			new aws.s3.BucketPublicAccessBlock(
				site,
				{
					blockPublicAcls: true,
					blockPublicPolicy: true,
					bucket: bucket.id,
					ignorePublicAcls: true,
					restrictPublicBuckets: true,
				},
				opts,
			)
			// Versioned, so Rollback can bring back the previous index.html.
			new aws.s3.BucketVersioning(
				site,
				{
					bucket: bucket.id,
					versioningConfiguration: {
						status: 'Enabled',
					},
				},
				opts,
			)

			const host = zone
				? hostName(stage, declared.subdomain, declaration.domain?.zone ?? '')
				: undefined
			const hostings = siteHostings(declared)
			const cloudfront = () => {
				const access = new aws.cloudfront.OriginAccessControl(
					site,
					{
						name: site,
						originAccessControlOriginType: 's3',
						signingBehavior: 'always',
						signingProtocol: 'sigv4',
					},
					opts,
				)
				const validated = host ? certificate(site, host, global) : undefined
				const distribution = new aws.cloudfront.Distribution(
					site,
					{
						aliases: host
							? [
									host,
								]
							: [],
						// The router owns every path: a missing object is the app.
						customErrorResponses: [
							403,
							404,
						].map((errorCode) => ({
							errorCode,
							responseCode: 200,
							responsePagePath: '/index.html',
						})),
						defaultCacheBehavior: {
							allowedMethods: [
								'GET',
								'HEAD',
							],
							cachedMethods: [
								'GET',
								'HEAD',
							],
							cachePolicyId: USE_ORIGIN_CACHE_CONTROL_POLICY,
							compress: true,
							targetOriginId: 'site',
							viewerProtocolPolicy: 'redirect-to-https',
						},
						defaultRootObject: 'index.html',
						enabled: true,
						origins: [
							{
								domainName: bucket.bucketRegionalDomainName,
								originAccessControlId: access.id,
								originId: 'site',
							},
						],
						restrictions: {
							geoRestriction: {
								restrictionType: 'none',
							},
						},
						viewerCertificate: validated
							? {
									acmCertificateArn: validated.certificateArn,
									minimumProtocolVersion: 'TLSv1.2_2021',
									sslSupportMethod: 'sni-only',
								}
							: {
									cloudfrontDefaultCertificate: true,
								},
					},
					opts,
				)

				new aws.s3.BucketPolicy(
					site,
					{
						bucket: bucket.id,
						policy: pulumi
							.all([
								bucket.arn,
								distribution.arn,
							])
							.apply(([bucketArn, distributionArn]) =>
								JSON.stringify({
									Statement: [
										{
											Action: 's3:GetObject',
											Condition: {
												StringEquals: {
													'AWS:SourceArn': distributionArn,
												},
											},
											Effect: 'Allow',
											Principal: {
												Service: 'cloudfront.amazonaws.com',
											},
											Resource: `${bucketArn}/*`,
											Sid: 'CloudFront',
										},
									],
									Version: '2012-10-17',
								}),
							),
					},
					opts,
				)

				return distribution
			}
			const distribution = hostings.includes('cloudfront')
				? cloudfront()
				: undefined
			const pages =
				hostings.includes('cloudflare') && cloudflareAccount
					? cloudflarePages({
							...cloudflareAccount,
							host,
							name: site,
						})
					: undefined
			const served =
				hostings[0] === 'cloudflare' && pages
					? pages.address
					: distribution?.domainName

			if (host && zone && served) {
				new aws.route53.Record(
					site,
					{
						...(hostings[0] === 'cloudflare'
							? {
									records: [
										served,
									],
									ttl: 60,
									type: 'CNAME',
								}
							: {
									aliases: [
										{
											evaluateTargetHealth: false,
											name: served,
											zoneId: distribution?.hostedZoneId ?? '',
										},
									],
									type: 'A',
								}),
						name: host,
						zoneId: zone.zoneId,
					},
					{
						...opts,
						// A name holds an A record or a CNAME, never both: moving the
						// site to the other hosting takes the old one out first.
						deleteBeforeReplace: true,
					},
				)
			}

			const url = host
				? pulumi.output(`https://${host}`)
				: pulumi.interpolate`https://${served ?? ''}`

			write(siteParameter(declared.app, declared.signIn), url)
			outputs.sites[declared.app] = {
				bucket: bucket.bucket,
				...(distribution && {
					distribution: distribution.id,
				}),
				...(pages && {
					pagesProject: pages.project,
				}),
				url,
			}
		}

		// The API boots with every client's address, served already or not.
		if (declaration.api && declaration.domain) {
			for (const declared of declaration.disabledSites ?? []) {
				write(
					siteParameter(declared.app, declared.signIn),
					`https://${hostName(stage, declared.subdomain, declaration.domain.zone)}`,
				)
			}

			for (const declared of declaration.disabledPages ?? []) {
				write(
					pageParameters(declared.app).origin,
					`https://${amplifyHost(declared, stage, declaration.domain.zone)}`,
				)
			}
		}

		if (declaration.storage) {
			const { storage } = declaration
			const suffix = 'storage'
			const host = zone
				? hostName(stage, storage.subdomain, declaration.domain?.zone ?? '')
				: undefined
			const files = storageProgram({
				bucketName: names.apply((all) => all.storageBucket),
				certificate: () =>
					host ? certificate(name(suffix), host, global) : undefined,
				host,
				name: name(suffix),
				opts,
				origins: Object.values(outputs.sites).map(({ url }) => url),
				pages: () =>
					cloudflareAccount &&
					cloudflarePages({
						...cloudflareAccount,
						host,
						name: name(suffix),
					}),
				storage,
				zoneId: zone?.zoneId,
			})

			write('BUCKET_NAME', files.bucket)
			write('CDN_BASE_URL', files.url)
			outputs.storage = files
		}

		// Known before the branch is made: the branch reads the API's address,
		// and the API reads the page's.
		const amplifyContext = {
			name,
			opts,
			project,
			stage,
			zone: declaration.domain?.zone,
		}

		for (const { declared } of declaration.api
			? amplifyPieces(declaration).filter(({ page }) => page !== undefined)
			: []) {
			const { appId, origin } = pageParameters(declared.app)

			write(
				origin,
				amplifyUrl(
					declared,
					amplifyAppId(appId, amplifyContext),
					amplifyContext,
				),
			)
		}

		// The API, no load balancer: ECS behind API Gateway + VPC Link + Cloud
		// Map, or functions behind API Gateway.
		if (declaration.api && serviceGroup && cluster) {
			const api = declaration.api
			const apiUrl = apiStack({
				account,
				alarmsTopicArn,
				api,
				architecture: apiArchitecture(declaration),
				certificate,
				cluster,
				functions: options.apiFunctions ?? [],
				image: options.apiImage,
				name,
				opts,
				outputs,
				privateSubnetIds,
				project,
				realtime,
				region,
				runtime: apiRuntime(declaration, stage) ?? 'fargate',
				secrets: declaration.secrets,
				securityGroup: serviceGroup,
				sesIdentity,
				shared,
				stage,
				variables: options.apiVariables ?? [],
				vpc,
				vpcLinkGroup,
				write,
				written,
				zone,
				zoneName: declaration.domain?.zone,
			})

			outputs.apiUrl = apiUrl

			// Every site's address, so an app that sends the browser to another
			// (sign-in → the organization's app) reads where it lives in this
			// stage instead of having it compiled in.
			const origins = pulumi.all(
				Object.fromEntries(
					Object.entries(outputs.sites).map(([app, site]) => [
						app,
						site.url,
					]),
				),
			)

			// The sign-in app's social providers: each one whose public id the
			// stage holds in SSM — declared in secrets, the same value the API
			// verifies with.
			const socialKeys = socialProviderKeys(declaration.secrets)
			const socialEnvironment = pulumi.all(
				Object.fromEntries(
					socialKeys.map((key) => [
						key,
						aws.ssm.getParameterOutput(
							{
								name: parameterName(stage, project, key),
								withDecryption: true,
							},
							opts,
						).value,
					]),
				),
			)

			for (const declared of Object.values(declaration.sites)) {
				const publicKeys = pulumi.all(
					Object.fromEntries(
						Object.entries(declared.publicKeys)
							.filter(([, key]) => options.sitePublicKeys?.has(key) ?? true)
							.map(([field, key]) => [
								field,
								aws.ssm.getParameterOutput(
									{
										name: parameterName(stage, project, key),
										withDecryption: true,
									},
									opts,
								).value,
							]),
					),
				)

				new aws.s3.BucketObjectv2(
					`${name(siteName(declared.app))}-config`,
					{
						bucket: outputs.sites[declared.app]?.bucket ?? '',
						cacheControl: 'no-cache',
						content: pulumi
							.all([
								apiUrl,
								origins,
								socialEnvironment,
								publicKeys,
							])
							.apply(([url, siteOrigins, environment, keys]) =>
								renderSiteConfig(
									{
										apiBaseUrl: url,
										origins: siteOrigins,
										socialProviders: declared.signIn
											? socialProvidersOf(environment)
											: undefined,
										stage,
									},
									keys,
								),
							),
						contentType: 'application/json',
						key: SITE_CONFIG_FILE,
					},
					opts,
				)
			}
		}

		// The blueprint and the pages: the branch of the stage's Amplify app —
		// the app is bootstrap's — with its secrets read from SSM, and its domain.
		for (const piece of amplifyPieces(declaration)) {
			const served = amplifyBranch(piece, {
				...amplifyContext,
				// Only a page: the blueprint calls no API.
				...(piece.page !== undefined &&
					outputs.apiUrl && {
						apiUrl: outputs.apiUrl,
					}),
				written: (key) => written.get(key)?.value,
			})

			write(piece.urlParameter, served.url)

			if (piece.page === undefined) {
				outputs.blueprintAppId = served.appId
				outputs.blueprintBranch = served.branch
				outputs.blueprintUrl = served.url
			} else {
				outputs.pages = {
					...outputs.pages,
					[piece.page]: served,
				}
			}
		}

		writtenSettled()

		// Every value an app reads, under /<stage>/<project>/.
		for (const [key, entry] of [
			...written,
		].sort(([left], [right]) => left.localeCompare(right))) {
			new aws.ssm.Parameter(
				name(`parameter-${key.toLowerCase().replaceAll('_', '-')}`),
				{
					name: parameterName(stage, project, key),
					type: entry.secure ? 'SecureString' : 'String',
					value: entry.value,
				},
				opts,
			)
		}

		return outputs
	}
}

/**
 * A site's project on Cloudflare Pages, empty until `deploy-site` uploads to
 * it, and the site's host on it. The host is added before its CNAME: a
 * record that arrives first answers 522.
 */
function cloudflarePages(options: {
	accountId: pulumi.Input<string>
	host: string | undefined
	name: string
	provider: cloudflare.Provider
}): {
	/** What the site's CNAME points at. */
	address: pulumi.Output<string>
	project: pulumi.Output<string>
} {
	const { accountId, host, name, provider } = options
	const project = new cloudflare.PagesProject(
		name,
		{
			accountId,
			name,
			productionBranch: CLOUDFLARE_PRODUCTION_BRANCH,
		},
		{
			provider,
		},
	)

	if (!host) {
		return {
			address: project.subdomain,
			project: project.name,
		}
	}

	const domain = new cloudflare.PagesDomain(
		name,
		{
			accountId,
			name: host,
			projectName: project.name,
		},
		{
			provider,
		},
	)

	return {
		address: pulumi
			.all([
				project.subdomain,
				domain.id,
			])
			.apply(([subdomain]) => subdomain),
		project: project.name,
	}
}

type AmplifyContext = {
	/** The API's address, which a page's server reads as `API_URL`. */
	apiUrl?: pulumi.Output<string>
	/** A value the stage writes, by its name. */
	written?: (key: string) => pulumi.Input<string> | undefined
	name: (suffix: string) => string
	opts: {
		provider: aws.Provider
	}
	project: string
	stage: Stage
	zone?: string
}

/** The id of the stage's Amplify app, which `bootstrap` wrote. */
function amplifyAppId(
	parameter: string,
	{ opts, project, stage }: AmplifyContext,
): pulumi.Output<string> {
	return aws.ssm.getParameterOutput(
		{
			name: parameterName(stage, project, parameter),
		},
		opts,
	).value
}

/** Where an Amplify app answers: its host, or without a zone the branch's own address. */
function amplifyUrl(
	declared: AmplifyDeclaration,
	appId: pulumi.Output<string>,
	{ stage, zone }: AmplifyContext,
): pulumi.Output<string> {
	return zone
		? pulumi.output(`https://${amplifyHost(declared, stage, zone)}`)
		: // Amplify serves a branch at https://<branch>.<app id>.amplifyapp.com.
			pulumi.interpolate`https://${declared.branch}.${appId}.amplifyapp.com`
}

/** The branch a stage serves of one Amplify app, and the association of its host. */
function amplifyBranch(
	piece: AmplifyPiece,
	context: AmplifyContext,
): AmplifyBranchOutputs {
	const { declared } = piece
	const { apiUrl, name, opts, project, stage, written, zone } = context
	const appId = amplifyAppId(piece.appIdParameter, context)
	const plain: Record<string, pulumi.Input<string>> = {
		...(apiUrl && {
			API_URL: apiUrl,
		}),
		...Object.fromEntries(
			(declared.variables ?? []).map((key) => [
				key,
				written?.(key) ??
					aws.ssm.getParameterOutput(
						{
							name: parameterName(stage, project, key),
							withDecryption: true,
						},
						opts,
					).value,
			]),
		),
	}
	// What the server reads, and the names for the build to write them.
	const variables = {
		...plain,
		...Object.fromEntries(
			declared.secrets.map((key) => [
				key,
				pulumi.secret(
					aws.ssm.getParameterOutput(
						{
							name: parameterName(stage, project, key),
							withDecryption: true,
						},
						opts,
					).value,
				),
			]),
		),
		[piece.secretsVariable]: [
			...Object.keys(plain),
			...declared.secrets,
		]
			.sort()
			.join(' '),
	}
	const branch = new aws.amplify.Branch(
		name(declared.app),
		{
			appId,
			branchName: declared.branch,
			enableAutoBuild: false,
			enablePullRequestPreview: false,
			environmentVariables: variables,
			framework: 'Next.js - SSR',
			stage: stage === 'prd' ? 'PRODUCTION' : 'DEVELOPMENT',
		},
		{
			...opts,
			// The deploy command sets the commit to build before each job.
			ignoreChanges: amplifyBranchIgnoredChanges(piece),
		},
	)
	const host = zone ? amplifyHost(declared, stage, zone) : undefined

	// The stage's own host is the association's domain, served at its root:
	// one domain cannot be associated with three apps, so the zone itself is
	// only ever prd's, with `apex`, its `www` beside it for the app to redirect.
	if (host) {
		new aws.amplify.DomainAssociation(
			name(declared.app),
			{
				appId,
				domainName: host,
				subDomains: [
					'',
					...(servesApex(declared, stage)
						? [
								'www',
							]
						: []),
				].map((prefix) => ({
					branchName: branch.branchName,
					prefix,
				})),
				waitForVerification: false,
			},
			opts,
		)
	}

	return {
		appId,
		branch: branch.branchName,
		url: amplifyUrl(declared, appId, context),
	}
}

/**
 * The keys of the API's environment that are secrets in SSM — every one the
 * stage writes or a person puts that the catalogue says the API reads —
 * and the plain ones the task definition carries itself.
 */
export function apiEnvironment(options: {
	api: ServiceDeclaration
	secrets: readonly EnvName[]
	stage: Stage
	/** The project's own names, from the API's config schema: all of them the API's. */
	variables?: readonly string[]
	written: readonly string[]
}): {
	environment: Record<string, string>
	fromParameters: string[]
} {
	const readByApi = (key: string) =>
		key.endsWith('_ORIGIN') ||
		(REALTIME_ENVIRONMENT_KEYS as readonly string[]).includes(key) ||
		(Object.hasOwn(ENV, key) &&
			(ENV[key as EnvName].where as readonly string[]).includes('api'))
	const environment = {
		LOG_LEVEL: 'info',
		NODE_ENV: 'production',
		PORT: String(options.api.port),
		SHUTDOWN_TIMEOUT_MILLISECONDS: String(
			options.api.shutdownTimeoutMilliseconds,
		),
		STAGE: options.stage,
	}

	return {
		environment,
		fromParameters: [
			...new Set(
				[
					...options.written,
					...options.secrets,
				].filter((key) => readByApi(key) && !(key in environment)),
			),
			...(options.variables ?? []),
		].sort(),
	}
}

/** What a one-off task has apart from the API's own. */
type OneOffTask = {
	logPrefix?: string
	/** The SSM parameters it reads. */
	parameterKeys?: readonly string[]
	role?: aws.iam.Role
}

function apiStack(context: {
	account: pulumi.Output<string>
	alarmsTopicArn: pulumi.Output<string>
	api: ServiceDeclaration
	/** The image's architecture: arm64 once any stage uses the host. */
	architecture: 'arm64' | 'x86_64'
	certificate: (
		suffix: string,
		domainName: string,
		provider: aws.Provider,
	) => aws.acm.CertificateValidation | undefined
	cluster: aws.ecs.Cluster
	/** The functions, when the API runs as them. */
	functions: readonly ApiFunction[]
	image: string
	name: (suffix: string) => string
	opts: {
		provider: aws.Provider
	}
	outputs: StageOutputs
	privateSubnetIds: pulumi.Output<string[]>
	project: string
	/** The stage's realtime API, when it has one: the API publishes to it. */
	realtime: pulumi.Output<RealtimePublishTarget | undefined>
	region: string
	/**
	 * Fargate; the host: ECS on EC2 in bridge mode, a dynamic port; or
	 * functions, only the migration a Fargate task.
	 */
	runtime: ServiceRuntime
	secrets: readonly EnvName[]
	securityGroup: aws.ec2.SecurityGroup
	/** The stage's SES identity, when the project sends email. */
	sesIdentity?: string
	shared: pulumi.Output<ReturnType<typeof sharedNames>>
	stage: Stage
	vpc: aws.ec2.Vpc
	/** The VPC Link's, when tasks answer the API. */
	vpcLinkGroup?: aws.ec2.SecurityGroup
	write: (key: string, value: pulumi.Input<string>, secure?: boolean) => void
	variables: readonly string[]
	written: Map<string, Written>
	zone?: pulumi.Output<aws.route53.GetZoneResult>
	zoneName?: string
}): pulumi.Output<string> {
	const { api, cluster, name, opts, project, region, stage } = context
	const host = context.runtime === 'host'
	const logs = new aws.cloudwatch.LogGroup(
		name('api'),
		{
			name: `/ecs/${name('api')}`,
			retentionInDays: forStage(api.logRetentionDays, stage),
		},
		opts,
	)
	const parameterArn = (key: string) =>
		pulumi.interpolate`arn:aws:ssm:${region}:${context.account}:parameter${parameterName(stage, project, key)}`
	const runtimeRoles = runtimeRoleNames(stage, project)
	// Every role a deploy role creates carries the stage's boundary, or IAM
	// refuses to create it.
	const permissionsBoundary = context.account.apply((account) =>
		permissionsBoundaryArn({
			account,
			project,
			stage,
		}),
	)
	const execution = new aws.iam.Role(
		runtimeRoles.apiExecution,
		{
			assumeRolePolicy: JSON.stringify(
				serviceTrustPolicy('ecs-tasks.amazonaws.com'),
			),
			name: runtimeRoles.apiExecution,
			permissionsBoundary,
		},
		opts,
	)

	new aws.iam.RolePolicy(
		runtimeRoles.apiExecution,
		{
			policy: pulumi
				.all([
					context.account,
					context.shared,
					logs.arn,
				])
				.apply(([account, shared, logArn]) =>
					JSON.stringify({
						Statement: [
							{
								Action: [
									'ecr:GetAuthorizationToken',
								],
								Effect: 'Allow',
								Resource: '*',
								Sid: 'Registry',
							},
							{
								Action: [
									'ecr:BatchCheckLayerAvailability',
									'ecr:BatchGetImage',
									'ecr:GetDownloadUrlForLayer',
								],
								Effect: 'Allow',
								Resource: `arn:aws:ecr:${region}:${account}:repository/${shared.imageRepository}`,
								Sid: 'Image',
							},
							{
								Action: [
									'logs:CreateLogStream',
									'logs:PutLogEvents',
								],
								Effect: 'Allow',
								Resource: `${logArn}:*`,
								Sid: 'Logs',
							},
							{
								Action: [
									'ssm:GetParameters',
								],
								Effect: 'Allow',
								Resource: `arn:aws:ssm:${region}:${account}:parameter/${stage}/${project}/*`,
								Sid: 'Parameters',
							},
							{
								// The host's secrets are the database's alone.
								Action: [
									'ssm:GetParameters',
								],
								Effect: 'Deny',
								Resource: `arn:aws:ssm:${region}:${account}:parameter/${stage}/${project}/host/*`,
								Sid: 'NoHostSecrets',
							},
							{
								Action: [
									'kms:Decrypt',
								],
								Condition: {
									StringEquals: {
										'kms:ViaService': `ssm.${region}.amazonaws.com`,
									},
								},
								Effect: 'Allow',
								Resource: `arn:aws:kms:${region}:${account}:key/*`,
								Sid: 'SecureParameters',
							},
						],
						Version: '2012-10-17',
					}),
				),
			role: execution.id,
		},
		opts,
	)

	const task = new aws.iam.Role(
		runtimeRoles.apiTask,
		{
			assumeRolePolicy: JSON.stringify(
				serviceTrustPolicy(
					context.runtime === 'serverless'
						? [
								'ecs-tasks.amazonaws.com',
								...WORKERS_TRUSTED_SERVICES,
							]
						: 'ecs-tasks.amazonaws.com',
				),
			),
			name: runtimeRoles.apiTask,
			permissionsBoundary,
		},
		opts,
	)

	// What the API's code reaches: the stage's bus, tables, buckets,
	// parameters and email — nothing of another stage.
	new aws.iam.RolePolicy(
		name('api-task'),
		{
			policy: pulumi
				.all([
					context.account,
					context.realtime,
				])
				.apply(([account, realtime]) =>
					JSON.stringify(
						applicationPolicy({
							account,
							project,
							realtime,
							region,
							sesIdentity: context.sesIdentity,
							stage,
							testInboxReader: true,
						}),
					),
				),
			role: task.id,
		},
		opts,
	)
	const keys = apiEnvironment({
		api,
		secrets: context.secrets,
		stage,
		variables: context.variables,
		written: [
			...context.written.keys(),
		],
	})
	const image = pulumi.interpolate`${context.account}.dkr.ecr.${region}.amazonaws.com/${context.shared.imageRepository}:${context.image}`
	// The migration goes to Postgres itself when the stage writes its
	// address apart from the pooler's (DATABASE_DIRECT_URL, on the host).
	const migrationKeys = context.written.has('DATABASE_DIRECT_URL')
		? [
				...keys.fromParameters,
				'DATABASE_DIRECT_URL',
			]
		: keys.fromParameters
	const container = (command?: string[], task: OneOffTask = {}) => {
		const parameterKeys =
			task.parameterKeys ?? (command ? migrationKeys : keys.fromParameters)

		return pulumi
			.all([
				image,
				logs.name,
				...parameterKeys.map(parameterArn),
			])
			.apply(([resolvedImage, logGroup, ...arns]) =>
				JSON.stringify([
					{
						command,
						// The ECS agent of a host names the region to its tasks only
						// from 1.104.0 on; the AWS clients refuse to start without it.
						environment: Object.entries({
							...keys.environment,
							AWS_REGION: region,
						}).map(([key, value]) => ({
							name: key,
							value,
						})),
						essential: true,
						// The service's container reports /health to ECS, which
						// marks the task in Cloud Map: a draining task answers 503
						// and stops receiving requests. The migration has none.
						...(command
							? {}
							: {
									healthCheck: {
										command: [
											'CMD-SHELL',
											`node -e "fetch('http://localhost:${api.port}${api.health}').then((response) => process.exit(response.ok ? 0 : 1), () => process.exit(1))"`,
										],
										interval: 10,
										retries: 3,
										startPeriod: 30,
										timeout: 5,
									},
									stopTimeout: stopTimeoutSeconds(api),
								}),
						image: resolvedImage,
						logConfiguration: {
							logDriver: 'awslogs',
							options: {
								'awslogs-group': logGroup,
								'awslogs-region': region,
								'awslogs-stream-prefix':
									task.logPrefix ?? (command ? 'migration' : 'api'),
							},
						},
						name: 'api',
						// On the host the container holds its own limits, and its
						// port is any free one ECS picks (bridge mode).
						...(host
							? {
									cpu: api.cpu,
									memory: api.memory,
								}
							: {}),
						portMappings: command
							? []
							: [
									{
										containerPort: api.port,
										...(host
											? {
													hostPort: 0,
												}
											: {}),
										protocol: 'tcp',
									},
								],
						secrets: parameterKeys.map((key, index) => ({
							name: key,
							valueFrom: arns[index],
						})),
					},
				]),
			)
	}
	const definition = (
		family: string,
		command?: string[],
		oneOffTask: OneOffTask = {},
	) =>
		new aws.ecs.TaskDefinition(
			family,
			{
				containerDefinitions: container(command, oneOffTask),
				...(host
					? {
							networkMode: 'bridge',
							requiresCompatibilities: [
								'EC2',
							],
						}
					: {
							cpu: String(api.cpu),
							memory: String(api.memory),
							networkMode: 'awsvpc',
							requiresCompatibilities: [
								'FARGATE',
							],
						}),
				executionRoleArn: execution.arn,
				family,
				runtimePlatform: {
					cpuArchitecture:
						context.architecture === 'arm64' ? 'ARM64' : 'X86_64',
					operatingSystemFamily: 'LINUX',
				},
				// A replaced revision stays registered, as `deploy-api`'s do: IAM
				// cannot scope ecs:DeregisterTaskDefinition to the stage.
				skipDestroy: true,
				taskRoleArn: (oneOffTask.role ?? task).arn,
			},
			opts,
		)

	// The fixed address, with no load balancer.
	const gateway = new aws.apigatewayv2.Api(
		name('api'),
		{
			name: name('api'),
			protocolType: 'HTTP',
		},
		opts,
	)

	apiAlarm({
		gateway,
		name,
		opts,
		topicArn: context.alarmsTopicArn,
	})

	if (context.runtime === 'serverless') {
		apiFunctionsStack({
			environment: pulumi.all({
				...keys.environment,
				...Object.fromEntries(
					keys.fromParameters.map((key) => [
						key,
						context.written.get(key)?.value ??
							aws.ssm.getParameterOutput(
								{
									name: parameterName(stage, project, key),
									withDecryption: true,
								},
								opts,
							).value,
					]),
				),
			}),
			functions: context.functions,
			gateway,
			logRetentionDays: forStage(api.logRetentionDays, stage),
			memory: api.memory,
			name,
			opts,
			privateSubnetIds: context.privateSubnetIds,
			project,
			role: task,
			securityGroup: context.securityGroup,
			stage,
		})
		context.outputs.apiFunctions = [
			...context.functions,
		]
	} else if (context.vpcLinkGroup) {
		const service = definition(name('api'))

		// Cloud Map: each task registers at start and leaves when it drains.
		const namespace = new aws.servicediscovery.PrivateDnsNamespace(
			name('namespace'),
			{
				name: `${stage}.${project}.internal`,
				vpc: context.vpc.id,
			},
			opts,
		)
		const discovery = new aws.servicediscovery.Service(
			name('api'),
			{
				dnsConfig: {
					dnsRecords: [
						{
							ttl: 10,
							type: 'SRV',
						},
					],
					namespaceId: namespace.id,
					routingPolicy: 'MULTIVALUE',
				},
				healthCheckCustomConfig: {
					failureThreshold: 1,
				},
				name: 'api',
			},
			opts,
		)
		const count = forStage(api.count, stage)
		const ecsService = new aws.ecs.Service(
			name('api'),
			{
				cluster: cluster.arn,
				// A new task passes its health check and registers before an old
				// one is drained: the address never changes and no request drops.
				deploymentCircuitBreaker: {
					enable: true,
					rollback: true,
				},
				deploymentMaximumPercent: 200,
				deploymentMinimumHealthyPercent: 100,
				desiredCount: count.minimum,
				name: name('api'),
				...(host
					? {
							launchType: 'EC2',
							// Bridge mode: Cloud Map's SRV record carries the host's
							// address and the container's dynamic port.
							serviceRegistries: {
								containerName: 'api',
								containerPort: api.port,
								registryArn: discovery.arn,
							},
						}
					: {
							launchType: 'FARGATE',
							networkConfiguration: {
								assignPublicIp: false,
								securityGroups: [
									context.securityGroup.id,
								],
								subnets: context.privateSubnetIds,
							},
							serviceRegistries: {
								port: api.port,
								registryArn: discovery.arn,
							},
						}),
				taskDefinition: service.arn,
			},
			{
				...opts,
				// deploy-api moves the service to a new revision; autoscaling owns the count.
				ignoreChanges: [
					'desiredCount',
					'taskDefinition',
				],
			},
		)

		if (!host && count.maximum > count.minimum) {
			const target = new aws.appautoscaling.Target(
				name('api'),
				{
					maxCapacity: count.maximum,
					minCapacity: count.minimum,
					resourceId: pulumi.interpolate`service/${cluster.name}/${ecsService.name}`,
					scalableDimension: 'ecs:service:DesiredCount',
					serviceNamespace: 'ecs',
				},
				opts,
			)

			new aws.appautoscaling.Policy(
				name('api'),
				{
					policyType: 'TargetTrackingScaling',
					resourceId: target.resourceId,
					scalableDimension: target.scalableDimension,
					serviceNamespace: target.serviceNamespace,
					targetTrackingScalingPolicyConfiguration: {
						predefinedMetricSpecification: {
							predefinedMetricType: 'ECSServiceAverageCPUUtilization',
						},
						targetValue: count.cpuTarget ?? 60,
					},
				},
				opts,
			)
		}

		// API Gateway HTTP API → VPC Link → Cloud Map: the fixed address.
		const link = new aws.apigatewayv2.VpcLink(
			name('api'),
			{
				name: name('api'),
				securityGroupIds: [
					context.vpcLinkGroup.id,
				],
				subnetIds: context.privateSubnetIds,
			},
			opts,
		)
		const integration = new aws.apigatewayv2.Integration(
			name('api'),
			{
				apiId: gateway.id,
				connectionId: link.id,
				connectionType: 'VPC_LINK',
				integrationMethod: 'ANY',
				integrationType: 'HTTP_PROXY',
				integrationUri: discovery.arn,
				payloadFormatVersion: '1.0',
			},
			opts,
		)

		new aws.apigatewayv2.Route(
			name('api'),
			{
				apiId: gateway.id,
				routeKey: '$default',
				target: pulumi.interpolate`integrations/${integration.id}`,
			},
			opts,
		)

		context.outputs.apiService = ecsService.name
		context.outputs.apiTaskFamily = service.family
	}

	const migration = definition(name('migration'), [
		'sh',
		'-c',
		typeof api.migrate === 'string' ? api.migrate : api.migrate.postgres,
	])

	if (api.seed) {
		context.outputs.seedTaskFamily = definition(
			name('seed'),
			[
				'sh',
				'-c',
				api.seed,
			],
			{
				logPrefix: 'seed',
			},
		).family
	}

	const tablesMigration = dynamodbMigration({
		api,
	})

	if (tablesMigration) {
		const roleName = dynamodbMigrationRoleName(stage, project)
		const role = new aws.iam.Role(
			roleName,
			{
				assumeRolePolicy: JSON.stringify(
					serviceTrustPolicy('ecs-tasks.amazonaws.com'),
				),
				name: roleName,
				permissionsBoundary,
			},
			opts,
		)

		new aws.iam.RolePolicy(
			roleName,
			{
				policy: context.account.apply((account) =>
					JSON.stringify(
						dynamodbMigrationPolicy({
							account,
							project,
							region,
							stage,
							tables: tablesMigration.tables,
						}),
					),
				),
				role: role.id,
			},
			opts,
		)
		context.outputs.dynamodbMigrationTaskFamily = definition(
			name('migration-dynamodb'),
			[
				'sh',
				'-c',
				tablesMigration.command,
			],
			{
				logPrefix: 'migration-dynamodb',
				parameterKeys: [],
				role,
			},
		).family
	}

	const gatewayStage = new aws.apigatewayv2.Stage(
		name('api'),
		{
			apiId: gateway.id,
			autoDeploy: true,
			name: '$default',
		},
		opts,
	)

	context.outputs.apiRuntime = context.runtime
	context.outputs.cluster = cluster.name
	context.outputs.migrationTaskFamily = migration.family
	context.outputs.serviceSecurityGroup = context.securityGroup.id

	let url: pulumi.Output<string> = gateway.apiEndpoint

	if (context.zone && context.zoneName) {
		const host = hostName(stage, api.subdomain, context.zoneName)
		const validated = context.certificate('api', host, opts.provider)
		const domain = new aws.apigatewayv2.DomainName(
			name('api'),
			{
				domainName: host,
				domainNameConfiguration: {
					certificateArn: validated?.certificateArn ?? '',
					endpointType: 'REGIONAL',
					securityPolicy: 'TLS_1_2',
				},
			},
			opts,
		)

		new aws.apigatewayv2.ApiMapping(
			name('api'),
			{
				apiId: gateway.id,
				domainName: domain.domainName,
				stage: gatewayStage.id,
			},
			opts,
		)
		new aws.route53.Record(
			name('api'),
			{
				aliases: [
					{
						evaluateTargetHealth: false,
						name: domain.domainNameConfiguration.targetDomainName,
						zoneId: domain.domainNameConfiguration.hostedZoneId,
					},
				],
				name: host,
				type: 'A',
				zoneId: context.zone.zoneId,
			},
			opts,
		)
		url = pulumi.output(`https://${host}`)
	}

	context.write('API_URL', url)

	return url
}
