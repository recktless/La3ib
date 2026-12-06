import React, { useState, useEffect } from 'react';
import { useApp } from '../context/AppContext';
import {
  X,
  Mail,
  Lock,
  User,
  MapPin,
  ArrowRight,
  Loader2,
  AlertCircle,
  CheckCircle2,
  ArrowLeft,
  LogOut
} from 'lucide-react';
import { KuwaitArea, getKuwaitAreaLabel } from '../types';
import {
  mapFirebaseAuthError,
  logAuthErrorSafely,
  isProfileInitializationError
} from '../lib/firebase';
import { validateNewPasswordPolicy } from '../lib/accountLifecycle';
import { La3ibLogo } from './La3ibLogo';

export const AuthModal: React.FC = () => {
  const {
    authModalOpen,
    setAuthModalOpen,
    authModalMode,
    setAuthModalMode,
    loginWithEmail,
    registerWithEmail,
    loginWithGoogleAuth,
    sendPasswordResetEmailAction,
    firebaseUser = null,
    needsProfileRecovery = false,
    profileRecoveryError = null,
    deletedAccountNotice = null,
    clearDeletedAccountNotice,
    completeProfileRecovery,
    logout,
    t,
    language
  } = useApp();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [name, setName] = useState('');
  const [area, setArea] = useState<KuwaitArea>('Salmiya');
  const [error, setError] = useState<string | null>(null);
  const [resetSent, setResetSent] = useState(false);
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [recoveryLoading, setRecoveryLoading] = useState(false);

  const isRecoveryMode = Boolean(needsProfileRecovery && firebaseUser);
  const isModalVisible = authModalOpen || isRecoveryMode;

  useEffect(() => {
    if (isRecoveryMode && firebaseUser) {
      setName((prev) => prev.trim() || firebaseUser.displayName || (firebaseUser.email ? firebaseUser.email.split('@')[0] : ''));
      if (profileRecoveryError) {
        setError(profileRecoveryError);
      }
    }
  }, [isRecoveryMode, firebaseUser, profileRecoveryError]);

  useEffect(() => {
    if (deletedAccountNotice && !isRecoveryMode) {
      setError(deletedAccountNotice);
    }
  }, [deletedAccountNotice, isRecoveryMode]);

  if (!isModalVisible) return null;

  const resetForm = () => {
    setEmail('');
    setPassword('');
    setConfirmPassword('');
    setName('');
    setError(null);
    setResetSent(false);
    clearDeletedAccountNotice?.();
  };

  const handleClose = () => {
    if (isRecoveryMode) return;
    resetForm();
    setAuthModalOpen(false);
  };

  const handleRecoverySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(t('Please enter your full name.', 'يرجى إدخال اسمك الكامل.'));
      return;
    }

    if (!completeProfileRecovery) {
      setError(
        t(
          "We couldn't complete your account setup. Please try again.",
          'ما قدرنا نكمل تسجيل حسابك. حاول مرة ثانية.'
        )
      );
      return;
    }

    setRecoveryLoading(true);
    try {
      await completeProfileRecovery({ name: trimmedName, area });
      resetForm();
      setAuthModalOpen(false);
    } catch (err: any) {
      logAuthErrorSafely('modal_profile_recovery', err);
      setError(mapFirebaseAuthError(err, language));
    } finally {
      setRecoveryLoading(false);
    }
  };

  const handleRecoverySignOut = async () => {
    setRecoveryLoading(true);
    try {
      if (logout) {
        await logout();
      }
      resetForm();
      setAuthModalOpen(false);
    } catch (err: any) {
      logAuthErrorSafely('modal_recovery_signout', err);
    } finally {
      setRecoveryLoading(false);
    }
  };

  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    clearDeletedAccountNotice?.();

    if (authModalMode === 'forgot_password') {
      if (!email.trim()) {
        setError(t('Please enter your email address.', 'يرجى إدخال البريد الإلكتروني.'));
        return;
      }
      setLoading(true);
      try {
        await sendPasswordResetEmailAction(email.trim());
        setResetSent(true);
      } catch (err: any) {
        logAuthErrorSafely('modal_password_reset', err);
        setError(mapFirebaseAuthError(err, language));
      } finally {
        setLoading(false);
      }
      return;
    }

    if (!email.trim() || !password) {
      setError(t('Please enter both email and password.', 'يرجى إدخال البريد الإلكتروني وكلمة المرور.'));
      return;
    }

    if (authModalMode === 'register') {
      if (!name.trim()) {
        setError(t('Please enter your full name.', 'يرجى إدخال اسمك الكامل.'));
        return;
      }
      const passwordPolicy = validateNewPasswordPolicy(password);
      if (!passwordPolicy.valid) {
        setError(language === 'ar' ? (passwordPolicy.errorAr || '') : (passwordPolicy.errorEn || ''));
        return;
      }
      if (password !== confirmPassword) {
        setError(t('Passwords do not match.', 'كلمتا المرور غير متطابقتين.'));
        return;
      }
    }

    setLoading(true);
    try {
      if (authModalMode === 'login') {
        await loginWithEmail(email.trim(), password);
      } else {
        await registerWithEmail(email.trim(), password, name.trim(), area);
      }
      resetForm();
      setAuthModalOpen(false);
    } catch (err: any) {
      logAuthErrorSafely(
        isProfileInitializationError(err) ? 'modal_profile_init' : 'modal_email_auth',
        err
      );
      setError(mapFirebaseAuthError(err, language));
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleSignIn = async () => {
    setError(null);
    clearDeletedAccountNotice?.();
    setGoogleLoading(true);
    try {
      await loginWithGoogleAuth();
      resetForm();
      setAuthModalOpen(false);
    } catch (err: any) {
      logAuthErrorSafely(
        isProfileInitializationError(err) ? 'modal_google_profile_init' : 'modal_google_auth',
        err
      );
      setError(mapFirebaseAuthError(err, language));
    } finally {
      setGoogleLoading(false);
    }
  };

  const kuwaitAreas: KuwaitArea[] = [
    'Salmiya', 'Shuwaikh', 'Mishref', 'Kuwait City', 'Hawalli', 'Yarmouk', 'Jabriya', 'Sabhan', 'Mahboula', 'Abu Hasaniya', 'Jahra', 'Ardhiya'
  ];

  return (
    <div
      data-testid="auth-modal-backdrop"
      className="fixed inset-0 z-50 flex items-start sm:items-center justify-center p-2.5 sm:p-4 bg-slate-950/70 overflow-y-auto overscroll-contain animate-fade-in"
    >
      <div
        data-testid="auth-modal-card"
        className="relative w-full max-w-md bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E] rounded-2xl sm:rounded-3xl my-auto flex flex-col max-h-[calc(100dvh-1.25rem)] sm:max-h-[90dvh] overflow-hidden transition-colors animate-scale-in"
        dir={language === 'ar' ? 'rtl' : 'ltr'}
      >
        {/* Close Button (hidden while mandatory profile recovery is active) */}
        {!isRecoveryMode && (
          <button
            type="button"
            onClick={handleClose}
            className="absolute top-3.5 end-3.5 sm:top-5 sm:end-5 z-10 p-2 rounded-full bg-slate-100 hover:bg-slate-200 dark:bg-[#1B253D] dark:hover:bg-[#253452] text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer border border-slate-200 dark:border-[#2A3B5C]"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        )}

        {/* Internal Scrollable Body for Mobile & Keyboard Safety */}
        <div
          data-testid="auth-modal-scroll-container"
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 pt-5 pb-6 sm:p-8"
        >
          {/* Brand Header with Official Logo */}
          <div className="text-center mb-4 sm:mb-6 pt-1">
            <div className="flex justify-center mb-2.5 sm:mb-3">
              <La3ibLogo size="lg" showText={false} />
            </div>
            <h2 className="text-lg sm:text-2xl font-black text-slate-900 dark:text-white tracking-tight px-6">
              {isRecoveryMode
                ? t('Complete Your Account Setup', 'إكمال إعداد حسابك')
                : authModalMode === 'forgot_password'
                ? t('Reset Password', 'استعادة كلمة المرور')
                : authModalMode === 'login'
                ? t('Welcome Back to La3ib', 'مرحباً بك مجدداً في لعيب')
                : t('Create Your Athlete Profile', 'أنشئ حسابك الرياضي')}
            </h2>
            <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
              {isRecoveryMode
                ? t(
                    'Your account is signed in, but your profile setup did not finish yet. Confirm your details below to continue.',
                    'تم تسجيل دخولك بنجاح، لكن إعداد ملفك الشخصي لم يكتمل بعد. أكد بياناتك بالأسفل للمتابعة.'
                  )
                : authModalMode === 'forgot_password'
                ? t('Enter your registered email and we will send a password reset link.', 'أدخل بريدك الإلكتروني المسجل وسنرسل لك رابط إعادة تعيين كلمة المرور.')
                : authModalMode === 'login'
                ? t('Sign in to access your bookings, ratings, and matches.', 'سجل دخولك لمتابعة مبارياتك وحجوزاتك وتقييمك.')
                : t('Join Kuwait’s premier pickup sports community.', 'انضم إلى أكبر مجتمع للمباريات الرياضية في الكويت.')}
            </p>
          </div>

          {/* Account Recovery Flow (for authenticated users with missing Firestore profile) */}
          {isRecoveryMode ? (
            <div data-testid="profile-recovery-panel">
              {error && (
                <div
                  role="alert"
                  className="mb-3.5 p-3 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-200 text-xs flex items-start gap-2 max-w-full overflow-hidden"
                >
                  <AlertCircle className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
                  <span className="leading-relaxed break-words min-w-0 flex-1">{error}</span>
                </div>
              )}

              <form onSubmit={handleRecoverySubmit} className="space-y-3.5">
                <div>
                  <label className="block text-xs font-bold text-slate-800 dark:text-slate-200 mb-1">
                    {t('Full Name', 'الاسم الكامل')}
                  </label>
                  <div className="relative">
                    <User className="absolute start-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
                    <input
                      type="text"
                      required
                      autoComplete="name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder={t('e.g. Faisal Al-Sabah', 'مثال: فيصل الصباح')}
                      className="w-full bg-slate-50 dark:bg-[#1B253D] border border-slate-200 dark:border-[#2A3B5C] rounded-xl ps-9 pe-3 py-2.5 sm:py-2 text-sm sm:text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:border-[#1246DF] dark:focus:border-[#05BCD1] transition-colors scroll-mb-20"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-800 dark:text-slate-200 mb-1">
                    {t('Primary Area in Kuwait', 'المنطقة السكنية')}
                  </label>
                  <div className="relative">
                    <MapPin className="absolute start-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
                    <select
                      value={area}
                      onChange={(e) => setArea(e.target.value as KuwaitArea)}
                      className="w-full bg-slate-50 dark:bg-[#1B253D] border border-slate-200 dark:border-[#2A3B5C] rounded-xl ps-9 pe-3 py-2.5 sm:py-2 text-sm sm:text-xs text-slate-900 dark:text-white focus:outline-none focus:border-[#1246DF] dark:focus:border-[#05BCD1] transition-colors appearance-none cursor-pointer scroll-mb-20"
                    >
                      {kuwaitAreas.map((a) => (
                        <option key={a} value={a}>{getKuwaitAreaLabel(a, language)}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={recoveryLoading}
                  className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-[#1246DF] hover:bg-[#0E38B8] text-white font-bold text-xs sm:text-sm transition-colors disabled:opacity-50 mt-2 cursor-pointer scroll-mb-6"
                >
                  {recoveryLoading ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <>
                      <span>{t('Complete Account Setup', 'إكمال إعداد الحساب')}</span>
                      <ArrowRight className="w-4 h-4 rtl:rotate-180" />
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleRecoverySignOut}
                  disabled={recoveryLoading}
                  className="w-full flex items-center justify-center gap-2 py-2 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-[#1B253D] dark:hover:bg-[#243350] text-slate-700 dark:text-slate-300 font-semibold text-xs transition-colors disabled:opacity-50 cursor-pointer"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span>{t('Sign Out', 'تسجيل الخروج')}</span>
                </button>
              </form>
            </div>
          ) : (
            <>
              {/* Mode Switcher Tabs */}
              {authModalMode !== 'forgot_password' && (
                <div className="flex bg-slate-100 dark:bg-[#1B253D] p-1 rounded-2xl border border-slate-200 dark:border-[#2A3B5C] mb-4 sm:mb-5">
                  <button
                    type="button"
                    onClick={() => { setAuthModalMode('login'); setError(null); clearDeletedAccountNotice?.(); }}
                    className={`flex-1 py-2 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
                      authModalMode === 'login'
                        ? 'bg-[#1246DF] dark:bg-[#05BCD1] text-white dark:text-slate-950'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {t('Sign In', 'تسجيل الدخول')}
                  </button>
                  <button
                    type="button"
                    onClick={() => { setAuthModalMode('register'); setError(null); clearDeletedAccountNotice?.(); }}
                    className={`flex-1 py-2 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
                      authModalMode === 'register'
                        ? 'bg-[#1246DF] dark:bg-[#05BCD1] text-white dark:text-slate-950'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {t('Create Account', 'حساب جديد')}
                  </button>
                </div>
              )}

              {/* Error Alert */}
              {error && (
                <div
                  role="alert"
                  className="mb-3.5 p-3 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-200 text-xs flex items-start gap-2 max-w-full overflow-hidden"
                >
                  <AlertCircle className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
                  <span className="leading-relaxed break-words min-w-0 flex-1">{error}</span>
                </div>
              )}

              {/* Success Alert for Reset Link */}
              {resetSent && (
                <div className="mb-3.5 p-3 rounded-xl bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-800 text-[#1246DF] dark:text-[#05BCD1] text-xs flex items-start gap-2 max-w-full overflow-hidden">
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  <span className="leading-relaxed break-words min-w-0 flex-1">
                    {t('If an account exists for this email, password reset instructions have been sent. Please check your inbox.', 'تم إرسال رابط استعادة كلمة المرور إلى بريدك الإلكتروني إذا كان مسجلاً.')}
                  </span>
                </div>
              )}

              {/* Google Sign In Button */}
              {authModalMode !== 'forgot_password' && (
                <>
                  <button
                    type="button"
                    onClick={handleGoogleSignIn}
                    disabled={googleLoading || loading}
                    className="w-full flex items-center justify-center gap-3 py-2.5 px-4 rounded-xl bg-slate-50 hover:bg-slate-100 dark:bg-[#1B253D] dark:hover:bg-[#243350] border border-slate-200 dark:border-[#2A3B5C] text-slate-800 dark:text-slate-100 font-semibold text-xs sm:text-sm transition-colors disabled:opacity-50 mb-3.5 sm:mb-4 cursor-pointer"
                  >
                    {googleLoading ? (
                      <Loader2 className="w-4 h-4 animate-spin text-[#1246DF] dark:text-[#05BCD1]" />
                    ) : (
                      <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24">
                        <path
                          fill="#4285F4"
                          d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.8-2.4 3.66v3.05h3.88c2.27-2.09 3.66-5.17 3.66-9.15z"
                        />
                        <path
                          fill="#34A853"
                          d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.1-6.72-4.93H1.24v3.15C3.26 21.36 7.33 24 12 24z"
                        />
                        <path
                          fill="#FBBC05"
                          d="M5.28 14.27c-.25-.72-.38-1.49-.38-2.27s.13-1.55.38-2.27V6.58H1.24C.45 8.15 0 9.92 0 12s.45 3.85 1.24 5.42l4.04-3.15z"
                        />
                        <path
                          fill="#EA4335"
                          d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.33 0 3.26 2.64 1.24 6.58l4.04 3.15c.95-2.83 3.6-4.98 6.72-4.98z"
                        />
                      </svg>
                    )}
                    <span>{t('Continue with Google', 'المتابعة باستخدام Google')}</span>
                  </button>

                  {/* Single-Line Responsive Divider */}
                  <div className="flex items-center gap-3 my-3.5 sm:my-4">
                    <div className="h-px flex-1 bg-slate-200 dark:bg-[#22304E]" />
                    <span
                      data-testid="auth-email-divider-label"
                      className="shrink-0 whitespace-nowrap text-[11px] text-slate-400 uppercase tracking-wider font-semibold"
                    >
                      {t('Or with email', 'أو بالبريد الإلكتروني')}
                    </span>
                    <div className="h-px flex-1 bg-slate-200 dark:bg-[#22304E]" />
                  </div>
                </>
              )}

              {/* Credentials Form */}
              <form onSubmit={handleEmailSubmit} className="space-y-3 sm:space-y-3.5">
                {authModalMode === 'register' && (
                  <>
                    <div>
                      <label className="block text-xs font-bold text-slate-800 dark:text-slate-200 mb-1">
                        {t('Full Name', 'الاسم الكامل')}
                      </label>
                      <div className="relative">
                        <User className="absolute start-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
                        <input
                          type="text"
                          required
                          autoComplete="name"
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          placeholder={t('e.g. Faisal Al-Sabah', 'مثال: فيصل الصباح')}
                          className="w-full bg-slate-50 dark:bg-[#1B253D] border border-slate-200 dark:border-[#2A3B5C] rounded-xl ps-9 pe-3 py-2.5 sm:py-2 text-sm sm:text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:border-[#1246DF] dark:focus:border-[#05BCD1] transition-colors scroll-mb-20"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-slate-800 dark:text-slate-200 mb-1">
                        {t('Primary Area in Kuwait', 'المنطقة السكنية')}
                      </label>
                      <div className="relative">
                        <MapPin className="absolute start-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
                        <select
                          value={area}
                          onChange={(e) => setArea(e.target.value as KuwaitArea)}
                          className="w-full bg-slate-50 dark:bg-[#1B253D] border border-slate-200 dark:border-[#2A3B5C] rounded-xl ps-9 pe-3 py-2.5 sm:py-2 text-sm sm:text-xs text-slate-900 dark:text-white focus:outline-none focus:border-[#1246DF] dark:focus:border-[#05BCD1] transition-colors appearance-none cursor-pointer scroll-mb-20"
                        >
                          {kuwaitAreas.map((a) => (
                            <option key={a} value={a}>{getKuwaitAreaLabel(a, language)}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                  </>
                )}

                <div>
                  <label className="block text-xs font-bold text-slate-800 dark:text-slate-200 mb-1">
                    {t('Email Address', 'البريد الإلكتروني')}
                  </label>
                  <div className="relative">
                    <Mail className="absolute start-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
                    <input
                      type="email"
                      required
                      autoComplete="email"
                      inputMode="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="name@example.com"
                      className="w-full bg-slate-50 dark:bg-[#1B253D] border border-slate-200 dark:border-[#2A3B5C] rounded-xl ps-9 pe-3 py-2.5 sm:py-2 text-sm sm:text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:border-[#1246DF] dark:focus:border-[#05BCD1] transition-colors scroll-mb-20"
                    />
                  </div>
                </div>

                {authModalMode !== 'forgot_password' && (
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <label className="block text-xs font-bold text-slate-800 dark:text-slate-200">
                        {t('Password', 'كلمة المرور')}
                      </label>
                      {authModalMode === 'login' && (
                        <button
                          type="button"
                          onClick={() => { setAuthModalMode('forgot_password'); setError(null); }}
                          className="text-[11px] text-slate-500 hover:text-[#1246DF] dark:hover:text-[#05BCD1] transition-colors cursor-pointer shrink-0"
                        >
                          {t('Forgot password?', 'نسيت كلمة المرور؟')}
                        </button>
                      )}
                    </div>
                    <div className="relative">
                      <Lock className="absolute start-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
                      <input
                        type="password"
                        required
                        autoComplete={authModalMode === 'register' ? 'new-password' : 'current-password'}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder={authModalMode === 'register' ? t('At least 8 characters (letter + number)', '8 أحرف على الأقل (حرف ورقم)') : '••••••••'}
                        className="w-full bg-slate-50 dark:bg-[#1B253D] border border-slate-200 dark:border-[#2A3B5C] rounded-xl ps-9 pe-3 py-2.5 sm:py-2 text-sm sm:text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:border-[#1246DF] dark:focus:border-[#05BCD1] transition-colors scroll-mb-20"
                      />
                    </div>
                    {authModalMode === 'register' && (
                      <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                        {t('Use at least 8 characters with a letter and a number.', 'استخدم 8 أحرف على الأقل تتضمن حرفاً ورقماً.')}
                      </p>
                    )}
                  </div>
                )}

                {authModalMode === 'register' && (
                  <div>
                    <label className="block text-xs font-bold text-slate-800 dark:text-slate-200 mb-1">
                      {t('Confirm Password', 'تأكيد كلمة المرور')}
                    </label>
                    <div className="relative">
                      <Lock className="absolute start-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
                      <input
                        type="password"
                        required
                        autoComplete="new-password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        placeholder="••••••••"
                        className="w-full bg-slate-50 dark:bg-[#1B253D] border border-slate-200 dark:border-[#2A3B5C] rounded-xl ps-9 pe-3 py-2.5 sm:py-2 text-sm sm:text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:border-[#1246DF] dark:focus:border-[#05BCD1] transition-colors scroll-mb-20"
                      />
                    </div>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading || googleLoading}
                  className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-[#1246DF] hover:bg-[#0E38B8] text-white font-bold text-xs sm:text-sm transition-colors disabled:opacity-50 mt-2 cursor-pointer scroll-mb-6"
                >
                  {loading ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <>
                      <span>
                        {authModalMode === 'forgot_password'
                          ? t('Send Reset Link', 'إرسال رابط الاستعادة')
                          : authModalMode === 'login'
                          ? t('Sign In to Account', 'تسجيل الدخول')
                          : t('Create Athlete Profile', 'إنشاء الحساب')}
                      </span>
                      <ArrowRight className="w-4 h-4 rtl:rotate-180" />
                    </>
                  )}
                </button>

                {authModalMode === 'forgot_password' && (
                  <div className="text-center pt-2">
                    <button
                      type="button"
                      onClick={() => { setAuthModalMode('login'); setError(null); setResetSent(false); }}
                      className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
                    >
                      <ArrowLeft className="w-3.5 h-3.5 rtl:rotate-180" />
                      <span>{t('Back to Sign In', 'العودة لتسجيل الدخول')}</span>
                    </button>
                  </div>
                )}
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
