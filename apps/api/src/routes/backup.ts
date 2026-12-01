/**
 * Sauvegarde téléchargeable (`GET /api/backup`, administrateur) : un JSON daté avec les saisons
 * (documents complets), et pour chaque tournoi sa fiche et son journal complet.
 *
 * Rien de sensible : ni hachage de mot de passe ou de code, ni jeton (sessions, invitations), ni
 * email de joueur qui ne serait pas déjà dans les documents eux-mêmes (saison, journal). Les comptes
 * des responsables y figurent sans aucun secret, pour qu'une restauration retrouve les auteurs.
 *
 * Les documents et les événements sont recopiés tels qu'ils sont stockés, sans être relus par le
 * Worker (limite de calcul de l'offre gratuite).
 */
import { Hono } from "hono";

import type { AppEnv } from "../session";
import { requireAdmin } from "../session";

/** Format de la sauvegarde (à relever si sa forme change). */
export const BACKUP_FORMAT = "pilot5q-sauvegarde";
export const BACKUP_VERSION = 1;

interface SeasonRow {
  id: string;
  version: number;
  updated_at: string;
  updated_by: string | null;
  doc: string;
}

interface TournamentRow {
  id: string;
  season_id: string;
  stage: number;
  name: string;
  city: string;
  head_seq: number;
  rev: number;
  closure_status: string;
  dj_email: string | null;
  dj_locked_at: string | null;
  created_at: string;
  created_by: string | null;
  updated_at: string;
}

interface EventRow {
  tournament_id: string;
  seq: number;
  type: string;
  at: string;
  payload: string;
  author_id: string | null;
}

export const backup = new Hono<AppEnv>();

backup.get("/", async (c) => {
  const session = await requireAdmin(c);
  const db = c.env.DB;
  const [users, seasons, tournaments, events, snapshots] = await db.batch<Record<string, unknown>>([
    db.prepare(
      `SELECT id, role, login, display_name, is_admin, disabled_at, created_at
       FROM users WHERE role = 'responsable' ORDER BY created_at`,
    ),
    db.prepare("SELECT id, version, updated_at, updated_by, doc FROM seasons ORDER BY id"),
    db.prepare(
      `SELECT id, season_id, stage, name, city, head_seq, rev, closure_status, dj_email,
              dj_locked_at, created_at, created_by, updated_at
       FROM tournaments ORDER BY season_id, stage, created_at`,
    ),
    db.prepare(
      `SELECT tournament_id, seq, type, at, payload, author_id FROM tournament_events
       ORDER BY tournament_id, seq`,
    ),
    db.prepare(
      `SELECT id, season_id, taken_at, author_id, reason, stages, version_before, version_after
       FROM snapshots ORDER BY season_id, id`,
    ),
  ]);
  const createdAt = new Date().toISOString();
  const head = JSON.stringify({
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt,
    createdBy: session.user.name,
    accounts: (users?.results ?? []).map((u) => ({
      id: u.id,
      role: u.role,
      login: u.login,
      name: u.display_name,
      admin: u.is_admin === 1,
      disabledAt: u.disabled_at,
      createdAt: u.created_at,
    })),
    snapshots: (snapshots?.results ?? []).map((s) => ({
      id: s.id,
      seasonId: s.season_id,
      takenAt: s.taken_at,
      authorId: s.author_id,
      reason: s.reason,
      stages: JSON.parse(String(s.stages)) as string[],
      versionBefore: s.version_before,
      versionAfter: s.version_after,
    })),
  });
  const seasonParts = ((seasons?.results ?? []) as unknown as SeasonRow[]).map((s) => {
    const meta = JSON.stringify({
      id: s.id,
      version: s.version,
      updatedAt: s.updated_at,
      updatedBy: s.updated_by,
    });
    return `${meta.slice(0, -1)},"doc":${s.doc}}`;
  });
  const byTournament = new Map<string, string[]>();
  for (const e of (events?.results ?? []) as unknown as EventRow[]) {
    const list = byTournament.get(e.tournament_id) ?? [];
    list.push(
      `{"seq":${Number(e.seq)},"type":${JSON.stringify(e.type)},"at":${JSON.stringify(e.at)},"authorId":${JSON.stringify(e.author_id)},"payload":${e.payload}}`,
    );
    byTournament.set(e.tournament_id, list);
  }
  const tournamentParts = ((tournaments?.results ?? []) as unknown as TournamentRow[]).map((t) => {
    const meta = JSON.stringify({
      id: t.id,
      seasonId: t.season_id,
      stage: t.stage,
      name: t.name,
      city: t.city,
      headSeq: t.head_seq,
      rev: t.rev,
      closureStatus: t.closure_status,
      djEmail: t.dj_email,
      djLockedAt: t.dj_locked_at,
      createdAt: t.created_at,
      createdBy: t.created_by,
      updatedAt: t.updated_at,
    });
    return `${meta.slice(0, -1)},"events":[${(byTournament.get(t.id) ?? []).join(",")}]}`;
  });
  const body = `${head.slice(0, -1)},"seasons":[${seasonParts.join(",")}],"tournaments":[${tournamentParts.join(",")}]}`;
  const stamp = createdAt.slice(0, 16).replace(":", "h");
  return c.body(body, 200, {
    "Content-Type": "application/json; charset=UTF-8",
    "Content-Disposition": `attachment; filename="pilot5q-sauvegarde-${stamp}.json"`,
  });
});
