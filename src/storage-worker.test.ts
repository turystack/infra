import { afterEach, describe, expect, it, vi } from 'vitest'

import { storageWorker } from './storage-worker.js'

type Worker = {
	fetch(request: Request): Promise<Response>
}

async function worker(): Promise<Worker> {
	const code = storageWorker({
		bucket: 'prd-acme-storage-abcdef',
		publicPaths: [
			'users/*/user-avatar/*',
		],
		region: 'us-east-1',
	})
	const loaded = (await import(
		`data:text/javascript,${encodeURIComponent(code)}`
	)) as {
		default: Worker
	}

	return loaded.default
}

function answering(answer: Response) {
	const s3 = vi.fn(async (_url: string, _init: RequestInit) => answer)

	vi.stubGlobal('fetch', s3)

	return s3
}

const AVATAR = 'https://static.acme.com/users/usr_1/user-avatar/usr_1/a.png'

describe('storageWorker', () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it('answers a public object without the metadata S3 keeps of it', async () => {
		const s3 = answering(
			new Response('image', {
				headers: {
					'cache-control': 'public, max-age=31536000',
					'content-type': 'image/png',
					'x-amz-meta-original-filename': 'my-face.png',
				},
			}),
		)
		const answer = await (await worker()).fetch(new Request(AVATAR))

		expect(s3.mock.calls[0]?.[0]).toBe(
			'https://prd-acme-storage-abcdef.s3.us-east-1.amazonaws.com/users/usr_1/user-avatar/usr_1/a.png',
		)
		expect(answer.status).toBe(200)
		expect(await answer.text()).toBe('image')
		expect(answer.headers.get('content-type')).toBe('image/png')
		expect(answer.headers.get('cache-control')).toBe('public, max-age=31536000')
		expect(answer.headers.has('x-amz-meta-original-filename')).toBe(false)
	})

	it.each([
		'https://static.acme.com/',
		'https://static.acme.com/temp/usr_1/user-avatar/a.png',
		'https://static.acme.com/organizations/org_1/inspection-photo/x/a.png',
		'https://static.acme.com/users/usr_1/user-avatar/../gear-photo/x/a.png',
	])('never asks S3 for %s', async (url) => {
		const s3 = answering(new Response('secret'))
		const answer = await (await worker()).fetch(new Request(url))

		expect(answer.status).toBe(404)
		expect(s3).not.toHaveBeenCalled()
	})

	it('says 404 of an object that is not there, uncached', async () => {
		answering(
			new Response('<Error/>', {
				status: 403,
			}),
		)

		const answer = await (await worker()).fetch(new Request(AVATAR))

		expect(answer.status).toBe(404)
		expect(answer.headers.get('cache-control')).toBe('no-store')
	})

	it('only reads', async () => {
		const s3 = answering(new Response())
		const answer = await (await worker()).fetch(
			new Request(AVATAR, {
				method: 'DELETE',
			}),
		)

		expect(answer.status).toBe(405)
		expect(s3).not.toHaveBeenCalled()
	})
})
