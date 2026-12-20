// A minimal reconciler, shaped like st-migration-scripts' ones: users changed
// up to a checkpoint, newest first, are created at an API (`POST /users`), then
// added to every enabled chapter (`PUT /users/{id}`, one call per chapter, all
// at once). Each user's outcome is a row in `bridges`.

import type pg from "pg";

export const SCHEMA = `
  CREATE TABLE users (
    id int PRIMARY KEY,
    email text NOT NULL,
    updated_at timestamptz NOT NULL
  );
  CREATE TABLE chapters (id int PRIMARY KEY, enabled boolean NOT NULL);
  CREATE TABLE bridges (
    user_id int PRIMARY KEY,
    remote_id int,
    updated_at timestamptz NOT NULL,
    status text NOT NULL,
    error text,
    reconciled_at timestamptz NOT NULL DEFAULT now()
  );
`;

const MAX_ATTEMPTS = 3;

export interface Config {
  db: pg.Client;
  baseUrl: string;
  rootChapterId: number;
}

export interface Options {
  checkpoint: Date;
  limit: number;
}

interface Candidate {
  id: number;
  email: string;
  updated_at: Date;
  remote_id: number | null;
}

type Attempt = { ok: true; body: unknown } | { ok: false; error: string };

export async function reconcile(
  config: Config,
  { checkpoint, limit }: Options,
) {
  const { db, rootChapterId } = config;
  if (!(rootChapterId > 0)) {
    throw new RangeError(
      `rootChapterId must be positive, got ${rootChapterId}`,
    );
  }

  const { rows } = await db.query<Candidate>(
    `SELECT u.id, u.email, u.updated_at, b.remote_id
    FROM users u LEFT JOIN bridges b ON b.user_id = u.id
    WHERE u.updated_at <= $1
      AND (b.reconciled_at IS NULL OR b.reconciled_at <= u.updated_at)
    ORDER BY u.updated_at DESC
    LIMIT $2`,
    [checkpoint, limit],
  );
  const chapters = await db.query<{ id: number }>(
    "SELECT id FROM chapters WHERE enabled",
  );

  let ok = 0;
  for (const user of rows) {
    const { remoteId, error } = await apply(
      config,
      user,
      chapters.rows.map(({ id }) => id),
    );
    if (error === null) ok += 1;
    await db.query(
      `INSERT INTO bridges (user_id, remote_id, updated_at, status, error)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (user_id) DO UPDATE SET
        remote_id = EXCLUDED.remote_id,
        updated_at = EXCLUDED.updated_at,
        status = EXCLUDED.status,
        error = EXCLUDED.error,
        reconciled_at = now()`,
      [user.id, remoteId, user.updated_at, error ? "failed" : "ok", error],
    );
  }

  return {
    considered: rows.length,
    ok,
    failed: rows.length - ok,
    oldestUpdatedAt: rows.at(-1)?.updated_at.toISOString() ?? null,
  };
}

async function apply(
  { baseUrl, rootChapterId }: Config,
  user: Candidate,
  chapters: Array<number>,
): Promise<{ remoteId: number | null; error: string | null }> {
  let remoteId = user.remote_id;
  if (remoteId === null) {
    const body = { email: user.email, chapter_id: rootChapterId };
    const created = await send(baseUrl, "POST", "/users", body);
    if (!created.ok) return { remoteId: null, error: created.error };
    remoteId = (created.body as { id: number }).id;
  }

  const added = await Promise.all(
    chapters.map((chapter) =>
      send(baseUrl, "PUT", `/users/${remoteId}`, {
        add_chapter_ids: [chapter],
      }),
    ),
  );
  const failure = added.find((attempt) => !attempt.ok);
  return { remoteId, error: failure && !failure.ok ? failure.error : null };
}

/** One API call, retried on 5xx. */
async function send(
  baseUrl: string,
  method: string,
  path: string,
  body: unknown,
): Promise<Attempt> {
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (response.ok) return { ok: true, body: JSON.parse(text) };
    if (response.status < 500 || attempt === MAX_ATTEMPTS) {
      return { ok: false, error: `http ${response.status}: ${text}` };
    }
  }
}
