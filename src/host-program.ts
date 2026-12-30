import * as aws from '@pulumi/aws'
import * as pulumi from '@pulumi/pulumi'
import * as random from '@pulumi/random'
import type { Stage } from '@turystack/nestjs-config/env'

import {
	apiRuntime,
	databaseRuntime,
	forStage,
	HOST_BACKUP_MEMORY_MIB,
	type InfraDeclaration,
	PGBOUNCER_IMAGE,
	PGBOUNCER_MEMORY_MIB,
	PGBOUNCER_PORT,
	POSTGRES_PORT,
	type PostgresDeclaration,
} from './declaration.js'
import {
	backupCommand,
	CLOUDWATCH_AGENT_NAMESPACE,
	HOST_AMI_PARAMETER,
	HOST_BACKUP_SCHEDULE,
	HOST_DATA_MOUNT,
	HOST_DATABASE_NAMESPACE,
	HOST_POSTGRES_FOLDER,
	HOST_POSTGRES_USER,
	hostPostgresImageTag,
	hostUserData,
	POSTGRES_STOP_TIMEOUT_SECONDS,
	pgBackRestEnvironment,
	pgBouncerEnvironment,
	postgresCommand,
	postgresLayout,
	postgresSharedMemory,
} from './host-config.js'
import { parameterName, runtimeRoleNames, type sharedNames } from './names.js'
import {
	hostRolePolicy,
	hostSnapshotsPolicy,
	permissionsBoundaryArn,
	serviceTrustPolicy,
} from './policies.js'

/** The VPC's CIDR, as the stage program creates it. */
export const VPC_CIDR = '10.0.0.0/16'

/**
 * The port range ECS hands a bridge-mode container's dynamic host port from:
 * what the VPC Link's security group may reach on the host.
 */
export const DYNAMIC_PORTS = {
	from: 32768,
	to: 65535,
} as const

/** Seconds ECS waits for the backup container to stop before SIGKILL. */
export const BACKUP_STOP_TIMEOUT_SECONDS = 30

/** The tag Data Lifecycle Manager finds the host's data volume by. */
export const SNAPSHOT_TAG = 'turystack:snapshot'

/**
 * What an update of the running instance leaves alone. `sourceDestCheck`
 * is the interface's: the instance declares none, and the provider would
 * send its default, `true`, turning off the NAT of the private subnets.
 */
export const HOST_INSTANCE_IGNORED_CHANGES = [
	'ami',
	'sourceDestCheck',
	'userData',
	'userDataBase64',
]

/** What the host exports to the rest of the stage program. */
export type HostOutputs = {
	/** The host's fixed private address: PgBouncer's and Postgres's. */
	privateIp: pulumi.Output<string>
	/** The host's Elastic IP: an outbound address of the stage. */
	publicIp: pulumi.Output<string>
	/** The host's network interface: the NAT route's target. */
	networkInterfaceId: pulumi.Output<string>
}

/**
 * The stage's host (`network({ host })`): one t4g instance in the first
 * public subnet, from the newest ECS-optimized AL2023 arm64 AMI, behind a
 * network interface and an Elastic IP that outlive it — its private address
 * is PgBouncer's, its public one an `EGRESS_IPS` — with its data on a gp3
 * volume that outlives it too (encrypted, kept on removal, protected,
 * snapshotted daily by Data Lifecycle Manager). IMDSv2 only, no SSH: Session
 * Manager. Its alarms: disk, memory, CPU credits charged, and the status
 * checks, the system one recovering the instance and the instance one
 * rebooting it. With Postgres on the host, also the database (below).
 */
export function hostStack(context: {
	account: pulumi.Output<string>
	/** The stage's topic: every alarm of the host tells it. */
	alarmsTopicArn: pulumi.Output<string>
	cluster: aws.ecs.Cluster
	declaration: InfraDeclaration
	/** Who reaches PgBouncer: the API's and the workers' security groups. */
	databaseClients: aws.ec2.SecurityGroup[]
	/** The API's security group, when its migration runs on Fargate. */
	fargateMigration?: aws.ec2.SecurityGroup
	keep: pulumi.CustomResourceOptions
	name: (suffix: string) => string
	opts: {
		provider: aws.Provider
	}
	privateSubnetCidrs: string[]
	publicSubnet: aws.ec2.Subnet
	project: string
	region: string
	shared: pulumi.Output<ReturnType<typeof sharedNames>>
	stage: Stage
	vpc: aws.ec2.Vpc
	vpcLinkGroup?: aws.ec2.SecurityGroup
	write: (key: string, value: pulumi.Input<string>, secure?: boolean) => void
	bucketName: pulumi.Output<string>
}): HostOutputs {
	const { declaration, name, opts, project, region, stage } = context
	const host = declaration.network.host

	if (!host) {
		throw new Error(
			`${stage}: the stage runs something on the host and network({ host }) is missing`,
		)
	}

	const nat = forStage(declaration.network.natGateways, stage) === 'host'
	const apiOnHost = apiRuntime(declaration, stage) === 'host'
	const databaseOnHost = databaseRuntime(declaration, stage) === 'host'
	const ingress: aws.types.input.ec2.SecurityGroupIngress[] = []

	if (apiOnHost && context.vpcLinkGroup) {
		ingress.push({
			description: 'The API tasks, on their dynamic ports',
			fromPort: DYNAMIC_PORTS.from,
			protocol: 'tcp',
			securityGroups: [
				context.vpcLinkGroup.id,
			],
			toPort: DYNAMIC_PORTS.to,
		})
	}

	if (databaseOnHost && context.databaseClients.length > 0) {
		ingress.push({
			description: 'PgBouncer: the API and the workers',
			fromPort: PGBOUNCER_PORT,
			protocol: 'tcp',
			securityGroups: context.databaseClients.map((group) => group.id),
			toPort: PGBOUNCER_PORT,
		})
	}

	if (databaseOnHost && context.fargateMigration) {
		ingress.push({
			description: 'Postgres: the migration, run on Fargate',
			fromPort: POSTGRES_PORT,
			protocol: 'tcp',
			securityGroups: [
				context.fargateMigration.id,
			],
			toPort: POSTGRES_PORT,
		})
	}

	if (nat) {
		// The NAT: what the private subnets send to the internet passes the
		// host's interface, so its group lets them in — HTTP and HTTPS, as
		// the VPC user guide's NAT instance does. Nothing reaches Postgres.
		for (const port of [
			80,
			443,
		]) {
			ingress.push({
				cidrBlocks: context.privateSubnetCidrs,
				description: `NAT for the private subnets, port ${port}`,
				fromPort: port,
				protocol: 'tcp',
				toPort: port,
			})
		}
	}

	const group = new aws.ec2.SecurityGroup(
		name('host'),
		{
			description: 'The host: no inbound port but these, no SSH',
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
			name: name('host'),
			vpcId: context.vpc.id,
		},
		opts,
	)
	// The interface and the address outlive the instance: replacing it (a new
	// AMI) keeps PgBouncer's address and the stage's outbound IP.
	const networkInterface = new aws.ec2.NetworkInterface(
		name('host'),
		{
			description: `${stage} ${project} host`,
			securityGroups: [
				group.id,
			],
			// A NAT forwards what is neither from nor to itself.
			sourceDestCheck: !nat,
			subnetId: context.publicSubnet.id,
			tags: {
				Name: name('host'),
			},
		},
		opts,
	)
	const address = new aws.ec2.Eip(
		name('host'),
		{
			domain: 'vpc',
			tags: {
				Name: name('host'),
			},
		},
		opts,
	)

	new aws.ec2.EipAssociation(
		name('host'),
		{
			allocationId: address.id,
			networkInterfaceId: networkInterface.id,
		},
		opts,
	)

	const volume = new aws.ebs.Volume(
		name('host-data'),
		{
			availabilityZone: context.publicSubnet.availabilityZone,
			encrypted: true,
			size: forStage(host.dataVolumeGigabytes, stage),
			tags: {
				Name: name('host-data'),
				[SNAPSHOT_TAG]: name('host-data'),
			},
			type: 'gp3',
		},
		context.keep,
	)
	const permissionsBoundary = context.account.apply((account) =>
		permissionsBoundaryArn({
			account,
			project,
			stage,
		}),
	)
	const roles = runtimeRoleNames(stage, project)
	const role = new aws.iam.Role(
		roles.host,
		{
			assumeRolePolicy: JSON.stringify(serviceTrustPolicy('ec2.amazonaws.com')),
			name: roles.host,
			permissionsBoundary,
		},
		opts,
	)

	new aws.iam.RolePolicy(
		roles.host,
		{
			policy: context.account.apply((account) =>
				JSON.stringify(
					hostRolePolicy({
						account,
						project,
						region,
						stage,
					}),
				),
			),
			role: role.id,
		},
		opts,
	)

	const profile = new aws.iam.InstanceProfile(
		roles.host,
		{
			name: roles.host,
			role: role.name,
		},
		opts,
	)
	const image = aws.ssm.getParameterOutput(
		{
			name: HOST_AMI_PARAMETER,
		},
		opts,
	).value
	const instance = new aws.ec2.Instance(
		name('host'),
		{
			ami: image,
			creditSpecification: {
				cpuCredits: 'unlimited',
			},
			iamInstanceProfile: profile.name,
			instanceType: forStage(host.instanceType, stage),
			maintenanceOptions: {
				autoRecovery: 'default',
			},
			// IMDSv2 only; two hops so a host-mode container still reaches it.
			metadataOptions: {
				httpEndpoint: 'enabled',
				httpPutResponseHopLimit: 2,
				httpTokens: 'required',
			},
			primaryNetworkInterface: {
				networkInterfaceId: networkInterface.id,
			},
			rootBlockDevice: {
				encrypted: true,
				volumeSize: 30,
				volumeType: 'gp3',
			},
			// No `sourceDestCheck` here: the provider's `primary_network_interface`
			// conflicts with it (and with the subnet, security groups, private
			// IPs), and reads the interface's own setting back
			// (terraform-provider-aws, internal/service/ec2/ec2_instance.go).
			tags: {
				Name: name('host'),
			},
			userData: volume.id.apply((volumeId) =>
				hostUserData({
					cluster: name('cluster'),
					maintenanceWindow: host.maintenanceWindow,
					nat,
					project,
					region,
					stage,
					volumeId,
					vpcCidr: VPC_CIDR,
				}),
			),
		},
		{
			...opts,
			// The interface and the volume attach to one instance at a time.
			deleteBeforeReplace: true,
			// A newer AMI, or new user data, is taken by replacing the instance
			// on purpose (README, "The host"), never by a routine `up`: a
			// changed user data would stop and start the instance, and
			// cloud-init would not even run it again.
			ignoreChanges: HOST_INSTANCE_IGNORED_CHANGES,
		},
	)

	new aws.ec2.VolumeAttachment(
		name('host-data'),
		{
			deviceName: '/dev/sdf',
			instanceId: instance.id,
			stopInstanceBeforeDetaching: true,
			volumeId: volume.id,
		},
		opts,
	)

	hostSnapshots({
		...context,
		permissionsBoundary,
		retentionDays: declaration.database
			? forStage(declaration.database.backupRetentionDays, stage)
			: 7,
	})
	hostAlarms({
		instanceId: instance.id,
		name,
		opts,
		region,
		topicArn: context.alarmsTopicArn,
	})

	if (databaseOnHost && declaration.database) {
		hostDatabase({
			...context,
			database: declaration.database,
			permissionsBoundary,
			privateIp: networkInterface.privateIp,
		})
	}

	return {
		networkInterfaceId: networkInterface.id,
		privateIp: networkInterface.privateIp,
		publicIp: address.publicIp,
	}
}

/**
 * Data Lifecycle Manager: a snapshot of the data volume every day, kept as
 * many days as the database's backups. The second layer under pgBackRest:
 * fast to rebuild a host from, crash-consistent only.
 */
function hostSnapshots(context: {
	account: pulumi.Output<string>
	name: (suffix: string) => string
	opts: {
		provider: aws.Provider
	}
	permissionsBoundary: pulumi.Output<string>
	project: string
	region: string
	retentionDays: number
	stage: Stage
}): void {
	const { name, opts, project, region, stage } = context
	const roles = runtimeRoleNames(stage, project)
	const role = new aws.iam.Role(
		roles.hostSnapshots,
		{
			assumeRolePolicy: JSON.stringify(serviceTrustPolicy('dlm.amazonaws.com')),
			name: roles.hostSnapshots,
			permissionsBoundary: context.permissionsBoundary,
		},
		opts,
	)

	new aws.iam.RolePolicy(
		roles.hostSnapshots,
		{
			policy: context.account.apply((account) =>
				JSON.stringify(
					hostSnapshotsPolicy({
						account,
						project,
						region,
						stage,
					}),
				),
			),
			role: role.id,
		},
		opts,
	)
	new aws.dlm.LifecyclePolicy(
		name('host-data'),
		{
			// DLM takes letters, digits, spaces, `-` and `_` alone.
			description: `${stage} ${project} host data volume - daily`,
			executionRoleArn: role.arn,
			policyDetails: {
				resourceTypes: [
					'VOLUME',
				],
				schedules: [
					{
						copyTags: true,
						createRule: {
							interval: 24,
							intervalUnit: 'HOURS',
							times: '02:00',
						},
						name: 'daily',
						retainRule: {
							count: Math.max(1, context.retentionDays),
						},
					},
				],
				targetTags: {
					[SNAPSHOT_TAG]: name('host-data'),
				},
			},
			state: 'ENABLED',
		},
		opts,
	)
}

/** The host's alarms, each named `<stage>-<project>-host-…`. */
function hostAlarms(context: {
	instanceId: pulumi.Output<string>
	name: (suffix: string) => string
	opts: {
		provider: aws.Provider
	}
	region: string
	topicArn: pulumi.Output<string>
}): void {
	const { instanceId, name, opts, region, topicArn } = context
	const alarm = (
		suffix: string,
		args: Omit<aws.cloudwatch.MetricAlarmArgs, 'alarmActions' | 'name'>,
		/** What CloudWatch does to the instance itself. */
		action: 'reboot' | 'recover' | undefined = undefined,
	) =>
		new aws.cloudwatch.MetricAlarm(
			name(suffix),
			{
				...args,
				alarmActions: [
					...(action
						? [
								`arn:aws:automate:${region}:ec2:${action}`,
							]
						: []),
					topicArn,
				],
				name: name(suffix),
				okActions: [
					topicArn,
				],
			},
			opts,
		)

	// The system check fails with AWS's hardware: recover moves the instance,
	// keeping its id, addresses and volumes. Recover on 2 minutes and reboot
	// on 3, so the two never race (EC2 user guide, "Add stop, terminate,
	// reboot, or recover actions to an alarm").
	alarm(
		'host-system-status',
		{
			alarmDescription:
				'The host failed its system status check: recovering it',
			comparisonOperator: 'GreaterThanThreshold',
			dimensions: {
				InstanceId: instanceId,
			},
			evaluationPeriods: 2,
			metricName: 'StatusCheckFailed_System',
			namespace: 'AWS/EC2',
			period: 60,
			statistic: 'Minimum',
			threshold: 0,
			treatMissingData: 'missing',
		},
		'recover',
	)
	// The instance check fails with its own system (out of memory, a hung
	// kernel), which recovery does not cover: reboot.
	alarm(
		'host-instance-status',
		{
			alarmDescription:
				'The host failed its instance status check: rebooting it',
			comparisonOperator: 'GreaterThanThreshold',
			dimensions: {
				InstanceId: instanceId,
			},
			evaluationPeriods: 3,
			metricName: 'StatusCheckFailed_Instance',
			namespace: 'AWS/EC2',
			period: 60,
			statistic: 'Minimum',
			threshold: 0,
			treatMissingData: 'missing',
		},
		'reboot',
	)
	// T4g runs unlimited: CPU above the baseline is billed past the credits.
	alarm('host-cpu-credits', {
		alarmDescription:
			'The host spends CPU past its credits, billed per vCPU-hour: a larger instance, or RDS',
		comparisonOperator: 'GreaterThanThreshold',
		dimensions: {
			InstanceId: instanceId,
		},
		evaluationPeriods: 1,
		metricName: 'CPUSurplusCreditsCharged',
		namespace: 'AWS/EC2',
		period: 3600,
		statistic: 'Sum',
		threshold: 0,
	})
	alarm('host-memory', {
		alarmDescription: 'The host uses more than 90% of its memory',
		comparisonOperator: 'GreaterThanThreshold',
		dimensions: {
			InstanceId: instanceId,
		},
		evaluationPeriods: 3,
		metricName: 'mem_used_percent',
		namespace: CLOUDWATCH_AGENT_NAMESPACE,
		period: 300,
		statistic: 'Average',
		threshold: 90,
		treatMissingData: 'breaching',
	})

	for (const [suffix, path] of [
		[
			'host-disk-root',
			'/',
		],
		[
			'host-disk-data',
			HOST_DATA_MOUNT,
		],
	] as const) {
		alarm(suffix, {
			alarmDescription: `The host's ${path} disk is more than 80% full — WAL that cannot be archived fills it first`,
			comparisonOperator: 'GreaterThanThreshold',
			dimensions: {
				InstanceId: instanceId,
				path,
			},
			evaluationPeriods: 2,
			metricName: 'disk_used_percent',
			namespace: CLOUDWATCH_AGENT_NAMESPACE,
			period: 300,
			statistic: 'Maximum',
			threshold: 80,
			treatMissingData: 'breaching',
		})
	}
}

/**
 * Postgres on the host: the derived image of the declared major (official
 * `postgres` + pgBackRest) and the backup container beside it, in one ECS
 * service that never runs two copies (`maximumPercent` 100), and PgBouncer
 * in another — both on the host's network, so Postgres answers on 5432 of
 * the host, which only the host itself (and, for a Fargate migration, the
 * API's group) reaches, and PgBouncer on 6432 for the API and the workers.
 *
 * Writes `DATABASE_URL` (PgBouncer) and `DATABASE_DIRECT_URL` (Postgres,
 * for the migration). The backups go to the stage's own bucket: pgBackRest
 * with continuous WAL archiving (point-in-time recovery), the weekly
 * `pg_dump`, and the weekly restore test, each publishing the metric an
 * alarm reads.
 */
function hostDatabase(context: {
	account: pulumi.Output<string>
	alarmsTopicArn: pulumi.Output<string>
	bucketName: pulumi.Output<string>
	cluster: aws.ecs.Cluster
	database: PostgresDeclaration
	keep: pulumi.CustomResourceOptions
	name: (suffix: string) => string
	opts: {
		provider: aws.Provider
	}
	permissionsBoundary: pulumi.Output<string>
	privateIp: pulumi.Output<string>
	project: string
	region: string
	shared: pulumi.Output<ReturnType<typeof sharedNames>>
	stage: Stage
	write: (key: string, value: pulumi.Input<string>, secure?: boolean) => void
}): void {
	const { database, name, opts, project, region, stage } = context
	const retentionDays = Math.max(
		1,
		forStage(database.backupRetentionDays, stage),
	)
	const bucket = new aws.s3.Bucket(
		name('database-backup'),
		{
			bucket: context.bucketName,
		},
		context.keep,
	)

	new aws.s3.BucketPublicAccessBlock(
		name('database-backup'),
		{
			blockPublicAcls: true,
			blockPublicPolicy: true,
			bucket: bucket.id,
			ignorePublicAcls: true,
			restrictPublicBuckets: true,
		},
		opts,
	)
	new aws.s3.BucketServerSideEncryptionConfiguration(
		name('database-backup'),
		{
			bucket: bucket.id,
			rules: [
				{
					applyServerSideEncryptionByDefault: {
						sseAlgorithm: 'AES256',
					},
				},
			],
		},
		opts,
	)
	// Versioned: an object overwritten or deleted — by mistake, or by a role
	// that should not — stays as a noncurrent version for the retention.
	const versioning = new aws.s3.BucketVersioning(
		name('database-backup'),
		{
			bucket: bucket.id,
			versioningConfiguration: {
				status: 'Enabled',
			},
		},
		opts,
	)

	// pgBackRest expires its own backups; the weekly dumps expire here, kept
	// at least a week so one always exists; a version replaced or deleted
	// goes after the retention.
	new aws.s3.BucketLifecycleConfiguration(
		name('database-backup'),
		{
			bucket: bucket.id,
			rules: [
				{
					expiration: {
						days: Math.max(7, retentionDays),
					},
					filter: {
						prefix: 'dumps/',
					},
					id: 'dumps',
					status: 'Enabled',
				},
				{
					filter: {},
					id: 'noncurrent-versions',
					noncurrentVersionExpiration: {
						noncurrentDays: Math.max(7, retentionDays),
					},
					status: 'Enabled',
				},
			],
		},
		{
			...opts,
			dependsOn: [
				versioning,
			],
		},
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
	// Losing it makes every backup unreadable: protected, and kept in SSM.
	const cipher = new random.RandomPassword(
		name('database-backup-cipher'),
		{
			length: 64,
			special: false,
		},
		{
			protect: true,
		},
	)
	const passwordKey = 'host/postgres-password'
	const cipherKey = 'host/backup-cipher'

	context.write(passwordKey, password.result, true)
	context.write(cipherKey, cipher.result, true)

	const databaseName = project.replaceAll('-', '_')

	context.write(
		'DATABASE_URL',
		pulumi.interpolate`postgresql://${HOST_POSTGRES_USER}:${password.result}@${context.privateIp}:${PGBOUNCER_PORT}/${databaseName}`,
		true,
	)
	context.write(
		'DATABASE_DIRECT_URL',
		pulumi.interpolate`postgresql://${HOST_POSTGRES_USER}:${password.result}@${context.privateIp}:${POSTGRES_PORT}/${databaseName}`,
		true,
	)

	const logs = new aws.cloudwatch.LogGroup(
		name('database'),
		{
			name: `/ecs/${name('database')}`,
			retentionInDays: 30,
		},
		opts,
	)
	const roles = runtimeRoleNames(stage, project)
	const execution = new aws.iam.Role(
		roles.hostExecution,
		{
			assumeRolePolicy: JSON.stringify(
				serviceTrustPolicy('ecs-tasks.amazonaws.com'),
			),
			name: roles.hostExecution,
			permissionsBoundary: context.permissionsBoundary,
		},
		opts,
	)

	new aws.iam.RolePolicy(
		roles.hostExecution,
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
								Resource: [
									passwordKey,
									cipherKey,
								].map(
									(key) =>
										`arn:aws:ssm:${region}:${account}:parameter${parameterName(stage, project, key)}`,
								),
								Sid: 'Parameters',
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

	const layout = postgresLayout(database.engineVersion)
	const memory = forStage(database.memory, stage)
	const parameterArn = (key: string) =>
		pulumi.interpolate`arn:aws:ssm:${region}:${context.account}:parameter${parameterName(stage, project, key)}`
	const logging = (logGroup: string, prefix: string) => ({
		logDriver: 'awslogs',
		options: {
			'awslogs-group': logGroup,
			'awslogs-region': region,
			'awslogs-stream-prefix': prefix,
		},
	})
	const environment = (values: Record<string, string>) =>
		Object.entries(values)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, value]) => ({
				name: key,
				value,
			}))
	const image = pulumi.interpolate`${context.account}.dkr.ecr.${region}.amazonaws.com/${context.shared.imageRepository}:${hostPostgresImageTag(database.engineVersion)}`
	const databaseContainers = pulumi
		.all([
			image,
			logs.name,
			parameterArn(passwordKey),
			parameterArn(cipherKey),
			context.bucketName,
		])
		.apply(([resolvedImage, logGroup, passwordArn, cipherArn, bucketName]) => {
			const shared = {
				...pgBackRestEnvironment({
					bucket: bucketName,
					engineVersion: database.engineVersion,
					region,
					retentionDays,
				}),
				PGDATA: layout.data,
				POSTGRES_DB: databaseName,
				POSTGRES_USER: HOST_POSTGRES_USER,
			}
			const secrets = [
				{
					name: 'POSTGRES_PASSWORD',
					valueFrom: passwordArn,
				},
				{
					name: 'PGBACKREST_REPO1_CIPHER_PASS',
					valueFrom: cipherArn,
				},
			]
			const mountPoints = [
				{
					containerPath: layout.mount,
					sourceVolume: 'data',
				},
			]

			return JSON.stringify([
				{
					command: postgresCommand({
						engineVersion: database.engineVersion,
						memory,
					}),
					environment: environment(shared),
					essential: true,
					healthCheck: {
						command: [
							'CMD-SHELL',
							`pg_isready -h 127.0.0.1 -p ${POSTGRES_PORT} -U ${HOST_POSTGRES_USER}`,
						],
						interval: 10,
						retries: 6,
						startPeriod: 120,
						timeout: 5,
					},
					image: resolvedImage,
					// Parallel queries share memory through /dev/shm, 64 MiB by
					// default in a container.
					linuxParameters: {
						sharedMemorySize: postgresSharedMemory(memory),
					},
					logConfiguration: logging(logGroup, 'postgres'),
					memory,
					mountPoints,
					name: 'postgres',
					secrets,
					stopTimeout: POSTGRES_STOP_TIMEOUT_SECONDS,
				},
				{
					command: backupCommand({
						bucket: bucketName,
						engineVersion: database.engineVersion,
						project,
						region,
						stage,
					}),
					dependsOn: [
						{
							condition: 'HEALTHY',
							containerName: 'postgres',
						},
					],
					environment: environment(shared),
					// A backup that stops never stops Postgres: the container
					// restarts, and its missing metrics raise the alarms.
					essential: false,
					image: resolvedImage,
					// An init as PID 1 forwards ECS's SIGTERM to the script, which
					// stops its jobs at once; 30 s, not the agent's 120, before
					// SIGKILL — the backup stops before Postgres does, which
					// depends on it, so its delay is the database's downtime.
					linuxParameters: {
						initProcessEnabled: true,
					},
					logConfiguration: logging(logGroup, 'backup'),
					memory: HOST_BACKUP_MEMORY_MIB,
					mountPoints,
					name: 'backup',
					restartPolicy: {
						enabled: true,
						restartAttemptPeriod: 300,
					},
					secrets,
					stopTimeout: BACKUP_STOP_TIMEOUT_SECONDS,
					user: 'postgres',
				},
			])
		})
	const databaseTask = new aws.ecs.TaskDefinition(
		name('database'),
		{
			containerDefinitions: databaseContainers,
			executionRoleArn: execution.arn,
			family: name('database'),
			networkMode: 'host',
			requiresCompatibilities: [
				'EC2',
			],
			runtimePlatform: {
				cpuArchitecture: 'ARM64',
				operatingSystemFamily: 'LINUX',
			},
			skipDestroy: true,
			volumes: [
				{
					hostPath: HOST_POSTGRES_FOLDER,
					name: 'data',
				},
			],
		},
		opts,
	)
	const pgbouncerTask = new aws.ecs.TaskDefinition(
		name('pgbouncer'),
		{
			containerDefinitions: pulumi
				.all([
					logs.name,
					parameterArn(passwordKey),
				])
				.apply(([logGroup, passwordArn]) =>
					JSON.stringify([
						{
							environment: environment(pgBouncerEnvironment(databaseName)),
							essential: true,
							image: PGBOUNCER_IMAGE,
							logConfiguration: logging(logGroup, 'pgbouncer'),
							memory: PGBOUNCER_MEMORY_MIB,
							name: 'pgbouncer',
							secrets: [
								{
									name: 'DB_PASSWORD',
									valueFrom: passwordArn,
								},
							],
						},
					]),
				),
			executionRoleArn: execution.arn,
			family: name('pgbouncer'),
			networkMode: 'host',
			requiresCompatibilities: [
				'EC2',
			],
			runtimePlatform: {
				cpuArchitecture: 'ARM64',
				operatingSystemFamily: 'LINUX',
			},
			skipDestroy: true,
		},
		opts,
	)

	// One copy at a time: two Postgres on one data folder corrupt it, and
	// two PgBouncer cannot share 6432. A change stops the old task first.
	for (const [suffix, task] of [
		[
			'database',
			databaseTask,
		],
		[
			'pgbouncer',
			pgbouncerTask,
		],
	] as const) {
		new aws.ecs.Service(
			name(suffix),
			{
				cluster: context.cluster.arn,
				deploymentCircuitBreaker: {
					enable: true,
					rollback: true,
				},
				deploymentMaximumPercent: 100,
				deploymentMinimumHealthyPercent: 0,
				desiredCount: 1,
				launchType: 'EC2',
				name: name(suffix),
				taskDefinition: task.arn,
			},
			opts,
		)
	}

	databaseAlarms({
		name,
		opts,
		project,
		stage,
		topicArn: context.alarmsTopicArn,
	})
}

/** The alarms on what the backup container publishes. */
function databaseAlarms(context: {
	name: (suffix: string) => string
	opts: {
		provider: aws.Provider
	}
	project: string
	stage: Stage
	topicArn: pulumi.Output<string>
}): void {
	const { name, opts, project, stage, topicArn } = context
	const dimensions = {
		Project: project,
		Stage: stage,
	}
	const alarm = (
		suffix: string,
		args: Omit<
			aws.cloudwatch.MetricAlarmArgs,
			'dimensions' | 'name' | 'namespace'
		>,
	) =>
		new aws.cloudwatch.MetricAlarm(
			name(suffix),
			{
				...args,
				alarmActions: [
					topicArn,
				],
				dimensions,
				name: name(suffix),
				namespace: HOST_DATABASE_NAMESPACE,
				okActions: [
					topicArn,
				],
			},
			opts,
		)
	// The daily outcomes: a 0 is a failure. No datapoint yet — before the
	// first backup, the first restore test, the stanza — is no failure:
	// a backup container that went silent raises `database-archive`, whose
	// heartbeat comes every five minutes.
	const daily = (suffix: string, metricName: string, description: string) =>
		alarm(suffix, {
			alarmDescription: description,
			comparisonOperator: 'LessThanThreshold',
			evaluationPeriods: 1,
			metricName,
			period: 86_400,
			statistic: 'Minimum',
			threshold: 1,
			treatMissingData: 'notBreaching',
		})

	daily(
		'database-backup',
		'BackupSucceeded',
		"pgBackRest's daily backup failed",
	)
	daily(
		'database-restore-test',
		'RestoreTestSucceeded',
		`The weekly restore test failed, or has not passed in ${HOST_BACKUP_SCHEDULE.restoreTestValidDays} days`,
	)
	daily(
		'database-stanza',
		'StanzaReady',
		"pgBackRest's stanza cannot be created: no WAL is archived until it is",
	)
	alarm('database-archive', {
		alarmDescription:
			'Postgres fails to archive WAL to the bucket, or the backup container stopped reporting: point-in-time recovery stops, and the WAL fills the disk',
		comparisonOperator: 'GreaterThanOrEqualToThreshold',
		evaluationPeriods: 3,
		metricName: 'ArchiveFailing',
		period: 300,
		statistic: 'Maximum',
		threshold: 1,
		// The heartbeat: silence is the backup container down.
		treatMissingData: 'breaching',
	})
}
