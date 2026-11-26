import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client, type S3ClientConfig } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { env, type Env } from '../config/env.js'

export type PutResult = { key: string; size: number }
export type SignedUrlOptions = { fileName?: string; contentType?: string; expiresInSec?: number }

export interface StorageProvider {
  readonly name: string
  put(key: string, data: Buffer, contentType: string): Promise<PutResult>
  get(key: string): Promise<Buffer>
  stream(key: string): Readable
  delete(key: string): Promise<void>
  /** Short-lived direct download URL (S3 presigned GET). Providers without one omit it — callers fall back to the API download route. */
  signedUrl?(key: string, opts?: SignedUrlOptions): Promise<{ url: string; expiresAt: Date }>
}

export const safeKey = (key: string) => {
  const norm = path.posix.normalize(key.replace(/\\/g, '/'))
  if (norm.startsWith('..') || path.isAbsolute(norm) || norm.startsWith('/')) throw new Error('Invalid storage key')
  return norm
}

/** Stores files on local disk under UPLOAD_DIR (backend/.data/uploads by default). */
export class LocalDiskStorage implements StorageProvider {
  readonly name = 'local'
  constructor(private readonly root = path.resolve(env.UPLOAD_DIR)) {}
  private abs(key: string) {
    return path.join(this.root, safeKey(key))
  }
  async put(key: string, data: Buffer): Promise<PutResult> {
    const file = this.abs(key)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, data)
    return { key, size: data.length }
  }
  get(key: string) {
    return readFile(this.abs(key))
  }
  stream(key: string) {
    return createReadStream(this.abs(key))
  }
  async delete(key: string) {
    await rm(this.abs(key), { force: true })
  }
}

export type S3Options = { bucket: string; region: string; prefix?: string; kmsKeyId?: string; endpoint?: string; forcePathStyle?: boolean; presignTtlSec: number }
type S3Body = { transformToByteArray(): Promise<Uint8Array> } & Partial<Readable>
/** Minimal client shape (S3Client satisfies it; unit tests pass a fake). */
export type S3LikeClient = { send(cmd: PutObjectCommand | GetObjectCommand | DeleteObjectCommand): Promise<{ Body?: unknown }> }

/**
 * Amazon S3 (or an S3-compatible endpoint). Objects are encrypted at rest: SSE-KMS with S3_KMS_KEY_ID, else SSE-S3.
 * Credentials come from the AWS default chain (instance role / AWS_* env). Downloads can use presigned GET URLs.
 */
export class S3Storage implements StorageProvider {
  readonly name = 's3'
  readonly client: S3LikeClient
  constructor(
    private readonly o: S3Options,
    client?: S3LikeClient,
  ) {
    const cfg: S3ClientConfig = { region: o.region, ...(o.endpoint ? { endpoint: o.endpoint } : {}), forcePathStyle: o.forcePathStyle }
    this.client = client ?? new S3Client(cfg)
  }
  objectKey(key: string) {
    const p = (this.o.prefix ?? '').replace(/^\/+|\/+$/g, '')
    return p ? `${p}/${safeKey(key)}` : safeKey(key)
  }
  async put(key: string, data: Buffer, contentType: string): Promise<PutResult> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.o.bucket,
        Key: this.objectKey(key),
        Body: data,
        ContentType: contentType,
        ...(this.o.kmsKeyId ? { ServerSideEncryption: 'aws:kms', SSEKMSKeyId: this.o.kmsKeyId } : { ServerSideEncryption: 'AES256' }),
      }),
    )
    return { key, size: data.length }
  }
  async get(key: string): Promise<Buffer> {
    const out = await this.client.send(new GetObjectCommand({ Bucket: this.o.bucket, Key: this.objectKey(key) }))
    if (!out.Body) throw new Error(`S3 object ${key} has no body`)
    return Buffer.from(await (out.Body as S3Body).transformToByteArray())
  }
  stream(key: string): Readable {
    const pass = new PassThrough()
    this.client
      .send(new GetObjectCommand({ Bucket: this.o.bucket, Key: this.objectKey(key) }))
      .then((out) => {
        const body = out.Body
        if (body instanceof Readable) body.on('error', (e) => pass.destroy(e)).pipe(pass)
        else if (body) (body as S3Body).transformToByteArray().then((b) => pass.end(Buffer.from(b)), (e: Error) => pass.destroy(e))
        else pass.destroy(new Error(`S3 object ${key} has no body`))
      })
      .catch((e: Error) => pass.destroy(e))
    return pass
  }
  async delete(key: string) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.o.bucket, Key: this.objectKey(key) }))
  }
  async signedUrl(key: string, opts: SignedUrlOptions = {}) {
    const expiresIn = Math.min(opts.expiresInSec ?? this.o.presignTtlSec, 3600)
    const cmd = new GetObjectCommand({
      Bucket: this.o.bucket,
      Key: this.objectKey(key),
      ...(opts.fileName ? { ResponseContentDisposition: `attachment; filename="${opts.fileName.replace(/["\r\n]/g, '')}"` } : {}),
      ...(opts.contentType ? { ResponseContentType: opts.contentType } : {}),
    })
    const url = await getSignedUrl(this.client as S3Client, cmd, { expiresIn })
    return { url, expiresAt: new Date(Date.now() + expiresIn * 1000) }
  }
}

/** STORAGE_PROVIDER → implementation (local disk stays the default). */
export function selectStorageProvider(e: Env = env): StorageProvider {
  if (e.STORAGE_PROVIDER === 's3')
    return new S3Storage({ bucket: e.S3_BUCKET ?? '', region: e.S3_REGION ?? e.AWS_REGION, prefix: e.S3_PREFIX, kmsKeyId: e.S3_KMS_KEY_ID, endpoint: e.S3_ENDPOINT, forcePathStyle: e.S3_FORCE_PATH_STYLE, presignTtlSec: e.S3_PRESIGN_TTL_SEC })
  return new LocalDiskStorage()
}
