import * as aws from '@pulumi/aws'
import * as pulumi from '@pulumi/pulumi'

import type { StorageDeclaration } from './declaration.js'

/** CloudFront's managed policy that keeps the `Cache-Control` of each object. */
const USE_ORIGIN_CACHE_CONTROL_POLICY = '83da9c7e-98b4-4e11-a168-04f0df8e2c65'

/** Days an upload nobody confirmed stays under `temp/`. */
const UNCONFIRMED_UPLOAD_DAYS = 2

/**
 * The stage's one bucket of files. The clients send to it and read what is
 * private from it with an address the API signs; what the API's catalogue
 * calls public — and nothing else — answers at the storage's own host.
 */
export function storageProgram(options: {
	bucketName: pulumi.Input<string>
	/** The validated certificate of the host, for CloudFront. */
	certificate: () => aws.acm.CertificateValidation | undefined
	host: string | undefined
	name: string
	opts: {
		provider: aws.Provider
	}
	/** The addresses the browser clients send files from. */
	origins: pulumi.Input<string>[]
	/** The Cloudflare Pages project of the host, when it is served there. */
	pages: () =>
		| {
				address: pulumi.Output<string>
				project: pulumi.Output<string>
		  }
		| undefined
	storage: StorageDeclaration
	zoneId: pulumi.Input<string> | undefined
}): {
	bucket: pulumi.Output<string>
	pagesProject?: pulumi.Output<string>
	url: pulumi.Output<string>
} {
	const { host, name, opts, storage, zoneId } = options
	const cloudflare = storage.hosting === 'cloudflare'
	const bucket = new aws.s3.Bucket(
		name,
		{
			bucket: options.bucketName,
		},
		{
			// People's files: never replaced by accident, kept on removal.
			...opts,
			protect: true,
			retainOnDelete: true,
		},
	)
	// An ACL never opens an object. On Cloudflare the bucket's own policy does,
	// for the public contexts alone.
	const access = new aws.s3.BucketPublicAccessBlock(
		name,
		{
			blockPublicAcls: true,
			blockPublicPolicy: !cloudflare,
			bucket: bucket.id,
			ignorePublicAcls: true,
			restrictPublicBuckets: !cloudflare,
		},
		opts,
	)

	new aws.s3.BucketCorsConfiguration(
		name,
		{
			bucket: bucket.id,
			corsRules: [
				{
					allowedHeaders: [
						'*',
					],
					allowedMethods: [
						'GET',
						'HEAD',
						'POST',
						'PUT',
					],
					allowedOrigins: options.origins,
					exposeHeaders: [
						'ETag',
					],
					maxAgeSeconds: 3600,
				},
			],
		},
		opts,
	)
	new aws.s3.BucketLifecycleConfiguration(
		name,
		{
			bucket: bucket.id,
			rules: [
				{
					abortIncompleteMultipartUpload: {
						daysAfterInitiation: UNCONFIRMED_UPLOAD_DAYS,
					},
					expiration: {
						days: UNCONFIRMED_UPLOAD_DAYS,
					},
					filter: {
						prefix: 'temp/',
					},
					id: 'unconfirmed-uploads',
					status: 'Enabled',
				},
			],
		},
		opts,
	)

	const publicPaths = storage.publicPaths ?? []
	/** The public contexts' objects, to whom the hosting reads them as. */
	const openTo = (reader: pulumi.Input<object>) =>
		publicPaths.length > 0 &&
		new aws.s3.BucketPolicy(
			name,
			{
				bucket: bucket.id,
				policy: pulumi
					.all([
						bucket.arn,
						reader,
					])
					.apply(([bucketArn, readBy]) =>
						JSON.stringify({
							Statement: [
								{
									Action: 's3:GetObject',
									Effect: 'Allow',
									Resource: publicPaths.map((path) => `${bucketArn}/${path}`),
									Sid: 'PublicContexts',
									...readBy,
								},
							],
							Version: '2012-10-17',
						}),
					),
			},
			{
				...opts,
				dependsOn: [
					access,
				],
			},
		)
	const record = (target: {
		aliases?: aws.types.input.route53.RecordAlias[]
		records?: pulumi.Input<string>[]
		ttl?: number
		type: 'A' | 'CNAME'
	}) => {
		if (!host || !zoneId) {
			return
		}

		new aws.route53.Record(
			name,
			{
				...target,
				name: host,
				zoneId,
			},
			{
				...opts,
				deleteBeforeReplace: true,
			},
		)
	}

	if (cloudflare) {
		const pages = options.pages()

		if (!pages) {
			throw new Error('storage: no Cloudflare account to serve it from')
		}

		openTo({
			Principal: '*',
		})
		record({
			records: [
				pages.address,
			],
			ttl: 60,
			type: 'CNAME',
		})

		return {
			bucket: bucket.bucket,
			pagesProject: pages.project,
			url: pulumi.interpolate`https://${host ?? pages.address}`,
		}
	}

	const originAccess = new aws.cloudfront.OriginAccessControl(
		name,
		{
			name,
			originAccessControlOriginType: 's3',
			signingBehavior: 'always',
			signingProtocol: 'sigv4',
		},
		opts,
	)
	const validated = host ? options.certificate() : undefined
	const distribution = new aws.cloudfront.Distribution(
		name,
		{
			aliases: host
				? [
						host,
					]
				: [],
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
				targetOriginId: 'storage',
				viewerProtocolPolicy: 'redirect-to-https',
			},
			enabled: true,
			origins: [
				{
					domainName: bucket.bucketRegionalDomainName,
					originAccessControlId: originAccess.id,
					originId: 'storage',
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

	openTo(
		distribution.arn.apply((distributionArn) => ({
			Condition: {
				StringEquals: {
					'AWS:SourceArn': distributionArn,
				},
			},
			Principal: {
				Service: 'cloudfront.amazonaws.com',
			},
		})),
	)
	record({
		aliases: [
			{
				evaluateTargetHealth: false,
				name: distribution.domainName,
				zoneId: distribution.hostedZoneId,
			},
		],
		type: 'A',
	})

	return {
		bucket: bucket.bucket,
		url: pulumi.interpolate`https://${host ?? distribution.domainName}`,
	}
}
