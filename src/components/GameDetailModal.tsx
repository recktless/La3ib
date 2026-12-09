import React, { useState, useEffect, useRef } from 'react';
import { useApp } from '../context/AppContext';
import { 
  X, 
  Calendar, 
  Clock, 
  MapPin, 
  Users, 
  DollarSign, 
  MessageSquare, 
  Send, 
  Share2, 
  ShieldAlert, 
  AlertTriangle, 
  CheckCircle2, 
  Megaphone,
  UserCheck,
  UserX,
  Settings,
  Sparkles,
  AlertCircle,
  Loader2,
  Lock,
  UserPlus,
  Search,
  Check,
  RotateCcw,
  Link2,
  Copy,
  ExternalLink,
  Navigation
} from 'lucide-react';
import { subscribeToGameChat, subscribeToGameInvitesForGame, calculateGameFinancialSummary, subscribeToPaymentLinkRequestsForGame, isGameExpiredKuwait } from '../lib/firebase';
import { 
  ChatMessage, 
  GameInvite, 
  ReportReason, 
  resolvePlayerAvatar,
  resolveLivePlayerAvatar,
  handleAvatarImageError, 
  PaymentLinkRequest, 
  getCostSharingMethods, 
  isCostSharingMethodSelected,
  getSportLabel,
  getSkillLabel,
  getKuwaitAreaLabel,
  formatPlayerRating,
  formatTimeRange12Hour
} from '../types';
import { resolveGameLocation, formatLatLngDisplay } from '../lib/location';
import { shareGame } from '../lib/sharing';

const GAME_REPORT_REASONS: { key: ReportReason; en: string; ar: string }[] = [
  { key: 'inappropriate_behavior', en: 'Inappropriate or offensive behavior', ar: 'سلوك مسيء أو غير لائق' },
  { key: 'scam_or_fraud', en: 'Fake game or financial scam', ar: 'مباراة وهمية أو احتيال مالي' },
  { key: 'unsafe_behavior', en: 'Unsafe venue or game conditions', ar: 'مكان أو ظروف غير آمنة للعب' },
  { key: 'spam', en: 'Spam or irrelevant listing', ar: 'إعلانات مزعجة أو غير ملائمة' },
  { key: 'fake_profile', en: 'Impersonation or false organizer', ar: 'انتحال شخصية أو منظم وهمي' },
  { key: 'harassment', en: 'Harassment in game or chat', ar: 'مضايقة أو إساءة في المباراة أو الشات' },
  { key: 'other', en: 'Other reason', ar: 'سبب آخر' },
];

export const GameDetailModal: React.FC<{ initialTab?: 'details' | 'chat' | 'organizer' }> = ({
  initialTab = 'details'
}) => {
  const { 
    selectedGameForDetail, 
    setSelectedGameForDetail, 
    setSelectedGameForJoin,
    setSelectedPlayerProfile,
    games,
    myGames,
    currentUser, 
    chats, 
    sendChatMessage, 
    leaveGame, 
    cancelGame,
    submitReport,
    reportItem,
    authStatus,
    isDemoActive,
    setAuthModalOpen,
    setAuthModalMode,
    players,
    friendIds,
    followingUserIds,
    sendGameInvite,
    cancelGameInvite,
    isGameInviteLoading,
    getGameInvitesForGame,
    joinGame,
    setCreateGamePrefill,
    setCreateGameModalOpen,
    requestPaymentLink,
    markPaymentLinkRequestHandled,
    getPaymentLinkRequests,
    getGameWamdPhoneNumber,
    authoritativeNowMs,
    language,
    t 
  } = useApp();

  const [activeTab, setActiveTab] = useState<'details' | 'chat' | 'organizer'>(initialTab);
  const [chatInput, setChatInput] = useState('');
  const [announcementInput, setAnnouncementInput] = useState('');
  const [showAnnouncementBox, setShowAnnouncementBox] = useState(false);
  
  // Step 6: Standardized Game Report State
  const [showReportForm, setShowReportForm] = useState(false);
  const [selectedReportReason, setSelectedReportReason] = useState<ReportReason>('inappropriate_behavior');
  const [reportDetails, setReportDetails] = useState('');
  const [isSubmittingReport, setIsSubmittingReport] = useState(false);
  const [reportFeedback, setReportFeedback] = useState<string | null>(null);

  const [isLeaving, setIsLeaving] = useState(false);
  const [leaveError, setLeaveError] = useState<string | null>(null);
  const [isCancelling, setIsCancelling] = useState(false);
  const [isJoining, setIsJoining] = useState(false);
  const [paymentLinkRequested, setPaymentLinkRequested] = useState(false);
  const [paymentLinkRequests, setPaymentLinkRequests] = useState<PaymentLinkRequest[]>(() => {
    const gId = selectedGameForDetail?.id;
    if (gId && typeof getPaymentLinkRequests === 'function') {
      try {
        return getPaymentLinkRequests(gId) || [];
      } catch {
        return [];
      }
    }
    return [];
  });
  const [isRequestingLink, setIsRequestingLink] = useState(false);
  const [linkRequestFeedback, setLinkRequestFeedback] = useState<string | null>(null);
  const [linkRequestError, setLinkRequestError] = useState<string | null>(null);
  const [handlingRequesterId, setHandlingRequesterId] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [shareNotice, setShareNotice] = useState<string | null>(null);

  const handleShareClick = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!game) return;
    const res = await shareGame(game, language);
    if (res.copiedToClipboard) {
      setShareNotice(language === 'ar' ? 'تم نسخ رابط الدعوة إلى الحافظة! 📋' : 'Invite link copied to clipboard! 📋');
      setTimeout(() => setShareNotice(null), 3000);
    }
  };

  // WAMD Phone Number State for Joined Participants & Host
  const [wamdPhoneNumber, setWamdPhoneNumber] = useState<string | null>(null);
  const [isWamdLoading, setIsWamdLoading] = useState(false);
  const [wamdCopied, setWamdCopied] = useState(false);

  // Invite Players Modal State
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [inviteSearchQuery, setInviteSearchQuery] = useState('');
  const [inviteFilter, setInviteFilter] = useState<'all' | 'friends' | 'following'>('all');
  const [firestoreInvitesMap, setFirestoreInvitesMap] = useState<Record<string, GameInvite>>({});
  const [inviteError, setInviteError] = useState<string | null>(null);

  // Real-time Firestore chat state for Authenticated Mode
  const [firestoreMessages, setFirestoreMessages] = useState<ChatMessage[] | null>(null);
  const [isChatLoading, setIsChatLoading] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [isSendingMessage, setIsSendingMessage] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Derive active game properties safely even when selectedGameForDetail is null
  const selectedGameId = selectedGameForDetail?.id;
  const game = selectedGameId 
    ? ((myGames && myGames.find(g => g.id === selectedGameId)) ||
       games.find(g => g.id === selectedGameId) || 
       selectedGameForDetail)
    : null;

  const userUid = currentUser?.uid || currentUser?.id || '';

  const handleCloseReportForm = () => {
    setShowReportForm(false);
    setReportDetails('');
    setSelectedReportReason('inappropriate_behavior');
    setReportFeedback(null);
  };

  // Reset stale report form state on account switch or game change without clearing while composing
  const lastGameAndUserRef = useRef({ gameId: game?.id, userUid });
  useEffect(() => {
    if (lastGameAndUserRef.current.gameId !== game?.id || lastGameAndUserRef.current.userUid !== userUid) {
      lastGameAndUserRef.current = { gameId: game?.id, userUid };
      setReportDetails('');
      setSelectedReportReason('inappropriate_behavior');
      setReportFeedback(null);
      setShowReportForm(false);
    }
  }, [game?.id, userUid]);

  useEffect(() => {
    setPaymentLinkRequested(false);
  }, [game?.id]);

  const organizerId = game?.organizer?.id || (game as any)?.organizerId || '';
  const isOrganizer = Boolean(game && organizerId && organizerId === userUid);
  const isJoined = Boolean(
    game && (
      (Array.isArray(game.participantIds) && game.participantIds.includes(userUid)) ||
      (Array.isArray(game.participants) && game.participants.some(p => p.userId === userUid || (p as any).id === userUid))
    )
  );
  const isParticipant = isOrganizer || isJoined;
  const isGameExpired = Boolean(game && isGameExpiredKuwait(game, authoritativeNowMs ?? Date.now()));
  const isGameCompleted = Boolean(game && (game.status === 'Completed' || isGameExpired));
  const isGameCancelled = Boolean(game && game.status === 'Cancelled');
  const isGameLocked = isGameCancelled || isGameCompleted;

  // Real-time or authorized fetch of WAMD phone number
  useEffect(() => {
    let isCancelled = false;
    if (game?.id && game.costSharing?.enabled && isCostSharingMethodSelected(game.costSharing, 'wamd') && isParticipant) {
      if (typeof getGameWamdPhoneNumber === 'function') {
        setIsWamdLoading(true);
        getGameWamdPhoneNumber(game.id)
          .then(phone => {
            if (!isCancelled) setWamdPhoneNumber(phone);
          })
          .catch(() => {
            if (!isCancelled) setWamdPhoneNumber(null);
          })
          .finally(() => {
            if (!isCancelled) setIsWamdLoading(false);
          });
      } else {
        setWamdPhoneNumber(game.costSharing?.wamdPhoneNumber || null);
      }
    } else {
      setWamdPhoneNumber(null);
    }
    return () => {
      isCancelled = true;
    };
  }, [game?.id, game?.costSharing?.enabled, isParticipant, getGameWamdPhoneNumber]);

  const handleCopyWamdNumber = (phone: string | null) => {
    if (!phone) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(phone);
      }
    } catch (e) {
      console.warn('Failed to copy to clipboard', e);
    }
    setWamdCopied(true);
    setTimeout(() => setWamdCopied(false), 2000);
  };

  // Real-time subscription to payment link requests for this game
  useEffect(() => {
    if (!game?.id) {
      setPaymentLinkRequests([]);
      return;
    }

    if (authStatus === 'authenticated' && !isDemoActive) {
      const unsub = subscribeToPaymentLinkRequestsForGame(game.id, (reqs) => {
        setPaymentLinkRequests(reqs);
      });
      return () => unsub();
    } else {
      if (typeof getPaymentLinkRequests === 'function') {
        setPaymentLinkRequests(getPaymentLinkRequests(game.id));
      }
    }
  }, [game?.id, authStatus, isDemoActive, getPaymentLinkRequests]);

  const userPendingRequest = paymentLinkRequests.find(
    r => r.requesterId === userUid && r.status === 'pending'
  );
  const isLinkRequested = Boolean(userPendingRequest || paymentLinkRequested);

  const handleRequestLink = async () => {
    if (!game || isGameLocked) return;
    if (isLinkRequested || isRequestingLink) return;
    setIsRequestingLink(true);
    setLinkRequestError(null);
    setLinkRequestFeedback(null);
    try {
      if (typeof requestPaymentLink === 'function') {
        await requestPaymentLink(game.id);
      }
      setPaymentLinkRequested(true);
      setLinkRequestFeedback(
        t(
          'Your payment link request has been sent to the host. The host will contact you in the match chat.',
          'تم إرسال طلب رابط الدفع إلى المنظم بنجاح. سيتواصل معك المنظم عبر شات المباراة.'
        )
      );
    } catch (err: any) {
      setLinkRequestError(err?.message || 'Failed to request payment link.');
    } finally {
      setIsRequestingLink(false);
    }
  };

  const handleMarkHandled = async (requesterId: string) => {
    if (!game) return;
    setHandlingRequesterId(requesterId);
    try {
      if (typeof markPaymentLinkRequestHandled === 'function') {
        await markPaymentLinkRequestHandled(game.id, requesterId);
      }
      setPaymentLinkRequests(prev =>
        prev.map(r => r.requesterId === requesterId ? { ...r, status: 'handled', handledAt: new Date().toISOString() } : r)
      );
    } catch (err: any) {
      setActionError(err?.message || 'Failed to update request.');
    } finally {
      setHandlingRequesterId(null);
    }
  };

  // Real-time onSnapshot subscription for authenticated participants
  useEffect(() => {
    // If modal is closed or game is null, reset chat state
    if (!game?.id) {
      setFirestoreMessages(null);
      setIsChatLoading(false);
      setChatError(null);
      return;
    }

    // Demo Mode or unauthenticated: do NOT attach Firestore listener
    if (authStatus !== 'authenticated' || isDemoActive || !userUid) {
      setFirestoreMessages(null);
      setIsChatLoading(false);
      setChatError(null);
      return;
    }

    // Only participants can read messages from Firestore
    if (!isParticipant) {
      setFirestoreMessages(null);
      setIsChatLoading(false);
      setChatError(null);
      return;
    }

    console.log(`[GameDetailModal] Subscribing to real-time chat for game ${game.id}`);
    setIsChatLoading(true);
    setChatError(null);
    let isSubscribed = true;

    const unsubscribe = subscribeToGameChat(
      game.id,
      (messages) => {
        if (!isSubscribed) return;
        setFirestoreMessages(messages);
        setIsChatLoading(false);
        setChatError(null);
      },
      (err) => {
        if (!isSubscribed) return;
        console.error('[GameDetailModal] Game chat error:', err);
        setIsChatLoading(false);
        setChatError(err?.message || 'Failed to load chat messages.');
      }
    );

    return () => {
      console.log(`[GameDetailModal] Unsubscribing from chat for game ${game.id}`);
      isSubscribed = false;
      unsubscribe();
    };
  }, [game?.id, isParticipant, authStatus, isDemoActive, userUid]);

  // Real-time onSnapshot subscription for game invites (organizer view)
  useEffect(() => {
    if (!game?.id || !isOrganizer || authStatus !== 'authenticated' || isDemoActive) {
      setFirestoreInvitesMap({});
      return;
    }

    console.log(`[GameDetailModal] Subscribing to game invites for game ${game.id}`);
    let isSubscribed = true;
    const unsubscribe = subscribeToGameInvitesForGame(
      game.id,
      (invites) => {
        if (!isSubscribed) return;
        setFirestoreInvitesMap(invites);
      },
      (err) => {
        console.warn('[GameDetailModal] Game invites subscription notice:', err);
      }
    );

    return () => {
      isSubscribed = false;
      unsubscribe();
    };
  }, [game?.id, isOrganizer, authStatus, isDemoActive]);

  // Auto-scroll chat to latest message
  useEffect(() => {
    if (activeTab === 'chat' && game?.id) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [activeTab, firestoreMessages, game?.id ? chats[game.id] : undefined]);

  // Early return: Only AFTER all hooks have executed unconditionally
  if (!selectedGameForDetail || !game) {
    return null;
  }

  const spotsLeft = game.maxPlayers - (game.participants?.length || 0);

  // Resolve chat messages: Firestore when authenticated participant, local demo otherwise
  const isRealChatMode = authStatus === 'authenticated' && !isDemoActive && isParticipant;
  const gameChat = isRealChatMode 
    ? (firestoreMessages !== null ? firestoreMessages : [])
    : (chats[game.id] || []);

  // Organizer Financials using production helper
  const { totalCollectedKWD, organizerShareKWD } = calculateGameFinancialSummary(game.totalCourtCostKWD, game.participants);

  const handleCancelGame = async () => {
    if (!game?.id || isCancelling) return;
    if (!isOrganizer) {
      setActionError(t('Only the organizer can cancel this game.', 'فقط منظم المباراة يمكنه إلغاء هذه المباراة.'));
      return;
    }
    if (isGameLocked) {
      setActionError(t('This match is already concluded or cancelled.', 'هذه المباراة مكتملة أو ملغاة بالفعل.'));
      return;
    }

    try {
      setIsCancelling(true);
      setActionError(null);
      setLeaveError(null);
      setActionSuccess(null);
      await cancelGame(game.id, 'Organizer initiated match cancellation');
      setActionSuccess(t('Match cancelled successfully. All participant records and history have been preserved.', 'تم إلغاء المباراة بنجاح. تم حفظ سجلات اللاعبين والتاريخ.'));
    } catch (err: any) {
      console.error('[GameDetailModal] Cancel game failed:', err);
      setActionError(err?.message || t('Failed to cancel game. Please try again.', 'فشل في إلغاء المباراة. يرجى المحاولة مرة أخرى.'));
    } finally {
      setIsCancelling(false);
    }
  };

  const handleLeaveGame = async () => {
    if (isOrganizer) {
      setLeaveError(t('The game organizer cannot leave the game. You can cancel the game instead.', 'لا يمكن لمنظم المباراة المغادرة كلاعب. يمكنك إلغاء المباراة بدلاً من ذلك.'));
      return;
    }
    if (isGameLocked) {
      setLeaveError(t('This match has ended or was cancelled.', 'انتهت هذه المباراة أو تم إلغاؤها.'));
      return;
    }
    setIsLeaving(true);
    setLeaveError(null);
    setActionError(null);
    setActionSuccess(null);
    try {
      await leaveGame(game.id);
    } catch (err: any) {
      console.error('[GameDetailModal] Leave game failed:', err);
      setLeaveError(err?.message || 'Failed to leave match. Please try again.');
    } finally {
      setIsLeaving(false);
    }
  };

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!chatInput.trim() || isSendingMessage) return;
    if (isGameLocked && !currentUser?.isAdmin) {
      setChatError(t('This match has ended or was cancelled. Chat is read-only.', 'انتهت هذه المباراة أو تم إلغاؤها. المحادثة للقراءة فقط.'));
      return;
    }
    const textToSend = chatInput.trim();
    setChatInput('');
    setChatError(null);
    try {
      setIsSendingMessage(true);
      await sendChatMessage(game.id, textToSend, false);
    } catch (err: any) {
      console.error('[GameDetailModal] Failed to send chat message:', err);
      setChatError(err?.message || 'Failed to send message. Please try again.');
    } finally {
      setIsSendingMessage(false);
    }
  };

  const handleSendAnnouncement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!announcementInput.trim() || isSendingMessage) return;
    if (isGameLocked && !currentUser?.isAdmin) {
      setChatError(t('This match has ended or was cancelled.', 'انتهت هذه المباراة أو تم إلغاؤها.'));
      return;
    }
    const textToSend = announcementInput.trim();
    setAnnouncementInput('');
    setShowAnnouncementBox(false);
    setChatError(null);
    try {
      setIsSendingMessage(true);
      await sendChatMessage(game.id, textToSend, true);
    } catch (err: any) {
      console.error('[GameDetailModal] Failed to send announcement:', err);
      setChatError(err?.message || 'Failed to send announcement.');
    } finally {
      setIsSendingMessage(false);
    }
  };

  const handleReport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (authStatus !== 'authenticated' && !isDemoActive) {
      setAuthModalMode('login');
      setAuthModalOpen(true);
      return;
    }

    try {
      setIsSubmittingReport(true);
      setReportFeedback(null);
      await submitReport({
        reportedGameId: game.id,
        reason: selectedReportReason,
        details: reportDetails.trim() || undefined
      });
      setReportFeedback(t('Report submitted. Our moderation team is reviewing this match.', 'تم إرسال البلاغ بنجاح. فريق الإشراف يقوم بمراجعة المباراة.'));
      setTimeout(() => {
        handleCloseReportForm();
      }, 1500);
    } catch (err: any) {
      console.error('[GameDetailModal] Report submission error:', err);
      setReportFeedback(err?.message || 'Failed to submit report. Please try again.');
    } finally {
      setIsSubmittingReport(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-slate-950/70 overflow-y-auto animate-fade-in">
      <div 
        className="relative w-full max-w-3xl bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E] rounded-3xl shadow-2xl overflow-hidden flex flex-col my-auto max-h-[92dvh] animate-scale-in"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-3.5 sm:px-6 py-3 sm:py-4 border-b border-[#BFDBFE] dark:border-[#22304E] bg-[#EEF4FF] dark:bg-[#0B1120]">
          {/* Mobile Layout (< sm): 2-tier hierarchy so sport badge, title, and buttons never collide */}
          <div className="flex flex-col gap-2.5 sm:hidden">
            {/* Row 1: Sport Badge + Area + Actions */}
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-xs font-black text-[#1246DF] dark:text-[#05BCD1] uppercase tracking-wider bg-white dark:bg-[#1B253D] border border-[#BFDBFE] dark:border-[#2A3B5C] px-2.5 py-0.5 rounded-full shrink-0">
                  {getSportLabel(game.sport, language)}
                </span>
                <span className="text-[11px] text-[#1246DF] dark:text-[#05BCD1] font-bold truncate">
                  {getKuwaitAreaLabel(game.area, language)}
                </span>
              </div>

              {/* Action Buttons: Share, Report, Close */}
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={handleShareClick}
                  aria-label={t('Share game', 'مشاركة المباراة')}
                  title={t('Share game', 'مشاركة المباراة')}
                  className="w-9 h-9 rounded-xl flex items-center justify-center text-slate-500 dark:text-slate-400 hover:text-[#1246DF] dark:hover:text-[#05BCD1] hover:bg-slate-200/80 dark:hover:bg-[#1B253D] transition-colors cursor-pointer shrink-0 active:scale-95"
                >
                  <Share2 className="w-4 h-4" />
                </button>

                <button
                  onClick={() => {
                    setReportDetails('');
                    setSelectedReportReason('inappropriate_behavior');
                    setReportFeedback(null);
                    setShowReportForm(true);
                  }}
                  className="w-9 h-9 rounded-xl flex items-center justify-center text-slate-400 hover:text-rose-500 hover:bg-slate-200/80 dark:hover:bg-[#1B253D] transition-colors cursor-pointer shrink-0 active:scale-95"
                  title={t('Report Game', 'الإبلاغ عن المباراة')}
                  aria-label={t('Report Game', 'الإبلاغ عن المباراة')}
                >
                  <ShieldAlert className="w-4 h-4" />
                </button>

                <button 
                  onClick={() => setSelectedGameForDetail(null)}
                  className="w-9 h-9 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-[#1B253D] dark:hover:bg-[#22304E] text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors flex items-center justify-center cursor-pointer shrink-0"
                  aria-label={t('Close', 'إغلاق')}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Row 2: Title & Court Name (Full available width, wraps naturally) */}
            <div className="min-w-0">
              <h2 className="text-base font-bold text-slate-900 dark:text-white break-words leading-snug">
                {game.title}
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5 break-words">
                {game.locationType === 'general'
                  ? `${getKuwaitAreaLabel(game.area, language)} • ${t('General area', 'منطقة عامة')}`
                  : game.courtName}
              </p>
            </div>
          </div>

          {/* Tablet & Desktop Layout (sm:): Single-row flex layout */}
          <div className="hidden sm:flex items-center justify-between gap-4 min-w-0">
            <div className="flex items-center gap-3 min-w-0 flex-1">
              <span className="text-xs font-black text-[#1246DF] dark:text-[#05BCD1] uppercase tracking-wider bg-white dark:bg-[#1B253D] border border-[#BFDBFE] dark:border-[#2A3B5C] px-2.5 py-0.5 rounded-full shrink-0">
                {getSportLabel(game.sport, language)}
              </span>
              <div className="min-w-0 flex-1">
                <h2 className="text-base md:text-lg font-bold text-slate-900 dark:text-white break-words leading-tight">
                  {game.title}
                </h2>
                <p className="text-xs text-slate-600 dark:text-slate-400 truncate mt-0.5">
                  {game.locationType === 'general' ? (
                    <>
                      <span className="text-[#1246DF] dark:text-[#05BCD1] font-semibold">{getKuwaitAreaLabel(game.area, language)}</span> • {t('General area', 'منطقة عامة')}
                    </>
                  ) : (
                    <>
                      {game.courtName} • <span className="text-[#1246DF] dark:text-[#05BCD1] font-semibold">{getKuwaitAreaLabel(game.area, language)}</span>
                    </>
                  )}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={handleShareClick}
                aria-label={t('Share game', 'مشاركة المباراة')}
                title={t('Share game', 'مشاركة المباراة')}
                className="w-10 h-10 rounded-xl flex items-center justify-center text-slate-500 dark:text-slate-400 hover:text-[#1246DF] dark:hover:text-[#05BCD1] hover:bg-slate-200/80 dark:hover:bg-[#1B253D] transition-colors cursor-pointer shrink-0 active:scale-95"
              >
                <Share2 className="w-4 h-4" />
              </button>

              <button
                onClick={() => {
                  setReportDetails('');
                  setSelectedReportReason('inappropriate_behavior');
                  setReportFeedback(null);
                  setShowReportForm(true);
                }}
                className="w-10 h-10 rounded-xl flex items-center justify-center text-slate-400 hover:text-rose-500 hover:bg-slate-200/80 dark:hover:bg-[#1B253D] transition-colors cursor-pointer shrink-0 active:scale-95"
                title={t('Report Game', 'الإبلاغ عن المباراة')}
                aria-label={t('Report Game', 'الإبلاغ عن المباراة')}
              >
                <ShieldAlert className="w-4 h-4" />
              </button>

              <button 
                onClick={() => setSelectedGameForDetail(null)}
                className="w-10 h-10 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-[#1B253D] dark:hover:bg-[#22304E] text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors flex items-center justify-center cursor-pointer shrink-0"
                aria-label={t('Close', 'إغلاق')}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>

        {/* Share Feedback Toast Overlay */}
        {shareNotice && (
          <div className="bg-slate-900 text-white text-xs py-2 px-4 text-center font-bold animate-fade-in flex items-center justify-center gap-2">
            <span>{shareNotice}</span>
          </div>
        )}

        {/* Responsive, horizontally scrollable tab bar with natural-width tabs */}
        <div className="w-full border-b border-slate-200 dark:border-[#22304E] bg-slate-100/60 dark:bg-[#0B1120] px-2 sm:px-6 overflow-x-auto scrollbar-none flex-nowrap scroll-smooth touch-pan-x flex items-center">
          <button
            onClick={() => setActiveTab('details')}
            className={`shrink-0 whitespace-nowrap min-w-max py-3 px-3.5 sm:px-5 text-xs font-bold border-b-2 transition-all flex items-center gap-1.5 cursor-pointer ${
              activeTab === 'details'
                ? 'border-[#1246DF] dark:border-[#05BCD1] text-[#1246DF] dark:text-[#05BCD1]'
                : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <Users className="w-3.5 h-3.5 shrink-0" />
            <span>{t('Details & Roster', 'التفاصيل وقائمة اللاعبين')}</span>
            <span className="text-[10px] bg-slate-200/80 dark:bg-[#1B253D] text-slate-700 dark:text-slate-300 px-1.5 py-0.2 rounded-full font-bold">
              {game.participants.length}/{game.maxPlayers}
            </span>
          </button>

          <button
            onClick={() => setActiveTab('chat')}
            className={`shrink-0 whitespace-nowrap min-w-max py-3 px-3.5 sm:px-5 text-xs font-bold border-b-2 transition-all flex items-center gap-1.5 cursor-pointer ${
              activeTab === 'chat'
                ? 'border-[#1246DF] dark:border-[#05BCD1] text-[#1246DF] dark:text-[#05BCD1]'
                : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <MessageSquare className="w-3.5 h-3.5 shrink-0" />
            <span>{t('Game Chat', 'شات المباراة')}</span>
            {gameChat.length > 0 && (
              <span className="text-[10px] bg-slate-200/80 dark:bg-[#1B253D] text-slate-700 dark:text-slate-300 px-1.5 py-0.2 rounded-full font-bold">
                {gameChat.length}
              </span>
            )}
          </button>

          {isOrganizer && (
            <button
              onClick={() => setActiveTab('organizer')}
              className={`shrink-0 whitespace-nowrap min-w-max py-3 px-3.5 sm:px-5 text-xs font-bold border-b-2 transition-all flex items-center gap-1.5 cursor-pointer ${
                activeTab === 'organizer'
                  ? 'border-amber-500 text-amber-600 dark:text-amber-400'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-amber-600 dark:hover:text-amber-300'
              }`}
            >
              <Settings className="w-3.5 h-3.5 shrink-0" />
              <span>{t('Organizer Dashboard', 'لوحة المنظم المالية')}</span>
              {paymentLinkRequests.filter(r => r.status === 'pending').length > 0 && (
                <span className="ms-1 px-1.5 py-0.2 rounded-full bg-amber-500 text-white font-bold text-[10px]">
                  {paymentLinkRequests.filter(r => r.status === 'pending').length}
                </span>
              )}
            </button>
          )}
        </div>

        {/* Subtle Status Indicator for Cancelled or Completed / Expired games */}
        {isGameLocked && (
          <div className={`mx-4 sm:mx-6 mt-4 p-3 rounded-xl border flex items-center gap-2.5 text-xs ${
            isGameCancelled
              ? 'bg-rose-50 dark:bg-rose-950/40 border-rose-300 dark:border-rose-800 text-rose-800 dark:text-rose-200'
              : 'bg-slate-100 dark:bg-[#1B253D] border-slate-300 dark:border-[#22304E] text-slate-700 dark:text-slate-300'
          }`}>
            {isGameCancelled ? (
              <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            )}
            <div className="flex-1">
              <span className="font-bold">
                {isGameCancelled 
                  ? t('This match has been cancelled.', 'تم إلغاء هذه المباراة.')
                  : t('This match has concluded.', 'انتهت هذه المباراة.')}
              </span>
              <span className="text-[11px] opacity-80 ms-1.5">
                • {t('Details and chat history are read-only.', 'التفاصيل وسجل المحادثة للقراءة فقط.')}
              </span>
            </div>
          </div>
        )}

        {/* Success notification banner if match cancellation succeeds */}
        {actionSuccess && (
          <div className="mx-6 mt-4 p-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800 rounded-xl flex items-center gap-2.5 text-xs text-emerald-800 dark:text-emerald-200">
            <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="flex-1 font-semibold">{actionSuccess}</span>
            <button
              onClick={() => setActionSuccess(null)}
              className="text-emerald-600 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-white text-xs font-bold px-2 py-0.5"
            >
              ✕
            </button>
          </div>
        )}

        {/* Error notification banner if leave or cancel action fails */}
        {(actionError || leaveError) && (
          <div className="mx-6 mt-4 p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 rounded-xl flex items-center gap-2.5 text-xs text-rose-800 dark:text-rose-200">
            <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            <span className="flex-1 font-semibold">{actionError || leaveError}</span>
            <button
              onClick={() => {
                setActionError(null);
                setLeaveError(null);
              }}
              className="text-rose-600 dark:text-rose-400 hover:text-rose-800 dark:hover:text-white text-xs font-bold px-2 py-0.5"
            >
              ✕
            </button>
          </div>
        )}

        {/* Content Tabs */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* TAB 1: DETAILS & ROSTER */}
          {activeTab === 'details' && (
            <div className="space-y-6">
              {/* Venue Location & Navigation Card */}
              {(() => {
                const loc = resolveGameLocation(game);
                const isLi3ib = Boolean(game.linkedBookingId);
                return (
                  <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-[#22304E] space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-start sm:items-center gap-3">
                        <div className="w-9 h-9 rounded-xl bg-[#1246DF]/10 dark:bg-[#05BCD1]/15 text-[#1246DF] dark:text-[#05BCD1] flex items-center justify-center shrink-0 mt-0.5 sm:mt-0">
                          <MapPin className="w-5 h-5" />
                        </div>
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                              {game.locationType === 'general'
                                ? getKuwaitAreaLabel(game.area, language)
                                : game.courtName}
                            </h4>
                            {game.locationType === 'general' && (
                              <span className="text-[10px] text-[#1246DF] dark:text-[#05BCD1] font-bold px-2.5 py-0.5 rounded-full bg-[#1246DF]/10 dark:bg-[#05BCD1]/15 border border-[#1246DF]/20 dark:border-[#05BCD1]/30">
                                {t('General area', 'منطقة عامة')}
                              </span>
                            )}
                            {isLi3ib && (
                              <span className="text-[10px] text-amber-700 dark:text-amber-300 font-bold px-2.5 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/80 border border-amber-300 dark:border-amber-800/80 flex items-center gap-1">
                                <Lock className="w-2.5 h-2.5" />
                                {t('Linked Booking', 'حجز مرتبط')}
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            {game.locationType === 'general'
                              ? (game.address || t('General area in Kuwait — exact venue to be shared by host', 'منطقة عامة في الكويت — سيشارك المنظم الموقع الدقيق لاحقاً'))
                              : (game.address || loc.locationLabel)}
                          </p>
                        </div>
                      </div>

                      <a
                        href={loc.mapsUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white dark:bg-[#131C31] hover:bg-slate-100 dark:hover:bg-[#1B253D] border border-slate-200 dark:border-[#22304E] text-xs font-bold text-[#1246DF] dark:text-[#05BCD1] transition-colors self-start sm:self-auto cursor-pointer"
                      >
                        <Navigation className="w-3.5 h-3.5" />
                        <span>{t('Open in Maps', 'فتح في الخرائط')}</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-slate-200 dark:border-[#22304E] text-[11px] text-slate-500 dark:text-slate-400">
                      <span className="font-mono text-[#1246DF] dark:text-[#05BCD1] flex items-center gap-1">
                        <span>📍</span>
                        <span>{formatLatLngDisplay(loc.latitude, loc.longitude)}</span>
                      </span>
                      {isLi3ib ? (
                        <span className="text-amber-700 dark:text-amber-400 font-medium flex items-center gap-1">
                          <Lock className="w-3 h-3 text-amber-500" />
                          {t('Court & location locked to venue reservation', 'الملعب والموقع مقفلان وفق حجز الملعب')}
                          {game.bookingRef ? ` (${game.bookingRef})` : ''}
                        </span>
                      ) : game.locationType === 'general' ? (
                        <span className="text-slate-400 dark:text-slate-500">
                          {t('Approximate Area Center', 'مركز المنطقة التقريبي')}
                        </span>
                      ) : (
                        <span className="text-slate-400 dark:text-slate-500">
                          {t('Interactive Kuwait Map Pin', 'نقطة محددة على خريطة الكويت')}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* Meta Grid */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-slate-50 dark:bg-[#0B1120] p-4 rounded-xl border border-slate-200 dark:border-[#22304E]">
                <div>
                  <span className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400 block">{t('Date', 'التاريخ')}</span>
                  <span className="text-xs font-bold text-slate-900 dark:text-white mt-0.5 block">{game.date}</span>
                </div>
                <div>
                  <span className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400 block">{t('Time', 'الوقت')}</span>
                  <span className="text-xs font-bold text-slate-900 dark:text-white mt-0.5 block">{formatTimeRange12Hour(game.startTime, game.endTime, language)}</span>
                </div>
                <div>
                  <span className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400 block">{t('Cost Sharing', 'تقاسم التكلفة')}</span>
                  {game.costSharing?.enabled ? (
                    <span className="text-xs font-bold text-[#1246DF] dark:text-[#05BCD1] mt-0.5 block">
                      {(game.costSharing.estimatedShare ?? game.pricePerPlayerKWD).toFixed(3)} KWD
                      <span className="text-[9px] text-slate-500 dark:text-slate-400 ms-1 font-normal">({t('Est.', 'تقديري')})</span>
                    </span>
                  ) : (
                    <span className="text-xs font-bold text-slate-500 dark:text-slate-400 mt-0.5 block">
                      {t('Free', 'مجاني')}
                    </span>
                  )}
                </div>
                <div>
                  <span className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400 block">{t('Skill & Gender', 'المستوى')}</span>
                  <span className="text-xs font-bold text-slate-900 dark:text-white mt-0.5 block">
                    {getSkillLabel(game.skillLevel, language)} • {game.gender === 'Men' ? t('Men Only', 'رجال فقط') : game.gender === 'Women' ? t('Women Only', 'نساء فقط') : t('Everyone', 'الجميع')}
                  </span>
                </div>
              </div>

              {/* Cost Sharing Details: Displayed ONLY when cost sharing is enabled */}
              {game.costSharing?.enabled && (
                <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-[#22304E] space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <DollarSign className="w-4 h-4 text-[#1246DF] dark:text-[#05BCD1]" />
                      <h4 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-200">
                        {t('Cost Sharing Settings', 'إعدادات تقاسم التكلفة')}
                      </h4>
                    </div>
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#1246DF]/10 dark:bg-[#05BCD1]/15 text-[#1246DF] dark:text-[#05BCD1] border border-[#1246DF]/20 dark:border-[#05BCD1]/30">
                      {t('Split with Players', 'مفعل مع اللاعبين')}
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="bg-white dark:bg-[#131C31] p-3 rounded-xl border border-slate-200 dark:border-[#22304E]">
                      <span className="text-[10px] text-slate-500 dark:text-slate-400 uppercase font-bold block mb-1">
                        {t('Accepted Methods', 'طرق الدفع المتاحة')}
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5 mt-1">
                        {getCostSharingMethods(game.costSharing).map(m => (
                          <span key={m} className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-[#0D1C68] text-slate-800 dark:text-slate-200 text-xs font-bold border border-slate-200 dark:border-[#1F3590]">
                            {m === 'cash' && <>{t('Cash', 'نقداً')} <span className="text-[10px] text-slate-500 dark:text-slate-400 font-normal">({t('Pay host outside app', 'الدفع للمنظم خارج التطبيق')})</span></>}
                            {m === 'wamd' && <>{t('WAMD', 'ومض')} <span className="text-[10px] text-slate-500 dark:text-slate-400 font-normal">({t('Pay host via WAMD', 'الدفع للمنظم عبر ومض')})</span></>}
                            {m === 'request_link' && <>{t('Request Link', 'طلب رابط دفع')} <span className="text-[10px] text-slate-500 dark:text-slate-400 font-normal">({t('Request from host', 'طلب من المنظم')})</span></>}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="bg-white dark:bg-[#131C31] p-3 rounded-xl border border-slate-200 dark:border-[#22304E]">
                      <span className="text-[10px] text-slate-500 dark:text-slate-400 uppercase font-bold block mb-1">
                        {t('Estimated Share per Player', 'الحصة التقديرية لكل لاعب')}
                      </span>
                      <div className="flex items-baseline gap-1">
                        <span className="text-sm font-bold text-[#1246DF] dark:text-[#05BCD1]">
                          {(game.costSharing.estimatedShare ?? game.pricePerPlayerKWD).toFixed(3)}
                        </span>
                        <span className="text-xs font-bold text-[#1246DF] dark:text-[#05BCD1]">KWD</span>
                        <span className="text-[10px] text-slate-500 dark:text-slate-400 ms-1">({t('Estimate', 'تقديري')})</span>
                      </div>
                    </div>
                  </div>

                  {/* WAMD Payment Details: Displayed ONLY to joined participants or host when WAMD is enabled */}
                  {isCostSharingMethodSelected(game.costSharing, 'wamd') && (
                    <div className="p-3 bg-white dark:bg-[#131C31] rounded-xl border border-slate-200 dark:border-[#22304E] space-y-2">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs font-bold text-slate-900 dark:text-white">
                            {t('Host WAMD Details', 'بيانات ومض للمنظم')}
                          </span>
                        </div>
                        {isParticipant ? (
                          <span className="text-[10px] font-bold text-[#1246DF] dark:text-[#05BCD1] px-1.5 py-0.2 rounded bg-[#1246DF]/10 dark:bg-[#05BCD1]/15 border border-[#1246DF]/20 dark:border-[#05BCD1]/30">
                            {t('Joined Participant Access', 'متاح للمنضمين')}
                          </span>
                        ) : (
                          <span className="text-[10px] text-slate-500 dark:text-slate-400 flex items-center gap-1">
                            <Lock className="w-3 h-3 text-slate-400" />
                            {t('Visible after joining', 'يظهر بعد الانضمام')}
                          </span>
                        )}
                      </div>

                      {isParticipant ? (
                        <div className="space-y-2">
                          <div className="flex items-center justify-between p-2.5 bg-slate-50 dark:bg-[#0B1120] rounded-xl border border-slate-200 dark:border-[#22304E]">
                            <div>
                              <span className="text-[10px] text-slate-500 dark:text-slate-400 block font-medium">
                                {t('WAMD Phone Number', 'رقم هاتف ومض')}
                              </span>
                              <span className="text-sm font-bold text-slate-900 dark:text-white font-mono tracking-wide">
                                {isWamdLoading ? (
                                  <span className="text-xs text-slate-500 flex items-center gap-1">
                                    <Loader2 className="w-3 h-3 animate-spin" /> {t('Loading...', 'جارٍ التحميل...')}
                                  </span>
                                ) : (
                                  wamdPhoneNumber || game.costSharing?.wamdPhoneNumber || t('Not provided', 'غير متوفر')
                                )}
                              </span>
                            </div>

                            {(wamdPhoneNumber || game.costSharing?.wamdPhoneNumber) && (
                              <button
                                type="button"
                                onClick={() => handleCopyWamdNumber(wamdPhoneNumber || game.costSharing?.wamdPhoneNumber || '')}
                                className="px-3 py-1.5 rounded-lg bg-[#1246DF] hover:bg-[#0e37b3] text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
                              >
                                {wamdCopied ? (
                                  <>
                                    <Check className="w-3.5 h-3.5 text-white" />
                                    <span>{t('Copied!', 'تم النسخ!')}</span>
                                  </>
                                ) : (
                                  <>
                                    <Copy className="w-3.5 h-3.5 text-white" />
                                    <span>{t('Copy Number', 'نسخ الرقم')}</span>
                                  </>
                                )}
                              </button>
                            )}
                          </div>

                          <p className="text-[10px] text-slate-500 dark:text-slate-400 leading-snug">
                            ℹ️ {t(
                              'Number provided by the host. Not a verified payment account. Transfer directly via your bank\'s WAMD service outside La3ib.',
                              'الرقم مزود من قبل منظم المباراة. ليس حساب دفع معتمد. قم بالتحويل مباشرة عبر خدمة ومض من تطبيق بنكك خارج لعيب.'
                            )}
                          </p>
                        </div>
                      ) : (
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
                          {t(
                            'Join this game to view the host\'s WAMD phone number for payment.',
                            'انضم إلى هذه المباراة للاطلاع على رقم هاتف ومض الخاص بالمنظم لتحويل المبلغ.'
                          )}
                        </p>
                      )}
                    </div>
                  )}

                  {/* Request Payment Link Action for eligible participants when Request Link is selected (active games only) */}
                  {!isGameLocked && isCostSharingMethodSelected(game.costSharing, 'request_link') && isJoined && !isOrganizer && (
                    <div className="pt-2 border-t border-slate-200 dark:border-[#22304E] space-y-2">
                      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2">
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          {t(
                            'You are joined in this match. Request a payment link directly from the host.',
                            'أنت مشارك في هذه المباراة. يمكنك طلب رابط الدفع مباشرة من منظم المباراة.'
                          )}
                        </p>
                        <button
                          type="button"
                          onClick={handleRequestLink}
                          disabled={isLinkRequested || isRequestingLink}
                          className={`px-4 py-2 rounded-xl text-xs font-bold transition-colors flex items-center gap-1.5 cursor-pointer shrink-0 disabled:cursor-not-allowed ${
                            isLinkRequested
                              ? 'bg-slate-100 dark:bg-[#1B253D] border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-300'
                              : 'bg-[#1246DF] hover:bg-[#0e37b3] text-white'
                          }`}
                        >
                          {isRequestingLink ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Link2 className="w-3.5 h-3.5" />
                          )}
                          <span>
                            {isLinkRequested 
                              ? t('Request Pending', 'الطلب معلق') 
                              : t('Request Payment Link', 'طلب رابط دفع')}
                          </span>
                        </button>
                      </div>

                      {linkRequestFeedback && (
                        <div className="p-2 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800 text-xs text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
                          <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                          <span>{linkRequestFeedback}</span>
                        </div>
                      )}

                      {linkRequestError && (
                        <div className="p-2 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200 flex items-center gap-2">
                          <AlertCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0" />
                          <span>{linkRequestError}</span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Description */}
              {game.description && (
                <div className="bg-slate-50 dark:bg-[#0B1120] p-4 rounded-xl border border-slate-200 dark:border-[#22304E]">
                  <span className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400 block mb-1">
                    {t('Organizer Message', 'ملاحظات المنظم')}
                  </span>
                  <p className="text-xs text-slate-800 dark:text-slate-200 leading-relaxed">
                    {game.description}
                  </p>
                </div>
              )}

              {/* Organizer Card */}
              <div 
                onClick={() => {
                  const organizerUser = players.find(p => p.id === game.organizer.id || p.uid === game.organizer.id) || game.organizer;
                  setSelectedPlayerProfile(organizerUser);
                }}
                className="flex items-center justify-between p-3.5 bg-slate-50 hover:bg-slate-100 dark:bg-[#0B1120] dark:hover:bg-[#1B253D] rounded-xl border border-slate-200 dark:border-[#22304E] transition-colors cursor-pointer group"
                role="button"
                tabIndex={0}
                title={t('View organizer profile', 'عرض ملف المنظم')}
              >
                <div className="flex items-center gap-3">
                  <img 
                    src={resolveLivePlayerAvatar(game.organizer, players, currentUser)} 
                    alt={game.organizer.name}
                    onError={handleAvatarImageError}
                    className="w-10 h-10 rounded-full object-cover ring-2 ring-slate-200 dark:ring-slate-700 group-hover:ring-[#1246DF] dark:group-hover:ring-[#05BCD1] transition-all"
                  />
                  <div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-bold text-slate-900 dark:text-white group-hover:text-[#1246DF] dark:group-hover:text-[#05BCD1] transition-colors">{game.organizer.name}</span>
                      <span className="text-[10px] bg-[#1246DF]/10 dark:bg-[#05BCD1]/15 text-[#1246DF] dark:text-[#05BCD1] border border-[#1246DF]/20 dark:border-[#05BCD1]/30 px-1.5 py-0.2 rounded font-semibold">
                        {t('Host', 'المنظم')}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      @{game.organizer.username} • {formatPlayerRating(game.organizer, language).fullLabel}
                    </p>
                  </div>
                </div>
                <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                  {game.organizer.gamesHosted} {t('hosted', 'مباريات مستضافة')}
                </span>
              </div>

              {/* Player Roster Section */}
              <div>
                <div className="flex items-center justify-between mb-3">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                    {t('Player Roster', 'قائمة اللاعبين')}
                  </h4>
                  <div className="flex items-center gap-2">
                    {isOrganizer && !isGameLocked && (
                      <button
                        type="button"
                        onClick={() => {
                          setInviteError(null);
                          setShowInviteModal(true);
                        }}
                        className="px-2.5 py-1 rounded-xl bg-[#1246DF] hover:bg-[#0e37b3] text-white text-xs font-bold transition-colors flex items-center gap-1.5 cursor-pointer"
                      >
                        <UserPlus className="w-3.5 h-3.5" />
                        <span>{t('Invite Players', 'دعوة لاعبين')}</span>
                      </button>
                    )}
                    <span className="text-xs font-bold text-[#1246DF] dark:text-[#05BCD1]">
                      {game.participants.length} / {game.maxPlayers} {t('Confirmed', 'مؤكد')}
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {/* Confirmed Players */}
                  {game.participants.map((player, idx) => {
                    const handleOpenParticipantProfile = () => {
                      const matched = players.find(p => p.id === player.userId || p.uid === player.userId);
                      const isCurrentUser = player.userId === (currentUser.uid || currentUser.id);
                      const profileToOpen = isCurrentUser 
                        ? currentUser 
                        : (matched || {
                            id: player.userId,
                            uid: player.userId,
                            name: player.name,
                            username: (player as any).username || player.name.toLowerCase().replace(/\s+/g, '_'),
                            avatar: player.avatar || '',
                            area: 'Kuwait City',
                            bio: '',
                            favoriteSports: [game.sport],
                            skills: player.skill ? { [game.sport]: player.skill } : {},
                            gamesPlayed: 1,
                            gamesHosted: 0,
                            attendanceRate: 100,
                            privacy: { showAge: false, showPhone: false, allowDirectInvites: false }
                          });
                      setSelectedPlayerProfile(profileToOpen);
                    };

                    return (
                      <div 
                        key={player.userId + idx}
                        onClick={handleOpenParticipantProfile}
                        className="flex items-center justify-between p-3 rounded-xl bg-slate-50 hover:bg-slate-100 dark:bg-[#0B1120] dark:hover:bg-[#1B253D] border border-slate-200 dark:border-[#22304E] transition-colors cursor-pointer group"
                        role="button"
                        tabIndex={0}
                        title={t('View player profile', 'عرض ملف اللاعب')}
                      >
                        <div className="flex items-center gap-2.5">
                          <img 
                            src={resolveLivePlayerAvatar(player as any, players, currentUser)} 
                            alt={player.name}
                            onError={handleAvatarImageError}
                            className="w-8 h-8 rounded-full object-cover ring-1 ring-slate-200 dark:ring-slate-700 group-hover:ring-[#1246DF] dark:group-hover:ring-[#05BCD1] transition-all"
                          />
                          <div>
                            <p className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5 group-hover:text-[#1246DF] dark:group-hover:text-[#05BCD1] transition-colors">
                              <span>{player.name}</span>
                              {player.userId === game.organizer.id && (
                                <span className="text-[9px] text-amber-700 dark:text-amber-300 bg-amber-100 dark:bg-amber-950/60 px-1 rounded">{t('Host', 'المنظم')}</span>
                              )}
                            </p>
                            <p className="text-[10px] text-slate-500 dark:text-slate-400">{player.skill ? getSkillLabel(player.skill, language) : t('Athlete', 'رياضي')}</p>
                          </div>
                        </div>

                        {/* Participant Status */}
                        <div className="text-right">
                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/80 px-2 py-0.5 rounded-full border border-emerald-200 dark:border-emerald-800">
                            <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                            <span>{t('Confirmed', 'مؤكد')}</span>
                          </span>
                          <span className="text-[9px] text-slate-500 dark:text-slate-400 block mt-0.5">
                            {player.skill || t('Joined', 'مشترك')}
                          </span>
                        </div>
                      </div>
                    );
                  })}

                  {/* Empty Spots */}
                  {Array.from({ length: Math.max(0, spotsLeft) }).map((_, i) => (
                    <div 
                      key={'empty-' + i}
                      className="flex items-center justify-between p-3 rounded-xl bg-slate-50/50 dark:bg-[#0B1120]/40 border border-dashed border-slate-300 dark:border-[#22304E] text-slate-500 dark:text-slate-400"
                    >
                      <div className="flex items-center gap-2.5">
                        <div className="w-8 h-8 rounded-full bg-slate-200 dark:bg-[#1B253D] border border-dashed border-slate-300 dark:border-slate-600 flex items-center justify-center text-xs font-bold text-slate-600 dark:text-slate-400">
                          {game.participants.length + i + 1}
                        </div>
                        <span className="text-xs font-semibold">{t('Open Spot', 'مكان شاغر')}</span>
                      </div>
                      <span className="text-[11px] font-semibold text-[#1246DF] dark:text-[#05BCD1]">
                        {game.costSharing?.enabled 
                          ? `~${(game.costSharing.estimatedShare ?? game.pricePerPlayerKWD).toFixed(3)} KWD` 
                          : t('Free Spot', 'مكان مجاني')}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: GAME CHAT */}
          {activeTab === 'chat' && (
            <div className="flex flex-col h-[400px]">
              {/* Authenticated Mode: Access protection for non-participants */}
              {authStatus === 'authenticated' && !isDemoActive && !isParticipant ? (
                <div className="flex-1 flex flex-col items-center justify-center text-center p-6 space-y-4 max-w-sm mx-auto">
                  <div className="w-12 h-12 rounded-2xl bg-slate-100 dark:bg-[#1B253D] border border-slate-200 dark:border-[#22304E] text-slate-500 dark:text-slate-400 flex items-center justify-center">
                    <Lock className="w-6 h-6 text-[#1246DF] dark:text-[#05BCD1]" />
                  </div>
                  <div className="space-y-1.5">
                    <h4 className="text-base font-bold text-slate-900 dark:text-white">
                      {t('Game Chat is for Confirmed Players', 'شات المباراة مخصص للمشاركين فقط')}
                    </h4>
                    <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                      {t(
                        'Join this match to coordinate team jerseys, arrival time, parking, and chat with fellow players in real time.',
                        'انضم إلى هذه المباراة للتنسيق مع باقي اللاعبين ومناقشة تفاصيل الحضور وألوان الملابس في الشات المباشر.'
                      )}
                    </p>
                  </div>
                  {game.status !== 'Full' && game.status !== 'Completed' && game.status !== 'Cancelled' && (
                    <button
                      onClick={async () => {
                        if (authStatus !== 'authenticated' && !isDemoActive) {
                          setAuthModalMode('login');
                          setAuthModalOpen(true);
                          return;
                        }
                        try {
                          await joinGame(game.id);
                        } catch (err: any) {
                          setActionError(err?.message || 'Failed to join match');
                        }
                      }}
                      className="px-5 py-2.5 rounded-xl bg-[#1246DF] hover:bg-[#0e37b3] text-white font-bold text-xs transition-colors cursor-pointer"
                    >
                      {t('Join Match to Access Chat', 'انضم للمباراة لتفعيل الشات')}
                    </button>
                  )}
                </div>
              ) : (
                <>
                  {/* Pinned announcement banner for organizer */}
                  {isOrganizer && !isGameLocked && (
                    <div className="mb-3">
                      {!showAnnouncementBox ? (
                        <button
                          onClick={() => setShowAnnouncementBox(true)}
                          className="w-full flex items-center justify-center gap-2 py-2 px-3 rounded-xl bg-amber-50 hover:bg-amber-100 dark:bg-amber-950/40 dark:hover:bg-amber-950/60 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-200 text-xs font-bold transition-colors cursor-pointer"
                        >
                          <Megaphone className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                          <span>{t('Broadcast Organizer Announcement', 'إرسال إعلان هام لجميع اللاعبين')}</span>
                        </button>
                      ) : (
                        <form onSubmit={handleSendAnnouncement} className="p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 rounded-xl space-y-2">
                          <div className="flex justify-between items-center text-xs font-bold text-amber-900 dark:text-amber-200">
                            <span>{t('Pinned Announcement', 'إعلان مثبت')}</span>
                            <button type="button" onClick={() => setShowAnnouncementBox(false)} className="text-slate-400 hover:text-slate-600 cursor-pointer">✕</button>
                          </div>
                          <input 
                            type="text"
                            value={announcementInput}
                            onChange={(e) => setAnnouncementInput(e.target.value)}
                            placeholder={t('e.g. Please arrive 15 minutes early...', 'مثال: يرجى الحضور قبل الموعد بـ 15 دقيقة...')}
                            className="w-full bg-white dark:bg-[#0B1120] border border-slate-300 dark:border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-900 dark:text-white"
                            disabled={isSendingMessage}
                          />
                          <button 
                            type="submit" 
                            disabled={isSendingMessage || !announcementInput.trim()}
                            className="px-3 py-1 bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-white font-bold text-xs rounded-lg transition-colors cursor-pointer"
                          >
                            {isSendingMessage ? t('Posting...', 'جارٍ النشر...') : t('Post Announcement', 'نشر الإعلان')}
                          </button>
                        </form>
                      )}
                    </div>
                  )}

                  {/* Chat Error Banner */}
                  {chatError && (
                    <div className="mb-2 p-2.5 bg-rose-50 dark:bg-rose-950/60 border border-rose-300 dark:border-rose-800 rounded-xl text-xs text-rose-800 dark:text-rose-200 flex items-center gap-2">
                      <AlertCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0" />
                      <span className="flex-1">{chatError}</span>
                      <button onClick={() => setChatError(null)} className="text-rose-600 dark:text-rose-400 hover:text-rose-800 text-xs">✕</button>
                    </div>
                  )}

                  {/* Chat Message Stream */}
                  <div className="flex-1 overflow-y-auto space-y-3 pr-1">
                    {isChatLoading ? (
                      <div className="flex flex-col items-center justify-center py-16 text-slate-500 dark:text-slate-400 gap-2">
                        <Loader2 className="w-5 h-5 animate-spin text-[#1246DF] dark:text-[#05BCD1]" />
                        <span className="text-xs">{t('Loading real-time chat messages...', 'جارٍ تحميل رسائل الشات المباشرة...')}</span>
                      </div>
                    ) : gameChat.length === 0 ? (
                      <div className="text-center py-14 text-slate-500 dark:text-slate-400 text-xs space-y-1">
                        <MessageSquare className="w-8 h-8 text-slate-400 dark:text-slate-600 mx-auto mb-1" />
                        <p>{t('No messages yet. Say salam to the team!', 'لا توجد رسائل بعد. سلم على الشباب!')}</p>
                      </div>
                    ) : (
                      gameChat.map((msg) => {
                        const isMe = msg.senderId === userUid;
                        const avatar = msg.senderPhotoURL || msg.senderAvatar || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=300&q=80';
                        return (
                          <div 
                            key={msg.id}
                            className={`flex gap-2.5 ${isMe ? 'justify-end' : 'justify-start'}`}
                          >
                            {!isMe && (
                              <img 
                                src={avatar} 
                                alt={msg.senderName}
                                className="w-7 h-7 rounded-full object-cover shrink-0 mt-1 ring-1 ring-slate-200 dark:ring-slate-700"
                              />
                            )}
                            <div 
                              className={`max-w-[75%] rounded-2xl p-3 text-xs leading-relaxed ${
                                msg.isAnnouncement
                                  ? 'bg-amber-100 dark:bg-amber-950/80 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200'
                                  : isMe
                                  ? 'bg-[#1246DF] text-white rounded-tr-none'
                                  : 'bg-slate-100 dark:bg-[#1B253D] text-slate-800 dark:text-slate-200 rounded-tl-none'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2 mb-1">
                                <span className={`font-bold text-[10px] ${msg.isAnnouncement ? 'text-amber-700 dark:text-amber-400' : isMe ? 'text-white/80' : 'text-slate-500 dark:text-slate-400'}`}>
                                  {msg.senderName}
                                </span>
                                <span className="text-[9px] opacity-70">{msg.timestamp}</span>
                              </div>
                              <p className="break-words">{msg.text}</p>
                            </div>
                          </div>
                        );
                      })
                    )}
                    <div ref={messagesEndRef} />
                  </div>

                  {/* Chat Input Bar or Read-only Lock Notice */}
                  {isGameLocked && !currentUser?.isAdmin ? (
                    <div className="pt-3 mt-2 border-t border-slate-200 dark:border-[#22304E] flex items-center justify-center gap-2 py-3 px-4 rounded-xl bg-slate-100 dark:bg-[#0B1120] text-slate-500 dark:text-slate-400 text-xs">
                      <Lock className="w-4 h-4 shrink-0 text-slate-400" />
                      <span>
                        {isGameCancelled
                          ? t('This match was cancelled. Chat is read-only.', 'تم إلغاء هذه المباراة. المحادثة للقراءة فقط.')
                          : t('This match has concluded. Chat is read-only.', 'انتهت هذه المباراة. المحادثة للقراءة فقط.')}
                      </span>
                    </div>
                  ) : (
                    <form onSubmit={handleSendMessage} className="pt-3 mt-2 border-t border-slate-200 dark:border-[#22304E] flex gap-2">
                      <input 
                        type="text"
                        value={chatInput}
                        onChange={(e) => setChatInput(e.target.value)}
                        placeholder={t('Message the match group (parking, jerseys, arrival)...', 'اكتب رسالة للمجموعة (المواقف، الملابس، الوصول)...')}
                        className="flex-1 bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-[#22304E] focus:border-[#1246DF] dark:focus:border-[#05BCD1] rounded-xl px-4 py-2.5 text-xs text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none transition-colors"
                        disabled={isSendingMessage}
                      />
                      <button
                        type="submit"
                        disabled={isSendingMessage || !chatInput.trim()}
                        className="p-2.5 rounded-xl bg-[#1246DF] hover:bg-[#0e37b3] disabled:opacity-40 text-white font-bold transition-colors cursor-pointer flex items-center justify-center"
                      >
                        {isSendingMessage ? (
                          <Loader2 className="w-4 h-4 animate-spin text-white" />
                        ) : (
                          <Send className="w-4 h-4" />
                        )}
                      </button>
                    </form>
                  )}
                </>
              )}
            </div>
          )}

          {/* TAB 3: ORGANIZER DASHBOARD */}
          {activeTab === 'organizer' && isOrganizer && (
            <div className="space-y-6">
              {/* Cost Sharing & Booking Overview */}
              <div className="p-5 rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-[#22304E] space-y-4">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-200">
                  {t('Court Booking & Cost-Sharing Summary', 'ملخص حجز الملعب وتقاسم التكلفة')}
                </h4>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  <div className="bg-white dark:bg-[#131C31] p-3 rounded-xl border border-slate-200 dark:border-[#22304E]">
                    <span className="text-[10px] text-slate-500 dark:text-slate-400 block">{t('Court Cost', 'تكلفة الملعب')}</span>
                    <span className="text-sm font-bold text-slate-900 dark:text-white">{game.totalCourtCostKWD.toFixed(3)} KWD</span>
                  </div>
                  <div className="bg-white dark:bg-[#131C31] p-3 rounded-xl border border-slate-200 dark:border-[#22304E]">
                    <span className="text-[10px] text-slate-500 dark:text-slate-400 block">{t('Players Joined', 'اللاعبين المسجلين')}</span>
                    <span className="text-sm font-bold text-slate-900 dark:text-white">{game.participants.length}/{game.maxPlayers}</span>
                  </div>
                  <div className="bg-white dark:bg-[#131C31] p-3 rounded-xl border border-slate-200 dark:border-[#22304E]">
                    <span className="text-[10px] text-slate-500 dark:text-slate-400 block">{t('Cost Sharing', 'تقاسم التكلفة')}</span>
                    <span className="text-sm font-bold text-[#3A60AA] dark:text-[#B9C9E0]">
                      {game.costSharing?.enabled 
                        ? getCostSharingMethods(game.costSharing).map(m => m === 'cash' ? t('Cash', 'نقداً') : m === 'wamd' ? t('WAMD', 'ومض') : t('Request Link', 'طلب رابط')).join(', ') 
                        : t('Disabled (Free)', 'غير مفعل')}
                    </span>
                  </div>
                </div>

                <div className="p-3 rounded-xl bg-white dark:bg-[#0D1C68] border border-slate-200 dark:border-[#1F3590] text-xs text-slate-600 dark:text-[#B9C9E0]">
                  {game.costSharing?.enabled ? (
                    <span>
                      {t(
                        'Cost sharing is enabled. Estimated share is based on the court fee. Settlements are made directly outside La3ib; La3ib does not process, verify, or hold payments.',
                        'تقاسم التكلفة مفعل. الحصة التقديرية مبنية على تكلفة الملعب. تتم التسوية مباشرة خارج تطبيق لعيب؛ لا يقوم التطبيق بمعالجة أو التحقق من المدفوعات.'
                      )}
                    </span>
                  ) : (
                    <span>
                      ℹ️ {t(
                        'Cost sharing is disabled for this game. Participants join for free without payment.',
                        'تقاسم التكلفة غير مفعل لهذه المباراة. ينضم المشاركون مجاناً.'
                      )}
                    </span>
                  )}
                </div>
              </div>

              {/* Payment Link Requests Management for Host */}
              {game.costSharing?.enabled && isCostSharingMethodSelected(game.costSharing, 'request_link') && (
                <div className="p-5 rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-[#22304E] space-y-4">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Link2 className="w-4 h-4 text-[#1246DF] dark:text-[#05BCD1]" />
                      <h4 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-200">
                        {t('Payment Link Requests', 'طلبات روابط الدفع')}
                      </h4>
                    </div>
                    {paymentLinkRequests.filter(r => r.status === 'pending').length > 0 ? (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800">
                        {paymentLinkRequests.filter(r => r.status === 'pending').length} {t('Pending', 'معلق')}
                      </span>
                    ) : (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800">
                        {t('All Handled ✓', 'تم التعامل مع الكل ✓')}
                      </span>
                    )}
                  </div>

                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    {t(
                      'Participants who joined and requested a payment link. Message them in game chat to share your payment link, then mark as handled.',
                      'اللاعبون المنضمون الذين طلبوا رابط دفع. تواصل معهم عبر شات المباراة لتزويدهم بالرابط ثم حدد الطلب كمنجز.'
                    )}
                  </p>

                  {paymentLinkRequests.length === 0 ? (
                    <div className="p-4 bg-white dark:bg-[#131C31] rounded-xl text-center text-xs text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-[#22304E]">
                      {t('No payment link requests received yet.', 'لم يتم استلام أي طلبات روابط دفع بعد.')}
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {paymentLinkRequests.map((req) => (
                        <div
                          key={req.id}
                          className="p-3 bg-white dark:bg-[#131C31] rounded-xl border border-slate-200 dark:border-[#22304E] flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3"
                        >
                          <div className="flex items-center gap-2.5">
                            {req.requesterAvatar ? (
                              <img
                                src={req.requesterAvatar}
                                alt={req.requesterName}
                                className="w-8 h-8 rounded-full object-cover ring-1 ring-slate-200 dark:ring-slate-700"
                              />
                            ) : (
                              <div className="w-8 h-8 rounded-full bg-slate-200 dark:bg-slate-700 flex items-center justify-center text-xs font-bold text-slate-700 dark:text-slate-200">
                                {req.requesterName.charAt(0)}
                              </div>
                            )}
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-bold text-slate-900 dark:text-white">{req.requesterName}</span>
                                <span className={`text-[9px] font-bold px-1.5 py-0.2 rounded ${
                                  req.status === 'pending'
                                    ? 'bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800'
                                    : 'bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800'
                                }`}>
                                  {req.status === 'pending' ? t('Pending', 'معلق') : t('Handled ✓', 'تم التعامل ✓')}
                                </span>
                              </div>
                              <span className="text-[10px] text-slate-500 dark:text-slate-400">
                                {req.createdAt ? new Date(req.createdAt).toLocaleDateString() : t('Recent', 'حديث')}
                              </span>
                            </div>
                          </div>

                          <div className="flex items-center gap-2 w-full sm:w-auto">
                            <button
                              type="button"
                              onClick={() => {
                                setActiveTab('chat');
                                setChatInput(`@${req.requesterName} `);
                              }}
                              className="flex-1 sm:flex-none px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-[#1B253D] dark:hover:bg-[#22304E] text-slate-700 dark:text-slate-300 text-[11px] font-bold flex items-center justify-center gap-1 cursor-pointer transition-colors"
                            >
                              <MessageSquare className="w-3 h-3 text-[#1246DF] dark:text-[#05BCD1]" />
                              <span>{t('Chat with Player', 'مراسلة في الشات')}</span>
                            </button>

                            {req.status === 'pending' && (
                              <button
                                type="button"
                                onClick={() => handleMarkHandled(req.requesterId)}
                                disabled={handlingRequesterId === req.requesterId}
                                className="flex-1 sm:flex-none px-3 py-1.5 rounded-lg bg-[#1246DF] hover:bg-[#0e37b3] text-white text-[11px] font-bold flex items-center justify-center gap-1 cursor-pointer transition-colors disabled:opacity-50"
                              >
                                {handlingRequesterId === req.requesterId ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Check className="w-3 h-3" />
                                )}
                                <span>{t('Mark Handled', 'تم إرسال الرابط')}</span>
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Organizer Controls */}
              <div className="space-y-3">
                <h5 className="text-xs font-bold text-slate-700 dark:text-slate-300 uppercase">
                  {t('Match Administration', 'إدارة وتعديل المباراة')}
                </h5>
                <div className="flex flex-wrap gap-2">
                  {!isGameLocked ? (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setCreateGamePrefill(game);
                          setCreateGameModalOpen(true);
                          setSelectedGameForDetail(null);
                        }}
                        className="py-2.5 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-[#1B253D] dark:hover:bg-[#22304E] text-slate-800 dark:text-slate-200 text-xs font-bold transition-colors flex items-center gap-1.5 cursor-pointer"
                      >
                        <Settings className="w-3.5 h-3.5" />
                        <span>{t('Edit Match & Cost Sharing', 'تعديل المباراة وتقاسم التكلفة')}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setInviteError(null);
                          setShowInviteModal(true);
                        }}
                        className="py-2.5 px-4 rounded-xl bg-[#1246DF] hover:bg-[#0e37b3] text-white text-xs font-bold transition-colors flex items-center gap-1.5 cursor-pointer"
                      >
                        <UserPlus className="w-3.5 h-3.5" />
                        <span>{t('Invite Players', 'دعوة لاعبين')}</span>
                      </button>

                      <button
                        onClick={handleCancelGame}
                        disabled={isCancelling}
                        className="py-2.5 px-4 rounded-xl bg-rose-50 hover:bg-rose-100 dark:bg-rose-950/50 dark:hover:bg-rose-900/60 border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs font-bold transition-colors flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                      >
                        {isCancelling && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        <span>{t('Cancel Match', 'إلغاء المباراة')}</span>
                      </button>
                    </>
                  ) : (
                    <div className="w-full p-3 rounded-xl bg-slate-100 dark:bg-[#1B253D] border border-slate-200 dark:border-[#22304E] text-slate-500 dark:text-slate-400 text-xs flex items-center gap-2">
                      <Lock className="w-4 h-4 shrink-0 text-slate-400" />
                      <span>{t('Match administration is locked because this match has ended or was cancelled.', 'إدارة المباراة مقفلة لأن المباراة انتهت أو تم إلغاؤها.')}</span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-6 py-4 border-t border-slate-200 dark:border-[#22304E] bg-slate-50 dark:bg-[#0B1120] flex items-center justify-between gap-4">
          <div>
            {game.costSharing?.enabled ? (
              <div>
                <div className="flex items-center gap-1">
                  <span className="text-[10px] text-slate-500 dark:text-slate-400 block uppercase font-bold">{t('Estimated Share', 'حصة تقديرية')}</span>
                  <span className="text-[9px] text-slate-400">({t('Estimate', 'تقديري')})</span>
                </div>
                <div className="flex items-baseline gap-1">
                  <span className="text-xl font-bold text-slate-900 dark:text-white">{(game.costSharing.estimatedShare ?? game.pricePerPlayerKWD).toFixed(3)}</span>
                  <span className="text-xs font-bold text-[#1246DF] dark:text-[#05BCD1]">KWD</span>
                  {getCostSharingMethods(game.costSharing).map(m => (
                    <span key={m} className="ms-1.5 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-[#EEF3F9] dark:bg-[#142578] text-[#06135B] dark:text-[#B9C9E0] border border-[#B9C9E0] dark:border-[#1F3590]">
                      {m === 'cash' ? t('Cash', 'نقداً') : m === 'wamd' ? t('WAMD', 'ومض') : t('Payment Link', 'رابط الدفع')}
                    </span>
                  ))}
                </div>
              </div>
            ) : (
              <div>
                <span className="text-[10px] text-slate-500 dark:text-slate-400 block uppercase font-bold">{t('Cost Sharing', 'تقاسم التكلفة')}</span>
                <span className="text-sm font-bold text-slate-700 dark:text-slate-300">{t('None (Free)', 'مجاني')}</span>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            {isGameCancelled ? (
              <div className="flex items-center gap-2">
                <div className="px-5 py-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/80 border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs font-bold flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400" />
                  <span>{t('Match Cancelled', 'المباراة ملغاة')}</span>
                </div>
                {isParticipant && (
                  <button
                    onClick={() => setActiveTab('chat')}
                    className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-[#1B253D] dark:hover:bg-[#22304E] text-slate-700 dark:text-slate-300 text-xs font-bold transition-colors cursor-pointer"
                  >
                    {t('View Chat', 'عرض الشات')}
                  </button>
                )}
              </div>
            ) : isGameCompleted ? (
              <div className="flex items-center gap-2">
                <div className="px-5 py-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/80 border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs font-bold flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  <span>{t('Match Completed', 'المباراة مكتملة')}</span>
                </div>
                {isParticipant && (
                  <button
                    onClick={() => setActiveTab('chat')}
                    className="px-4 py-2.5 rounded-xl bg-[#1246DF] hover:bg-[#0e37b3] text-white text-xs font-bold transition-colors cursor-pointer"
                  >
                    {t('View Chat', 'عرض الشات')}
                  </button>
                )}
              </div>
            ) : isOrganizer ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setCreateGamePrefill(game);
                    setCreateGameModalOpen(true);
                  }}
                  className="px-3.5 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-[#1B253D] dark:hover:bg-[#22304E] border border-slate-200 dark:border-[#22304E] text-slate-700 dark:text-slate-300 text-xs font-bold transition-colors flex items-center gap-1.5 cursor-pointer"
                >
                  <Settings className="w-3.5 h-3.5" />
                  <span>{t('Edit Settings', 'تعديل')}</span>
                </button>
                <button
                  onClick={handleCancelGame}
                  disabled={isCancelling}
                  className="px-4 py-2.5 rounded-xl bg-rose-50 hover:bg-rose-100 dark:bg-rose-950/70 dark:hover:bg-rose-900/80 border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs font-bold transition-colors flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                >
                  {isCancelling && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{isCancelling ? t('Cancelling...', 'جارٍ الإلغاء...') : t('Cancel Match', 'إلغاء المباراة')}</span>
                </button>
                <button
                  onClick={() => setActiveTab('chat')}
                  className="px-5 py-2.5 rounded-xl bg-[#1246DF] hover:bg-[#0e37b3] text-white text-xs font-bold transition-colors cursor-pointer"
                >
                  {t('Open Chat', 'فتح الشات')}
                </button>
              </div>
            ) : isJoined ? (
              <div className="flex items-center gap-2">
                {game.costSharing?.enabled && isCostSharingMethodSelected(game.costSharing, 'request_link') && (
                  <button
                    type="button"
                    onClick={handleRequestLink}
                    disabled={isLinkRequested || isRequestingLink}
                    className={`px-3.5 py-2.5 rounded-xl text-xs font-bold transition-colors flex items-center gap-1.5 cursor-pointer disabled:cursor-not-allowed ${
                      isLinkRequested
                        ? 'bg-slate-100 dark:bg-[#1B253D] border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-300'
                        : 'bg-[#1246DF] hover:bg-[#0e37b3] text-white'
                    }`}
                  >
                    {isRequestingLink ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Link2 className="w-3.5 h-3.5" />}
                    <span>
                      {isLinkRequested 
                        ? t('Link Requested ✓', 'تم طلب الرابط ✓') 
                        : t('Request Payment Link', 'طلب رابط دفع')}
                    </span>
                  </button>
                )}
                <button
                  onClick={handleLeaveGame}
                  disabled={isLeaving}
                  className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-rose-50 dark:bg-[#1B253D] dark:hover:bg-rose-950/70 border border-slate-200 dark:border-[#22304E] hover:border-rose-300 dark:hover:border-rose-800 text-slate-700 dark:text-slate-300 hover:text-rose-600 dark:hover:text-rose-300 text-xs font-bold transition-colors flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  {isLeaving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{isLeaving ? t('Leaving...', 'جارٍ المغادرة...') : t('Leave Match', 'مغادرة المباراة')}</span>
                </button>
                <button
                  onClick={() => setActiveTab('chat')}
                  className="px-5 py-2.5 rounded-xl bg-[#1246DF] hover:bg-[#0e37b3] text-white text-xs font-bold transition-colors cursor-pointer"
                >
                  {t('Open Chat', 'فتح الشات')}
                </button>
              </div>
            ) : spotsLeft <= 0 ? (
              <button
                disabled
                className="px-6 py-2.5 rounded-xl bg-slate-200 dark:bg-[#1B253D] text-slate-400 dark:text-slate-500 text-xs font-bold cursor-not-allowed"
              >
                {t('Game Full', 'المباراة ممتلئة')}
              </button>
            ) : (
              <button
                onClick={async () => {
                  if (authStatus !== 'authenticated' && !isDemoActive) {
                    setAuthModalMode('login');
                    setAuthModalOpen(true);
                    return;
                  }
                  try {
                    setIsJoining(true);
                    await joinGame(game.id);
                  } catch (err: any) {
                    setActionError(err?.message || 'Failed to join match');
                  } finally {
                    setIsJoining(false);
                  }
                }}
                disabled={isJoining}
                className="px-6 py-2.5 rounded-xl bg-[#1246DF] hover:bg-[#0e37b3] disabled:opacity-50 text-white text-xs font-bold cursor-pointer transition-colors"
              >
                {isJoining ? (
                  <span className="flex items-center gap-1.5">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>{t('Joining...', 'جارٍ الانضمام...')}</span>
                  </span>
                ) : (
                  t('Join Game', 'انضم للمباراة')
                )}
              </button>
            )}
          </div>
        </div>

        {/* Reporting Modal overlay (Step 6) */}
        {showReportForm && (
          <div 
            className="absolute inset-0 z-40 bg-slate-950/70 flex items-center justify-center p-4 overflow-y-auto"
            onClick={handleCloseReportForm}
          >
            <div 
              className="bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E] rounded-2xl p-5 sm:p-6 max-w-md w-full space-y-4 my-auto"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex justify-between items-center pb-3 border-b border-slate-200 dark:border-[#22304E]">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-xl bg-amber-100 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400 flex items-center justify-center">
                    <ShieldAlert className="w-4 h-4" />
                  </div>
                  <div>
                    <h4 className="font-bold text-slate-900 dark:text-white text-sm">
                      {t('Report Game / Organizer', 'الإبلاغ عن المباراة أو المنظم')}
                    </h4>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[200px]">
                      {game.title}
                    </p>
                  </div>
                </div>
                <button 
                  onClick={handleCloseReportForm} 
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-[#1B253D] transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {reportFeedback && (
                <div className={`p-3 rounded-xl text-xs flex items-center gap-2 ${
                  reportFeedback.includes('submitted') || reportFeedback.includes('بنجاح')
                    ? 'bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                    : 'bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 text-rose-800 dark:text-rose-200'
                }`}>
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{reportFeedback}</span>
                </div>
              )}

              <form onSubmit={handleReport} className="space-y-4">
                <div>
                  <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-2">
                    {t('Why are you reporting this game?', 'ما هو سبب الإبلاغ عن هذه المباراة؟')}
                  </label>
                  <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                    {GAME_REPORT_REASONS.map((r) => (
                      <label 
                        key={r.key} 
                        className={`flex items-center justify-between p-2.5 rounded-xl border text-xs cursor-pointer transition-colors ${
                          selectedReportReason === r.key 
                            ? 'bg-[#1246DF]/10 dark:bg-[#05BCD1]/15 border-[#1246DF] dark:border-[#05BCD1] text-[#1246DF] dark:text-[#05BCD1] font-semibold' 
                            : 'bg-slate-50 dark:bg-[#0B1120] border-slate-200 dark:border-[#22304E] text-slate-700 dark:text-slate-300 hover:border-slate-300 dark:hover:border-slate-600'
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <input 
                            type="radio" 
                            name="game_report_reason" 
                            checked={selectedReportReason === r.key}
                            onChange={() => setSelectedReportReason(r.key)}
                            className="text-[#1246DF] focus:ring-0"
                          />
                          <span>{t(r.en, r.ar)}</span>
                        </div>
                      </label>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1.5">
                    {t('Details (Optional):', 'تفاصيل إضافية (اختياري):')}
                  </label>
                  <textarea
                    rows={3}
                    maxLength={1000}
                    value={reportDetails}
                    onChange={(e) => setReportDetails(e.target.value)}
                    placeholder={t('Tell us more about the issue...', 'اشرح المشكلة بالتفصيل...')}
                    className="w-full bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-[#22304E] rounded-xl p-3 text-xs text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-[#1246DF] dark:focus:border-[#05BCD1]"
                  />
                  <span className="text-[10px] text-slate-500 dark:text-slate-400 block text-right">
                    {reportDetails.length}/1000
                  </span>
                </div>

                <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-[#22304E]">
                  <button 
                    type="button"
                    onClick={handleCloseReportForm} 
                    disabled={isSubmittingReport}
                    className="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-[#1B253D] dark:hover:bg-[#22304E] text-slate-700 dark:text-slate-300 text-xs font-bold transition-colors cursor-pointer"
                  >
                    {t('Cancel', 'إلغاء')}
                  </button>
                  <button 
                    type="submit" 
                    disabled={isSubmittingReport}
                    className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-white font-bold text-xs transition-colors cursor-pointer flex items-center gap-1.5 disabled:opacity-50"
                  >
                    {isSubmittingReport ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <ShieldAlert className="w-3.5 h-3.5" />
                    )}
                    <span>{t('Submit Report', 'إرسال البلاغ')}</span>
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* Invite Players Modal overlay (Step 4) */}
        {showInviteModal && (
          <div className="absolute inset-0 z-30 bg-slate-950/70 flex items-center justify-center p-4">
            <div 
              className="bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E] rounded-2xl p-5 sm:p-6 max-w-lg w-full max-h-[85vh] flex flex-col space-y-4"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Header */}
              <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-[#22304E]">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-xl bg-[#1246DF]/10 dark:bg-[#05BCD1]/15 text-[#1246DF] dark:text-[#05BCD1] flex items-center justify-center">
                    <UserPlus className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white">
                      {t('Invite Players to Match', 'دعوة لاعبين للمباراة')}
                    </h3>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      {game.title} • {spotsLeft > 0 ? `${spotsLeft} ${t('spots left', 'أماكن شاغرة')}` : t('Game Full', 'المباراة ممتلئة')}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowInviteModal(false)}
                  className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-[#1B253D] dark:hover:bg-[#22304E] text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Error notice */}
              {inviteError && (
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-300 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200 flex items-center justify-between">
                  <span>{inviteError}</span>
                  <button onClick={() => setInviteError(null)} className="text-rose-600 dark:text-rose-400">✕</button>
                </div>
              )}

              {/* Search & Filter Controls */}
              <div className="space-y-2.5">
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={inviteSearchQuery}
                    onChange={(e) => setInviteSearchQuery(e.target.value)}
                    placeholder={t('Search by player name, username, or area...', 'ابحث باسم اللاعب، اسم المستخدم، أو المنطقة...')}
                    className="w-full bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-[#22304E] focus:border-[#1246DF] dark:focus:border-[#05BCD1] rounded-xl pl-9 pr-4 py-2 text-xs text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none transition-colors"
                  />
                  {inviteSearchQuery && (
                    <button
                      onClick={() => setInviteSearchQuery('')}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 text-xs"
                    >
                      ✕
                    </button>
                  )}
                </div>

                {/* Filter tabs: All Discoverable | Friends | Followed */}
                <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                  <button
                    type="button"
                    onClick={() => setInviteFilter('all')}
                    className={`px-3 py-1 rounded-lg text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap ${
                      inviteFilter === 'all'
                        ? 'bg-[#1246DF] text-white'
                        : 'bg-slate-100 dark:bg-[#0B1120] hover:bg-slate-200 dark:hover:bg-[#1B253D] text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-[#22304E]'
                    }`}
                  >
                    {t('All Players', 'جميع اللاعبين')}
                  </button>

                  <button
                    type="button"
                    onClick={() => setInviteFilter('friends')}
                    className={`px-3 py-1 rounded-lg text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap flex items-center gap-1 ${
                      inviteFilter === 'friends'
                        ? 'bg-[#1246DF] text-white'
                        : 'bg-slate-100 dark:bg-[#0B1120] hover:bg-slate-200 dark:hover:bg-[#1B253D] text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-[#22304E]'
                    }`}
                  >
                    <UserCheck className="w-3 h-3" />
                    <span>{t('My Friends', 'أصدقائي')}</span>
                    {friendIds.size > 0 && <span className="opacity-80">({friendIds.size})</span>}
                  </button>

                  <button
                    type="button"
                    onClick={() => setInviteFilter('following')}
                    className={`px-3 py-1 rounded-lg text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap flex items-center gap-1 ${
                      inviteFilter === 'following'
                        ? 'bg-[#1246DF] text-white'
                        : 'bg-slate-100 dark:bg-[#0B1120] hover:bg-slate-200 dark:hover:bg-[#1B253D] text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-[#22304E]'
                    }`}
                  >
                    <Users className="w-3 h-3" />
                    <span>{t('Following', 'المتابعون')}</span>
                    {followingUserIds.size > 0 && <span className="opacity-80">({followingUserIds.size})</span>}
                  </button>
                </div>
              </div>

              {/* Player List */}
              <div className="flex-1 overflow-y-auto space-y-2 pr-1 divide-y divide-slate-200 dark:divide-[#22304E]">
                {(() => {
                  const activeInvites = authStatus === 'authenticated'
                    ? firestoreInvitesMap
                    : getGameInvitesForGame(game.id);

                  // Filter eligible players
                  const eligiblePlayers = players.filter(player => {
                    const pid = player.id || player.uid || '';
                    // 1. Cannot invite yourself (organizer)
                    if (pid === userUid) return false;

                    // 2. Tab filter
                    if (inviteFilter === 'friends' && !friendIds.has(pid)) return false;
                    if (inviteFilter === 'following' && !followingUserIds.has(pid)) return false;

                    // 3. Search query
                    if (inviteSearchQuery.trim()) {
                      const q = inviteSearchQuery.toLowerCase().trim();
                      const matchName = player.name?.toLowerCase().includes(q) ?? false;
                      const matchUsername = player.username?.toLowerCase().includes(q) ?? false;
                      const matchArea = player.area?.toLowerCase().includes(q) ?? false;
                      if (!matchName && !matchUsername && !matchArea) return false;
                    }

                    return true;
                  });

                  if (eligiblePlayers.length === 0) {
                    return (
                      <div className="text-center py-10 space-y-2 text-slate-500 dark:text-slate-400 text-xs">
                        <Users className="w-8 h-8 mx-auto text-slate-400 dark:text-slate-600" />
                        <p>{t('No players found matching your criteria.', 'لم يتم العثور على لاعبين مطابقين للبحث.')}</p>
                      </div>
                    );
                  }

                  const isGameFull = (game.participants?.length || 0) >= game.maxPlayers || game.status === 'Full';

                  return eligiblePlayers.map((player) => {
                    const pid = player.id || player.uid || '';
                    const invite = activeInvites[pid];
                    const isLoading = isGameInviteLoading(game.id, pid);

                    // Check if already in game
                    const isAlreadyInGame = (Array.isArray(game.participantIds) && game.participantIds.includes(pid)) ||
                      (Array.isArray(game.participants) && game.participants.some(p => p.userId === pid || (p as any).id === pid));

                    const skillInSport = player.skills?.[game.sport] || 'Casual';

                    return (
                      <div
                        key={pid}
                        className="pt-2 flex items-center justify-between gap-3 p-2 rounded-xl hover:bg-slate-50 dark:hover:bg-[#1B253D] transition-colors"
                      >
                        {/* Player Info */}
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                          <img
                            src={resolvePlayerAvatar(player)}
                            alt={player.name}
                            className="w-10 h-10 rounded-xl object-cover ring-1 ring-slate-200 dark:ring-slate-700 shrink-0"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-xs font-bold text-slate-900 dark:text-white truncate">{player.name}</span>
                              {friendIds.has(pid) && (
                                <span className="text-[9px] font-bold text-[#1246DF] dark:text-[#05BCD1] bg-[#1246DF]/10 dark:bg-[#05BCD1]/15 border border-[#1246DF]/20 dark:border-[#05BCD1]/30 px-1.5 py-0.2 rounded">
                                  {t('Friend', 'صديق')}
                                </span>
                              )}
                            </div>
                            <p className="text-[10px] text-slate-500 dark:text-slate-400 font-mono truncate">
                              @{player.username} • {getKuwaitAreaLabel(player.area, language)}
                            </p>
                            <span className="text-[10px] text-slate-500 dark:text-slate-400 font-medium block">
                              {getSportLabel(game.sport, language)}: <span className="text-[#1246DF] dark:text-[#05BCD1] font-bold">{getSkillLabel(skillInSport, language)}</span>
                            </span>
                          </div>
                        </div>

                        {/* Invite Actions: Joined / Invited (Cancel) / Invite Again / Invite */}
                        <div className="shrink-0 flex items-center gap-1.5">
                          {isAlreadyInGame || invite?.status === 'accepted' ? (
                            <span className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-500 dark:text-slate-400 bg-slate-100 dark:bg-[#0B1120] border border-slate-200 dark:border-[#22304E] px-3 py-1.5 rounded-xl">
                              <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                              <span>{t('Joined', 'منضم')}</span>
                            </span>
                          ) : invite?.status === 'pending' ? (
                            <div className="flex items-center gap-1">
                              <span className="inline-flex items-center gap-1 text-[11px] font-bold text-amber-700 dark:text-amber-300 bg-amber-100 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-800 px-2.5 py-1.5 rounded-xl">
                                <Clock className="w-3.5 h-3.5" />
                                <span>{t('Invited', 'تمت الدعوة')}</span>
                              </span>
                              <button
                                type="button"
                                disabled={isLoading}
                                onClick={async () => {
                                  try {
                                    setInviteError(null);
                                    await cancelGameInvite(game.id, pid);
                                  } catch (err: any) {
                                    setInviteError(err?.message || 'Failed to cancel invite.');
                                  }
                                }}
                                className="px-2 py-1.5 rounded-xl bg-slate-100 hover:bg-rose-50 dark:bg-[#1B253D] dark:hover:bg-rose-950/60 hover:text-rose-600 dark:hover:text-rose-400 text-slate-600 dark:text-slate-400 text-[11px] font-bold transition-colors cursor-pointer disabled:opacity-50"
                                title={t('Cancel invite', 'إلغاء الدعوة')}
                              >
                                {isLoading ? <Loader2 className="w-3 h-3 animate-spin" /> : <span>{t('Cancel', 'إلغاء')}</span>}
                              </button>
                            </div>
                          ) : invite?.status === 'declined' ? (
                            <button
                              type="button"
                              disabled={isLoading || isGameFull}
                              onClick={async () => {
                                try {
                                  setInviteError(null);
                                  await sendGameInvite(game.id, pid);
                                } catch (err: any) {
                                  setInviteError(err?.message || 'Failed to invite player.');
                                }
                              }}
                              className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white bg-slate-100 hover:bg-slate-200 dark:bg-[#1B253D] dark:hover:bg-[#22304E] border border-slate-200 dark:border-[#22304E] px-3 py-1.5 rounded-xl transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                            >
                              {isLoading ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <>
                                  <RotateCcw className="w-3 h-3 text-amber-500" />
                                  <span>{t('Invite Again', 'إعادة الدعوة')}</span>
                                </>
                              )}
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={isLoading || isGameFull}
                              onClick={async () => {
                                try {
                                  setInviteError(null);
                                  await sendGameInvite(game.id, pid);
                                } catch (err: any) {
                                  setInviteError(err?.message || 'Failed to invite player.');
                                }
                              }}
                              className="inline-flex items-center gap-1 text-[11px] font-bold text-white bg-[#1246DF] hover:bg-[#0e37b3] px-3 py-1.5 rounded-xl transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                            >
                              {isLoading ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <>
                                  <UserPlus className="w-3.5 h-3.5" />
                                  <span>{t('Invite', 'دعوة')}</span>
                                </>
                              )}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
