import { Schema, model, type InferSchemaType, type Model } from 'mongoose';

/**
 * One record per backup attempt (nightly) or restore drill (weekly).
 * Critical audit trail — if a backup quietly failed for 30 days
 * we need to know.
 */
const BackupRunSchema = new Schema(
  {
    kind: { type: String, enum: ['nightly_backup', 'restore_drill'], required: true, index: true },
    started_at: { type: Date, required: true, index: true },
    finished_at: Date,
    duration_seconds: Number,
    succeeded: { type: Boolean, required: true, index: true },
    encrypted: Boolean,
    integrity_verified: Boolean,

    artifacts: {
      mongo_dump_path: String,
      mongo_dump_size_bytes: Number,
      redis_dump_path: String,
      redis_dump_size_bytes: Number,
      config_tarball_path: String,
      config_tarball_size_bytes: Number,
      checksum_manifest_path: String,
      checksum_manifest_size_bytes: Number,
    },

    offsite_upload: {
      provider: String, // 'cloudflare_r2'
      uploaded_objects: [String],
      total_uploaded_bytes: Number,
      r2_bucket: String,
      r2_prefix: String,
      verified: Boolean,
    },

    validation: {
      leads_count: Number,
      messages_count: Number,
      conversations_count: Number,
      approvals_count: Number,
      latest_message_timestamp: Date,
      latest_message_within_48h: Boolean,
      integrity_verified: Boolean,
      source: String,
      criteria: {
        leads_count_at_least_1: Boolean,
        latest_message_timestamp_within_48h: Boolean,
        approvals_count_at_least_1: Boolean,
      },
      spot_check_results: [
        // `collection` is a reserved Mongoose pathname but is part of the stored
        // shape; an explicit sub-schema lets us suppress the warning at the level
        // that actually owns the path (the option is ignored on the parent).
        new Schema(
          {
            collection: String,
            sample_id: String,
            match_status: { type: String, enum: ['ok', 'mismatch', 'missing'] },
          },
          { suppressReservedKeysWarning: true },
        ),
      ],
    },

    // For restore drills
    restore_drill: {
      restored_to_db: String, // e.g. 'acme_restore_drill'
      validation_passed: Boolean,
      records_validated: Number,
      drill_db_cleaned_up: Boolean,
    },

    error_message: String,
    error_stack: String,

    retention_cleanup_log: {
      bay2_files_pruned: Number,
      bay2_bytes_freed: Number,
      r2_files_pruned: Number,
    },
  },
  { timestamps: true },
);

BackupRunSchema.index({ kind: 1, succeeded: 1, started_at: -1 });

export type BackupRunDoc = InferSchemaType<typeof BackupRunSchema>;
export const BackupRun: Model<BackupRunDoc> = model<BackupRunDoc>('BackupRun', BackupRunSchema);
