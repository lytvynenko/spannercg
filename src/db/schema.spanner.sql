-- Copyright 2026 Google LLC
--
-- Use of this source code is governed by an MIT-style
-- license that can be found in the LICENSE file or at
-- https://opensource.org/licenses/MIT.

-- SpannerCG shared graph schema: one SQLite database (Durable Object) per
-- repository. Mirrors src/db/schema.sql, with these differences:
--   * edges are keyed by (id, target, kind, line_key, col_key), where `id` is
--     the source node; line_key/col_key are COALESCE(line,-1)/COALESCE(col,-1),
--     written by the client. Deleting a node deletes its outgoing edges.
--     Incoming cross-file edges are cleaned up at delete-by-file time, so
--     `target` has no foreign key and may dangle for the length of a push.
--   * name_lower is written by the client: SQLite's LOWER() is ASCII-only.
--   * local rowid order is kept in nodes.file_seq (extraction order within a
--     file) and unresolved_refs.seq (insertion order).

CREATE TABLE schema_versions (
  version     INTEGER NOT NULL PRIMARY KEY,
  applied_at  INTEGER NOT NULL,
  description TEXT
);

CREATE TABLE files (
  path              TEXT NOT NULL PRIMARY KEY,
  content_hash      TEXT NOT NULL,
  scip_doc_hash     TEXT,
  extractor_version TEXT,
  language          TEXT NOT NULL,
  size              INTEGER NOT NULL,
  modified_at       INTEGER NOT NULL,
  indexed_at        INTEGER NOT NULL,
  node_count        INTEGER,
  errors            TEXT
) WITHOUT ROWID;

CREATE TABLE file_contents (
  path         TEXT NOT NULL PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE,
  content      TEXT,
  content_hash TEXT NOT NULL
);

CREATE TABLE nodes (
  id              TEXT NOT NULL PRIMARY KEY,
  kind            TEXT NOT NULL,
  name            TEXT NOT NULL,
  name_lower      TEXT NOT NULL,
  qualified_name  TEXT NOT NULL,
  file_path       TEXT NOT NULL,
  language        TEXT NOT NULL,
  start_line      INTEGER NOT NULL,
  end_line        INTEGER NOT NULL,
  start_column    INTEGER NOT NULL,
  end_column      INTEGER NOT NULL,
  docstring       TEXT,
  signature       TEXT,
  visibility      TEXT,
  is_exported     INTEGER,
  is_async        INTEGER,
  is_static       INTEGER,
  is_abstract     INTEGER,
  decorators      TEXT,
  type_parameters TEXT,
  return_type     TEXT,
  file_seq        INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX idx_nodes_name ON nodes(name);
CREATE INDEX idx_nodes_lower_name ON nodes(name_lower);
CREATE INDEX idx_nodes_qualified_name ON nodes(qualified_name);
CREATE INDEX idx_nodes_file_line ON nodes(file_path, start_line);

CREATE TABLE edges (
  id               TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  target           TEXT NOT NULL,
  kind             TEXT NOT NULL,
  line_key         INTEGER NOT NULL,
  col_key          INTEGER NOT NULL,
  line             INTEGER,
  col              INTEGER,
  provenance       TEXT,
  metadata         TEXT,
  source_file_path TEXT NOT NULL,
  PRIMARY KEY (id, target, kind, line_key, col_key)
) WITHOUT ROWID;

CREATE INDEX idx_edges_target_kind ON edges(target, kind);

CREATE TABLE unresolved_refs (
  ref_id         TEXT NOT NULL PRIMARY KEY,
  seq            INTEGER NOT NULL,
  from_node_id   TEXT NOT NULL,
  reference_name TEXT NOT NULL,
  reference_kind TEXT NOT NULL,
  line           INTEGER NOT NULL,
  col            INTEGER NOT NULL,
  candidates     TEXT,
  file_path      TEXT NOT NULL,
  language       TEXT NOT NULL,
  status         TEXT NOT NULL,
  name_tail      TEXT NOT NULL
);

CREATE INDEX idx_unresolved_file_path ON unresolved_refs(file_path);
CREATE INDEX idx_unresolved_failed_tail ON unresolved_refs(name_tail) WHERE status = 'failed';

CREATE TABLE name_segment_vocab (
  segment TEXT NOT NULL,
  name    TEXT NOT NULL,
  PRIMARY KEY (segment, name)
) WITHOUT ROWID;

CREATE TABLE project_metadata (
  key        TEXT NOT NULL PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
