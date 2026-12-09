import React, { createContext, useContext, useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { 
  Game, 
  GameParticipant,
  Court, 
  CourtBooking, 
  UserProfile, 
  AppNotification, 
  ChatMessage, 
  SportType, 
  KuwaitArea,
  ReportItem,
  AuthStatus,
  FriendRequest,
  FriendshipStatus,
  GameInvite,
  PlayerActivityStats,
  ReportReason,
  ReportStatus,
  ReportDocument,
  BlockedPlayerRecord,
  GamePayment,
  PaymentStatus,
  ModerationLogEntry,
  ModerationAction,
  DEFAULT_GUEST_AVATAR,
  resolvePlayerAvatar,
  PaymentLinkRequest,
  CostSharingMethod,
  GameCostSharing,
  getCostSharingMethods,
  isCostSharingMethodSelected,
  formatKuwaitMobile,
  ThemePreference,
  EffectiveTheme,
  AdminGameEditInput,
  AdminProfileModerationInput,
  AwardedUserBadge,
  isTicketUnreadByAdmin
} from '../types';
import { getBadgeDefinition, sanitizeBadgeReason } from '../config/badges';
import { subscribeAllTickets } from '../lib/supportService';
import { 
  CURRENT_USER, 
  INITIAL_GAMES, 
  MOCK_COURTS, 
  MOCK_PLAYERS, 
  INITIAL_NOTIFICATIONS, 
  INITIAL_CHATS 
} from '../data/mockData';
import { 
  subscribeToAuthState, 
  loginWithEmailPassword, 
  registerWithEmailPassword, 
  loginWithGoogle, 
  logoutUser, 
  createOrFetchUserProfile, 
  updateUserProfileInFirestore,
  createGameInFirestore,
  joinGameInFirestore,
  leaveGameInFirestore,
  applyGameParticipantJoin,
  applyGameParticipantLeave,
  updateGameInFirestore,
  cancelGameInFirestore,
  deleteGameInFirestore,
  getGameFromFirestore,
  subscribeToDiscoverGames,
  subscribeToMyGames,
  subscribeToGameChat,
  sendGameChatMessage,
  subscribeToNotifications,
  markNotificationAsRead as markNotificationAsReadInFirestore,
  markAllNotificationsAsRead as markAllNotificationsAsReadInFirestore,
  subscribeToPublicPlayers,
  fetchPublicPlayersFromFirestore,
  followPlayerInFirestore,
  unfollowPlayerInFirestore,
  subscribeToUserFollowing,
  subscribeToUserFollowers,
  sendFriendRequestInFirestore,
  cancelFriendRequestInFirestore,
  acceptFriendRequestInFirestore,
  declineFriendRequestInFirestore,
  subscribeToUserFriends,
  subscribeToIncomingFriendRequests,
  subscribeToOutgoingFriendRequests,
  fetchFriendProfiles,
  sendGameInviteInFirestore,
  cancelGameInviteInFirestore,
  declineGameInviteInFirestore,
  acceptGameInviteInFirestore,
  subscribeToGameInvitesForGame,
  subscribeToIncomingGameInvites,
  getPlayerActivityFromFirestore,
  calculatePlayerActivityStats,
  isGamePast,
  isFirebaseConfigured,
  blockPlayerInFirestore,
  unblockPlayerInFirestore,
  subscribeToBlockedPlayers,
  createReportInFirestore,
  checkIsAdminInFirestore,
  fetchReportsFromFirestore,
  subscribeToReportsInFirestore,
  reviewReportInFirestore,
  resolveReportInFirestore,
  dismissReportInFirestore,
  moderateCancelGameInFirestore,
  fetchModerationLogsFromFirestore,
  setAthleteOrganizingStatus as setAthleteOrganizingStatusInFirestore,
  logModerationAction,
  getGamePayment,
  initializeGamePayment,
  simulateGamePayment,
  simulateGameRefund,
  canTransitionPayment,
  sendPasswordReset,
  verifyResetCode,
  confirmResetPassword,
  extractAuthActionParams,
  clearAuthActionParams,
  auth,
  deleteCurrentUserAccount,
  reauthenticateCurrentUser,
  checkUsernameAvailability,
  requestPaymentLinkInFirestore,
  markPaymentLinkRequestHandledInFirestore,
  fetchGameWamdDetailsFromFirestore,
  uploadUserBanner,
  removeUserBanner,
  submitPlayerRatingInFirestore,
  fetchRatingsForGameAndRater,
  banPlayerInFirestore,
  unbanPlayerInFirestore,
  deletePlayerInFirestore,
  adminEditGameInFirestore,
  adminModeratePlayerProfileInFirestore,
  isGameExpiredKuwait,
  subscribeUserHostingLimit,
  setPendingRegistrationProfile,
  clearPendingRegistrationProfile,
  logAuthErrorSafely,
  mapFirebaseAuthError,
  ProfileInitializationError,
  isProfileInitializationError,
  AccountDeletedError,
  isAccountDeletedError,
  fetchUserBadgesFromFirestore,
  subscribeToUserBadges,
  awardUserBadgeInFirestore,
  revokeUserBadgeInFirestore,
  subscribeToUserModeration,
  subscribeToAllUserModeration,
  subscribeToAccountLifecycle
} from '../lib/firebase';
import {
  evaluateAccountLifecycle
} from '../lib/accountLifecycle';
import {
  evaluateModerationStatus,
  mergeModerationIntoProfile,
  type UserModerationRecord
} from '../lib/userModeration';
import type { User as FirebaseUser } from 'firebase/auth';
import confetti from 'canvas-confetti';
import { resolveGameLocation, coordinatesToLatLng } from '../lib/location';
import { isLocationInKuwait } from '../lib/kuwaitGeo';
import {
  SUPPORTED_SPORTS,
  SUPPORTED_SKILL_LEVELS,
  calculateFlooredPerPlayerShareKWD,
  extractExplicitLatLng,
  isEndTimeAfterStartTime,
  isValidCalendarDate,
  parseTimeToMinutes,
  validateCostSharing,
  validateGameInput
} from '../lib/gameValidation';
import {
  HostingLimitRecord,
  computeNextHostingLimitWrite,
  fetchAuthoritativeServerTimeOffset
} from '../config/hostingLimits';

export const GUEST_USER: UserProfile = {
  id: 'guest',
  uid: 'guest',
  name: 'Guest',
  nameAr: 'زائر',
  username: 'guest',
  avatar: DEFAULT_GUEST_AVATAR,
  photoURL: undefined,
  bannerUrl: undefined,
  area: 'Kuwait City',
  bio: '',
  favoriteSports: ['Football', 'Padel'],
  skills: { Football: 'Casual', Padel: 'Casual' },
  gamesPlayed: 0,
  gamesHosted: 0,
  attendanceRate: 100,
  isOrganizer: false,
  isAdmin: false,
  isDemoUser: false,
  privacy: { showAge: false, showPhone: false, allowDirectInvites: false }
};

interface AppContextType {
  currentUser: UserProfile;
  players: UserProfile[];
  isPlayersLoading: boolean;
  playersError: string | null;
  refetchPlayers: () => void;
  games: Game[];
  myGames: Game[];
  isGamesLoading: boolean;
  isMyGamesLoading: boolean;
  gamesError: string | null;
  myGamesError: string | null;
  refetchGames: () => void;
  courts: Court[];
  myBookings: CourtBooking[];
  notifications: AppNotification[];
  chats: Record<string, ChatMessage[]>;
  reports: ReportItem[];
  
  // Auth state & actions
  authStatus: AuthStatus;
  firebaseUser: FirebaseUser | null;
  isDemoActive: boolean;
  authModalOpen: boolean;
  setAuthModalOpen: (open: boolean) => void;
  authModalMode: 'login' | 'register' | 'forgot_password';
  setAuthModalMode: (mode: 'login' | 'register' | 'forgot_password') => void;
  loginWithEmail: (email: string, pass: string) => Promise<void>;
  registerWithEmail: (email: string, pass: string, displayName: string, area?: KuwaitArea) => Promise<void>;
  loginWithGoogleAuth: () => Promise<void>;
  needsProfileRecovery: boolean;
  profileRecoveryError: string | null;
  deletedAccountNotice: string | null;
  clearDeletedAccountNotice: () => void;
  completeProfileRecovery: (info?: { name?: string; area?: KuwaitArea }) => Promise<void>;
  logout: () => Promise<void>;
  continueAsDemo: () => Promise<boolean>;
  sendPasswordResetEmailAction: (email: string) => Promise<void>;
  verifyResetCodeAction: (code: string) => Promise<string>;
  confirmResetPasswordAction: (code: string, newPass: string) => Promise<void>;
  resetPasswordModalOpen: boolean;
  setResetPasswordModalOpen: (open: boolean) => void;
  resetPasswordActionCode: string | null;
  setResetPasswordActionCode: (code: string | null) => void;
  deleteAccountAction: (reauthPassword?: string) => Promise<void>;
  reauthenticateAction: (password?: string) => Promise<void>;
  checkUsername: (username: string) => Promise<{ available: boolean; error?: string }>;

  // Navigation & filters
  activeTab: 'home' | 'community' | 'discover' | 'map' | 'games' | 'players' | 'profile' | 'admin' | 'book-directly' | 'guidelines';
  setActiveTab: (tab: 'home' | 'community' | 'discover' | 'map' | 'games' | 'players' | 'profile' | 'admin' | 'book-directly' | 'guidelines') => void;
  profileSubView: 'profile' | 'settings';
  setProfileSubView: (view: 'profile' | 'settings') => void;
  openSettings: () => void;
  selectedArea: KuwaitArea | 'All Kuwait';
  setSelectedArea: (area: KuwaitArea | 'All Kuwait') => void;
  selectedSport: SportType | 'All';
  setSelectedSport: (sport: SportType | 'All') => void;
  language: 'en' | 'ar';
  setLanguage: (lang: 'en' | 'ar') => void;
  themePreference: ThemePreference;
  effectiveTheme: EffectiveTheme;
  setThemePreference: (pref: ThemePreference) => void;
  t: (en: string, ar: string) => string;
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  isSidebarOpen: boolean;
  setIsSidebarOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  isDesktopSidebarCollapsed: boolean;
  setIsDesktopSidebarCollapsed: (collapsed: boolean) => void;
  toggleDesktopSidebar: () => void;

  // Active Modals & Pre-fills
  bookingModalOpen: boolean;
  setBookingModalOpen: (open: boolean) => void;
  selectedCourtForBooking: Court | null;
  setSelectedCourtForBooking: (court: Court | null) => void;
  
  createGameModalOpen: boolean;
  setCreateGameModalOpen: (open: boolean) => void;
  createGamePrefill: Partial<Game> | null;
  setCreateGamePrefill: (prefill: Partial<Game> | null) => void;
  
  selectedGameForDetail: Game | null;
  setSelectedGameForDetail: (game: Game | null) => void;
  
  selectedGameForJoin: Game | null;
  setSelectedGameForJoin: (game: Game | null) => void;

  selectedPlayerProfile: UserProfile | null;
  setSelectedPlayerProfile: (player: UserProfile | null) => void;

  notificationsModalOpen: boolean;
  setNotificationsModalOpen: (open: boolean) => void;

  safetyModalOpen: boolean;
  setSafetyModalOpen: (open: boolean) => void;

  adminModalOpen: boolean;
  setAdminModalOpen: (open: boolean) => void;

  supportDashboardOpen: boolean;
  setSupportDashboardOpen: (open: boolean) => void;
  unreadSupportTicketsCount: number;

  // Daily Hosting Limit & Cooldown state
  hostingLimitRecord: HostingLimitRecord | null;
  serverTimeOffsetMs: number;
  authoritativeNowMs: number;
  refreshServerTimeOffset: () => Promise<number>;

  // Actions
  bookCourtViaLi3ib: (court: Court, slot: { id: string; date: string; startTime: string; endTime: string; priceKWD: number }) => CourtBooking;
  postBookingAsGame: (booking: CourtBooking) => void;
  createGame: (gameData: Omit<Game, 'id' | 'createdAt' | 'organizer' | 'participants'>) => Promise<Game>;
  joinGame: (gameId: string, paymentMethod?: 'KNET' | 'Apple Pay' | 'Credit Card') => Promise<boolean>;
  leaveGame: (gameId: string) => Promise<boolean>;
  sendChatMessage: (gameId: string, text: string, isAnnouncement?: boolean) => Promise<void>;
  followingUserIds: Set<string>;
  followerUserIds: Set<string>;
  followersList: UserProfile[];
  followingList: UserProfile[];
  isFollowingUser: (userId: string) => boolean;
  isFollowActionLoading: (userId: string) => boolean;
  followPlayer: (targetUserId: string) => Promise<void>;
  unfollowPlayer: (targetUserId: string) => Promise<void>;
  toggleFollowPlayer: (userId: string) => Promise<void>;

  // Friends & Friend Requests (Step 3)
  friendIds: Set<string>;
  incomingFriendRequests: FriendRequest[];
  outgoingFriendRequestIds: Set<string>;
  friendsList: UserProfile[];
  isFriendActionLoading: (userId: string) => boolean;
  getFriendshipStatus: (userId: string) => FriendshipStatus;
  sendFriendRequest: (targetUserId: string) => Promise<void>;
  cancelFriendRequest: (targetUserId: string) => Promise<void>;
  acceptFriendRequest: (requesterId: string) => Promise<void>;
  declineFriendRequest: (requesterId: string) => Promise<void>;

  // Game Invites (Step 4)
  incomingGameInvites: GameInvite[];
  isGameInviteLoading: (gameId: string, inviteeId: string) => boolean;
  sendGameInvite: (gameId: string, inviteeId: string) => Promise<void>;
  cancelGameInvite: (gameId: string, inviteeId: string) => Promise<void>;
  acceptGameInvite: (gameId: string) => Promise<void>;
  declineGameInvite: (gameId: string) => Promise<void>;
  getGameInvitesForGame: (gameId: string) => Record<string, GameInvite>;

  // Blocking & Reporting (Step 6)
  blockedUserIds: Set<string>;
  blockedPlayersList: UserProfile[];
  isPlayerBlocked: (userId: string) => boolean;
  isBlockActionLoading: (userId: string) => boolean;
  blockPlayer: (blockedUserId: string) => Promise<void>;
  unblockPlayer: (blockedUserId: string) => Promise<void>;
  submitReport: (report: {
    reportedUserId?: string;
    reportedGameId?: string;
    reason: ReportReason;
    details?: string;
  }) => Promise<void>;

  // Payment Architecture (Step 1)
  getGamePayment: (gameId: string, userId: string) => Promise<GamePayment | null>;
  initializeGamePayment: (gameId: string, userId: string) => Promise<GamePayment>;
  simulateGamePayment: (gameId: string, userId: string) => Promise<GamePayment>;
  simulateGameRefund: (gameId: string, userId: string) => Promise<GamePayment>;

  confirmAttendance: (gameId: string, attended: boolean) => void;
  cancelGame: (gameId: string, reason?: string) => Promise<void> | void;
  updateGame: (gameId: string, updates: Partial<Game>) => Promise<void> | void;
  markNotificationRead: (id: string) => void;
  markAllNotificationsRead: () => void;
  reportItem: (id: string, type: 'game' | 'user', reason: string) => void;
  updateCurrentUserProfile: (updates: Partial<UserProfile>) => void;
  loadPlayerActivity: (userId: string) => Promise<PlayerActivityStats>;

  // Admin & Moderation Backend
  moderationReports: ReportDocument[];
  isModerationLoading: boolean;
  moderationLogs: ModerationLogEntry[];
  reviewModerationReport: (reportId: string) => Promise<void>;
  resolveModerationReport: (reportId: string, resolution: string, reason?: string) => Promise<void>;
  dismissModerationReport: (reportId: string, reason?: string) => Promise<void>;
  moderateGameCancellation: (gameId: string, reason: string, reportId?: string) => Promise<void>;
  refreshModerationQueue: () => Promise<void>;
  setAthleteOrganizingStatus: (userId: string, canOrganize: boolean, reason?: string) => Promise<void>;
  banPlayer: (userId: string, options: { reason?: string; isPermanent: boolean; expiresAt?: string | null }) => Promise<void>;
  unbanPlayer: (userId: string, reason?: string) => Promise<void>;
  deletePlayer: (
    userId: string,
    confirmation: string,
    reason?: string
  ) => Promise<{
    authCleanupStatus?: string;
    authCleanupMessage?: string;
    storageDeletedCount?: number;
  } | void>;
  adminEditGame: (gameId: string, updates: AdminGameEditInput, reason?: string) => Promise<Game>;
  adminModeratePlayerProfile: (targetUserId: string, updates: AdminProfileModerationInput, reason?: string) => Promise<void>;
  isAccountBanned: boolean;
  pendingInviteGameId: string | null;
  setPendingInviteGameId: (id: string | null) => void;

  // Payment Link Requests (Cost Sharing)
  paymentLinkRequests: Record<string, PaymentLinkRequest[]>;
  requestPaymentLink: (gameId: string) => Promise<PaymentLinkRequest>;
  markPaymentLinkRequestHandled: (gameId: string, requesterId: string) => Promise<void>;
  getPaymentLinkRequests: (gameId: string) => PaymentLinkRequest[];
  getGameWamdPhoneNumber: (gameId: string) => Promise<string | null>;

  // Profile Banner & 5-Star Ratings (Stage 2)
  updateUserBanner: (file: File) => Promise<string>;
  removeUserBannerAction: () => Promise<void>;
  submitPlayerRating: (gameId: string, targetUserId: string, rating: number, sport?: SportType) => Promise<boolean>;
  getUserGameRatings: (gameId: string) => Promise<Record<string, number>>;

  // Official Profile Badges System
  userBadgesMap: Record<string, AwardedUserBadge[]>;
  getUserBadges: (userId: string) => AwardedUserBadge[];
  loadUserBadges: (userId: string, force?: boolean) => Promise<AwardedUserBadge[]>;
  awardUserBadge: (targetUserId: string, badgeId: string, reason?: string) => Promise<AwardedUserBadge>;
  revokeUserBadge: (targetUserId: string, badgeId: string, reason?: string) => Promise<void>;

  // Interactive Onboarding Tutorial
  isTutorialOpen: boolean;
  setIsTutorialOpen: (open: boolean) => void;
  tutorialStep: number;
  setTutorialStep: React.Dispatch<React.SetStateAction<number>>;
  startTutorial: (isPreview?: boolean) => void;
  skipTutorial: () => void;
  completeTutorial: () => void;
  isNewlyRegistered: boolean;
  setIsNewlyRegistered: (val: boolean) => void;
  isTutorialPreview: boolean;
}

export const getOnboardingStorageKey = (uid: string): string => `la3ib_onboarding_${uid}_v1`;

export function shouldAutoStartOnboarding(params: {
  authStatus: AuthStatus;
  firebaseUid?: string | null;
  loadedProfileUid?: string | null;
  currentUser: UserProfile | null;
  needsProfileRecovery: boolean;
  isAccountBanned: boolean;
  authModalOpen: boolean;
  evaluatedUid: string | null;
  completedLocally: boolean;
}): boolean {
  const {
    authStatus,
    firebaseUid,
    loadedProfileUid,
    currentUser,
    needsProfileRecovery,
    isAccountBanned,
    authModalOpen,
    evaluatedUid,
    completedLocally
  } = params;

  if (authStatus !== 'authenticated') return false;
  if (!firebaseUid || firebaseUid === 'guest') return false;
  if (loadedProfileUid !== firebaseUid) return false;
  if (!currentUser || currentUser.id === 'guest') return false;
  if ((currentUser.uid || currentUser.id) !== firebaseUid) return false;
  if (needsProfileRecovery || isAccountBanned || authModalOpen) return false;
  if (evaluatedUid === firebaseUid) return false;
  if (completedLocally) return false;

  return currentUser.onboardingCompleted === false;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [authStatus, setAuthStatus] = useState<AuthStatus>('loading');
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalMode, setAuthModalMode] = useState<'login' | 'register' | 'forgot_password'>('login');
  const [resetPasswordModalOpen, setResetPasswordModalOpen] = useState(false);
  const [resetPasswordActionCode, setResetPasswordActionCode] = useState<string | null>(null);
  const [isDemoActive, setIsDemoActive] = useState(false);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const toggleSidebar = () => setIsSidebarOpen(prev => !prev);

  const [isDesktopSidebarCollapsed, setIsDesktopSidebarCollapsedState] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('la3ib_desktop_sidebar_collapsed');
      if (saved !== null) {
        return saved === 'true';
      }
    } catch {
      // ignore
    }
    return false; // Expanded by default on first visit
  });

  const setIsDesktopSidebarCollapsed = (collapsed: boolean) => {
    setIsDesktopSidebarCollapsedState(collapsed);
    try {
      localStorage.setItem('la3ib_desktop_sidebar_collapsed', String(collapsed));
    } catch {
      // ignore
    }
  };

  const toggleDesktopSidebar = () => {
    setIsDesktopSidebarCollapsedState(prev => {
      const next = !prev;
      try {
        localStorage.setItem('la3ib_desktop_sidebar_collapsed', String(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  // Detect Firebase action URL parameters (e.g. ?mode=resetPassword&oobCode=XYZ)
  useEffect(() => {
    const { mode, oobCode } = extractAuthActionParams();
    if (mode && mode.toLowerCase() === 'resetpassword' && oobCode) {
      setResetPasswordActionCode(oobCode);
      setResetPasswordModalOpen(true);
    }
  }, []);

  const [currentUser, setCurrentUser] = useState<UserProfile>(GUEST_USER);
  const [loadedProfileUid, setLoadedProfileUid] = useState<string | null>(null);
  const [needsProfileRecovery, setNeedsProfileRecovery] = useState<boolean>(false);
  const [profileRecoveryError, setProfileRecoveryError] = useState<string | null>(null);
  const [deletedAccountNotice, setDeletedAccountNotice] = useState<string | null>(null);
  const [isTutorialOpen, setIsTutorialOpen] = useState(false);
  const [tutorialStep, setTutorialStep] = useState(0);
  const [isNewlyRegistered, setIsNewlyRegistered] = useState(false);
  const [isTutorialPreview, setIsTutorialPreview] = useState(false);
  const authSyncSeqRef = useRef<number>(0);
  const activeAuthUidRef = useRef<string | null>(null);
  const evaluatedOnboardingUidRef = useRef<string | null>(null);
  const languageRef = useRef<'en' | 'ar'>('en');

  const [currentUserModeration, setCurrentUserModeration] = useState<UserModerationRecord | null>(null);
  const [allUserModerationMap, setAllUserModerationMap] = useState<Record<string, UserModerationRecord>>({});
  const [demoPlayers, setDemoPlayers] = useState<UserProfile[]>(MOCK_PLAYERS);
  const [firestorePlayers, setFirestorePlayers] = useState<UserProfile[]>([]);
  const [isPlayersLoading, setIsPlayersLoading] = useState<boolean>(false);
  const [playersError, setPlayersError] = useState<string | null>(null);
  const [playersRefreshKey, setPlayersRefreshKey] = useState<number>(0);

  // Daily Hosting Limit & Cooldown State (authoritative Firestore doc + server clock offset)
  const [firestoreHostingLimitRecord, setFirestoreHostingLimitRecord] = useState<HostingLimitRecord | null>(null);
  const [demoHostingLimitRecord, setDemoHostingLimitRecord] = useState<HostingLimitRecord | null>(null);
  const [serverTimeOffsetMs, setServerTimeOffsetMs] = useState<number>(0);
  const [clockTickMs, setClockTickMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const timer = window.setInterval(() => {
      setClockTickMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const authoritativeNowMs =
    clockTickMs + (Number.isFinite(serverTimeOffsetMs) ? serverTimeOffsetMs : 0);

  const isAccountBanned = useMemo(() => {
    if (!currentUser || currentUser.id === 'guest') return false;
    return evaluateModerationStatus(currentUserModeration, currentUser, authoritativeNowMs).isBanned;
  }, [currentUser, currentUserModeration, authoritativeNowMs]);

  const hostingLimitRecord =
    authStatus === 'authenticated' && !isDemoActive
      ? firestoreHostingLimitRecord
      : demoHostingLimitRecord;

  const refreshServerTimeOffset = async (): Promise<number> => {
    const offset = await fetchAuthoritativeServerTimeOffset();
    setServerTimeOffsetMs(offset);
    setClockTickMs(Date.now());
    return offset;
  };

  // Scalable Blocked Players State (Step 6): Demo Mode vs Cloud Firestore
  const [demoBlockedUserIds, setDemoBlockedUserIds] = useState<Set<string>>(() => new Set());
  const [firestoreBlockedUserIds, setFirestoreBlockedUserIds] = useState<Set<string>>(() => new Set());
  const [blockActionLoadingMap, setBlockActionLoadingMap] = useState<Record<string, boolean>>({});

  const blockedUserIds = authStatus === 'authenticated' ? firestoreBlockedUserIds : demoBlockedUserIds;

  // Scalable Following State: Demo Mode vs Cloud Firestore
  const [demoFollowingIds, setDemoFollowingIds] = useState<Set<string>>(() => new Set());
  const [firestoreFollowingIds, setFirestoreFollowingIds] = useState<Set<string>>(() => new Set());
  const [followingLoadingMap, setFollowingLoadingMap] = useState<Record<string, boolean>>({});

  const rawFollowingUserIds = authStatus === 'authenticated' ? firestoreFollowingIds : demoFollowingIds;
  const followingUserIds = useMemo(() => {
    const filtered = new Set<string>();
    rawFollowingUserIds.forEach(id => {
      if (!blockedUserIds.has(id)) filtered.add(id);
    });
    return filtered;
  }, [rawFollowingUserIds, blockedUserIds]);

  // Scalable Followers State: Demo Mode vs Cloud Firestore
  const [demoFollowerIds, setDemoFollowerIds] = useState<Set<string>>(() => new Set(['player-1', 'player-2', 'player-3']));
  const [firestoreFollowerIds, setFirestoreFollowerIds] = useState<Set<string>>(() => new Set());

  const rawFollowerUserIds = authStatus === 'authenticated' ? firestoreFollowerIds : demoFollowerIds;
  const followerUserIds = useMemo(() => {
    const filtered = new Set<string>();
    rawFollowerUserIds.forEach(id => {
      if (!blockedUserIds.has(id)) filtered.add(id);
    });
    return filtered;
  }, [rawFollowerUserIds, blockedUserIds]);

  // Scalable Friends & Friend Requests State: Demo Mode vs Cloud Firestore
  const [demoFriendIds, setDemoFriendIds] = useState<Set<string>>(() => new Set(['player-3']));
  const [firestoreFriendIds, setFirestoreFriendIds] = useState<Set<string>>(() => new Set());
  const [demoIncomingRequests, setDemoIncomingRequests] = useState<FriendRequest[]>(() => [
    {
      id: 'req-demo-1',
      requesterId: 'player-2',
      recipientId: CURRENT_USER.id,
      createdAt: new Date(Date.now() - 3600000 * 2).toISOString(),
      status: 'pending',
      requesterName: 'Ali Al-Mutawa',
      requesterUsername: 'alialmutawa',
      requesterAvatar: 'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?auto=format&fit=crop&w=300&q=80',
      requesterArea: 'Salmiya',
      requesterSports: ['Padel', 'Football'],
      requesterSkills: { Padel: 'Advanced', Football: 'Intermediate' }
    }
  ]);
  const [firestoreIncomingRequests, setFirestoreIncomingRequests] = useState<FriendRequest[]>([]);
  const [demoOutgoingRequests, setDemoOutgoingRequests] = useState<Set<string>>(() => new Set());
  const [firestoreOutgoingRequests, setFirestoreOutgoingRequests] = useState<Set<string>>(() => new Set());
  const [friendLoadingMap, setFriendLoadingMap] = useState<Record<string, boolean>>({});
  const [firestoreFriendsList, setFirestoreFriendsList] = useState<UserProfile[]>([]);

  const rawFriendIds = authStatus === 'authenticated' ? firestoreFriendIds : demoFriendIds;
  const friendIds = useMemo(() => {
    const filtered = new Set<string>();
    rawFriendIds.forEach(id => {
      if (!blockedUserIds.has(id)) filtered.add(id);
    });
    return filtered;
  }, [rawFriendIds, blockedUserIds]);

  const rawIncomingRequests = authStatus === 'authenticated' ? firestoreIncomingRequests : demoIncomingRequests;
  const incomingFriendRequests = useMemo(() => {
    return rawIncomingRequests.filter(req => !blockedUserIds.has(req.requesterId));
  }, [rawIncomingRequests, blockedUserIds]);

  const rawOutgoingRequests = authStatus === 'authenticated' ? firestoreOutgoingRequests : demoOutgoingRequests;
  const outgoingFriendRequestIds = useMemo(() => {
    const filtered = new Set<string>();
    rawOutgoingRequests.forEach(id => {
      if (!blockedUserIds.has(id)) filtered.add(id);
    });
    return filtered;
  }, [rawOutgoingRequests, blockedUserIds]);

  const rawFriendsList = authStatus === 'authenticated'
    ? firestoreFriendsList
    : demoPlayers.filter(p => demoFriendIds.has(p.id));
  const friendsList = useMemo(() => {
    return rawFriendsList.filter(p => !blockedUserIds.has(p.id) && (p.uid ? !blockedUserIds.has(p.uid) : true));
  }, [rawFriendsList, blockedUserIds]);



  // Game Invites State: Demo Mode vs Cloud Firestore (Step 4)
  const [demoIncomingInvites, setDemoIncomingInvites] = useState<GameInvite[]>(() => [
    {
      id: CURRENT_USER.id,
      gameId: 'game-1',
      inviterId: 'player-1',
      inviteeId: CURRENT_USER.id,
      status: 'pending',
      createdAt: new Date(Date.now() - 3600000 * 3).toISOString(),
      gameTitle: 'Friday Night Football 7v7',
      gameSport: 'Football',
      gameDate: '2026-10-02',
      gameStartTime: '20:00',
      gameCourtName: 'Mishref Public Arena',
      gameArea: 'Mishref',
      gamePricePerPlayerKWD: 2.500,
      inviterName: 'Hamad Al-Kandari',
      inviterAvatar: 'https://images.unsplash.com/photo-1500648767791-00dcc994a43e?auto=format&fit=crop&w=300&q=80',
      inviteeName: CURRENT_USER.name,
      inviteeAvatar: CURRENT_USER.avatar
    }
  ]);
  const [firestoreIncomingInvites, setFirestoreIncomingInvites] = useState<GameInvite[]>([]);
  // Map of gameId -> Record<inviteeId, GameInvite>
  const [gameInvitesMap, setGameInvitesMap] = useState<Record<string, Record<string, GameInvite>>>({});
  const [inviteActionLoadingMap, setInviteActionLoadingMap] = useState<Record<string, boolean>>({});

  const rawIncomingInvites = authStatus === 'authenticated' ? firestoreIncomingInvites : demoIncomingInvites;
  const incomingGameInvites = useMemo(() => {
    return rawIncomingInvites.filter(inv => !blockedUserIds.has(inv.inviterId));
  }, [rawIncomingInvites, blockedUserIds]);

  // Demo Mode Payments Storage (Step 1 - Provider-Agnostic Payment Architecture)
  const [demoPayments, setDemoPayments] = useState<Record<string, Record<string, GamePayment>>>(() => ({}));

  // In-flight join concurrency guard to prevent duplicate concurrent clicks on the same client
  const inFlightJoinsRef = useRef<Set<string>>(new Set());

  const refetchPlayers = () => {
    setPlayersRefreshKey(k => k + 1);
  };

  // Merge authoritative /userModeration records into real Firestore player profiles
  const enrichedFirestorePlayers = useMemo(() => {
    return firestorePlayers.map((p) => {
      const key = p.uid || p.id;
      const modRecord = allUserModerationMap[key] || allUserModerationMap[p.id] || null;
      const normalized = { ...p, isDemoUser: Boolean(p.isDemoUser) };
      return modRecord
        ? mergeModerationIntoProfile(normalized, modRecord, authoritativeNowMs)
        : normalized;
    });
  }, [firestorePlayers, allUserModerationMap, authoritativeNowMs]);

  // Base list of all loaded players before blocking filter
  const allKnownPlayers = useMemo(() => {
    const taggedDemoPlayers = demoPlayers.map(m => ({ ...m, isDemoUser: true }));
    return authStatus === 'authenticated'
      ? (enrichedFirestorePlayers.length > 0
          ? [
              ...enrichedFirestorePlayers,
              ...taggedDemoPlayers.filter(m => m.id !== 'user-current' && !enrichedFirestorePlayers.some(f => f.id === m.id || f.username === m.username))
            ]
          : taggedDemoPlayers.filter(m => m.id !== 'user-current'))
      : taggedDemoPlayers;
  }, [authStatus, enrichedFirestorePlayers, demoPlayers]);

  // Authenticated & Demo Mode: Exclude current user, dummy placeholders, and blocked users from normal player discovery and listings
  const players = useMemo(() => {
    const currentId = currentUser?.uid || currentUser?.id;
    return allKnownPlayers.filter(p => {
      if (p.id === 'user-current') return false;
      if (currentId && (p.id === currentId || (p.uid && p.uid === currentId))) return false;
      if (blockedUserIds.has(p.id)) return false;
      if (p.uid && blockedUserIds.has(p.uid)) return false;
      return true;
    });
  }, [allKnownPlayers, blockedUserIds, currentUser]);

  // Blocked players management list (used in user profile/settings)
  const blockedPlayersList = useMemo(() => {
    const list: UserProfile[] = [];
    blockedUserIds.forEach(id => {
      const match = allKnownPlayers.find(p => p.id === id || p.uid === id);
      if (match) {
        list.push(match);
      } else {
        list.push({
          id,
          uid: id,
          name: `Player (${id.slice(0, 6)})`,
          username: `player_${id.slice(0, 5)}`,
          avatar: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=300&q=80',
          area: 'Kuwait City',
          bio: '',
          favoriteSports: ['Football'],
          skills: {},
          gamesPlayed: 0,
          gamesHosted: 0,
          attendanceRate: 100,
          privacy: { showAge: false, showPhone: false, allowDirectInvites: false }
        });
      }
    });
    return list;
  }, [allKnownPlayers, blockedUserIds]);

  // Following list with full profiles
  const followingList = useMemo(() => {
    const list: UserProfile[] = [];
    followingUserIds.forEach(id => {
      if (blockedUserIds.has(id)) return;
      const match = allKnownPlayers.find(p => p.id === id || p.uid === id);
      if (match) {
        list.push(match);
      } else {
        list.push({
          id,
          uid: id,
          name: `Athlete (${id.slice(0, 6)})`,
          username: `athlete_${id.slice(0, 5)}`,
          avatar: DEFAULT_GUEST_AVATAR,
          area: 'Kuwait City',
          bio: '',
          favoriteSports: ['Football'],
          skills: {},
          gamesPlayed: 0,
          gamesHosted: 0,
          attendanceRate: 100,
          privacy: { showAge: false, showPhone: false, allowDirectInvites: false }
        });
      }
    });
    return list;
  }, [allKnownPlayers, followingUserIds, blockedUserIds]);

  // Followers list with full profiles
  const followersList = useMemo(() => {
    const list: UserProfile[] = [];
    followerUserIds.forEach(id => {
      if (blockedUserIds.has(id)) return;
      const match = allKnownPlayers.find(p => p.id === id || p.uid === id);
      if (match) {
        list.push(match);
      } else {
        list.push({
          id,
          uid: id,
          name: `Athlete (${id.slice(0, 6)})`,
          username: `athlete_${id.slice(0, 5)}`,
          avatar: DEFAULT_GUEST_AVATAR,
          area: 'Kuwait City',
          bio: '',
          favoriteSports: ['Football'],
          skills: {},
          gamesPlayed: 0,
          gamesHosted: 0,
          attendanceRate: 100,
          privacy: { showAge: false, showPhone: false, allowDirectInvites: false }
        });
      }
    });
    return list;
  }, [allKnownPlayers, followerUserIds, blockedUserIds]);
  
  // Data source separation: demoGames for Demo Mode vs firestoreGames for Authenticated Mode
  const [demoGames, setDemoGames] = useState<Game[]>(() => {
    const saved = localStorage.getItem('la3ib_games');
    return saved ? JSON.parse(saved) : INITIAL_GAMES;
  });
  const [firestoreGames, setFirestoreGames] = useState<Game[]>([]);
  const [isGamesLoading, setIsGamesLoading] = useState<boolean>(false);
  const [gamesError, setGamesError] = useState<string | null>(null);
  const [gamesRefreshKey, setGamesRefreshKey] = useState<number>(0);

  const refetchGames = () => {
    setGamesRefreshKey(k => k + 1);
  };

  // Authenticated Mode reads real Firestore games; Demo Mode reads mock/localStorage games
  const games = authStatus === 'authenticated' ? firestoreGames : demoGames;

  // Real-time user-specific games for My Games section
  const [myFirestoreGames, setMyFirestoreGames] = useState<Game[]>([]);
  const [isMyGamesLoading, setIsMyGamesLoading] = useState<boolean>(false);
  const [myGamesError, setMyGamesError] = useState<string | null>(null);

  // Authenticated Mode: real Cloud Firestore games (organized or joined)
  // Demo Mode: isolated local demo games (organized or joined by current demo user)
  // Unauthenticated Mode: empty list (protects private user games from being shown or queried)
  const myGames = authStatus === 'authenticated'
    ? myFirestoreGames
    : (authStatus === 'demo'
        ? demoGames.filter(g => {
            const uid = currentUser.uid || currentUser.id;
            return g.organizer.id === uid || (g as any).organizerId === uid || 
              (Array.isArray(g.participantIds) ? g.participantIds.includes(uid) : g.participants.some(p => p.userId === uid));
          })
        : []
      );

  const setGames: React.Dispatch<React.SetStateAction<Game[]>> = (action) => {
    if (authStatus === 'authenticated') {
      setFirestoreGames(action);
    } else {
      setDemoGames(action);
    }
  };

  const [courts] = useState<Court[]>(MOCK_COURTS);

  // Subscribe to real-time Cloud Firestore discoverable games when authenticated
  useEffect(() => {
    if (authStatus !== 'authenticated') {
      setIsGamesLoading(false);
      setGamesError(null);
      return;
    }

    console.log('[AppContext] Setting up real-time onSnapshot listener for games (status == "Open")...');
    setIsGamesLoading(true);
    setGamesError(null);
    let isSubscribed = true;

    // Safety timeout: 12 seconds so page never remains stuck loading indefinitely
    const timeoutId = setTimeout(() => {
      if (isSubscribed) {
        setIsGamesLoading((loading) => {
          if (loading) {
            console.warn('[AppContext] Firestore games initial load timeout reached. Stopping loading state.');
            return false;
          }
          return false;
        });
      }
    }, 12000);

    const unsubscribe = subscribeToDiscoverGames(
      (realGames) => {
        if (!isSubscribed) return;
        clearTimeout(timeoutId);
        setFirestoreGames(realGames);
        setIsGamesLoading(false);
        setGamesError(null);
      },
      (err) => {
        if (!isSubscribed) return;
        clearTimeout(timeoutId);
        console.error('[AppContext] Error in games onSnapshot listener:', err);
        setIsGamesLoading(false);
        setGamesError(err?.message || 'Failed to load games from Cloud Firestore.');
      }
    );

    return () => {
      isSubscribed = false;
      clearTimeout(timeoutId);
      unsubscribe();
    };
  }, [authStatus, gamesRefreshKey]);

  // Subscribe to real-time Cloud Firestore My Games for the authenticated user
  useEffect(() => {
    if (authStatus !== 'authenticated' || !firebaseUser?.uid) {
      setMyFirestoreGames([]);
      setIsMyGamesLoading(false);
      setMyGamesError(null);
      return;
    }

    console.log('[AppContext] Setting up real-time onSnapshot listener for My Games (user:', firebaseUser.uid, ')...');
    setIsMyGamesLoading(true);
    setMyGamesError(null);
    let isSubscribed = true;

    // Safety timeout: 12 seconds so page never remains stuck loading indefinitely
    const timeoutId = setTimeout(() => {
      if (isSubscribed) {
        setIsMyGamesLoading((loading) => {
          if (loading) {
            console.warn('[AppContext] Firestore My Games initial load timeout reached. Stopping loading state.');
            return false;
          }
          return false;
        });
      }
    }, 12000);

    const unsubscribe = subscribeToMyGames(
      firebaseUser.uid,
      (userGames) => {
        if (!isSubscribed) return;
        clearTimeout(timeoutId);
        setMyFirestoreGames(userGames);
        setIsMyGamesLoading(false);
        setMyGamesError(null);
      },
      (err) => {
        if (!isSubscribed) return;
        clearTimeout(timeoutId);
        console.error('[AppContext] Error in My Games onSnapshot listener:', err);
        setIsMyGamesLoading(false);
        setMyGamesError(err?.message || 'Failed to load My Games from Cloud Firestore.');
      }
    );

    return () => {
      isSubscribed = false;
      clearTimeout(timeoutId);
      unsubscribe();
    };
  }, [authStatus, firebaseUser?.uid, gamesRefreshKey]);

  // Subscribe to real-time Cloud Firestore public players directory
  useEffect(() => {
    if (authStatus !== 'authenticated') {
      setIsPlayersLoading(false);
      setPlayersError(null);
      return;
    }

    console.log('[AppContext] Subscribing to public players from Cloud Firestore users collection...');
    setIsPlayersLoading(true);
    setPlayersError(null);
    let isSubscribed = true;

    // Safety timeout: 10s so loading state never remains stuck
    const timeoutId = setTimeout(() => {
      if (isSubscribed) {
        setIsPlayersLoading(false);
      }
    }, 10000);

    const unsubscribe = subscribeToPublicPlayers(
      (realPlayers) => {
        if (!isSubscribed) return;
        clearTimeout(timeoutId);
        setFirestorePlayers(realPlayers);
        if (firebaseUser?.uid) {
          const myProfile = realPlayers.find(p => p.id === firebaseUser.uid || p.uid === firebaseUser.uid);
          if (myProfile && !currentUserModeration && myProfile.canOrganize !== undefined) {
            setCurrentUser(prev => prev.canOrganize !== myProfile.canOrganize ? { ...prev, canOrganize: myProfile.canOrganize } : prev);
          }
        }
        setIsPlayersLoading(false);
        setPlayersError(null);
      },
      (err) => {
        if (!isSubscribed) return;
        clearTimeout(timeoutId);
        console.error('[AppContext] Error in public players onSnapshot listener:', err);
        setIsPlayersLoading(false);
        setPlayersError(err?.message || 'Failed to load players from Cloud Firestore.');
      }
    );

    return () => {
      isSubscribed = false;
      clearTimeout(timeoutId);
      unsubscribe();
    };
  }, [authStatus, playersRefreshKey]);

  // Real-time subscription to signed-in user's authoritative moderation record (/userModeration/{uid})
  useEffect(() => {
    if (authStatus !== 'authenticated' || !firebaseUser?.uid || isDemoActive) {
      setCurrentUserModeration(null);
      return;
    }

    const unsubscribe = subscribeToUserModeration(
      firebaseUser.uid,
      (record) => {
        setCurrentUserModeration(record);
        setCurrentUser((prev) => {
          if (!prev || prev.id === 'guest') return prev;
          return mergeModerationIntoProfile(prev, record, authoritativeNowMs);
        });
      },
      (err) => {
        console.warn('[AppContext] userModeration listener notice:', err);
      }
    );

    return () => unsubscribe();
  }, [authStatus, firebaseUser?.uid, isDemoActive]);

  const clearDeletedAccountNotice = useCallback(() => {
    setDeletedAccountNotice(null);
  }, []);

  const clearDeletedUserLocalState = useCallback((uid?: string | null, email?: string | null) => {
    if (email) {
      clearPendingRegistrationProfile(email);
    }
    try {
      if (uid) {
        localStorage.removeItem(getOnboardingStorageKey(uid));
      }
      sessionStorage.removeItem('la3ib_just_registered');
    } catch {
      // Ignore storage access errors in restricted iframe/browser contexts
    }
  }, []);

  const rejectDeletedSession = useCallback(async (
    errOrState: unknown,
    uid?: string | null,
    email?: string | null
  ) => {
    authSyncSeqRef.current += 1;
    clearDeletedUserLocalState(uid, email);

    const deletedErr = isAccountDeletedError(errOrState)
      ? errOrState
      : new AccountDeletedError(
          typeof errOrState === 'string' &&
          (errOrState === 'deleted_by_admin' || errOrState === 'deleted_by_user' || errOrState === 'deletion_pending')
            ? errOrState
            : 'deleted_by_admin'
        );

    const notice = mapFirebaseAuthError(deletedErr, languageRef.current);
    activeAuthUidRef.current = null;
    evaluatedOnboardingUidRef.current = null;
    setFirebaseUser(null);
    setLoadedProfileUid(null);
    setCurrentUser(GUEST_USER);
    setCurrentUserModeration(null);
    setAllUserModerationMap({});
    setNeedsProfileRecovery(false);
    setProfileRecoveryError(null);
    setIsNewlyRegistered(false);
    setIsTutorialOpen(false);
    setIsTutorialPreview(false);
    setTutorialStep(0);
    setIsDemoActive(false);
    setAuthStatus('unauthenticated');
    setDeletedAccountNotice(notice);
    setAuthModalMode('login');
    setAuthModalOpen(true);

    try {
      await logoutUser();
    } catch {
      // Best-effort sign-out if session token was already revoked
    }
  }, [clearDeletedUserLocalState]);

  // Real-time subscription to signed-in user's account lifecycle (/accountLifecycle/{uid})
  // Immediately signs out and clears local state if an admin deletes the active session.
  useEffect(() => {
    if (authStatus !== 'authenticated' || !firebaseUser?.uid || isDemoActive) {
      return;
    }

    const uid = firebaseUser.uid;
    const email = firebaseUser.email;
    const unsubscribe = subscribeToAccountLifecycle(
      uid,
      (record) => {
        const status = evaluateAccountLifecycle(record);
        if (status.blocked) {
          void rejectDeletedSession(status.state, uid, email);
        }
      },
      (err) => {
        console.warn('[AppContext] accountLifecycle listener notice:', err);
      }
    );

    return () => unsubscribe();
  }, [authStatus, firebaseUser?.uid, firebaseUser?.email, isDemoActive, rejectDeletedSession]);

  // Real-time subscription to all authoritative moderation records (/userModeration) for verified admins
  useEffect(() => {
    if (authStatus !== 'authenticated' || isDemoActive || !currentUser.isAdmin) {
      setAllUserModerationMap({});
      return;
    }

    const unsubscribe = subscribeToAllUserModeration(
      (recordsByUid) => {
        setAllUserModerationMap(recordsByUid);
      },
      (err) => {
        console.warn('[AppContext] Admin userModeration collection listener notice:', err);
      }
    );

    return () => unsubscribe();
  }, [authStatus, isDemoActive, currentUser.isAdmin]);

  // Real-time subscription to current user's followed player list
  useEffect(() => {
    if (authStatus !== 'authenticated' || !firebaseUser?.uid) {
      setFirestoreFollowingIds(new Set());
      return;
    }

    console.log('[AppContext] Subscribing to user following list in Cloud Firestore...');
    const unsubscribe = subscribeToUserFollowing(
      firebaseUser.uid,
      (ids) => {
        setFirestoreFollowingIds(ids);
      },
      (err) => {
        console.error('[AppContext] Error in following onSnapshot listener:', err);
      }
    );

    return () => {
      unsubscribe();
    };
  }, [authStatus, firebaseUser?.uid]);

  // Real-time subscription to current user's followers list
  useEffect(() => {
    if (authStatus !== 'authenticated' || !firebaseUser?.uid) {
      setFirestoreFollowerIds(new Set());
      return;
    }

    console.log('[AppContext] Subscribing to user followers list in Cloud Firestore...');
    const unsubscribe = subscribeToUserFollowers(
      firebaseUser.uid,
      (ids) => {
        setFirestoreFollowerIds(ids);
      },
      (err) => {
        console.error('[AppContext] Error in followers onSnapshot listener:', err);
      }
    );

    return () => {
      unsubscribe();
    };
  }, [authStatus, firebaseUser?.uid]);

  // Real-time subscription to current user's friends list
  useEffect(() => {
    if (authStatus !== 'authenticated' || !firebaseUser?.uid) {
      setFirestoreFriendIds(new Set());
      setFirestoreFriendsList([]);
      return;
    }

    console.log('[AppContext] Subscribing to user friends list in Cloud Firestore...');
    const unsubscribe = subscribeToUserFriends(
      firebaseUser.uid,
      (ids) => {
        setFirestoreFriendIds(ids);
      },
      (err) => {
        console.error('[AppContext] Error in friends onSnapshot listener:', err);
      }
    );

    return () => {
      unsubscribe();
    };
  }, [authStatus, firebaseUser?.uid]);

  // Real-time subscription to incoming friend requests
  useEffect(() => {
    if (authStatus !== 'authenticated' || !firebaseUser?.uid) {
      setFirestoreIncomingRequests([]);
      return;
    }

    console.log('[AppContext] Subscribing to incoming friend requests in Cloud Firestore...');
    const unsubscribe = subscribeToIncomingFriendRequests(
      firebaseUser.uid,
      (requests) => {
        setFirestoreIncomingRequests(requests);
      },
      (err) => {
        console.error('[AppContext] Error in incoming friend requests onSnapshot listener:', err);
      }
    );

    return () => {
      unsubscribe();
    };
  }, [authStatus, firebaseUser?.uid]);

  // Real-time subscription to outgoing friend requests
  useEffect(() => {
    if (authStatus !== 'authenticated' || !firebaseUser?.uid) {
      setFirestoreOutgoingRequests(new Set());
      return;
    }

    console.log('[AppContext] Subscribing to outgoing friend requests...');
    const unsubscribe = subscribeToOutgoingFriendRequests(
      firebaseUser.uid,
      (ids) => {
        setFirestoreOutgoingRequests(ids);
      },
      (err) => {
        console.warn('[AppContext] Outgoing friend requests listener notice:', err);
      }
    );

    return () => {
      unsubscribe();
    };
  }, [authStatus, firebaseUser?.uid]);

  // Synchronize full profiles for friends list when firestoreFriendIds changes
  useEffect(() => {
    if (authStatus !== 'authenticated' || firestoreFriendIds.size === 0) {
      setFirestoreFriendsList([]);
      return;
    }

    let isMounted = true;
    fetchFriendProfiles(Array.from(firestoreFriendIds))
      .then((profiles) => {
        if (isMounted) {
          setFirestoreFriendsList(profiles);
        }
      })
      .catch((err) => {
        console.error('[AppContext] Failed to fetch friend profiles:', err);
      });

    return () => {
      isMounted = false;
    };
  }, [authStatus, firestoreFriendIds]);

  // Real-time subscription to incoming pending game invites (Step 4)
  useEffect(() => {
    if (authStatus !== 'authenticated' || !firebaseUser?.uid) {
      setFirestoreIncomingInvites([]);
      return;
    }

    console.log('[AppContext] Subscribing to incoming game invites in Cloud Firestore...');
    const unsubscribe = subscribeToIncomingGameInvites(
      firebaseUser.uid,
      (invites) => {
        setFirestoreIncomingInvites(invites);
      },
      (err) => {
        console.warn('[AppContext] Incoming game invites listener error:', err);
      }
    );

    return () => {
      unsubscribe();
    };
  }, [authStatus, firebaseUser?.uid]);

  // Real-time subscription to current user's blocked players list (Step 6)
  useEffect(() => {
    if (authStatus !== 'authenticated' || !firebaseUser?.uid) {
      setFirestoreBlockedUserIds(new Set());
      return;
    }

    console.log('[AppContext] Subscribing to blocked players in Cloud Firestore...');
    const unsubscribe = subscribeToBlockedPlayers(
      firebaseUser.uid,
      (ids) => {
        setFirestoreBlockedUserIds(ids);
      },
      (err) => {
        console.error('[AppContext] Error in blocked players onSnapshot listener:', err);
      }
    );

    return () => {
      unsubscribe();
    };
  }, [authStatus, firebaseUser?.uid]);

  // Safe minimal non-admin user placeholder while an authenticated user completes profile recovery
  const buildPendingRecoveryUser = (user: FirebaseUser): UserProfile => ({
    id: user.uid,
    uid: user.uid,
    name: user.displayName || (user.email ? user.email.split('@')[0] : 'Athlete'),
    username: user.email
      ? user.email.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '_')
      : `player_${user.uid.slice(0, 5).toLowerCase()}`,
    email: user.email || '',
    avatar: (typeof user.photoURL === 'string' && user.photoURL.trim()) ? user.photoURL.trim() : DEFAULT_GUEST_AVATAR,
    area: 'Kuwait City',
    bio: '',
    favoriteSports: ['Football', 'Padel'],
    skills: { Football: 'Intermediate', Padel: 'Beginner' },
    gamesPlayed: 0,
    gamesHosted: 0,
    attendanceRate: 100,
    isOrganizer: false,
    canOrganize: true,
    isAdmin: false,
    privacy: { showAge: true, showPhone: false, allowDirectInvites: true },
    isDemoUser: false
  });

  const isRecentlyCreatedFirebaseAccount = (user: FirebaseUser): boolean => {
    const createdAtRaw = user?.metadata?.creationTime;
    if (!createdAtRaw) return false;
    const createdMs = Date.parse(createdAtRaw);
    if (!Number.isFinite(createdMs)) return false;
    return Math.abs(Date.now() - createdMs) <= 2 * 60 * 1000;
  };

  // Subscribe to real-time Firebase Auth state
  useEffect(() => {
    const unsubscribe = subscribeToAuthState(async (user) => {
      const seq = ++authSyncSeqRef.current;
      if (user) {
        const previousUid = activeAuthUidRef.current;
        if (previousUid && previousUid !== user.uid) {
          evaluatedOnboardingUidRef.current = null;
          setIsTutorialOpen(false);
          setIsTutorialPreview(false);
          setTutorialStep(0);
        }
        activeAuthUidRef.current = user.uid;

        if (!user.emailVerified && typeof user.reload === 'function') {
          try {
            await user.reload();
          } catch {
            // Non-fatal: continue with current auth snapshot
          }
          if (seq !== authSyncSeqRef.current) return;
        }
        setFirebaseUser(user);
        setLoadedProfileUid(prev => (prev === user.uid ? prev : null));
        try {
          const allowCreate = isRecentlyCreatedFirebaseAccount(user);
          const profile = await createOrFetchUserProfile(user, undefined, { allowCreate });
          if (seq !== authSyncSeqRef.current) return;
          setDeletedAccountNotice(null);
          setNeedsProfileRecovery(false);
          setProfileRecoveryError(null);
          setCurrentUser(profile);
          setLoadedProfileUid(profile.uid || profile.id || user.uid);
          setAuthStatus('authenticated');
          setIsDemoActive(false);
        } catch (err) {
          if (seq !== authSyncSeqRef.current) return;
          logAuthErrorSafely('auth_state_profile_init', err);
          if (isAccountDeletedError(err)) {
            await rejectDeletedSession(err, user.uid, user.email);
            return;
          }
          setNeedsProfileRecovery(true);
          setProfileRecoveryError(mapFirebaseAuthError(err, languageRef.current));
          setCurrentUser(buildPendingRecoveryUser(user));
          setLoadedProfileUid(null);
          setAuthStatus('authenticated');
          setIsDemoActive(false);
        }
      } else {
        activeAuthUidRef.current = null;
        evaluatedOnboardingUidRef.current = null;
        setFirebaseUser(null);
        setLoadedProfileUid(null);
        setNeedsProfileRecovery(false);
        setProfileRecoveryError(null);
        setIsNewlyRegistered(false);
        setIsTutorialOpen(false);
        setIsTutorialPreview(false);
        setTutorialStep(0);
        if (isDemoActive) {
          setAuthStatus('demo');
          setCurrentUser({ ...CURRENT_USER, isDemoUser: true, isAdmin: false });
        } else {
          setAuthStatus('unauthenticated');
          setCurrentUser(GUEST_USER);
        }
      }
    });

    return () => unsubscribe();
  }, [isDemoActive, rejectDeletedSession]);

  const loginWithEmail = async (email: string, pass: string) => {
    setDeletedAccountNotice(null);
    const user = await loginWithEmailPassword(email, pass);
    const seq = ++authSyncSeqRef.current;
    if (activeAuthUidRef.current && activeAuthUidRef.current !== user.uid) {
      evaluatedOnboardingUidRef.current = null;
    }
    activeAuthUidRef.current = user.uid;
    setIsDemoActive(false);
    setFirebaseUser(user);
    setLoadedProfileUid(prev => (prev === user.uid ? prev : null));
    try {
      const profile = await createOrFetchUserProfile(user, undefined, { allowCreate: false });
      if (seq !== authSyncSeqRef.current) return;
      setDeletedAccountNotice(null);
      setNeedsProfileRecovery(false);
      setProfileRecoveryError(null);
      setCurrentUser(profile);
      setLoadedProfileUid(profile.uid || profile.id || user.uid);
      setAuthStatus('authenticated');
    } catch (err) {
      if (seq !== authSyncSeqRef.current) return;
      logAuthErrorSafely('login_profile_init', err);
      if (isAccountDeletedError(err)) {
        await rejectDeletedSession(err, user.uid, user.email);
        throw err;
      }
      const profileErr = isProfileInitializationError(err) ? err : new ProfileInitializationError('public_profile', true);
      setNeedsProfileRecovery(true);
      setProfileRecoveryError(mapFirebaseAuthError(profileErr, language));
      setCurrentUser(buildPendingRecoveryUser(user));
      setLoadedProfileUid(null);
      setAuthStatus('authenticated');
      throw profileErr;
    }
  };

  const registerWithEmail = async (email: string, pass: string, displayName: string, area?: KuwaitArea) => {
    setDeletedAccountNotice(null);
    const cleanName = displayName.trim();
    const chosenArea: KuwaitArea = area || 'Salmiya';
    // Register intended profile metadata BEFORE Firebase Auth triggers onAuthStateChanged
    setPendingRegistrationProfile(email, {
      name: cleanName,
      area: chosenArea
    });

    let user: FirebaseUser;
    try {
      user = await registerWithEmailPassword(email, pass, cleanName);
    } catch (authErr) {
      clearPendingRegistrationProfile(email);
      throw authErr;
    }

    const seq = ++authSyncSeqRef.current;
    if (activeAuthUidRef.current && activeAuthUidRef.current !== user.uid) {
      evaluatedOnboardingUidRef.current = null;
    }
    activeAuthUidRef.current = user.uid;
    setIsDemoActive(false);
    setFirebaseUser(user);
    setLoadedProfileUid(prev => (prev === user.uid ? prev : null));

    try {
      const profile = await createOrFetchUserProfile(
        user,
        {
          name: cleanName,
          area: chosenArea
        },
        { allowCreate: true }
      );
      if (seq !== authSyncSeqRef.current) return;
      setDeletedAccountNotice(null);
      setNeedsProfileRecovery(false);
      setProfileRecoveryError(null);
      setCurrentUser(profile);
      setLoadedProfileUid(profile.uid || profile.id || user.uid);
      setAuthStatus('authenticated');
      if (profile.onboardingCompleted === false) {
        setIsNewlyRegistered(true);
      }
    } catch (err) {
      if (seq !== authSyncSeqRef.current) return;
      logAuthErrorSafely('register_profile_init', err);
      if (isAccountDeletedError(err)) {
        await rejectDeletedSession(err, user.uid, user.email);
        throw err;
      }
      const profileErr = isProfileInitializationError(err) ? err : new ProfileInitializationError('public_profile', true);
      setNeedsProfileRecovery(true);
      setProfileRecoveryError(mapFirebaseAuthError(profileErr, language));
      setCurrentUser(buildPendingRecoveryUser(user));
      setLoadedProfileUid(null);
      setAuthStatus('authenticated');
      throw profileErr;
    }
  };

  const loginWithGoogleAuth = async () => {
    setDeletedAccountNotice(null);
    const user = await loginWithGoogle();
    const seq = ++authSyncSeqRef.current;
    if (activeAuthUidRef.current && activeAuthUidRef.current !== user.uid) {
      evaluatedOnboardingUidRef.current = null;
    }
    activeAuthUidRef.current = user.uid;
    setIsDemoActive(false);
    setFirebaseUser(user);
    setLoadedProfileUid(prev => (prev === user.uid ? prev : null));
    try {
      const allowCreate = isRecentlyCreatedFirebaseAccount(user);
      const profile = await createOrFetchUserProfile(user, undefined, { allowCreate });
      if (seq !== authSyncSeqRef.current) return;
      setDeletedAccountNotice(null);
      setNeedsProfileRecovery(false);
      setProfileRecoveryError(null);
      setCurrentUser(profile);
      setLoadedProfileUid(profile.uid || profile.id || user.uid);
      setAuthStatus('authenticated');
      if (profile.onboardingCompleted === false) {
        setIsNewlyRegistered(true);
      }
    } catch (err) {
      if (seq !== authSyncSeqRef.current) return;
      logAuthErrorSafely('google_profile_init', err);
      if (isAccountDeletedError(err)) {
        await rejectDeletedSession(err, user.uid, user.email);
        throw err;
      }
      const profileErr = isProfileInitializationError(err) ? err : new ProfileInitializationError('public_profile', true);
      setNeedsProfileRecovery(true);
      setProfileRecoveryError(mapFirebaseAuthError(profileErr, language));
      setCurrentUser(buildPendingRecoveryUser(user));
      setLoadedProfileUid(null);
      setAuthStatus('authenticated');
      throw profileErr;
    }
  };

  const completeProfileRecovery = async (info?: { name?: string; area?: KuwaitArea }) => {
    if (!firebaseUser) {
      throw new ProfileInitializationError('unknown', false);
    }
    const seq = ++authSyncSeqRef.current;
    setProfileRecoveryError(null);
    try {
      const profile = await createOrFetchUserProfile(
        firebaseUser,
        {
          ...(info?.name?.trim() ? { name: info.name.trim() } : {}),
          ...(info?.area ? { area: info.area } : {})
        },
        { allowCreate: true }
      );
      if (seq !== authSyncSeqRef.current) return;
      setDeletedAccountNotice(null);
      setNeedsProfileRecovery(false);
      setProfileRecoveryError(null);
      setCurrentUser(profile);
      setLoadedProfileUid(profile.uid || profile.id || firebaseUser.uid);
      setAuthStatus('authenticated');
      if (profile.onboardingCompleted === false) {
        setIsNewlyRegistered(true);
      }
    } catch (err) {
      if (seq !== authSyncSeqRef.current) return;
      logAuthErrorSafely('profile_recovery', err);
      if (isAccountDeletedError(err)) {
        await rejectDeletedSession(err, firebaseUser.uid, firebaseUser.email);
        throw err;
      }
      const profileErr = isProfileInitializationError(err) ? err : new ProfileInitializationError('public_profile', true);
      setNeedsProfileRecovery(true);
      setProfileRecoveryError(mapFirebaseAuthError(profileErr, language));
      setLoadedProfileUid(null);
      throw profileErr;
    }
  };

  const completeTutorial = useCallback(async () => {
    setIsTutorialOpen(false);
    if (isTutorialPreview) {
      setIsTutorialPreview(false);
      return;
    }
    const uid = firebaseUser?.uid || (currentUser?.id !== 'guest' ? (currentUser?.uid || currentUser?.id) : null);
    if (uid && uid !== 'guest') {
      evaluatedOnboardingUidRef.current = uid;
      setIsNewlyRegistered(false);
      setCurrentUser(prev =>
        prev && (prev.uid === uid || prev.id === uid)
          ? { ...prev, onboardingCompleted: true, onboardingVersion: 1 }
          : prev
      );
      try {
        localStorage.setItem(getOnboardingStorageKey(uid), 'true');
        sessionStorage.removeItem('la3ib_just_registered');
      } catch {}
      if (isFirebaseConfigured && authStatus === 'authenticated') {
        try {
          await updateUserProfileInFirestore(uid, {
            onboardingCompleted: true,
            onboardingVersion: 1
          });
        } catch (err) {
          console.warn('[Tutorial] Failed to persist onboarding in Firestore:', err);
        }
      }
    }
  }, [isTutorialPreview, firebaseUser?.uid, currentUser?.uid, currentUser?.id, authStatus]);

  const skipTutorial = useCallback(async () => {
    setIsTutorialOpen(false);
    if (isTutorialPreview) {
      setIsTutorialPreview(false);
      return;
    }
    await completeTutorial();
  }, [isTutorialPreview, completeTutorial]);

  const startTutorial = useCallback((isPreview?: boolean) => {
    setIsTutorialPreview(Boolean(isPreview));
    setTutorialStep(0);
    setIsTutorialOpen(true);
  }, []);

  // Trigger tutorial automatically ONCE per onboarding session after Firebase Auth and Firestore profile fully load
  useEffect(() => {
    const uid = firebaseUser?.uid || null;
    if (
      authStatus !== 'authenticated' ||
      !uid ||
      uid === 'guest' ||
      loadedProfileUid !== uid ||
      needsProfileRecovery ||
      isAccountBanned ||
      authModalOpen ||
      !currentUser ||
      currentUser.id === 'guest' ||
      (currentUser.uid || currentUser.id) !== uid
    ) {
      return;
    }

    if (evaluatedOnboardingUidRef.current === uid) {
      return;
    }

    const storageKey = getOnboardingStorageKey(uid);
    let completedLocally = false;
    try {
      completedLocally = localStorage.getItem(storageKey) === 'true';
    } catch {}

    const shouldStart = shouldAutoStartOnboarding({
      authStatus,
      firebaseUid: uid,
      loadedProfileUid,
      currentUser,
      needsProfileRecovery,
      isAccountBanned,
      authModalOpen,
      evaluatedUid: evaluatedOnboardingUidRef.current,
      completedLocally
    });

    // Lock evaluation for this UID in the current authenticated session so React re-renders never re-trigger it
    evaluatedOnboardingUidRef.current = uid;
    setIsNewlyRegistered(false);
    try {
      sessionStorage.removeItem('la3ib_just_registered');
    } catch {}

    if (shouldStart) {
      setActiveTab('home');
      startTutorial();
      return;
    }

    // Keep localStorage and Firestore consistent if one side already recorded completion
    if (currentUser.onboardingCompleted === true && !completedLocally) {
      try {
        localStorage.setItem(storageKey, 'true');
      } catch {}
    } else if (completedLocally && currentUser.onboardingCompleted === false && isFirebaseConfigured) {
      setCurrentUser(prev =>
        prev && (prev.uid === uid || prev.id === uid)
          ? { ...prev, onboardingCompleted: true, onboardingVersion: 1 }
          : prev
      );
      updateUserProfileInFirestore(uid, {
        onboardingCompleted: true,
        onboardingVersion: 1
      }).catch((err) => {
        console.warn('[Tutorial] Background onboarding sync failed:', err);
      });
    }
  }, [
    authStatus,
    firebaseUser?.uid,
    loadedProfileUid,
    needsProfileRecovery,
    isAccountBanned,
    authModalOpen,
    currentUser,
    startTutorial
  ]);

  const logout = async () => {
    authSyncSeqRef.current += 1;
    activeAuthUidRef.current = null;
    evaluatedOnboardingUidRef.current = null;
    setIsDemoActive(false);
    try {
      sessionStorage.removeItem('la3ib_open_admin_modal');
      sessionStorage.removeItem('la3ib_just_registered');
    } catch {}
    if (firebaseUser) {
      await logoutUser();
    }
    // Complete teardown of all user-specific state to prevent any stale state leak between accounts
    setFirebaseUser(null);
    setLoadedProfileUid(null);
    setNeedsProfileRecovery(false);
    setProfileRecoveryError(null);
    setAuthStatus('unauthenticated');
    setCurrentUser(GUEST_USER);
    setAdminModalOpen(false);
    setIsNewlyRegistered(false);
    setIsTutorialOpen(false);
    setIsTutorialPreview(false);
    setTutorialStep(0);
    setFirestoreFollowingIds(new Set());
    setFirestoreFriendIds(new Set());
    setFirestoreFriendsList([]);
    setFirestoreIncomingRequests([]);
    setFirestoreOutgoingRequests(new Set());
    setFirestoreIncomingInvites([]);
    setFirestoreBlockedUserIds(new Set());
    setMyFirestoreGames([]);
    setFirestoreNotifications([]);
    setFirestoreHostingLimitRecord(null);
    setDemoHostingLimitRecord(null);
    setSelectedGameForDetail(null);
    setSelectedGameForJoin(null);
    setSelectedPlayerProfile(null);
    setBookingModalOpen(false);
    setCreateGameModalOpen(false);
  };

  const sendPasswordResetEmailAction = async (email: string): Promise<void> => {
    // If Firebase Auth is configured, always dispatch the live password reset email
    if (auth) {
      await sendPasswordReset(email);
      return;
    }
    // Fallback if offline/mock environment without Firebase configuration
    const notif: AppNotification = {
      id: 'notif-reset-' + Date.now(),
      type: 'reminder',
      title: 'Password Reset Simulated',
      titleAr: 'محاكاة استعادة كلمة المرور',
      message: `Password reset email simulated for ${email}. No live email was sent in Demo Mode.`,
      messageAr: `تمت محاكاة إرسال رابط استعادة كلمة المرور إلى ${email}.`,
      timestamp: 'Just now',
      read: false
    };
    setDemoNotifications(prev => [notif, ...prev]);
  };

  const verifyResetCodeAction = async (code: string): Promise<string> => {
    return await verifyResetCode(code);
  };

  const confirmResetPasswordAction = async (code: string, newPass: string): Promise<void> => {
    await confirmResetPassword(code, newPass);
  };

  const reauthenticateAction = async (password?: string): Promise<void> => {
    if (authStatus === 'authenticated' && !isDemoActive) {
      await reauthenticateCurrentUser(password);
    }
  };

  const deleteAccountAction = async (reauthPassword?: string): Promise<void> => {
    if (authStatus === 'authenticated' && !isDemoActive && firebaseUser) {
      await deleteCurrentUserAccount(reauthPassword);
      await logout();
    } else {
      // Demo Mode: safely reset demo identity back to initial clean state
      setCurrentUser({ ...CURRENT_USER, isDemoUser: true });
      setDemoNotifications(INITIAL_NOTIFICATIONS);
      setIsDemoActive(false);
      setAuthStatus('unauthenticated');
      setCurrentUser(GUEST_USER);
    }
  };

  const checkUsername = async (username: string): Promise<{ available: boolean; error?: string }> => {
    const currentUid = (authStatus === 'authenticated' && firebaseUser) ? firebaseUser.uid : undefined;
    return await checkUsernameAvailability(username, currentUid);
  };

  const continueAsDemo = async (): Promise<boolean> => {
    try {
      const isAdmin = await checkIsAdminInFirestore();
      if (!isAdmin) {
        console.warn('[AppContext] Unauthorized attempt to access Demo Mode. Access restricted to verified administrators.');
        return false;
      }
      setIsDemoActive(true);
      setAuthStatus('demo');
      setCurrentUser({ ...CURRENT_USER, isDemoUser: true });
      return true;
    } catch (err) {
      console.error('[AppContext] Failed to verify admin privileges for Demo Mode:', err);
      return false;
    }
  };
  const [myBookings, setMyBookings] = useState<CourtBooking[]>(() => {
    const saved = localStorage.getItem('la3ib_bookings');
    return saved ? JSON.parse(saved) : [
      {
        id: 'book-init-1',
        courtId: 'court-padelin-shuwaikh',
        courtName: 'Padel In - Shuwaikh Industrial',
        sport: 'Padel',
        area: 'Shuwaikh',
        address: 'Street 22, Block 1, Shuwaikh',
        date: '2026-09-25',
        startTime: '20:00',
        endTime: '21:30',
        totalCostKWD: 20.000,
        bookingRef: '#LIB-98421',
        bookedAt: '2026-09-24T12:00:00Z',
        isIndoor: true,
        courtImage: 'https://images.unsplash.com/photo-1554068865-24cecd4e34b8?auto=format&fit=crop&w=800&q=80',
        hasBeenPostedAsGame: true
      }
    ];
  });
  const [demoNotifications, setDemoNotifications] = useState<AppNotification[]>(() => {
    const saved = localStorage.getItem('la3ib_notifs');
    return saved ? JSON.parse(saved) : INITIAL_NOTIFICATIONS;
  });
  const [firestoreNotifications, setFirestoreNotifications] = useState<AppNotification[]>([]);

  // Authenticated Mode reads real Firestore notifications; Demo Mode reads mock/localStorage notifications
  const notifications = authStatus === 'authenticated' && !isDemoActive
    ? firestoreNotifications
    : demoNotifications;

  const setNotifications: React.Dispatch<React.SetStateAction<AppNotification[]>> = (action) => {
    if (authStatus === 'authenticated' && !isDemoActive) {
      setFirestoreNotifications(action);
    } else {
      setDemoNotifications(action);
    }
  };
  const [chats, setChats] = useState<Record<string, ChatMessage[]>>(() => {
    const saved = localStorage.getItem('la3ib_chats');
    return saved ? JSON.parse(saved) : INITIAL_CHATS;
  });
  const [reports, setReports] = useState<ReportItem[]>([
    {
      id: 'rep-1',
      targetId: 'game-1',
      targetType: 'game',
      reason: 'Late arrival by host last week without notice',
      timestamp: 'Today, 2:15 PM',
      resolved: false
    },
    {
      id: 'rep-2',
      targetId: 'u-4',
      targetType: 'user',
      reason: 'No-show without cancellation at Padel match',
      timestamp: 'Yesterday',
      resolved: false
    }
  ]);

  // Admin & Moderation Backend State
  const [firestoreReports, setFirestoreReports] = useState<ReportDocument[]>([]);
  const [isModerationLoading, setIsModerationLoading] = useState<boolean>(false);
  const [moderationLogs, setModerationLogs] = useState<ModerationLogEntry[]>([]);
  const [userBadgesMap, setUserBadgesMap] = useState<Record<string, AwardedUserBadge[]>>({});
  const loadedBadgeUsersRef = useRef<Set<string>>(new Set());

  // Subscribe to current authenticated user's official badges in real time
  useEffect(() => {
    const uid = firebaseUser?.uid;
    if (authStatus !== 'authenticated' || isDemoActive || !uid || !isFirebaseConfigured) {
      return;
    }

    const unsubscribeBadges = subscribeToUserBadges(
      uid,
      (badges) => {
        loadedBadgeUsersRef.current.add(uid);
        setUserBadgesMap(prev => ({ ...prev, [uid]: badges }));
      },
      (err) => {
        console.warn('[AppContext] Current user badges listener notice:', err);
      }
    );

    return () => {
      unsubscribeBadges();
    };
  }, [authStatus, isDemoActive, firebaseUser?.uid]);

  // Real-time listener for moderation queue when user is an authorized admin
  useEffect(() => {
    if (authStatus !== 'authenticated' || isDemoActive || !currentUser.isAdmin) {
      setFirestoreReports([]);
      setModerationLogs([]);
      return;
    }

    console.log('[AppContext] Setting up real-time onSnapshot listener for Admin moderation queue...');
    setIsModerationLoading(true);

    const unsubscribeReports = subscribeToReportsInFirestore(
      (items) => {
        setFirestoreReports(items);
        setIsModerationLoading(false);
      },
      (err) => {
        console.warn('[AppContext] Moderation reports subscription notice:', err);
        setIsModerationLoading(false);
      }
    );

    // Initial fetch of immutable audit logs for dashboard auditability
    fetchModerationLogsFromFirestore(50)
      .then(logs => setModerationLogs(logs))
      .catch(err => console.warn('[AppContext] Could not fetch moderation logs:', err));

    return () => {
      unsubscribeReports();
    };
  }, [authStatus, isDemoActive, currentUser.isAdmin]);

  // State
  const [activeTab, setActiveTab] = useState<'home' | 'community' | 'discover' | 'map' | 'games' | 'players' | 'profile' | 'admin' | 'book-directly' | 'guidelines'>('home');
  const [profileSubView, setProfileSubView] = useState<'profile' | 'settings'>('profile');
  const openSettings = () => {
    setActiveTab('profile');
    setProfileSubView('settings');
    setSelectedPlayerProfile(null);
  };
  const [selectedArea, setSelectedArea] = useState<KuwaitArea | 'All Kuwait'>('All Kuwait');
  const [selectedSport, setSelectedSport] = useState<SportType | 'All'>('All');
  const [language, setLanguageState] = useState<'en' | 'ar'>(() => {
    try {
      const saved = localStorage.getItem('la3ib_language');
      if (saved === 'ar' || saved === 'en') return saved;
    } catch {
      // ignore
    }
    return 'en';
  });
  languageRef.current = language;

  const setLanguage = (lang: 'en' | 'ar') => {
    setLanguageState(lang);
    try {
      localStorage.setItem('la3ib_language', lang);
      document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
      document.documentElement.lang = lang;
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
    document.documentElement.lang = language;
  }, [language]);

  // Appearance / Theme Preference State: 'light' | 'dark' | 'system'
  const [themePreference, setThemePreferenceState] = useState<ThemePreference>(() => {
    try {
      const saved = localStorage.getItem('la3ib_theme');
      if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    } catch {
      // ignore
    }
    return 'system';
  });

  const [systemIsDark, setSystemIsDark] = useState<boolean>(() => {
    if (typeof window !== 'undefined' && window.matchMedia) {
      return window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
    return true;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (e: MediaQueryListEvent) => {
      setSystemIsDark(e.matches);
    };
    mediaQuery.addEventListener('change', handler);
    return () => mediaQuery.removeEventListener('change', handler);
  }, []);

  const effectiveTheme: EffectiveTheme = themePreference === 'system'
    ? (systemIsDark ? 'dark' : 'light')
    : themePreference;

  const setThemePreference = (pref: ThemePreference) => {
    setThemePreferenceState(pref);
    try {
      localStorage.setItem('la3ib_theme', pref);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    if (effectiveTheme === 'dark') {
      root.classList.add('dark');
      root.classList.remove('light');
    } else {
      root.classList.remove('dark');
      root.classList.add('light');
    }
    root.style.colorScheme = effectiveTheme;
  }, [effectiveTheme]);

  const [searchQuery, setSearchQuery] = useState<string>('');

  // Modals
  const [bookingModalOpen, setBookingModalOpen] = useState(false);
  const [selectedCourtForBooking, setSelectedCourtForBooking] = useState<Court | null>(null);
  
  const [createGameModalOpen, setCreateGameModalOpen] = useState(false);
  const [createGamePrefill, setCreateGamePrefill] = useState<Partial<Game> | null>(null);
  
  const [selectedGameForDetail, setSelectedGameForDetail] = useState<Game | null>(null);
  const [selectedGameForJoin, setSelectedGameForJoin] = useState<Game | null>(null);
  const [selectedPlayerProfile, setSelectedPlayerProfile] = useState<UserProfile | null>(null);

  const [notificationsModalOpen, setNotificationsModalOpen] = useState(false);
  const [safetyModalOpen, setSafetyModalOpen] = useState(false);
  const [adminModalOpen, setAdminModalOpen] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      if (sessionStorage.getItem('la3ib_open_admin_modal') === 'true') {
        sessionStorage.removeItem('la3ib_open_admin_modal');
        return true;
      }
    } catch {}
    return false;
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      if (sessionStorage.getItem('la3ib_open_admin_modal') === 'true') {
        sessionStorage.removeItem('la3ib_open_admin_modal');
        setAdminModalOpen(true);
      }
    } catch {}
  }, []);

  const [supportDashboardOpen, setSupportDashboardOpen] = useState(false);
  const [unreadSupportTicketsCount, setUnreadSupportTicketsCount] = useState(0);

  // Real-time unread support tickets count for authorized administrators
  useEffect(() => {
    const isStaff = Boolean(
      firebaseUser &&
      firebaseUser.emailVerified &&
      authStatus === 'authenticated' &&
      !currentUser.isDemoUser &&
      currentUser.isAdmin
    );

    if (!isStaff) {
      setUnreadSupportTicketsCount(0);
      return;
    }

    const unsubscribe = subscribeAllTickets(
      (allTickets) => {
        const count = allTickets.filter(isTicketUnreadByAdmin).length;
        setUnreadSupportTicketsCount(count);
      },
      () => {
        // Safe silent fallback
      }
    );

    return () => {
      unsubscribe();
    };
  }, [authStatus, currentUser.isAdmin, currentUser.isDemoUser, firebaseUser?.uid, firebaseUser?.emailVerified]);

  // Pending game invitation state (for direct URLs /game/:gameId or ?game=:gameId)
  const [pendingInviteGameId, setPendingInviteGameId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      // 1. Check path e.g. /game/game-1 or /game/:id
      const pathMatch = window.location.pathname.match(/\/game\/([a-zA-Z0-9_-]+)/);
      if (pathMatch && pathMatch[1]) return pathMatch[1];
      // 2. Check search params ?game=xyz or ?invite=xyz
      const searchParams = new URLSearchParams(window.location.search);
      const queryGame = searchParams.get('game') || searchParams.get('invite');
      if (queryGame) return queryGame;
      // 3. Check sessionStorage
      const saved = sessionStorage.getItem('la3ib_pending_invite_game');
      if (saved) return saved;
    } catch {
      // ignore
    }
    return null;
  });

  // Keep sessionStorage in sync
  useEffect(() => {
    try {
      if (pendingInviteGameId) {
        sessionStorage.setItem('la3ib_pending_invite_game', pendingInviteGameId);
      } else {
        sessionStorage.removeItem('la3ib_pending_invite_game');
      }
    } catch {}
  }, [pendingInviteGameId]);

  // When games are loaded or change, if pendingInviteGameId is present, auto-open the game details
  useEffect(() => {
    if (!pendingInviteGameId) return;
    const targetGame = games.find(g => g.id === pendingInviteGameId) || myGames.find(g => g.id === pendingInviteGameId);
    if (targetGame) {
      setSelectedGameForDetail(targetGame);
    } else if (isFirebaseConfigured) {
      getGameFromFirestore(pendingInviteGameId).then(g => {
        if (g) setSelectedGameForDetail(g);
      }).catch(err => console.warn('[AppContext] Could not fetch invited game:', err));
    }
  }, [pendingInviteGameId, games, myGames]);

  // Sync to local storage
  useEffect(() => {
    localStorage.setItem('la3ib_games', JSON.stringify(demoGames));
  }, [demoGames]);

  useEffect(() => {
    localStorage.setItem('la3ib_bookings', JSON.stringify(myBookings));
  }, [myBookings]);

  useEffect(() => {
    localStorage.setItem('la3ib_notifs', JSON.stringify(demoNotifications));
  }, [demoNotifications]);

  // Real-time Firestore notifications for authenticated user
  useEffect(() => {
    if (authStatus !== 'authenticated' || isDemoActive || !firebaseUser?.uid) {
      setFirestoreNotifications([]);
      return;
    }

    console.log('[AppContext] Subscribing to real-time notifications for user:', firebaseUser.uid);
    let isSubscribed = true;

    const unsubscribe = subscribeToNotifications(
      firebaseUser.uid,
      (realNotifs) => {
        if (!isSubscribed) return;
        setFirestoreNotifications(realNotifs);
      },
      (err) => {
        if (!isSubscribed) return;
        console.error('[AppContext] Error in notifications listener:', err);
      }
    );

    return () => {
      isSubscribed = false;
      unsubscribe();
    };
  }, [authStatus, isDemoActive, firebaseUser?.uid]);

  // Real-time Firestore hosting limit subscription for authenticated user
  useEffect(() => {
    if (authStatus !== 'authenticated' || isDemoActive || !firebaseUser?.uid) {
      setFirestoreHostingLimitRecord(null);
      return;
    }

    let isSubscribed = true;
    const unsubscribe = subscribeUserHostingLimit(
      firebaseUser.uid,
      (record) => {
        if (!isSubscribed) return;
        setFirestoreHostingLimitRecord(record);
      },
      (err) => {
        if (!isSubscribed) return;
        console.warn('[AppContext] Hosting limit listener error:', err);
      }
    );

    return () => {
      isSubscribed = false;
      unsubscribe();
    };
  }, [authStatus, isDemoActive, firebaseUser?.uid]);

  // Sync authoritative server time on mount and whenever Create Game modal opens
  useEffect(() => {
    void refreshServerTimeOffset();
  }, []);

  useEffect(() => {
    if (createGameModalOpen) {
      void refreshServerTimeOffset();
    }
  }, [createGameModalOpen]);

  useEffect(() => {
    localStorage.setItem('la3ib_chats', JSON.stringify(chats));
  }, [chats]);

  // Keep selectedGameForDetail in sync with updated games
  useEffect(() => {
    if (selectedGameForDetail) {
      const found = games.find(g => g.id === selectedGameForDetail.id);
      if (found) {
        setSelectedGameForDetail(found);
      }
    }
  }, [games]);

  // Translation helper
  const t = (en: string, ar: string) => {
    return language === 'ar' ? ar : en;
  };

  // Book court through Li3ib
  const bookCourtViaLi3ib = (
    court: Court,
    slot: { id: string; date: string; startTime: string; endTime: string; priceKWD: number }
  ): CourtBooking => {
    if (isAccountBanned) {
      throw new Error('Your account is currently suspended and restricted from booking pitches.');
    }
    if (currentUser?.canOrganize === false) {
      throw new Error('Your account is currently not allowed to organize games or book pitches. Please contact an administrator for assistance.');
    }
    const refCode = '#LIB-' + Math.floor(10000 + Math.random() * 90000);
    const newBooking: CourtBooking = {
      id: 'book-' + Date.now(),
      courtId: court.id,
      courtName: court.name,
      sport: court.sport,
      area: court.area as KuwaitArea,
      address: court.address,
      coordinates: court.coordinates || { x: 50, y: 50 },
      latitude: court.latitude ?? (court.coordinates ? coordinatesToLatLng(court.coordinates).latitude : 29.2731),
      longitude: court.longitude ?? (court.coordinates ? coordinatesToLatLng(court.coordinates).longitude : 48.0536),
      date: slot.date,
      startTime: slot.startTime,
      endTime: slot.endTime,
      totalCostKWD: slot.priceKWD,
      bookingRef: refCode,
      bookedAt: new Date().toISOString(),
      isIndoor: court.isIndoor,
      courtImage: court.image,
      hasBeenPostedAsGame: false
    };

    setMyBookings(prev => [newBooking, ...prev]);

    // Push notification
    const newNotif: AppNotification = {
      id: 'notif-' + Date.now(),
      type: 'booking',
      title: 'Li3ib Court Confirmed',
      titleAr: 'تم تأكيد حجز الملعب بنجاح',
      message: `Your booking at ${court.name} (${slot.date} at ${slot.startTime}) is confirmed. Total: ${slot.priceKWD.toFixed(3)} KWD.`,
      messageAr: `تم تأكيد حجزك في ${court.nameAr || court.name} (${slot.date} الساعة ${slot.startTime}). الإجمالي: ${slot.priceKWD.toFixed(3)} د.ك.`,
      timestamp: 'Just now',
      read: false
    };
    setNotifications(prev => [newNotif, ...prev]);

    confetti({
      particleCount: 75,
      spread: 60,
      origin: { y: 0.6 }
    });

    return newBooking;
  };

  // Post booking as game
  const postBookingAsGame = (booking: CourtBooking) => {
    if (currentUser?.canOrganize === false) {
      console.warn('[AppContext] postBookingAsGame blocked: user is restricted from organizing');
      return;
    }
    setMyBookings(prev => 
      prev.map(b => b.id === booking.id ? { ...b, hasBeenPostedAsGame: true } : b)
    );

    // Set prefill for Create Game modal with locked court, sport, and location details
    const defaultMaxPlayers = booking.sport === 'Football' ? 10 : booking.sport === 'Padel' ? 4 : 8;
    const pricePerPlayer = calculateFlooredPerPlayerShareKWD(booking.totalCostKWD, defaultMaxPlayers);

    setCreateGamePrefill({
      title: `${booking.sport} at ${booking.courtName}`,
      sport: booking.sport,
      date: booking.date,
      startTime: booking.startTime,
      endTime: booking.endTime,
      courtName: booking.courtName,
      area: booking.area,
      address: booking.address,
      coordinates: booking.coordinates,
      latitude: booking.latitude,
      longitude: booking.longitude,
      totalCourtCostKWD: booking.totalCostKWD,
      confirmedVenueCostKWD: booking.totalCostKWD,
      maxPlayers: defaultMaxPlayers,
      pricePerPlayerKWD: pricePerPlayer,
      isIndoor: booking.isIndoor,
      linkedBookingId: booking.id,
      bookingRef: booking.bookingRef,
      skillLevel: 'Intermediate',
      gender: 'Everyone',
      visibility: 'Public',
      status: 'Open',
      description: `Court booked via Li3ib (${booking.bookingRef}). Let's fill the spots and have a great match!`
    });

    setBookingModalOpen(false);
    setCreateGameModalOpen(true);
  };

  // Create a Game
  const createGame = async (gameData: Omit<Game, 'id' | 'createdAt' | 'organizer' | 'participants'>): Promise<Game> => {
    if (isAccountBanned) {
      throw new Error('Your account is currently suspended and restricted from organizing matches.');
    }
    if (currentUser?.canOrganize === false) {
      throw new Error('Your account is currently not allowed to organize games or book pitches. Please contact an administrator for assistance.');
    }

    const costSharingMethods = gameData.costSharing
      ? getCostSharingMethods(gameData.costSharing)
      : [];
    const authoritativeConfirmedCost =
      typeof gameData.confirmedVenueCostKWD === 'number' &&
      Number.isFinite(gameData.confirmedVenueCostKWD) &&
      gameData.confirmedVenueCostKWD >= 0
        ? Number(gameData.confirmedVenueCostKWD.toFixed(3))
        : undefined;

    const validation = validateGameInput(
      {
        title: gameData.title,
        sport: gameData.sport,
        skillLevel: gameData.skillLevel,
        date: gameData.date,
        startTime: gameData.startTime,
        endTime: gameData.endTime,
        area: gameData.area,
        courtName: gameData.courtName,
        latitude: gameData.latitude,
        longitude: gameData.longitude,
        coordinates: gameData.coordinates,
        maxPlayers: gameData.maxPlayers,
        costSharingEnabled: Boolean(gameData.costSharing?.enabled),
        totalCourtCostKWD: gameData.totalCourtCostKWD,
        confirmedVenueCostKWD: authoritativeConfirmedCost,
        pricePerPlayerKWD: gameData.pricePerPlayerKWD,
        costSharingMethods,
        wamdPhoneNumber: gameData.costSharing?.wamdPhoneNumber,
      },
      {
        language: language === 'ar' ? 'ar' : 'en',
        maxPlayersUpperLimit: 50,
      }
    );
    if (!validation.valid) {
      throw new Error(validation.firstError || 'Invalid game details.');
    }

    const effectiveTotalCost = Number(gameData.totalCourtCostKWD || 0);
    const effectivePricePerPlayer = gameData.costSharing?.enabled
      ? calculateFlooredPerPlayerShareKWD(effectiveTotalCost, gameData.maxPlayers)
      : 0;
    const normalizedCostSharing = gameData.costSharing?.enabled
      ? {
          ...gameData.costSharing,
          enabled: true,
          estimatedShare: effectivePricePerPlayer,
        }
      : gameData.costSharing;

    const randomSuffix = Math.random().toString(36).slice(2, 8);
    const gameId = `game-${Date.now()}-${randomSuffix}`;

    const resolvedLoc = resolveGameLocation({
      coordinates: gameData.coordinates,
      latitude: gameData.latitude,
      longitude: gameData.longitude,
      area: gameData.area,
      courtName: gameData.courtName,
      address: gameData.address,
      locationLabel: gameData.locationLabel
    });

    // If authenticated with real Firebase account, save game atomically to Cloud Firestore
    // alongside `/hostingLimits/{uid}` with server-enforced daily limit & 5-min cooldown
    if (firebaseUser) {
      await createGameInFirestore(
        {
          id: gameId,
          title: gameData.title,
          sport: gameData.sport,
          date: gameData.date,
          startTime: gameData.startTime,
          endTime: gameData.endTime,
          courtName: gameData.courtName,
          venue: gameData.courtName,
          area: gameData.area,
          governorate: gameData.area,
          address: gameData.address,
          location: gameData.address ? `${gameData.courtName}, ${gameData.address}` : `${gameData.courtName}, ${gameData.area}`,
          locationLabel: gameData.locationLabel || resolvedLoc.locationLabel,
          coordinates: resolvedLoc.coordinates,
          latitude: resolvedLoc.latitude,
          longitude: resolvedLoc.longitude,
          isIndoor: gameData.isIndoor,
          indoorAC: gameData.isIndoor,
          maxPlayers: gameData.maxPlayers,
          currentPlayers: 1,
          totalCourtCostKWD: effectiveTotalCost,
          totalCost: effectiveTotalCost,
          confirmedVenueCostKWD: authoritativeConfirmedCost,
          pricePerPlayerKWD: effectivePricePerPlayer,
          pricePerPlayer: effectivePricePerPlayer,
          costSharing: normalizedCostSharing,
          skillLevel: gameData.skillLevel,
          gender: gameData.gender,
          visibility: gameData.visibility,
          status: 'Open',
          description: gameData.description,
          linkedBookingId: gameData.linkedBookingId,
          bookingRef: gameData.bookingRef,
          bookingConfirmationUrl: (gameData as any).bookingConfirmationUrl,
          bookingStoragePath: (gameData as any).bookingStoragePath,
          cancellationPolicy: gameData.cancellationPolicy,
        },
        firebaseUser,
        currentUser,
        serverTimeOffsetMs
      );
    } else {
      // Demo mode: enforce identical daily limit & cooldown rules cleanly in memory
      const nowMs = Date.now() + serverTimeOffsetMs;
      const { nextDailyCount } = computeNextHostingLimitWrite(demoHostingLimitRecord, nowMs);
      setDemoHostingLimitRecord({
        userId: currentUser.id,
        dailyCount: nextDailyCount,
        lastPublishedAtMs: nowMs,
        lastGameId: gameId,
        updatedAtMs: nowMs,
      });
    }

    const effectiveOrganizerId = firebaseUser ? firebaseUser.uid : currentUser.id;
    const effectiveOrganizer: UserProfile = {
      ...currentUser,
      id: effectiveOrganizerId,
      uid: effectiveOrganizerId
    };

    const newGame: Game = {
      ...gameData,
      id: gameId,
      coordinates: resolvedLoc.coordinates,
      latitude: resolvedLoc.latitude,
      longitude: resolvedLoc.longitude,
      locationLabel: gameData.locationLabel || resolvedLoc.locationLabel,
      bookingRef: gameData.bookingRef,
      totalCourtCostKWD: effectiveTotalCost,
      confirmedVenueCostKWD: authoritativeConfirmedCost,
      pricePerPlayerKWD: effectivePricePerPlayer,
      costSharing: normalizedCostSharing,
      createdAt: new Date().toISOString(),
      organizer: effectiveOrganizer,
      participants: [
        {
          userId: effectiveOrganizerId,
          name: currentUser.name,
          username: currentUser.username,
          avatar: currentUser.avatar,
          skill: currentUser.skills[gameData.sport] || gameData.skillLevel,
          paymentStatus: 'Paid',
          paidAmountKWD: effectivePricePerPlayer,
          joinedAt: 'Just now',
          paymentMethod: 'KNET',
          attendanceConfirmed: false
        }
      ],
      participantIds: [effectiveOrganizerId]
    };

    setGames(prev => [newGame, ...prev]);

    if (gameData.costSharing?.enabled && isCostSharingMethodSelected(gameData.costSharing, 'wamd') && gameData.costSharing.wamdPhoneNumber) {
      setDemoWamdNumbers(prev => ({ ...prev, [gameId]: formatKuwaitMobile(gameData.costSharing!.wamdPhoneNumber!) }));
    }

    // Initialize game chat
    setChats(prev => ({
      ...prev,
      [gameId]: [
        {
          id: 'chat-init-' + Date.now(),
          gameId: gameId,
          senderId: effectiveOrganizerId,
          senderName: `${currentUser.name} (Organizer)`,
          senderAvatar: currentUser.avatar,
          text: `Welcome players to ${newGame.title}! Use this chat for coordinating arrival, jerseys, and questions.`,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          isAnnouncement: true
        }
      ]
    }));

    // Add notification
    const newNotif: AppNotification = {
      id: 'notif-' + Date.now(),
      type: 'joined',
      title: 'Game Published! 🚀',
      titleAr: 'تم نشر المباراة بنجاح! 🚀',
      message: `Your game "${newGame.title}" is live. Other players can now discover and join.`,
      messageAr: `مباراتك "${newGame.title}" أصبحت متاحة الآن للاعبين في الكويت.`,
      timestamp: 'Just now',
      read: false,
      gameId: gameId
    };
    setNotifications(prev => [newNotif, ...prev]);

    // Update user stats
    setCurrentUser(prev => ({
      ...prev,
      gamesHosted: prev.gamesHosted + 1
    }));

    confetti({
      particleCount: 90,
      spread: 70,
      origin: { y: 0.6 }
    });

    setCreateGameModalOpen(false);
    setSelectedGameForDetail(newGame);

    return newGame;
  };

  // Join a Game
  const joinGame = async (gameId: string, paymentMethod?: 'KNET' | 'Apple Pay' | 'Credit Card'): Promise<boolean> => {
    if (isAccountBanned) {
      throw new Error('Your account is currently suspended and restricted from joining matches.');
    }
    // 1. Authentication check: If not in demo mode and not authenticated, user must sign in first
    if (!isDemoActive && !firebaseUser) {
      setAuthModalMode('login');
      setAuthModalOpen(true);
      throw new Error('Please sign in or create an account to join games.');
    }

    // Guard against rapid duplicate clicks on the same client
    if (inFlightJoinsRef.current.has(gameId)) {
      throw new Error('Join request already in progress. Please wait.');
    }
    inFlightJoinsRef.current.add(gameId);

    try {
      // If user has an active pending invite for this match, delegate directly to acceptGameInvite
      // so the invite document is marked accepted and the atomic join transaction executes without double-join
      const hasInvite = (authStatus === 'authenticated' && firebaseUser && !isDemoActive)
        ? firestoreIncomingInvites.some(inv => inv.gameId === gameId)
        : demoIncomingInvites.some(inv => inv.gameId === gameId);

      if (hasInvite) {
        inFlightJoinsRef.current.delete(gameId);
        await acceptGameInvite(gameId);
        return true;
      }

      const target = games.find(g => g.id === gameId) || (myGames && myGames.find(g => g.id === gameId));
      if (!target) {
        throw new Error('Game not found.');
      }

      if (target.status === 'Cancelled' || target.status === 'Completed' || isGameExpiredKuwait(target)) {
        throw new Error(language === 'ar' ? 'هذه المباراة انتهت أو ألغيت ولا يمكن الانضمام إليها.' : 'This game has ended or was cancelled and cannot be joined.');
      }

      // Effective participant user ID: real Firebase UID if authenticated, or demo user ID if in Demo Mode
      const effectiveUserId = (firebaseUser && !isDemoActive) ? firebaseUser.uid : currentUser.id;

      // Client-side quick validation
      if (target.participants.some(p => p.userId === effectiveUserId)) {
        throw new Error('You have already joined this match.');
      }

      if (target.participants.length >= target.maxPlayers) {
        throw new Error('This game is full. No more spots are available.');
      }

      const newParticipant: GameParticipant = {
        userId: effectiveUserId,
        name: currentUser.name,
        username: currentUser.username || (firebaseUser?.email ? firebaseUser.email.split('@')[0] : 'player'),
        avatar: currentUser.avatar,
        skill: currentUser.skills[target.sport] || 'Casual',
        paymentStatus: 'Paid' as const,
        paidAmountKWD: target.costSharing?.enabled ? (target.costSharing.estimatedShare ?? target.pricePerPlayerKWD) : 0,
        joinedAt: new Date().toISOString(),
        paymentMethod: paymentMethod,
        attendanceConfirmed: false
      };

      // AUTHENTICATED MODE: Persist atomically to Cloud Firestore
      if (firebaseUser && !isDemoActive) {
        console.log('[AppContext] Executing Firestore join transaction for game:', gameId);
        const updatedGame = await joinGameInFirestore(gameId, newParticipant);
        
        // Update local state, My Games, and selected detail modal with updated game
        setFirestoreGames(prev =>
          prev.map(g => (g.id === gameId ? updatedGame : g))
        );
        setMyFirestoreGames(prev => {
          const exists = prev.some(g => g.id === gameId);
          return exists ? prev.map(g => (g.id === gameId ? updatedGame : g)) : [...prev, updatedGame];
        });
        if (selectedGameForDetail && selectedGameForDetail.id === gameId) {
          setSelectedGameForDetail(updatedGame);
        }
      } else {
        // DEMO MODE: Pure local state & localStorage behavior using production helper
        const updatedGame = applyGameParticipantJoin(target, newParticipant);

        setDemoGames(prev =>
          prev.map(g => (g.id === gameId ? updatedGame : g))
        );
      }

      // Update chats with join message
      setChats(prev => {
        const existing = prev[gameId] || [];
        return {
          ...prev,
          [gameId]: [
            ...existing,
            {
              id: 'chat-join-' + Date.now(),
              gameId,
              senderId: 'system',
              senderName: 'La3ib Bot',
              senderAvatar: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=100&q=80',
              text: `${currentUser.name} joined the game.`,
              timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
            }
          ]
        };
      });

      // Add notification
      const newNotif: AppNotification = {
        id: 'notif-' + Date.now(),
        type: 'joined',
        title: 'Spot Confirmed ✓',
        titleAr: 'تم تأكيد الانضمام للمباراة ✓',
        message: `You joined "${target.title}". Your spot is reserved.`,
        messageAr: `تم انضمامك إلى "${target.title}". تم تأكيد حجز مكانك بنجاح.`,
        timestamp: 'Just now',
        read: false,
        gameId: gameId
      };
      setNotifications(prev => [newNotif, ...prev]);

      // Update current user games count
      setCurrentUser(prev => ({
        ...prev,
        gamesPlayed: prev.gamesPlayed + 1
      }));

      confetti({
        particleCount: 100,
        spread: 80,
        origin: { y: 0.55 }
      });

      setSelectedGameForJoin(null);
      return true;
    } catch (err: any) {
      // Proactively refresh game state from Firestore so stale screens immediately update
      if (firebaseUser && !isDemoActive && isFirebaseConfigured) {
        try {
          const freshGame = await getGameFromFirestore(gameId);
          if (freshGame) {
            setFirestoreGames(prev => prev.map(g => (g.id === gameId ? freshGame : g)));
            if (selectedGameForDetail && selectedGameForDetail.id === gameId) {
              setSelectedGameForDetail(freshGame);
            }
            if (selectedGameForJoin && selectedGameForJoin.id === gameId) {
              setSelectedGameForJoin(freshGame);
            }
          }
        } catch (fetchErr) {
          console.warn('[AppContext] Could not refresh stale game state after join failure:', fetchErr);
        }
      }
      throw err;
    } finally {
      inFlightJoinsRef.current.delete(gameId);
    }
  };

  // Leave Game
  const leaveGame = async (gameId: string): Promise<boolean> => {
    // 1. Authentication check: If not in demo mode and not authenticated, user must sign in
    if (!isDemoActive && !firebaseUser) {
      setAuthModalMode('login');
      setAuthModalOpen(true);
      throw new Error('Please sign in or create an account to leave games.');
    }

    const target = (myGames && myGames.find(g => g.id === gameId)) || games.find(g => g.id === gameId);
    if (!target) {
      throw new Error('Game not found.');
    }

    // Effective participant user ID: real Firebase UID if authenticated, or demo user ID if in Demo Mode
    const effectiveUserId = (firebaseUser && !isDemoActive) ? firebaseUser.uid : currentUser.id;

    // Check organizer rejection
    const organizerUid = target.organizer?.id || (target as any).organizerId;
    if (organizerUid === effectiveUserId) {
      throw new Error('The game organizer cannot leave the game.');
    }

    if (target.status === 'Cancelled' || target.status === 'Completed' || isGameExpiredKuwait(target)) {
      throw new Error(language === 'ar' ? 'هذه المباراة انتهت أو ألغيت وهي للعرض فقط.' : 'This game has ended or was cancelled and is read-only.');
    }

    // Client-side quick check
    if (!target.participants.some(p => p.userId === effectiveUserId)) {
      throw new Error('You are not currently joined in this match.');
    }

    // AUTHENTICATED MODE: Persist atomically to Cloud Firestore
    if (firebaseUser && !isDemoActive) {
      console.log('[AppContext] Executing Firestore leave transaction for game:', gameId);
      const updatedGame = await leaveGameInFirestore(gameId, effectiveUserId);

      // Update local state and selected detail modal with updated game
      setFirestoreGames(prev =>
        prev.map(g => (g.id === gameId ? updatedGame : g))
      );
      // Immediately remove from My Games list so no stale joined state remains
      setMyFirestoreGames(prev =>
        prev.filter(g => g.id !== gameId || g.organizer.id === effectiveUserId)
      );
      if (selectedGameForDetail && selectedGameForDetail.id === gameId) {
        setSelectedGameForDetail(updatedGame);
      }
    } else {
      // DEMO MODE: Pure local state & localStorage behavior using production helper
      const updatedGame = applyGameParticipantLeave(target, effectiveUserId);

      setDemoGames(prev =>
        prev.map(g => (g.id === gameId ? updatedGame : g))
      );
      if (selectedGameForDetail && selectedGameForDetail.id === gameId) {
        setSelectedGameForDetail(updatedGame);
      }
    }

    const notif: AppNotification = {
      id: 'notif-leave-' + Date.now(),
      type: 'game_leave',
      title: 'Left Match',
      titleAr: 'تمت مغادرة المباراة',
      message: `You left "${target.title}".`,
      messageAr: `لقد غادرت المباراة "${target.title}".`,
      timestamp: 'Just now',
      read: false
    };
    setNotifications(prev => [notif, ...prev]);

    // Update current user games count
    setCurrentUser(prev => ({
      ...prev,
      gamesPlayed: Math.max(0, prev.gamesPlayed - 1)
    }));

    return true;
  };

  // Chat message
  const sendChatMessage = async (gameId: string, text: string, isAnnouncement: boolean = false): Promise<void> => {
    if (!text.trim()) return;

    // Game Status Check: Cancelled and Completed games are read-only
    const targetGame = games.find(g => g.id === gameId) || (myGames && myGames.find(g => g.id === gameId));
    if (targetGame && !currentUser.isAdmin && (targetGame.status === 'Cancelled' || targetGame.status === 'Completed' || isGameExpiredKuwait(targetGame))) {
      throw new Error(language === 'ar' ? 'المباراة منتهية أو ملغاة. إرسال الرسائل معطل.' : 'This game has ended or was cancelled. Sending messages is disabled.');
    }

    // Authenticated Mode: persist real-time message to Cloud Firestore subcollection
    if (firebaseUser && !isDemoActive) {
      await sendGameChatMessage(gameId, {
        text: text.trim(),
        isAnnouncement,
        senderName: currentUser.name + (isAnnouncement ? ' (Organizer)' : ''),
        senderPhotoURL: currentUser.avatar
      });
      return;
    }

    // Demo Mode: local simulated chat
    const newMsg: ChatMessage = {
      id: 'msg-' + Date.now(),
      gameId,
      senderId: currentUser.id,
      senderName: currentUser.name + (isAnnouncement ? ' (Organizer)' : ''),
      senderAvatar: currentUser.avatar,
      senderPhotoURL: currentUser.avatar,
      text: text.trim(),
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      isAnnouncement
    };

    setChats(prev => ({
      ...prev,
      [gameId]: [...(prev[gameId] || []), newMsg]
    }));
  };

  // Follow / Unfollow player relationships
  const isFollowingUser = (userId: string): boolean => {
    return followingUserIds.has(userId);
  };

  const isFollowActionLoading = (userId: string): boolean => {
    return Boolean(followingLoadingMap[userId]);
  };

  const followPlayer = async (targetUserId: string): Promise<void> => {
    if (followingUserIds.has(targetUserId)) return;
    await toggleFollowPlayer(targetUserId);
  };

  const unfollowPlayer = async (targetUserId: string): Promise<void> => {
    if (!followingUserIds.has(targetUserId)) return;
    await toggleFollowPlayer(targetUserId);
  };

  const toggleFollowPlayer = async (targetUserId: string): Promise<void> => {
    const myUid = currentUser.uid || currentUser.id;
    if (!targetUserId || targetUserId === myUid) {
      console.warn('Cannot follow oneself or invalid target player');
      return;
    }

    if (followingLoadingMap[targetUserId]) {
      return; // prevent duplicate clicks while operation is in progress
    }

    const currentlyFollowing = followingUserIds.has(targetUserId);

    if (authStatus === 'authenticated') {
      if (!firebaseUser?.uid) return;

      setFollowingLoadingMap(prev => ({ ...prev, [targetUserId]: true }));

      // Optimistic update of following state & follower count
      setFirestoreFollowingIds(prev => {
        const next = new Set(prev);
        if (currentlyFollowing) next.delete(targetUserId);
        else next.add(targetUserId);
        return next;
      });

      const countDelta = currentlyFollowing ? -1 : 1;

      setFirestorePlayers(prev =>
        prev.map(p => {
          if (p.id === targetUserId || p.uid === targetUserId) {
            return {
              ...p,
              isFollowing: !currentlyFollowing,
              followerCount: Math.max(0, (p.followerCount ?? 0) + countDelta)
            };
          }
          return p;
        })
      );

      // Update current user's followingCount in state
      setCurrentUser(prev => ({
        ...prev,
        followingCount: Math.max(0, (prev.followingCount ?? 0) + countDelta)
      }));

      // Update modal profile if viewing this player
      if (selectedPlayerProfile && (selectedPlayerProfile.id === targetUserId || selectedPlayerProfile.uid === targetUserId)) {
        setSelectedPlayerProfile(prev => prev ? ({
          ...prev,
          isFollowing: !currentlyFollowing,
          followerCount: Math.max(0, (prev.followerCount ?? 0) + countDelta)
        }) : null);
      }

      try {
        if (currentlyFollowing) {
          await unfollowPlayerInFirestore(targetUserId);
        } else {
          await followPlayerInFirestore(targetUserId);
        }
      } catch (err) {
        console.error('Failed to update follow relationship in Firestore:', err);
        // Rollback optimistic state on error
        setFirestoreFollowingIds(prev => {
          const next = new Set(prev);
          if (currentlyFollowing) next.add(targetUserId);
          else next.delete(targetUserId);
          return next;
        });

        setFirestorePlayers(prev =>
          prev.map(p => {
            if (p.id === targetUserId || p.uid === targetUserId) {
              return {
                ...p,
                isFollowing: currentlyFollowing,
                followerCount: Math.max(0, (p.followerCount ?? 0) - countDelta)
              };
            }
            return p;
          })
        );

        setCurrentUser(prev => ({
          ...prev,
          followingCount: Math.max(0, (prev.followingCount ?? 0) - countDelta)
        }));

        if (selectedPlayerProfile && (selectedPlayerProfile.id === targetUserId || selectedPlayerProfile.uid === targetUserId)) {
          setSelectedPlayerProfile(prev => prev ? ({
            ...prev,
            isFollowing: currentlyFollowing,
            followerCount: Math.max(0, (prev.followerCount ?? 0) - countDelta)
          }) : null);
        }
      } finally {
        setFollowingLoadingMap(prev => ({ ...prev, [targetUserId]: false }));
      }
    } else {
      // Demo Mode: completely isolated local in-memory follow/unfollow
      setDemoFollowingIds(prev => {
        const next = new Set(prev);
        if (currentlyFollowing) next.delete(targetUserId);
        else next.add(targetUserId);
        return next;
      });

      const countDelta = currentlyFollowing ? -1 : 1;

      setDemoPlayers(prev =>
        prev.map(p => {
          if (p.id === targetUserId || p.uid === targetUserId) {
            return {
              ...p,
              isFollowing: !currentlyFollowing,
              followerCount: Math.max(0, (p.followerCount ?? 0) + countDelta)
            };
          }
          return p;
        })
      );

      setCurrentUser(prev => ({
        ...prev,
        followingCount: Math.max(0, (prev.followingCount ?? 0) + countDelta)
      }));

      if (selectedPlayerProfile && (selectedPlayerProfile.id === targetUserId || selectedPlayerProfile.uid === targetUserId)) {
        setSelectedPlayerProfile(prev => prev ? ({
          ...prev,
          isFollowing: !currentlyFollowing,
          followerCount: Math.max(0, (prev.followerCount ?? 0) + countDelta)
        }) : null);
      }
    }
  };

  // Friends & Friend Requests (Step 3)
  const isFriendActionLoading = (userId: string): boolean => {
    return Boolean(friendLoadingMap[userId]);
  };

  const getFriendshipStatus = (userId: string): FriendshipStatus => {
    if (!userId) return 'none';
    const myUid = currentUser.uid || currentUser.id;
    if (userId === myUid) return 'none';

    if (friendIds.has(userId)) return 'friends';
    if (incomingFriendRequests.some(r => r.requesterId === userId)) return 'incoming_request';
    if (outgoingFriendRequestIds.has(userId)) return 'outgoing_request';
    return 'none';
  };

  const sendFriendRequest = async (targetUserId: string): Promise<void> => {
    const myUid = currentUser.uid || currentUser.id;
    if (!targetUserId || targetUserId === myUid) {
      console.warn('Cannot send friend request to oneself or invalid target');
      return;
    }

    if (friendLoadingMap[targetUserId]) return;
    if (friendIds.has(targetUserId) || outgoingFriendRequestIds.has(targetUserId)) return;

    setFriendLoadingMap(prev => ({ ...prev, [targetUserId]: true }));

    if (authStatus === 'authenticated') {
      if (!firebaseUser?.uid) return;

      // Optimistic update
      setFirestoreOutgoingRequests(prev => new Set(prev).add(targetUserId));
      try {
        await sendFriendRequestInFirestore(targetUserId, currentUser);
      } catch (err) {
        console.error('Failed to send friend request in Firestore:', err);
        setFirestoreOutgoingRequests(prev => {
          const next = new Set(prev);
          next.delete(targetUserId);
          return next;
        });
      } finally {
        setFriendLoadingMap(prev => ({ ...prev, [targetUserId]: false }));
      }
    } else {
      // Demo Mode: completely isolated local in-memory state
      setDemoOutgoingRequests(prev => new Set(prev).add(targetUserId));
      setFriendLoadingMap(prev => ({ ...prev, [targetUserId]: false }));
    }
  };

  const cancelFriendRequest = async (targetUserId: string): Promise<void> => {
    const myUid = currentUser.uid || currentUser.id;
    if (!targetUserId || targetUserId === myUid) return;
    if (friendLoadingMap[targetUserId]) return;

    setFriendLoadingMap(prev => ({ ...prev, [targetUserId]: true }));

    if (authStatus === 'authenticated') {
      if (!firebaseUser?.uid) return;

      setFirestoreOutgoingRequests(prev => {
        const next = new Set(prev);
        next.delete(targetUserId);
        return next;
      });

      try {
        await cancelFriendRequestInFirestore(targetUserId);
      } catch (err) {
        console.error('Failed to cancel friend request in Firestore:', err);
        setFirestoreOutgoingRequests(prev => new Set(prev).add(targetUserId));
      } finally {
        setFriendLoadingMap(prev => ({ ...prev, [targetUserId]: false }));
      }
    } else {
      // Demo Mode
      setDemoOutgoingRequests(prev => {
        const next = new Set(prev);
        next.delete(targetUserId);
        return next;
      });
      setFriendLoadingMap(prev => ({ ...prev, [targetUserId]: false }));
    }
  };

  const acceptFriendRequest = async (requesterId: string): Promise<void> => {
    if (!requesterId || friendLoadingMap[requesterId]) return;

    setFriendLoadingMap(prev => ({ ...prev, [requesterId]: true }));

    if (authStatus === 'authenticated') {
      if (!firebaseUser?.uid) return;

      // Optimistic updates
      setFirestoreIncomingRequests(prev => prev.filter(r => r.requesterId !== requesterId));
      setFirestoreFriendIds(prev => new Set(prev).add(requesterId));

      setFirestorePlayers(prev => prev.map(p => {
        if (p.id === requesterId || p.uid === requesterId) {
          return { ...p, friendCount: (p.friendCount ?? 0) + 1 };
        }
        return p;
      }));

      setCurrentUser(prev => ({
        ...prev,
        friendCount: (prev.friendCount ?? 0) + 1
      }));

      if (selectedPlayerProfile && (selectedPlayerProfile.id === requesterId || selectedPlayerProfile.uid === requesterId)) {
        setSelectedPlayerProfile(prev => prev ? ({
          ...prev,
          friendCount: (prev.friendCount ?? 0) + 1
        }) : null);
      }

      try {
        await acceptFriendRequestInFirestore(requesterId, currentUser);
        try {
          confetti({ particleCount: 35, spread: 60, origin: { y: 0.7 } });
        } catch (e) {}
      } catch (err) {
        console.error('Failed to accept friend request in Firestore:', err);
        // Rollback
        setFirestoreFriendIds(prev => {
          const next = new Set(prev);
          next.delete(requesterId);
          return next;
        });
        setCurrentUser(prev => ({
          ...prev,
          friendCount: Math.max(0, (prev.friendCount ?? 1) - 1)
        }));
      } finally {
        setFriendLoadingMap(prev => ({ ...prev, [requesterId]: false }));
      }
    } else {
      // Demo Mode
      setDemoIncomingRequests(prev => prev.filter(r => r.requesterId !== requesterId));
      setDemoFriendIds(prev => new Set(prev).add(requesterId));

      setDemoPlayers(prev => prev.map(p => {
        if (p.id === requesterId || p.uid === requesterId) {
          return { ...p, friendCount: (p.friendCount ?? 0) + 1 };
        }
        return p;
      }));

      setCurrentUser(prev => ({
        ...prev,
        friendCount: (prev.friendCount ?? 0) + 1
      }));

      if (selectedPlayerProfile && (selectedPlayerProfile.id === requesterId || selectedPlayerProfile.uid === requesterId)) {
        setSelectedPlayerProfile(prev => prev ? ({
          ...prev,
          friendCount: (prev.friendCount ?? 0) + 1
        }) : null);
      }

      try {
        confetti({ particleCount: 35, spread: 60, origin: { y: 0.7 } });
      } catch (e) {}

      setFriendLoadingMap(prev => ({ ...prev, [requesterId]: false }));
    }
  };

  const declineFriendRequest = async (requesterId: string): Promise<void> => {
    if (!requesterId || friendLoadingMap[requesterId]) return;

    setFriendLoadingMap(prev => ({ ...prev, [requesterId]: true }));

    if (authStatus === 'authenticated') {
      if (!firebaseUser?.uid) return;
      const targetReq = firestoreIncomingRequests.find(r => r.requesterId === requesterId);
      setFirestoreIncomingRequests(prev => prev.filter(r => r.requesterId !== requesterId));

      try {
        await declineFriendRequestInFirestore(requesterId);
      } catch (err) {
        console.error('Failed to decline friend request in Firestore:', err);
        if (targetReq) {
          setFirestoreIncomingRequests(prev => [...prev, targetReq]);
        }
      } finally {
        setFriendLoadingMap(prev => ({ ...prev, [requesterId]: false }));
      }
    } else {
      // Demo Mode
      setDemoIncomingRequests(prev => prev.filter(r => r.requesterId !== requesterId));
      setFriendLoadingMap(prev => ({ ...prev, [requesterId]: false }));
    }
  };

  // =====================================================================
  // GAME INVITES SYSTEM (Step 4)
  // =====================================================================

  const isGameInviteLoading = (gameId: string, inviteeId: string): boolean => {
    return Boolean(inviteActionLoadingMap[`${gameId}_${inviteeId}`]);
  };

  const getGameInvitesForGame = (gameId: string): Record<string, GameInvite> => {
    return gameInvitesMap[gameId] || {};
  };

  // Organizer: Send invite to a discoverable player
  const sendGameInvite = async (gameId: string, inviteeId: string): Promise<void> => {
    const actionKey = `${gameId}_${inviteeId}`;
    if (inviteActionLoadingMap[actionKey]) return;

    setInviteActionLoadingMap(prev => ({ ...prev, [actionKey]: true }));

    const targetGame = games.find(g => g.id === gameId);
    const targetPlayer = players.find(p => p.id === inviteeId || p.uid === inviteeId);

    if (authStatus === 'authenticated') {
      try {
        await sendGameInviteInFirestore(gameId, inviteeId, currentUser);

        // Optimistically record invite in organizer view
        setGameInvitesMap(prev => {
          const gameMap = { ...(prev[gameId] || {}) };
          gameMap[inviteeId] = {
            id: inviteeId,
            gameId,
            inviterId: firebaseUser?.uid || currentUser.id,
            inviteeId,
            status: 'pending',
            createdAt: new Date().toISOString(),
            gameTitle: targetGame?.title || 'Pickup Match',
            gameSport: targetGame?.sport || 'Football',
            gameDate: targetGame?.date || '',
            gameStartTime: targetGame?.startTime || '',
            gameCourtName: targetGame?.courtName || '',
            gameArea: (targetGame?.area as KuwaitArea) || 'Kuwait City',
            gamePricePerPlayerKWD: targetGame?.pricePerPlayerKWD || 0,
            inviterName: currentUser.name,
            inviterAvatar: currentUser.avatar,
            inviteeName: targetPlayer?.name || '',
            inviteeAvatar: targetPlayer?.avatar || ''
          };
          return { ...prev, [gameId]: gameMap };
        });
      } catch (err: any) {
        console.error('Failed to send game invite in Firestore:', err);
        throw err;
      } finally {
        setInviteActionLoadingMap(prev => ({ ...prev, [actionKey]: false }));
      }
    } else {
      // Demo Mode
      const newInvite: GameInvite = {
        id: inviteeId,
        gameId,
        inviterId: currentUser.id,
        inviteeId,
        status: 'pending',
        createdAt: new Date().toISOString(),
        gameTitle: targetGame?.title || 'Pickup Match',
        gameSport: targetGame?.sport || 'Football',
        gameDate: targetGame?.date || '',
        gameStartTime: targetGame?.startTime || '',
        gameCourtName: targetGame?.courtName || '',
        gameArea: (targetGame?.area as KuwaitArea) || 'Kuwait City',
        gamePricePerPlayerKWD: targetGame?.pricePerPlayerKWD || 0,
        inviterName: currentUser.name,
        inviterAvatar: currentUser.avatar,
        inviteeName: targetPlayer?.name || '',
        inviteeAvatar: targetPlayer?.avatar || ''
      };

      setGameInvitesMap(prev => {
        const gameMap = { ...(prev[gameId] || {}) };
        gameMap[inviteeId] = newInvite;
        return { ...prev, [gameId]: gameMap };
      });

      // If invitee is currentUser (for demo testing), add to demo incoming
      if (inviteeId === currentUser.id) {
        setDemoIncomingInvites(prev => [newInvite, ...prev]);
      }

      setInviteActionLoadingMap(prev => ({ ...prev, [actionKey]: false }));
    }
  };

  // Organizer: Cancel a pending invite
  const cancelGameInvite = async (gameId: string, inviteeId: string): Promise<void> => {
    const actionKey = `${gameId}_${inviteeId}`;
    if (inviteActionLoadingMap[actionKey]) return;

    setInviteActionLoadingMap(prev => ({ ...prev, [actionKey]: true }));

    if (authStatus === 'authenticated') {
      try {
        await cancelGameInviteInFirestore(gameId, inviteeId);

        // Optimistically remove from organizer view
        setGameInvitesMap(prev => {
          const gameMap = { ...(prev[gameId] || {}) };
          delete gameMap[inviteeId];
          return { ...prev, [gameId]: gameMap };
        });
      } catch (err: any) {
        console.error('Failed to cancel game invite in Firestore:', err);
        throw err;
      } finally {
        setInviteActionLoadingMap(prev => ({ ...prev, [actionKey]: false }));
      }
    } else {
      // Demo Mode
      setGameInvitesMap(prev => {
        const gameMap = { ...(prev[gameId] || {}) };
        delete gameMap[inviteeId];
        return { ...prev, [gameId]: gameMap };
      });
      setDemoIncomingInvites(prev => prev.filter(inv => !(inv.gameId === gameId && inv.inviteeId === inviteeId)));
      setInviteActionLoadingMap(prev => ({ ...prev, [actionKey]: false }));
    }
  };

  // Invitee: Accept game invite -> uses trusted Join Game logic
  const acceptGameInvite = async (gameId: string): Promise<void> => {
    const currentUid = authStatus === 'authenticated' && firebaseUser ? firebaseUser.uid : currentUser.id;
    const actionKey = `${gameId}_${currentUid}`;
    if (inviteActionLoadingMap[actionKey]) return;

    setInviteActionLoadingMap(prev => ({ ...prev, [actionKey]: true }));

    const targetGame = games.find(g => g.id === gameId);
    if (!targetGame) {
      setInviteActionLoadingMap(prev => ({ ...prev, [actionKey]: false }));
      throw new Error('Game not found.');
    }

    if (authStatus === 'authenticated' && firebaseUser) {
      try {
        const participant: GameParticipant = {
          userId: firebaseUser.uid,
          name: currentUser.name,
          username: currentUser.username || (firebaseUser.email ? firebaseUser.email.split('@')[0] : 'player'),
          avatar: currentUser.avatar,
          skill: currentUser.skills[targetGame.sport] || targetGame.skillLevel || 'Intermediate',
          paymentStatus: 'Paid',
          paidAmountKWD: targetGame.pricePerPlayerKWD,
          joinedAt: new Date().toISOString(),
          paymentMethod: 'KNET',
          attendanceConfirmed: false
        };

        const updatedGame = await acceptGameInviteInFirestore(gameId, participant);

        // Update games state
        setFirestoreGames(prev => prev.map(g => g.id === gameId ? updatedGame : g));

        // Remove from incoming invites list
        setFirestoreIncomingInvites(prev => prev.filter(inv => inv.gameId !== gameId));

        if (selectedGameForDetail && selectedGameForDetail.id === gameId) {
          setSelectedGameForDetail(updatedGame);
        }

        try {
          confetti({ particleCount: 50, spread: 70, origin: { y: 0.6 } });
        } catch (e) {}
      } catch (err: any) {
        console.error('Failed to accept game invite in Firestore:', err);
        throw err;
      } finally {
        setInviteActionLoadingMap(prev => ({ ...prev, [actionKey]: false }));
      }
    } else {
      // Demo Mode
      try {
        await joinGame(gameId, 'KNET');
        setDemoIncomingInvites(prev => prev.filter(inv => inv.gameId !== gameId));
      } finally {
        setInviteActionLoadingMap(prev => ({ ...prev, [actionKey]: false }));
      }
    }
  };

  // Invitee: Decline game invite
  const declineGameInvite = async (gameId: string): Promise<void> => {
    const currentUid = authStatus === 'authenticated' && firebaseUser ? firebaseUser.uid : currentUser.id;
    const actionKey = `${gameId}_${currentUid}`;
    if (inviteActionLoadingMap[actionKey]) return;

    setInviteActionLoadingMap(prev => ({ ...prev, [actionKey]: true }));

    if (authStatus === 'authenticated') {
      try {
        await declineGameInviteInFirestore(gameId, currentUid);
        setFirestoreIncomingInvites(prev => prev.filter(inv => inv.gameId !== gameId));
      } catch (err: any) {
        console.error('Failed to decline game invite in Firestore:', err);
        throw err;
      } finally {
        setInviteActionLoadingMap(prev => ({ ...prev, [actionKey]: false }));
      }
    } else {
      // Demo Mode
      setDemoIncomingInvites(prev => prev.filter(inv => inv.gameId !== gameId));
      setInviteActionLoadingMap(prev => ({ ...prev, [actionKey]: false }));
    }
  };

  // Confirm attendance (Reliability system)
  const confirmAttendance = (gameId: string, attended: boolean) => {
    setGames(prev =>
      prev.map(g => {
        if (g.id === gameId) {
          return {
            ...g,
            participants: g.participants.map(p =>
              p.userId === currentUser.id ? { ...p, attendanceConfirmed: attended } : p
            )
          };
        }
        return g;
      })
    );

    // If attended, slightly boost attendance rate up to 100, if not, decrease slightly
    setCurrentUser(prev => {
      const newRate = attended 
        ? Math.min(100, Math.round(prev.attendanceRate * 0.98 + 2))
        : Math.max(70, Math.round(prev.attendanceRate - 5));
      return {
        ...prev,
        attendanceRate: newRate
      };
    });
  };

  // Cancel game (organizer)
  const cancelGame = async (gameId: string, reason?: string) => {
    const target = (myGames && myGames.find(g => g.id === gameId)) || games.find(g => g.id === gameId);
    if (!target) {
      throw new Error('Game not found.');
    }

    const effectiveUserId = (firebaseUser && !isDemoActive) ? firebaseUser.uid : (currentUser.uid || currentUser.id);
    const organizerUid = target.organizer?.id || (target as any).organizerId;
    if (organizerUid !== effectiveUserId) {
      throw new Error('Only the organizer can cancel this game.');
    }

    if (target.status === 'Cancelled') {
      throw new Error(language === 'ar' ? 'هذه المباراة ملغاة بالفعل.' : 'This game is already cancelled.');
    }
    if (target.status === 'Completed' || isGameExpiredKuwait(target)) {
      throw new Error(language === 'ar' ? 'لا يمكن إلغاء مباراة مكتملة أو منتهية.' : 'Cannot cancel a completed or ended game.');
    }

    if (authStatus === 'authenticated' && !isDemoActive && firebaseUser) {
      try {
        const cancelled = await cancelGameInFirestore(gameId, firebaseUser.uid, reason);
        setFirestoreGames(prev => prev.map(g => g.id === gameId ? cancelled : g));
        setMyFirestoreGames(prev => prev.map(g => g.id === gameId ? cancelled : g));
        if (selectedGameForDetail && selectedGameForDetail.id === gameId) {
          setSelectedGameForDetail(cancelled);
        }
      } catch (err) {
        console.error('[AppContext] Failed to cancel game in Firestore:', err);
        throw err;
      }
    } else {
      const cancellationNotice = reason ? ` [Cancelled: ${reason}]` : ' [Cancelled]';
      const updatedDesc = target.description ? `${target.description}${cancellationNotice}` : cancellationNotice.trim();
      const cancelled: Game = {
        ...target,
        status: 'Cancelled',
        description: updatedDesc
      };
      setGames(prev =>
        prev.map(g => (g.id === gameId ? cancelled : g))
      );
      if (selectedGameForDetail && selectedGameForDetail.id === gameId) {
        setSelectedGameForDetail(cancelled);
      }
    }

    const notif: AppNotification = {
      id: 'notif-cancel-' + Date.now(),
      type: 'reminder',
      title: 'Game Cancelled',
      titleAr: 'تم إلغاء المباراة',
      message: `The match has been cancelled. Historical records and player rosters have been preserved.`,
      messageAr: `تم إلغاء المباراة بنجاح. تم حفظ سجلات اللاعبين والتاريخ.`,
      timestamp: 'Just now',
      read: false
    };
    setNotifications(prev => [notif, ...prev]);
  };

  const updateGame = async (gameId: string, updates: Partial<Game>) => {
    const target = games.find(g => g.id === gameId) || (myGames && myGames.find(g => g.id === gameId));

    // Li3ib Booking Security: Verify locked court, sport, location, date, and times
    if (target?.linkedBookingId) {
      if (updates.date !== undefined && updates.date.trim() !== (target.date || '')) {
        throw new Error('Date is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.startTime !== undefined && updates.startTime.trim() !== (target.startTime || '')) {
        throw new Error('Start time is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.endTime !== undefined && updates.endTime.trim() !== (target.endTime || '')) {
        throw new Error('End time is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.courtName !== undefined && updates.courtName.trim() !== (target.courtName || (target as any).venue)) {
        throw new Error('Court/Venue name is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.sport !== undefined && updates.sport !== target.sport) {
        throw new Error('Sport is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.address !== undefined && updates.address.trim() !== (target.address || '')) {
        throw new Error('Address is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.coordinates !== undefined) {
        const origCoords = target.coordinates || { x: 50, y: 50 };
        if (updates.coordinates.x !== origCoords.x || updates.coordinates.y !== origCoords.y) {
          throw new Error('Location coordinates are locked from the original Li3ib booking and cannot be modified.');
        }
      }
      if (updates.latitude !== undefined && target.latitude !== undefined && updates.latitude !== target.latitude) {
        throw new Error('Latitude is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.longitude !== undefined && target.longitude !== undefined && updates.longitude !== target.longitude) {
        throw new Error('Longitude is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.linkedBookingId !== undefined && updates.linkedBookingId !== target.linkedBookingId) {
        throw new Error('Li3ib booking reference cannot be altered or detached.');
      }
      if (
        (updates as any).confirmedVenueCostKWD !== undefined &&
        (updates as any).confirmedVenueCostKWD !== target.confirmedVenueCostKWD
      ) {
        throw new Error('Confirmed booking cost is locked from the original Li3ib booking.');
      }
    }

    if (updates.title !== undefined && !updates.title.trim()) {
      throw new Error('Please enter a game name.');
    }
    if (updates.sport !== undefined && !SUPPORTED_SPORTS.includes(updates.sport)) {
      throw new Error('Please select a sport.');
    }
    if (updates.skillLevel !== undefined && !SUPPORTED_SKILL_LEVELS.includes(updates.skillLevel)) {
      throw new Error('Please select a skill level.');
    }
    if (updates.courtName !== undefined && !updates.courtName.trim()) {
      throw new Error('Please enter a venue or court name.');
    }
    if (updates.date !== undefined && !isValidCalendarDate(updates.date)) {
      throw new Error('Please select a valid game date.');
    }
    if (updates.startTime !== undefined && parseTimeToMinutes(updates.startTime) === null) {
      throw new Error('Please select a start time.');
    }
    if (updates.endTime !== undefined && parseTimeToMinutes(updates.endTime) === null) {
      throw new Error('Please select an end time.');
    }
    if (updates.startTime !== undefined || updates.endTime !== undefined) {
      const effectiveStart = updates.startTime !== undefined ? updates.startTime : target?.startTime;
      const effectiveEnd = updates.endTime !== undefined ? updates.endTime : target?.endTime;
      if (!isEndTimeAfterStartTime(effectiveStart, effectiveEnd)) {
        throw new Error('End time must be later than start time.');
      }
    }
    if (updates.maxPlayers !== undefined) {
      const parsedMax = Number(updates.maxPlayers);
      if (!Number.isInteger(parsedMax) || parsedMax < 2 || parsedMax > 50) {
        throw new Error('Maximum players must be a whole number between 2 and 50.');
      }
    }
    if (
      !target?.linkedBookingId &&
      (updates.coordinates !== undefined || updates.latitude !== undefined || updates.longitude !== undefined)
    ) {
      const hasInvalidExplicitLat =
        updates.latitude !== undefined &&
        (typeof updates.latitude !== 'number' || !Number.isFinite(updates.latitude));
      const hasInvalidExplicitLng =
        updates.longitude !== undefined &&
        (typeof updates.longitude !== 'number' || !Number.isFinite(updates.longitude));
      if (hasInvalidExplicitLat || hasInvalidExplicitLng) {
        throw new Error('Selected location must be within Kuwait. Please choose a venue or location inside Kuwait.');
      }

      const latLng = extractExplicitLatLng({
        latitude: updates.latitude !== undefined ? updates.latitude : (updates.coordinates ? undefined : target?.latitude),
        longitude: updates.longitude !== undefined ? updates.longitude : (updates.coordinates ? undefined : target?.longitude),
        coordinates: updates.coordinates ?? target?.coordinates,
      });
      if (!latLng || !isLocationInKuwait(latLng.latitude, latLng.longitude)) {
        throw new Error('Selected location must be within Kuwait. Please choose a venue or location inside Kuwait.');
      }
    }

    const rawConfirmedCost = (updates as any).confirmedVenueCostKWD;
    const effectiveConfirmedVenueCost =
      rawConfirmedCost === null
        ? undefined
        : typeof rawConfirmedCost === 'number' && Number.isFinite(rawConfirmedCost) && rawConfirmedCost >= 0
          ? Number(rawConfirmedCost.toFixed(3))
          : target?.confirmedVenueCostKWD;

    const effectiveCostSharing = updates.costSharing !== undefined ? updates.costSharing : target?.costSharing;
    const effectiveTotalCost =
      updates.totalCourtCostKWD !== undefined ? updates.totalCourtCostKWD : target?.totalCourtCostKWD;
    const effectiveMaxPlayers =
      updates.maxPlayers !== undefined ? Number(updates.maxPlayers) : target?.maxPlayers;

    const costRelevantUpdate =
      updates.costSharing !== undefined ||
      updates.totalCourtCostKWD !== undefined ||
      updates.pricePerPlayerKWD !== undefined ||
      updates.maxPlayers !== undefined ||
      rawConfirmedCost !== undefined;

    let normalizedUpdates: Partial<Game> = { ...updates };
    if (rawConfirmedCost === null) {
      normalizedUpdates.confirmedVenueCostKWD = undefined;
    } else if (effectiveConfirmedVenueCost !== undefined && rawConfirmedCost !== undefined) {
      normalizedUpdates.confirmedVenueCostKWD = effectiveConfirmedVenueCost;
    }
    if ((updates as any).bookingConfirmationUrl === null) {
      (normalizedUpdates as any).bookingConfirmationUrl = undefined;
    }
    if ((updates as any).bookingStoragePath === null) {
      (normalizedUpdates as any).bookingStoragePath = undefined;
    }

    if (costRelevantUpdate && effectiveCostSharing?.enabled) {
      const costValidation = validateCostSharing(
        {
          enabled: true,
          totalCourtCostKWD: effectiveTotalCost,
          confirmedVenueCostKWD: effectiveConfirmedVenueCost,
          pricePerPlayerKWD: updates.pricePerPlayerKWD,
          maxPlayers: effectiveMaxPlayers,
          methods: getCostSharingMethods(effectiveCostSharing),
          wamdPhoneNumber: effectiveCostSharing.wamdPhoneNumber,
        },
        language === 'ar' ? 'ar' : 'en'
      );
      if (!costValidation.valid) {
        const firstCostError = Object.values(costValidation.errors).find(Boolean);
        throw new Error(firstCostError || 'Invalid cost-sharing details.');
      }
      const flooredShare = calculateFlooredPerPlayerShareKWD(effectiveTotalCost, effectiveMaxPlayers);
      normalizedUpdates.pricePerPlayerKWD = flooredShare;
      if (normalizedUpdates.costSharing) {
        normalizedUpdates.costSharing = {
          ...normalizedUpdates.costSharing,
          estimatedShare: flooredShare,
        };
      } else if (target?.costSharing) {
        normalizedUpdates.costSharing = {
          ...target.costSharing,
          estimatedShare: flooredShare,
        };
      }
    } else if (updates.costSharing !== undefined && !effectiveCostSharing?.enabled) {
      normalizedUpdates.pricePerPlayerKWD = 0;
    }

    if (authStatus === 'authenticated' && !isDemoActive && firebaseUser) {
      try {
        const updated = await updateGameInFirestore(gameId, updates, firebaseUser.uid);
        setFirestoreGames(prev => prev.map(g => g.id === gameId ? updated : g));
        setMyFirestoreGames(prev => prev.map(g => g.id === gameId ? updated : g));
        if (selectedGameForDetail && selectedGameForDetail.id === gameId) {
          setSelectedGameForDetail(updated);
        }
      } catch (err) {
        console.error('[AppContext] Failed to update game in Firestore:', err);
        throw err;
      }
    } else {
      let resolvedUpdates: Partial<Game> = { ...normalizedUpdates };
      if (!target?.linkedBookingId && (updates.coordinates || updates.latitude || updates.longitude)) {
        const resolved = resolveGameLocation({
          coordinates: updates.coordinates ?? target?.coordinates,
          latitude: updates.latitude ?? target?.latitude,
          longitude: updates.longitude ?? target?.longitude,
          area: updates.area ?? target?.area,
          courtName: updates.courtName ?? target?.courtName,
          address: updates.address ?? target?.address,
          locationLabel: updates.locationLabel ?? target?.locationLabel
        });
        resolvedUpdates.coordinates = resolved.coordinates;
        resolvedUpdates.latitude = resolved.latitude;
        resolvedUpdates.longitude = resolved.longitude;
        resolvedUpdates.locationLabel = updates.locationLabel || resolved.locationLabel;
      }

      setGames(prev =>
        prev.map(g => (g.id === gameId ? { ...g, ...resolvedUpdates } : g))
      );
      if (selectedGameForDetail && selectedGameForDetail.id === gameId) {
        setSelectedGameForDetail(prev => prev ? { ...prev, ...resolvedUpdates } : null);
      }
    }

    if (updates.costSharing !== undefined) {
      if (updates.costSharing.enabled && isCostSharingMethodSelected(updates.costSharing, 'wamd') && updates.costSharing.wamdPhoneNumber) {
        setDemoWamdNumbers(prev => ({ ...prev, [gameId]: formatKuwaitMobile(updates.costSharing!.wamdPhoneNumber!) }));
      } else if (!updates.costSharing.enabled || !isCostSharingMethodSelected(updates.costSharing, 'wamd')) {
        setDemoWamdNumbers(prev => {
          const next = { ...prev };
          delete next[gameId];
          return next;
        });
      }
    }
  };

  const markNotificationRead = async (id: string) => {
    if (authStatus === 'authenticated' && !isDemoActive && firebaseUser?.uid) {
      setFirestoreNotifications(prev =>
        prev.map(n => (n.id === id ? { ...n, read: true } : n))
      );
      try {
        await markNotificationAsReadInFirestore(firebaseUser.uid, id);
      } catch (err) {
        console.error('[AppContext] Failed to mark notification read in Firestore:', err);
      }
    } else {
      setDemoNotifications(prev =>
        prev.map(n => (n.id === id ? { ...n, read: true } : n))
      );
    }
  };

  const markAllNotificationsRead = async () => {
    if (authStatus === 'authenticated' && !isDemoActive && firebaseUser?.uid) {
      setFirestoreNotifications(prev => prev.map(n => ({ ...n, read: true })));
      try {
        await markAllNotificationsAsReadInFirestore(firebaseUser.uid);
      } catch (err) {
        console.error('[AppContext] Failed to mark all notifications read in Firestore:', err);
      }
    } else {
      setDemoNotifications(prev => prev.map(n => ({ ...n, read: true })));
    }
  };

  const isPlayerBlocked = (userId: string): boolean => {
    if (!userId) return false;
    return blockedUserIds.has(userId);
  };

  const isBlockActionLoading = (userId: string): boolean => {
    return Boolean(blockActionLoadingMap[userId]);
  };

  const blockPlayer = async (blockedUserId: string): Promise<void> => {
    if (!blockedUserId || blockActionLoadingMap[blockedUserId]) return;
    setBlockActionLoadingMap(prev => ({ ...prev, [blockedUserId]: true }));

    try {
      if (authStatus === 'authenticated') {
        await blockPlayerInFirestore(blockedUserId);
        // Also cleanup local demo relationships if the target was a demo player
        setDemoFollowingIds(prev => {
          if (!prev.has(blockedUserId)) return prev;
          const next = new Set(prev);
          next.delete(blockedUserId);
          return next;
        });
        setDemoFriendIds(prev => {
          if (!prev.has(blockedUserId)) return prev;
          const next = new Set(prev);
          next.delete(blockedUserId);
          return next;
        });
        setDemoIncomingRequests(prev => prev.filter(r => r.requesterId !== blockedUserId));
        setDemoOutgoingRequests(prev => {
          if (!prev.has(blockedUserId)) return prev;
          const next = new Set(prev);
          next.delete(blockedUserId);
          return next;
        });
      } else {
        // Demo Mode: isolated local state, no Firestore writes
        setDemoBlockedUserIds(prev => new Set(prev).add(blockedUserId));
        // Remove from following
        setDemoFollowingIds(prev => {
          const next = new Set(prev);
          next.delete(blockedUserId);
          return next;
        });
        // Remove from friends
        setDemoFriendIds(prev => {
          const next = new Set(prev);
          next.delete(blockedUserId);
          return next;
        });
        // Remove from incoming requests
        setDemoIncomingRequests(prev => prev.filter(r => r.requesterId !== blockedUserId));
        // Remove from outgoing requests
        setDemoOutgoingRequests(prev => {
          const next = new Set(prev);
          next.delete(blockedUserId);
          return next;
        });
      }

      // If viewing the blocked user's profile, close it
      if (selectedPlayerProfile && (selectedPlayerProfile.id === blockedUserId || selectedPlayerProfile.uid === blockedUserId)) {
        setSelectedPlayerProfile(null);
      }
    } catch (err) {
      console.error('[AppContext] Failed to block player:', err);
      throw err;
    } finally {
      setBlockActionLoadingMap(prev => ({ ...prev, [blockedUserId]: false }));
    }
  };

  const unblockPlayer = async (blockedUserId: string): Promise<void> => {
    if (!blockedUserId || blockActionLoadingMap[blockedUserId]) return;
    setBlockActionLoadingMap(prev => ({ ...prev, [blockedUserId]: true }));

    try {
      if (authStatus === 'authenticated') {
        await unblockPlayerInFirestore(blockedUserId);
      } else {
        // Demo Mode
        setDemoBlockedUserIds(prev => {
          const next = new Set(prev);
          next.delete(blockedUserId);
          return next;
        });
      }
    } catch (err) {
      console.error('[AppContext] Failed to unblock player:', err);
      throw err;
    } finally {
      setBlockActionLoadingMap(prev => ({ ...prev, [blockedUserId]: false }));
    }
  };

  const submitReport = async (report: {
    reportedUserId?: string;
    reportedGameId?: string;
    reason: ReportReason;
    details?: string;
  }): Promise<void> => {
    const currentId = currentUser?.uid || currentUser?.id;
    if (report.reportedUserId) {
      if (report.reportedUserId === currentId) {
        throw new Error('You cannot report yourself.');
      }
      if (report.reportedUserId === 'user-current') {
        throw new Error('Invalid report target: demo user profiles cannot be reported.');
      }
    }

    if (authStatus === 'authenticated') {
      try {
        await createReportInFirestore(report);
        if (currentUser.isAdmin) {
          await refreshModerationQueue();
        }
      } catch (err) {
        console.error('[AppContext] Failed to submit report to Firestore:', err);
        throw err;
      }
    } else {
      // Demo Mode: Mock report saved locally, never written to Firestore
      const newReport: ReportItem = {
        id: 'rep-demo-' + Date.now(),
        targetId: report.reportedUserId || report.reportedGameId || 'unknown',
        targetType: report.reportedUserId ? 'user' : 'game',
        reason: report.reason + (report.details ? `: ${report.details}` : ''),
        timestamp: 'Just now',
        resolved: false
      };
      setReports(prev => [newReport, ...prev]);
    }
  };

  const reportItem = (id: string, type: 'game' | 'user', reason: string) => {
    const newReport: ReportItem = {
      id: 'rep-' + Date.now(),
      targetId: id,
      targetType: type,
      reason,
      timestamp: 'Just now',
      resolved: false
    };
    setReports(prev => [newReport, ...prev]);

    const notif: AppNotification = {
      id: 'notif-report-' + Date.now(),
      type: 'reminder',
      title: 'Report Received',
      titleAr: 'تم استلام البلاغ',
      message: `Thank you for keeping La3ib safe. Our moderation team is reviewing ${type} #${id}.`,
      messageAr: `شكراً لمساعدتنا في الحفاظ على بيئة آمنة. فريق الإشراف يقوم بمراجعة البلاغ الآن.`,
      timestamp: 'Just now',
      read: false
    };
    setNotifications(prev => [notif, ...prev]);
  };

  // Moderation Backend Operations (review, resolve, dismiss, game cancel, refresh)
  const reviewModerationReport = async (reportId: string): Promise<void> => {
    if (authStatus === 'authenticated' && !isDemoActive) {
      try {
        await reviewReportInFirestore(reportId);
        // Immediately reflect status update in local state for zero-latency Admin Panel refresh
        setFirestoreReports(prev => prev.map(r => r.id === reportId ? {
          ...r,
          status: 'reviewing' as ReportStatus,
          reviewedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        } : r));
        // Refresh local audit logs
        const updatedLogs = await fetchModerationLogsFromFirestore(50);
        setModerationLogs(updatedLogs);
      } catch (err) {
        console.error('[AppContext] Failed to review report:', err);
        throw err;
      }
    } else {
      // Demo Mode: Mock state update
      setReports(prev => prev.map(r => r.id === reportId ? { ...r, status: 'reviewing' as any } : r));
    }
  };

  const resolveModerationReport = async (
    reportId: string, 
    resolution: string, 
    reason?: string
  ): Promise<void> => {
    if (authStatus === 'authenticated' && !isDemoActive) {
      try {
        await resolveReportInFirestore(reportId, resolution, reason);
        // Immediately reflect status update in local state for zero-latency Admin Panel refresh
        setFirestoreReports(prev => prev.map(r => r.id === reportId ? {
          ...r,
          status: 'resolved' as ReportStatus,
          resolution,
          resolvedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        } : r));
        const updatedLogs = await fetchModerationLogsFromFirestore(50);
        setModerationLogs(updatedLogs);
      } catch (err) {
        console.error('[AppContext] Failed to resolve report:', err);
        throw err;
      }
    } else {
      // Demo Mode
      setReports(prev => prev.map(r => r.id === reportId ? { ...r, status: 'resolved' as any, resolved: true, resolution } : r));
    }
  };

  const dismissModerationReport = async (
    reportId: string, 
    dismissReason?: string
  ): Promise<void> => {
    if (authStatus === 'authenticated' && !isDemoActive) {
      try {
        await dismissReportInFirestore(reportId, dismissReason);
        // Immediately reflect status update in local state for zero-latency Admin Panel refresh
        setFirestoreReports(prev => prev.map(r => r.id === reportId ? {
          ...r,
          status: 'dismissed' as ReportStatus,
          dismissalReason: dismissReason,
          dismissedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        } : r));
        const updatedLogs = await fetchModerationLogsFromFirestore(50);
        setModerationLogs(updatedLogs);
      } catch (err) {
        console.error('[AppContext] Failed to dismiss report:', err);
        throw err;
      }
    } else {
      // Demo Mode
      setReports(prev => prev.map(r => r.id === reportId ? { ...r, status: 'dismissed' as any, resolved: false, dismissalReason: dismissReason } : r));
    }
  };

  const moderateGameCancellation = async (
    gameId: string, 
    reason: string, 
    reportId?: string
  ): Promise<void> => {
    if (authStatus === 'authenticated' && !isDemoActive && currentUser.isAdmin) {
      try {
        const updatedGame = await moderateCancelGameInFirestore(gameId, reason, reportId);
        setFirestoreGames(prev => prev.map(g => g.id === gameId ? updatedGame : g));
        setMyFirestoreGames(prev => prev.map(g => g.id === gameId ? updatedGame : g));
        if (selectedGameForDetail && selectedGameForDetail.id === gameId) {
          setSelectedGameForDetail(updatedGame);
        }
        const updatedLogs = await fetchModerationLogsFromFirestore(50);
        setModerationLogs(updatedLogs);
      } catch (err) {
        console.error('[AppContext] Failed to moderate cancel game:', err);
        throw err;
      }
    } else if (isDemoActive) {
      // Demo Mode
      cancelGame(gameId, `Moderation: ${reason}`);
    } else {
      throw new Error(language === 'ar' ? 'غير مصرح: صلاحيات المسؤول مطلوبة' : 'Unauthorized: Administrator privileges required');
    }
  };

  const refreshModerationQueue = async (): Promise<void> => {
    if (authStatus === 'authenticated' && !isDemoActive && currentUser.isAdmin) {
      try {
        setIsModerationLoading(true);
        const [reportsData, logsData] = await Promise.all([
          fetchReportsFromFirestore({ limitCount: 50 }),
          fetchModerationLogsFromFirestore(50)
        ]);
        setFirestoreReports(reportsData);
        setModerationLogs(logsData);
      } catch (err) {
        console.warn('[AppContext] Failed to refresh moderation queue:', err);
      } finally {
        setIsModerationLoading(false);
      }
    }
  };

  const liveDemoPlayerIdSet = useMemo(() => new Set(MOCK_PLAYERS.map(p => p.id)), []);

  const invokeBackendAdminModeration = async (
    action: 'ban-player' | 'unban-player' | 'set-organizing-status' | 'delete-player',
    payload: Record<string, any>
  ): Promise<{ applied: boolean; data?: Record<string, any> }> => {
    if (!firebaseUser || typeof firebaseUser.getIdToken !== 'function' || typeof fetch !== 'function') {
      return { applied: false };
    }

    const sendRequest = async (forceRefresh: boolean) => {
      const idToken = await firebaseUser.getIdToken(forceRefresh);
      return fetch(`/api/admin/${action}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${idToken}`
        },
        body: JSON.stringify(payload)
      });
    };

    try {
      let response = await sendRequest(false);
      let contentType = (response.headers.get('content-type') || '').toLowerCase();

      // If endpoint is absent or returned SPA HTML fallback (static preview without /api), allow SDK fallback
      if (response.status === 404 || response.status === 405 || (response.ok && !contentType.includes('application/json'))) {
        return { applied: false };
      }

      let data = contentType.includes('application/json')
        ? await response.json().catch(() => ({}))
        : {};

      // Retry once with a force-refreshed Firebase ID token if token/email_verified claim is stale
      if (
        response.status === 401 ||
        (response.status === 403 && (data?.code === 'EMAIL_NOT_VERIFIED' || data?.code === 'TOKEN_EXPIRED'))
      ) {
        response = await sendRequest(true);
        contentType = (response.headers.get('content-type') || '').toLowerCase();
        data = contentType.includes('application/json')
          ? await response.json().catch(() => ({}))
          : {};
      }

      if (response.ok && data?.applied) {
        return { applied: true, data };
      }

      // Authoritative backend responses (auth/validation/Firestore permission/server errors) must NEVER be silently masked
      if (contentType.includes('application/json') && (data?.error || data?.code)) {
        const codeSuffix = typeof data?.code === 'string' ? ` (${data.code})` : '';
        throw new Error(`${data?.error || 'Administrator operation failed.'}${codeSuffix}`);
      }

      if (response.status === 400 || response.status === 401 || response.status === 403) {
        throw new Error(data?.error || 'Unauthorized administrator operation.');
      }

      return { applied: false };
    } catch (err: any) {
      if (
        err instanceof Error &&
        !/failed to fetch|networkerror|load failed|fetch failed|not found/i.test(err.message)
      ) {
        throw err;
      }
      return { applied: false };
    }
  };

  const setAthleteOrganizingStatus = async (
    userId: string,
    canOrganize: boolean,
    reason?: string
  ): Promise<void> => {
    if (authStatus === 'authenticated' && !isDemoActive && currentUser.isAdmin) {
      if (liveDemoPlayerIdSet.has(userId)) {
        throw new Error(
          language === 'ar'
            ? 'لا يمكن تعديل صلاحيات الحسابات التجريبية المحلية من لوحة الإدارة المباشرة.'
            : 'Demo player profiles cannot be moderated in live mode.'
        );
      }
      try {
        const backendResult = await invokeBackendAdminModeration('set-organizing-status', {
          targetUserId: userId,
          canOrganize,
          reason
        });
        if (!backendResult.applied) {
          await setAthleteOrganizingStatusInFirestore(userId, canOrganize, reason);
        }
        const nowISO = new Date().toISOString();
        setAllUserModerationMap(prev => ({
          ...prev,
          [userId]: {
            ...(prev[userId] || {}),
            uid: userId,
            userId,
            canOrganize,
            hostingRestrictionReason: canOrganize ? null : (reason?.trim() || 'Hosting eligibility restricted by administrator'),
            hostingRestrictedAt: canOrganize ? null : nowISO,
            updatedAt: nowISO
          }
        }));
        setFirestorePlayers(prev => prev.map(p => (p.id === userId || p.uid === userId) ? { ...p, canOrganize } : p));
        try {
          const updatedLogs = await fetchModerationLogsFromFirestore(50);
          setModerationLogs(updatedLogs);
        } catch (logErr) {
          console.warn('[AppContext] Non-fatal moderation log refresh notice after setAthleteOrganizingStatus:', logErr);
        }
      } catch (err) {
        console.error('[AppContext] Failed to set athlete organizing status:', err);
        throw err;
      }
    } else if (isDemoActive) {
      // Demo Mode
      setDemoPlayers(prev => prev.map(p => (p.id === userId || p.uid === userId) ? { ...p, canOrganize } : p));
    } else {
      throw new Error(language === 'ar' ? 'غير مصرح: صلاحيات المسؤول مطلوبة' : 'Unauthorized: Administrator privileges required');
    }
  };

  const banPlayer = async (
    userId: string,
    options: { reason?: string; isPermanent: boolean; expiresAt?: string | null }
  ): Promise<void> => {
    const normalizedExpiresAt =
      !options.isPermanent && options.expiresAt
        ? new Date(options.expiresAt).toISOString()
        : null;
    const banUpdates: Partial<UserProfile> = {
      isBanned: true,
      banReason: options.reason?.trim() || 'Account suspended for policy violations',
      banExpiresAt: normalizedExpiresAt,
      canOrganize: false
    };

    if (authStatus === 'authenticated' && !isDemoActive && currentUser.isAdmin) {
      if (liveDemoPlayerIdSet.has(userId)) {
        throw new Error(
          language === 'ar'
            ? 'لا يمكن حظر الحسابات التجريبية المحلية من لوحة الإدارة المباشرة.'
            : 'Demo player profiles cannot be banned in live mode.'
        );
      }
      try {
        const backendResult = await invokeBackendAdminModeration('ban-player', {
          targetUserId: userId,
          isPermanent: options.isPermanent,
          expiresAt: normalizedExpiresAt,
          reason: options.reason
        });
        if (!backendResult.applied) {
          await banPlayerInFirestore(userId, {
            ...options,
            expiresAt: normalizedExpiresAt
          });
        }
        const nowISO = new Date().toISOString();
        setAllUserModerationMap(prev => ({
          ...prev,
          [userId]: {
            ...(prev[userId] || {}),
            uid: userId,
            userId,
            isBanned: true,
            isSuspended: true,
            banReason: banUpdates.banReason,
            bannedAt: nowISO,
            banExpiresAt: normalizedExpiresAt,
            banExpiresAtTs: normalizedExpiresAt ? new Date(normalizedExpiresAt) : null,
            canOrganize: false,
            updatedAt: nowISO
          }
        }));
        setFirestorePlayers(prev => prev.map(p => (p.id === userId || p.uid === userId) ? { ...p, ...banUpdates } : p));
        try {
          const updatedLogs = await fetchModerationLogsFromFirestore(50);
          setModerationLogs(updatedLogs);
        } catch (logErr) {
          console.warn('[AppContext] Non-fatal moderation log refresh notice after banPlayer:', logErr);
        }
      } catch (err) {
        console.error('[AppContext] Failed to ban player:', err);
        throw err;
      }
    } else if (isDemoActive) {
      // Demo Mode
      setDemoPlayers(prev => prev.map(p => (p.id === userId || p.uid === userId) ? { ...p, ...banUpdates } : p));
    } else {
      throw new Error(language === 'ar' ? 'غير مصرح: صلاحيات المسؤول مطلوبة' : 'Unauthorized: Administrator privileges required');
    }
  };

  const unbanPlayer = async (
    userId: string,
    reason?: string
  ): Promise<void> => {
    const unbanUpdates: Partial<UserProfile> = {
      isBanned: false,
      banExpiresAt: null,
      banReason: undefined
    };

    if (authStatus === 'authenticated' && !isDemoActive && currentUser.isAdmin) {
      if (liveDemoPlayerIdSet.has(userId)) {
        throw new Error(
          language === 'ar'
            ? 'لا يمكن تعديل الحسابات التجريبية المحلية من لوحة الإدارة المباشرة.'
            : 'Demo player profiles cannot be unbanned in live mode.'
        );
      }
      try {
        const backendResult = await invokeBackendAdminModeration('unban-player', {
          targetUserId: userId,
          reason
        });
        if (!backendResult.applied) {
          await unbanPlayerInFirestore(userId, reason);
        }
        const nowISO = new Date().toISOString();
        setAllUserModerationMap(prev => {
          const existing = prev[userId];
          const keepRestricted = Boolean(
            existing?.hostingRestrictedAt ||
            existing?.hostingRestrictionReason ||
            existing?.hostingRestrictionExpiresAt
          );
          return {
            ...prev,
            [userId]: {
              ...(existing || {}),
              uid: userId,
              userId,
              isBanned: false,
              isSuspended: false,
              banReason: null,
              banExpiresAt: null,
              banExpiresAtTs: null,
              canOrganize: keepRestricted ? false : true,
              unbannedAt: nowISO,
              updatedAt: nowISO
            }
          };
        });
        setFirestorePlayers(prev => prev.map(p => (p.id === userId || p.uid === userId) ? { ...p, ...unbanUpdates } : p));
        try {
          const updatedLogs = await fetchModerationLogsFromFirestore(50);
          setModerationLogs(updatedLogs);
        } catch (logErr) {
          console.warn('[AppContext] Non-fatal moderation log refresh notice after unbanPlayer:', logErr);
        }
      } catch (err) {
        console.error('[AppContext] Failed to unban player:', err);
        throw err;
      }
    } else if (isDemoActive) {
      // Demo Mode
      setDemoPlayers(prev => prev.map(p => (p.id === userId || p.uid === userId) ? { ...p, ...unbanUpdates } : p));
    } else {
      throw new Error(language === 'ar' ? 'غير مصرح: صلاحيات المسؤول مطلوبة' : 'Unauthorized: Administrator privileges required');
    }
  };

  const deletePlayer = async (
    userId: string,
    confirmation: string,
    reason?: string
  ): Promise<{
    authCleanupStatus?: string;
    authCleanupMessage?: string;
    storageDeletedCount?: number;
  } | void> => {
    if (confirmation.trim() !== 'DELETE') {
      throw new Error('Confirmation string "DELETE" is required to delete player account.');
    }

    const reconcileGamesAfterDeletion = (gamesList: Game[]): Game[] => {
      return gamesList.map((g) => {
        const isHost = g.organizer?.id === userId || (g as any).organizerId === userId;
        const isUpcoming = g.status === 'Open' || g.status === 'Almost Full' || g.status === 'Full';
        if (isHost) {
          const anonymizedOrganizer = {
            ...g.organizer,
            id: 'deleted-user',
            name: 'Deleted User',
            username: 'deleted_user',
            avatar: DEFAULT_GUEST_AVATAR
          };
          if (isUpcoming) {
            return {
              ...g,
              status: 'Cancelled' as const,
              organizer: anonymizedOrganizer
            };
          }
          return {
            ...g,
            organizer: anonymizedOrganizer
          };
        }

        if (isUpcoming && Array.isArray(g.participants) && g.participants.some(p => p.userId === userId)) {
          const remaining = g.participants.filter(p => p.userId !== userId);
          const nextCount = Math.max(0, remaining.length);
          const nextStatus = nextCount >= g.maxPlayers
            ? 'Full'
            : (g.maxPlayers - nextCount <= 2 ? 'Almost Full' : 'Open');
          return {
            ...g,
            participants: remaining,
            currentPlayers: nextCount,
            status: nextStatus as Game['status']
          };
        }

        return g;
      });
    };

    if (authStatus === 'authenticated' && !isDemoActive && currentUser.isAdmin) {
      if (liveDemoPlayerIdSet.has(userId)) {
        throw new Error(
          language === 'ar'
            ? 'لا يمكن حذف الحسابات التجريبية المحلية من لوحة الإدارة المباشرة.'
            : 'Demo player profiles cannot be deleted in live mode.'
        );
      }

      try {
        const backendResult = await invokeBackendAdminModeration('delete-player', {
          targetUserId: userId,
          confirmation: confirmation.trim(),
          reason: reason?.trim() || undefined
        });

        if (!backendResult.applied) {
          await deletePlayerInFirestore(userId, confirmation, reason);
        }

        setFirestorePlayers(prev => prev.filter(p => p.id !== userId && p.uid !== userId));
        setDemoPlayers(prev => prev.filter(p => p.id !== userId && p.uid !== userId));
        setUserBadgesMap(prev => {
          if (!(userId in prev)) return prev;
          const next = { ...prev };
          delete next[userId];
          return next;
        });
        setAllUserModerationMap(prev => {
          if (!(userId in prev)) return prev;
          const next = { ...prev };
          delete next[userId];
          return next;
        });
        setFirestoreGames(reconcileGamesAfterDeletion);
        setMyFirestoreGames(reconcileGamesAfterDeletion);

        try {
          const updatedLogs = await fetchModerationLogsFromFirestore(50);
          setModerationLogs(updatedLogs);
        } catch (logErr) {
          console.warn('[AppContext] Non-fatal moderation log refresh notice after deletePlayer:', logErr);
        }

        if (backendResult.applied && backendResult.data) {
          return {
            authCleanupStatus: typeof backendResult.data.authCleanupStatus === 'string'
              ? backendResult.data.authCleanupStatus
              : undefined,
            authCleanupMessage: typeof backendResult.data.authCleanupMessage === 'string'
              ? backendResult.data.authCleanupMessage
              : undefined,
            storageDeletedCount: typeof backendResult.data.storageDeletedCount === 'number'
              ? backendResult.data.storageDeletedCount
              : undefined
          };
        }
      } catch (err) {
        console.error('[AppContext] Failed to delete player:', err);
        throw err;
      }
    } else if (isDemoActive) {
      setFirestorePlayers(prev => prev.filter(p => p.id !== userId && p.uid !== userId));
      setDemoPlayers(prev => prev.filter(p => p.id !== userId && p.uid !== userId));
      setFirestoreGames(reconcileGamesAfterDeletion);
      setMyFirestoreGames(reconcileGamesAfterDeletion);
    } else {
      throw new Error(language === 'ar' ? 'غير مصرح: صلاحيات المسؤول مطلوبة' : 'Unauthorized: Administrator privileges required');
    }
  };

  const userBadgesMapRef = useRef(userBadgesMap);
  userBadgesMapRef.current = userBadgesMap;

  const getUserBadges = useCallback((userId: string): AwardedUserBadge[] => {
    if (!userId) return [];
    if (userBadgesMap[userId]) return userBadgesMap[userId];
    if (userId === currentUser.id || userId === currentUser.uid) {
      return currentUser.badges || [];
    }
    const matched = players.find(p => p.id === userId || p.uid === userId);
    return matched?.badges || [];
  }, [userBadgesMap, currentUser.id, currentUser.uid, currentUser.badges, players]);

  const loadUserBadges = useCallback(async (userId: string, force = false): Promise<AwardedUserBadge[]> => {
    if (!userId) return [];
    if (!force && loadedBadgeUsersRef.current.has(userId)) {
      return userBadgesMapRef.current[userId] || [];
    }

    if (authStatus === 'authenticated' && !isDemoActive && isFirebaseConfigured) {
      const badges = await fetchUserBadgesFromFirestore(userId);
      loadedBadgeUsersRef.current.add(userId);
      setUserBadgesMap(prev => ({ ...prev, [userId]: badges }));
      return badges;
    }

    return userBadgesMapRef.current[userId] || [];
  }, [authStatus, isDemoActive]);

  const awardUserBadge = async (
    targetUserId: string,
    badgeId: string,
    reason?: string
  ): Promise<AwardedUserBadge> => {
    if (!currentUser.isAdmin) {
      throw new Error(language === 'ar' ? 'غير مصرح: صلاحيات المسؤول مطلوبة' : 'Unauthorized: Administrator privileges required');
    }

    if (authStatus === 'authenticated' && !isDemoActive && isFirebaseConfigured) {
      const createdBadge = await awardUserBadgeInFirestore(
        { targetUserId, badgeId, reason },
        currentUser.name
      );
      loadedBadgeUsersRef.current.add(targetUserId);
      setUserBadgesMap(prev => {
        const existing = prev[targetUserId] || [];
        const filtered = existing.filter(b => b.badgeId !== createdBadge.badgeId);
        return { ...prev, [targetUserId]: [createdBadge, ...filtered] };
      });
      const updatedLogs = await fetchModerationLogsFromFirestore(50);
      setModerationLogs(updatedLogs);
      return createdBadge;
    }

    if (isDemoActive && currentUser.isAdmin) {
      const badgeDef = getBadgeDefinition(badgeId);
      if (!badgeDef) {
        throw new Error(`Unknown or unsupported badge ID: ${badgeId}`);
      }
      const existing = userBadgesMap[targetUserId] || [];
      if (existing.some(b => b.badgeId === badgeDef.id)) {
        throw new Error(`Duplicate award blocked: user already holds the "${badgeDef.name}" badge.`);
      }
      const cleanReason = sanitizeBadgeReason(reason);
      const nowISO = new Date().toISOString();
      const adminUid = currentUser.uid || currentUser.id || 'admin-demo';
      const newBadge: AwardedUserBadge = {
        id: badgeDef.id,
        badgeId: badgeDef.id,
        userId: targetUserId,
        name: badgeDef.name,
        nameAr: badgeDef.nameAr,
        description: badgeDef.description,
        descriptionAr: badgeDef.descriptionAr,
        iconUrl: badgeDef.iconUrl,
        category: badgeDef.category,
        awardedAt: nowISO,
        awardedAtISO: nowISO,
        awardedByUid: adminUid,
        awardedByName: currentUser.name,
        ...(cleanReason ? { reason: cleanReason } : {})
      };
      loadedBadgeUsersRef.current.add(targetUserId);
      setUserBadgesMap(prev => ({
        ...prev,
        [targetUserId]: [newBadge, ...(prev[targetUserId] || [])]
      }));
      setModerationLogs(prev => [
        {
          id: `log-badge-${Date.now()}`,
          moderatorId: adminUid,
          action: 'award_badge',
          targetType: 'user',
          targetId: targetUserId,
          reason: cleanReason || `Awarded "${badgeDef.name}" badge after review`,
          details: JSON.stringify({
            badgeId: badgeDef.id,
            badgeName: badgeDef.name,
            category: badgeDef.category,
            awardedByUid: adminUid,
            awardedByName: currentUser.name,
            awardedAtISO: nowISO
          }),
          modifiedFields: ['badges', badgeDef.id],
          createdAt: nowISO,
          createdAtISO: nowISO
        },
        ...prev
      ]);
      return newBadge;
    }

    throw new Error(language === 'ar' ? 'غير مصرح: صلاحيات المسؤول مطلوبة' : 'Unauthorized: Administrator privileges required');
  };

  const revokeUserBadge = async (
    targetUserId: string,
    badgeId: string,
    reason?: string
  ): Promise<void> => {
    if (!currentUser.isAdmin) {
      throw new Error(language === 'ar' ? 'غير مصرح: صلاحيات المسؤول مطلوبة' : 'Unauthorized: Administrator privileges required');
    }

    if (authStatus === 'authenticated' && !isDemoActive && isFirebaseConfigured) {
      await revokeUserBadgeInFirestore({ targetUserId, badgeId, reason });
      loadedBadgeUsersRef.current.add(targetUserId);
      setUserBadgesMap(prev => {
        const existing = prev[targetUserId] || [];
        return { ...prev, [targetUserId]: existing.filter(b => b.badgeId !== badgeId) };
      });
      const updatedLogs = await fetchModerationLogsFromFirestore(50);
      setModerationLogs(updatedLogs);
      return;
    }

    if (isDemoActive && currentUser.isAdmin) {
      const existing = userBadgesMap[targetUserId] || [];
      const targetBadge = existing.find(b => b.badgeId === badgeId);
      if (!targetBadge) {
        throw new Error('This badge is not currently awarded to the selected user.');
      }
      const cleanReason = sanitizeBadgeReason(reason);
      const nowISO = new Date().toISOString();
      const adminUid = currentUser.uid || currentUser.id || 'admin-demo';
      setUserBadgesMap(prev => ({
        ...prev,
        [targetUserId]: (prev[targetUserId] || []).filter(b => b.badgeId !== badgeId)
      }));
      setModerationLogs(prev => [
        {
          id: `log-badge-revoke-${Date.now()}`,
          moderatorId: adminUid,
          action: 'revoke_badge',
          targetType: 'user',
          targetId: targetUserId,
          reason: cleanReason || `Revoked "${targetBadge.name}" badge`,
          details: JSON.stringify({
            badgeId,
            badgeName: targetBadge.name,
            revokedByUid: adminUid,
            revokedAtISO: nowISO
          }),
          modifiedFields: ['badges', badgeId],
          createdAt: nowISO,
          createdAtISO: nowISO
        },
        ...prev
      ]);
      return;
    }

    throw new Error(language === 'ar' ? 'غير مصرح: صلاحيات المسؤول مطلوبة' : 'Unauthorized: Administrator privileges required');
  };

  const updateCurrentUserProfile = async (updates: Partial<UserProfile>) => {
    if (isAccountBanned) {
      throw new Error('Your account is currently suspended and restricted from updating profile details.');
    }
    // Strip privileged fields that cannot be self-assigned by a normal user
    const { isAdmin: _omitAdmin, role: _omitRole, canOrganize: _omitOrganize, badges: _omitBadges, ...safeUpdates } = updates as any;
    setCurrentUser(prev => {
      const next = { ...prev, ...safeUpdates, isAdmin: prev.isAdmin };
      if (authStatus !== 'authenticated' || isDemoActive) {
        try {
          localStorage.setItem('la3ib_demo_user', JSON.stringify(next));
        } catch (e) {
          console.warn('[AppContext] Could not persist demo user to localStorage:', e);
        }
      }
      return next;
    });

    if (authStatus === 'authenticated' && firebaseUser) {
      try {
        await updateUserProfileInFirestore(firebaseUser.uid, safeUpdates);
      } catch (err) {
        console.error('Failed to sync updated profile to Firestore:', err);
        throw err;
      }
    }
  };

  /**
   * Loads factual activity and participation statistics for a player.
   * If in Authenticated Mode, queries Firestore games (targeted query for organizer or participant).
   * If in Demo Mode or if Firestore query fails, calculates against local games store gracefully.
   */
  const loadPlayerActivity = async (userId: string): Promise<PlayerActivityStats> => {
    if (!userId) {
      return {
        gamesPlayed: 0,
        gamesHosted: 0,
        upcomingGames: 0,
        sportsPlayed: [],
        recentActivities: []
      };
    }

    if (authStatus === 'authenticated' && !isDemoActive && isFirebaseConfigured) {
      try {
        const stats = await getPlayerActivityFromFirestore(userId);
        return stats;
      } catch (err) {
        console.warn(`[AppContext] Falling back to client-cached games for user ${userId} stats:`, err);
        // Fallback gracefully without breaking the profile
        const combinedGames = [...games, ...myGames];
        return calculatePlayerActivityStats(userId, combinedGames);
      }
    } else {
      // Demo Mode: calculate strictly from demo games without touching Firestore
      const combinedGames = [...games, ...myGames];
      return calculatePlayerActivityStats(userId, combinedGames);
    }
  };

  /**
   * Payment Architecture (Step 1 - Provider-Agnostic Core)
   * Handles payment inspection, initialization, and simulation.
   * Isolated locally in Demo Mode; communicates with Firestore subcollection in Authenticated Mode.
   */
  const handleGetGamePayment = async (gameId: string, userId: string): Promise<GamePayment | null> => {
    if (!gameId || !userId) return null;
    if (authStatus === 'authenticated' && !isDemoActive && isFirebaseConfigured) {
      try {
        return await getGamePayment(gameId, userId);
      } catch (err) {
        console.error('[AppContext] Failed to get game payment from Firestore:', err);
        return null;
      }
    } else {
      return demoPayments[gameId]?.[userId] || null;
    }
  };

  const handleInitializeGamePayment = async (gameId: string, userId: string): Promise<GamePayment> => {
    if (!gameId || !userId) throw new Error('gameId and userId are required to initialize payment.');
    if (authStatus === 'authenticated' && !isDemoActive && isFirebaseConfigured) {
      return await initializeGamePayment(gameId, userId);
    } else {
      const existing = demoPayments[gameId]?.[userId];
      if (existing) return existing;

      const g = games.find(item => item.id === gameId) || myGames.find(item => item.id === gameId);
      const price = g ? (g.pricePerPlayerKWD ?? 0) : 0;
      const initialStatus: PaymentStatus = price > 0 ? 'unpaid' : 'paid';
      const organizerUid = g?.organizer?.id || '';

      const nowISO = new Date().toISOString();
      const newRecord: GamePayment = {
        id: userId,
        gameId,
        userId,
        organizerId: organizerUid,
        amountKWD: price,
        currency: 'KWD',
        status: initialStatus,
        createdAt: nowISO,
        updatedAt: nowISO
      };

      setDemoPayments(prev => ({
        ...prev,
        [gameId]: {
          ...(prev[gameId] || {}),
          [userId]: newRecord
        }
      }));

      return newRecord;
    }
  };

  const handleSimulateGamePayment = async (gameId: string, userId: string): Promise<GamePayment> => {
    if (!gameId || !userId) throw new Error('gameId and userId are required to simulate payment.');
    if (authStatus === 'authenticated' && !isDemoActive && isFirebaseConfigured) {
      return await simulateGamePayment(gameId, userId);
    } else {
      let current = demoPayments[gameId]?.[userId];
      if (!current) {
        current = await handleInitializeGamePayment(gameId, userId);
      }

      if (current.status === 'paid') return current;
      if (current.status === 'refunded') {
        throw new Error('Cannot pay for a refunded payment.');
      }

      const nowISO = new Date().toISOString();
      const simTxnId = 'sim_txn_' + Date.now();
      const updated: GamePayment = {
        ...current,
        status: 'paid',
        paidAt: nowISO,
        updatedAt: nowISO,
        provider: 'simulator',
        providerPaymentId: 'sim_pay_' + userId.slice(0, 5),
        providerTransactionId: simTxnId
      };

      setDemoPayments(prev => ({
        ...prev,
        [gameId]: {
          ...(prev[gameId] || {}),
          [userId]: updated
        }
      }));

      return updated;
    }
  };

  const handleSimulateGameRefund = async (gameId: string, userId: string): Promise<GamePayment> => {
    if (!gameId || !userId) throw new Error('gameId and userId are required to simulate refund.');
    if (authStatus === 'authenticated' && !isDemoActive && isFirebaseConfigured) {
      return await simulateGameRefund(gameId, userId);
    } else {
      const current = demoPayments[gameId]?.[userId];
      if (!current) {
        throw new Error('Payment record does not exist to refund.');
      }

      if (!canTransitionPayment(current.status, 'refunded')) {
        throw new Error(`Invalid payment transition: cannot refund a payment in status "${current.status}".`);
      }

      const nowISO = new Date().toISOString();
      const updated: GamePayment = {
        ...current,
        status: 'refunded',
        refundedAt: nowISO,
        updatedAt: nowISO
      };

      setDemoPayments(prev => ({
        ...prev,
        [gameId]: {
          ...(prev[gameId] || {}),
          [userId]: updated
        }
      }));

      return updated;
    }
  };

  // Payment Link Requests State & Handlers
  const [demoPaymentLinkRequests, setDemoPaymentLinkRequests] = useState<Record<string, PaymentLinkRequest[]>>({});

  const getPaymentLinkRequests = (gameId: string): PaymentLinkRequest[] => {
    return demoPaymentLinkRequests[gameId] || [];
  };

  const handleRequestPaymentLink = async (gameId: string): Promise<PaymentLinkRequest> => {
    const targetGame = games.find(g => g.id === gameId) || myGames.find(g => g.id === gameId);
    if (!targetGame) throw new Error('Game not found.');

    const hostId = targetGame.organizer.id || (targetGame as any).organizerId;
    const effectiveUserId = (firebaseUser && !isDemoActive) ? firebaseUser.uid : (currentUser.uid || currentUser.id);
    const requesterName = currentUser.name || 'Player';
    const requesterAvatar = currentUser.avatar || '';

    if (effectiveUserId === hostId) {
      throw new Error('Host cannot request a payment link from themselves.');
    }

    if (authStatus === 'authenticated' && !isDemoActive && firebaseUser) {
      const created = await requestPaymentLinkInFirestore({
        gameId,
        requesterId: effectiveUserId,
        requesterName,
        requesterAvatar,
        hostId,
        gameTitle: targetGame.title
      });
      return created;
    }

    // Demo Mode implementation
    const existingList = demoPaymentLinkRequests[gameId] || [];
    const pendingExisting = existingList.find(r => r.requesterId === effectiveUserId && r.status === 'pending');
    if (pendingExisting) {
      throw new Error('An outstanding payment link request already exists for this match.');
    }

    const newReq: PaymentLinkRequest = {
      id: effectiveUserId,
      gameId,
      gameTitle: targetGame.title,
      requesterId: effectiveUserId,
      requesterName,
      requesterAvatar,
      hostId,
      status: 'pending',
      createdAt: new Date().toISOString()
    };

    setDemoPaymentLinkRequests(prev => ({
      ...prev,
      [gameId]: [...(prev[gameId] || []).filter(r => r.requesterId !== effectiveUserId), newReq]
    }));

    // Demo notification to host using existing notification system
    const hostNotification: AppNotification = {
      id: `demo_notif_${Date.now()}`,
      userId: hostId,
      type: 'payment_link_request',
      title: 'Payment Link Request',
      titleAr: 'طلب رابط دفع',
      message: `${requesterName} requested a payment link for "${targetGame.title}".`,
      messageAr: `طلب ${requesterName} رابط دفع لمباراة "${targetGame.title}".`,
      timestamp: 'Just now',
      read: false,
      gameId,
      actorId: effectiveUserId,
      actorName: requesterName,
      actorPhotoURL: requesterAvatar,
      createdAtISO: new Date().toISOString()
    };
    setNotifications(prev => [hostNotification, ...prev]);

    return newReq;
  };

  const handleMarkPaymentLinkRequestHandled = async (gameId: string, requesterId: string): Promise<void> => {
    const effectiveUserId = (firebaseUser && !isDemoActive) ? firebaseUser.uid : (currentUser.uid || currentUser.id);

    if (authStatus === 'authenticated' && !isDemoActive && firebaseUser) {
      await markPaymentLinkRequestHandledInFirestore({
        gameId,
        requesterId,
        hostId: effectiveUserId
      });
      return;
    }

    // Demo Mode
    setDemoPaymentLinkRequests(prev => {
      const list = prev[gameId] || [];
      return {
        ...prev,
        [gameId]: list.map(r => r.requesterId === requesterId ? { ...r, status: 'handled', handledAt: new Date().toISOString() } : r)
      };
    });
  };

  const [demoWamdNumbers, setDemoWamdNumbers] = useState<Record<string, string>>({});

  const handleGetGameWamdPhoneNumber = async (gameId: string): Promise<string | null> => {
    const targetGame = games.find(g => g.id === gameId) || myGames.find(g => g.id === gameId);
    if (!targetGame) return null;

    const currentUid = (firebaseUser && !isDemoActive) ? firebaseUser.uid : (currentUser.uid || currentUser.id);
    const organizerUid = targetGame.organizer?.id || (targetGame as any).organizerId;
    const isOrg = organizerUid === currentUid;
    const isParticipant = isOrg || (
      Array.isArray(targetGame.participantIds) && targetGame.participantIds.includes(currentUid)
    ) || (
      Array.isArray(targetGame.participants) && targetGame.participants.some(p => p.userId === currentUid || (p as any).id === currentUid)
    );

    // Enforce participant-only access (data model & security rule requirement)
    if (!isParticipant && !currentUser.isAdmin) {
      return null;
    }

    if (authStatus === 'authenticated' && !isDemoActive && firebaseUser) {
      return await fetchGameWamdDetailsFromFirestore(gameId);
    }

    // Demo Mode
    return demoWamdNumbers[gameId] || targetGame.costSharing?.wamdPhoneNumber || null;
  };

  // 5-Star Ratings & Banner Actions (Stage 2)
  const [demoRatings, setDemoRatings] = useState<Record<string, Record<string, number>>>({});

  const submitPlayerRating = async (
    gameId: string,
    targetUserId: string,
    rating: number,
    sport?: SportType
  ): Promise<boolean> => {
    const raterId = (firebaseUser && !isDemoActive) ? firebaseUser.uid : (currentUser.uid || currentUser.id);
    if (!raterId || raterId === 'guest') {
      throw new Error('Please sign in to rate players.');
    }
    if (raterId === targetUserId) {
      throw new Error('You cannot rate yourself.');
    }
    const cleanRating = Math.round(Number(rating));
    if (isNaN(cleanRating) || cleanRating < 1 || cleanRating > 5) {
      throw new Error('Rating must be between 1 and 5 stars.');
    }

    setDemoRatings(prev => ({
      ...prev,
      [gameId]: {
        ...(prev[gameId] || {}),
        [targetUserId]: cleanRating
      }
    }));

    if (authStatus === 'authenticated' && firebaseUser && !isDemoActive && isFirebaseConfigured) {
      try {
        const result = await submitPlayerRatingInFirestore(gameId, raterId, targetUserId, cleanRating, sport);
        const updateFn = (prev: UserProfile[]) => prev.map(p => {
          const pUid = p.uid || p.id;
          if (pUid === targetUserId) {
            return { ...p, rating: result.ratingAverage, ratingAverage: result.ratingAverage, ratingCount: result.ratingCount };
          }
          return p;
        });
        setFirestorePlayers(updateFn);
        setDemoPlayers(updateFn);
        return true;
      } catch (err) {
        console.warn('[Rating] Fallback to local rating state:', err);
      }
    }

    // Local / Demo state update
    const updateLocalFn = (prev: UserProfile[]) => prev.map(p => {
      const pUid = p.uid || p.id;
      if (pUid === targetUserId) {
        const curCount = p.ratingCount ?? (p.rating ? 1 : 0);
        const curAvg = p.ratingAverage ?? (p.rating || 5);
        const nextCount = curCount + 1;
        const nextAvg = Math.round(((curAvg * curCount + cleanRating) / nextCount) * 10) / 10;
        return { ...p, rating: nextAvg, ratingAverage: nextAvg, ratingCount: nextCount };
      }
      return p;
    });
    setDemoPlayers(updateLocalFn);
    setFirestorePlayers(updateLocalFn);
    return true;
  };

  const getUserGameRatings = async (gameId: string): Promise<Record<string, number>> => {
    const raterId = (firebaseUser && !isDemoActive) ? firebaseUser.uid : (currentUser.uid || currentUser.id);
    if (!raterId || raterId === 'guest') return demoRatings[gameId] || {};
    if (authStatus === 'authenticated' && firebaseUser && !isDemoActive && isFirebaseConfigured) {
      try {
        const remote = await fetchRatingsForGameAndRater(gameId, raterId);
        return { ...(demoRatings[gameId] || {}), ...remote };
      } catch {
        return demoRatings[gameId] || {};
      }
    }
    return demoRatings[gameId] || {};
  };

  const updateUserBanner = async (file: File): Promise<string> => {
    const uid = (firebaseUser && !isDemoActive) ? firebaseUser.uid : (currentUser.uid || currentUser.id);
    const bannerUrl = await uploadUserBanner(file, uid);
    setCurrentUser(prev => {
      const next = { ...prev, bannerUrl };
      if (authStatus !== 'authenticated' || isDemoActive) {
        try {
          localStorage.setItem('la3ib_demo_user', JSON.stringify(next));
        } catch {}
      }
      return next;
    });
    return bannerUrl;
  };

  const removeUserBannerAction = async (): Promise<void> => {
    const uid = (firebaseUser && !isDemoActive) ? firebaseUser.uid : (currentUser.uid || currentUser.id);
    await removeUserBanner(uid);
    setCurrentUser(prev => {
      const next = { ...prev, bannerUrl: '' };
      if (authStatus !== 'authenticated' || isDemoActive) {
        try {
          localStorage.setItem('la3ib_demo_user', JSON.stringify(next));
        } catch {}
      }
      return next;
    });
  };

  const adminEditGame = async (gameId: string, input: AdminGameEditInput, reason?: string): Promise<Game> => {
    const adminUid = (firebaseUser && !isDemoActive) ? firebaseUser.uid : (currentUser.uid || currentUser.id);
    if (!currentUser.isAdmin) {
      throw new Error(language === 'ar' ? 'غير مصرح: صلاحيات المسؤول مطلوبة' : 'Unauthorized: Admin privileges required');
    }

    if (authStatus === 'authenticated' && firebaseUser && !isDemoActive && isFirebaseConfigured) {
      return await adminEditGameInFirestore(gameId, input, adminUid, reason);
    } else if (isDemoActive) {
      // Local / Demo state update
      let updatedGame: Game | undefined;
      setDemoGames(prev => prev.map(g => {
        if (g.id !== gameId) return g;
        updatedGame = {
          ...g,
          title: input.title !== undefined ? input.title : g.title,
          description: input.description !== undefined ? input.description : g.description,
          sport: input.sport !== undefined ? input.sport : g.sport,
          skillLevel: input.skillLevel !== undefined ? input.skillLevel : g.skillLevel,
          date: input.date !== undefined ? input.date : g.date,
          startTime: input.startTime !== undefined ? input.startTime : g.startTime,
          endTime: input.endTime !== undefined ? input.endTime : g.endTime,
          courtName: input.courtName !== undefined ? input.courtName : g.courtName,
          area: input.area !== undefined ? (input.area as any) : g.area,
          maxPlayers: input.maxPlayers !== undefined ? input.maxPlayers : g.maxPlayers,
          status: input.status !== undefined ? input.status : g.status,
          visibility: input.visibility !== undefined ? input.visibility : g.visibility,
          pricePerPlayerKWD: input.pricePerPlayerKWD !== undefined ? input.pricePerPlayerKWD : g.pricePerPlayerKWD,
          costSharing: input.costSharing !== undefined ? input.costSharing : g.costSharing,
        };
        return updatedGame;
      }));
      if (!updatedGame) {
        throw new Error(`Game ${gameId} not found`);
      }
      return updatedGame;
    } else {
      throw new Error(language === 'ar' ? 'غير مصرح: صلاحيات المسؤول مطلوبة' : 'Unauthorized: Admin privileges required');
    }
  };

  const adminModeratePlayerProfile = async (targetUserId: string, input: AdminProfileModerationInput, reason?: string): Promise<void> => {
    const adminUid = (firebaseUser && !isDemoActive) ? firebaseUser.uid : (currentUser.uid || currentUser.id);
    if (!currentUser.isAdmin) {
      throw new Error(language === 'ar' ? 'غير مصرح: صلاحيات المسؤول مطلوبة' : 'Unauthorized: Admin privileges required');
    }

    if (authStatus === 'authenticated' && firebaseUser && !isDemoActive && isFirebaseConfigured) {
      await adminModeratePlayerProfileInFirestore(targetUserId, input, adminUid, reason);
    } else if (!isDemoActive) {
      throw new Error(language === 'ar' ? 'غير مصرح: صلاحيات المسؤول مطلوبة' : 'Unauthorized: Admin privileges required');
    }

    const updateProfileFn = (prev: UserProfile[]) => prev.map(p => {
      const pUid = p.uid || p.id;
      if (pUid === targetUserId) {
        return {
          ...p,
          ...(input.username !== undefined ? { username: input.username } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.nameAr !== undefined ? { nameAr: input.nameAr } : {}),
          ...(input.bio !== undefined ? { bio: input.bio } : {}),
          ...(input.avatar !== undefined ? { avatar: input.avatar } : {}),
          ...(input.favoriteSports !== undefined ? { favoriteSports: input.favoriteSports } : {}),
          ...(input.skills !== undefined ? { skills: input.skills } : {})
        };
      }
      return p;
    });

    setFirestorePlayers(updateProfileFn);
    setDemoPlayers(updateProfileFn);

    setCurrentUser(prev => {
      const prevUid = prev?.uid || prev?.id;
      if (prev && prevUid === targetUserId) {
        return {
          ...prev,
          ...(input.username !== undefined ? { username: input.username } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.nameAr !== undefined ? { nameAr: input.nameAr } : {}),
          ...(input.bio !== undefined ? { bio: input.bio } : {}),
          ...(input.avatar !== undefined ? { avatar: input.avatar } : {}),
          ...(input.favoriteSports !== undefined ? { favoriteSports: input.favoriteSports } : {}),
          ...(input.skills !== undefined ? { skills: input.skills } : {})
        };
      }
      return prev;
    });

    setSelectedPlayerProfile(prev => {
      if (prev && (prev.uid === targetUserId || prev.id === targetUserId)) {
        return {
          ...prev,
          ...(input.username !== undefined ? { username: input.username } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.nameAr !== undefined ? { nameAr: input.nameAr } : {}),
          ...(input.bio !== undefined ? { bio: input.bio } : {}),
          ...(input.avatar !== undefined ? { avatar: input.avatar } : {}),
          ...(input.favoriteSports !== undefined ? { favoriteSports: input.favoriteSports } : {}),
          ...(input.skills !== undefined ? { skills: input.skills } : {})
        };
      }
      return prev;
    });
  };

  return (
    <AppContext.Provider
      value={{
        currentUser,
        players,
        isPlayersLoading,
        playersError,
        refetchPlayers,
        games,
        myGames,
        isGamesLoading,
        isMyGamesLoading,
        gamesError,
        myGamesError,
        refetchGames,
        courts,
        myBookings,
        notifications,
        chats,
        reports,
        authStatus,
        firebaseUser,
        isDemoActive,
        authModalOpen,
        setAuthModalOpen,
        authModalMode,
        setAuthModalMode,
        loginWithEmail,
        registerWithEmail,
        loginWithGoogleAuth,
        needsProfileRecovery,
        profileRecoveryError,
        deletedAccountNotice,
        clearDeletedAccountNotice,
        completeProfileRecovery,
        logout,
        continueAsDemo,
        sendPasswordResetEmailAction,
        verifyResetCodeAction,
        confirmResetPasswordAction,
        resetPasswordModalOpen,
        setResetPasswordModalOpen,
        resetPasswordActionCode,
        setResetPasswordActionCode,
        deleteAccountAction,
        reauthenticateAction,
        checkUsername,
        activeTab,
        setActiveTab,
        selectedArea,
        setSelectedArea,
        selectedSport,
        setSelectedSport,
        language,
        setLanguage,
        themePreference,
        effectiveTheme,
        setThemePreference,
        t,
        searchQuery,
        setSearchQuery,
        bookingModalOpen,
        setBookingModalOpen,
        selectedCourtForBooking,
        setSelectedCourtForBooking,
        createGameModalOpen,
        setCreateGameModalOpen,
        createGamePrefill,
        setCreateGamePrefill,
        selectedGameForDetail,
        setSelectedGameForDetail,
        selectedGameForJoin,
        setSelectedGameForJoin,
        selectedPlayerProfile,
        setSelectedPlayerProfile,
        notificationsModalOpen,
        setNotificationsModalOpen,
        safetyModalOpen,
        setSafetyModalOpen,
        adminModalOpen,
        setAdminModalOpen,
        supportDashboardOpen,
        setSupportDashboardOpen,
        unreadSupportTicketsCount,
        hostingLimitRecord,
        serverTimeOffsetMs,
        authoritativeNowMs,
        refreshServerTimeOffset,
        bookCourtViaLi3ib,
        postBookingAsGame,
        createGame,
        joinGame,
        leaveGame,
        sendChatMessage,
        followingUserIds,
        followerUserIds,
        followersList,
        followingList,
        isFollowingUser,
        isFollowActionLoading,
        followPlayer,
        unfollowPlayer,
        toggleFollowPlayer,
        friendIds,
        incomingFriendRequests,
        outgoingFriendRequestIds,
        friendsList,
        isFriendActionLoading,
        getFriendshipStatus,
        sendFriendRequest,
        cancelFriendRequest,
        acceptFriendRequest,
        declineFriendRequest,
        incomingGameInvites,
        isGameInviteLoading,
        sendGameInvite,
        cancelGameInvite,
        acceptGameInvite,
        declineGameInvite,
        getGameInvitesForGame,
        blockedUserIds,
        blockedPlayersList,
        isPlayerBlocked,
        isBlockActionLoading,
        blockPlayer,
        unblockPlayer,
        submitReport,
        getGamePayment: handleGetGamePayment,
        initializeGamePayment: handleInitializeGamePayment,
        simulateGamePayment: handleSimulateGamePayment,
        simulateGameRefund: handleSimulateGameRefund,
        confirmAttendance,
        cancelGame,
        updateGame,
        markNotificationRead,
        markAllNotificationsRead,
        reportItem,
        updateCurrentUserProfile,
        loadPlayerActivity,
        // Admin & Moderation Backend
        moderationReports: firestoreReports,
        isModerationLoading,
        moderationLogs,
        reviewModerationReport,
        resolveModerationReport,
        dismissModerationReport,
        moderateGameCancellation,
        refreshModerationQueue,
        setAthleteOrganizingStatus,
        banPlayer,
        unbanPlayer,
        deletePlayer,
        isAccountBanned,
        paymentLinkRequests: demoPaymentLinkRequests,
        requestPaymentLink: handleRequestPaymentLink,
        markPaymentLinkRequestHandled: handleMarkPaymentLinkRequestHandled,
        getPaymentLinkRequests,
        getGameWamdPhoneNumber: handleGetGameWamdPhoneNumber,
        profileSubView,
        setProfileSubView,
        openSettings,
        submitPlayerRating,
        getUserGameRatings,
        updateUserBanner,
        removeUserBannerAction,
        isSidebarOpen,
        setIsSidebarOpen,
        toggleSidebar,
        isDesktopSidebarCollapsed,
        setIsDesktopSidebarCollapsed,
        toggleDesktopSidebar,
        isTutorialOpen,
        setIsTutorialOpen,
        tutorialStep,
        setTutorialStep,
        startTutorial,
        skipTutorial,
        completeTutorial,
        isNewlyRegistered,
        setIsNewlyRegistered,
        isTutorialPreview,
        adminEditGame,
        adminModeratePlayerProfile,
        pendingInviteGameId,
        setPendingInviteGameId,
        userBadgesMap,
        getUserBadges,
        loadUserBadges,
        awardUserBadge,
        revokeUserBadge
      }}
    >
      {children}
    </AppContext.Provider>
  );
};

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) throw new Error('useApp must be used within an AppProvider');
  return context;
};
