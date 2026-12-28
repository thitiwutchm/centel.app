import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

// Railway buckets are S3-compatible; the service gets these variables from the bucket.
const bucket = process.env.BUCKET || process.env.S3_BUCKET;
let s3 = bucket
  ? new S3Client({
    endpoint: process.env.ENDPOINT || process.env.S3_ENDPOINT,
    region: process.env.REGION || process.env.S3_REGION || 'auto',
    credentials: {
      accessKeyId: process.env.ACCESS_KEY_ID || process.env.S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.SECRET_ACCESS_KEY || process.env.S3_SECRET_ACCESS_KEY,
    },
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
  })
  : null;

// Tests only (STORAGE_MEMORY=1, never on Railway): keep objects in memory when there is no bucket.
if (!s3 && process.env.STORAGE_MEMORY === '1' && process.env.NODE_ENV !== 'production') {
  const mem = new Map();
  const { Readable } = await import('node:stream');
  s3 = {
    send: async (c) => {
      const k = c.input.Key;
      if (c instanceof PutObjectCommand) { mem.set(k, { body: Buffer.from(c.input.Body), type: c.input.ContentType }); return {}; }
      if (c instanceof DeleteObjectCommand) { mem.delete(k); return {}; }
      const o = mem.get(k);
      if (!o) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
      return { Body: Readable.from(o.body), ContentType: o.type, ContentLength: o.body.length };
    },
  };
}

export const storageEnabled = !!s3;

export async function putReceipt(key, body, contentType) {
  if (!s3) throw Object.assign(new Error('storage_disabled'), { status: 503 });
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
}

// Short-lived link so receipts never sit at a public URL.
export async function receiptUrl(key) {
  if (!s3) throw Object.assign(new Error('storage_disabled'), { status: 503 });
  return getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: 300 });
}

// Bill invoice files are streamed through the API (same origin, so no bucket CORS needed).
export async function getObject(key) {
  if (!s3) throw Object.assign(new Error('storage_disabled'), { status: 503, expose: true });
  try {
    return await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  } catch (e) {
    if (e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) return null;
    throw e;
  }
}

export async function deleteObject(key) {
  if (!s3) throw Object.assign(new Error('storage_disabled'), { status: 503, expose: true });
  await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}
