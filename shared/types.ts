// Shared TypeScript types for kipclip

export interface LiveEvent {
  type: string;
  did?: string;
  collection?: string;
  rkey?: string;
  op?: string;
  indexedAt?: number;
}

// AT Protocol bookmark record type
export interface BookmarkRecord {
  subject: string; // URI of the bookmarked content
  createdAt: string; // ISO 8601 datetime
  tags?: string[]; // Optional tags
}

// Enriched bookmark with metadata
export interface EnrichedBookmark extends BookmarkRecord {
  visibility?: "private" | "public";
  annotationCid?: string | null;
  uri: string; // AT Protocol URI for this record
  cid: string; // Content ID
  title?: string; // Saved or extracted page title
  description?: string; // Extracted meta description
  favicon?: string; // Extracted favicon URL
  image?: string; // Preview image (og:image)
  note?: string; // User note from annotation sidecar
}

// Kipclip annotation sidecar record (com.kipclip.annotation)
export interface AnnotationRecord {
  subject: string; // AT URI of the bookmark this annotates
  note?: string; // User note
  title?: string;
  description?: string;
  favicon?: string;
  image?: string;
  // Optional: mirror's annotations table stores only updated_at, so a
  // mirror-served read returns no createdAt. Writers still set it; no
  // reader consumes it.
  createdAt?: string;
}

// API request/response types
export const BOOKMARK_TITLE_MAX_LENGTH = 1000;

export interface AddBookmarkRequest {
  visibility?: "public";
  did?: string;
  url: string;
  title?: string;
  tags?: string[];
}

export interface AddBookmarkResponse {
  success: boolean;
  bookmark?: EnrichedBookmark;
  error?: string;
}

export interface ListBookmarksResponse {
  bookmarks: EnrichedBookmark[];
}

// URL metadata extraction result
export interface UrlMetadata {
  title?: string;
  description?: string;
  favicon?: string;
  image?: string; // Preview image (og:image)
}

// Session info
export interface SessionInfo {
  privateBookmarks?: boolean;
  bookmarkDefault?: "private" | "public";
  did: string;
  handle: string;
}

// AT Protocol tag record type
export interface TagRecord {
  value: string; // Tag text (max 64 chars)
  createdAt: string; // ISO 8601 datetime
}

// Enriched tag with metadata
export interface EnrichedTag extends TagRecord {
  uri: string; // AT Protocol URI for this record
  cid: string; // Content ID
}

// Tag API request/response types
export interface AddTagRequest {
  value: string;
}

export interface AddTagResponse {
  success: boolean;
  tag?: EnrichedTag;
  error?: string;
}

export interface ListTagsResponse {
  tags: EnrichedTag[];
}

export interface UpdateTagRequest {
  value: string;
}

export interface UpdateTagResponse {
  success: boolean;
  tag?: EnrichedTag;
  error?: string;
}

export interface DeleteTagResponse {
  success: boolean;
  error?: string;
}

// Bookmark tag update request/response types
export interface UpdateBookmarkTagsRequest {
  tags: string[];
  title?: string;
  url?: string;
  description?: string;
  note?: string;
}

export interface UpdateBookmarkTagsResponse {
  success: boolean;
  bookmark?: EnrichedBookmark;
  error?: string;
}

// Shared bookmarks API types (public, no auth)
export interface SharedBookmarksResponse {
  bookmarks: EnrichedBookmark[];
  handle: string;
  tags: string[];
  error?: string;
}

// User settings (stored in database)
export interface UserSettings {
  instapaperEnabled: boolean;
  instapaperUsername?: string; // Decrypted, only in memory (never includes password)
}

// Settings API response
export interface GetSettingsResponse {
  settings: UserSettings;
}

// Settings API update request
export interface UpdateSettingsRequest {
  instapaperEnabled?: boolean;
  instapaperUsername?: string;
  instapaperPassword?: string; // Only when updating credentials
}

// Settings API update response
export interface UpdateSettingsResponse {
  success: boolean;
  settings?: UserSettings;
  error?: string;
}

// Duplicate check API types
export interface CheckDuplicatesRequest {
  url: string;
}

export interface CheckDuplicatesResponse {
  duplicates: EnrichedBookmark[];
}

export interface UserPreferences {
  dateFormat: string;
  readingListTag: string;
  domainTagRules?: Array<{ domain: string; tag: string }>;
}

export interface UpdatePreferencesRequest {
  dateFormat?: string;
  readingListTag?: string;
  domainTagRules?: Array<{ domain: string; tag: string }>;
}

// Combined initial data response (for optimized page load).
// Tags are fetched separately via /api/tags so the largest payload does not
// block first-paint.
export interface InitialDataResponse {
  bookmarks: EnrichedBookmark[];
  settings: UserSettings;
  preferences: UserPreferences;
  /** Cursor for next page of bookmarks (absent when all loaded) */
  bookmarkCursor?: string;
  /** Cursor for next page of annotations (absent when all loaded) */
  annotationCursor?: string;
  /** PDS rate limit info (forwarded from upstream) */
  rateLimit?: { remaining: number; reset: number; limit: number };
  /** True when the user is a kipclip supporter on atprotofans.com. */
  isSupporter: boolean;
  /**
   * True when the response is served from the AppView mirror but backfill is
   * still in progress for this DID. Absent when reading from PDS or when the
   * mirror has completed backfill.
   */
  syncing?: boolean;
}

// Supporter status API response
export interface SupporterStatusResponse {
  isSupporter: boolean;
}

// Import types
export interface ImportedBookmark {
  url: string;
  title?: string;
  description?: string;
  tags: string[];
  createdAt?: string; // ISO 8601, falls back to now
}

export interface ImportResult {
  imported: number;
  skipped: number;
  failed: number;
  total: number;
  format: string;
}

// Bulk operations API types
export interface BulkOperationRequest {
  action: "delete" | "add-tags" | "remove-tags";
  uris: string[]; // bookmark URIs to operate on
  tags?: string[]; // tags to add/remove (required for tag actions)
}

export interface BulkOperationResponse {
  success: boolean;
  succeeded: number;
  failed: number;
  errors?: string[];
  deletedUris?: string[]; // URIs that were actually deleted (for delete action)
  bookmarks?: EnrichedBookmark[]; // updated bookmarks (for tag operations)
}

// Tag merge/deduplication response
export interface MergeTagDuplicatesResponse {
  merged: number;
  tagsDeleted: number;
  bookmarksUpdated: number;
  details: {
    canonical: string;
    merged: string[];
    bookmarksUpdated: number;
  }[];
}

export interface ImportPrepareResponse {
  success: boolean;
  jobId?: string;
  total?: number;
  skipped?: number;
  toImport?: number;
  totalChunks?: number;
  format?: string;
  result?: ImportResult; // only when toImport === 0
  error?: string;
}

export interface ImportProcessResponse {
  retryAfterMs?: number; // another request owns the current chunk
  success: boolean;
  imported?: number; // this chunk
  failed?: number; // this chunk
  totalImported?: number; // cumulative
  totalFailed?: number; // cumulative
  remaining?: number; // chunks left
  done?: boolean;
  result?: ImportResult; // only when done
  error?: string;
}
