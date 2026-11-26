import mongoose, { Schema } from 'mongoose'

export const FILE_MIMES = ['application/pdf', 'image/jpeg', 'image/png', 'text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'video/mp4'] as const
export type FileMime = (typeof FILE_MIMES)[number]
export type FileDoc = {
  fileId: string
  originalName: string
  mimeType: FileMime
  size: number
  sha256: string
  storageKey: string
  provider: string
  purpose?: string
  entity?: string
  ref?: string
  frId?: string
  uploadedBy: string
  uploadedByName: string
  createdAt: Date
}
const FileSchema = new Schema<FileDoc>(
  {
    fileId: { type: String, required: true, unique: true },
    originalName: String,
    mimeType: { type: String, enum: FILE_MIMES },
    size: Number,
    sha256: String,
    storageKey: { type: String, required: true },
    provider: String,
    purpose: String,
    entity: String,
    ref: { type: String, index: true },
    frId: { type: String, index: true },
    uploadedBy: { type: String, index: true },
    uploadedByName: String,
  },
  { versionKey: false, timestamps: true },
)
export const StoredFile = mongoose.model<FileDoc>('StoredFile', FileSchema, 'files')
