-- Copyright 2026 Google LLC
--
-- Use of this source code is governed by an MIT-style
-- license that can be found in the LICENSE file or at
-- https://opensource.org/licenses/MIT.

-- Registry schema: the repo directory, the cross-repo symbol link layer, and
-- the job ledger. One registry database per Worker. Deleting a repo deletes
-- everything recorded about it. Timestamps are ISO text on the server's clock.

CREATE TABLE repos (
  repo_id           TEXT NOT NULL PRIMARY KEY,
  git_remote        TEXT,
  default_branch    TEXT,
  graph_database    TEXT NOT NULL,
  languages         TEXT,
  head_sha          TEXT,
  extractor_version TEXT,
  artifact_policy   TEXT NOT NULL DEFAULT 'optional',
  writer_epoch      INTEGER NOT NULL,
  active_job_id     TEXT,
  updated_at        TEXT NOT NULL
);

CREATE TABLE registry_files (
  repo_id     TEXT NOT NULL REFERENCES repos(repo_id) ON DELETE CASCADE,
  file_path   TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  PRIMARY KEY (repo_id, file_path)
) WITHOUT ROWID;

CREATE TABLE symbol_defs (
  repo_id     TEXT NOT NULL REFERENCES repos(repo_id) ON DELETE CASCADE,
  file_path   TEXT NOT NULL,
  symbol_hash BLOB NOT NULL,
  symbol_norm TEXT NOT NULL,
  symbol_full TEXT NOT NULL,
  node_id     TEXT NOT NULL,
  kind        TEXT,
  PRIMARY KEY (repo_id, file_path, symbol_hash)
) WITHOUT ROWID;

CREATE INDEX defs_by_symbol ON symbol_defs(symbol_hash);

CREATE TABLE symbol_refs (
  repo_id     TEXT NOT NULL REFERENCES repos(repo_id) ON DELETE CASCADE,
  file_path   TEXT NOT NULL,
  symbol_hash BLOB NOT NULL,
  edge_kind   TEXT NOT NULL,
  symbol_norm TEXT NOT NULL,
  version_ref TEXT,
  node_id     TEXT NOT NULL,
  occ_count   INTEGER NOT NULL,
  first_line  INTEGER,
  PRIMARY KEY (repo_id, file_path, symbol_hash, edge_kind)
) WITHOUT ROWID;

CREATE INDEX refs_by_symbol ON symbol_refs(symbol_hash);

CREATE TABLE index_jobs (
  repo_id       TEXT NOT NULL REFERENCES repos(repo_id) ON DELETE CASCADE,
  job_id        TEXT NOT NULL,
  epoch         INTEGER NOT NULL,
  kind          TEXT NOT NULL,
  target_sha    TEXT NOT NULL,
  corpus_hash   TEXT,
  state         TEXT NOT NULL,
  stage_detail  TEXT,
  artifact_uri  TEXT,
  error_stage   TEXT,
  error_message TEXT,
  log_uri       TEXT,
  worker        TEXT,
  heartbeat_at  TEXT,
  created_at    TEXT NOT NULL,
  finished_at   TEXT,
  PRIMARY KEY (repo_id, job_id)
) WITHOUT ROWID;

CREATE TABLE job_planned_files (
  repo_id   TEXT NOT NULL,
  job_id    TEXT NOT NULL,
  seq       INTEGER NOT NULL,
  file_path TEXT NOT NULL,
  PRIMARY KEY (repo_id, job_id, seq),
  FOREIGN KEY (repo_id, job_id) REFERENCES index_jobs(repo_id, job_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE job_events (
  repo_id    TEXT NOT NULL,
  job_id     TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  at_time    TEXT NOT NULL,
  from_state TEXT,
  to_state   TEXT NOT NULL,
  detail     TEXT,
  PRIMARY KEY (repo_id, job_id, seq),
  FOREIGN KEY (repo_id, job_id) REFERENCES index_jobs(repo_id, job_id) ON DELETE CASCADE
) WITHOUT ROWID;
