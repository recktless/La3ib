/**
 * Pure Planner for SEC-04 Authoritative `/games/{gameId}/participants/{uid}` Migration
 *
 * Inspects legacy embedded `games/{gameId}.participants[]` and `participantIds[]` alongside
 * existing `/games/{gameId}/participants/{uid}` subcollection records and computes a safe,
 * idempotent backfill plan without mutating or deleting parent game documents.
 */

const VALID_UID_RE = /^[A-Za-z0-9_-]{3,128}$/;

export interface LegacyGameParticipantEntry {
  userId?: string;
  name?: string;
  username?: string;
  avatar?: string;
  skill?: string;
  paymentStatus?: string;
  paidAmountKWD?: number;
  joinedAt?: string;
  attendanceConfirmed?: boolean;
}

export interface LegacyGameRosterInput {
  gameId: string;
  organizerId: string;
  pricePerPlayerKWD?: number;
  status?: string;
  createdAt?: string;
  participants?: LegacyGameParticipantEntry[];
  participantIds?: string[];
}

export interface ExistingParticipantSubdocInput {
  gameId: string;
  uid: string;
}

export interface PlannedParticipantBackfill {
  gameId: string;
  uid: string;
  document: {
    gameId: string;
    userId: string;
    role: 'organizer' | 'player';
    name: string;
    username: string;
    avatar: string;
    skill: string;
    paymentStatus: string;
    paidAmountKWD: number;
    attendanceConfirmed: boolean;
    joinedAt: string;
    migratedFromGameDoc: true;
  };
}

export interface ParticipantMigrationAnomaly {
  type:
    | 'invalid_uid'
    | 'duplicate_in_array'
    | 'participantIds_mismatch'
    | 'orphaned_subdoc'
    | 'missing_organizer_in_roster';
  gameId: string;
  uid?: string;
  details: string;
}

export interface ParticipantMigrationPlan {
  totalGamesScanned: number;
  totalExistingSubdocsScanned: number;
  alreadyConsistentCount: number;
  actions: PlannedParticipantBackfill[];
  anomalies: ParticipantMigrationAnomaly[];
}

export function planParticipantMigration(
  games: LegacyGameRosterInput[],
  existingSubdocs: ExistingParticipantSubdocInput[]
): ParticipantMigrationPlan {
  const existingByGame = new Map<string, Set<string>>();
  for (const sub of existingSubdocs) {
    if (!existingByGame.has(sub.gameId)) {
      existingByGame.set(sub.gameId, new Set());
    }
    existingByGame.get(sub.gameId)!.add(sub.uid);
  }

  const actions: PlannedParticipantBackfill[] = [];
  const anomalies: ParticipantMigrationAnomaly[] = [];
  let alreadyConsistentCount = 0;

  const gameIds = new Set<string>();

  for (const game of games) {
    gameIds.add(game.gameId);
    const existingUids = existingByGame.get(game.gameId) || new Set<string>();
    const arrayEntries = Array.isArray(game.participants) ? game.participants : [];
    const idsSet = new Set(
      (Array.isArray(game.participantIds) ? game.participantIds : []).filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0
      )
    );

    const seenInGame = new Map<string, LegacyGameParticipantEntry>();
    for (const entry of arrayEntries) {
      const uid = typeof entry?.userId === 'string' ? entry.userId.trim() : '';
      if (!uid || !VALID_UID_RE.test(uid)) {
        anomalies.push({
          type: 'invalid_uid',
          gameId: game.gameId,
          uid: uid || undefined,
          details: `Game ${game.gameId} has a participant entry with missing or invalid userId ("${uid}").`
        });
        continue;
      }

      if (seenInGame.has(uid)) {
        anomalies.push({
          type: 'duplicate_in_array',
          gameId: game.gameId,
          uid,
          details: `Game ${game.gameId} contains duplicate participant entry for UID ${uid}.`
        });
        continue;
      }

      seenInGame.set(uid, entry);
    }

    // Check discrepancies between participants[] and participantIds[]
    for (const uid of idsSet) {
      if (!VALID_UID_RE.test(uid)) {
        anomalies.push({
          type: 'invalid_uid',
          gameId: game.gameId,
          uid,
          details: `Game ${game.gameId} has invalid UID "${uid}" in participantIds[].`
        });
        continue;
      }
      if (!seenInGame.has(uid)) {
        anomalies.push({
          type: 'participantIds_mismatch',
          gameId: game.gameId,
          uid,
          details: `UID ${uid} is in participantIds[] of game ${game.gameId} but missing from participants[].`
        });
        seenInGame.set(uid, { userId: uid });
      }
    }

    for (const uid of seenInGame.keys()) {
      if (idsSet.size > 0 && !idsSet.has(uid)) {
        anomalies.push({
          type: 'participantIds_mismatch',
          gameId: game.gameId,
          uid,
          details: `UID ${uid} is in participants[] of game ${game.gameId} but missing from participantIds[].`
        });
      }
    }

    if (game.organizerId && VALID_UID_RE.test(game.organizerId) && !seenInGame.has(game.organizerId)) {
      anomalies.push({
        type: 'missing_organizer_in_roster',
        gameId: game.gameId,
        uid: game.organizerId,
        details: `Organizer ${game.organizerId} of game ${game.gameId} is not present in participants[] or participantIds[].`
      });
    }

    for (const [uid, entry] of seenInGame.entries()) {
      if (existingUids.has(uid)) {
        alreadyConsistentCount++;
        continue;
      }

      const isOrg = uid === game.organizerId;
      const defaultPrice = typeof game.pricePerPlayerKWD === 'number' && game.pricePerPlayerKWD >= 0
        ? game.pricePerPlayerKWD
        : 0;
      const paymentStatus =
        typeof entry.paymentStatus === 'string' && entry.paymentStatus.trim()
          ? entry.paymentStatus.trim()
          : (defaultPrice > 0 ? 'unpaid' : 'paid');
      const paidAmountKWD =
        typeof entry.paidAmountKWD === 'number' && Number.isFinite(entry.paidAmountKWD) && entry.paidAmountKWD >= 0
          ? entry.paidAmountKWD
          : 0;

      actions.push({
        gameId: game.gameId,
        uid,
        document: {
          gameId: game.gameId,
          userId: uid,
          role: isOrg ? 'organizer' : 'player',
          name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim().slice(0, 100) : 'Player',
          username: typeof entry.username === 'string' ? entry.username.trim().slice(0, 50) : '',
          avatar: typeof entry.avatar === 'string' ? entry.avatar.trim().slice(0, 500) : '',
          skill: typeof entry.skill === 'string' && entry.skill.trim() ? entry.skill.trim().slice(0, 40) : 'Intermediate',
          paymentStatus,
          paidAmountKWD,
          attendanceConfirmed: Boolean(entry.attendanceConfirmed),
          joinedAt:
            typeof entry.joinedAt === 'string' && entry.joinedAt.trim()
              ? entry.joinedAt.trim()
              : (game.createdAt || new Date().toISOString()),
          migratedFromGameDoc: true
        }
      });
    }

    // Detect subdocs whose UID is no longer in the parent game roster
    for (const existingUid of existingUids) {
      if (!seenInGame.has(existingUid)) {
        anomalies.push({
          type: 'orphaned_subdoc',
          gameId: game.gameId,
          uid: existingUid,
          details: `Subdoc /games/${game.gameId}/participants/${existingUid} is not present in parent game roster.`
        });
      }
    }
  }

  // Detect subdocs for nonexistent parent games
  for (const sub of existingSubdocs) {
    if (!gameIds.has(sub.gameId)) {
      anomalies.push({
        type: 'orphaned_subdoc',
        gameId: sub.gameId,
        uid: sub.uid,
        details: `Subdoc /games/${sub.gameId}/participants/${sub.uid} references missing game ${sub.gameId}.`
      });
    }
  }

  return {
    totalGamesScanned: games.length,
    totalExistingSubdocsScanned: existingSubdocs.length,
    alreadyConsistentCount,
    actions,
    anomalies
  };
}
