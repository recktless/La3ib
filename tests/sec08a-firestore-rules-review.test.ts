/**
 * Task 8A — Final Firestore Security Rules Static & Structural Verification Suite
 *
 * Verifies all Task 8A security review invariants in `/firestore.rules` and `/firebase.json`:
 * - Balanced braces & valid rules_version = '2' / named-database compatibility (no hardcoded `(default)`)
 * - Leading default-deny catch-all rule
 * - Admin-only `/_connection_tests/{testId}` locked to `health_check` + strict key allowlist
 * - Short-circuiting helper structure for rating & social counter updates
 * - Hardened rules for `/users`, `/usernames`, `/blocked`, `/notifications`, `/games`, `/messages`,
 *   `/payments`, `/reports`, and `/supportNotifications`
 */

import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';

const RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');
const FIREBASE_JSON_PATH = path.resolve(process.cwd(), 'firebase.json');
const RULES = fs.readFileSync(RULES_PATH, 'utf8');
const FIREBASE_JSON = JSON.parse(fs.readFileSync(FIREBASE_JSON_PATH, 'utf8'));

function extractBlock(source: string, anchor: string): string {
  const start = source.indexOf(anchor);
  expect(start, `Missing block anchor: ${anchor}`).toBeGreaterThan(-1);
  const openBrace = source.indexOf('{', start + anchor.length);
  expect(openBrace).toBeGreaterThan(start);
  let depth = 0;
  for (let i = openBrace; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced braces for block: ${anchor}`);
}

describe('Task 8A: Final Firestore Security Rules Review Verification', () => {
  it('has balanced braces, rules_version 2, leading default-deny, and zero hardcoded (default) database references', () => {
    let depth = 0;
    let inSingleQuote = false;
    let inLineComment = false;
    for (let i = 0; i < RULES.length; i++) {
      const ch = RULES[i];
      const next = RULES[i + 1];
      if (inLineComment) {
        if (ch === '\n') inLineComment = false;
        continue;
      }
      if (!inSingleQuote && ch === '/' && next === '/') {
        inLineComment = true;
        i++;
        continue;
      }
      if (ch === '\'' && RULES[i - 1] !== '\\') {
        inSingleQuote = !inSingleQuote;
        continue;
      }
      if (!inSingleQuote) {
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
        expect(depth).toBeGreaterThanOrEqual(0);
      }
    }
    expect(depth).toBe(0);
    expect(RULES).toContain("rules_version = '2';");
    expect(RULES).toContain('match /databases/{database}/documents');
    expect(RULES).toContain('match /{document=**} {\n      allow read, write: if false;\n    }');
    expect(RULES).not.toContain('/databases/(default)/');
    expect(FIREBASE_JSON.firestore.database).toBe('ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d');
    expect(FIREBASE_JSON.firestore.rules).toBe('firestore.rules');
  });

  it('restricts /_connection_tests/{testId} strictly to active verified admins, health_check doc, and allowlisted keys', () => {
    const block = extractBlock(RULES, 'match /_connection_tests/{testId}');
    expect(block).toContain('allow read: if isAdmin();');
    expect(block).toContain("testId == 'health_check'");
    expect(block).toContain("keys().hasAll(['testPing', 'clientApp', 'timestamp'])");
    expect(block).toContain("keys().hasOnly(['testPing', 'clientApp', 'timestamp', 'projectId'])");
    expect(block).not.toContain('allow read: if true');
  });

  it('short-circuits rating & social counter helpers with dedicated edge helpers evaluated AFTER cheap arithmetic checks', () => {
    const ratingBlock = extractBlock(RULES, 'function isValidRatingAggregateUpdate(userId)');
    const keysIdx = ratingBlock.indexOf('keys.hasOnly');
    const activeIdx = ratingBlock.indexOf('isActiveUser()');
    const docIdx = ratingBlock.indexOf('isValidRatingAggregateDoc');
    expect(keysIdx).toBeGreaterThan(-1);
    expect(keysIdx).toBeLessThan(activeIdx);
    expect(activeIdx).toBeLessThan(docIdx);
    expect(ratingBlock).not.toContain('getAfter(');

    const targetBlock = extractBlock(RULES, 'function isValidTargetSocialCounterUpdate(userId)');
    const selfBlock = extractBlock(RULES, 'function isValidSelfSocialCounterUpdate(userId)');
    expect(targetBlock).not.toContain('exists(');
    expect(targetBlock).not.toContain('existsAfter(');
    expect(selfBlock).not.toContain('exists(');
    expect(selfBlock).not.toContain('existsAfter(');
    expect(targetBlock).toContain('newFollowers == oldFollowers + 1 && !isAuthAccountDeleted() && isFollowerAddedEdge');
    expect(selfBlock).toContain('newFollowing == oldFollowing + 1 && newFollowers == oldFollowers && newFriends == oldFriends && isFollowingAddedEdge');
  });

  it('hardens /users/{userId} against role escalation, initial stat forgery, and uid/id spoofing', () => {
    const block = extractBlock(RULES, 'match /users/{userId}');
    expect(block).toContain("request.resource.data.role in ['player', 'user'] || isAdmin()");
    expect(block).toContain("(!('gamesPlayed' in request.resource.data) || request.resource.data.gamesPlayed == 0)");
    expect(block).toContain("(!('gamesHosted' in request.resource.data) || request.resource.data.gamesHosted == 0)");
    expect(block).toContain("(!('mvpCount' in request.resource.data) || request.resource.data.mvpCount == 0)");
    expect(block).toContain("(!('uid' in request.resource.data) || request.resource.data.uid == userId)");
    expect(block).toContain("(!('id' in request.resource.data) || request.resource.data.id == userId)");
  });

  it('hardens /games/{gameId}/messages against organizer announcement spoofing and enforces schema allowlist', () => {
    const block = extractBlock(RULES, 'match /messages/{messageId}');
    expect(block).toContain('function isGameOrganizer()');
    expect(block).toContain('isValidId(messageId)');
    expect(block).toContain("request.resource.data.isAnnouncement == false || isAdmin() || isGameOrganizer()");
    expect(block).toContain('request.resource.data.keys().hasOnly([');
  });

  it('hardens /games/{gameId}/payments to require isActiveUser and atomic roster departure on self-cancellation', () => {
    const block = extractBlock(RULES, 'match /payments/{paymentUserId}');
    expect(block).toContain("resource.data.status in ['unpaid', 'pending'] &&");
    expect(block).toContain("request.resource.data.status == 'cancelled' &&");
    expect(block).toContain('!(request.auth.uid in getAfter(/databases/$(database)/documents/games/$(gameId)).data.participantIds)');
  });

  it('hardens /users/{userId}/notifications to require backing friendRequests, friends, invites, or game roster membership', () => {
    const block = extractBlock(RULES, 'match /notifications/{notificationId}');
    expect(block).toContain("exists(/databases/$(database)/documents/users/$(userId)/friendRequests/$(request.auth.uid))");
    expect(block).toContain("exists(/databases/$(database)/documents/users/$(userId)/friends/$(request.auth.uid))");
    expect(block).toContain("exists(/databases/$(database)/documents/games/$(request.resource.data.gameId)/invites/$(userId))");
    expect(block).toContain('getAfter(/databases/$(database)/documents/games/$(request.resource.data.gameId)).data.participantIds');
  });

  it('hardens /supportNotifications, /reports, /usernames, /blocked, and /games pricing', () => {
    const supportNotifBlock = extractBlock(RULES, 'match /supportNotifications/{dedupId}');
    expect(supportNotifBlock).toContain("keys().hasOnly(['id', 'userId', 'ticketId', 'event', 'createdAt'])");
    expect(supportNotifBlock).toContain("request.resource.data.event in ['ticket_created', 'user_reply', 'ticket_resolved']");
    expect(supportNotifBlock).toContain('get(/databases/$(database)/documents/supportTickets/$(request.resource.data.ticketId)).data.userId == request.auth.uid');

    const reportsBlock = extractBlock(RULES, 'match /reports/{reportId}');
    expect(reportsBlock).toContain("keys().hasOnly(['id', 'reporterId', 'reportedUserId', 'reportedGameId', 'reason', 'details', 'status', 'createdAt', 'updatedAt'])");

    const usernamesBlock = extractBlock(RULES, 'match /usernames/{normalizedUsername}');
    expect(usernamesBlock).toContain('allow read: if isSignedIn() && (isAdmin() || !isAuthAccountDeleted() || isVoluntaryDeletionInProgress(request.auth.uid));');
    expect(usernamesBlock).toContain("keys().hasOnly(['uid', 'username', 'normalized', 'createdAt', 'updatedAt'])");

    const blockedBlock = extractBlock(RULES, 'match /blocked/{blockedUserId}');
    expect(blockedBlock).toContain("keys().hasOnly(['id', 'userId', 'blockedUserId', 'createdAt', 'updatedAt'])");

    const gamesBlock = extractBlock(RULES, 'match /games/{gameId}');
    expect(gamesBlock).toContain('request.resource.data.pricePerPlayerKWD >= 0');
    expect(gamesBlock).toContain('request.resource.data.totalCourtCostKWD >= 0');
  });

  it('Task 8B: guards token claims safely, fails closed on missing parent profileDetails, bounds rule expressions, and isolates emulator suites', () => {
    const isAdminBlock = extractBlock(RULES, 'function isAdmin()');
    expect(isAdminBlock).toContain("('email_verified' in request.auth.token)");
    expect(isAdminBlock).toContain('request.auth.token.email_verified == true');

    const recentAuthBlock = extractBlock(RULES, 'function hasRecentAuth()');
    expect(recentAuthBlock).toContain("('auth_time' in request.auth.token)");
    expect(recentAuthBlock).toContain('request.auth.token.auth_time is int');

    // Fail-closed profileDetails visibility when parent /users/{userId} is absent
    expect(RULES).not.toContain('!isTargetProfilePrivate(');
    const profilePublicBlock = extractBlock(RULES, 'function isTargetProfilePublic(userId)');
    expect(profilePublicBlock).toContain('u != null');
    const profileDetailsBlock = extractBlock(RULES, 'match /profileDetails/{docId}');
    expect(profileDetailsBlock).toContain('isTargetProfilePublic(userId)');

    // Single-diff expression-bounded dispatchers on /users and /games update paths
    const canUpdateUserBlock = extractBlock(RULES, 'function canUpdateUser()');
    expect((canUpdateUserBlock.match(/\.diff\(resource\.data\)/g) || []).length).toBe(1);
    const canUpdateGameBlock = extractBlock(RULES, 'function canUpdateActiveUserGame()');
    expect((canUpdateGameBlock.match(/\.diff\(resource\.data\)/g) || []).length).toBe(1);

    // Every Firestore emulator suite uses an isolated emulator project ID and sequential runner flag
    const pkgJson = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
    expect(pkgJson.scripts['test:rules']).toContain('--no-file-parallelism');
    const suiteFiles = [
      'tests/security/firestore-rules-sec01.emulator.test.ts',
      'tests/security/firestore-rules-sec02.emulator.test.ts',
      'tests/security/firestore-rules-sec03.emulator.test.ts',
      'tests/security/firestore-rules-sec04-task4.emulator.test.ts',
      'tests/security/firestore-rules-sec05-task5.emulator.test.ts',
      'tests/security/firestore-rules-sec08a.emulator.test.ts'
    ];
    const projectIds = new Set<string>();
    for (const rel of suiteFiles) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      const match = content.match(/const PROJECT_ID = '([^']+)';/);
      expect(match, `Missing PROJECT_ID in ${rel}`).toBeTruthy();
      projectIds.add(match![1]);
    }
    expect(projectIds.size).toBe(suiteFiles.length);
  });
});
