import { describe, it, expect, beforeEach, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppContent } from '../src/App';
import { AuthModal } from '../src/components/AuthModal';
import { OnboardingTutorial } from '../src/components/OnboardingTutorial';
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

describe('Direct App Entry, Navigation & Auth/Onboarding Integrity After Coming Soon Removal', () => {
  beforeEach(() => {
    mockAppContextValue.current = {
      activeTab: 'home',
      setActiveTab: vi.fn(),
      language: 'en' as const,
      setLanguage: vi.fn(),
      theme: 'light' as const,
      toggleTheme: vi.fn(),
      authStatus: 'unauthenticated' as const,
      firebaseUser: null,
      authModalOpen: true,
      setAuthModalOpen: vi.fn(),
      authModalMode: 'register' as const,
      setAuthModalMode: vi.fn(),
      isAccountBanned: false,
      currentUser: { ...CURRENT_USER, id: 'guest', uid: undefined, isAdmin: false, isDemoUser: false },
      logout: vi.fn(),
      loginWithEmail: vi.fn(),
      registerWithEmail: vi.fn(),
      loginWithGoogle: vi.fn(),
      checkUsername: vi.fn(),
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
      isTutorialOpen: true,
      tutorialStep: 0,
      setTutorialStep: vi.fn(),
      completeTutorial: vi.fn(),
      skipTutorial: vi.fn(),
      setIsSidebarOpen: vi.fn(),
      isTutorialPreview: false,
      startTutorial: vi.fn(),
      isDemoActive: false,
      continueAsDemo: vi.fn(),
      filters: { sport: 'All', skill: 'All', area: 'All', query: '' },
      setFilters: vi.fn(),
      blockedUserIds: new Set<string>(),
      getUserBadges: () => [],
      loadUserBadges: vi.fn().mockResolvedValue([]),
      t: (en: string, _ar: string) => en
    };
  });

  it('renders live application navigation immediately without redirect loops or Coming Soon screen', () => {
    const html = renderToStaticMarkup(<AppContent />);

    expect(html).not.toContain('COMING SOON!');
    expect(html).not.toContain('Return to Coming Soon');
    expect(html).toContain('Home');
    expect(html).toContain('Community');
    expect(html).toContain('Map');
    expect(html).toContain('My Games');
  });

  it('preserves registration and login UI inside AuthModal when opened', () => {
    const html = renderToStaticMarkup(<AuthModal />);
    expect(html).toContain('Create');
  });

  it('keeps OnboardingTutorial functional for first-time users without launch gates', () => {
    const html = renderToStaticMarkup(<OnboardingTutorial />);
    expect(html).toContain('Welcome to La3ib!');
  });
});
