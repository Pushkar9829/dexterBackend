import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client, type S3ClientConfig } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import mongoose from 'mongoose'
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

/**
 * Stores files inside MongoDB (collection `file_blobs`, 4 MB chunks) so uploads survive hosts with an ephemeral disk
 * (Render free tier). One collection only — unlike GridFS's two — which matters on a 500-collection Atlas M0 cluster.
 */
export class MongoBlobStorage implements StorageProvider {
  readonly name = 'mongo'
  static readonly CHUNK = 4 * 1024 * 1024
  private indexed?: Promise<unknown>
  private col() {
    const db = mongoose.connection.db
    if (!db) throw new Error('MongoDB is not connected')
    const c = db.collection<{ key: string; n: number; data: Buffer; contentType?: string; size?: number; createdAt?: Date }>('file_blobs')
    this.indexed ??= c.createIndex({ key: 1, n: 1 }, { unique: true }).catch((e) => ((this.indexed = undefined), Promise.reject(e)))
    return c
  }
  async put(key: string, data: Buffer, contentType: string): Promise<PutResult> {
    const k = safeKey(key)
    const c = this.col()
    await this.indexed
    await c.deleteMany({ key: k })
    const docs = []
    for (let i = 0, n = 0; i < Math.max(data.length, 1); i += MongoBlobStorage.CHUNK, n++)
      docs.push({ key: k, n, data: data.subarray(i, i + MongoBlobStorage.CHUNK), ...(n === 0 ? { contentType, size: data.length, createdAt: new Date() } : {}) })
    await c.insertMany(docs, { ordered: true })
    return { key, size: data.length }
  }
  async get(key: string): Promise<Buffer> {
    const parts = await this.col().find({ key: safeKey(key) }).sort({ n: 1 }).toArray()
    if (!parts.length) throw Object.assign(new Error(`Stored file ${key} not found`), { code: 'ENOENT' })
    return Buffer.concat(parts.map((p) => Buffer.from(p.data.buffer ?? p.data)))
  }
  stream(key: string): Readable {
    const self = this
    return Readable.from(
      (async function* () {
        const cur = self.col().find({ key: safeKey(key) }).sort({ n: 1 })
        let any = false
        for await (const p of cur) {
          any = true
          yield Buffer.from((p.data as unknown as { buffer?: Uint8Array }).buffer ?? p.data)
        }
        if (!any) throw Object.assign(new Error(`Stored file ${key} not found`), { code: 'ENOENT' })
      })(),
    )
  }
  async delete(key: string) {
    await this.col().deleteMany({ key: safeKey(key) })
  }
}

/** STORAGE_PROVIDER → implementation (local disk stays the default). */
export function selectStorageProvider(e: Env = env): StorageProvider {
  if (e.STORAGE_PROVIDER === 's3')
    return new S3Storage({ bucket: e.S3_BUCKET ?? '', region: e.S3_REGION ?? e.AWS_REGION, prefix: e.S3_PREFIX, kmsKeyId: e.S3_KMS_KEY_ID, endpoint: e.S3_ENDPOINT, forcePathStyle: e.S3_FORCE_PATH_STYLE, presignTtlSec: e.S3_PRESIGN_TTL_SEC })
  if (e.STORAGE_PROVIDER === 'mongo') return new MongoBlobStorage()
  return new LocalDiskStorage()
}
