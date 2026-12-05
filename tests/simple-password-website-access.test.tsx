import { describe, it, expect, beforeEach, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppContent } from '../src/App';
import { CURRENT_USER } from '../src/data/mockData';

const { mockAppContextValue } = vi.hoisted(() => ({
  mockAppContextValue: { current: {} as any }
}));

vi.mock('../src/context/AppContext', () => ({
  AppProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useApp: () => mockAppContextValue.current
}));

vi.mock('canvas-confetti', () => ({
  default: vi.fn()
}));

function buildBaseAppState(overrides: Record<string, any> = {}) {
  return {
    activeTab: 'home',
    setActiveTab: vi.fn(),
    language: 'en' as const,
    setLanguage: vi.fn(),
    theme: 'light' as const,
    toggleTheme: vi.fn(),
    authStatus: 'unauthenticated' as const,
    firebaseUser: null,
    setAuthModalOpen: vi.fn(),
    authModalOpen: false,
    authModalMode: 'login' as const,
    setAuthModalMode: vi.fn(),
    isAccountBanned: false,
    currentUser: { ...CURRENT_USER, id: 'guest', uid: undefined, isAdmin: false, isDemoUser: false },
    logout: vi.fn(),
    games: [],
    myGames: [],
    players: [],
    courts: [],
    reports: [],
    moderationReports: [],
    isModerationLoading: false,
    moderationLogs: [],
    notifications: [],
    unreadNotificationsCount: 0,
    unreadSupportTicketsCount: 0,
    supportDashboardOpen: false,
    setSupportDashboardOpen: vi.fn(),
    setNotificationsModalOpen: vi.fn(),
    notificationsModalOpen: false,
    setAdminModalOpen: vi.fn(),
    adminModalOpen: false,
    setCreateGameModalOpen: vi.fn(),
    createGameModalOpen: false,
    joinPaymentModalOpen: false,
    setJoinPaymentModalOpen: vi.fn(),
    selectedGameForDetail: null,
    setSelectedGameForDetail: vi.fn(),
    selectedPlayerProfile: null,
    setSelectedPlayerProfile: vi.fn(),
    resetPasswordModalOpen: false,
    setResetPasswordModalOpen: vi.fn(),
    onboardingStep: null,
    showTutorial: false,
    setShowTutorial: vi.fn(),
    startTutorial: vi.fn(),
    completeTutorial: vi.fn(),
    isDemoActive: false,
    continueAsDemo: vi.fn(),
    filters: { sport: 'All', skill: 'All', area: 'All', query: '' },
    setFilters: vi.fn(),
    blockedUserIds: new Set<string>(),
    getUserBadges: () => [],
    loadUserBadges: vi.fn().mockResolvedValue([]),
    t: (en: string, _ar: string) => en,
    ...overrides
  };
}

describe('Direct Public Application Access (Coming Soon Gate Removed)', () => {
  beforeEach(() => {
    mockAppContextValue.current = buildBaseAppState();
  });

  it('allows new users to access the live La3ib home screen and sign-in/register bar immediately without Coming Soon', () => {
    const html = renderToStaticMarkup(<AppContent />);

    expect(html).not.toContain('COMING SOON!');
    expect(html).not.toContain('coming_soon.webp');
    expect(html).toContain('Sign In / Register');
    expect(html).toContain('Home');
    expect(html).toContain('Community');
  });

  it('allows returning authenticated users to access the application normally without Coming Soon', () => {
    mockAppContextValue.current = buildBaseAppState({
      authStatus: 'authenticated',
      firebaseUser: { uid: 'user-returning-1', email: 'player@la3ib.kw', emailVerified: true },
      currentUser: { ...CURRENT_USER, id: 'user-returning-1', uid: 'user-returning-1', isAdmin: false, isDemoUser: false }
    });

    const html = renderToStaticMarkup(<AppContent />);

    expect(html).not.toContain('COMING SOON!');
    expect(html).not.toContain('Return to Coming Soon');
    expect(html).not.toContain('Sign In / Register');
    expect(html).toContain('Home');
  });

  it('keeps guest mode unprivileged without exposing admin dashboard identity or buttons', () => {
    const html = renderToStaticMarkup(<AppContent />);

    expect(html).not.toContain('Admin Dashboard');
    expect(html).not.toContain('لوحة التحكم للمشرف');
    expect(html).not.toContain('khalidalami5555@gmail.com');
  });
});
