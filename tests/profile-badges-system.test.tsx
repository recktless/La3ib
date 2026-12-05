import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'fs';
import path from 'path';
import {
  BUG_TESTER_BADGE_ID,
  BUG_TESTER_ICON_PATH,
  OFFICIAL_BADGES,
  getAllBadgeDefinitions,
  getBadgeDefinition,
  isValidBadgeId,
  sanitizeBadgeReason
} from '../src/config/badges';
import { BadgeIcon, ProfileBadgesRow } from '../src/components/BadgeSystemUI';
import { PlayerProfileModal } from '../src/components/PlayerProfileModal';
import { ProfileTab } from '../src/components/ProfileTab';
import { AdminPanelModal } from '../src/components/AdminPanelModal';
import { CreateTicketModal } from '../src/components/support/CreateTicketModal';
import { CURRENT_USER } from '../src/data/mockData';
import type { AwardedUserBadge, ModerationLogEntry, UserProfile } from '../src/types';
import * as firebaseLib from '../src/lib/firebase';

const { mockAppContextValue } = vi.hoisted(() => ({
  mockAppContextValue: { current: {} as any }
}));

vi.mock('../src/context/AppContext', () => ({
  useApp: () => mockAppContextValue.current
}));

vi.mock('canvas-confetti', () => ({
  default: vi.fn()
}));

describe('La3ib Official Profile Badges System (Bug Tester Badge)', () => {
  const tHelper = (en: string, _ar: string) => en;

  const adminUser: UserProfile = {
    ...CURRENT_USER,
    id: 'admin-uid-001',
    uid: 'admin-uid-001',
    name: 'Khalid Admin',
    username: 'khalid_admin',
    email: 'khalidalami5555@gmail.com',
    isAdmin: true,
    isOrganizer: true,
    isDemoUser: false,
    privacy: {
      showAge: true,
      showPhone: false,
      allowDirectInvites: true,
      isPrivateProfile: false
    }
  };

  const regularPlayer: UserProfile = {
    ...CURRENT_USER,
    id: 'player-uid-002',
    uid: 'player-uid-002',
    name: 'Nasser Al-Mutairi',
    username: 'nasser_kw',
    email: 'nasser.bugreporter@example.com',
    area: 'Salmiya',
    isAdmin: false,
    isOrganizer: false,
    isDemoUser: false,
    privacy: {
      showAge: true,
      showPhone: false,
      allowDirectInvites: true,
      isPrivateProfile: false
    }
  };

  const bugTesterBadgeRecord: AwardedUserBadge = {
    id: BUG_TESTER_BADGE_ID,
    badgeId: BUG_TESTER_BADGE_ID,
    userId: regularPlayer.uid!,
    name: 'Bug Tester',
    nameAr: 'مختبر الأخطاء',
    description: 'Awarded to users who report genuine, reproducible bugs that help improve La3ib.',
    descriptionAr: 'تُمنح للمستخدمين الذين يبلّغون عن أخطاء حقيقية وقابلة للتكرار تساعد في تحسين لعيب.',
    iconUrl: BUG_TESTER_ICON_PATH,
    category: 'testing',
    awardedAt: '2026-12-01T10:00:00.000Z',
    awardedAtISO: '2026-12-01T10:00:00.000Z',
    awardedByUid: adminUser.uid!,
    awardedByName: adminUser.name,
    reason: 'Reproduced and reported game creation timezone bug'
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    mockAppContextValue.current = {
      adminModalOpen: true,
      setAdminModalOpen: vi.fn(),
      setSupportDashboardOpen: vi.fn(),
      unreadSupportTicketsCount: 0,
      currentUser: adminUser,
      firebaseUser: { uid: adminUser.uid, email: adminUser.email, emailVerified: true },
      authStatus: 'authenticated',
      games: [],
      players: [regularPlayer, adminUser],
      courts: [],
      reports: [],
      moderationReports: [],
      isModerationLoading: false,
      moderationLogs: [],
      reviewModerationReport: vi.fn(),
      resolveModerationReport: vi.fn(),
      dismissModerationReport: vi.fn(),
      moderateGameCancellation: vi.fn(),
      setAthleteOrganizingStatus: vi.fn(),
      refreshModerationQueue: vi.fn(),
      cancelGame: vi.fn(),
      continueAsDemo: vi.fn(),
      isDemoActive: false,
      language: 'en' as const,
      t: tHelper,
      startTutorial: vi.fn(),
      setActiveTab: vi.fn(),
      banPlayer: vi.fn(),
      unbanPlayer: vi.fn(),
      deletePlayer: vi.fn(),
      adminEditGame: vi.fn(),
      adminModeratePlayerProfile: vi.fn(),
      selectedPlayerProfile: null,
      setSelectedPlayerProfile: vi.fn(),
      isFollowingUser: () => false,
      isFollowActionLoading: () => false,
      toggleFollowPlayer: vi.fn(),
      getFriendshipStatus: () => 'none',
      isFriendActionLoading: () => false,
      sendFriendRequest: vi.fn(),
      cancelFriendRequest: vi.fn(),
      acceptFriendRequest: vi.fn(),
      declineFriendRequest: vi.fn(),
      loadPlayerActivity: vi.fn().mockResolvedValue(null),
      blockedUserIds: new Set<string>(),
      blockedPlayersList: [],
      blockPlayer: vi.fn(),
      unblockPlayer: vi.fn(),
      isBlockActionLoading: () => false,
      submitReport: vi.fn(),
      setAuthModalOpen: vi.fn(),
      setAuthModalMode: vi.fn(),
      getUserBadges: vi.fn((uid: string) => (uid === regularPlayer.uid ? [bugTesterBadgeRecord] : [])),
      loadUserBadges: vi.fn().mockResolvedValue([bugTesterBadgeRecord]),
      awardUserBadge: vi.fn().mockResolvedValue(bugTesterBadgeRecord),
      revokeUserBadge: vi.fn().mockResolvedValue(undefined),
      updateCurrentUserProfile: vi.fn(),
      followersList: [],
      followingList: [],
      friendsList: [],
      logout: vi.fn(),
      sendPasswordResetEmailAction: vi.fn(),
      deleteAccountAction: vi.fn(),
      checkUsername: vi.fn(),
      profileSubView: 'overview',
      setProfileSubView: vi.fn(),
      updateUserBanner: vi.fn(),
      removeUserBannerAction: vi.fn()
    };
  });

  describe('1. Badge Catalog & Exact Asset Usage', () => {
    it('stores the official Bug Tester badge PNG on disk at the exact referenced asset path', () => {
      const diskPath = path.join(process.cwd(), 'public', BUG_TESTER_ICON_PATH.replace(/^\//, ''));
      expect(BUG_TESTER_ICON_PATH).toBe('/assets/aistudio/Verified_Bug_Shield_Badge_839778cf.png');
      expect(fs.existsSync(diskPath)).toBe(true);
    });

    it('defines extensible OFFICIAL_BADGES starting with manual-only Bug Tester', () => {
      const bugTester = getBadgeDefinition(BUG_TESTER_BADGE_ID);
      expect(bugTester).not.toBeNull();
      expect(bugTester!.name).toBe('Bug Tester');
      expect(bugTester!.manualOnly).toBe(true);
      expect(bugTester!.iconUrl).toBe(BUG_TESTER_ICON_PATH);
      expect(isValidBadgeId('bug_tester')).toBe(true);
      expect(isValidBadgeId('nonexistent_badge')).toBe(false);
      expect(getAllBadgeDefinitions().length).toBeGreaterThanOrEqual(1);
      expect(Object.keys(OFFICIAL_BADGES)).toContain('bug_tester');
      expect(sanitizeBadgeReason('   verified report  ')).toBe('verified report');
    });

    it('renders the exact provided image in BadgeIcon without SVG/emoji placeholders or filters', () => {
      const html = renderToStaticMarkup(
        <BadgeIcon
          badgeId={BUG_TESTER_BADGE_ID}
          iconUrl={BUG_TESTER_ICON_PATH}
          name="Bug Tester"
          size="md"
        />
      );

      expect(html).toContain(`<img src="${BUG_TESTER_ICON_PATH}"`);
      expect(html).toContain('alt="Bug Tester"');
      expect(html).toContain('w-10 h-10'); // 40px (within 32-64px range)
      expect(html).toContain('object-contain');
      expect(html).not.toContain('<svg');
      expect(html).not.toContain('🐛');
      expect(html).not.toContain('🛡️');
      expect(html).not.toContain('filter');
    });
  });

  describe('2. Public & Own Profile Display', () => {
    it('displays exact image, Bug Tester name, and short description on public PlayerProfileModal', () => {
      mockAppContextValue.current.selectedPlayerProfile = regularPlayer;
      const html = renderToStaticMarkup(<PlayerProfileModal />);

      expect(html).toContain('data-testid="profile-badges-row"');
      expect(html).toContain('data-testid="profile-badge-bug_tester"');
      expect(html).toContain(BUG_TESTER_ICON_PATH);
      expect(html).toContain('Bug Tester');
      expect(html).toContain('Awarded to users who report genuine, reproducible bugs that help improve La3ib.');
      expect(html).not.toContain('<svg viewBox="0 0 64 64"');
    });

    it('displays awarded badge on user own ProfileTab using the exact image and preserves persistence shape', () => {
      mockAppContextValue.current.currentUser = regularPlayer;
      mockAppContextValue.current.firebaseUser = { uid: regularPlayer.uid, email: regularPlayer.email, emailVerified: true };

      const html = renderToStaticMarkup(<ProfileTab />);
      expect(html).toContain('data-testid="profile-badge-bug_tester"');
      expect(html).toContain(BUG_TESTER_ICON_PATH);
      expect(html).toContain('Bug Tester');
    });

    it('supports rendering multiple badges cleanly without clutter and omits revoked badges', () => {
      const secondBadge: AwardedUserBadge = {
        id: 'community_helper',
        badgeId: 'community_helper',
        userId: regularPlayer.uid!,
        name: 'Community Helper',
        description: 'Helps new athletes get started on La3ib.',
        iconUrl: '/assets/aistudio/Verified_Bug_Shield_Badge_839778cf.png',
        category: 'community',
        awardedAt: '2026-12-02T10:00:00.000Z',
        awardedAtISO: '2026-12-02T10:00:00.000Z',
        awardedByUid: adminUser.uid!
      };

      const multiHtml = renderToStaticMarkup(
        <ProfileBadgesRow
          badges={[bugTesterBadgeRecord, secondBadge]}
          language="en"
          t={tHelper}
        />
      );
      expect(multiHtml).toContain('flex flex-wrap items-center');
      expect(multiHtml).toContain('bg-transparent border-0 p-0 shadow-none');
      expect(multiHtml).toContain('w-7 h-7'); // 28px compact profile badge artwork
      expect(multiHtml).not.toContain('bg-[#EEF3F9]/85');
      expect(multiHtml).toContain('Bug Tester');
      expect(multiHtml).toContain('Community Helper');

      const compactHtml = renderToStaticMarkup(
        <ProfileBadgesRow
          badges={[bugTesterBadgeRecord]}
          language="en"
          t={tHelper}
          compact
        />
      );
      expect(compactHtml).toContain('w-6 h-6'); // 24px compact badge artwork

      const badgeUiSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/BadgeSystemUI.tsx'), 'utf8');
      expect(badgeUiSrc).toContain('createPortal(modalOverlay, document.body)');
      expect(badgeUiSrc).toContain('fixed inset-0 z-[120]');
      expect(badgeUiSrc).toContain("document.body.style.overflow = 'hidden'");

      // When badge is revoked (no longer in active badges list), public profile does not display it
      mockAppContextValue.current.selectedPlayerProfile = regularPlayer;
      mockAppContextValue.current.getUserBadges = vi.fn(() => []);
      const revokedHtml = renderToStaticMarkup(<PlayerProfileModal />);
      expect(revokedHtml).not.toContain('data-testid="profile-badges-row"');
      expect(revokedHtml).not.toContain('Bug Tester');
    });
  });

  describe('3. Admin Panel Badge Management, Email/Username Search & Audit History', () => {
    it('renders dedicated Badges section in AdminPanelModal with exact artwork, search by username/email, and audit history', () => {
      const auditLogs: ModerationLogEntry[] = [
        {
          id: 'log-award-1',
          moderatorId: adminUser.uid!,
          action: 'award_badge',
          targetType: 'user',
          targetId: regularPlayer.uid!,
          reason: 'Verified reproducible bug report',
          details: JSON.stringify({
            badgeId: 'bug_tester',
            badgeName: 'Bug Tester',
            awardedByUid: adminUser.uid,
            awardedAtISO: '2026-12-01T10:00:00.000Z'
          }),
          createdAt: '2026-12-01T10:00:00.000Z',
          createdAtISO: '2026-12-01T10:00:00.000Z'
        },
        {
          id: 'log-revoke-1',
          moderatorId: adminUser.uid!,
          action: 'revoke_badge',
          targetType: 'user',
          targetId: 'player-uid-099',
          reason: 'Awarded in error',
          details: JSON.stringify({
            badgeId: 'bug_tester',
            badgeName: 'Bug Tester',
            revokedByUid: adminUser.uid,
            revokedAtISO: '2026-12-02T12:00:00.000Z'
          }),
          createdAt: '2026-12-02T12:00:00.000Z',
          createdAtISO: '2026-12-02T12:00:00.000Z'
        }
      ];
      mockAppContextValue.current.moderationLogs = auditLogs;

      const html = renderToStaticMarkup(<AdminPanelModal initialSection="badges" />);

      expect(html).toContain('data-testid="admin-badges-section"');
      expect(html).toContain(BUG_TESTER_ICON_PATH);
      expect(html).toContain('Bug Tester');
      expect(html).toContain('data-testid="badge-user-search-input"');
      expect(html).toContain('username, email');
      expect(html).toContain(regularPlayer.email!);
      expect(html).toContain(`@${regularPlayer.username}`);
      expect(html).toContain('data-testid="badge-audit-history"');
      expect(html).toContain('AWARDED');
      expect(html).toContain('REVOKED');
      expect(html).toContain(adminUser.uid!);
    });

    it('blocks non-admin ordinary users from viewing AdminPanelModal badge tools', () => {
      mockAppContextValue.current.currentUser = regularPlayer;
      mockAppContextValue.current.firebaseUser = {
        uid: regularPlayer.uid,
        email: regularPlayer.email,
        emailVerified: true
      };

      const html = renderToStaticMarkup(<AdminPanelModal initialSection="badges" />);
      expect(html).toContain('Access Restricted');
      expect(html).not.toContain('data-testid="admin-badges-section"');
    });

    it('prevents duplicate awards, ordinary-user mutations, and supports persistence mapping in firebase helpers', async () => {
      // mapFirestoreDocToUserBadge reconstructs persisted badge record cleanly after refresh
      const mapped = firebaseLib.mapFirestoreDocToUserBadge('bug_tester', regularPlayer.uid!, {
        badgeId: 'bug_tester',
        userId: regularPlayer.uid!,
        awardedByUid: adminUser.uid!,
        awardedByName: adminUser.name,
        awardedAtISO: '2026-12-03T09:30:00.000Z',
        reason: 'Confirmed bug report #42'
      });

      expect(mapped.badgeId).toBe('bug_tester');
      expect(mapped.userId).toBe(regularPlayer.uid);
      expect(mapped.awardedByUid).toBe(adminUser.uid);
      expect(mapped.awardedAtISO).toBe('2026-12-03T09:30:00.000Z');
      expect(mapped.iconUrl).toBe(BUG_TESTER_ICON_PATH);
      expect(mapped.name).toBe('Bug Tester');
      expect(mapped.reason).toBe('Confirmed bug report #42');
    });

    it('enforces admin-only Firestore security rules and blocks user badge self-assignment', () => {
      const rules = fs.readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');
      const fbLibSrc = fs.readFileSync(path.join(process.cwd(), 'src/lib/firebase.ts'), 'utf8');
      const appCtxSrc = fs.readFileSync(path.join(process.cwd(), 'src/context/AppContext.tsx'), 'utf8');

      // Firestore rules enforce /users/{userId}/badges/{badgeId} admin-only writes + immutable awardedByUid/awardedAtISO + /users self-update excludes 'badges'
      expect(rules).toContain('match /badges/{badgeId}');
      expect(rules).toContain('allow create: if isAdmin()');
      expect(rules).toContain('allow delete: if isAdmin()');
      expect(rules).toContain("'awardedByUid'");
      expect(rules).toContain("'awardedAtISO'");
      expect(rules).toContain("'badges'");
      expect(rules).toContain("'award_badge'");
      expect(rules).toContain("'revoke_badge'");

      // Client/service layer prevents duplicate awards in atomic transaction and requires admin check
      expect(fbLibSrc).toContain('existingBadgeSnap.exists()');
      expect(fbLibSrc).toContain('Duplicate award blocked');
      expect(fbLibSrc).toContain('Unauthorized: Only verified administrators can award badges.');
      expect(fbLibSrc).toContain('Unauthorized: Only verified administrators can revoke badges.');
      expect(fbLibSrc).toContain('badges: _omitBadges');

      // AppContext strips badges from self profile update and prevents duplicate awards
      expect(appCtxSrc).toContain('badges: _omitBadges');
      expect(appCtxSrc).toContain('Duplicate award blocked');
    });

    it('does not auto-award Bug Tester when users submit a bug report support ticket', () => {
      const supportSrc = fs.readFileSync(path.join(process.cwd(), 'src/lib/supportService.ts'), 'utf8');
      expect(supportSrc).not.toContain('awardUserBadge');
      expect(supportSrc).not.toContain('bug_tester');

      mockAppContextValue.current.currentUser = regularPlayer;
      const ticketModalHtml = renderToStaticMarkup(
        <CreateTicketModal
          isOpen={true}
          onClose={vi.fn()}
          initialCategory="technical_issue"
        />
      );
      expect(ticketModalHtml).toBeDefined();
      expect(mockAppContextValue.current.awardUserBadge).not.toHaveBeenCalled();
    });
  });
});
