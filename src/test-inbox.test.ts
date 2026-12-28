import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
	indexTestInboxReceipt,
	TEST_INBOX_SENDER_DOMAIN_VARIABLE,
	type TestInboxCopy,
	type TestInboxReceipt,
	testInboxIndexerSource,
} from './test-inbox.js'

const SENDER = 'dev.acme.com'

/** One message SES received, as its Lambda event says: signed, from, and verdicts. */
function received(options: {
	dkim?: string
	dmarc?: string
	from?: string[]
	messageId?: string
}): TestInboxReceipt['Records'][number] {
	return {
		ses: {
			mail: {
				commonHeaders: {
					from: options.from ?? [
						'Acme <no-reply@dev.acme.com>',
					],
				},
				messageId:
					options.messageId ?? 'o3vrnil0e2ic28trm7dfhrc2v0clambda4nbp0g1',
				timestamp: '2026-11-23T12:00:00.000Z',
			},
			receipt: {
				dkimVerdict: {
					status: options.dkim ?? 'PASS',
				},
				dmarcVerdict: {
					status: options.dmarc ?? 'GRAY',
				},
				recipients: [
					'E2E+dev-e2e-202611231200-1a2b3c4d-member@e2e.dev.acme.com',
					'e2e+dev-e2e-202611231200-1a2b3c4d-invitee@e2e.dev.acme.com',
				],
			},
		},
	}
}

const RECEIPT: TestInboxReceipt = {
	Records: [
		received({}),
	],
}

/**
 * What a stranger can send to the test domain, each refused: the stage's
 * From unsigned or failing, another domain signed and passing, a lookalike
 * or a subdomain of the stage's, two From addresses, none.
 */
const FORGED: TestInboxReceipt['Records'] = [
	received({
		dkim: 'FAIL',
		dmarc: 'FAIL',
		messageId: 'unsigned-stage-from',
	}),
	received({
		dkim: 'GRAY',
		dmarc: 'GRAY',
		messageId: 'signed-by-another-domain',
	}),
	received({
		dkim: 'PROCESSING_FAILED',
		dmarc: 'PROCESSING_FAILED',
		messageId: 'unverifiable',
	}),
	received({
		from: [
			'Attacker <someone@attacker.example>',
		],
		messageId: 'foreign-from-passing',
	}),
	received({
		from: [
			'no-reply@dev.acme.com.attacker.example',
		],
		messageId: 'lookalike',
	}),
	received({
		from: [
			'no-reply@mail.dev.acme.com',
		],
		messageId: 'subdomain',
	}),
	received({
		from: [
			'no-reply@dev.acme.com',
			'someone@attacker.example',
		],
		messageId: 'two-from',
	}),
	received({
		from: [],
		messageId: 'no-from',
	}),
	received({
		from: [
			'"no-reply@dev.acme.com" <someone@attacker.example>',
		],
		messageId: 'display-name-spoof',
	}),
]

/** The key `@turystack/nestjs-testing` lists an address by — the one spelling both share. */
const LIBRARY_KEY =
	'inbox/e2e+dev-e2e-202611231200-1a2b3c4d-member@e2e.dev.acme.com/2026-11-23T12:00:00.000Z-o3vrnil0e2ic28trm7dfhrc2v0clambda4nbp0g1.eml'

describe('the test inbox indexer', () => {
	it('files a received message under each recipient, lowercase, by when it arrived', async () => {
		const copies: TestInboxCopy[] = []

		await expect(
			indexTestInboxReceipt(
				RECEIPT,
				'dev-acme-test-inbox-a1b2c3',
				SENDER,
				async (input) => {
					copies.push(input)
				},
			),
		).resolves.toBe(2)
		expect(copies).toEqual([
			{
				Bucket: 'dev-acme-test-inbox-a1b2c3',
				CopySource:
					'dev-acme-test-inbox-a1b2c3/raw/o3vrnil0e2ic28trm7dfhrc2v0clambda4nbp0g1',
				Key: LIBRARY_KEY,
			},
			expect.objectContaining({
				Key: expect.stringMatching(
					/^inbox\/e2e\+dev-[^/]+-invitee@e2e\.dev\.acme\.com\//u,
				),
			}),
		])
	})

	it("files only what the stage's own identity sent and SES authenticated: DMARC or a DKIM signature of the From domain", async () => {
		const filed = async (
			records: TestInboxReceipt['Records'],
			sender = SENDER,
		) => {
			const keys: string[] = []

			await indexTestInboxReceipt(
				{
					Records: records,
				},
				'dev-acme-test-inbox-a1b2c3',
				sender,
				async (input) => {
					keys.push(input.Key.split('/').at(-1) ?? '')
				},
			)

			return [
				...new Set(keys),
			]
		}

		expect(
			await filed([
				received({
					dkim: 'PASS',
					dmarc: 'GRAY',
					messageId: 'dkim-pass',
				}),
				received({
					dkim: 'GRAY',
					dmarc: 'PASS',
					messageId: 'dmarc-pass',
				}),
				received({
					from: [
						'NO-REPLY@Dev.Acme.com',
					],
					messageId: 'bare-address-any-case',
				}),
				...FORGED,
			]),
		).toEqual([
			'2026-11-23T12:00:00.000Z-dkim-pass.eml',
			'2026-11-23T12:00:00.000Z-dmarc-pass.eml',
			'2026-11-23T12:00:00.000Z-bare-address-any-case.eml',
		])
		// A message SES parsed no headers of, or gave no verdict on, files nothing.
		const [{ ses }] = RECEIPT.Records

		expect(
			await filed([
				{
					ses: {
						...ses,
						mail: {
							messageId: 'no-headers',
							timestamp: ses.mail.timestamp,
						},
					},
				},
				{
					ses: {
						...ses,
						receipt: {
							recipients: ses.receipt.recipients,
						},
					},
				},
			]),
		).toEqual([])
		// Another stage's mail, and an indexer told no identity, file nothing.
		expect(await filed(RECEIPT.Records, 'stg.acme.com')).toEqual([])
		expect(await filed(RECEIPT.Records, '')).toEqual([])
	})

	it('ships as a module Lambda runs: the same function over the SDK it imports', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'indexer-'))
		const sent: unknown[] = []

		try {
			// The SDK the runtime provides, replaced by one that records the copies.
			const source = testInboxIndexerSource().replace(
				"import { CopyObjectCommand, S3Client } from '@aws-sdk/client-s3'",
				[
					'class CopyObjectCommand { constructor(input) { this.input = input } }',
					'class S3Client { send(command) { globalThis.__sent.push(command.input) } }',
				].join('\n'),
			)
			const file = path.join(directory, 'index.mjs')

			expect(source).not.toContain('@aws-sdk/client-s3')
			await writeFile(file, source)
			Object.assign(globalThis, {
				__sent: sent,
			})
			process.env.TEST_INBOX_BUCKET = 'dev-acme-test-inbox-a1b2c3'
			process.env[TEST_INBOX_SENDER_DOMAIN_VARIABLE] = SENDER

			const indexer = (await import(pathToFileURL(file).href)) as {
				handler: (receipt: TestInboxReceipt) => Promise<number>
			}

			await expect(indexer.handler(RECEIPT)).resolves.toBe(2)
			expect(sent[0]).toMatchObject({
				Key: LIBRARY_KEY,
			})
			// The shipped code refuses every forged message too.
			await expect(
				indexer.handler({
					Records: FORGED,
				}),
			).resolves.toBe(0)
			expect(sent).toHaveLength(2)
		} finally {
			delete process.env.TEST_INBOX_BUCKET
			delete process.env[TEST_INBOX_SENDER_DOMAIN_VARIABLE]
			await rm(directory, {
				force: true,
				recursive: true,
			})
		}
	})
})
