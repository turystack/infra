import * as pulumi from '@pulumi/pulumi'

/** One resource the program registered, as the mocks saw it. */
export type Registered = {
	inputs: Record<string, unknown>
	name: string
	provider?: string
	type: string
}

export const ACCOUNT = '123456789012'

/**
 * Pulumi's runtime mocks: no engine, no AWS. Each resource echoes its inputs
 * with the outputs the programs read; each invoke answers as AWS would.
 * Returns the list every registration is pushed to.
 */
export function mockPulumi(stack: string): Registered[] {
	const registered: Registered[] = []

	pulumi.runtime.setMocks(
		{
			call(args) {
				switch (args.token) {
					case 'aws:index/getCallerIdentity:getCallerIdentity':
						return {
							accountId: ACCOUNT,
							arn: `arn:aws:iam::${ACCOUNT}:user/person`,
							userId: 'person',
						}
					case 'aws:index/getAvailabilityZones:getAvailabilityZones':
						return {
							names: [
								'us-east-1a',
								'us-east-1b',
								'us-east-1c',
							],
						}
					case 'aws:route53/getZone:getZone':
						return {
							name: args.inputs.name,
							zoneId: 'Z0123456789',
						}
					case 'aws:ssm/getParameter:getParameter':
						return {
							name: args.inputs.name,
							value: `value-of-${args.inputs.name}`,
						}
					default:
						return args.inputs
				}
			},
			newResource(args) {
				registered.push({
					inputs: args.inputs as Record<string, unknown>,
					name: args.name,
					provider: args.provider,
					type: args.type,
				})

				const arn = `arn:aws:mock:us-east-1:${ACCOUNT}:${args.type}/${args.name}`
				const extras: Record<string, unknown> = {
					arn,
				}

				switch (args.type) {
					case 'aws:s3/bucket:Bucket':
						extras.bucketRegionalDomainName = `${args.inputs.bucket}.s3.us-east-1.amazonaws.com`
						extras.arn = `arn:aws:s3:::${args.inputs.bucket}`
						break
					case 'aws:cloudfront/distribution:Distribution':
						extras.domainName = `${args.name}.cloudfront.net`
						extras.hostedZoneId = 'Z2FDTNDATAQYW2'
						break
					case 'cloudflare:index/pagesProject:PagesProject':
						extras.subdomain = `${args.inputs.name}.pages.dev`
						break
					case 'aws:ec2/eip:Eip':
						extras.publicIp = `203.0.113.${registered.filter((entry) => entry.type === args.type).length}`
						break
					case 'aws:route53/zone:Zone':
						extras.zoneId = 'ZCREATED0123'
						extras.nameServers = [
							'ns-1.awsdns-01.org',
							'ns-2.awsdns-02.co.uk',
							'ns-3.awsdns-03.com',
							'ns-4.awsdns-04.net',
						]
						break
					case 'aws:ec2/networkInterface:NetworkInterface':
						extras.privateIp = '10.0.0.10'
						break
					case 'aws:rds/instance:Instance':
						extras.address = `${args.inputs.identifier}.rds.amazonaws.com`
						extras.port = 5432
						break
					case 'aws:elasticache/replicationGroup:ReplicationGroup':
						extras.primaryEndpointAddress = `${args.inputs.replicationGroupId}.cache.amazonaws.com`
						break
					case 'random:index/randomPassword:RandomPassword':
						extras.result = 'generated-password'
						break
					case 'aws:appsync/api:Api':
						extras.apiArn = `arn:aws:appsync:us-east-1:${ACCOUNT}:apis/realtimeid`
						extras.apiId = 'realtimeid'
						extras.dns = {
							HTTP: 'realtimeid.appsync-api.us-east-1.amazonaws.com',
							REALTIME:
								'realtimeid.appsync-realtime-api.us-east-1.amazonaws.com',
						}
						break
					case 'aws:apigatewayv2/api:Api':
						extras.apiEndpoint = `https://${args.name}.execute-api.us-east-1.amazonaws.com`
						break
					case 'aws:acm/certificate:Certificate':
						extras.domainValidationOptions = [
							{
								domainName: args.inputs.domainName,
								resourceRecordName: `_hash.${args.inputs.domainName}.`,
								resourceRecordType: 'CNAME',
								resourceRecordValue: '_value.acm-validations.aws.',
							},
						]
						break
					case 'aws:acm/certificateValidation:CertificateValidation':
						extras.certificateArn = args.inputs.certificateArn
						break
					case 'aws:apigatewayv2/domainName:DomainName':
						extras.domainNameConfiguration = {
							...(args.inputs.domainNameConfiguration as object),
							hostedZoneId: 'Z1UJRXOUMOOFQ8',
							targetDomainName: `d-mock.execute-api.us-east-1.amazonaws.com`,
						}
						break
					case 'aws:amplify/app:App':
						extras.defaultDomain = `${args.name}.amplifyapp.com`
						break
					case 'aws:ecr/repository:Repository':
						extras.repositoryUrl = `${ACCOUNT}.dkr.ecr.us-east-1.amazonaws.com/${args.inputs.name}`
						break
					case 'aws:route53/record:Record':
						extras.fqdn = args.inputs.name
						break
					case 'aws:iam/policy:Policy':
						extras.arn = `arn:aws:iam::${ACCOUNT}:policy/${args.inputs.name}`
						break
					case 'aws:sesv2/emailIdentity:EmailIdentity':
						extras.dkimSigningAttributes = {
							tokens: [
								'token-a',
								'token-b',
								'token-c',
							],
						}
						break
				}

				return {
					id: `${args.name}-id`,
					state: {
						...args.inputs,
						...extras,
					},
				}
			},
		},
		'acme',
		stack,
		false,
	)

	return registered
}

/** An output's value, once the mocks resolved it. */
export function resolvedValue<T>(
	output: pulumi.Input<T> | undefined,
): Promise<T> {
	return new Promise((resolve) => {
		pulumi.output(output as pulumi.Input<T>).apply((value) => {
			resolve(value as T)

			return value
		})
	})
}

/**
 * Waits until no resource registered for a while: resources created inside
 * an `apply` arrive after the program returned.
 */
export async function settle(registered: Registered[]): Promise<void> {
	let count = -1

	while (count !== registered.length) {
		count = registered.length
		await new Promise((resolve) => setTimeout(resolve, 20))
	}
}

/** The resources of one type. */
export function ofType(registered: Registered[], type: string): Registered[] {
	return registered.filter((entry) => entry.type === type)
}

/** What the program registered of a type, without the alarm notices' own. */
export function ofApps(registered: Registered[], type: string): Registered[] {
	return ofType(registered, type).filter(
		({ name }) => !name.endsWith('-acme-alarms'),
	)
}
