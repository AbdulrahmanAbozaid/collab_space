import mongoose, { Schema, Document as MongooseDocument } from "mongoose";

interface VersionHistory {
  version_id: mongoose.Types.ObjectId;
  content: string;
  updated_at: Date;
}

interface MediaFile {
  file_url: string;
  file_type: string;
  local_path?: string; // Local file storage path
}

export interface IDocument extends MongooseDocument {
  title: string;
  type?: string;
  /** @deprecated Legacy field. Content now lives in `yjs_state`. will be deleted in a future version. */
  content?: unknown;
  /** Binary Yjs state, written ONLY by the collaboration server */
  yjs_state?: Buffer;
  /** First ~200 chars of plain text, for dashboard cards and search. Written by the collaboration server. */
  preview: string;
  /** The user who created the document. */
  created_by: mongoose.Types.ObjectId;
  collaborators: mongoose.Types.ObjectId[];
  version_history?: VersionHistory[];
  media_files?: MediaFile[];
  local_file_path?: string;
  created_at: Date;
  updated_at: Date;
}

const VersionHistorySchema = new Schema<VersionHistory>({
  version_id: { type: Schema.Types.ObjectId, required: true },
  content: { type: String, required: true },
  updated_at: { type: Date, default: Date.now },
});

const MediaFileSchema = new Schema<MediaFile>({
  file_url: { type: String, required: true },
  file_type: { type: String, required: true },
  local_path: { type: String },
});

const DocumentSchema = new Schema<IDocument>(
  {
    title: { type: String, required: true, trim: true, maxlength: 200 },
    type: { type: String, required: false },
    content: { type: Schema.Types.Mixed, default: null }, // legacy, see interface
    yjs_state: { type: Buffer, select: false }, // select: false due to its potentially large size
    preview: { type: String, default: "" },
    created_by: { type: Schema.Types.ObjectId, ref: "User", required: true },
    collaborators: { type: [Schema.Types.ObjectId], ref: "User", default: [] },
    version_history: { type: [VersionHistorySchema], default: [] },
    media_files: { type: [MediaFileSchema], default: [] },
    local_file_path: { type: String },
  },
  // Mongoose now maintains these. Before, updated_at was never updated after creation.
  { timestamps: { createdAt: "created_at", updatedAt: "updated_at" } },
);

// The dashboard query: "my documents, newest first"
DocumentSchema.index({ created_by: 1, updated_at: -1 });
DocumentSchema.index({ collaborators: 1, updated_at: -1 });

const DocumentModel = mongoose.model<IDocument>("Document", DocumentSchema);
export default DocumentModel;
