/**
 * The stage's test inbox, as the infra receives into it: SES's receipt rule
 * writes each message raw under `raw/<message id>`, then calls the indexer,
 * which copies it to `inbox/<recipient>/<received at>-<message id>.eml` —
 * the key `@turystack/nestjs-testing` (`testInboxKey`) lists an address's
 * messages by. The S3 action alone keys by message id, so finding one
 * address's mail would mean opening every message.
 */

/** Where SES writes what it receives, by message id. */
export const TEST_INBOX_RAW_PREFIX = 'raw/'

/** Where the indexer files it, by address. */
export const TEST_INBOX_PREFIX = 'inbox/'

/** What the indexer is handed: the part of SES's Lambda event it reads. */
export type TestInboxReceipt = {
	Records: {
		ses: {
			mail: {
				commonHeaders?: {
					/** The From header, one entry per address: `Name <a@b>` or `a@b`. */
					from?: string[]
				}
				messageId: string
				timestamp: string
			}
			receipt: {
				dkimVerdict?: {
					status: string
				}
				dmarcVerdict?: {
					status: string
				}
				recipients: string[]
			}
		}
	}[]
}

/** One copy the indexer makes: a raw message, filed under one recipient. */
export type TestInboxCopy = {
	Bucket: string
	CopySource: string
	Key: string
}

/**
 * Files a message of a receipt under each recipient the rule matched — only
 * a message the stage itself sent. The test domain's MX takes mail from
 * anyone, and a header such as `X-Turystack-Test-Message` is the sender's
 * to write, so what the suite reads is held to who signed it:
 *
 * - the From header names exactly one address, at `senderDomain` — the
 *   stage's sending identity (`EMAIL_FROM` is `no-reply@<identity>`), not a
 *   subdomain or a lookalike;
 * - and SES authenticated that domain: its DMARC verdict is `PASS`, or its
 *   DKIM verdict is — SES reports DKIM `GRAY` when "the from domain and
 *   DKIM-signature domain do not match", so a `PASS` is a signature of the
 *   From domain, the one SES's Easy DKIM puts on the stage's mail. A valid
 *   signature of another domain, or no verdict at all, files nothing.
 *
 * What it refuses stays under `raw/`, which no running code reads, and
 * expires with the bucket. Plain JavaScript once compiled, with no import
 * and no helper outside it: the infra ships it as the function's code
 * (`testInboxIndexerSource`).
 */
export async function indexTestInboxReceipt(
	receipt: TestInboxReceipt,
	bucket: string,
	senderDomain: string,
	copy: (input: TestInboxCopy) => Promise<unknown>,
): Promise<number> {
	let copied = 0
	const expected = senderDomain.trim().toLowerCase()

	for (const record of receipt.Records) {
		const { mail } = record.ses
		const from = mail.commonHeaders?.from ?? []
		const address =
			from.length === 1
				? (/<([^<>]*)>\s*$/u.exec(from[0])?.[1] ?? from[0]).trim().toLowerCase()
				: ''
		const domain = address.includes('@')
			? address.slice(address.lastIndexOf('@') + 1)
			: ''
		const authenticated =
			record.ses.receipt.dmarcVerdict?.status === 'PASS' ||
			record.ses.receipt.dkimVerdict?.status === 'PASS'

		if (expected === '' || domain !== expected || !authenticated) {
			continue
		}

		const receivedAt = new Date(mail.timestamp).toISOString()

		for (const recipient of record.ses.receipt.recipients) {
			const inbox = recipient.trim().toLowerCase()

			await copy({
				Bucket: bucket,
				CopySource: `${bucket}/raw/${encodeURIComponent(mail.messageId)}`,
				Key: `inbox/${inbox}/${receivedAt}-${mail.messageId}.eml`,
			})
			copied += 1
		}
	}

	return copied
}

/** The indexer's variable naming the stage's sending identity: the only From domain it files. */
export const TEST_INBOX_SENDER_DOMAIN_VARIABLE = 'TEST_INBOX_SENDER_DOMAIN'

/**
 * The indexer's code: an ES module for Lambda's Node.js runtime, whose AWS
 * SDK v3 it uses; the bucket comes from `TEST_INBOX_BUCKET`, the sending
 * identity from `TEST_INBOX_SENDER_DOMAIN`.
 */
export function testInboxIndexerSource(): string {
	return [
		"import { CopyObjectCommand, S3Client } from '@aws-sdk/client-s3'",
		'',
		'const s3 = new S3Client({})',
		`const indexTestInboxReceipt = ${indexTestInboxReceipt.toString()}`,
		'',
		'export const handler = (receipt) =>',
		'  indexTestInboxReceipt(',
		'    receipt,',
		'    process.env.TEST_INBOX_BUCKET,',
		`    process.env.${TEST_INBOX_SENDER_DOMAIN_VARIABLE} ?? '',`,
		'    (input) => s3.send(new CopyObjectCommand(input)),',
		'  )',
		'',
	].join('\n')
}
