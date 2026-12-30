/** Cloudflare Pages runs this file of a project's folder for every request. */
export const STORAGE_WORKER_FILE = '_worker.js'

/** What a visitor gets of S3's answer: never the metadata, which has the file's original name. */
const KEPT_HEADERS = [
	'accept-ranges',
	'cache-control',
	'content-length',
	'content-range',
	'content-type',
	'etag',
	'last-modified',
]
/** What S3 is told of the visitor's request. */
const SENT_HEADERS = [
	'if-modified-since',
	'if-none-match',
	'range',
]

/**
 * The storage's public host on Cloudflare: it answers the public objects of
 * the stage's bucket, by their key, and 404 for everything else.
 */
export function storageWorker(options: {
	bucket: string
	publicPaths: readonly string[]
	region: string
}): string {
	const patterns = options.publicPaths.map((path) => {
		const [root = '', , slug = ''] = path.split('/')

		return `^/${root}/[^/]+/${slug}/.+$`
	})

	return `const ORIGIN = ${JSON.stringify(`https://${options.bucket}.s3.${options.region}.amazonaws.com`)}
const PUBLIC = ${JSON.stringify(patterns)}.map((pattern) => new RegExp(pattern))
const KEPT = ${JSON.stringify(KEPT_HEADERS)}
const SENT = ${JSON.stringify(SENT_HEADERS)}

const refuse = (status, headers) =>
	new Response(null, { headers: { 'cache-control': 'no-store', ...headers }, status })

export default {
	async fetch(request) {
		if (request.method !== 'GET' && request.method !== 'HEAD') {
			return refuse(405, { allow: 'GET, HEAD' })
		}

		const { pathname } = new URL(request.url)

		if (!PUBLIC.some((pattern) => pattern.test(pathname))) {
			return refuse(404)
		}

		const copy = (from, names) =>
			new Headers(
				names.filter((name) => from.has(name)).map((name) => [name, from.get(name)]),
			)
		const answer = await fetch(ORIGIN + pathname, {
			headers: copy(request.headers, SENT),
			method: request.method,
		})

		// Without the right to list, S3 says 403 of an object that is not there.
		if (answer.status === 403 || answer.status === 404) {
			return refuse(404)
		}

		const headers = copy(answer.headers, KEPT)

		headers.set('access-control-allow-origin', '*')
		headers.set('content-security-policy', "default-src 'none'; sandbox")
		headers.set('x-content-type-options', 'nosniff')

		return new Response(answer.body, { headers, status: answer.status })
	},
}
`
}
