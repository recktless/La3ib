import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import { 
  getAuth, 
  signInWithEmailAndPassword, 
  createUserWithEmailAndPassword, 
  signInWithPopup, 
  GoogleAuthProvider, 
  signOut, 
  onAuthStateChanged, 
  updateProfile,
  sendPasswordResetEmail,
  verifyPasswordResetCode,
  confirmPasswordReset,
  type ActionCodeSettings,
  deleteUser,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  EmailAuthProvider,
  sendEmailVerification,
  type Auth,
  type User as FirebaseUser
} from 'firebase/auth';
import { 
  getFirestore, 
  doc, 
  collection,
  query,
  where,
  orderBy,
  onSnapshot,
  getDocFromServer,
  getDoc,
  setDoc,
  updateDoc,
  deleteField,
  serverTimestamp,
  runTransaction,
  limit,
  writeBatch,
  increment,
  getDocs,
  deleteDoc,
  collectionGroup,
  type Firestore,
  type Unsubscribe 
} from 'firebase/firestore';
import { 
  getStorage, 
  type FirebaseStorage 
} from 'firebase/storage';
import rawAppletConfig from '../../firebase-applet-config.json';
import type { 
  UserProfile, 
  PrivateAccountData,
  UserProfileDetailsData,
  Game, 
  SportType, 
  KuwaitArea, 
  SkillLevel, 
  GenderPreference, 
  GameVisibility, 
  GameStatus, 
  GameParticipant,
  ChatMessage,
  NotificationType,
  AppNotification,
  FriendRequest,
  FriendRelationship,
  GameInvite,
  GameInviteStatus,
  PlayerActivityStats,
  PlayerActivityItem,
  ReportReason,
  ReportStatus,
  ReportDocument,
  BlockedPlayerRecord,
  GamePayment,
  PaymentStatus,
  ModerationLogEntry,
  ModerationAction,
  ModerationTargetType,
  CostSharingMethod,
  GameCostSharing,
  PaymentLinkRequest,
  PaymentLinkRequestStatus,
  AdminGameEditInput,
  AdminProfileModerationInput,
  UserModerationRecord
} from '../types';
import {
  DEFAULT_GUEST_AVATAR,
  getCostSharingMethods,
  isCostSharingMethodSelected,
  isValidKuwaitMobile,
  formatKuwaitMobile
} from '../types';
import { resolveGameLocation } from './location';
import { moderateText, checkRateLimitAndSpam } from './contentModeration';
import {
  evaluateModerationStatus,
  mergeModerationIntoProfile
} from './userModeration';
import {
  normalizeUsername as normalizeUsernameCanonical,
  validateUsernameFormat,
  buildUsernameCandidates,
  isUsernameReservationOwnedBy
} from './usernameService';
import {
  UPLOAD_LIMITS_BYTES,
  validateUploadFile,
  isValidBookingStoragePath,
  isValidSupportAttachmentStoragePath,
  isValidStorageResourceId,
  sanitizeDisplayFileName,
  extractLa3ibStoragePathFromUrl,
  isSafeProfileImageUrl,
  isSafeBannerImageUrl,
  isSafeVenueImageUrl,
  sanitizeRenderableImageUrl,
  type UploadAssetCategory
} from './storageSecurity';
import {
  isAdminRegistryRecordActive,
  evaluateAccountLifecycle,
  validateNewPasswordPolicy,
  getTrustedActionCodeBaseUrl,
  type AccountLifecycleRecord
} from './accountLifecycle';
import {
  HostingLimitRecord,
  HostingLimitError,
  isHostingLimitError,
  computeNextHostingLimitWrite,
  evaluateHostingLimitStatus,
  fetchAuthoritativeServerTimeOffset,
  formatCooldownCountdown
} from '../config/hostingLimits';
import {
  isValidIsoDateString,
  isValidTime24String,
  normalizeGameEndTime,
  parseFirestoreTimestampMs,
  computeCanonicalGameEndAtDate,
  hasConsistentCanonicalEndAt,
  getKuwaitGameEndTimestamp,
  isGameExpiredKuwait,
  isGameActionableNow,
  isGameEligibleForAutoCompletionNow,
  computeExpectedActiveGameStatus
} from './gameLifecycle';
import {
  isGameLockedForPaymentMutations,
  isValidPaymentLinkUrl
} from './paymentSecurity';
import {
  ALLOWED_SUPPORT_IMAGE_MIMES,
  MAX_SUPPORT_ATTACHMENT_BYTES,
  isSafeSupportImageDataUri,
  validateSupportAttachment
} from './supportSecurity';
import type { SupportTicketAttachment } from '../types';

export {
  getKuwaitGameEndTimestamp,
  isGameExpiredKuwait,
  computeCanonicalGameEndAtDate,
  normalizeGameEndTime,
  hasConsistentCanonicalEndAt,
  isGameActionableNow,
  isGameEligibleForAutoCompletionNow,
  computeExpectedActiveGameStatus,
  parseFirestoreTimestampMs
};

// Structured Firestore error interface required by Firebase guidelines
export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

// Read configuration from applet config file or environment variables
interface AppletFirebaseConfig {
  apiKey?: string;
  authDomain?: string;
  projectId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
  firestoreDatabaseId?: string;
}

const appletConfig = (rawAppletConfig || {}) as AppletFirebaseConfig;

const firebaseConfig = {
  apiKey: appletConfig.apiKey || import.meta.env.VITE_FIREBASE_API_KEY || '',
  authDomain: appletConfig.authDomain || import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || '',
  projectId: appletConfig.projectId || import.meta.env.VITE_FIREBASE_PROJECT_ID || '',
  storageBucket: appletConfig.storageBucket || import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || '',
  messagingSenderId: appletConfig.messagingSenderId || import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || '',
  appId: appletConfig.appId || import.meta.env.VITE_FIREBASE_APP_ID || '',
  firestoreDatabaseId: appletConfig.firestoreDatabaseId || '(default)',
};

// Check if credentials are provided
export const isFirebaseConfigured = Boolean(
  firebaseConfig.apiKey && 
  firebaseConfig.projectId && 
  firebaseConfig.apiKey !== 'YOUR_API_KEY'
);

let app: FirebaseApp | null = null;
let authInstance: Auth | null = null;
let dbInstance: Firestore | null = null;
let storageInstance: FirebaseStorage | null = null;

if (isFirebaseConfigured) {
  try {
    app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApps()[0];
    authInstance = getAuth(app);
    // Connect to (default) database or custom named database
    const customDbId = (firebaseConfig.firestoreDatabaseId && firebaseConfig.firestoreDatabaseId !== '(default)')
      ? firebaseConfig.firestoreDatabaseId
      : undefined;
    dbInstance = customDbId ? getFirestore(app, customDbId) : getFirestore(app);
    storageInstance = getStorage(app);
  } catch (err) {
    console.warn('Firebase initialization notice:', err);
  }
}

export const auth = authInstance;
export const db = dbInstance;
export const storage = storageInstance;

/**
 * Service testing helpers: allows setting mock Auth/Firestore instances without mutating production configs.
 */
export function _setTestAuthInstance(mockAuth: Auth | null) {
  authInstance = mockAuth;
}

export function _setTestDbInstance(mockDb: Firestore | null) {
  dbInstance = mockDb;
}

// Standardized error handler
export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const currentAuthUser = auth?.currentUser;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: currentAuthUser?.uid || null,
      email: currentAuthUser?.email || null,
      emailVerified: currentAuthUser?.emailVerified || null,
      isAnonymous: currentAuthUser?.isAnonymous || null,
      tenantId: currentAuthUser?.tenantId || null,
      providerInfo: currentAuthUser?.providerData?.map(p => ({
        providerId: p.providerId,
        email: p.email,
      })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error:', JSON.stringify(errInfo, null, 2));
  throw new Error(JSON.stringify(errInfo));
}

export interface FirebaseTestReport {
  connected: boolean;
  message: string;
  projectId: string;
  databaseId: string;
  storageBucket: string;
  authConnected: boolean;
  firestoreConnected: boolean;
  firestoreWriteSuccess: boolean;
  firestoreReadSuccess: boolean;
  storageConnected: boolean;
  timestamp: string;
}

export const activeFirebaseConfig = {
  ...firebaseConfig,
};

// Test live Firestore server connectivity, read/write, auth, and storage
export async function testFirebaseConnection(): Promise<FirebaseTestReport> {
  const report: FirebaseTestReport = {
    connected: false,
    message: '',
    projectId: firebaseConfig.projectId || 'N/A',
    databaseId: firebaseConfig.firestoreDatabaseId || '(default)',
    storageBucket: firebaseConfig.storageBucket || 'N/A',
    authConnected: false,
    firestoreConnected: false,
    firestoreWriteSuccess: false,
    firestoreReadSuccess: false,
    storageConnected: false,
    timestamp: new Date().toISOString()
  };

  if (!isFirebaseConfigured || !dbInstance) {
    report.message = 'Cloud services configuration is pending. The application is running in local demonstration mode.';
    return report;
  }

  // 1. Verify Auth Instance
  if (authInstance) {
    report.authConnected = true;
  }

  // 2. Verify Storage Instance
  if (storageInstance && firebaseConfig.storageBucket) {
    report.storageConnected = true;
  }

  // 3. Test Firestore Read & Write
  try {
    const testDocRef = doc(dbInstance, '_connection_tests', 'health_check');
    const testPayload = {
      testPing: 'OK',
      timestamp: Date.now(),
      clientApp: 'La3ib Kuwait Web',
      projectId: firebaseConfig.projectId
    };

    // Attempt Write
    await setDoc(testDocRef, testPayload);
    report.firestoreWriteSuccess = true;

    // Attempt Read from Server
    const snap = await getDocFromServer(testDocRef);
    if (snap.exists()) {
      report.firestoreReadSuccess = true;
      report.firestoreConnected = true;
      report.connected = true;
      report.message = 'Verified! Round-trip read/write test succeeded on cloud database.';
    } else {
      report.firestoreConnected = true;
      report.connected = true;
      report.message = 'Connected to cloud server, but test record returned empty.';
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('the client is offline')) {
      report.message = 'Client is offline. Please check your network connection.';
    } else if (msg.includes('permission-denied') || msg.includes('Missing or insufficient permissions')) {
      report.firestoreConnected = true;
      report.connected = true;
      report.message = 'Connected to cloud server, security rules are actively enforced.';
    } else {
      report.message = 'Cloud database connection test encountered an issue.';
    }
  }

  return report;
}

// Custom typed error to distinguish profile initialization failures from auth failures
export class ProfileInitializationError extends Error {
  public readonly code = 'profile/initialization-failed' as const;
  public readonly phase: 'public_profile' | 'private_account' | 'username_reservation' | 'unknown';
  public readonly authSucceeded: boolean;

  constructor(
    phase: 'public_profile' | 'private_account' | 'username_reservation' | 'unknown' = 'unknown',
    authSucceeded: boolean = true
  ) {
    super("We couldn't complete your account setup. Please try again.");
    this.name = 'ProfileInitializationError';
    this.phase = phase;
    this.authSucceeded = authSucceeded;
  }
}

export function isProfileInitializationError(err: unknown): err is ProfileInitializationError {
  return (
    err instanceof ProfileInitializationError ||
    (typeof err === 'object' &&
      err !== null &&
      (err as any).code === 'profile/initialization-failed')
  );
}

// Custom typed error to block resurrection of administratively or voluntarily deleted accounts (SEC-11 / SEC-19)
export class AccountDeletedError extends Error {
  public readonly code: 'account/deleted-by-admin' | 'account/deleted-by-user' | 'account/deletion-pending';
  public readonly lifecycleState: 'deleted_by_admin' | 'deleted_by_user' | 'deletion_pending';

  constructor(state: 'deleted_by_admin' | 'deleted_by_user' | 'deletion_pending') {
    super(
      state === 'deleted_by_admin'
        ? 'This account has been permanently removed by an administrator and can no longer be accessed.'
        : state === 'deletion_pending'
          ? 'Your account deletion was interrupted before finishing. Please complete deletion or contact support.'
          : 'This account has been deleted and can no longer be accessed.'
    );
    this.name = 'AccountDeletedError';
    this.lifecycleState = state;
    this.code =
      state === 'deleted_by_admin'
        ? 'account/deleted-by-admin'
        : state === 'deletion_pending'
          ? 'account/deletion-pending'
          : 'account/deleted-by-user';
  }
}

export function isAccountDeletedError(err: unknown): err is AccountDeletedError {
  const code = typeof (err as any)?.code === 'string' ? (err as any).code : '';
  return (
    err instanceof AccountDeletedError ||
    code === 'account/deleted-by-admin' ||
    code === 'account/deleted-by-user' ||
    code === 'account/deletion-pending'
  );
}

/**
 * Recursively removes `undefined` fields from plain objects and arrays before Firestore writes.
 * Preserves `null`, primitives, `Date`, and Firestore sentinel objects (e.g. serverTimestamp(), deleteField()).
 */
export function sanitizeFirestoreData<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => sanitizeFirestoreData(item)) as unknown as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    // Preserve Firestore FieldValue / Timestamp / GeoPoint class instances
    return value;
  }
  const cleaned: Record<string, any> = {};
  for (const [k, v] of Object.entries(value as Record<string, any>)) {
    if (v !== undefined) {
      cleaned[k] = sanitizeFirestoreData(v);
    }
  }
  return cleaned as T;
}

/**
 * Logs technical error metadata for debugging without exposing passwords, tokens,
 * raw email addresses, or user document paths.
 */
export function logAuthErrorSafely(context: string, err: unknown): void {
  const code = typeof (err as any)?.code === 'string' ? (err as any).code : 'unknown';
  const name = typeof (err as any)?.name === 'string' ? (err as any).name : 'Error';
  const phase = typeof (err as any)?.phase === 'string' ? (err as any).phase : undefined;
  console.error(`[Auth/${context}]`, {
    code,
    name,
    ...(phase ? { phase } : {})
  });
}

// Authentication Service Functions
export function mapFirebaseAuthError(err: unknown, lang: 'en' | 'ar' = 'en'): string {
  const code = typeof (err as any)?.code === 'string' ? (err as any).code : '';
  const isAr = lang === 'ar';

  if (isProfileInitializationError(err) || code === 'profile/initialization-failed') {
    return isAr
      ? 'ما قدرنا نكمل تسجيل حسابك. حاول مرة ثانية.'
      : "We couldn't complete your account setup. Please try again.";
  }

  if (code === 'account/deleted-by-admin') {
    return isAr
      ? 'تم حذف هذا الحساب نهائياً من قِبل الإدارة ولا يمكن الوصول إليه مجدداً.'
      : 'This account has been permanently removed by an administrator and can no longer be accessed.';
  }

  if (code === 'account/deleted-by-user') {
    return isAr
      ? 'تم حذف هذا الحساب ولا يمكن إعادة تنشيطه.'
      : 'This account has been deleted and can no longer be accessed.';
  }

  if (code === 'account/deletion-pending') {
    return isAr
      ? 'عملية حذف حسابك لم تكتمل سابقاً. يرجى إعادة محاولة حذف الحساب من الإعدادات أو التواصل مع الدعم.'
      : 'Your previous account deletion did not finish. Please retry deletion or contact support.';
  }

  switch (code) {
    case 'auth/invalid-email':
      return isAr ? 'البريد الإلكتروني غير صالح.' : 'Invalid email address format.';
    case 'auth/user-not-found':
    case 'auth/wrong-password':
    case 'auth/invalid-credential':
      return isAr ? 'البريد الإلكتروني أو كلمة المرور غير صحيحة.' : 'Invalid email or password. Please try again.';
    case 'auth/email-already-in-use':
      return isAr
        ? 'تعذر إنشاء الحساب بهذا البريد الإلكتروني. يرجى تسجيل الدخول إذا كان لديك حساب بالفعل.'
        : 'Unable to register with this email. If you already have an account, please sign in instead.';
    case 'auth/weak-password':
      return isAr
        ? 'كلمة المرور ضعيفة جداً. يجب أن تتكون من 8 أحرف على الأقل وتتضمن حرفاً ورقماً.'
        : 'Password is too weak. Must be at least 8 characters with at least one letter and one number.';
    case 'auth/too-many-requests':
      return isAr ? 'تم حظر الطلبات مؤقتاً لكثرة المحاولات. يرجى الانتظار بضع دقائق والمحاولة مجدداً.' : 'Too many failed attempts. Please wait a few minutes before trying again.';
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return isAr ? 'تم إغلاق نافذة تسجيل الدخول قبل إتمام العملية.' : 'Sign-in window was closed before completion.';
    case 'auth/popup-blocked':
      return isAr ? 'تم حظر النافذة المنبثقة من قِبل المتصفح. يرجى السماح بالنوافذ المنبثقة.' : 'The sign-in popup was blocked by your browser. Please allow popups.';
    case 'auth/network-request-failed':
      return isAr ? 'تعذر الاتصال بالشبكة. يرجى التحقق من اتصال الإنترنت.' : 'Network connection failed. Please check your internet connection.';
    case 'auth/user-disabled':
      return isAr ? 'تم تعطيل هذا الحساب من قِبل الإدارة.' : 'This account has been disabled.';
    case 'auth/requires-recent-login':
      return isAr ? 'تتطلب هذه العملية الحساسة إعادة تسجيل الدخول لتأكيد الهوية.' : 'This sensitive operation requires recent login. Please sign in again to verify your identity.';
    case 'auth/expired-action-code':
      return isAr ? 'انتهت صلاحية الرابط. يرجى طلب رابط جديد.' : 'The reset link has expired. Please request a new one.';
    case 'auth/invalid-action-code':
      return isAr ? 'الرابط غير صالح أو تم استخدامه بالفعل.' : 'The reset link is invalid or has already been used.';
    case 'auth/account-exists-with-different-credential':
      return isAr ? 'يوجد حساب مسجل بالفعل ببيانات اعتماد مختلفة لهذا البريد.' : 'An account already exists with the same email using a different sign-in method.';
    case 'auth/operation-not-allowed':
      return isAr ? 'طريقة تسجيل الدخول هذه غير مفعلة حالياً.' : 'This sign-in method is currently unavailable.';
    case 'permission-denied':
    case 'unavailable':
    case 'deadline-exceeded':
    case 'failed-precondition':
    case 'invalid-argument':
    case 'aborted':
    case 'resource-exhausted':
    case 'internal':
      return isAr
        ? 'ما قدرنا نكمل تسجيل حسابك. حاول مرة ثانية.'
        : "We couldn't complete your account setup. Please try again.";
    default:
      return isAr
        ? 'حدث خطأ في المصادقة. يرجى المحاولة مرة أخرى.'
        : 'An authentication error occurred. Please try again.';
  }
}

export async function loginWithEmailPassword(email: string, pass: string): Promise<FirebaseUser> {
  if (!authInstance) throw new Error('Firebase Auth is not configured.');
  const cred = await signInWithEmailAndPassword(authInstance, email.trim(), pass);
  return cred.user;
}

export async function registerWithEmailPassword(email: string, pass: string, displayName: string): Promise<FirebaseUser> {
  if (!authInstance) throw new Error('Firebase Auth is not configured.');
  const cleanEmail = email.trim();
  const cleanName = displayName.trim();
  const policyCheck = validateNewPasswordPolicy(pass);
  if (!policyCheck.valid) {
    const err = new Error(policyCheck.errorEn || 'Password does not meet security requirements.');
    (err as any).code = 'auth/weak-password';
    throw err;
  }
  const cred = await createUserWithEmailAndPassword(authInstance, cleanEmail, pass);
  if (cred.user && cleanName) {
    try {
      await updateProfile(cred.user, { displayName: cleanName });
    } catch (profileSyncErr) {
      // Non-fatal: Firestore profile initialization still persists the chosen displayName
      logAuthErrorSafely('register_update_display_name', profileSyncErr);
    }
  }
  return cred.user;
}

let activeGoogleSignInPromise: Promise<FirebaseUser> | null = null;

export async function loginWithGoogle(): Promise<FirebaseUser> {
  if (!authInstance) throw new Error('Firebase Auth is not configured.');

  if (activeGoogleSignInPromise) {
    return activeGoogleSignInPromise;
  }

  activeGoogleSignInPromise = (async () => {
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      const cred = await signInWithPopup(authInstance, provider);
      return cred.user;
    } finally {
      setTimeout(() => {
        activeGoogleSignInPromise = null;
      }, 400);
    }
  })();

  return activeGoogleSignInPromise;
}

export async function logoutUser(): Promise<void> {
  if (!authInstance) return;
  await signOut(authInstance);
}

export function subscribeToAuthState(callback: (user: FirebaseUser | null) => void): () => void {
  if (!authInstance) {
    callback(null);
    return () => {};
  }
  return onAuthStateChanged(authInstance, callback);
}

/**
 * Resolves a validated, trusted application base URL for ActionCodeSettings redirect.
 * Prevents untrusted or spoofed origins from being passed into Firebase Auth action links.
 */
export function getAppBaseUrl(): string {
  const candidate = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : undefined;
  return getTrustedActionCodeBaseUrl(candidate);
}

/**
 * Sends a password reset email using Firebase Auth.
 * Configures ActionCodeSettings so the link directs users back to the La3ib application.
 * Falls back gracefully if the redirect domain is not whitelisted, and suppresses account enumeration leaks.
 */
export async function sendPasswordReset(email: string): Promise<void> {
  if (!authInstance) throw new Error('Firebase Auth is not configured.');
  const trimmedEmail = email.trim();
  if (!trimmedEmail || !trimmedEmail.includes('@')) {
    throw new Error('Please enter a valid email address.');
  }

  const actionCodeSettings: ActionCodeSettings = {
    url: `${getAppBaseUrl()}/`,
    handleCodeInApp: false,
  };

  try {
    await sendPasswordResetEmail(authInstance, trimmedEmail, actionCodeSettings);
  } catch (err: any) {
    const code = err?.code || '';
    // Prevent email enumeration: act as success if user does not exist
    if (code === 'auth/user-not-found') {
      return;
    }
    // If continue URL domain is not yet whitelisted in Firebase Console, fallback to standard email
    if (code === 'auth/unauthorized-continue-uri') {
      try {
        await sendPasswordResetEmail(authInstance, trimmedEmail);
        return;
      } catch (fallbackErr: any) {
        if (fallbackErr?.code === 'auth/user-not-found') return;
        throw fallbackErr;
      }
    }
    if (code === 'auth/invalid-email') {
      throw new Error('Please enter a valid email address.');
    }
    if (code === 'auth/too-many-requests') {
      throw new Error('Too many password reset requests. Please wait a few minutes.');
    }
    if (code === 'auth/network-request-failed') {
      throw new Error('Network error. Please check your internet connection.');
    }
    throw err;
  }
}

/**
 * Verifies the password reset action code with Firebase Auth.
 * Returns the associated email address if the code is valid.
 * Throws specific errors if the code is expired or invalid.
 */
export async function verifyResetCode(code: string): Promise<string> {
  if (!authInstance) throw new Error('Firebase Auth is not configured.');
  const trimmedCode = code.trim();
  if (!trimmedCode) {
    throw new Error('Password reset code is missing or empty.');
  }

  try {
    const email = await verifyPasswordResetCode(authInstance, trimmedCode);
    return email;
  } catch (err: any) {
    const errorCode = err?.code || '';
    if (errorCode === 'auth/expired-action-code') {
      throw new Error('The password reset link has expired. Please request a new one.');
    }
    // Suppress account existence / disabled status enumeration on reset links
    if (
      errorCode === 'auth/invalid-action-code' ||
      errorCode === 'auth/user-disabled' ||
      errorCode === 'auth/user-not-found'
    ) {
      throw new Error('This password reset link is invalid or has already been used. Please request a new one.');
    }
    throw err;
  }
}

/**
 * Completes the password reset process by applying the new password with the action code.
 * Enforces stronger password policy (8+ chars with letter & number) for new passwords.
 */
export async function confirmResetPassword(code: string, newPassword: string): Promise<void> {
  if (!authInstance) throw new Error('Firebase Auth is not configured.');
  const trimmedCode = code.trim();
  if (!trimmedCode) {
    throw new Error('Password reset code is missing or empty.');
  }
  const policyCheck = validateNewPasswordPolicy(newPassword);
  if (!policyCheck.valid) {
    throw new Error(policyCheck.errorEn || 'Password must be at least 8 characters and include a letter and number.');
  }

  try {
    await confirmPasswordReset(authInstance, trimmedCode, newPassword);
  } catch (err: any) {
    const errorCode = err?.code || '';
    if (errorCode === 'auth/expired-action-code') {
      throw new Error('The password reset link has expired. Please request a new one.');
    }
    if (errorCode === 'auth/invalid-action-code') {
      throw new Error('This password reset link is invalid or has already been used. Please request a new one.');
    }
    if (errorCode === 'auth/weak-password') {
      throw new Error('Password is too weak. Must be at least 8 characters with a letter and a number.');
    }
    throw err;
  }
}

/**
 * Parses action code parameters (mode, oobCode, apiKey) from search or hash queries.
 */
export interface AuthActionParams {
  mode: string | null;
  oobCode: string | null;
  apiKey: string | null;
}

export function extractAuthActionParams(
  urlSearch?: string,
  urlHash?: string
): AuthActionParams {
  const search = urlSearch !== undefined ? urlSearch : (typeof window !== 'undefined' ? window.location.search : '');
  const hash = urlHash !== undefined ? urlHash : (typeof window !== 'undefined' ? window.location.hash : '');

  const searchParams = new URLSearchParams(search);
  let mode = searchParams.get('mode');
  let oobCode = searchParams.get('oobCode');
  let apiKey = searchParams.get('apiKey');

  if (!mode || !oobCode) {
    if (hash) {
      const qIndex = hash.indexOf('?');
      const hashQuery = qIndex !== -1 ? hash.substring(qIndex) : (hash.startsWith('#') ? hash.substring(1) : hash);
      const hashParams = new URLSearchParams(hashQuery);
      if (!mode) mode = hashParams.get('mode');
      if (!oobCode) oobCode = hashParams.get('oobCode');
      if (!apiKey) apiKey = hashParams.get('apiKey');
    }
  }

  return { mode, oobCode, apiKey };
}

/**
 * Removes auth action parameters from window URL to prevent re-submitting an already used oobCode upon page refresh.
 */
export function clearAuthActionParams(): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('mode');
    url.searchParams.delete('oobCode');
    url.searchParams.delete('apiKey');
    url.searchParams.delete('lang');
    if (url.hash && url.hash.includes('oobCode')) {
      url.hash = '';
    }
    const newRelative = url.pathname + (url.search ? url.search : '') + (url.hash ? url.hash : '');
    const title = typeof document !== 'undefined' ? document.title : '';
    window.history.replaceState({}, title, newRelative);
  } catch (e) {
    // Ignore in non-standard environments
  }
}


/**
 * Re-authenticates the current user before sensitive operations like account deletion.
 * Supports email/password or Google Auth.
 */
export async function reauthenticateCurrentUser(password?: string): Promise<void> {
  if (!authInstance?.currentUser) throw new Error('No authenticated user found.');
  const user = authInstance.currentUser;
  const isGoogle = user.providerData.some(p => p.providerId === 'google.com');

  if (isGoogle) {
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    await reauthenticateWithPopup(user, provider);
  } else if (password && user.email) {
    const cred = EmailAuthProvider.credential(user.email, password);
    await reauthenticateWithCredential(user, cred);
  } else {
    throw new Error('Password or provider credentials are required to re-authenticate.');
  }
}

/**
 * Fetches `/accountLifecycle/{uid}` to verify whether an account is active, deletion_pending,
 * deleted_by_user, or deleted_by_admin.
 */
export async function fetchAccountLifecycleRecord(uid: string): Promise<AccountLifecycleRecord | null> {
  if (!dbInstance || !uid) return null;
  try {
    const snap = await getDoc(doc(dbInstance, 'accountLifecycle', uid));
    if (!snap.exists()) return null;
    return snap.data() as AccountLifecycleRecord;
  } catch {
    return null;
  }
}

/**
 * Deletes the currently authenticated user account with idempotent lifecycle tracking (SEC-11 / SEC-19).
 * 1. Mandatory fresh re-authentication.
 * 2. SEC-01 moderation restriction check (banned/suspended/hosting-restricted users cannot self-delete).
 * 3. Writes `/accountLifecycle/{uid}` = `deletion_pending` BEFORE destructive cleanup so interrupted
 *    deletions cannot silently resurrect an account and can be safely retried.
 * 4. Verifies ownership of `/usernames/{norm}` BEFORE deleting it.
 * 5. Atomically deletes `/users/{uid}` and `/users/{uid}/private/account` (preserving `/userModeration`,
 *    `/moderationLogs`, and historical game data).
 * 6. Cleans up reciprocal social links & user subcollections.
 * 7. Marks `/accountLifecycle/{uid}` = `deleted_by_user` and deletes the Firebase Auth user.
 */
export async function deleteCurrentUserAccount(reauthPassword?: string): Promise<void> {
  if (!authInstance || !dbInstance) throw new Error('Firebase is not initialized.');
  const user = authInstance.currentUser;
  if (!user || !user.uid) {
    throw new Error('User must be signed in to delete their account.');
  }

  const uid = user.uid;
  const isGoogle = user.providerData.some((p) => p.providerId === 'google.com');

  // 1. Mandatory re-authentication before deleting any Firestore data
  if (isGoogle) {
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await reauthenticateWithPopup(user, provider);
    } catch (googleErr) {
      logAuthErrorSafely('account_delete_google_reauth', googleErr);
      throw googleErr;
    }
  } else if (reauthPassword && user.email) {
    try {
      const cred = EmailAuthProvider.credential(user.email, reauthPassword);
      await reauthenticateWithCredential(user, cred);
    } catch (reauthErr) {
      logAuthErrorSafely('account_delete_password_reauth', reauthErr);
      throw reauthErr;
    }
  } else {
    throw new Error('Please enter your password to confirm account deletion.');
  }

  // 1b. SEC-01: Verify user has no active ban, suspension, or hosting restriction before account deletion.
  const [modRecordForDelete, userSnapForDelete, existingLifecycle] = await Promise.all([
    fetchUserModerationRecord(uid),
    getDoc(doc(dbInstance, 'users', uid)).catch(() => null),
    fetchAccountLifecycleRecord(uid)
  ]);

  if (existingLifecycle?.state === 'deleted_by_admin') {
    throw new AccountDeletedError('deleted_by_admin');
  }

  const legacyUserDataForDelete = userSnapForDelete && userSnapForDelete.exists() ? userSnapForDelete.data() : null;
  const serverOffsetForDelete = await fetchAuthoritativeServerTimeOffset().catch(() => 0);
  const deleteModStatus = evaluateModerationStatus(
    modRecordForDelete,
    legacyUserDataForDelete,
    Date.now() + serverOffsetForDelete
  );
  if (deleteModStatus.isBanned || deleteModStatus.isHostingRestricted) {
    throw new Error(
      'Account deletion is unavailable while an active moderation restriction or suspension is in effect. Please contact support for assistance.'
    );
  }

  const nowISO = new Date().toISOString();
  const lifecycleRef = doc(dbInstance, 'accountLifecycle', uid);

  // 2. Record `deletion_pending` tombstone BEFORE any destructive cleanup (idempotent on retry)
  if (!existingLifecycle) {
    await setDoc(
      lifecycleRef,
      sanitizeFirestoreData({
        uid,
        state: 'deletion_pending',
        deletionType: 'voluntary',
        authCleanupStatus: 'pending',
        initiatedBy: uid,
        initiatedAt: nowISO,
        cleanupSteps: {
          profileDeleted: false,
          privateDeleted: false,
          usernameReleased: false,
          authHandled: false
        },
        updatedAt: nowISO,
        version: 1
      })
    );
  }

  // 3. Fetch current username and verify strict ownership BEFORE deleting reservation
  const currentUsername: string | null = legacyUserDataForDelete?.username || null;
  let ownedUsernameNorm: string | null = null;
  if (currentUsername) {
    const norm = normalizeUsername(currentUsername);
    if (norm) {
      try {
        const usernameSnap = await getDoc(doc(dbInstance, 'usernames', norm));
        if (usernameSnap.exists() && isUsernameReservationOwnedBy(usernameSnap.data(), uid)) {
          ownedUsernameNorm = norm;
        }
      } catch (err) {
        logAuthErrorSafely('account_delete_username_verify', err);
      }
    }
  }

  // 4. Atomic core cleanup: public profile, private account, profileDetails, and owned username ONLY
  let coreCleanupSucceeded = false;
  try {
    const batch = writeBatch(dbInstance);
    if (userSnapForDelete && userSnapForDelete.exists()) {
      batch.delete(doc(dbInstance, 'users', uid));
    }
    batch.delete(doc(dbInstance, 'users', uid, 'private', 'account'));
    batch.delete(doc(dbInstance, 'users', uid, 'profileDetails', 'details'));
    if (ownedUsernameNorm) {
      batch.delete(doc(dbInstance, 'usernames', ownedUsernameNorm));
    }
    await batch.commit();
    coreCleanupSucceeded = true;
  } catch (cleanupErr) {
    logAuthErrorSafely('account_delete_core_batch', cleanupErr);
    throw new Error(
      'Unable to complete account data removal right now. No partial resurrection will occur—please retry account deletion.'
    );
  }

  // 5. Reciprocal cleanup of external follower/friendship relationships & invites (atomic per target for SEC-03 rules)
  try {
    const followingSnap = await getDocs(collection(dbInstance, 'users', uid, 'following'));
    for (const d of followingSnap.docs) {
      const targetUserId = d.id;
      try {
        const targetUserRef = doc(dbInstance, 'users', targetUserId);
        const tSnap = await getDoc(targetUserRef);
        const targetBatch = writeBatch(dbInstance);
        targetBatch.delete(doc(dbInstance, 'users', targetUserId, 'followers', uid));
        if (tSnap.exists()) {
          const curCount = Math.max(0, typeof tSnap.data().followerCount === 'number' ? tSnap.data().followerCount : 1);
          targetBatch.update(targetUserRef, {
            followerCount: Math.max(0, curCount - 1),
            updatedAt: new Date().toISOString()
          });
        }
        await targetBatch.commit();
      } catch {}
    }
  } catch {}

  try {
    const friendsSnap = await getDocs(collection(dbInstance, 'users', uid, 'friends'));
    for (const d of friendsSnap.docs) {
      const friendUserId = d.id;
      try {
        const otherUserRef = doc(dbInstance, 'users', friendUserId);
        const oSnap = await getDoc(otherUserRef);
        const friendBatch = writeBatch(dbInstance);
        friendBatch.delete(doc(dbInstance, 'users', friendUserId, 'friends', uid));
        if (oSnap.exists()) {
          const curCount = Math.max(0, typeof oSnap.data().friendCount === 'number' ? oSnap.data().friendCount : 1);
          friendBatch.update(otherUserRef, {
            friendCount: Math.max(0, curCount - 1),
            updatedAt: new Date().toISOString()
          });
        }
        await friendBatch.commit();
      } catch {}
    }
  } catch {}

  try {
    const outgoingReqsSnap = await getDocs(
      query(collectionGroup(dbInstance, 'friendRequests'), where('requesterId', '==', uid))
    );
    for (const d of outgoingReqsSnap.docs) {
      try {
        await deleteDoc(d.ref);
      } catch {}
    }
  } catch {}

  try {
    const pendingInvitesSnap = await getDocs(
      query(collectionGroup(dbInstance, 'invites'), where('inviteeId', '==', uid), where('status', '==', 'pending'))
    );
    for (const d of pendingInvitesSnap.docs) {
      try {
        await updateDoc(d.ref, { status: 'declined', respondedAt: new Date().toISOString() });
      } catch {}
    }
  } catch {}

  try {
    const outgoingInvitesSnap = await getDocs(
      query(collectionGroup(dbInstance, 'invites'), where('inviterId', '==', uid), where('status', '==', 'pending'))
    );
    for (const d of outgoingInvitesSnap.docs) {
      try {
        await updateDoc(d.ref, { status: 'cancelled', respondedAt: new Date().toISOString() });
      } catch {}
    }
  } catch {}

  // 6. Clean up user subcollections
  const subcollections = ['notifications', 'friendRequests', 'blocked', 'following', 'followers', 'friends'];
  for (const sub of subcollections) {
    try {
      const colRef = collection(dbInstance, 'users', uid, sub);
      const snap = await getDocs(colRef);
      if (!snap.empty) {
        const subBatch = writeBatch(dbInstance);
        snap.docs.forEach((d) => subBatch.delete(d.ref));
        await subBatch.commit();
      }
    } catch {}
  }

  // 7. Mark lifecycle record as deleted_by_user before deleting Firebase Auth user
  // (Once deleteUser succeeds, the client no longer holds Auth credentials to update Firestore.)
  try {
    await updateDoc(
      lifecycleRef,
      sanitizeFirestoreData({
        state: 'deleted_by_user',
        authCleanupStatus: 'pending',
        cleanupSteps: {
          profileDeleted: coreCleanupSucceeded,
          privateDeleted: coreCleanupSucceeded,
          usernameReleased: true,
          authHandled: false
        },
        completedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        version: 2
      })
    );
  } catch (lifecycleUpdateErr) {
    logAuthErrorSafely('account_delete_lifecycle_finalize', lifecycleUpdateErr);
  }

  // 8. Delete Firebase Auth user (final authoritative step)
  try {
    await deleteUser(user);
  } catch (authErr: any) {
    logAuthErrorSafely('account_delete_auth_user', authErr);
    throw authErr;
  }
}

/**
 * Retries completion of an interrupted voluntary account deletion (`deletion_pending`).
 */
export async function retryIncompleteAccountDeletion(reauthPassword?: string): Promise<void> {
  return deleteCurrentUserAccount(reauthPassword);
}

/**
 * Sends an email verification link to the current user.
 * Architecture-ready (email verification is optional for La3ib).
 */
export async function sendVerificationEmailToCurrentUser(): Promise<void> {
  if (!authInstance?.currentUser) throw new Error('User must be signed in.');
  await sendEmailVerification(authInstance.currentUser);
}

// =====================================================================
// USERNAME UNIQUENESS & RESERVATION (Collection: usernames/{normalized})
// =====================================================================

export function normalizeUsername(raw: string): string {
  return normalizeUsernameCanonical(raw);
}

export function validateUsername(username: string): { valid: boolean; error?: string } {
  const res = validateUsernameFormat(username);
  return { valid: res.valid, error: res.errorEn };
}

export async function checkUsernameAvailability(username: string, currentUid?: string): Promise<{ available: boolean; error?: string }> {
  if (!dbInstance) return { available: false, error: 'Database not initialized.' };
  const validation = validateUsernameFormat(username);
  if (!validation.valid) return { available: false, error: validation.errorEn };

  const norm = validation.normalized;
  try {
    const snap = await getDoc(doc(dbInstance, 'usernames', norm));
    if (!snap.exists()) {
      return { available: true };
    }
    const data = snap.data();
    if (currentUid && data.uid === currentUid) {
      return { available: true };
    }
    return { available: false, error: 'Username is already taken.' };
  } catch (err: any) {
    logAuthErrorSafely('username_availability_check', err);
    return { available: false, error: 'Could not verify username availability.' };
  }
}

/**
 * Atomically reserves or swaps a username reservation AND updates `/users/{uid}`
 * in a single Firestore transaction (SEC-17).
 * - Prevents concurrent claims of the same normalized handle.
 * - Verifies ownership before releasing the old reservation.
 * - Supports optional atomic merging of extra public profile updates in the same transaction.
 */
export async function reserveOrUpdateUsername(
  uid: string,
  newUsername: string,
  oldUsername?: string,
  extraProfileUpdates?: Record<string, any>
): Promise<{ success: boolean; normalized: string; displayUsername: string }> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  const db = dbInstance;
  const validation = validateUsernameFormat(newUsername);
  if (!validation.valid) {
    throw new Error(validation.errorEn || 'Invalid username format.');
  }

  const displayUsername = validation.displayUsername;
  const newNorm = validation.normalized;
  const oldNorm = oldUsername ? normalizeUsername(oldUsername) : null;

  const newUsernameRef = doc(db, 'usernames', newNorm);
  const oldUsernameRef = oldNorm && oldNorm !== newNorm ? doc(db, 'usernames', oldNorm) : null;
  const userDocRef = doc(db, 'users', uid);
  const nowISO = new Date().toISOString();

  await runTransaction(db, async (tx) => {
    const [newSnap, userSnap] = await Promise.all([
      tx.get(newUsernameRef),
      tx.get(userDocRef)
    ]);

    const currentProfileUsername = userSnap.exists() ? userSnap.data()?.username : oldUsername;
    const derivedOldNorm = currentProfileUsername ? normalizeUsername(currentProfileUsername) : oldNorm;
    const effectiveOldRef =
      derivedOldNorm && derivedOldNorm !== newNorm
        ? doc(db, 'usernames', derivedOldNorm)
        : oldUsernameRef;

    const oldSnap = effectiveOldRef ? await tx.get(effectiveOldRef) : null;

    if (newSnap.exists()) {
      const data = newSnap.data();
      if (data.uid !== uid) {
        throw new Error(`Username "@${displayUsername}" is already taken by another athlete.`);
      }
      // Same owner: update display casing/updatedAt only (uid remains immutable)
      tx.set(
        newUsernameRef,
        sanitizeFirestoreData({
          uid,
          username: displayUsername,
          normalized: newNorm,
          createdAt: data.createdAt || nowISO,
          updatedAt: nowISO
        })
      );
    } else {
      tx.set(
        newUsernameRef,
        sanitizeFirestoreData({
          uid,
          username: displayUsername,
          normalized: newNorm,
          createdAt: nowISO,
          updatedAt: nowISO
        })
      );
    }

    if (effectiveOldRef && oldSnap && oldSnap.exists() && isUsernameReservationOwnedBy(oldSnap.data(), uid)) {
      tx.delete(effectiveOldRef);
    }

    const profilePatch = sanitizeFirestoreData({
      ...(extraProfileUpdates || {}),
      username: displayUsername,
      updatedAt: nowISO
    });

    if (userSnap.exists()) {
      tx.update(userDocRef, profilePatch);
    }
  });

  return { success: true, normalized: newNorm, displayUsername };
}

// User Document Operations in Firestore
export async function getUserProfileFromFirestore(uid: string): Promise<UserProfile | null> {
  if (!dbInstance) return null;
  try {
    const userDocRef = doc(dbInstance, 'users', uid);
    const snap = await getDoc(userDocRef);
    if (snap.exists()) {
      return mapDocToPublicProfile(snap.id, snap.data());
    }
    return null;
  } catch (err) {
    console.error(`Failed to fetch user profile for ${uid}:`, err);
    return null;
  }
}

export async function getPrivateAccountData(uid: string): Promise<PrivateAccountData | null> {
  if (!dbInstance) return null;
  try {
    const privateDocRef = doc(dbInstance, 'users', uid, 'private', 'account');
    const snap = await getDoc(privateDocRef);
    if (snap.exists()) {
      return snap.data() as PrivateAccountData;
    }
    return null;
  } catch (err) {
    console.error(`Failed to fetch private account data for ${uid}:`, err);
    return null;
  }
}

// Deduplication & pending registration metadata stores to eliminate race conditions
// between explicit registration/sign-in calls and onAuthStateChanged.
const inFlightProfileInitMap = new Map<string, Promise<UserProfile>>();
const pendingRegistrationByEmailMap = new Map<string, Partial<UserProfile>>();

export function setPendingRegistrationProfile(email: string, info: Partial<UserProfile>): void {
  const key = email.trim().toLowerCase();
  if (!key) return;
  pendingRegistrationByEmailMap.set(key, { ...info });
}

export function clearPendingRegistrationProfile(email?: string | null): void {
  if (!email) return;
  pendingRegistrationByEmailMap.delete(email.trim().toLowerCase());
}

export function _resetProfileInitStateForTests(): void {
  inFlightProfileInitMap.clear();
  pendingRegistrationByEmailMap.clear();
}

function buildSanitizedUsernameBase(raw: string, uid: string): string {
  const base = raw
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 15);
  if (base.length >= 3) return base;
  const uidChunk = uid.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6) || 'kw01';
  return `player_${uidChunk}`.slice(0, 25);
}

function resolveValidPhotoURL(rawPhotoURL: unknown): string | null {
  if (typeof rawPhotoURL !== 'string') return null;
  const trimmed = rawPhotoURL.trim();
  if (!trimmed) return null;
  return isSafeProfileImageUrl(trimmed) ? trimmed : null;
}

function normalizeExistingUserProfile(
  uid: string,
  existingPublicData: UserProfile & { email?: string; phone?: string },
  resolvedEmail: string,
  isUserAdmin: boolean,
  validAuthPhotoURL: string | null,
  privateAccountData?: PrivateAccountData | null,
  profileDetailsData?: UserProfileDetailsData | null
): UserProfile {
  const {
    email: _omitEmail,
    phone: _omitPhone,
    isAdmin: _omitAdmin,
    role: _omitRole,
    ...cleanPublicProfile
  } = existingPublicData as any;
  const existingPhotoURL = resolveValidPhotoURL(cleanPublicProfile.photoURL);
  const existingAvatar = resolveValidPhotoURL(cleanPublicProfile.avatar);
  const resolvedAvatar = existingAvatar || existingPhotoURL || validAuthPhotoURL || DEFAULT_GUEST_AVATAR;
  const resolvedPhotoURL = existingPhotoURL || validAuthPhotoURL;

  const mergedPrivacy = {
    showAge: true,
    showPhone: false,
    allowDirectInvites: true,
    isPrivateProfile: false,
    ...(cleanPublicProfile.privacy && typeof cleanPublicProfile.privacy === 'object'
      ? cleanPublicProfile.privacy
      : {}),
    ...(privateAccountData?.privacy && typeof privateAccountData.privacy === 'object'
      ? privateAccountData.privacy
      : {})
  };

  const resolvedBio =
    typeof profileDetailsData?.bio === 'string' && profileDetailsData.bio.trim()
      ? profileDetailsData.bio
      : typeof cleanPublicProfile.bio === 'string'
        ? cleanPublicProfile.bio
        : '';

  const resolvedFavoriteSports =
    Array.isArray(profileDetailsData?.favoriteSports) && profileDetailsData.favoriteSports.length > 0
      ? profileDetailsData.favoriteSports
      : Array.isArray(cleanPublicProfile.favoriteSports) && cleanPublicProfile.favoriteSports.length > 0
        ? cleanPublicProfile.favoriteSports
        : ['Football', 'Padel'];

  const resolvedSkills =
    profileDetailsData?.skills &&
    typeof profileDetailsData.skills === 'object' &&
    Object.keys(profileDetailsData.skills).length > 0
      ? profileDetailsData.skills
      : cleanPublicProfile.skills && typeof cleanPublicProfile.skills === 'object'
        ? cleanPublicProfile.skills
        : { Football: 'Intermediate', Padel: 'Beginner' };

  const resolvedAge =
    typeof privateAccountData?.age === 'number' && Number.isFinite(privateAccountData.age)
      ? privateAccountData.age
      : typeof cleanPublicProfile.age === 'number' && Number.isFinite(cleanPublicProfile.age)
        ? cleanPublicProfile.age
        : undefined;

  const safeBannerUrl =
    typeof cleanPublicProfile.bannerUrl === 'string' && cleanPublicProfile.bannerUrl.trim()
      ? sanitizeRenderableImageUrl(cleanPublicProfile.bannerUrl, 'banner', '')
      : undefined;

  const normalized: UserProfile = {
    ...cleanPublicProfile,
    id: cleanPublicProfile.id || uid,
    uid: cleanPublicProfile.uid || uid,
    name: (cleanPublicProfile.name || (resolvedEmail ? resolvedEmail.split('@')[0] : 'Athlete')).trim(),
    username: cleanPublicProfile.username || buildSanitizedUsernameBase(resolvedEmail.split('@')[0] || 'athlete', uid),
    avatar: resolvedAvatar,
    ...(safeBannerUrl ? { bannerUrl: safeBannerUrl } : { bannerUrl: undefined }),
    area: cleanPublicProfile.area || 'Kuwait City',
    bio: resolvedBio,
    favoriteSports: resolvedFavoriteSports,
    skills: resolvedSkills,
    ...(resolvedAge !== undefined ? { age: resolvedAge } : {}),
    gamesPlayed: typeof cleanPublicProfile.gamesPlayed === 'number' ? cleanPublicProfile.gamesPlayed : 0,
    gamesHosted: typeof cleanPublicProfile.gamesHosted === 'number' ? cleanPublicProfile.gamesHosted : 0,
    attendanceRate: typeof cleanPublicProfile.attendanceRate === 'number' ? cleanPublicProfile.attendanceRate : 100,
    isOrganizer: Boolean(cleanPublicProfile.isOrganizer),
    canOrganize: cleanPublicProfile.canOrganize !== false,
    privacy: mergedPrivacy,
    isDemoUser: Boolean(cleanPublicProfile.isDemoUser),
    email: resolvedEmail,
    isAdmin: isUserAdmin
  };

  if (resolvedPhotoURL) {
    normalized.photoURL = resolvedPhotoURL;
  } else {
    delete normalized.photoURL;
  }

  return normalized;
}

export async function createOrFetchUserProfile(
  firebaseUser: FirebaseUser,
  initialInfo?: Partial<UserProfile>
): Promise<UserProfile> {
  if (!dbInstance) {
    throw new ProfileInitializationError('unknown', Boolean(firebaseUser?.uid));
  }
  if (!firebaseUser?.uid) {
    throw new ProfileInitializationError('unknown', false);
  }

  const emailKey = (firebaseUser.email || initialInfo?.email || '').trim().toLowerCase();
  const pendingInfo = emailKey ? pendingRegistrationByEmailMap.get(emailKey) : undefined;
  const mergedInitialInfo: Partial<UserProfile> | undefined =
    pendingInfo || initialInfo ? { ...(pendingInfo || {}), ...(initialInfo || {}) } : undefined;

  const existingInFlight = inFlightProfileInitMap.get(firebaseUser.uid);
  if (existingInFlight) {
    return existingInFlight;
  }

  const initPromise = _executeCreateOrFetchUserProfile(firebaseUser, mergedInitialInfo, emailKey).finally(() => {
    inFlightProfileInitMap.delete(firebaseUser.uid);
  });

  inFlightProfileInitMap.set(firebaseUser.uid, initPromise);
  return initPromise;
}

async function _executeCreateOrFetchUserProfile(
  firebaseUser: FirebaseUser,
  initialInfo: Partial<UserProfile> | undefined,
  emailKey: string
): Promise<UserProfile> {
  if (!dbInstance) {
    throw new ProfileInitializationError('unknown', true);
  }

  const uid = firebaseUser.uid;
  const userDocRef = doc(dbInstance, 'users', uid);
  const privateDocRef = doc(dbInstance, 'users', uid, 'private', 'account');
  const nowISO = new Date().toISOString();
  const authEmail = (firebaseUser.email || initialInfo?.email || '').trim();
  const validPhotoURL = resolveValidPhotoURL(firebaseUser.photoURL);

  // 1a-pre. SEC-11 / SEC-19: Check `/accountLifecycle/{uid}` BEFORE any profile creation or recovery.
  // Administratively or voluntarily deleted accounts MUST NEVER silently resurrect a fresh profile.
  const lifecycleRecord = await fetchAccountLifecycleRecord(uid);
  const lifecycleEval = evaluateAccountLifecycle(lifecycleRecord);
  if (lifecycleEval.blocked) {
    if (emailKey) clearPendingRegistrationProfile(emailKey);
    throw new AccountDeletedError(
      lifecycleEval.state === 'deleted_by_admin'
        ? 'deleted_by_admin'
        : lifecycleEval.state === 'deletion_pending'
          ? 'deletion_pending'
          : 'deleted_by_user'
    );
  }

  // 1a. Check if public user document already exists FIRST.
  // Never proceed to overwrite if the existence check itself fails due to a transient error.
  let existingPublicData: (UserProfile & { email?: string }) | null = null;
  let legacyEmailOnPublicDoc: string | null = null;

  try {
    const snap = await getDoc(userDocRef);
    if (snap.exists()) {
      existingPublicData = snap.data() as UserProfile & { email?: string };
      if (existingPublicData.email) {
        legacyEmailOnPublicDoc = existingPublicData.email;
      }
    }
  } catch (readErr) {
    logAuthErrorSafely('profile_read_public', readErr);
    throw new ProfileInitializationError('public_profile', true);
  }

  // 1b. Fetch authoritative moderation record (/userModeration/{uid}) before any profile creation or recovery.
  // Moderation restrictions persist independently of /users/{uid} and cannot be wiped by profile recreation.
  let moderationRecord: UserModerationRecord | null = null;
  try {
    moderationRecord = await fetchUserModerationRecord(uid);
  } catch (modErr) {
    logAuthErrorSafely('profile_read_moderation', modErr);
  }

  // 2. Fetch or initialize private account data (email, phone, canonical age, full privacy settings — SEC-14)
  let resolvedEmail = authEmail || legacyEmailOnPublicDoc || '';
  let privateDocExists = false;
  let privateAccountData: PrivateAccountData | null = null;
  let profileDetailsData: UserProfileDetailsData | null = null;
  const profileDetailsRef = doc(dbInstance, 'users', uid, 'profileDetails', 'details');

  try {
    const privateSnap = await getDoc(privateDocRef);
    if (privateSnap.exists()) {
      privateDocExists = true;
      privateAccountData = privateSnap.data() as PrivateAccountData;
      if (privateAccountData.email) {
        resolvedEmail = privateAccountData.email;
      }
    } else if (resolvedEmail || existingPublicData) {
      const initialAge =
        typeof initialInfo?.age === 'number' && Number.isInteger(initialInfo.age) && initialInfo.age >= 10 && initialInfo.age <= 99
          ? initialInfo.age
          : typeof existingPublicData?.age === 'number' && Number.isInteger(existingPublicData.age) && existingPublicData.age >= 10 && existingPublicData.age <= 99
            ? existingPublicData.age
            : 25;
      const initialPrivacy = {
        showAge: existingPublicData?.privacy?.showAge ?? initialInfo?.privacy?.showAge ?? true,
        showPhone: existingPublicData?.privacy?.showPhone ?? initialInfo?.privacy?.showPhone ?? false,
        allowDirectInvites: existingPublicData?.privacy?.allowDirectInvites ?? initialInfo?.privacy?.allowDirectInvites ?? true,
        isPrivateProfile: existingPublicData?.privacy?.isPrivateProfile ?? initialInfo?.privacy?.isPrivateProfile ?? false
      };
      const privatePayload = sanitizeFirestoreData({
        ...(resolvedEmail ? { email: resolvedEmail } : {}),
        age: initialAge,
        privacy: initialPrivacy,
        uid,
        createdAt: existingPublicData?.createdAt || nowISO,
        updatedAt: nowISO
      });
      await setDoc(privateDocRef, privatePayload, { merge: true });
      privateDocExists = true;
      privateAccountData = privatePayload as PrivateAccountData;
    }
  } catch (privateErr) {
    logAuthErrorSafely('profile_init_private', privateErr);
    // For new or incomplete accounts, private account initialization is required
    if (!existingPublicData) {
      throw new ProfileInitializationError('private_account', true);
    }
  }

  // Also load owner's privacy-gated extended profile details if present
  if (existingPublicData) {
    try {
      const detailsSnap = await getDoc(profileDetailsRef);
      if (detailsSnap.exists()) {
        profileDetailsData = detailsSnap.data() as UserProfileDetailsData;
      }
    } catch {
      // Optional during rollout before migration runs
    }
  }

  // 3. Migration: if a legacy public document had email/phone, remove them from public discovery
  if (legacyEmailOnPublicDoc && resolvedEmail && privateDocExists) {
    try {
      await updateDoc(userDocRef, {
        email: deleteField(),
        phone: deleteField(),
        updatedAt: nowISO
      });
      if (existingPublicData) {
        delete existingPublicData.email;
      }
    } catch (cleanErr) {
      logAuthErrorSafely('profile_legacy_email_cleanup', cleanErr);
    }
  }

  // SEC-06: Determine admin privileges EXCLUSIVELY from authoritative `/admins/{uid}` registry + verified email.
  // NEVER trust hardcoded emails, profile fields, client state, initialInfo, or unverified emails.
  const isUserAdmin = await checkIsAdminInFirestore();

  const effectiveModStatus = evaluateModerationStatus(moderationRecord, existingPublicData, Date.now());

  // If public profile already existed, return normalized existing profile merged with private account, profileDetails & authoritative moderation state
  if (existingPublicData) {
    if (emailKey) clearPendingRegistrationProfile(emailKey);
    const normalized = normalizeExistingUserProfile(
      uid,
      existingPublicData,
      resolvedEmail,
      isUserAdmin,
      validPhotoURL,
      privateAccountData,
      profileDetailsData
    );
    return mergeModerationIntoProfile(normalized, moderationRecord, Date.now());
  }

  // SEC-01: If an actively banned user has no public /users/{uid} document, DO NOT recreate an unrestricted profile.
  // Return a read-only suspended view so the user sees their suspension notice and retains support/sign-out access.
  if (!isUserAdmin && effectiveModStatus.isBanned) {
    if (emailKey) clearPendingRegistrationProfile(emailKey);
    const emailName = resolvedEmail ? resolvedEmail.split('@')[0] : 'athlete';
    return {
      id: uid,
      uid,
      name: (firebaseUser.displayName || emailName || 'Athlete').trim().slice(0, 100),
      username: buildSanitizedUsernameBase(emailName, uid),
      email: resolvedEmail,
      avatar: validPhotoURL || DEFAULT_GUEST_AVATAR,
      area: 'Kuwait City',
      bio: '',
      favoriteSports: ['Football', 'Padel'],
      skills: { Football: 'Intermediate', Padel: 'Beginner' },
      gamesPlayed: 0,
      gamesHosted: 0,
      attendanceRate: 100,
      isOrganizer: false,
      canOrganize: false,
      isAdmin: false,
      isBanned: true,
      isSuspended: effectiveModStatus.isSuspended,
      banReason: effectiveModStatus.banReason || undefined,
      banExpiresAt: effectiveModStatus.banExpiresAt,
      privacy: { showAge: true, showPhone: false, allowDirectInvites: true },
      isDemoUser: false
    };
  }

  // 4. Initialize missing public profile + atomic username reservation in a SINGLE Firestore transaction (SEC-17)
  // Prevents concurrent registration races from overwriting another athlete's `/usernames/{norm}` reservation
  // or overwriting an already-created `/users/{uid}` document from another device/tab.
  const emailName = resolvedEmail ? resolvedEmail.split('@')[0] : 'athlete';
  const candidates = buildUsernameCandidates(initialInfo?.username || emailName, uid, 6);
  const resolvedDisplayName =
    (initialInfo?.name || firebaseUser.displayName || emailName || 'Athlete').trim().slice(0, 100) || 'Athlete';
  const resolvedFavoriteSports: SportType[] =
    Array.isArray(initialInfo?.favoriteSports) && initialInfo.favoriteSports.length > 0
      ? initialInfo.favoriteSports.filter((s): s is SportType => Boolean(s))
      : ['Football', 'Padel'];
  const resolvedSkills =
    initialInfo?.skills && typeof initialInfo.skills === 'object'
      ? sanitizeFirestoreData(initialInfo.skills)
      : {
          Football: 'Intermediate' as SkillLevel,
          Padel: 'Beginner' as SkillLevel
        };
  const resolvedAge =
    typeof initialInfo?.age === 'number' && Number.isInteger(initialInfo.age) && initialInfo.age >= 10 && initialInfo.age <= 99
      ? initialInfo.age
      : 25;
  const resolvedBio =
    typeof initialInfo?.bio === 'string' && initialInfo.bio.trim()
      ? initialInfo.bio.trim().slice(0, 300)
      : 'Sports lover on La3ib Kuwait.';
  const resolvedShowAge = initialInfo?.privacy?.showAge ?? true;
  const resolvedAllowDirectInvites = initialInfo?.privacy?.allowDirectInvites ?? true;
  const resolvedIsPrivateProfile = Boolean(initialInfo?.privacy?.isPrivateProfile);

  let finalProfileToReturn: UserProfile | null = null;

  try {
    let lastTxErr: unknown = null;
    for (const candidateUsername of candidates) {
      const candidateNorm = normalizeUsername(candidateUsername);
      const usernameDocRef = doc(dbInstance, 'usernames', candidateNorm);

      try {
        const txResult = await runTransaction(dbInstance, async (tx) => {
          const [existingUserSnap, existingUsernameSnap] = await Promise.all([
            tx.get(userDocRef),
            tx.get(usernameDocRef)
          ]);

          // Cross-device race safety: if another tab/device already created the profile, return it without overwriting!
          if (existingUserSnap.exists()) {
            return {
              status: 'already_exists' as const,
              data: existingUserSnap.data() as UserProfile & { email?: string }
            };
          }

          if (existingUsernameSnap.exists() && existingUsernameSnap.data()?.uid !== uid) {
            return { status: 'taken' as const };
          }

          const assignedUsername =
            existingUsernameSnap.exists() && existingUsernameSnap.data()?.uid === uid
              ? existingUsernameSnap.data()?.username || candidateUsername
              : candidateUsername;

          // SEC-14: Public /users/{uid} strictly omits email, phone, isAdmin, role, moderation metadata,
          // hidden age, and private-profile extended details.
          const rawPublicProfile: Record<string, any> = {
            id: uid,
            uid,
            name: resolvedDisplayName,
            nameAr: typeof initialInfo?.nameAr === 'string' ? initialInfo.nameAr.trim().slice(0, 100) : '',
            username: assignedUsername,
            avatar: validPhotoURL || DEFAULT_GUEST_AVATAR,
            ...(validPhotoURL ? { photoURL: validPhotoURL } : {}),
            area: initialInfo?.area || 'Kuwait City',
            ...(resolvedIsPrivateProfile
              ? {}
              : {
                  bio: resolvedBio,
                  favoriteSports: resolvedFavoriteSports,
                  skills: resolvedSkills
                }),
            gamesPlayed: 0,
            gamesHosted: 0,
            followerCount: 0,
            followingCount: 0,
            friendCount: 0,
            attendanceRate: 100,
            isOrganizer: false,
            ...(resolvedShowAge && !resolvedIsPrivateProfile ? { age: resolvedAge } : {}),
            privacy: {
              showAge: resolvedShowAge,
              allowDirectInvites: resolvedAllowDirectInvites,
              isPrivateProfile: resolvedIsPrivateProfile
            },
            isDemoUser: false,
            createdAt: nowISO,
            updatedAt: nowISO
          };

          const sanitizedPublicProfile = sanitizeFirestoreData(rawPublicProfile);

          tx.set(
            usernameDocRef,
            sanitizeFirestoreData({
              uid,
              username: assignedUsername,
              normalized: candidateNorm,
              createdAt: existingUsernameSnap.exists() ? existingUsernameSnap.data()?.createdAt || nowISO : nowISO,
              updatedAt: nowISO
            })
          );
          tx.set(userDocRef, sanitizedPublicProfile);

          return {
            status: 'created' as const,
            profile: {
              ...sanitizedPublicProfile,
              bio: resolvedBio,
              favoriteSports: resolvedFavoriteSports,
              skills: resolvedSkills,
              age: resolvedAge,
              privacy: {
                showAge: resolvedShowAge,
                showPhone: false,
                allowDirectInvites: resolvedAllowDirectInvites,
                isPrivateProfile: resolvedIsPrivateProfile
              },
              canOrganize: isUserAdmin ? true : effectiveModStatus.canOrganize,
              isAdmin: isUserAdmin,
              email: resolvedEmail
            } as UserProfile
          };
        });

        if (txResult.status === 'already_exists') {
          const normalized = normalizeExistingUserProfile(
            uid,
            txResult.data,
            resolvedEmail,
            isUserAdmin,
            validPhotoURL,
            privateAccountData,
            profileDetailsData
          );
          finalProfileToReturn = mergeModerationIntoProfile(normalized, moderationRecord, Date.now());
          break;
        }
        if (txResult.status === 'created') {
          finalProfileToReturn = mergeModerationIntoProfile(txResult.profile, moderationRecord, Date.now());
          break;
        }
        // status === 'taken' -> try next candidate
      } catch (candidateErr) {
        lastTxErr = candidateErr;
        // Only retry the next username candidate on transaction contention; rethrow all other errors immediately
        const code = String((candidateErr as any)?.code || '').toLowerCase();
        const isContention = code.includes('aborted') || code.includes('already-exists');
        if (!isContention) {
          throw candidateErr;
        }
      }
    }

    if (!finalProfileToReturn) {
      if (lastTxErr) logAuthErrorSafely('profile_init_tx_exhausted', lastTxErr);
      throw new ProfileInitializationError('username_reservation', true);
    }

    // Ensure private account data and profileDetails exist
    await setDoc(
      privateDocRef,
      sanitizeFirestoreData({
        ...(resolvedEmail ? { email: resolvedEmail } : {}),
        age: resolvedAge,
        privacy: {
          showAge: resolvedShowAge,
          showPhone: false,
          allowDirectInvites: resolvedAllowDirectInvites,
          isPrivateProfile: resolvedIsPrivateProfile
        },
        uid,
        createdAt: nowISO,
        updatedAt: nowISO
      }),
      { merge: true }
    );

    try {
      await setDoc(
        profileDetailsRef,
        sanitizeFirestoreData({
          uid,
          bio: resolvedBio,
          favoriteSports: resolvedFavoriteSports,
          skills: resolvedSkills,
          updatedAt: nowISO
        }),
        { merge: true }
      );
    } catch (detailsErr) {
      logAuthErrorSafely('profile_init_details', detailsErr);
    }
  } catch (writeErr) {
    if (isProfileInitializationError(writeErr)) throw writeErr;
    logAuthErrorSafely('profile_init_write', writeErr);
    throw new ProfileInitializationError('public_profile', true);
  }

  if (emailKey) clearPendingRegistrationProfile(emailKey);
  return finalProfileToReturn;
}

export async function updateUserProfileInFirestore(
  uid: string,
  updates: Partial<UserProfile>
): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');

  const userDocRef = doc(dbInstance, 'users', uid);
  const privateDocRef = doc(dbInstance, 'users', uid, 'private', 'account');
  const profileDetailsRef = doc(dbInstance, 'users', uid, 'profileDetails', 'details');
  const nowISO = new Date().toISOString();

  // Separate sensitive account fields (email, phone, canonical age, privacy) from public profile updates
  // Strictly sanitize privileged & moderation fields: normal user profile updates cannot touch admin or moderation state
  const {
    email,
    phone,
    username,
    isAdmin: _omitAdmin,
    role: _omitRole,
    canOrganize: _omitOrganize,
    isBanned: _omitBanned,
    isSuspended: _omitSuspended,
    banReason: _omitBanReason,
    banExpiresAt: _omitBanExpiresAt,
    banExpiresAtTs: _omitBanExpiresAtTs,
    bannedAt: _omitBannedAt,
    bannedBy: _omitBannedBy,
    unbannedAt: _omitUnbannedAt,
    unbannedBy: _omitUnbannedBy,
    hostingRestrictionReason: _omitHostReason,
    hostingRestrictedAt: _omitHostAt,
    hostingRestrictionExpiresAt: _omitHostExp,
    hostingRestrictionExpiresAtTs: _omitHostExpTs,
    hostingRestrictedBy: _omitHostBy,
    ...publicUpdates
  } = updates as any;

  // SEC-21: Never persist base64 raster data URLs or untrusted URLs in avatar/photoURL/bannerUrl
  if (publicUpdates.avatar !== undefined && publicUpdates.avatar !== '') {
    if (!isSafeProfileImageUrl(publicUpdates.avatar)) {
      throw new Error('Invalid profile picture URL. Please upload a valid JPEG, PNG, or WebP image.');
    }
  }
  if (publicUpdates.photoURL !== undefined && publicUpdates.photoURL !== '') {
    if (!isSafeProfileImageUrl(publicUpdates.photoURL)) {
      throw new Error('Invalid profile photo URL.');
    }
  }
  if (publicUpdates.bannerUrl !== undefined && publicUpdates.bannerUrl !== '') {
    if (!isSafeBannerImageUrl(publicUpdates.bannerUrl)) {
      throw new Error('Invalid profile banner URL. Please upload a valid JPEG, PNG, or WebP image.');
    }
  }

  // Validate public user-generated text through content moderation
  if (publicUpdates.name) {
    const mod = moderateText(publicUpdates.name);
    if (!mod.allowed) {
      throw new Error(mod.explanationEn || 'Display name violates community safety guidelines.');
    }
  }
  if (publicUpdates.bio) {
    const mod = moderateText(publicUpdates.bio);
    if (!mod.allowed) {
      throw new Error(mod.explanationEn || 'Bio violates community safety guidelines.');
    }
  }

  // Read existing private/public state when updating privacy, age, or extended profile fields
  // so Firestore rules invariants (hidden age & private profile stripping) are strictly upheld.
  const affectsPrivacyOrAge =
    publicUpdates.privacy !== undefined ||
    publicUpdates.age !== undefined ||
    publicUpdates.bio !== undefined ||
    publicUpdates.favoriteSports !== undefined ||
    publicUpdates.skills !== undefined;

  let existingPrivate: PrivateAccountData | null = null;
  let existingDetails: UserProfileDetailsData | null = null;
  let existingPublic: Record<string, any> | null = null;

  if (affectsPrivacyOrAge) {
    const [privSnap, detailsSnap, pubSnap] = await Promise.all([
      getDoc(privateDocRef).catch(() => null),
      getDoc(profileDetailsRef).catch(() => null),
      getDoc(userDocRef).catch(() => null)
    ]);
    if (privSnap?.exists()) existingPrivate = privSnap.data() as PrivateAccountData;
    if (detailsSnap?.exists()) existingDetails = detailsSnap.data() as UserProfileDetailsData;
    if (pubSnap?.exists()) existingPublic = pubSnap.data() as Record<string, any>;
  }

  const effectivePrivacy = {
    showAge:
      publicUpdates.privacy?.showAge ??
      existingPrivate?.privacy?.showAge ??
      existingPublic?.privacy?.showAge ??
      true,
    showPhone:
      publicUpdates.privacy?.showPhone ??
      existingPrivate?.privacy?.showPhone ??
      false,
    allowDirectInvites:
      publicUpdates.privacy?.allowDirectInvites ??
      existingPrivate?.privacy?.allowDirectInvites ??
      existingPublic?.privacy?.allowDirectInvites ??
      true,
    isPrivateProfile:
      publicUpdates.privacy?.isPrivateProfile ??
      existingPrivate?.privacy?.isPrivateProfile ??
      existingPublic?.privacy?.isPrivateProfile ??
      false
  };

  const rawAgeCandidate =
    publicUpdates.age !== undefined
      ? publicUpdates.age
      : existingPrivate?.age ?? existingPublic?.age;
  const canonicalAge =
    typeof rawAgeCandidate === 'number' && Number.isInteger(rawAgeCandidate) && rawAgeCandidate >= 10 && rawAgeCandidate <= 99
      ? rawAgeCandidate
      : undefined;

  const canonicalBio =
    publicUpdates.bio !== undefined
      ? String(publicUpdates.bio).slice(0, 300)
      : existingDetails?.bio ?? existingPublic?.bio ?? '';
  const canonicalFavoriteSports =
    publicUpdates.favoriteSports !== undefined
      ? publicUpdates.favoriteSports
      : existingDetails?.favoriteSports ?? existingPublic?.favoriteSports ?? [];
  const canonicalSkills =
    publicUpdates.skills !== undefined
      ? publicUpdates.skills
      : existingDetails?.skills ?? existingPublic?.skills ?? {};

  // 1. Write sensitive personal fields (`email`, `phone`, canonical `age`, full `privacy`) to owner-only `/users/{uid}/private/account`
  if (
    email !== undefined ||
    phone !== undefined ||
    publicUpdates.age !== undefined ||
    publicUpdates.privacy !== undefined
  ) {
    const privatePayload: Record<string, any> = sanitizeFirestoreData({
      uid,
      ...(email !== undefined && email !== '' ? { email } : {}),
      ...(phone !== undefined ? { phone } : {}),
      ...(canonicalAge !== undefined ? { age: canonicalAge } : {}),
      privacy: effectivePrivacy,
      updatedAt: nowISO
    });
    await setDoc(privateDocRef, privatePayload, { merge: true });
  }

  // 2. Write extended profile details (`bio`, `favoriteSports`, `skills`) to privacy-gated `/users/{uid}/profileDetails/details`
  if (
    publicUpdates.bio !== undefined ||
    publicUpdates.favoriteSports !== undefined ||
    publicUpdates.skills !== undefined ||
    publicUpdates.privacy?.isPrivateProfile !== undefined
  ) {
    await setDoc(
      profileDetailsRef,
      sanitizeFirestoreData({
        uid,
        bio: canonicalBio,
        favoriteSports: Array.isArray(canonicalFavoriteSports) ? canonicalFavoriteSports.slice(0, 10) : [],
        skills: canonicalSkills && typeof canonicalSkills === 'object' ? canonicalSkills : {},
        updatedAt: nowISO
      }),
      { merge: true }
    );
  }

  // 3. Build SEC-14 compliant public `/users/{uid}` payload
  const sanitizedPublicUpdates: Record<string, any> = sanitizeFirestoreData({
    ...publicUpdates,
    updatedAt: nowISO
  });

  if (affectsPrivacyOrAge) {
    // Public doc stores only publicly needed flags (never `showPhone: true`)
    sanitizedPublicUpdates.privacy = {
      showAge: effectivePrivacy.showAge,
      allowDirectInvites: effectivePrivacy.allowDirectInvites,
      isPrivateProfile: effectivePrivacy.isPrivateProfile
    };

    // Enforce hidden age in Firestore: delete `age` from public `/users/{uid}` when hidden or profile is private
    if (!effectivePrivacy.showAge || effectivePrivacy.isPrivateProfile || canonicalAge === undefined) {
      sanitizedPublicUpdates.age = deleteField();
    } else {
      sanitizedPublicUpdates.age = canonicalAge;
    }

    // Enforce private profile in Firestore: scrub extended details from public `/users/{uid}` when private,
    // and restore them cleanly when switched back to public.
    if (effectivePrivacy.isPrivateProfile) {
      sanitizedPublicUpdates.bio = deleteField();
      sanitizedPublicUpdates.favoriteSports = deleteField();
      sanitizedPublicUpdates.skills = deleteField();
    } else if (publicUpdates.privacy?.isPrivateProfile === false) {
      sanitizedPublicUpdates.bio = canonicalBio;
      sanitizedPublicUpdates.favoriteSports = Array.isArray(canonicalFavoriteSports)
        ? canonicalFavoriteSports.slice(0, 10)
        : [];
      sanitizedPublicUpdates.skills = canonicalSkills && typeof canonicalSkills === 'object' ? canonicalSkills : {};
    }
  }

  // If username is being updated, execute username reservation + profile update in ONE atomic transaction (SEC-17)
  if (username !== undefined && username.trim()) {
    try {
      await reserveOrUpdateUsername(uid, username.trim(), undefined, sanitizedPublicUpdates);
    } catch (uErr) {
      logAuthErrorSafely('profile_update_username', uErr);
      throw uErr;
    }
  } else {
    try {
      if (Object.keys(sanitizedPublicUpdates).length > 0) {
        await setDoc(userDocRef, sanitizedPublicUpdates, { merge: true });
      }
    } catch (err) {
      logAuthErrorSafely('profile_update_write', err);
      throw err;
    }
  }
}

/**
 * SEC-14: Fetches privacy-gated extended profile details (`/users/{userId}/profileDetails/details`).
 * Firestore security rules allow reads strictly for:
 * - The profile owner,
 * - Accepted friends (when `isPrivateProfile == true`),
 * - Verified administrators, or
 * - Signed-in users when the profile is public (`isPrivateProfile != true`).
 * Returns `null` cleanly when access is denied for unauthorized viewers of a private profile.
 */
export async function fetchAuthorizedUserProfileDetails(
  targetUserId: string
): Promise<UserProfileDetailsData | null> {
  if (!dbInstance || !isValidStorageResourceId(targetUserId)) return null;
  try {
    const snap = await getDoc(doc(dbInstance, 'users', targetUserId, 'profileDetails', 'details'));
    if (!snap.exists()) return null;
    return snap.data() as UserProfileDetailsData;
  } catch {
    return null;
  }
}

// Storage Service Functions & Client Image Compression Helper
export function compressImageClient(file: File, maxDim = 400, quality = 0.82): Promise<{ blob: Blob; dataUrl: string }> {
  return new Promise((resolve, reject) => {
    // SEC-21: Strictly validate real MIME type (never trust filename extension)
    const validation = validateUploadFile(file, 'banner');
    if (!validation.valid) {
      reject(new Error(validation.error || 'Invalid file type. Only JPEG, PNG, and WebP images are supported.'));
      return;
    }

    if (typeof window === 'undefined' || typeof document === 'undefined') {
      resolve({ blob: file, dataUrl: '' });
      return;
    }

    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image file.'));
    reader.onload = (e) => {
      const img = new Image();
      img.onerror = () => reject(new Error('Unable to process image data.'));
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          let width = img.width;
          let height = img.height;

          if (width > height) {
            if (width > maxDim) {
              height = Math.round((height * maxDim) / width);
              width = maxDim;
            }
          } else {
            if (height > maxDim) {
              width = Math.round((width * maxDim) / height);
              height = maxDim;
            }
          }

          canvas.width = Math.max(32, width);
          canvas.height = Math.max(32, height);
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve({ blob: file, dataUrl: e.target?.result as string });
            return;
          }

          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL('image/jpeg', quality);

          canvas.toBlob(
            (blob) => {
              if (blob) {
                resolve({ blob, dataUrl });
              } else {
                resolve({ blob: file, dataUrl });
              }
            },
            'image/jpeg',
            quality
          );
        } catch {
          resolve({ blob: file, dataUrl: e.target?.result as string });
        }
      };
      img.src = e.target?.result as string;
    };
    reader.readAsDataURL(file);
  });
}

async function getBrokerIdToken(user: { getIdToken?: () => Promise<string> } | null | undefined): Promise<string> {
  if (!user || typeof user.getIdToken !== 'function') {
    throw new Error('Authentication session required. Please sign in again.');
  }
  const token = await user.getIdToken();
  if (!token || typeof token !== 'string') {
    throw new Error('Authentication session required. Please sign in again.');
  }
  return token;
}

interface BrokerUploadResponse {
  success: boolean;
  category?: UploadAssetCategory;
  storagePath?: string;
  downloadUrl?: string;
  attachmentUrl?: string;
  fileName?: string;
  mimeType?: string;
  contentType?: string;
  sizeBytes?: number;
  error?: string;
}

async function brokerUploadBinary(params: {
  category: UploadAssetCategory;
  targetId: string;
  fileName?: string;
  contentType: string;
  payload: Blob;
  idToken: string;
  deferReplace?: boolean;
}): Promise<BrokerUploadResponse> {
  const safeHeaderFileName = sanitizeDisplayFileName(params.fileName, 'upload');
  const headers: Record<string, string> = {
    Authorization: `Bearer ${params.idToken}`,
    'Content-Type': params.contentType,
    'X-Storage-Category': params.category,
    'X-Storage-Target-Id': params.targetId,
    'X-Storage-File-Name': safeHeaderFileName
  };
  if (params.deferReplace) {
    headers['X-Storage-Defer-Replace'] = 'true';
  }
  const res = await fetch('/api/storage/upload', {
    method: 'POST',
    headers,
    body: params.payload
  });

  const data = (await res.json().catch(() => null)) as BrokerUploadResponse | null;
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || `Storage upload failed (HTTP ${res.status}).`);
  }
  return data;
}

async function brokerDeleteStoragePath(storagePath: string, idToken: string): Promise<void> {
  const res = await fetch('/api/storage/delete', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ storagePath })
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(data?.error || `Storage delete failed (HTTP ${res.status}).`);
  }
}

async function brokerDownloadPrivateBlob(
  storagePath: string,
  idToken: string
): Promise<{ blob: Blob; objectUrl: string; revoke: () => void }> {
  const res = await fetch(`/api/storage/download?path=${encodeURIComponent(storagePath)}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${idToken}`
    }
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(data?.error || `Unable to retrieve private file (HTTP ${res.status}).`);
  }
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  return {
    blob,
    objectUrl,
    revoke: () => {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {}
    }
  };
}

/**
 * Best-effort cleanup for a user-owned Storage object (by Storage path, `/api/storage/public/...`,
 * or legacy La3ib download URL). Routed strictly through Server-Brokered `/api/storage/delete`.
 */
export async function deleteUserStorageObject(storagePathOrUrl: string): Promise<void> {
  if (!storagePathOrUrl) return;
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) return;

  const trimmed = storagePathOrUrl.trim();
  const objectPath =
    trimmed.startsWith('https://') || trimmed.startsWith('/api/storage/')
      ? extractLa3ibStoragePathFromUrl(trimmed)
      : trimmed;
  if (!objectPath || !objectPath.startsWith(`users/${currentAuthUser.uid}/`)) {
    return;
  }
  try {
    const idToken = await getBrokerIdToken(currentAuthUser);
    await brokerDeleteStoragePath(objectPath, idToken);
  } catch (err) {
    console.warn('[Storage Cleanup] Notice deleting orphaned user image:', err);
  }
}

/**
 * SEC-05, SEC-21 & Option A: Securely uploads a user profile avatar via Server-Brokered `/api/storage/upload`.
 * - Strictly validates real File.type MIME (JPEG, PNG, WebP only) and size.
 * - Compresses client-side to 400px JPEG (<= 512KB stored limit) for $0 Cloudflare D1 efficiency.
 * - Strictly enforces authenticated ownership (`auth.currentUser.uid === userId`) client-side and server-side.
 * - Server automatically cleans up prior avatar objects for the user after the new upload succeeds.
 * - NEVER falls back to storing base64 data URLs in Firestore or Firebase Auth `photoURL`.
 */
export async function uploadUserProfilePicture(file: File, userId: string): Promise<string> {
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('You must be signed in to upload a profile picture.');
  }
  if (userId && currentAuthUser.uid !== userId) {
    throw new Error('Unauthorized: You can only upload a profile photo for your own account.');
  }
  const effectiveUserId = currentAuthUser.uid;

  const validation = validateUploadFile(file, 'avatar');
  if (!validation.valid) {
    throw new Error(validation.error || 'Invalid file type. Only JPEG, PNG, and WebP images are supported.');
  }

  // 1. Optimize image client-side for fast loading and D1 free-tier size compliance
  let uploadBlob: Blob = file;
  let uploadMime = validation.normalizedMime || 'image/jpeg';
  try {
    const optimizedData = await compressImageClient(file, 400, 0.82);
    if (optimizedData.blob && optimizedData.blob.size > 0) {
      uploadBlob = optimizedData.blob;
      uploadMime = optimizedData.blob.type === 'image/jpeg' ? 'image/jpeg' : uploadMime;
    }
  } catch (err: any) {
    console.warn('[Avatar Upload] Compression notice, validating original file:', err);
  }

  if (uploadBlob.size <= 0 || uploadBlob.size > UPLOAD_LIMITS_BYTES.avatar.maxStoredBytes) {
    throw new Error('Profile image exceeds the 512KB storage limit. Please choose a smaller image.');
  }

  // 2. Upload strictly through Server-Brokered Storage API (no base64 fallback!)
  const idToken = await getBrokerIdToken(currentAuthUser);
  let uploadRes: BrokerUploadResponse;
  try {
    uploadRes = await brokerUploadBinary({
      category: 'avatar',
      targetId: effectiveUserId,
      fileName: file.name,
      contentType: uploadMime,
      payload: uploadBlob,
      idToken
    });
  } catch (storageErr) {
    console.error('[Avatar Upload] Server-brokered Storage upload failed:', storageErr);
    throw new Error('Could not upload your profile picture. Your previous photo was kept—please try again.');
  }

  const downloadUrl = uploadRes.downloadUrl || '';
  if (!isSafeProfileImageUrl(downloadUrl)) {
    if (uploadRes.storagePath) {
      await brokerDeleteStoragePath(uploadRes.storagePath, idToken).catch(() => {});
    }
    throw new Error('Uploaded profile picture URL failed security verification.');
  }

  // 3. Sync Auth profile photoURL (convert relative same-origin path to absolute origin URL for Firebase Auth)
  try {
    const authPhotoUrl =
      downloadUrl.startsWith('/') &&
      typeof window !== 'undefined' &&
      /^https?:\/\//i.test(window.location?.origin || '')
        ? `${window.location.origin}${downloadUrl}`
        : downloadUrl;
    await updateProfile(currentAuthUser, { photoURL: authPhotoUrl });
  } catch (authProfileErr) {
    console.warn('[Avatar Upload] Notice updating auth profile photoURL:', authProfileErr);
  }

  return downloadUrl;
}

/**
 * SEC-05, SEC-21 & Option A: Securely uploads a venue photo via Server-Brokered `/api/storage/upload`.
 * - Strictly requires authenticated verified administrator (enforced both client-side and server-side against named DB).
 * - Validates `venueId` (prevents path traversal) and real `file.type` MIME (JPEG, PNG, WebP).
 * - Compresses client-side to 1400px JPEG when oversized so stored files stay compact (<= 1.5MB) in Cloudflare D1.
 */
export async function uploadVenuePhoto(file: File, venueId: string): Promise<string> {
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('Unauthorized: Administrator sign-in is required to upload venue photos.');
  }
  const isAdmin = await checkIsAdminInFirestore();
  if (!isAdmin) {
    throw new Error('Unauthorized: Verified administrator privileges are required to upload venue photos.');
  }
  if (!isValidStorageResourceId(venueId)) {
    throw new Error('Invalid venue identifier.');
  }

  const validation = validateUploadFile(file, 'venue');
  if (!validation.valid || !validation.normalizedMime) {
    throw new Error(validation.error || 'Invalid venue photo. Only JPEG, PNG, and WebP images are allowed.');
  }

  let uploadBlob: Blob = file;
  let uploadMime = validation.normalizedMime;
  if (file.size > 400 * 1024) {
    try {
      const optimizedData = await compressImageClient(file, 1400, 0.82);
      if (optimizedData.blob && optimizedData.blob.size > 0 && optimizedData.blob.size < file.size) {
        uploadBlob = optimizedData.blob;
        uploadMime = optimizedData.blob.type === 'image/jpeg' ? 'image/jpeg' : uploadMime;
      }
    } catch (err) {
      console.warn('[Venue Upload] Compression notice, validating original file:', err);
    }
  }

  if (uploadBlob.size <= 0 || uploadBlob.size > UPLOAD_LIMITS_BYTES.venue.maxStoredBytes) {
    throw new Error('Venue photo exceeds the 1.5MB storage limit. Please choose a smaller image.');
  }

  const idToken = await getBrokerIdToken(currentAuthUser);
  const uploadRes = await brokerUploadBinary({
    category: 'venue',
    targetId: venueId,
    fileName: file.name,
    contentType: uploadMime,
    payload: uploadBlob,
    idToken
  });

  const downloadUrl = uploadRes.downloadUrl || '';
  if (!isSafeVenueImageUrl(downloadUrl)) {
    if (uploadRes.storagePath) {
      await brokerDeleteStoragePath(uploadRes.storagePath, idToken).catch(() => {});
    }
    throw new Error('Uploaded venue photo URL failed security verification.');
  }
  return downloadUrl;
}

/**
 * SEC-05, SEC-21 & Option A: Uploads a profile banner image (JPEG, PNG, WebP) via Server-Brokered
 * `/api/storage/upload` and atomically updates `/users/{uid}.bannerUrl`.
 * - NEVER falls back to storing base64 data URLs in Firestore.
 * - Uses deferred replacement cleanup: if Firestore update fails, rolls back the new upload and
 *   preserves the previous banner; once Firestore succeeds, automatically deletes the old banner from D1.
 */
export async function uploadUserBanner(file: File, userId: string): Promise<string> {
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('You must be signed in to upload a profile banner.');
  }
  if (userId && currentAuthUser.uid !== userId) {
    throw new Error('Unauthorized: You can only upload a profile banner for your own account.');
  }
  const effectiveUserId = currentAuthUser.uid;

  const validation = validateUploadFile(file, 'banner');
  if (!validation.valid) {
    throw new Error(validation.error || 'Invalid file type. Only JPEG, PNG, and WebP images are supported.');
  }

  // Capture existing banner URL so we can delete it after Firestore commits the replacement
  let previousBannerUrl = '';
  if (dbInstance && effectiveUserId !== 'guest') {
    try {
      const existingSnap = await getDoc(doc(dbInstance, 'users', effectiveUserId));
      const existingData = existingSnap.exists() ? existingSnap.data() : null;
      if (existingData && typeof existingData.bannerUrl === 'string') {
        previousBannerUrl = existingData.bannerUrl;
      }
    } catch {
      // Non-fatal
    }
  }

  // Compress banner horizontally (1200px max width, 0.82 quality) for D1 free-tier compliance
  let uploadBlob: Blob = file;
  let uploadMime = validation.normalizedMime || 'image/jpeg';
  try {
    const optimizedData = await compressImageClient(file, 1200, 0.82);
    if (optimizedData.blob && optimizedData.blob.size > 0) {
      uploadBlob = optimizedData.blob;
      uploadMime = optimizedData.blob.type === 'image/jpeg' ? 'image/jpeg' : uploadMime;
    }
  } catch (err: any) {
    console.warn('[Banner Upload] Compression notice, validating original file:', err);
  }

  if (uploadBlob.size <= 0 || uploadBlob.size > UPLOAD_LIMITS_BYTES.banner.maxStoredBytes) {
    throw new Error('Banner image exceeds the 1MB storage limit. Please choose a smaller image.');
  }

  const idToken = await getBrokerIdToken(currentAuthUser);
  let uploadRes: BrokerUploadResponse;
  try {
    uploadRes = await brokerUploadBinary({
      category: 'banner',
      targetId: effectiveUserId,
      fileName: file.name,
      contentType: uploadMime,
      payload: uploadBlob,
      idToken,
      deferReplace: true
    });
  } catch (storageErr) {
    console.error('[Banner Upload] Server-brokered Storage upload failed:', storageErr);
    throw new Error('Could not upload your profile banner. Your previous banner was kept—please try again.');
  }

  const finalBannerUrl = uploadRes.downloadUrl || '';
  if (!isSafeBannerImageUrl(finalBannerUrl)) {
    if (uploadRes.storagePath) {
      await brokerDeleteStoragePath(uploadRes.storagePath, idToken).catch(() => {});
    }
    throw new Error('Uploaded banner URL failed security verification.');
  }

  if (dbInstance && effectiveUserId !== 'guest') {
    try {
      const userDocRef = doc(dbInstance, 'users', effectiveUserId);
      await updateDoc(userDocRef, {
        bannerUrl: finalBannerUrl,
        updatedAt: new Date().toISOString()
      });
    } catch (dbErr) {
      // Roll back uploaded file via /api/storage/delete so no orphaned Storage object remains
      if (uploadRes.storagePath) {
        await brokerDeleteStoragePath(uploadRes.storagePath, idToken).catch(() => {});
      }
      console.error('[Banner Upload] Failed updating user doc bannerUrl; cleaned up uploaded file:', dbErr);
      throw new Error('Could not save your new banner right now. Your previous banner was kept—please try again.');
    }
  }

  // Best-effort cleanup of the replaced banner from D1 after Firestore commit succeeds
  if (previousBannerUrl && previousBannerUrl !== finalBannerUrl) {
    await deleteUserStorageObject(previousBannerUrl).catch(() => {});
  }

  return finalBannerUrl;
}

/**
 * Removes custom banner from user profile, returning them to the default brand banner
 * and automatically cleaning up the stored banner file from D1.
 */
export async function removeUserBanner(userId: string): Promise<void> {
  const currentAuthUser = authInstance?.currentUser;
  const effectiveUserId = currentAuthUser?.uid || userId;

  let previousBannerUrl = '';
  if (dbInstance && effectiveUserId && effectiveUserId !== 'guest') {
    try {
      const userDocRef = doc(dbInstance, 'users', effectiveUserId);
      const existingSnap = await getDoc(userDocRef);
      const existingData = existingSnap.exists() ? existingSnap.data() : null;
      if (existingData && typeof existingData.bannerUrl === 'string') {
        previousBannerUrl = existingData.bannerUrl;
      }
      await updateDoc(userDocRef, {
        bannerUrl: '',
        updatedAt: new Date().toISOString()
      });
    } catch (dbErr) {
      console.warn('[Banner Removal] Notice updating user doc bannerUrl:', dbErr);
    }
  }

  if (previousBannerUrl) {
    await deleteUserStorageObject(previousBannerUrl).catch(() => {});
  }
}

/**
 * 5-Star Rating Service (SEC-03 Atomic Transaction):
 * Submits a rating (1 to 5) from a participant/organizer to another participant of a completed game.
 * Enforces inside a single Firestore transaction:
 * - Rater is authenticated (matches auth.currentUser.uid when Auth is active) and not rating themselves.
 * - Rating is an integer from 1 to 5.
 * - Game exists, is NOT cancelled or moderated, and is completed/expired.
 * - Both rater and target actually participated in the game.
 * - Deterministic `/ratings/{gameId}_{raterId}_{targetUserId}` does not already exist (no duplicate ratings).
 * - Atomically updates target user's `rating`, `ratingAverage`, `ratingCount`, `ratingSum`, and `lastRatingId`.
 */
export async function submitPlayerRatingInFirestore(
  gameId: string,
  raterId: string,
  targetUserId: string,
  rating: number,
  sport?: SportType
): Promise<{ ratingAverage: number; ratingCount: number }> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  if (!raterId || !targetUserId || !gameId) {
    throw new Error('Invalid arguments: gameId, raterId, and targetUserId are required.');
  }
  const activeUid = authInstance?.currentUser?.uid;
  if (activeUid && activeUid !== raterId) {
    throw new Error('Authenticated user does not match rater identity.');
  }
  if (raterId === targetUserId) {
    throw new Error('Self-rating is not allowed.');
  }
  const cleanRating = Math.round(Number(rating));
  if (isNaN(cleanRating) || cleanRating < 1 || cleanRating > 5) {
    throw new Error('Rating must be an integer between 1 and 5.');
  }

  const ratingDocId = `${gameId}_${raterId}_${targetUserId}`;
  const ratingDocRef = doc(dbInstance, 'ratings', ratingDocId);
  const gameDocRef = doc(dbInstance, 'games', gameId);
  const targetUserRef = doc(dbInstance, 'users', targetUserId);
  const raterParticipantRef = doc(dbInstance, 'games', gameId, 'participants', raterId);
  const targetParticipantRef = doc(dbInstance, 'games', gameId, 'participants', targetUserId);
  const nowISO = new Date().toISOString();

  const isMemberOfGame = (gameData: Record<string, any>, uid: string, subdocExists: boolean): boolean => {
    if (subdocExists) return true;
    if (gameData.organizerId === uid || gameData.organizer?.id === uid) return true;
    if (Array.isArray(gameData.participantIds) && gameData.participantIds.includes(uid)) return true;
    if (
      Array.isArray(gameData.participants) &&
      gameData.participants.some((p: any) => p?.userId === uid || p?.id === uid)
    ) {
      return true;
    }
    return false;
  };

  try {
    return await runTransaction(dbInstance, async (transaction) => {
      const [gameSnap, existingRatingSnap, targetUserSnap, raterPartSnap, targetPartSnap] = await Promise.all([
        transaction.get(gameDocRef),
        transaction.get(ratingDocRef),
        transaction.get(targetUserRef),
        transaction.get(raterParticipantRef),
        transaction.get(targetParticipantRef)
      ]);

      if (!gameSnap.exists()) {
        throw new Error('Game not found.');
      }
      const gameData = gameSnap.data() as Record<string, any>;

      if (gameData.status === 'Cancelled' || gameData.moderated === true) {
        throw new Error('Players cannot be rated for cancelled or moderated games.');
      }
      const isCompleted = gameData.status === 'Completed' || isGameExpiredKuwait(gameData);
      if (!isCompleted) {
        throw new Error('Players can only be rated after the match has finished.');
      }

      if (!isMemberOfGame(gameData, raterId, raterPartSnap.exists())) {
        throw new Error('Only participants who played in this match can submit ratings.');
      }
      if (!isMemberOfGame(gameData, targetUserId, targetPartSnap.exists())) {
        throw new Error('You can only rate players who participated in this match.');
      }

      if (existingRatingSnap.exists()) {
        throw new Error('You have already rated this player for this match.');
      }

      if (!targetUserSnap.exists()) {
        throw new Error('Target player profile not found.');
      }

      const targetData = targetUserSnap.data() as Record<string, any>;
      const oldCount =
        typeof targetData.ratingCount === 'number' && Number.isInteger(targetData.ratingCount) && targetData.ratingCount >= 0
          ? targetData.ratingCount
          : 0;
      const oldSum =
        typeof targetData.ratingSum === 'number' && Number.isFinite(targetData.ratingSum) && targetData.ratingSum >= 0
          ? targetData.ratingSum
          : oldCount > 0 && typeof targetData.ratingAverage === 'number'
            ? targetData.ratingAverage * oldCount
            : oldCount > 0 && typeof targetData.rating === 'number'
              ? targetData.rating * oldCount
              : 0;

      const newCount = oldCount + 1;
      const newSum = Math.round((oldSum + cleanRating) * 100) / 100;
      const newAverage = Math.round((newSum / newCount) * 10) / 10;

      transaction.set(ratingDocRef, {
        id: ratingDocId,
        gameId,
        raterId,
        targetUserId,
        rating: cleanRating,
        sport: sport || gameData.sport || 'Football',
        createdAt: nowISO
      });

      transaction.update(targetUserRef, {
        rating: newAverage,
        ratingAverage: newAverage,
        ratingCount: newCount,
        ratingSum: newSum,
        lastRatingId: ratingDocId,
        updatedAt: nowISO
      });

      return { ratingAverage: newAverage, ratingCount: newCount };
    });
  } catch (err: any) {
    console.error('[Rating] Atomic rating transaction failed:', err);
    handleFirestoreError(err, OperationType.WRITE, `ratings/${ratingDocId}`);
    throw err;
  }
}

/**
 * Fetches all ratings submitted by a specific rater for a specific game.
 * Returns a map of targetUserId -> rating score.
 */
export async function fetchRatingsForGameAndRater(
  gameId: string,
  raterId: string
): Promise<Record<string, number>> {
  if (!dbInstance || !gameId || !raterId) return {};
  try {
    const ratingsCol = collection(dbInstance, 'ratings');
    const q = query(
      ratingsCol,
      where('gameId', '==', gameId),
      where('raterId', '==', raterId)
    );
    const snap = await getDocs(q);
    const result: Record<string, number> = {};
    snap.forEach(d => {
      const data = d.data();
      if (data?.targetUserId && typeof data?.rating === 'number') {
        result[data.targetUserId] = data.rating;
      }
    });
    return result;
  } catch (err) {
    console.warn('[Ratings] Notice fetching ratings for game:', err);
    return {};
  }
}

// Games Collection Service
export interface CreateGameFirestoreInput {
  id?: string;
  title: string;
  sport: string;
  date: string;
  startTime: string;
  endTime: string;
  courtName: string;
  venue?: string;
  area: string;
  governorate?: string;
  address: string;
  location?: string;
  isIndoor: boolean;
  indoorAC?: boolean;
  maxPlayers: number;
  currentPlayers?: number;
  totalCourtCostKWD: number;
  totalCost?: number;
  pricePerPlayerKWD: number;
  pricePerPlayer?: number;
  skillLevel: string;
  gender: string;
  visibility: string;
  status?: string;
  description?: string;
  linkedBookingId?: string;
  bookingRef?: string;
  bookingStoragePath?: string;
  cancellationPolicy?: string;
  costSharing?: GameCostSharing;
  coordinates?: { x: number; y: number };
  latitude?: number;
  longitude?: number;
  locationLabel?: string;
}

function extractTimestampMs(value: any): number {
  if (!value) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value?.toMillis === 'function') {
    const ms = value.toMillis();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof value === 'object' && typeof value.seconds === 'number') {
    const nanos = typeof value.nanoseconds === 'number' ? value.nanoseconds : 0;
    return value.seconds * 1000 + Math.floor(nanos / 1_000_000);
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function parseHostingLimitRecord(
  userId: string,
  data: Record<string, any> | undefined
): HostingLimitRecord | null {
  if (!data) return null;
  const lastPublishedAtMs = extractTimestampMs(data.lastPublishedAt);
  if (!Number.isFinite(lastPublishedAtMs) || lastPublishedAtMs <= 0) {
    return null;
  }
  const updatedAtMs = extractTimestampMs(data.updatedAt) || lastPublishedAtMs;
  const dailyCount = Number.isFinite(Number(data.dailyCount)) ? Number(data.dailyCount) : 0;
  return {
    userId: typeof data.userId === 'string' && data.userId ? data.userId : userId,
    dailyCount,
    lastPublishedAtMs,
    lastGameId: typeof data.lastGameId === 'string' ? data.lastGameId : '',
    updatedAtMs,
  };
}

/**
 * Subscribes to the authenticated user's private hosting limit document (`/hostingLimits/{userId}`).
 * Seamlessly resolves `null` for existing or new accounts that have not yet published a game.
 */
export function subscribeUserHostingLimit(
  userId: string,
  onUpdate: (record: HostingLimitRecord | null) => void,
  onError?: (error: Error) => void
): Unsubscribe {
  if (!dbInstance || !userId) {
    onUpdate(null);
    return () => {};
  }

  const limitDocRef = doc(dbInstance, 'hostingLimits', userId);
  return onSnapshot(
    limitDocRef,
    (snapshot) => {
      if (!snapshot.exists()) {
        onUpdate(null);
        return;
      }
      const data = snapshot.data({ serverTimestamps: 'estimate' }) as Record<string, any>;
      onUpdate(parseHostingLimitRecord(userId, data));
    },
    (error) => {
      console.warn('[Firestore] Hosting limit subscription error:', error?.message || error);
      if (onError) onError(error);
    }
  );
}

/**
 * Fetches the authenticated user's hosting limit record directly from Firestore.
 */
export async function fetchUserHostingLimit(userId: string): Promise<HostingLimitRecord | null> {
  if (!dbInstance || !userId) return null;
  const limitDocRef = doc(dbInstance, 'hostingLimits', userId);
  try {
    const snap = await getDocFromServer(limitDocRef);
    if (!snap.exists()) return null;
    return parseHostingLimitRecord(userId, snap.data({ serverTimestamps: 'estimate' }) as Record<string, any>);
  } catch {
    const snap = await getDoc(limitDocRef);
    if (!snap.exists()) return null;
    return parseHostingLimitRecord(userId, snap.data({ serverTimestamps: 'estimate' }) as Record<string, any>);
  }
}

export async function createGameInFirestore(
  gameInput: CreateGameFirestoreInput,
  organizerUser: FirebaseUser,
  userProfile?: Partial<UserProfile>,
  serverTimeOffsetMs: number = 0
): Promise<string> {
  if (!dbInstance) {
    throw new Error('Firestore is not initialized.');
  }
  if (!organizerUser?.uid) {
    throw new Error('User must be authenticated to create a game.');
  }

  // Validate required fields
  if (!gameInput.title?.trim()) throw new Error('Game title is required.');
  const titleMod = moderateText(gameInput.title);
  if (!titleMod.allowed) {
    throw new Error(titleMod.explanationEn || 'Game title violates community safety guidelines.');
  }
  if (gameInput.description) {
    const descMod = moderateText(gameInput.description);
    if (!descMod.allowed) {
      throw new Error(descMod.explanationEn || 'Game description violates community safety guidelines.');
    }
  }
  if (!gameInput.sport) throw new Error('Sport is required.');
  if (!gameInput.date || !isValidIsoDateString(gameInput.date)) {
    throw new Error('A valid calendar date (YYYY-MM-DD) is required.');
  }
  if (!gameInput.startTime || !isValidTime24String(gameInput.startTime)) {
    throw new Error('A valid start time (HH:mm) is required.');
  }
  const normalizedDate = gameInput.date.trim();
  const normalizedStartTime = gameInput.startTime.trim();
  const normalizedEndTime = normalizeGameEndTime(normalizedStartTime, gameInput.endTime);
  if (!normalizedEndTime) {
    throw new Error('A valid end time (HH:mm) is required.');
  }
  const canonicalEndAtDate = computeCanonicalGameEndAtDate(
    normalizedDate,
    normalizedStartTime,
    normalizedEndTime
  );
  if (!canonicalEndAtDate) {
    throw new Error('Unable to compute valid match end time in Kuwait timezone.');
  }
  if (!gameInput.courtName?.trim()) throw new Error('Court name / venue is required.');
  if (!gameInput.area) throw new Error('Area is required.');
  if (!gameInput.maxPlayers || gameInput.maxPlayers < 2 || gameInput.maxPlayers > 50) {
    throw new Error('Max players must be between 2 and 50.');
  }

  // Sync with authoritative server clock if no offset was provided so lifecycle & hosting
  // calculations resist device clock skew (Firestore Security Rules also enforce request.time authoritatively)
  let effectiveTimeOffsetMs = Number.isFinite(serverTimeOffsetMs) ? serverTimeOffsetMs : 0;
  if (effectiveTimeOffsetMs === 0) {
    effectiveTimeOffsetMs = await fetchAuthoritativeServerTimeOffset();
  }
  if (canonicalEndAtDate.getTime() <= Date.now() + effectiveTimeOffsetMs) {
    throw new Error('Match end time must be in the future (Kuwait time).');
  }

  const gamesCollectionRef = collection(dbInstance, 'games');
  const gameDocRef = gameInput.id 
    ? doc(gamesCollectionRef, gameInput.id) 
    : doc(gamesCollectionRef);

  const gameId = gameDocRef.id;
  const nowISO = new Date().toISOString();
  const initialMaxPlayers = Number(gameInput.maxPlayers);
  const initialStatus = computeExpectedActiveGameStatus(1, initialMaxPlayers);

  // Resolve location with full backwards compatibility and dual coordinates + lat/lng
  const resolvedLoc = resolveGameLocation({
    coordinates: gameInput.coordinates,
    latitude: gameInput.latitude,
    longitude: gameInput.longitude,
    area: gameInput.area,
    courtName: gameInput.courtName,
    address: gameInput.address,
    locationLabel: gameInput.locationLabel
  });

  // Construct clean document with no undefined fields and authoritative canonical endAt
  const rawDocument: Record<string, any> = {
    id: gameId,
    organizerId: organizerUser.uid,
    organizerName: userProfile?.name || organizerUser.displayName || (organizerUser.email ? organizerUser.email.split('@')[0] : 'Organizer'),
    organizerPhotoURL: userProfile?.avatar || organizerUser.photoURL || '',
    title: gameInput.title.trim(),
    sport: gameInput.sport,
    date: normalizedDate,
    startTime: normalizedStartTime,
    endTime: normalizedEndTime,
    endAt: canonicalEndAtDate,
    courtName: gameInput.courtName.trim(),
    venue: gameInput.venue || gameInput.courtName.trim(),
    area: gameInput.area,
    governorate: gameInput.governorate || gameInput.area,
    address: gameInput.address || '',
    location: gameInput.location || `${gameInput.courtName.trim()}, ${gameInput.area}`,
    locationLabel: gameInput.locationLabel || resolvedLoc.locationLabel,
    coordinates: resolvedLoc.coordinates,
    latitude: resolvedLoc.latitude,
    longitude: resolvedLoc.longitude,
    isIndoor: Boolean(gameInput.isIndoor),
    indoorAC: gameInput.indoorAC !== undefined ? Boolean(gameInput.indoorAC) : Boolean(gameInput.isIndoor),
    skillLevel: gameInput.skillLevel || 'Intermediate',
    gender: gameInput.gender || 'Everyone',
    maxPlayers: initialMaxPlayers,
    currentPlayers: 1, // Organizer is the initial player
    pricePerPlayer: Number(gameInput.pricePerPlayerKWD ?? gameInput.pricePerPlayer ?? 0),
    pricePerPlayerKWD: Number(gameInput.pricePerPlayerKWD ?? gameInput.pricePerPlayer ?? 0),
    totalCost: Number(gameInput.totalCourtCostKWD ?? gameInput.totalCost ?? 0),
    totalCourtCostKWD: Number(gameInput.totalCourtCostKWD ?? gameInput.totalCost ?? 0),
    visibility: gameInput.visibility || 'Public',
    description: gameInput.description?.trim() || '',
    status: initialStatus,
    linkedBookingId: gameInput.linkedBookingId || null,
    bookingRef: gameInput.bookingRef || null,
    ...(gameInput.bookingStoragePath && isValidBookingStoragePath(gameInput.bookingStoragePath, organizerUser.uid)
      ? { bookingStoragePath: gameInput.bookingStoragePath }
      : {}),
    costSharing: gameInput.costSharing ? {
      enabled: Boolean(gameInput.costSharing.enabled),
      ...(gameInput.costSharing.methods ? { methods: gameInput.costSharing.methods } : {}),
      ...(gameInput.costSharing.method ? { method: gameInput.costSharing.method } : {}),
      ...(gameInput.costSharing.estimatedShare !== undefined ? { estimatedShare: Number(gameInput.costSharing.estimatedShare) } : {}),
      currency: gameInput.costSharing.currency || 'KWD'
    } : { enabled: false },
    cancellationPolicy: gameInput.cancellationPolicy || 'Full refund if cancelled at least 4 hours before kickoff.',
    participants: [
      {
        userId: organizerUser.uid,
        name: userProfile?.name || organizerUser.displayName || (organizerUser.email ? organizerUser.email.split('@')[0] : 'Organizer'),
        username: userProfile?.username || (organizerUser.email ? organizerUser.email.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '_') : 'organizer'),
        avatar: userProfile?.avatar || organizerUser.photoURL || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=300&q=80',
        skill: (userProfile?.skills?.[gameInput.sport as SportType] || gameInput.skillLevel || 'Intermediate') as SkillLevel,
        paymentStatus: 'Paid',
        paidAmountKWD: Number(gameInput.pricePerPlayerKWD ?? gameInput.pricePerPlayer ?? 0),
        joinedAt: nowISO,
        paymentMethod: 'KNET',
        attendanceConfirmed: false
      }
    ],
    participantIds: [organizerUser.uid],
    createdAt: serverTimestamp(),
    createdAtISO: nowISO,
    updatedAt: serverTimestamp(),
    updatedAtISO: nowISO
  };

  // Strip any unexpected undefined values to ensure 100% serializable Firestore payload
  const gameDocument: Record<string, any> = {};
  for (const [key, value] of Object.entries(rawDocument)) {
    if (value !== undefined) {
      gameDocument[key] = value;
    }
  }

  const userDocRef = doc(dbInstance, 'users', organizerUser.uid);
  const moderationDocRef = doc(dbInstance, 'userModeration', organizerUser.uid);
  const hostingLimitDocRef = doc(dbInstance, 'hostingLimits', organizerUser.uid);

  // Diagnostic: Log before the atomic write
  console.log('[Firestore Diagnostic] Initiating atomic game creation & hosting limit transaction:', {
    path: `games/${gameId}`,
    hostingLimitPath: `hostingLimits/${organizerUser.uid}`,
    organizerId: organizerUser.uid,
    databaseId: firebaseConfig.firestoreDatabaseId,
    title: gameDocument.title,
    sport: gameDocument.sport,
    date: gameDocument.date,
    endAtISO: canonicalEndAtDate.toISOString(),
    maxPlayers: gameDocument.maxPlayers
  });

  try {
    // 15-second write timeout protection to prevent infinite hanging if connection stalls
    const writeOperation = runTransaction(dbInstance, async (transaction) => {
      // 1. Read authoritative moderation doc, legacy user doc, hosting limit record, and target game doc inside transaction
      const [modSnap, userSnap, limitSnap, existingGameSnap] = await Promise.all([
        transaction.get(moderationDocRef),
        transaction.get(userDocRef),
        transaction.get(hostingLimitDocRef),
        transaction.get(gameDocRef)
      ]);

      if (existingGameSnap.exists()) {
        throw new Error('A game with this identifier already exists. Please try again.');
      }

      const authoritativeNowMs = Date.now() + effectiveTimeOffsetMs;
      const modStatus = evaluateModerationStatus(
        modSnap.exists() ? (modSnap.data() as Record<string, any>) : null,
        userSnap.exists() ? (userSnap.data() as Record<string, any>) : null,
        authoritativeNowMs
      );

      if (modStatus.isBanned) {
        throw new Error('Your account is currently suspended and restricted from organizing matches.');
      }
      if (modStatus.isHostingRestricted || !modStatus.canOrganize) {
        throw new Error('Your account is currently not allowed to organize games or book pitches. Please contact an administrator for assistance.');
      }

      const existingLimitRecord = limitSnap.exists()
        ? parseHostingLimitRecord(
            organizerUser.uid,
            limitSnap.data({ serverTimestamps: 'estimate' }) as Record<string, any>
          )
        : null;

      const { nextDailyCount } = computeNextHostingLimitWrite(existingLimitRecord, authoritativeNowMs);

      // 2. Atomically create the game, organizer participant subdoc (SEC-04), and update hosting limit counter
      const organizerParticipantRef = doc(dbInstance!, 'games', gameId, 'participants', organizerUser.uid);
      const organizerEntry = gameDocument.participants[0];
      transaction.set(gameDocRef, gameDocument);
      transaction.set(organizerParticipantRef, {
        gameId,
        userId: organizerUser.uid,
        role: 'organizer',
        name: organizerEntry.name,
        username: organizerEntry.username,
        avatar: organizerEntry.avatar,
        skill: organizerEntry.skill,
        paymentStatus: 'paid',
        paidAmountKWD: 0,
        attendanceConfirmed: false,
        joinedAt: nowISO,
        updatedAt: nowISO
      });
      transaction.set(hostingLimitDocRef, {
        userId: organizerUser.uid,
        dailyCount: nextDailyCount,
        lastPublishedAt: serverTimestamp(),
        lastGameId: gameId,
        updatedAt: serverTimestamp()
      });
    });

    const timeoutOperation = new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(new Error('Firestore write timed out after 15 seconds. Please check your network connection and Firestore configuration.'));
      }, 15000);
    });

    await Promise.race([writeOperation, timeoutOperation]);

    // If WAMD is enabled and phone number provided, save private WAMD details
    if (
      gameInput.costSharing?.enabled &&
      isCostSharingMethodSelected(gameInput.costSharing, 'wamd') &&
      gameInput.costSharing?.wamdPhoneNumber
    ) {
      try {
        await saveGameWamdDetailsInFirestore({
          gameId,
          hostId: organizerUser.uid,
          wamdPhoneNumber: gameInput.costSharing.wamdPhoneNumber
        });
      } catch (wamdErr) {
        console.warn('[Firestore] Notice saving initial WAMD details:', wamdErr);
      }
    }

    // Diagnostic: Log immediately when the write succeeds
    console.log('[Firestore Diagnostic] Game write & hosting limit transaction committed to Firestore:', {
      gameId,
      path: `games/${gameId}`
    });

    return gameId;
  } catch (err: any) {
    // Preserve typed hosting limit errors so UI handles them cleanly and discreetly
    if (isHostingLimitError(err)) {
      throw err;
    }

    // If Firestore Security Rules rejected the write due to server-side cooldown/limit enforcement
    // (e.g. concurrent submission race or tampered device clock), reconcile with fresh server state
    const errCode = String(err?.code || '').toLowerCase();
    const errMessage = String(err?.message || '').toLowerCase();
    if (errCode.includes('permission-denied') || errMessage.includes('permission-denied') || errMessage.includes('insufficient permissions')) {
      try {
        const [latestRecord, freshOffset] = await Promise.all([
          fetchUserHostingLimit(organizerUser.uid),
          fetchAuthoritativeServerTimeOffset()
        ]);
        const latestStatus = evaluateHostingLimitStatus(latestRecord, Date.now() + freshOffset);
        if (latestStatus.isDailyLimitReached) {
          throw new HostingLimitError(
            'HOSTING_DAILY_LIMIT_REACHED',
            'Daily posting limit reached. Resets at midnight.',
            {
              cooldownRemainingMs: 0,
              nextResetAtMs: latestStatus.nextResetAtMs,
              remainingToday: 0
            }
          );
        }
        if (latestStatus.isCooldownActive) {
          throw new HostingLimitError(
            'HOSTING_COOLDOWN_ACTIVE',
            `Post again in ${formatCooldownCountdown(latestStatus.cooldownRemainingMs, 'en')}`,
            {
              cooldownRemainingMs: latestStatus.cooldownRemainingMs,
              nextResetAtMs: latestStatus.nextResetAtMs,
              remainingToday: latestStatus.remainingToday
            }
          );
        }
      } catch (reconcileErr) {
        if (isHostingLimitError(reconcileErr)) {
          throw reconcileErr;
        }
      }
    }

    // Diagnostic: Log when the write throws an error
    console.error('[Firestore Diagnostic] Game write failed:', {
      code: err?.code || 'UNKNOWN_ERROR',
      message: err?.message || String(err),
      path: `games/${gameId}`
    });

    handleFirestoreError(err, OperationType.CREATE, `games/${gameId}`);
  }
}

/**
 * Atomically joins a game in Cloud Firestore using runTransaction.
 * Enforces:
 * 1. Game exists.
 * 2. Game status is 'Open'.
 * 3. User is not already in participants (duplicate check).
 * 4. Game is not full (capacity check).
 * 5. Appends the new participant, increments currentPlayers, updates status if full, updates updatedAt.
 */
export async function joinGameInFirestore(
  gameId: string,
  newParticipant: GameParticipant,
  serverTimeOffsetMs: number = 0
): Promise<Game> {
  if (!dbInstance) {
    throw new Error('Firestore is not initialized.');
  }
  if (!newParticipant?.userId) {
    throw new Error('Valid authenticated user ID is required to join game.');
  }
  const currentAuthUid = authInstance?.currentUser?.uid;
  if (currentAuthUid && currentAuthUid !== newParticipant.userId) {
    throw new Error('Cannot join a game on behalf of another user.');
  }

  const gameDocRef = doc(dbInstance, 'games', gameId);
  const nowISO = new Date().toISOString();
  const authoritativeNowMs = Date.now() + (Number.isFinite(serverTimeOffsetMs) ? serverTimeOffsetMs : 0);

  console.log('[Firestore Join] Starting atomic join transaction for game:', {
    gameId,
    userId: newParticipant.userId,
    name: newParticipant.name
  });

  const expiredSyncRef: { current: { id: string; rawStatus?: string } | null } = { current: null };

  try {
    const updatedGame = await runTransaction(dbInstance, async (transaction) => {
      const gameSnap = await transaction.get(gameDocRef);

      // 1. Confirm game exists
      if (!gameSnap.exists()) {
        throw new Error('Game does not exist or has been removed.');
      }

      const data = gameSnap.data();

      // 1b. Verify block status between organizer and joining participant
      const organizerUid = data.organizerId || (data.organizer && data.organizer.id) || '';
      if (organizerUid && organizerUid !== newParticipant.userId) {
        const blockRef1 = doc(dbInstance!, 'users', newParticipant.userId, 'blocked', organizerUid);
        const blockRef2 = doc(dbInstance!, 'users', organizerUid, 'blocked', newParticipant.userId);
        const [blockSnap1, blockSnap2] = await Promise.all([
          transaction.get(blockRef1),
          transaction.get(blockRef2)
        ]);
        if (blockSnap1.exists() || blockSnap2.exists()) {
          throw new Error('Cannot join this match due to community blocking restrictions.');
        }
      }

      // 2. Authoritative check on game status & schedule (SEC-02)
      if (data.status === 'Cancelled' || data.moderated === true) {
        throw new Error('This game has been cancelled.');
      }
      if (data.status === 'Completed' || isGameExpiredKuwait(data, authoritativeNowMs)) {
        // Never queue a dead transaction.update before throwing (it would roll back anyway).
        // Schedule an atomic, idempotent sync only when the document is eligible for auto-completion.
        if (isGameEligibleForAutoCompletionNow(data, authoritativeNowMs)) {
          expiredSyncRef.current = { id: gameId, rawStatus: data.status };
        }
        throw new Error('This game has ended and can no longer be joined.');
      }
      if (data.status === 'Full') {
        throw new Error('This game is full. No more spots are available.');
      }
      if (data.status !== 'Open' && data.status !== 'Almost Full') {
        throw new Error(`This game is no longer open for joining (Status: ${data.status}).`);
      }

      // 3. Read current participants array (or derive with organizer fallback)
      let currentParticipants: any[] = [];
      if (Array.isArray(data.participants) && data.participants.length > 0) {
        currentParticipants = [...data.participants];
      } else {
        // Fallback: organizer is first participant if array was uninitialized
        currentParticipants = [
          {
            userId: data.organizerId || 'organizer',
            name: data.organizerName || 'Organizer',
            username: (data.organizerName || 'organizer').toLowerCase().replace(/\s+/g, '_'),
            avatar: data.organizerPhotoURL || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=300&q=80',
            skill: data.skillLevel || 'Intermediate',
            paymentStatus: 'Paid',
            paidAmountKWD: Number(data.pricePerPlayerKWD ?? data.pricePerPlayer ?? 0),
            joinedAt: data.createdAtISO || nowISO,
            paymentMethod: 'KNET',
            attendanceConfirmed: false
          }
        ];
      }

      // 4. Authoritative duplicate join protection (both participants array and participantIds)
      const currentParticipantIds: string[] = Array.isArray(data.participantIds)
        ? [...data.participantIds]
        : currentParticipants.map((p: any) => p.userId || p.id).filter(Boolean);

      const isAlreadyJoined = currentParticipants.some(
        (p: any) => (p.userId === newParticipant.userId || p.id === newParticipant.userId)
      ) || currentParticipantIds.includes(newParticipant.userId);

      if (isAlreadyJoined) {
        throw new Error('You have already joined this match.');
      }

      // 5. Authoritative capacity protection (concurrency guard for final slot)
      const maxPlayers = Number(data.maxPlayers || 10);
      if (currentParticipants.length >= maxPlayers) {
        throw new Error('This game is full. No more spots are available.');
      }

      const authoritativePrice = Number(data.pricePerPlayerKWD ?? data.pricePerPlayer ?? 0);
      const initialPaymentStatus: PaymentStatus = authoritativePrice > 0 ? 'unpaid' : 'paid';

      // 6. Clean and append participant data (SEC-04: never trust caller-supplied attendanceConfirmed or paidAmountKWD)
      const sanitizedParticipant: Record<string, any> = {
        userId: newParticipant.userId,
        name: newParticipant.name || 'Player',
        username: newParticipant.username || newParticipant.name?.toLowerCase().replace(/\s+/g, '_') || 'player',
        avatar: newParticipant.avatar || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=300&q=80',
        skill: newParticipant.skill || data.skillLevel || 'Casual',
        paymentStatus: initialPaymentStatus,
        paidAmountKWD: 0,
        joinedAt: newParticipant.joinedAt && newParticipant.joinedAt !== 'Just now' ? newParticipant.joinedAt : nowISO,
        paymentMethod: newParticipant.paymentMethod || 'KNET',
        attendanceConfirmed: false
      };

      const updatedParticipants = [...currentParticipants, sanitizedParticipant];
      const newCount = updatedParticipants.length;
      const newStatus = newCount >= maxPlayers ? 'Full' : (newCount >= maxPlayers - 1 ? 'Almost Full' : 'Open');

      // Maintain synchronized participantIds array
      const updatedParticipantIds = currentParticipantIds.includes(newParticipant.userId)
        ? currentParticipantIds
        : [...currentParticipantIds, newParticipant.userId];

      // 7. Commit atomic update inside transaction
      transaction.update(gameDocRef, {
        participants: updatedParticipants,
        participantIds: updatedParticipantIds,
        currentPlayers: newCount,
        status: newStatus,
        updatedAt: serverTimestamp(),
        updatedAtISO: nowISO
      });

      // 7a. Create authoritative UID-keyed participant subcollection record (/games/{gameId}/participants/{userId}) — SEC-04
      const participantSubdocRef = doc(dbInstance!, 'games', gameId, 'participants', newParticipant.userId);
      transaction.set(participantSubdocRef, {
        gameId,
        userId: newParticipant.userId,
        role: 'player',
        name: sanitizedParticipant.name,
        username: sanitizedParticipant.username,
        avatar: sanitizedParticipant.avatar,
        skill: sanitizedParticipant.skill,
        paymentStatus: initialPaymentStatus,
        paidAmountKWD: 0,
        attendanceConfirmed: false,
        joinedAt: sanitizedParticipant.joinedAt,
        updatedAt: nowISO
      });

      // 7b. Initialize Participant Payment Record (/games/{gameId}/payments/{userId}) — SEC-12
      const paymentDocRef = doc(dbInstance!, 'games', gameId, 'payments', newParticipant.userId);
      transaction.set(paymentDocRef, {
        id: newParticipant.userId,
        gameId,
        userId: newParticipant.userId,
        organizerId: organizerUid,
        amountKWD: authoritativePrice,
        currency: 'KWD',
        status: initialPaymentStatus,
        verificationSource: authoritativePrice > 0 ? 'none' : 'free_game',
        createdAt: nowISO,
        updatedAt: nowISO
      });

      // 8. Atomic Notification Creation for Organizer (if joining player is not organizer)
      if (data.organizerId && data.organizerId !== newParticipant.userId) {
        const notifsCol = collection(dbInstance!, 'users', data.organizerId, 'notifications');

        // Event 1: game_join (deterministic ID prevents duplicate spam on retries)
        const joinNotifRef = doc(notifsCol, `join_${gameId}_${newParticipant.userId}`);
        transaction.set(joinNotifRef, {
          id: joinNotifRef.id,
          userId: data.organizerId,
          type: 'game_join',
          title: 'New player joined',
          body: `${newParticipant.name || 'A player'} joined your ${data.sport || 'pickup'} game.`,
          gameId,
          actorId: newParticipant.userId,
          actorName: newParticipant.name || 'Player',
          actorPhotoURL: newParticipant.avatar || '',
          read: false,
          createdAt: serverTimestamp(),
          createdAtISO: nowISO
        });

        // Event 3: game_almost_full (Open -> Almost Full, deterministic ID)
        if (data.status === 'Open' && newStatus === 'Almost Full') {
          const almostFullNotifRef = doc(notifsCol, `almost_full_${gameId}`);
          transaction.set(almostFullNotifRef, {
            id: almostFullNotifRef.id,
            userId: data.organizerId,
            type: 'game_almost_full',
            title: 'Game almost full',
            body: `Your ${data.sport || 'pickup'} game "${data.title || 'match'}" is almost full (${newCount}/${maxPlayers} spots filled).`,
            gameId,
            actorId: newParticipant.userId,
            actorName: newParticipant.name || 'Player',
            actorPhotoURL: newParticipant.avatar || '',
            read: false,
            createdAt: serverTimestamp(),
            createdAtISO: nowISO
          });
        }

        // Event 4: game_full (transitions into Full, deterministic ID)
        if (data.status !== 'Full' && newStatus === 'Full') {
          const fullNotifRef = doc(notifsCol, `full_${gameId}`);
          transaction.set(fullNotifRef, {
            id: fullNotifRef.id,
            userId: data.organizerId,
            type: 'game_full',
            title: 'Game is full',
            body: `Your ${data.sport || 'pickup'} game "${data.title || 'match'}" is now full (${maxPlayers}/${maxPlayers} players).`,
            gameId,
            actorId: newParticipant.userId,
            actorName: newParticipant.name || 'Player',
            actorPhotoURL: newParticipant.avatar || '',
            read: false,
            createdAt: serverTimestamp(),
            createdAtISO: nowISO
          });
        }
      }

      console.log('[Firestore Join] Transaction payload verified:', {
        gameId,
        newCount,
        maxPlayers,
        newStatus
      });

      return mapFirestoreDocToGame(gameId, {
        ...data,
        participants: updatedParticipants,
        currentPlayers: newCount,
        status: newStatus,
        updatedAtISO: nowISO
      });
    });

    console.log('[Firestore Join] Successfully joined game in Firestore:', {
      gameId,
      participantCount: updatedGame.participants.length
    });

    return updatedGame;
  } catch (err: any) {
    if (expiredSyncRef.current) {
      syncExpiredGameInFirestore(expiredSyncRef.current.id, expiredSyncRef.current.rawStatus, serverTimeOffsetMs).catch(() => {});
    }
    console.error('[Firestore Join] Transaction failed:', {
      gameId,
      userId: newParticipant.userId,
      message: err?.message || String(err)
    });
    handleFirestoreError(err, OperationType.UPDATE, `games/${gameId}`);
    throw err;
  }
}

/**
 * Calculates financial summary for a game, computing total collected funds and organizer remaining share.
 */
export function calculateGameFinancialSummary(
  totalCourtCostKWD: number,
  participants: GameParticipant[]
): { totalCollectedKWD: number; organizerShareKWD: number } {
  const safeTotalCourtCost = Number(totalCourtCostKWD || 0);
  const safeParticipants = Array.isArray(participants) ? participants : [];

  const totalCollectedKWD = safeParticipants.reduce((sum, p) => {
    const isPaid = p.paymentStatus === 'paid' || p.paymentStatus === 'Paid';
    const amount = Number(p.paidAmountKWD || 0);
    return sum + (isPaid ? amount : 0);
  }, 0);

  const organizerShareKWD = Math.max(0, safeTotalCourtCost - totalCollectedKWD);

  return {
    totalCollectedKWD,
    organizerShareKWD
  };
}

/**
 * Pure helper to apply participant joining to a Game object.
 * Enforces capacity calculation and status transitions (Open -> Almost Full -> Full).
 */
export function applyGameParticipantJoin(game: Game, newParticipant: GameParticipant): Game {
  const currentParticipants = Array.isArray(game.participants) ? [...game.participants] : [];
  const currentParticipantIds = Array.isArray(game.participantIds)
    ? [...game.participantIds]
    : currentParticipants.map(p => p.userId).filter(Boolean);

  const updatedParticipants = [...currentParticipants, newParticipant];
  const updatedParticipantIds = currentParticipantIds.includes(newParticipant.userId)
    ? currentParticipantIds
    : [...currentParticipantIds, newParticipant.userId];

  const maxPlayers = Number(game.maxPlayers || 10);
  const newCount = updatedParticipants.length;

  let newStatus = game.status;
  if (game.status === 'Open' || game.status === 'Almost Full' || game.status === 'Full') {
    newStatus = newCount >= maxPlayers ? 'Full' : (newCount >= maxPlayers - 1 ? 'Almost Full' : 'Open');
  }

  return {
    ...game,
    participants: updatedParticipants,
    participantIds: updatedParticipantIds,
    status: newStatus
  };
}

/**
 * Pure helper to apply participant removal (leaving) to a Game object.
 * Recalculates capacity status (Full -> Almost Full -> Open) and maintains synchronized participantIds.
 */
export function applyGameParticipantLeave(game: Game, userId: string): Game {
  const currentParticipants = Array.isArray(game.participants) ? game.participants : [];
  const updatedParticipants = currentParticipants.filter(p => p.userId !== userId);

  const currentParticipantIds = Array.isArray(game.participantIds)
    ? game.participantIds
    : currentParticipants.map(p => p.userId).filter(Boolean);
  const updatedParticipantIds = currentParticipantIds.filter(id => id !== userId);

  const maxPlayers = Number(game.maxPlayers || 10);
  const newCount = updatedParticipants.length;

  let newStatus = game.status;
  if (game.status === 'Full' || game.status === 'Almost Full' || game.status === 'Open') {
    newStatus = newCount >= maxPlayers ? 'Full' : (newCount >= maxPlayers - 1 ? 'Almost Full' : 'Open');
  }

  return {
    ...game,
    participants: updatedParticipants,
    participantIds: updatedParticipantIds,
    status: newStatus
  };
}

/**
 * Computes the target client-side payment status transition when a participant leaves a game (SEC-12).
 * - unpaid / pending -> 'cancelled'
 * - free game (amountKWD === 0) paid -> 'cancelled'
 * - paid game (amountKWD > 0) -> null (refunds require verified administrator action via /api/admin/update-payment)
 */
export function getLeavePaymentStatusTransition(
  currentStatus: string,
  amountKWD?: number
): 'cancelled' | null {
  const norm = (currentStatus || '').toLowerCase();
  if (norm === 'unpaid' || norm === 'pending') {
    return 'cancelled';
  }
  if (norm === 'paid' && amountKWD === 0) {
    return 'cancelled';
  }
  return null;
}

/**
 * Atomically leaves a game in Cloud Firestore using runTransaction.
 * Enforces:
 * 1. Game exists.
 * 2. The authenticated user is actually a participant.
 * 3. The organizer/host CANNOT leave using this player Leave Game operation.
 * 4. Removes ONLY the participant whose userId matches the authenticated user UID (and deletes /participants/{uid} subdoc).
 * 5. Recalculates currentPlayers and updates status (Full -> Almost Full / Open).
 * 6. Updates updatedAt timestamp atomically.
 */
export async function leaveGameInFirestore(
  gameId: string,
  userId: string,
  serverTimeOffsetMs: number = 0
): Promise<Game> {
  if (!dbInstance) {
    throw new Error('Firestore is not initialized.');
  }
  if (!userId) {
    throw new Error('Valid authenticated user ID is required to leave game.');
  }
  const currentAuthUid = authInstance?.currentUser?.uid;
  if (currentAuthUid && currentAuthUid !== userId) {
    throw new Error('Cannot leave a game on behalf of another user.');
  }

  const gameDocRef = doc(dbInstance, 'games', gameId);
  const participantSubdocRef = doc(dbInstance, 'games', gameId, 'participants', userId);
  const paymentDocRef = doc(dbInstance, 'games', gameId, 'payments', userId);
  const nowISO = new Date().toISOString();
  const authoritativeNowMs = Date.now() + (Number.isFinite(serverTimeOffsetMs) ? serverTimeOffsetMs : 0);

  console.log('[Firestore Leave] Starting atomic leave transaction for game:', {
    gameId,
    userId
  });

  try {
    const updatedGame = await runTransaction(dbInstance, async (transaction) => {
      const [gameSnap, participantSubSnap, paymentSnap] = await Promise.all([
        transaction.get(gameDocRef),
        transaction.get(participantSubdocRef),
        transaction.get(paymentDocRef)
      ]);

      // 1. Confirm game exists
      if (!gameSnap.exists()) {
        throw new Error('Game does not exist or has been removed.');
      }

      const data = gameSnap.data();

      // 1b. Reject leaving if game has ended, been moderated, or was cancelled (read-only)
      if (data.status === 'Cancelled' || data.moderated === true) {
        throw new Error('This game has been cancelled and is read-only.');
      }
      if (data.status === 'Completed' || isGameExpiredKuwait(data, authoritativeNowMs)) {
        throw new Error('This game has already ended and is read-only.');
      }

      // 2. Reject organizer from leaving via normal leave flow
      if (data.organizerId === userId) {
        throw new Error('The game organizer cannot leave the game.');
      }

      // 3. Confirm user is currently a participant
      const currentParticipants: any[] = Array.isArray(data.participants) ? data.participants : [];
      const participantIndex = currentParticipants.findIndex(
        (p: any) => (p.userId === userId || p.id === userId)
      );

      if (participantIndex === -1) {
        throw new Error('You are not currently joined in this game.');
      }

      // 4. Remove ONLY this participant, preserving all other participants
      const updatedParticipants = currentParticipants.filter(
        (p: any) => p.userId !== userId && p.id !== userId
      );

      const maxPlayers = Number(data.maxPlayers || 10);
      const newCount = updatedParticipants.length;
      
      // 5. Status recalculation:
      // If completed or cancelled, keep status.
      // Otherwise: Full if at capacity; Almost Full if at max - 1; Open if below.
      let newStatus = data.status;
      if (data.status === 'Full' || data.status === 'Almost Full' || data.status === 'Open') {
        newStatus = newCount >= maxPlayers ? 'Full' : (newCount >= maxPlayers - 1 ? 'Almost Full' : 'Open');
      }

      // Maintain synchronized participantIds array
      const currentParticipantIds: string[] = Array.isArray(data.participantIds)
        ? data.participantIds
        : currentParticipants.map((p: any) => p.userId || p.id).filter(Boolean);
      const updatedParticipantIds = currentParticipantIds.filter((id: string) => id !== userId);

      // 6. Commit atomic update inside transaction
      transaction.update(gameDocRef, {
        participants: updatedParticipants,
        participantIds: updatedParticipantIds,
        currentPlayers: newCount,
        status: newStatus,
        updatedAt: serverTimestamp(),
        updatedAtISO: nowISO
      });

      // 6a. Remove authoritative UID-keyed participant subdoc if present (SEC-04)
      if (participantSubSnap.exists()) {
        transaction.delete(participantSubdocRef);
      }

      // 6b. Transition unpaid/pending/free payment status to cancelled (SEC-12: never self-refund paid games)
      if (paymentSnap.exists()) {
        const pData = paymentSnap.data();
        const nextPaymentStatus = getLeavePaymentStatusTransition(
          pData.status,
          typeof pData.amountKWD === 'number' ? pData.amountKWD : Number(data.pricePerPlayerKWD ?? 0)
        );
        if (nextPaymentStatus === 'cancelled') {
          transaction.update(paymentDocRef, {
            status: 'cancelled',
            updatedAt: nowISO
          });
        }
      }

      // 7. Atomic Notification Creation for Organizer
      if (data.organizerId && data.organizerId !== userId) {
        const notifsCol = collection(dbInstance!, 'users', data.organizerId, 'notifications');
        // 7. Atomic Notification Creation for Organizer (deterministic ID)
        const leaveNotifRef = doc(notifsCol, `leave_${gameId}_${userId}`);
        const leavingParticipant = currentParticipants.find((p: any) => p.userId === userId || p.id === userId);
        const leavingName = leavingParticipant?.name || 'A player';
        const leavingAvatar = leavingParticipant?.avatar || '';

        transaction.set(leaveNotifRef, {
          id: leaveNotifRef.id,
          userId: data.organizerId,
          type: 'game_leave',
          title: 'Player left',
          body: `${leavingName} left your ${data.sport || 'pickup'} game.`,
          gameId,
          actorId: userId,
          actorName: leavingName,
          actorPhotoURL: leavingAvatar,
          read: false,
          createdAt: serverTimestamp(),
          createdAtISO: nowISO
        });
      }

      console.log('[Firestore Leave] Transaction payload committed:', {
        gameId,
        userId,
        newCount,
        maxPlayers,
        newStatus
      });

      return mapFirestoreDocToGame(gameId, {
        ...data,
        participants: updatedParticipants,
        currentPlayers: newCount,
        status: newStatus,
        updatedAtISO: nowISO
      });
    });

    console.log('[Firestore Leave] Successfully left game in Firestore:', {
      gameId,
      remainingParticipants: updatedGame.participants.length
    });

    return updatedGame;
  } catch (err: any) {
    console.error('[Firestore Leave] Transaction failed:', {
      gameId,
      userId,
      message: err?.message || String(err)
    });
    handleFirestoreError(err, OperationType.UPDATE, `games/${gameId}`);
    throw err;
  }
}

const activeSyncingGameIds = new Set<string>();

/**
 * Atomically and idempotently transitions a genuinely expired game in Cloud Firestore
 * to status 'Completed'.
 *
 * SEC-02 guarantees:
 * - Reads authoritative document inside a transaction before writing.
 * - Never transitions Cancelled, already Completed, moderated, active, or malformed/unmigrated games.
 * - Updates ONLY ['status', 'updatedAt', 'updatedAtISO'] with status == 'Completed' and serverTimestamp().
 * - Deduplicates concurrent triggers and cleanly handles concurrent completion conflicts.
 */
export async function syncExpiredGameInFirestore(
  gameId: string,
  currentStatus?: string,
  serverTimeOffsetMs: number = 0
): Promise<boolean> {
  if (!dbInstance || !gameId) return false;
  if (currentStatus === 'Completed' || currentStatus === 'Cancelled') return false;
  if (activeSyncingGameIds.has(gameId)) return false;
  activeSyncingGameIds.add(gameId);

  const authoritativeNowMs = Date.now() + (Number.isFinite(serverTimeOffsetMs) ? serverTimeOffsetMs : 0);

  try {
    const gameDocRef = doc(dbInstance, 'games', gameId);
    const transitioned = await runTransaction(dbInstance, async (transaction) => {
      const snap = await transaction.get(gameDocRef);
      if (!snap.exists()) return false;

      const data = snap.data();
      // Idempotency: already terminal or not eligible under strict SEC-02 rules
      if (!isGameEligibleForAutoCompletionNow(data, authoritativeNowMs)) {
        return false;
      }

      transaction.update(gameDocRef, {
        status: 'Completed',
        updatedAt: serverTimestamp(),
        updatedAtISO: new Date().toISOString()
      });
      return true;
    });

    if (transitioned) {
      console.log(`[Firestore] Expired game ${gameId} transitioned from ${currentStatus || 'Open'} to Completed.`);
    }
    return transitioned;
  } catch (err) {
    console.warn(`[Firestore] Auto-completion skipped or rejected for game ${gameId}:`, err);
    return false;
  } finally {
    setTimeout(() => activeSyncingGameIds.delete(gameId), 30000);
  }
}

/**
 * Maps a Firestore raw document into the app's Game interface.
 */
export function mapFirestoreDocToGame(id: string, data: Record<string, any>): Game {
  const sport = (data.sport || 'Football') as SportType;
  const area = (data.area || data.governorate || 'Kuwait City') as KuwaitArea;
  const organizerId = data.organizerId || 'organizer';
  const organizerName = data.organizerName || 'Organizer';
  const organizerPhotoURL = data.organizerPhotoURL || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=300&q=80';
  const price = Number(data.pricePerPlayerKWD ?? data.pricePerPlayer ?? 0);
  const totalCost = Number(data.totalCourtCostKWD ?? data.totalCost ?? 0);
  const maxPlayers = Math.max(2, Number(data.maxPlayers || 10));
  const courtName = data.courtName || data.venue || 'Kuwait Sports Venue';
  const skillLevel = (data.skillLevel || 'Intermediate') as SkillLevel;
  const gender = (data.gender || 'Everyone') as GenderPreference;
  const visibility = (data.visibility || 'Public') as GameVisibility;
  const rawStatus = (data.status || 'Open') as GameStatus;
  const isIndoor = Boolean(data.isIndoor ?? data.indoorAC ?? false);

  // Parse createdAt safely
  let createdAtStr = new Date().toISOString();
  if (data.createdAtISO) {
    createdAtStr = data.createdAtISO;
  } else if (data.createdAt && typeof data.createdAt.toDate === 'function') {
    createdAtStr = data.createdAt.toDate().toISOString();
  }

  // Participants mapping with deduplication and safe user fallbacks
  let participants: GameParticipant[] = [];
  const seenUserIds = new Set<string>();

  if (Array.isArray(data.participants) && data.participants.length > 0) {
    for (const p of data.participants) {
      const pid = p.userId || p.id || 'p-unknown';
      if (seenUserIds.has(pid)) continue; // Deduplicate
      seenUserIds.add(pid);

      participants.push({
        userId: pid,
        name: p.name || 'Player',
        username: p.username || (p.name ? p.name.toLowerCase().replace(/\s+/g, '_') : 'player'),
        avatar: p.avatar || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=300&q=80',
        skill: (p.skill || skillLevel) as SkillLevel,
        paymentStatus: p.paymentStatus || 'Paid',
        paidAmountKWD: Number(p.paidAmountKWD ?? price),
        joinedAt: p.joinedAt || 'Joined',
        paymentMethod: p.paymentMethod || 'KNET',
        attendanceConfirmed: Boolean(p.attendanceConfirmed)
      });
    }
  } else {
    // Default organizer is first participant
    seenUserIds.add(organizerId);
    participants = [
      {
        userId: organizerId,
        name: organizerName,
        username: organizerName.toLowerCase().replace(/\s+/g, '_'),
        avatar: organizerPhotoURL,
        skill: skillLevel,
        paymentStatus: 'Paid',
        paidAmountKWD: price,
        joinedAt: 'Host',
        paymentMethod: 'KNET',
        attendanceConfirmed: false
      }
    ];
  }

  // Authoritative participantIds list: exactly matching current participant roster
  const participantIds: string[] = participants.map((p) => p.userId).filter(Boolean);

  // Authoritative status calculation:
  // Cancelled games remain immutable.
  // Expired games in Kuwait automatically transition to Completed.
  // Otherwise, capacity dynamically dictates Full / Almost Full / Open so stale status never breaks joining/leaving.
  let status: GameStatus = rawStatus;
  if (rawStatus !== 'Cancelled') {
    if (rawStatus === 'Completed') {
      status = 'Completed';
    } else {
      const currentCount = participants.length;
      if (currentCount >= maxPlayers) {
        status = 'Full';
      } else if (currentCount >= maxPlayers - 1) {
        status = 'Almost Full';
      } else {
        status = 'Open';
      }
    }
  }

  // Resolve location with full backwards compatibility and dual coordinates + lat/lng
  const resolvedLoc = resolveGameLocation({
    coordinates: data.coordinates,
    latitude: data.latitude,
    longitude: data.longitude,
    area,
    courtName,
    address: data.address,
    locationLabel: data.locationLabel || data.location
  });

  const parsedEndAtMs = parseFirestoreTimestampMs(data.endAt);
  const endAtISO = parsedEndAtMs !== null ? new Date(parsedEndAtMs).toISOString() : undefined;

  return {
    id,
    title: data.title || `${sport} Match`,
    sport,
    date: data.date || new Date().toISOString().split('T')[0],
    startTime: data.startTime || '18:00',
    endTime: data.endTime || '19:30',
    ...(data.endAt !== undefined ? { endAt: data.endAt } : {}),
    ...(endAtISO ? { endAtISO } : {}),
    courtName,
    area,
    address: data.address || '',
    coordinates: resolvedLoc.coordinates,
    latitude: resolvedLoc.latitude,
    longitude: resolvedLoc.longitude,
    locationLabel: data.locationLabel || resolvedLoc.locationLabel,
    bookingRef: data.bookingRef || undefined,
    isIndoor,
    maxPlayers,
    organizer: {
      id: organizerId,
      uid: organizerId,
      name: organizerName,
      username: organizerName.toLowerCase().replace(/\s+/g, '_'),
      avatar: organizerPhotoURL,
      photoURL: organizerPhotoURL,
      area,
      bio: '',
      favoriteSports: [sport],
      skills: { [sport]: skillLevel },
      gamesPlayed: 1,
      gamesHosted: 1,
      attendanceRate: 100,
      isOrganizer: true,
      privacy: { showAge: false, showPhone: false, allowDirectInvites: true }
    },
    participants,
    participantIds,
    totalCourtCostKWD: totalCost,
    pricePerPlayerKWD: price,
    costSharing: data.costSharing ? {
      enabled: Boolean(data.costSharing.enabled),
      methods: Array.isArray(data.costSharing.methods)
        ? data.costSharing.methods
        : (data.costSharing.method ? [data.costSharing.method] : []),
      method: data.costSharing.method || (Array.isArray(data.costSharing.methods) && data.costSharing.methods.length > 0 ? data.costSharing.methods[0] : undefined),
      estimatedShare: data.costSharing.estimatedShare !== undefined ? Number(data.costSharing.estimatedShare) : undefined,
      currency: data.costSharing.currency || 'KWD'
    } : { enabled: false },
    skillLevel,
    gender,
    visibility,
    status,
    moderated: Boolean(data.moderated),
    moderatedAt: data.moderatedAt || undefined,
    moderatedBy: data.moderatedBy || undefined,
    moderationReason: data.moderationReason || undefined,
    description: data.description || '',
    linkedBookingId: data.linkedBookingId || undefined,
    createdAt: createdAtStr,
    cancellationPolicy: data.cancellationPolicy || 'Full refund if cancelled at least 4 hours before kickoff.'
  };
}

/**
 * Fetches a single game from Firestore by ID.
 */
export async function getGameFromFirestore(gameId: string): Promise<Game | null> {
  if (!dbInstance) return null;
  try {
    const gameDocRef = doc(dbInstance, 'games', gameId);
    const snap = await getDoc(gameDocRef);
    if (!snap.exists()) return null;
    return mapFirestoreDocToGame(snap.id, snap.data());
  } catch (err) {
    console.warn(`[Firestore] Failed to get game ${gameId}:`, err);
    return null;
  }
}

/**
 * Atomically updates a game in Cloud Firestore using runTransaction.
 * Enforces:
 * 1. Caller is the authoritative organizer (or admin).
 * 2. Cannot reduce maxPlayers below the current count of joined participants.
 * 3. Validates non-negative price and valid player capacities (2-50).
 * 4. Recalculates status (Full / Almost Full / Open) if capacity changes.
 */
export async function updateGameInFirestore(
  gameId: string,
  updates: Partial<Game>,
  currentUserId: string,
  serverTimeOffsetMs: number = 0
): Promise<Game> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  if (!currentUserId) throw new Error('User must be authenticated to update game details.');

  // SEC-02: Organizers cannot manually force a game into Completed or spoof endAt
  if ((updates as any).status === 'Completed') {
    throw new Error('Organizers cannot manually mark a game as Completed. Games complete automatically after their scheduled end time.');
  }

  const gameDocRef = doc(dbInstance, 'games', gameId);
  const nowISO = new Date().toISOString();
  const authoritativeNowMs = Date.now() + (Number.isFinite(serverTimeOffsetMs) ? serverTimeOffsetMs : 0);

  const updatedGame = await runTransaction(dbInstance, async (transaction) => {
    const gameSnap = await transaction.get(gameDocRef);
    if (!gameSnap.exists()) {
      throw new Error('Game does not exist.');
    }

    const data = gameSnap.data();
    const organizerUid = data.organizerId || (data.organizer && data.organizer.id);

    // Authoritative organizer permission check
    if (organizerUid !== currentUserId) {
      throw new Error('Only the game organizer can edit this game.');
    }

    // Cancelled, completed, expired, or moderated games cannot be reopened or edited
    if (
      data.status === 'Cancelled' ||
      data.status === 'Completed' ||
      data.moderated === true ||
      isGameExpiredKuwait(data, authoritativeNowMs)
    ) {
      throw new Error('This game has ended, been cancelled, or moderated and cannot be edited or reopened.');
    }

    const currentParticipants = Array.isArray(data.participants) ? data.participants : [];
    const currentCount = currentParticipants.length;

    const payload: Record<string, any> = {
      updatedAt: serverTimestamp(),
      updatedAtISO: nowISO
    };

    // Capacity validation & recalculation
    if (updates.maxPlayers !== undefined) {
      const newMax = Number(updates.maxPlayers);
      if (isNaN(newMax) || newMax < 2 || newMax > 50) {
        throw new Error('Max players must be between 2 and 50.');
      }
      if (newMax < currentCount) {
        throw new Error(`Cannot reduce capacity to ${newMax} because ${currentCount} players have already joined.`);
      }
      payload.maxPlayers = newMax;

      // Recalculate status based on new capacity
      if (data.status === 'Open' || data.status === 'Almost Full' || data.status === 'Full') {
        payload.status = currentCount >= newMax ? 'Full' : (currentCount >= newMax - 1 ? 'Almost Full' : 'Open');
      }
    }

    if (updates.pricePerPlayerKWD !== undefined) {
      const newPrice = Number(updates.pricePerPlayerKWD);
      if (isNaN(newPrice) || newPrice < 0) {
        throw new Error('Price per player cannot be negative.');
      }
      payload.pricePerPlayerKWD = newPrice;
      payload.pricePerPlayer = newPrice;
    }

    if (updates.totalCourtCostKWD !== undefined) {
      const newTotal = Number(updates.totalCourtCostKWD);
      if (isNaN(newTotal) || newTotal < 0) {
        throw new Error('Total court cost cannot be negative.');
      }
      payload.totalCourtCostKWD = newTotal;
      payload.totalCost = newTotal;
    }

    if (updates.title !== undefined && updates.title.trim()) {
      const titleMod = moderateText(updates.title);
      if (!titleMod.allowed) {
        throw new Error(titleMod.explanationEn || 'Game title violates community safety guidelines.');
      }
      payload.title = updates.title.trim();
    }
    if (updates.description !== undefined) {
      const descMod = moderateText(updates.description);
      if (!descMod.allowed) {
        throw new Error(descMod.explanationEn || 'Game description violates community safety guidelines.');
      }
      payload.description = updates.description.trim();
    }
    // Li3ib Booking Security: Verify locked court, sport, location, date, and times
    const isLi3ibGame = Boolean(data.linkedBookingId);

    if (isLi3ibGame) {
      if (updates.date !== undefined && updates.date.trim() !== (data.date || '')) {
        throw new Error('Date is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.startTime !== undefined && updates.startTime.trim() !== (data.startTime || '')) {
        throw new Error('Start time is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.endTime !== undefined && updates.endTime.trim() !== (data.endTime || '')) {
        throw new Error('End time is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.courtName !== undefined && updates.courtName.trim() !== (data.courtName || data.venue)) {
        throw new Error('Court/Venue name is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.sport !== undefined && updates.sport !== data.sport) {
        throw new Error('Sport is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.address !== undefined && updates.address.trim() !== (data.address || '')) {
        throw new Error('Address is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.coordinates !== undefined) {
        const origCoords = data.coordinates || { x: 50, y: 50 };
        if (updates.coordinates.x !== origCoords.x || updates.coordinates.y !== origCoords.y) {
          throw new Error('Location coordinates are locked from the original Li3ib booking and cannot be modified.');
        }
      }
      if (updates.latitude !== undefined && data.latitude !== undefined && updates.latitude !== data.latitude) {
        throw new Error('Latitude is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.longitude !== undefined && data.longitude !== undefined && updates.longitude !== data.longitude) {
        throw new Error('Longitude is locked from the original Li3ib booking and cannot be modified.');
      }
      if (updates.linkedBookingId !== undefined && updates.linkedBookingId !== data.linkedBookingId) {
        throw new Error('Li3ib booking reference cannot be altered or detached.');
      }
    } else {
      const scheduleChanged =
        (updates.date !== undefined && updates.date.trim() !== '') ||
        (updates.startTime !== undefined && updates.startTime.trim() !== '') ||
        updates.endTime !== undefined;

      if (scheduleChanged) {
        const nextDate = (updates.date !== undefined && updates.date.trim() ? updates.date : data.date || '').trim();
        const nextStartTime = (updates.startTime !== undefined && updates.startTime.trim() ? updates.startTime : data.startTime || '').trim();
        const rawNextEndTime = updates.endTime !== undefined ? updates.endTime : data.endTime;
        if (!isValidIsoDateString(nextDate)) {
          throw new Error('A valid calendar date (YYYY-MM-DD) is required.');
        }
        if (!isValidTime24String(nextStartTime)) {
          throw new Error('A valid start time (HH:mm) is required.');
        }
        const normalizedNextEndTime = normalizeGameEndTime(nextStartTime, rawNextEndTime);
        if (!normalizedNextEndTime) {
          throw new Error('A valid end time (HH:mm) is required.');
        }
        const nextEndAtDate = computeCanonicalGameEndAtDate(nextDate, nextStartTime, normalizedNextEndTime);
        if (!nextEndAtDate || nextEndAtDate.getTime() <= authoritativeNowMs) {
          throw new Error('Updated match end time must be in the future (Kuwait time).');
        }
        payload.date = nextDate;
        payload.startTime = nextStartTime;
        payload.endTime = normalizedNextEndTime;
        payload.endAt = nextEndAtDate;
      }
      // Ordinary games can update their venue and map location
      if (updates.courtName !== undefined && updates.courtName.trim()) {
        payload.courtName = updates.courtName.trim();
        payload.venue = updates.courtName.trim();
      }
      if (updates.address !== undefined) {
        payload.address = updates.address.trim();
      }
      if (updates.coordinates !== undefined || updates.latitude !== undefined || updates.longitude !== undefined) {
        const resolved = resolveGameLocation({
          coordinates: updates.coordinates ?? data.coordinates,
          latitude: updates.latitude ?? data.latitude,
          longitude: updates.longitude ?? data.longitude,
          area: updates.area ?? data.area,
          courtName: updates.courtName ?? data.courtName,
          address: updates.address ?? data.address,
          locationLabel: updates.locationLabel ?? data.locationLabel
        });
        payload.coordinates = resolved.coordinates;
        payload.latitude = resolved.latitude;
        payload.longitude = resolved.longitude;
        payload.locationLabel = updates.locationLabel || resolved.locationLabel;
      }
    }

    if (updates.area !== undefined && updates.area.trim()) {
      payload.area = updates.area.trim();
    }
    if (updates.description !== undefined) {
      payload.description = updates.description;
    }
    if (updates.costSharing !== undefined) {
      payload.costSharing = {
        enabled: Boolean(updates.costSharing.enabled),
        ...(updates.costSharing.methods ? { methods: updates.costSharing.methods } : {}),
        ...(updates.costSharing.method ? { method: updates.costSharing.method } : {}),
        ...(updates.costSharing.estimatedShare !== undefined ? { estimatedShare: Number(updates.costSharing.estimatedShare) } : {}),
        currency: updates.costSharing.currency || 'KWD'
      };
    }

    transaction.update(gameDocRef, payload);

    return mapFirestoreDocToGame(gameId, {
      ...data,
      ...payload,
      updatedAtISO: nowISO
    });
  });

  // Manage private WAMD details subcollection outside transaction
  if (updates.costSharing !== undefined) {
    if (
      updates.costSharing.enabled &&
      isCostSharingMethodSelected(updates.costSharing, 'wamd') &&
      updates.costSharing.wamdPhoneNumber
    ) {
      try {
        await saveGameWamdDetailsInFirestore({
          gameId,
          hostId: currentUserId,
          wamdPhoneNumber: updates.costSharing.wamdPhoneNumber
        });
      } catch (wamdErr) {
        console.warn('[Firestore] Notice updating WAMD details:', wamdErr);
      }
    } else if (!updates.costSharing.enabled || !isCostSharingMethodSelected(updates.costSharing, 'wamd')) {
      try {
        await deleteGameWamdDetailsInFirestore(gameId);
      } catch (wamdErr) {
        console.warn('[Firestore] Notice cleaning up WAMD details:', wamdErr);
      }
    }
  }

  return updatedGame;
}

/**
 * Administrator Game Editing Capability
 * Allows administrators to edit:
 * - Game name (title) and description
 * - Sport and skill level
 * - Date, time, and duration
 * - Venue and map location
 * - Maximum player capacity (strictly prevented from setting below number of participants)
 * - Game status and visibility
 * - Cost-sharing settings
 * 
 * Synchronizes with Firestore in real time.
 * Enforces booking-related restrictions and logs all admin actions to moderationLogs.
 */
export async function adminEditGameInFirestore(
  gameId: string,
  updates: AdminGameEditInput,
  adminUid: string,
  reason = 'Admin updated match details'
): Promise<Game> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  if (!adminUid) throw new Error('Admin credentials required.');

  const gameDocRef = doc(dbInstance, 'games', gameId);
  const nowISO = new Date().toISOString();

  // Validate moderation on content
  if (updates.title) {
    const mod = moderateText(updates.title);
    if (!mod.allowed) {
      throw new Error(mod.explanationEn || 'Game title violates safety guidelines.');
    }
  }
  if (updates.description) {
    const mod = moderateText(updates.description);
    if (!mod.allowed) {
      throw new Error(mod.explanationEn || 'Game description violates safety guidelines.');
    }
  }

  const updatedGame = await runTransaction(dbInstance, async (transaction) => {
    const gameSnap = await transaction.get(gameDocRef);
    if (!gameSnap.exists()) {
      throw new Error('Game does not exist.');
    }

    const data = gameSnap.data();
    const currentParticipants = Array.isArray(data.participants) ? data.participants : [];
    const currentCount = currentParticipants.length;

    const payload: Record<string, any> = {
      updatedAt: serverTimestamp(),
      updatedAtISO: nowISO
    };

    // Capacity validation: strictly prevent capacity below current participants
    if (updates.maxPlayers !== undefined) {
      const newMax = Number(updates.maxPlayers);
      if (isNaN(newMax) || newMax < 2 || newMax > 50) {
        throw new Error('Max players must be between 2 and 50.');
      }
      if (newMax < currentCount) {
        throw new Error(`Cannot set capacity to ${newMax}: ${currentCount} players are currently registered.`);
      }
      payload.maxPlayers = newMax;
      if (data.status === 'Open' || data.status === 'Almost Full' || data.status === 'Full') {
        payload.status = currentCount >= newMax ? 'Full' : (currentCount >= newMax - 1 ? 'Almost Full' : 'Open');
      }
    }

    if (updates.title !== undefined && updates.title.trim()) {
      payload.title = updates.title.trim();
    }
    if (updates.description !== undefined) {
      payload.description = updates.description.trim();
    }
    if (updates.sport !== undefined) {
      payload.sport = updates.sport;
    }
    if (updates.skillLevel !== undefined) {
      payload.skillLevel = updates.skillLevel;
    }
    if (updates.visibility !== undefined) {
      payload.visibility = updates.visibility;
    }
    if (updates.status !== undefined) {
      payload.status = updates.status;
    }
    if (updates.date !== undefined && updates.date.trim()) {
      payload.date = updates.date.trim();
    }
    if (updates.startTime !== undefined && updates.startTime.trim()) {
      payload.startTime = updates.startTime.trim();
    }
    if (updates.endTime !== undefined && updates.endTime.trim()) {
      payload.endTime = updates.endTime.trim();
    }
    if (
      (updates.date !== undefined && updates.date.trim()) ||
      (updates.startTime !== undefined && updates.startTime.trim()) ||
      (updates.endTime !== undefined && updates.endTime.trim())
    ) {
      const nextDate = (payload.date ?? data.date ?? '').trim();
      const nextStartTime = (payload.startTime ?? data.startTime ?? '').trim();
      const normalizedEndTime = normalizeGameEndTime(nextStartTime, payload.endTime ?? data.endTime);
      if (isValidIsoDateString(nextDate) && isValidTime24String(nextStartTime) && normalizedEndTime) {
        const nextEndAtDate = computeCanonicalGameEndAtDate(nextDate, nextStartTime, normalizedEndTime);
        if (nextEndAtDate) {
          payload.endTime = normalizedEndTime;
          payload.endAt = nextEndAtDate;
        }
      }
    }
    if (updates.courtName !== undefined && updates.courtName.trim()) {
      payload.courtName = updates.courtName.trim();
      payload.venue = updates.courtName.trim();
    }
    if (updates.area !== undefined && updates.area.trim()) {
      payload.area = updates.area.trim();
    }
    if (updates.address !== undefined) {
      payload.address = updates.address.trim();
    }

    if (updates.latitude !== undefined || updates.longitude !== undefined) {
      const resolved = resolveGameLocation({
        latitude: updates.latitude ?? data.latitude,
        longitude: updates.longitude ?? data.longitude,
        area: updates.area ?? data.area,
        courtName: updates.courtName ?? data.courtName,
        address: updates.address ?? data.address
      });
      payload.coordinates = resolved.coordinates;
      payload.latitude = resolved.latitude;
      payload.longitude = resolved.longitude;
    }

    if (updates.pricePerPlayerKWD !== undefined) {
      const price = Math.max(0, Number(updates.pricePerPlayerKWD));
      payload.pricePerPlayerKWD = price;
      payload.pricePerPlayer = price;
    }
    if (updates.totalCourtCostKWD !== undefined) {
      const total = Math.max(0, Number(updates.totalCourtCostKWD));
      payload.totalCourtCostKWD = total;
      payload.totalCost = total;
    }

    if (updates.costSharing !== undefined) {
      payload.costSharing = {
        enabled: Boolean(updates.costSharing.enabled),
        methods: updates.costSharing.methods || [],
        method: updates.costSharing.method,
        estimatedShare: updates.costSharing.estimatedShare !== undefined ? Number(updates.costSharing.estimatedShare) : undefined,
        currency: updates.costSharing.currency || 'KWD'
      };
    }

    transaction.update(gameDocRef, payload);

    return mapFirestoreDocToGame(gameId, {
      ...data,
      ...payload,
      updatedAtISO: nowISO
    });
  });

  // Handle WAMD phone number in cost sharing subcollection if specified
  if (updates.costSharing?.enabled && isCostSharingMethodSelected(updates.costSharing, 'wamd') && updates.costSharing.wamdPhoneNumber) {
    try {
      await saveGameWamdDetailsInFirestore({
        gameId,
        hostId: updatedGame.organizer.id || adminUid,
        wamdPhoneNumber: updates.costSharing.wamdPhoneNumber
      });
    } catch (wErr) {
      console.warn('[Admin Edit Game] Notice saving WAMD details:', wErr);
    }
  }

  // Audit Logging
  try {
    await logModerationAction({
      action: 'edit_game',
      targetType: 'game',
      targetId: gameId,
      reason,
      modifiedFields: Object.keys(updates)
    });
  } catch (logErr) {
    console.warn('[Admin Edit Game] Failed to write audit log:', logErr);
  }

  return updatedGame;
}

/**
 * Administrator Player Profile Moderation Capability
 * Strictly permits editing of only public, non-sensitive content:
 * - Display name (name)
 * - Bio
 * - Public profile picture (avatar / photoURL)
 * - Favorite sports (favoriteSports)
 * - Public skill levels (skills)
 *
 * Strictly prohibits access to:
 * - Email, phone, passwords, auth info, private documents, payment info, account settings, age/dob.
 * Logs all actions with admin UID, target ID, timestamp, and modified field names.
 */
export async function adminModeratePlayerProfileInFirestore(
  targetUserId: string,
  updates: AdminProfileModerationInput,
  adminUid: string,
  reason = 'Admin moderated public profile content'
): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  if (!adminUid) throw new Error('Admin credentials required.');
  if (!targetUserId) throw new Error('Target user ID is required.');

  // Strict field isolation: reject any sensitive or private fields
  const allowedKeys = new Set(['name', 'nameAr', 'username', 'bio', 'avatar', 'favoriteSports', 'skills']);
  const requestedKeys = Object.keys(updates);
  const forbiddenKeys = requestedKeys.filter(k => !allowedKeys.has(k));
  if (forbiddenKeys.length > 0) {
    throw new Error(`Security Exception: Administrators are prohibited from modifying non-public fields: ${forbiddenKeys.join(', ')}`);
  }

  const payload: Record<string, any> = {
    updatedAt: new Date().toISOString()
  };

  let validatedNewUsername: { displayUsername: string; normalized: string } | null = null;
  if (updates.username !== undefined) {
    const validation = validateUsernameFormat(updates.username);
    if (!validation.valid) {
      throw new Error(validation.errorEn || 'Invalid username format.');
    }
    const mod = moderateText(validation.displayUsername);
    if (!mod.allowed) {
      throw new Error(mod.explanationEn || 'Username violates safety guidelines.');
    }
    validatedNewUsername = {
      displayUsername: validation.displayUsername,
      normalized: validation.normalized
    };
  }

  if (updates.name !== undefined) {
    const mod = moderateText(updates.name);
    if (!mod.allowed) {
      throw new Error(mod.explanationEn || 'Display name violates safety guidelines.');
    }
    payload.name = updates.name.trim();
  }

  if (updates.nameAr !== undefined) {
    if (updates.nameAr.trim()) {
      const mod = moderateText(updates.nameAr);
      if (!mod.allowed) {
        throw new Error(mod.explanationEn || 'Arabic name violates safety guidelines.');
      }
      payload.nameAr = updates.nameAr.trim();
    } else {
      payload.nameAr = '';
    }
  }

  if (updates.bio !== undefined) {
    const mod = moderateText(updates.bio);
    if (!mod.allowed) {
      throw new Error(mod.explanationEn || 'Bio violates safety guidelines.');
    }
    payload.bio = updates.bio.trim();
  }

  if (updates.avatar !== undefined) {
    // If empty string or removed, reset to neutral default silhouette
    payload.avatar = updates.avatar.trim() || DEFAULT_GUEST_AVATAR;
    payload.photoURL = updates.avatar.trim() || DEFAULT_GUEST_AVATAR;
  }

  if (updates.favoriteSports !== undefined && Array.isArray(updates.favoriteSports)) {
    payload.favoriteSports = updates.favoriteSports;
  }

  if (updates.skills !== undefined && typeof updates.skills === 'object') {
    payload.skills = updates.skills;
  }

  // SEC-17: If username is changed, perform username check + old release (ownership-verified)
  // + new claim + user profile update atomically inside ONE Firestore transaction.
  if (validatedNewUsername) {
    await reserveOrUpdateUsername(targetUserId, validatedNewUsername.displayUsername, undefined, payload);
  } else {
    const userDocRef = doc(dbInstance, 'users', targetUserId);
    await updateDoc(userDocRef, sanitizeFirestoreData(payload));
  }

  // Write immutable audit log
  try {
    await logModerationAction({
      action: 'moderate_profile',
      targetType: 'user',
      targetId: targetUserId,
      reason,
      modifiedFields: requestedKeys,
      outcome: 'success'
    });
  } catch (logErr) {
    console.warn('[Admin Profile Moderation] Notice logging moderation action:', logErr);
  }
}

/**
 * Cancels a game in Cloud Firestore using runTransaction.
 * Enforces:
 * 1. Caller is the authoritative organizer (or admin).
 * 2. Marks status as 'Cancelled'.
 * 3. Appends cancellation reason if provided.
 */
export async function cancelGameInFirestore(
  gameId: string,
  currentUserId: string,
  reason?: string,
  serverTimeOffsetMs: number = 0
): Promise<Game> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  if (!currentUserId) throw new Error('User must be authenticated to cancel a game.');

  const gameDocRef = doc(dbInstance, 'games', gameId);
  const nowISO = new Date().toISOString();
  const authoritativeNowMs = Date.now() + (Number.isFinite(serverTimeOffsetMs) ? serverTimeOffsetMs : 0);

  const cancelledGame = await runTransaction(dbInstance, async (transaction) => {
    const gameSnap = await transaction.get(gameDocRef);
    if (!gameSnap.exists()) {
      throw new Error('Game does not exist.');
    }

    const data = gameSnap.data();
    const organizerUid = data.organizerId || (data.organizer && data.organizer.id);

    // Verify organizer permissions
    if (organizerUid !== currentUserId) {
      throw new Error('Only the organizer can cancel this game.');
    }

    if (data.status === 'Cancelled') {
      throw new Error('This game is already cancelled.');
    }
    if (data.status === 'Completed' || data.moderated === true || isGameExpiredKuwait(data, authoritativeNowMs)) {
      throw new Error('This game has already ended and cannot be cancelled.');
    }

    const cancellationNotice = reason ? ` [Cancelled: ${reason}]` : ' [Cancelled]';
    const updatedDesc = data.description ? `${data.description}${cancellationNotice}` : cancellationNotice.trim();

    transaction.update(gameDocRef, {
      status: 'Cancelled',
      description: updatedDesc,
      updatedAt: serverTimestamp(),
      updatedAtISO: nowISO
    });

    return mapFirestoreDocToGame(gameId, {
      ...data,
      status: 'Cancelled',
      description: updatedDesc,
      updatedAtISO: nowISO
    });
  });

  return cancelledGame;
}

/**
 * Deletes a game in Cloud Firestore.
 * Caller must be the organizer of an active non-expired game, or an admin.
 */
export async function deleteGameInFirestore(
  gameId: string,
  currentUserId: string,
  serverTimeOffsetMs: number = 0
): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  if (!currentUserId) throw new Error('User must be authenticated to delete a game.');

  const gameDocRef = doc(dbInstance, 'games', gameId);
  const snap = await getDoc(gameDocRef);
  if (!snap.exists()) return;

  const data = snap.data();
  const organizerUid = data.organizerId || (data.organizer && data.organizer.id);
  const isAdminUser = await checkIsAdminInFirestore();
  if (!isAdminUser && organizerUid !== currentUserId) {
    throw new Error('Only the organizer can delete this game.');
  }

  const authoritativeNowMs = Date.now() + (Number.isFinite(serverTimeOffsetMs) ? serverTimeOffsetMs : 0);
  if (
    !isAdminUser &&
    (data.status === 'Cancelled' ||
      data.status === 'Completed' ||
      data.moderated === true ||
      isGameExpiredKuwait(data, authoritativeNowMs))
  ) {
    throw new Error('Ended, cancelled, or moderated games cannot be deleted.');
  }

  await deleteDoc(gameDocRef);
}

/**
 * Attaches a real-time onSnapshot listener for discoverable games (status == "Open").
 * Returns an Unsubscribe function to cleanly detach when component unmounts.
 */
export function subscribeToDiscoverGames(
  onData: (games: Game[]) => void,
  onError: (err: any) => void
): Unsubscribe {
  if (!dbInstance) {
    const error = new Error('Firestore is not initialized.');
    console.error('[Firestore Discover]', error);
    onError(error);
    return () => {};
  }

  console.log('[Firestore Discover] Attaching onSnapshot listener for games (status in ["Open", "Almost Full", "Full"])...');
  const gamesCol = collection(dbInstance, 'games');
  // Bounded query limit of 60 items prevents uncontrolled full-collection reads
  const q = query(gamesCol, where('status', 'in', ['Open', 'Almost Full', 'Full']), limit(60));

  const unsubscribe = onSnapshot(
    q,
    (snapshot) => {
      console.log(`[Firestore Discover] Real-time snapshot received: ${snapshot.docs.length} raw games`);
      
      const activeGames: Game[] = [];
      const expiredToSync: { id: string; rawStatus: string }[] = [];

      for (const docSnap of snapshot.docs) {
        const rawData = docSnap.data();
        const mapped = mapFirestoreDocToGame(docSnap.id, rawData);
        const expired = isGameExpiredKuwait({
          date: mapped.date,
          startTime: mapped.startTime,
          endTime: mapped.endTime,
          endAt: rawData.endAt,
          status: rawData.status
        });

        // Past games, Completed games, Cancelled games, and moderated games are strictly excluded from Discover and Map
        if (expired || mapped.status === 'Completed' || mapped.status === 'Cancelled' || mapped.moderated) {
          if (authInstance?.currentUser?.uid && isGameEligibleForAutoCompletionNow(rawData)) {
            expiredToSync.push({ id: docSnap.id, rawStatus: rawData.status });
          }
          continue;
        }

        activeGames.push(mapped);
      }

      // Automatically transition eligible expired games to Completed in Firestore (only when signed in)
      if (expiredToSync.length > 0 && authInstance?.currentUser?.uid) {
        for (const item of expiredToSync) {
          syncExpiredGameInFirestore(item.id, item.rawStatus).catch(err => {
            console.warn(`[Firestore Discover] Auto-transition notice for expired game ${item.id}:`, err);
          });
        }
      }

      // Client-side sort: date (ascending), then startTime (ascending)
      activeGames.sort((a, b) => {
        const dateCmp = (a.date || '').localeCompare(b.date || '');
        if (dateCmp !== 0) return dateCmp;
        return (a.startTime || '').localeCompare(b.startTime || '');
      });
      onData(activeGames);
    },
    (err: any) => {
      console.error('[Firestore Discover] Real-time listener error:', {
        code: err?.code,
        message: err?.message || String(err)
      });
      onError(err);
      try {
        handleFirestoreError(err, OperationType.LIST, 'games');
      } catch (e) {
        // Logged to console as required by Firebase guidelines
      }
    }
  );

  return unsubscribe;
}

/**
 * Evaluates whether a game's scheduled end time in Kuwait has passed,
 * or if it is marked Completed/Cancelled.
 */
export function isGamePast(game: { date?: string; startTime?: string; endTime?: string; status?: GameStatus }): boolean {
  return isGameExpiredKuwait(game);
}

/**
 * Attaches real-time listeners for the authenticated user's games (as organizer or participant).
 * Uses Firestore onSnapshot listeners:
 * 1. Query games organized by the user (organizerId == userId) across all statuses.
 * 2. Query games to match embedded participant entries (participants.userId == userId).
 * Merges the results by game ID, removes duplicates, and provides a continuous synchronized stream.
 */
export function subscribeToMyGames(
  userId: string,
  onGames: (games: Game[]) => void,
  onError: (err: any) => void
): Unsubscribe {
  if (!dbInstance) {
    const error = new Error('Firestore is not initialized.');
    console.error('[Firestore MyGames]', error);
    onError(error);
    return () => {};
  }

  if (!userId) {
    setTimeout(() => onGames([]), 0);
    return () => {};
  }

  console.log(`[Firestore MyGames] Setting up real-time listener for user: ${userId}`);

  let organizedGames: Game[] = [];
  let participantGames: Game[] = [];

  const emitMerged = () => {
    // Deduplicate by game ID
    const gamesMap = new Map<string, Game>();
    for (const g of organizedGames) {
      gamesMap.set(g.id, g);
    }
    for (const g of participantGames) {
      if (!gamesMap.has(g.id)) {
        gamesMap.set(g.id, g);
      }
    }
    const mergedList = Array.from(gamesMap.values());
    console.log(`[Firestore MyGames] Emitting ${mergedList.length} games for user ${userId}`);
    onGames(mergedList);
  };

  const gamesCol = collection(dbInstance, 'games');

  // Query 1: Games organized by the user (bounded to 50 items)
  const qOrganizer = query(gamesCol, where('organizerId', '==', userId), limit(50));

  // Query 2: Games where user is a participant using server-side array-contains (bounded to 50 items)
  const qParticipants = query(gamesCol, where('participantIds', 'array-contains', userId), limit(50));

  const unsubOrg = onSnapshot(
    qOrganizer,
    (snapshot) => {
      organizedGames = snapshot.docs.map(docSnap => 
        mapFirestoreDocToGame(docSnap.id, docSnap.data())
      );
      emitMerged();
    },
    (err: any) => {
      console.error('[Firestore MyGames] Organizer query error:', err);
      onError(err);
      try {
        handleFirestoreError(err, OperationType.LIST, 'games');
      } catch (e) {
        // Logged
      }
    }
  );

  const unsubPart = onSnapshot(
    qParticipants,
    (snapshot) => {
      participantGames = snapshot.docs.map(docSnap => 
        mapFirestoreDocToGame(docSnap.id, docSnap.data())
      );
      emitMerged();
    },
    (err: any) => {
      console.error('[Firestore MyGames] Participant query error:', err);
      onError(err);
      try {
        handleFirestoreError(err, OperationType.LIST, 'games');
      } catch (e) {
        // Logged
      }
    }
  );

  return () => {
    unsubOrg();
    unsubPart();
  };
}

/**
 * Calculates factual activity and participation statistics from a list of games for a given user.
 * Avoids double-counting, distinguishes upcoming vs past, identifies sports played, and sorts recent activities.
 */
export function calculatePlayerActivityStats(
  userId: string,
  userGames: Game[]
): PlayerActivityStats {
  if (!userId || !userGames || userGames.length === 0) {
    return {
      gamesPlayed: 0,
      gamesHosted: 0,
      upcomingGames: 0,
      sportsPlayed: [],
      recentActivities: []
    };
  }

  // Deduplicate games by game ID
  const uniqueGamesMap = new Map<string, Game>();
  for (const g of userGames) {
    if (g && g.id) {
      uniqueGamesMap.set(g.id, g);
    }
  }

  const allGames = Array.from(uniqueGamesMap.values());
  let gamesHostedCount = 0;
  let gamesPlayedCount = 0;
  let upcomingGamesCount = 0;
  const sportsPlayedSet = new Set<SportType>();
  const activityItems: PlayerActivityItem[] = [];

  for (const game of allGames) {
    const isOrg = game.organizer?.id === userId || (game as any).organizerId === userId;
    const isParticipant = isOrg || (
      Array.isArray(game.participantIds)
        ? game.participantIds.includes(userId)
        : Array.isArray(game.participants) && game.participants.some(p => p.userId === userId || (p as any).id === userId)
    );

    if (!isParticipant) continue;

    // Hosted calculation (all unique games where user is organizer)
    if (isOrg) {
      gamesHostedCount++;
    }

    const past = isGamePast(game);
    const isCancelled = game.status === 'Cancelled';

    if (past) {
      // Completed / Played game (past date/time)
      if (!isCancelled) {
        gamesPlayedCount++;
        if (game.sport) {
          sportsPlayedSet.add(game.sport);
        }
        activityItems.push({
          gameId: game.id,
          sport: game.sport,
          role: isOrg ? 'hosted' : 'played',
          date: game.date,
          startTime: game.startTime,
          courtName: game.courtName,
          area: game.area as KuwaitArea,
          title: game.title
        });
      }
    } else {
      // Upcoming game: not past and not cancelled
      if (!isCancelled) {
        upcomingGamesCount++;
        // Include upcoming in recent activities if relevant or show latest
        activityItems.push({
          gameId: game.id,
          sport: game.sport,
          role: isOrg ? 'hosted' : 'played',
          date: game.date,
          startTime: game.startTime,
          courtName: game.courtName,
          area: game.area as KuwaitArea,
          title: game.title
        });
      }
    }
  }

  // Sort activities newest date first
  activityItems.sort((a, b) => {
    const dateCmp = (b.date || '').localeCompare(a.date || '');
    if (dateCmp !== 0) return dateCmp;
    return (b.startTime || '').localeCompare(a.startTime || '');
  });

  // Limit to approximately 5 most recent activities
  const recentActivities = activityItems.slice(0, 5);

  return {
    gamesPlayed: gamesPlayedCount,
    gamesHosted: gamesHostedCount,
    upcomingGames: upcomingGamesCount,
    sportsPlayed: Array.from(sportsPlayedSet),
    recentActivities
  };
}

/**
 * Targeted query to fetch games hosted or joined by a specific user from Firestore.
 * Does NOT download the entire games collection.
 * Reusable for public profiles and current user profile alike.
 */
export async function getPlayerActivityFromFirestore(userId: string): Promise<PlayerActivityStats> {
  if (!dbInstance) {
    throw new Error('Firestore is not initialized.');
  }

  if (!userId) {
    return {
      gamesPlayed: 0,
      gamesHosted: 0,
      upcomingGames: 0,
      sportsPlayed: [],
      recentActivities: []
    };
  }

  console.log(`[Firestore PlayerActivity] Executing targeted query for user: ${userId}`);

  const gamesCol = collection(dbInstance, 'games');

  // Query 1: Games organized by user
  const qOrganizer = query(gamesCol, where('organizerId', '==', userId));

  // Query 2: Games where user is in participantIds
  const qParticipants = query(gamesCol, where('participantIds', 'array-contains', userId));

  try {
    const [snapOrg, snapPart] = await Promise.all([
      getDocs(qOrganizer),
      getDocs(qParticipants)
    ]);

    const deduplicatedGames = new Map<string, Game>();

    snapOrg.docs.forEach(docSnap => {
      deduplicatedGames.set(docSnap.id, mapFirestoreDocToGame(docSnap.id, docSnap.data()));
    });

    snapPart.docs.forEach(docSnap => {
      if (!deduplicatedGames.has(docSnap.id)) {
        deduplicatedGames.set(docSnap.id, mapFirestoreDocToGame(docSnap.id, docSnap.data()));
      }
    });

    const userGames = Array.from(deduplicatedGames.values());
    console.log(`[Firestore PlayerActivity] Retrieved ${userGames.length} unique games for user ${userId}`);

    return calculatePlayerActivityStats(userId, userGames);
  } catch (err: any) {
    console.error(`[Firestore PlayerActivity] Failed to fetch activity for user ${userId}:`, err);
    handleFirestoreError(err, OperationType.LIST, 'games');
    throw err;
  }
}

/**
 * Maps a raw Firestore chat message document to the application ChatMessage interface.
 */
export function mapRawDocToChatMessage(docId: string, gameId: string, data: Record<string, any>): ChatMessage {
  let formattedTime = 'Just now';
  let dateObj: Date | null = null;

  if (data.createdAt && typeof data.createdAt.toDate === 'function') {
    dateObj = data.createdAt.toDate();
  } else if (data.createdAtISO) {
    dateObj = new Date(data.createdAtISO);
  } else if (data.createdAt instanceof Date) {
    dateObj = data.createdAt;
  }

  if (dateObj && !isNaN(dateObj.getTime())) {
    formattedTime = dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  const avatar = data.senderPhotoURL || data.senderAvatar || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=300&q=80';

  return {
    id: docId,
    gameId: data.gameId || gameId,
    senderId: data.senderId,
    senderName: data.senderName || 'Player',
    senderAvatar: avatar,
    senderPhotoURL: avatar,
    text: data.text || '',
    timestamp: formattedTime,
    createdAtISO: (dateObj && !isNaN(dateObj.getTime())) ? dateObj.toISOString() : (data.createdAtISO || new Date().toISOString()),
    isAnnouncement: Boolean(data.isAnnouncement)
  };
}

/**
 * Sorts chat messages chronologically (oldest first, newest last).
 */
export function sortChatMessagesChronologically(messages: ChatMessage[]): ChatMessage[] {
  return [...messages].sort((a, b) => (a.createdAtISO || '').localeCompare(b.createdAtISO || ''));
}

/**
 * Attaches a real-time listener for chat messages in a specific game's subcollection (/games/{gameId}/messages).
 * Returns an Unsubscribe function to cleanly detach when the chat closes or game changes.
 */
export function subscribeToGameChat(
  gameId: string,
  onMessages: (messages: ChatMessage[]) => void,
  onError: (err: any) => void
): Unsubscribe {
  if (!dbInstance) {
    const error = new Error('Firestore is not initialized.');
    console.error('[Firestore GameChat]', error);
    onError(error);
    return () => {};
  }

  if (!gameId) {
    setTimeout(() => onMessages([]), 0);
    return () => {};
  }

  console.log(`[Firestore GameChat] Subscribing to messages for game: ${gameId}`);
  const messagesCol = collection(dbInstance, 'games', gameId, 'messages');
  // Load newest 100 messages using descending createdAt order and limit(100)
  const q = query(messagesCol, orderBy('createdAt', 'desc'), limit(100));

  const unsubscribe = onSnapshot(
    q,
    { includeMetadataChanges: true },
    (snapshot) => {
      const messages: ChatMessage[] = snapshot.docs.map(docSnap => {
        return mapRawDocToChatMessage(docSnap.id, gameId, docSnap.data());
      });

      // Reverse and sort into chronological order (oldest first, newest last) before passing to the UI
      onMessages(sortChatMessagesChronologically(messages));
    },
    (err: any) => {
      console.error(`[Firestore GameChat] Listener error for game ${gameId}:`, err);
      onError(err);
      try {
        handleFirestoreError(err, OperationType.LIST, `games/${gameId}/messages`);
      } catch (e) {
        // Logged
      }
    }
  );

  return unsubscribe;
}

/**
 * Sends a real-time message to a game's messages subcollection in Cloud Firestore.
 */
export async function sendGameChatMessage(
  gameId: string,
  message: {
    text: string;
    isAnnouncement?: boolean;
    senderName?: string;
    senderPhotoURL?: string;
  }
): Promise<string> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  const currentUser = authInstance?.currentUser;
  if (!currentUser?.uid) {
    throw new Error('User must be authenticated to send messages.');
  }
  if (!message.text?.trim()) {
    throw new Error('Message text cannot be empty.');
  }

  // 1. Centralized Content Moderation
  const modResult = moderateText(message.text);
  if (!modResult.allowed) {
    throw new Error(modResult.explanationEn || 'Message violates community safety guidelines.');
  }

  // 2. Anti-Spam and Rate Limiting
  const rateResult = checkRateLimitAndSpam(currentUser.uid, message.text);
  if (!rateResult.allowed) {
    throw new Error(rateResult.explanationEn || 'Message rate limit exceeded. Please wait a moment.');
  }

  // 3. Game Status Check: Cancelled and Completed games are read-only
  const gameDocRef = doc(dbInstance, 'games', gameId);
  const gameSnap = await getDoc(gameDocRef);
  if (!gameSnap.exists()) {
    throw new Error('Game does not exist or has been removed.');
  }
  const gameData = gameSnap.data();
  const isAdminUser = await checkIsAdminInFirestore();
  if (!isAdminUser && (gameData.status === 'Cancelled' || gameData.status === 'Completed' || gameData.moderated === true || isGameExpiredKuwait(gameData))) {
    throw new Error('This game has ended or was cancelled. Sending messages is disabled.');
  }

  const messagesCol = collection(dbInstance, 'games', gameId, 'messages');
  const newMsgDocRef = doc(messagesCol);
  const nowISO = new Date().toISOString();

  const msgPayload: Record<string, any> = {
    id: newMsgDocRef.id,
    gameId: gameId,
    senderId: currentUser.uid,
    senderName: message.senderName || currentUser.displayName || (currentUser.email ? currentUser.email.split('@')[0] : 'Athlete'),
    senderPhotoURL: message.senderPhotoURL || currentUser.photoURL || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=300&q=80',
    text: message.text.trim(),
    isAnnouncement: Boolean(message.isAnnouncement),
    createdAt: serverTimestamp(),
    createdAtISO: nowISO
  };

  try {
    await setDoc(newMsgDocRef, msgPayload);

    // Fan-out notifications to other current participants and organizer
    try {
      const gameSnap = await getDoc(doc(dbInstance, 'games', gameId));
      if (gameSnap.exists()) {
        const gameData = gameSnap.data();
        const organizerUid = gameData.organizerId || (gameData.organizer && gameData.organizer.id) || '';
        const participantIds: string[] = Array.isArray(gameData.participantIds)
          ? gameData.participantIds
          : (Array.isArray(gameData.participants) ? gameData.participants.map((p: any) => p.userId || p.id).filter(Boolean) : []);

        const candidateRecipients = Array.from(new Set([organizerUid, ...participantIds]))
          .filter(uid => uid && uid !== currentUser.uid);

        const shortBody = msgPayload.text.length > 80 ? msgPayload.text.slice(0, 77) + '...' : msgPayload.text;

        // Parallelize block checks and notification creation across recipients to prevent serial latency
        await Promise.allSettled(
          candidateRecipients.map(async (recipientId) => {
            try {
              const blockRef1 = doc(dbInstance!, 'users', currentUser.uid, 'blocked', recipientId);
              const blockRef2 = doc(dbInstance!, 'users', recipientId, 'blocked', currentUser.uid);
              const [b1, b2] = await Promise.all([getDoc(blockRef1), getDoc(blockRef2)]);
              if (b1.exists() || b2.exists()) return;

              await createNotification({
                id: `chat_${newMsgDocRef.id}_${recipientId}`,
                userId: recipientId,
                type: 'chat_message',
                title: `Match Chat: ${gameData.title || 'Pickup Match'}`,
                body: `${msgPayload.senderName}: ${shortBody}`,
                gameId,
                actorId: currentUser.uid,
                actorName: msgPayload.senderName,
                actorPhotoURL: msgPayload.senderPhotoURL
              });
            } catch (notifErr) {
              console.warn(`[Firestore GameChat] Could not dispatch chat notification to ${recipientId}:`, notifErr);
            }
          })
        );
      }
    } catch (fanoutErr) {
      console.warn('[Firestore GameChat] Notice during chat notification fan-out:', fanoutErr);
    }

    return newMsgDocRef.id;
  } catch (err: any) {
    console.error(`[Firestore GameChat] Failed to send message to game ${gameId}:`, err);
    handleFirestoreError(err, OperationType.CREATE, `games/${gameId}/messages/${newMsgDocRef.id}`);
  }
}

/**
 * Attaches a real-time onSnapshot listener for the user's notifications.
 * Queries /users/{userId}/notifications ordered by createdAt descending, limited to 50 items.
 */
export function subscribeToNotifications(
  userId: string,
  onNotifications: (notifications: AppNotification[]) => void,
  onError: (err: any) => void
): Unsubscribe {
  if (!dbInstance) {
    const error = new Error('Firestore is not initialized.');
    console.error('[Firestore Notifications]', error);
    onError(error);
    return () => {};
  }

  if (!userId) {
    setTimeout(() => onNotifications([]), 0);
    return () => {};
  }

  console.log(`[Firestore Notifications] Subscribing to notifications for user: ${userId}`);
  const notifsCol = collection(dbInstance, 'users', userId, 'notifications');
  const q = query(notifsCol, orderBy('createdAt', 'desc'), limit(50));

  const unsubscribe = onSnapshot(
    q,
    { includeMetadataChanges: true },
    (snapshot) => {
      const notifications: AppNotification[] = snapshot.docs.map(docSnap => {
        const data = docSnap.data();
        let formattedTime = 'Just now';
        let dateObj: Date | null = null;

        if (data.createdAt && typeof data.createdAt.toDate === 'function') {
          dateObj = data.createdAt.toDate();
        } else if (data.createdAtISO) {
          dateObj = new Date(data.createdAtISO);
        } else if (data.createdAt instanceof Date) {
          dateObj = data.createdAt;
        }

        if (dateObj && !isNaN(dateObj.getTime())) {
          const diffMs = Date.now() - dateObj.getTime();
          const diffMins = Math.floor(diffMs / 60000);
          const diffHours = Math.floor(diffMs / 3600000);
          const diffDays = Math.floor(diffMs / 86400000);

          if (diffMins < 1) formattedTime = 'Just now';
          else if (diffMins < 60) formattedTime = `${diffMins}m ago`;
          else if (diffHours < 24) formattedTime = `${diffHours}h ago`;
          else if (diffDays === 1) formattedTime = 'Yesterday';
          else formattedTime = `${diffDays}d ago`;
        }

        const bodyText = data.body || data.message || '';

        return {
          id: docSnap.id,
          userId: data.userId || userId,
          type: (data.type || 'game_join') as NotificationType,
          title: data.title || 'Notification',
          titleAr: data.titleAr || undefined,
          body: bodyText,
          message: bodyText,
          messageAr: data.messageAr || undefined,
          timestamp: formattedTime,
          gameId: data.gameId || undefined,
          actorId: data.actorId || undefined,
          actorName: data.actorName || undefined,
          actorPhotoURL: data.actorPhotoURL || undefined,
          read: Boolean(data.read),
          createdAtISO: dateObj ? dateObj.toISOString() : (data.createdAtISO || new Date().toISOString())
        };
      });

      onNotifications(notifications);
    },
    (err: any) => {
      console.error(`[Firestore Notifications] Listener error for user ${userId}:`, err);
      onError(err);
      try {
        handleFirestoreError(err, OperationType.LIST, `users/${userId}/notifications`);
      } catch (e) {
        // Logged
      }
    }
  );

  return unsubscribe;
}

/**
 * Marks a specific notification as read in Cloud Firestore.
 */
export async function markNotificationAsRead(userId: string, notificationId: string): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  if (!userId || !notificationId) return;

  const notifRef = doc(dbInstance, 'users', userId, 'notifications', notificationId);
  try {
    await updateDoc(notifRef, {
      read: true,
      updatedAt: serverTimestamp(),
      updatedAtISO: new Date().toISOString()
    });
  } catch (err: any) {
    console.error(`[Firestore Notifications] Failed to mark notification ${notificationId} as read:`, err);
    handleFirestoreError(err, OperationType.UPDATE, `users/${userId}/notifications/${notificationId}`);
  }
}

/**
 * Marks all unread notifications for a user as read using atomic writeBatch.
 */
export async function markAllNotificationsAsRead(userId: string): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  if (!userId) return;

  const notifsCol = collection(dbInstance, 'users', userId, 'notifications');
  const q = query(notifsCol, where('read', '==', false), limit(50));

  try {
    const unreadSnap = await getDocs(q);
    if (unreadSnap.empty) return;

    const batch = writeBatch(dbInstance);
    const nowISO = new Date().toISOString();
    unreadSnap.docs.forEach(docSnap => {
      batch.update(docSnap.ref, {
        read: true,
        updatedAt: serverTimestamp(),
        updatedAtISO: nowISO
      });
    });
    await batch.commit();
  } catch (err: any) {
    console.error(`[Firestore Notifications] Failed to mark all notifications as read for ${userId}:`, err);
    handleFirestoreError(err, OperationType.UPDATE, `users/${userId}/notifications`);
  }
}

/**
 * Filters and deduplicates candidate notification recipients, excluding the actor.
 */
export function filterNotificationRecipients(candidateUserIds: (string | undefined | null)[], actorUserId?: string): string[] {
  const unique = Array.from(new Set(candidateUserIds.filter((id): id is string => Boolean(id))));
  if (!actorUserId) return unique;
  return unique.filter(id => id !== actorUserId);
}

/**
 * Creates a notification in a user's notification subcollection in Cloud Firestore.
 */
export async function createNotification(notification: {
  id?: string;
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  gameId?: string;
  actorId?: string;
  actorName?: string;
  actorPhotoURL?: string;
}): Promise<string> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  if (!notification.userId) throw new Error('Target userId is required for notification.');

  const notifsCol = collection(dbInstance, 'users', notification.userId, 'notifications');
  const targetDocRef = notification.id ? doc(notifsCol, notification.id) : doc(notifsCol);
  const nowISO = new Date().toISOString();

  const payload: Record<string, any> = {
    id: targetDocRef.id,
    userId: notification.userId,
    type: notification.type,
    title: notification.title.trim(),
    body: notification.body.trim(),
    read: false,
    createdAt: serverTimestamp(),
    createdAtISO: nowISO
  };

  if (notification.gameId) payload.gameId = notification.gameId;
  if (notification.actorId) payload.actorId = notification.actorId;
  if (notification.actorName) payload.actorName = notification.actorName;
  if (notification.actorPhotoURL) payload.actorPhotoURL = notification.actorPhotoURL;

  try {
    await setDoc(targetDocRef, payload, { merge: true });
    return targetDocRef.id;
  } catch (err: any) {
    console.error(`[Firestore Notifications] Failed to create notification:`, err);
    handleFirestoreError(err, OperationType.CREATE, `users/${notification.userId}/notifications/${targetDocRef.id}`);
  }
}

/**
 * Maps raw Firestore user document data to a safe, public UserProfile object (SEC-14 & SEC-21).
 * Strictly strips sensitive PII (email, phone), moderation metadata, admin credentials,
 * hidden age, and private-profile details. Sanitizes avatar and banner URLs.
 */
export function mapDocToPublicProfile(docId: string, data: Record<string, any>): UserProfile {
  const privacy = {
    showAge: data.privacy?.showAge ?? true,
    showPhone: false,
    allowDirectInvites: data.privacy?.allowDirectInvites ?? true,
    isPrivateProfile: Boolean(data.privacy?.isPrivateProfile)
  };

  const isPrivate = privacy.isPrivateProfile;

  const sports = !isPrivate && Array.isArray(data.favoriteSports) && data.favoriteSports.length > 0
    ? data.favoriteSports
    : !isPrivate
      ? ['Football']
      : [];

  const skills = !isPrivate && typeof data.skills === 'object' && data.skills !== null
    ? data.skills
    : {};

  const safeAvatar = sanitizeRenderableImageUrl(
    data.avatar || data.photoURL,
    'avatar',
    DEFAULT_GUEST_AVATAR
  );
  const safePhotoURL = isSafeProfileImageUrl(data.photoURL) ? String(data.photoURL).trim() : undefined;
  const safeBannerUrl =
    typeof data.bannerUrl === 'string' && data.bannerUrl.trim()
      ? sanitizeRenderableImageUrl(data.bannerUrl, 'banner', '')
      : undefined;

  return {
    id: docId,
    uid: docId,
    name: (data.name && String(data.name).trim()) || 'Athlete',
    nameAr: data.nameAr ? String(data.nameAr).trim() : '',
    username: data.username ? String(data.username).trim() : `player_${docId.slice(0, 5)}`,
    avatar: safeAvatar,
    photoURL: safePhotoURL,
    ...(safeBannerUrl ? { bannerUrl: safeBannerUrl } : {}),
    area: (data.area as KuwaitArea) || 'Kuwait City',
    bio: !isPrivate && data.bio ? String(data.bio).trim() : '',
    favoriteSports: sports,
    skills: skills,
    gamesPlayed: typeof data.gamesPlayed === 'number' ? data.gamesPlayed : 0,
    gamesHosted: typeof data.gamesHosted === 'number' ? data.gamesHosted : 0,
    followerCount: Math.max(0, typeof data.followerCount === 'number' ? data.followerCount : 0),
    followingCount: Math.max(0, typeof data.followingCount === 'number' ? data.followingCount : 0),
    friendCount: Math.max(0, typeof data.friendCount === 'number' ? data.friendCount : 0),
    attendanceRate: typeof data.attendanceRate === 'number' ? data.attendanceRate : 100,
    ...(typeof data.rating === 'number' ? { rating: data.rating } : {}),
    ...(typeof data.ratingAverage === 'number' ? { ratingAverage: data.ratingAverage } : {}),
    ...(typeof data.ratingCount === 'number' ? { ratingCount: data.ratingCount } : {}),
    privacy,
    // Only expose age if privacy.showAge is enabled AND profile is not private
    age: (!isPrivate && privacy.showAge && typeof data.age === 'number') ? data.age : undefined,
    isDemoUser: Boolean(data.isDemoUser),
    createdAt: data.createdAt || undefined,
    updatedAt: data.updatedAt || undefined
  };
}

/**
 * Validates that an action target is not the current user itself.
 */
export function validateSelfTarget(currentUserId: string, targetUserId: string, actionDesc = 'target'): void {
  if (currentUserId === targetUserId) {
    throw new Error(`You cannot ${actionDesc} yourself.`);
  }
}

/**
 * Safely computes non-negative counter adjustments.
 */
export function calculateUpdatedCounter(currentCount: number | undefined, delta: number): number {
  const safeCurrent = Math.max(0, typeof currentCount === 'number' ? currentCount : 0);
  return Math.max(0, safeCurrent + delta);
}

/**
 * Follow a player in Cloud Firestore using atomic transaction.
 * Creates relationship documents under current user's following and target user's followers.
 * Safely updates followingCount on caller and followerCount on target (strictly >= 0).
 * Prevents race conditions, duplicate follow documents, and stale counters.
 * Always resolves follower UID strictly from authenticated session.
 */
export async function followPlayerInFirestore(targetUserId: string): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');

  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to follow players.');
  }

  const currentUserId = currentAuthUser.uid;
  if (currentUserId === targetUserId) {
    throw new Error('You cannot follow yourself.');
  }

  const userFollowingRef = doc(dbInstance, 'users', currentUserId, 'following', targetUserId);
  const targetFollowerRef = doc(dbInstance, 'users', targetUserId, 'followers', currentUserId);
  const currentUserDocRef = doc(dbInstance, 'users', currentUserId);
  const targetUserDocRef = doc(dbInstance, 'users', targetUserId);
  const blockRef1 = doc(dbInstance, 'users', currentUserId, 'blocked', targetUserId);
  const blockRef2 = doc(dbInstance, 'users', targetUserId, 'blocked', currentUserId);

  try {
    await runTransaction(dbInstance, async (transaction) => {
      // 1. Transaction reads
      const [followingSnap, targetUserSnap, currentUserSnap, blockSnap1, blockSnap2] = await Promise.all([
        transaction.get(userFollowingRef),
        transaction.get(targetUserDocRef),
        transaction.get(currentUserDocRef),
        transaction.get(blockRef1),
        transaction.get(blockRef2)
      ]);

      if (blockSnap1.exists() || blockSnap2.exists()) {
        throw new Error('Cannot follow this player due to blocking restrictions.');
      }

      if (!targetUserSnap.exists()) {
        throw new Error('Player profile does not exist or has been removed.');
      }

      // If already following, return early: no-op, prevents duplicate doc or double counter increment
      if (followingSnap.exists()) {
        return;
      }

      const nowISO = new Date().toISOString();
      const currentTargetData = targetUserSnap.data() || {};
      const currentUserData = currentUserSnap.exists() ? currentUserSnap.data() : {};

      const currentFollowingCount = Math.max(0, typeof currentUserData.followingCount === 'number' ? currentUserData.followingCount : 0);
      const currentFollowerCount = Math.max(0, typeof currentTargetData.followerCount === 'number' ? currentTargetData.followerCount : 0);

      // 2. Transaction writes
      transaction.set(userFollowingRef, {
        userId: targetUserId,
        createdAt: nowISO
      });

      transaction.set(targetFollowerRef, {
        userId: currentUserId,
        createdAt: nowISO
      });

      transaction.set(currentUserDocRef, {
        followingCount: currentFollowingCount + 1,
        lastSocialTargetId: targetUserId,
        updatedAt: nowISO
      }, { merge: true });

      transaction.set(targetUserDocRef, {
        followerCount: currentFollowerCount + 1,
        updatedAt: nowISO
      }, { merge: true });
    });
  } catch (err: any) {
    console.error(`[Firestore] Failed to follow player ${targetUserId}:`, err);
    handleFirestoreError(err, OperationType.WRITE, `users/${currentUserId}/following/${targetUserId}`);
  }
}

/**
 * Unfollow a player in Cloud Firestore using atomic transaction.
 * Deletes relationship documents under current user's following and target user's followers.
 * Safely decrements followingCount on caller and followerCount on target (strictly >= 0).
 * Prevents negative counters and duplicate unfollow races.
 * Always resolves follower UID strictly from authenticated session.
 */
export async function unfollowPlayerInFirestore(targetUserId: string): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');

  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to unfollow players.');
  }

  const currentUserId = currentAuthUser.uid;
  if (currentUserId === targetUserId) {
    return;
  }

  const userFollowingRef = doc(dbInstance, 'users', currentUserId, 'following', targetUserId);
  const targetFollowerRef = doc(dbInstance, 'users', targetUserId, 'followers', currentUserId);
  const currentUserDocRef = doc(dbInstance, 'users', currentUserId);
  const targetUserDocRef = doc(dbInstance, 'users', targetUserId);

  try {
    await runTransaction(dbInstance, async (transaction) => {
      // 1. Transaction reads
      const [followingSnap, currentUserSnap, targetUserSnap] = await Promise.all([
        transaction.get(userFollowingRef),
        transaction.get(currentUserDocRef),
        transaction.get(targetUserDocRef)
      ]);

      // If not currently following, return early: prevents multiple-click negative count drift
      if (!followingSnap.exists()) {
        return;
      }

      const nowISO = new Date().toISOString();
      const currentUserData = currentUserSnap.exists() ? currentUserSnap.data() : {};
      const targetUserData = targetUserSnap.exists() ? targetUserSnap.data() : {};

      const currentFollowing = Math.max(0, typeof currentUserData.followingCount === 'number' ? currentUserData.followingCount : 1);
      const currentFollowers = Math.max(0, typeof targetUserData.followerCount === 'number' ? targetUserData.followerCount : 1);

      const nextFollowingCount = Math.max(0, currentFollowing - 1);
      const nextFollowerCount = Math.max(0, currentFollowers - 1);

      // 2. Transaction writes
      transaction.delete(userFollowingRef);
      transaction.delete(targetFollowerRef);

      transaction.set(currentUserDocRef, {
        followingCount: nextFollowingCount,
        lastSocialTargetId: targetUserId,
        updatedAt: nowISO
      }, { merge: true });

      if (targetUserSnap.exists()) {
        transaction.set(targetUserDocRef, {
          followerCount: nextFollowerCount,
          updatedAt: nowISO
        }, { merge: true });
      }
    });
  } catch (err: any) {
    console.error(`[Firestore] Failed to unfollow player ${targetUserId}:`, err);
    handleFirestoreError(err, OperationType.WRITE, `users/${currentUserId}/following/${targetUserId}`);
  }
}

/**
 * Subscribes to real-time updates of players followed by the specified user.
 * Scalable approach: Returns a Set of followed targetUserIds in a single listener.
 */
export function subscribeToUserFollowing(
  userId: string,
  onFollowingIds: (ids: Set<string>) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  if (!dbInstance || !userId) {
    onFollowingIds(new Set());
    return () => {};
  }

  const followingCol = collection(dbInstance, 'users', userId, 'following');

  return onSnapshot(
    followingCol,
    (snap) => {
      const ids = new Set<string>();
      snap.forEach(docSnap => {
        ids.add(docSnap.id);
      });
      onFollowingIds(ids);
    },
    (err) => {
      console.error(`[Firestore Users] Snapshot error in subscribeToUserFollowing:`, err);
      if (onError) onError(err);
    }
  );
}

/**
 * Subscribes to real-time updates of players following the specified user.
 * Subcollection: users/{userId}/followers
 */
export function subscribeToUserFollowers(
  userId: string,
  onFollowerIds: (ids: Set<string>) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  if (!dbInstance || !userId) {
    onFollowerIds(new Set());
    return () => {};
  }

  const followersCol = collection(dbInstance, 'users', userId, 'followers');

  return onSnapshot(
    followersCol,
    (snap) => {
      const ids = new Set<string>();
      snap.forEach(docSnap => {
        ids.add(docSnap.id);
      });
      onFollowerIds(ids);
    },
    (err) => {
      console.error(`[Firestore Users] Snapshot error in subscribeToUserFollowers:`, err);
      if (onError) onError(err);
    }
  );
}

/**
 * Fetches public player profiles from the Firestore `users` collection.
 * Strictly omits email, phone numbers, or private subcollection data.
 */
export async function fetchPublicPlayersFromFirestore(maxLimit = 50): Promise<UserProfile[]> {
  if (!dbInstance) return [];

  const usersCol = collection(dbInstance, 'users');
  const q = query(usersCol, limit(maxLimit));

  try {
    const snap = await getDocs(q);
    const players: UserProfile[] = [];

    snap.forEach(docSnap => {
      const player = mapDocToPublicProfile(docSnap.id, docSnap.data());
      players.push(player);
    });

    return players;
  } catch (err: any) {
    console.error('[Firestore Users] Failed to fetch public players:', err);
    handleFirestoreError(err, OperationType.LIST, 'users');
  }
}

/**
 * Subscribes to real-time updates for public player profiles from the Firestore `users` collection.
 * Ordered by recency or limited to avoid unbounded reads.
 */
export function subscribeToPublicPlayers(
  onPlayers: (players: UserProfile[]) => void,
  onError?: (err: Error) => void,
  maxLimit = 50
): Unsubscribe {
  if (!dbInstance) {
    onPlayers([]);
    return () => {};
  }

  const usersCol = collection(dbInstance, 'users');
  const q = query(usersCol, limit(maxLimit));

  return onSnapshot(
    q,
    (snap) => {
      const players: UserProfile[] = [];
      snap.forEach(docSnap => {
        const player = mapDocToPublicProfile(docSnap.id, docSnap.data());
        players.push(player);
      });
      onPlayers(players);
    },
    (err) => {
      console.error('[Firestore Users] Snapshot error in subscribeToPublicPlayers:', err);
      if (onError) onError(err);
    }
  );
}

/**
 * Sends a friend request to a target player in Cloud Firestore.
 * Handles concurrent bidirectional races: if target player already sent a request,
 * automatically completes mutual friendship creation.
 * Checks blocking, existing friendship, duplicate requests, and missing user.
 * Dispatches a friend_request notification to the target player.
 */
export async function sendFriendRequestInFirestore(
  targetUserId: string,
  requesterProfile?: Partial<UserProfile>
): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');

  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to send friend requests.');
  }

  const currentUserId = currentAuthUser.uid;
  if (currentUserId === targetUserId) {
    throw new Error('You cannot send a friend request to yourself.');
  }

  const friendRef = doc(dbInstance, 'users', currentUserId, 'friends', targetUserId);
  const reqRef = doc(dbInstance, 'users', targetUserId, 'friendRequests', currentUserId);
  const reverseReqRef = doc(dbInstance, 'users', currentUserId, 'friendRequests', targetUserId);
  const targetUserRef = doc(dbInstance, 'users', targetUserId);

  try {
    // Check if either user is blocked
    const blockRef1 = doc(dbInstance, 'users', currentUserId, 'blocked', targetUserId);
    const blockRef2 = doc(dbInstance, 'users', targetUserId, 'blocked', currentUserId);
    const [snapBlock1, snapBlock2] = await Promise.all([getDoc(blockRef1), getDoc(blockRef2)]);
    if (snapBlock1.exists() || snapBlock2.exists()) {
      throw new Error('Cannot send friend request due to blocking restrictions.');
    }

    // Check if target user exists (Requirement 7: Missing users)
    const targetUserSnap = await getDoc(targetUserRef);
    if (!targetUserSnap.exists()) {
      throw new Error('Player profile does not exist or has been removed.');
    }

    // Check if already friends (Requirement 3: Friend Request + Existing Friendship)
    const friendSnap = await getDoc(friendRef);
    if (friendSnap.exists()) {
      return;
    }

    // Bidirectional race check: If target user already sent a pending request to current user,
    // accepting it completes the reciprocal friendship cleanly without orphan requests!
    const reverseReqSnap = await getDoc(reverseReqRef);
    if (reverseReqSnap.exists()) {
      await acceptFriendRequestInFirestore(targetUserId, requesterProfile);
      return;
    }

    // Check if duplicate request exists (Requirement 2: Repeated send requests, multiple tabs)
    const reqSnap = await getDoc(reqRef);
    if (reqSnap.exists()) {
      return;
    }

    const nowISO = new Date().toISOString();
    const payload: FriendRequest = {
      requesterId: currentUserId,
      recipientId: targetUserId,
      createdAt: nowISO,
      status: 'pending',
      requesterName: (requesterProfile?.name || currentAuthUser.displayName || 'Athlete').trim(),
      requesterUsername: requesterProfile?.username || `player_${currentUserId.slice(0, 5)}`,
      requesterAvatar: requesterProfile?.avatar || currentAuthUser.photoURL || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=300&q=80',
      requesterArea: requesterProfile?.area || 'Kuwait City',
      requesterSports: requesterProfile?.favoriteSports || ['Football'],
      requesterSkills: requesterProfile?.skills || {}
    };

    await setDoc(reqRef, payload);

    // Create real-time notification for recipient (deterministic ID prevents duplicate spam)
    try {
      await createNotification({
        id: `freq_${currentUserId}`,
        userId: targetUserId,
        type: 'friend_request' as NotificationType,
        title: 'New Friend Request',
        body: `${payload.requesterName} sent you a friend request.`,
        actorId: currentUserId,
        actorName: payload.requesterName,
        actorPhotoURL: payload.requesterAvatar
      });
    } catch (notifErr) {
      console.warn('[Firestore] Failed to dispatch friend request notification:', notifErr);
    }
  } catch (err: any) {
    console.error(`[Firestore Friends] Failed to send friend request to ${targetUserId}:`, err);
    handleFirestoreError(err, OperationType.CREATE, `users/${targetUserId}/friendRequests/${currentUserId}`);
  }
}

/**
 * Cancels an outgoing pending friend request.
 * Atomically removes the pending request from the target player's subcollection.
 * Does NOT generate a notification.
 */
export async function cancelFriendRequestInFirestore(targetUserId: string): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');

  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to cancel friend requests.');
  }

  const currentUserId = currentAuthUser.uid;
  const reqRef = doc(dbInstance, 'users', targetUserId, 'friendRequests', currentUserId);

  try {
    const existingSnap = await getDoc(reqRef);
    if (!existingSnap.exists()) {
      return;
    }

    await deleteDoc(reqRef);
  } catch (err: any) {
    console.error(`[Firestore Friends] Failed to cancel friend request to ${targetUserId}:`, err);
    handleFirestoreError(err, OperationType.DELETE, `users/${targetUserId}/friendRequests/${currentUserId}`);
  }
}

/**
 * Accepts an incoming friend request atomically using runTransaction.
 * Deletes pending request, creates mutual friend documents on both users,
 * and atomically increments friend counts.
 * Dispatches friend_request_accepted notification to the requester ONLY after transaction commits.
 */
export async function acceptFriendRequestInFirestore(
  requesterUserId: string,
  currentProfile?: Partial<UserProfile>
): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');

  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to accept friend requests.');
  }

  const currentUserId = currentAuthUser.uid;
  if (currentUserId === requesterUserId) {
    throw new Error('You cannot accept a friend request from yourself.');
  }

  const reqRef = doc(dbInstance, 'users', currentUserId, 'friendRequests', requesterUserId);
  const reverseReqRef = doc(dbInstance, 'users', requesterUserId, 'friendRequests', currentUserId);
  const myFriendRef = doc(dbInstance, 'users', currentUserId, 'friends', requesterUserId);
  const otherFriendRef = doc(dbInstance, 'users', requesterUserId, 'friends', currentUserId);
  const myUserDocRef = doc(dbInstance, 'users', currentUserId);
  const otherUserDocRef = doc(dbInstance, 'users', requesterUserId);
  const blockRef1 = doc(dbInstance, 'users', currentUserId, 'blocked', requesterUserId);
  const blockRef2 = doc(dbInstance, 'users', requesterUserId, 'blocked', currentUserId);

  let notifyRequester = false;

  try {
    await runTransaction(dbInstance, async (transaction) => {
      // 1. Transaction reads
      const [reqSnap, reverseReqSnap, myFriendSnap, otherFriendSnap, myUserSnap, otherUserSnap, blockSnap1, blockSnap2] = await Promise.all([
        transaction.get(reqRef),
        transaction.get(reverseReqRef),
        transaction.get(myFriendRef),
        transaction.get(otherFriendRef),
        transaction.get(myUserDocRef),
        transaction.get(otherUserDocRef),
        transaction.get(blockRef1),
        transaction.get(blockRef2)
      ]);

      if (blockSnap1.exists() || blockSnap2.exists()) {
        throw new Error('Cannot accept friend request due to blocking restrictions.');
      }

      // If already friends, safely clean up any leftover pending request and exit without double counting!
      if (myFriendSnap.exists() || otherFriendSnap.exists()) {
        if (reqSnap.exists()) transaction.delete(reqRef);
        if (reverseReqSnap.exists()) transaction.delete(reverseReqRef);
        return;
      }

      // If request doesn't exist (cancelled by requester, already declined, or invalid), reject acceptance
      if (!reqSnap.exists()) {
        throw new Error('Friend request is no longer available or was cancelled.');
      }

      // Check if target user doc exists
      if (!otherUserSnap.exists()) {
        // Orphaned request for deleted user: clean it up
        transaction.delete(reqRef);
        throw new Error('Player profile no longer exists.');
      }

      const nowISO = new Date().toISOString();
      const myUserData = myUserSnap.exists() ? myUserSnap.data() : {};
      const otherUserData = otherUserSnap.data();

      const currentMyFriendCount = Math.max(0, typeof myUserData.friendCount === 'number' ? myUserData.friendCount : 0);
      const currentOtherFriendCount = Math.max(0, typeof otherUserData.friendCount === 'number' ? otherUserData.friendCount : 0);

      // 2. Transaction writes
      // Delete incoming request
      transaction.delete(reqRef);
      // Delete reverse request if both users requested each other simultaneously (A->B and B->A race!)
      if (reverseReqSnap.exists()) {
        transaction.delete(reverseReqRef);
      }

      // Mutual friendship documents
      transaction.set(myFriendRef, {
        userId: requesterUserId,
        createdAt: nowISO
      });

      transaction.set(otherFriendRef, {
        userId: currentUserId,
        createdAt: nowISO
      });

      // Atomically increment friend counts with non-negative guarantee (SEC-03)
      transaction.set(myUserDocRef, {
        friendCount: currentMyFriendCount + 1,
        lastSocialTargetId: requesterUserId,
        updatedAt: nowISO
      }, { merge: true });

      transaction.set(otherUserDocRef, {
        friendCount: currentOtherFriendCount + 1,
        updatedAt: nowISO
      }, { merge: true });

      notifyRequester = true;
    });

    // 3. Dispatch notification only after transaction successfully commits (deterministic ID)
    if (notifyRequester) {
      try {
        const myName = (currentProfile?.name || currentAuthUser.displayName || 'Athlete').trim();
        const myAvatar = currentProfile?.avatar || currentAuthUser.photoURL || undefined;
        await createNotification({
          id: `faccept_${currentUserId}`,
          userId: requesterUserId,
          type: 'friend_request_accepted' as NotificationType,
          title: 'Friend Request Accepted',
          body: `${myName} accepted your friend request. You are now friends!`,
          actorId: currentUserId,
          actorName: myName,
          actorPhotoURL: myAvatar
        });
      } catch (notifErr) {
        console.warn('[Firestore] Failed to dispatch friend_request_accepted notification:', notifErr);
      }
    }
  } catch (err: any) {
    console.error(`[Firestore Friends] Failed to accept friend request from ${requesterUserId}:`, err);
    handleFirestoreError(err, OperationType.WRITE, `users/${currentUserId}/friends/${requesterUserId}`);
  }
}

/**
 * Declines an incoming friend request.
 * Atomically removes pending request without creating friendship or altering counters.
 */
export async function declineFriendRequestInFirestore(requesterUserId: string): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');

  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to decline friend requests.');
  }

  const currentUserId = currentAuthUser.uid;
  const reqRef = doc(dbInstance, 'users', currentUserId, 'friendRequests', requesterUserId);

  try {
    const existingSnap = await getDoc(reqRef);
    if (!existingSnap.exists()) {
      return;
    }

    await deleteDoc(reqRef);
  } catch (err: any) {
    console.error(`[Firestore Friends] Failed to decline friend request from ${requesterUserId}:`, err);
    handleFirestoreError(err, OperationType.DELETE, `users/${currentUserId}/friendRequests/${requesterUserId}`);
  }
}

/**
 * Subscribes to real-time updates of the current user's friends.
 * Scalable approach: Returns a Set of friend IDs.
 */
export function subscribeToUserFriends(
  userId: string,
  onFriendIds: (ids: Set<string>) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  if (!dbInstance || !userId) {
    onFriendIds(new Set());
    return () => {};
  }

  const friendsCol = collection(dbInstance, 'users', userId, 'friends');

  return onSnapshot(
    friendsCol,
    (snap) => {
      const ids = new Set<string>();
      snap.forEach(docSnap => {
        ids.add(docSnap.id);
      });
      onFriendIds(ids);
    },
    (err) => {
      console.error(`[Firestore Friends] Snapshot error in subscribeToUserFriends:`, err);
      if (onError) onError(err);
    }
  );
}

/**
 * Subscribes to real-time incoming friend requests for the current user.
 */
export function subscribeToIncomingFriendRequests(
  userId: string,
  onRequests: (requests: FriendRequest[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  if (!dbInstance || !userId) {
    onRequests([]);
    return () => {};
  }

  const reqCol = collection(dbInstance, 'users', userId, 'friendRequests');

  return onSnapshot(
    reqCol,
    (snap) => {
      const requests: FriendRequest[] = [];
      snap.forEach(docSnap => {
        const data = docSnap.data();
        requests.push({
          id: docSnap.id,
          requesterId: data.requesterId || docSnap.id,
          recipientId: data.recipientId || userId,
          createdAt: data.createdAt || new Date().toISOString(),
          status: 'pending',
          requesterName: data.requesterName || 'Athlete',
          requesterUsername: data.requesterUsername || `user_${docSnap.id.slice(0, 5)}`,
          requesterAvatar: data.requesterAvatar || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=300&q=80',
          requesterArea: data.requesterArea || 'Kuwait City',
          requesterSports: Array.isArray(data.requesterSports) ? data.requesterSports : ['Football'],
          requesterSkills: data.requesterSkills || {}
        });
      });
      onRequests(requests);
    },
    (err) => {
      console.error(`[Firestore Friends] Snapshot error in subscribeToIncomingFriendRequests:`, err);
      if (onError) onError(err);
    }
  );
}

/**
 * Subscribes to outgoing friend requests initiated by the current user using collectionGroup.
 */
export function subscribeToOutgoingFriendRequests(
  userId: string,
  onOutgoingIds: (ids: Set<string>) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  if (!dbInstance || !userId) {
    onOutgoingIds(new Set());
    return () => {};
  }

  try {
    const q = query(
      collectionGroup(dbInstance, 'friendRequests'),
      where('requesterId', '==', userId)
    );

    return onSnapshot(
      q,
      (snap) => {
        const ids = new Set<string>();
        snap.forEach(docSnap => {
          const data = docSnap.data();
          if (data.recipientId) {
            ids.add(data.recipientId);
          } else {
            // Path: users/{recipientId}/friendRequests/{requesterId}
            const parentUserDoc = docSnap.ref.parent.parent;
            if (parentUserDoc?.id) {
              ids.add(parentUserDoc.id);
            }
          }
        });
        onOutgoingIds(ids);
      },
      (err) => {
        console.warn(`[Firestore Friends] Outgoing requests collectionGroup listener error:`, err);
        if (onError) onError(err);
      }
    );
  } catch (err) {
    console.warn(`[Firestore Friends] Could not initialize outgoing friend requests subscription:`, err);
    return () => {};
  }
}

// In-memory cache of deleted or missing user IDs to avoid repeated querying
const missingUsersCache = new Set<string>();

/**
 * Fetches specific user profiles by an array of user IDs.
 * Highly scalable: does NOT download the entire users collection.
 * Safeguards against missing/deleted users without crashing React rendering.
 */
export async function fetchFriendProfiles(friendIds: string[]): Promise<UserProfile[]> {
  if (!dbInstance || friendIds.length === 0) return [];

  try {
    const profiles: UserProfile[] = [];
    const uniqueIds = Array.from(new Set(friendIds)).slice(0, 100);

    // Query only IDs that are not known to be deleted
    const idsToQuery = uniqueIds.filter(id => !missingUsersCache.has(id));

    // Fetch individual profiles in parallel
    const docs = await Promise.all(
      idsToQuery.map(id => getDoc(doc(dbInstance!, 'users', id)))
    );

    docs.forEach(docSnap => {
      if (docSnap.exists()) {
        profiles.push(mapDocToPublicProfile(docSnap.id, docSnap.data()));
      } else {
        // Cache missing user ID to prevent redundant subsequent queries
        missingUsersCache.add(docSnap.id);
      }
    });

    return profiles;
  } catch (err) {
    console.error('[Firestore Friends] Error fetching friend profiles:', err);
    return [];
  }
}

// =====================================================================
// GAME INVITES SYSTEM (Step 4)
// Subcollection: games/{gameId}/invites/{inviteeUserId}
// =====================================================================

/**
 * Validates business rules for sending a game invitation.
 */
export function validateGameInviteEligibility(params: {
  currentUserId: string;
  inviteeId: string;
  gameData: Record<string, any>;
  hasExistingPendingInvite: boolean;
  hasBlockRestriction: boolean;
}): { valid: boolean; error?: string } {
  const { currentUserId, inviteeId, gameData, hasExistingPendingInvite, hasBlockRestriction } = params;

  if (currentUserId === inviteeId) {
    return { valid: false, error: 'You cannot invite yourself to your own game.' };
  }
  if (hasBlockRestriction) {
    return { valid: false, error: 'Cannot invite a blocked player.' };
  }

  const organizerUid = gameData.organizerId || (gameData.organizer && gameData.organizer.id);
  if (organizerUid !== currentUserId) {
    return { valid: false, error: 'Only the game organizer can invite players.' };
  }

  if (gameData.status === 'Cancelled' || gameData.status === 'Completed' || gameData.moderated === true) {
    return { valid: false, error: `Cannot invite players to a game that is ${gameData.status}.` };
  }
  if (isGameExpiredKuwait(gameData)) {
    return { valid: false, error: 'Cannot invite players to a game that has already ended.' };
  }

  const maxPlayers = Number(gameData.maxPlayers || 10);
  const currentParticipants = Array.isArray(gameData.participants) ? gameData.participants : [];
  if (currentParticipants.length >= maxPlayers || gameData.status === 'Full') {
    return { valid: false, error: 'This game is already full. Cannot send invites.' };
  }

  const isAlreadyInGame = currentParticipants.some(
    (p: any) => p.userId === inviteeId || p.id === inviteeId
  ) || (Array.isArray(gameData.participantIds) && gameData.participantIds.includes(inviteeId));

  if (isAlreadyInGame) {
    return { valid: false, error: 'Player has already joined this game.' };
  }

  if (hasExistingPendingInvite) {
    return { valid: false, error: 'A pending invite already exists for this player.' };
  }

  return { valid: true };
}

/**
 * Sends a game invite from the organizer to an invitee.
 * Enforces:
 * 1. Authenticated caller.
 * 2. Caller must be the verified organizer of the game.
 * 3. Invitee cannot be the organizer (no self-invites).
 * 4. Invitee cannot already be a participant.
 * 5. Game must not be Full.
 * 6. Game must be Open or Almost Full.
 * 7. No active pending invite exists for this player.
 * 8. Creates exactly one invite document at games/{gameId}/invites/{inviteeId}.
 * 9. Creates exactly one notification (type: 'game_invite') for the invitee.
 */
export async function sendGameInviteInFirestore(
  gameId: string,
  inviteeId: string,
  organizerProfile?: Partial<UserProfile>
): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');

  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to send game invites.');
  }

  const currentUserId = currentAuthUser.uid;

  if (currentUserId === inviteeId) {
    throw new Error('You cannot invite yourself to your own game.');
  }

  const gameDocRef = doc(dbInstance, 'games', gameId);
  const inviteDocRef = doc(dbInstance, 'games', gameId, 'invites', inviteeId);
  const inviteeUserRef = doc(dbInstance, 'users', inviteeId);

  try {
    // Atomic runTransaction ensures:
    // - Game exists and caller is organizer
    // - Invitee is not already in participants
    // - Game is not Full
    // - No duplicate active pending invite
    const nowISO = new Date().toISOString();
    let gameTitle = '';
    let gameSport: SportType = 'Football';
    let gameDate = '';
    let gameStartTime = '';
    let gameCourtName = '';
    let gameArea: KuwaitArea = 'Kuwait City';
    let gamePricePerPlayerKWD = 0;
    let inviteeName = '';
    let inviteeAvatar = '';

    await runTransaction(dbInstance, async (transaction) => {
      const blockRef1 = doc(dbInstance!, 'users', currentUserId, 'blocked', inviteeId);
      const blockRef2 = doc(dbInstance!, 'users', inviteeId, 'blocked', currentUserId);

      const [gameSnap, inviteeSnap, inviteSnap, blockSnap1, blockSnap2] = await Promise.all([
        transaction.get(gameDocRef),
        transaction.get(inviteeUserRef),
        transaction.get(inviteDocRef),
        transaction.get(blockRef1),
        transaction.get(blockRef2)
      ]);

      if (!gameSnap.exists()) {
        throw new Error('Game does not exist or has been removed.');
      }

      const gameData = gameSnap.data() || {};

      const validation = validateGameInviteEligibility({
        currentUserId,
        inviteeId,
        gameData,
        hasExistingPendingInvite: inviteSnap.exists() && inviteSnap.data()?.status === 'pending',
        hasBlockRestriction: blockSnap1.exists() || blockSnap2.exists()
      });

      if (!validation.valid) {
        throw new Error(validation.error);
      }

      // Denormalized preview data
      gameTitle = gameData.title || 'Pickup Match';
      gameSport = gameData.sport || 'Football';
      gameDate = gameData.date || '';
      gameStartTime = gameData.startTime || '';
      gameCourtName = gameData.courtName || '';
      gameArea = gameData.area || 'Kuwait City';
      gamePricePerPlayerKWD = Number(gameData.pricePerPlayerKWD || 0);

      if (inviteeSnap.exists()) {
        const invData = inviteeSnap.data();
        inviteeName = invData.name || '';
        inviteeAvatar = invData.avatar || '';
      }

      const organizerName = (organizerProfile?.name || currentAuthUser.displayName || gameData.organizerName || 'Organizer').trim();
      const organizerAvatar = organizerProfile?.avatar || currentAuthUser.photoURL || gameData.organizerPhotoURL || '';

      const invitePayload: GameInvite = {
        id: inviteeId,
        gameId,
        inviterId: currentUserId,
        inviteeId,
        status: 'pending',
        createdAt: nowISO,
        gameTitle,
        gameSport,
        gameDate,
        gameStartTime,
        gameCourtName,
        gameArea,
        gamePricePerPlayerKWD,
        inviterName: organizerName,
        inviterAvatar: organizerAvatar,
        inviteeName,
        inviteeAvatar
      };

      transaction.set(inviteDocRef, invitePayload);
    });

    // Create exactly one notification for the invitee
    try {
      const orgName = (organizerProfile?.name || currentAuthUser.displayName || 'Organizer').trim();
      const orgAvatar = organizerProfile?.avatar || currentAuthUser.photoURL || undefined;

      await createNotification({
        id: `invite_${gameId}_${inviteeId}`,
        userId: inviteeId,
        type: 'game_invite',
        title: 'Game Invitation',
        body: `${orgName} invited you to play ${gameSport} at ${gameCourtName} on ${gameDate} (${gameStartTime}).`,
        gameId,
        actorId: currentUserId,
        actorName: orgName,
        actorPhotoURL: orgAvatar
      });
    } catch (notifErr) {
      console.warn('[Firestore] Failed to dispatch game_invite notification:', notifErr);
    }
  } catch (err: any) {
    console.error(`[Firestore Invites] Failed to send game invite to ${inviteeId}:`, err);
    handleFirestoreError(err, OperationType.WRITE, `games/${gameId}/invites/${inviteeId}`);
  }
}

/**
 * Cancels a pending game invite.
 * Only the organizer can cancel.
 * Sets status to 'cancelled' or deletes the invite document.
 * Does NOT generate a notification.
 */
export async function cancelGameInviteInFirestore(
  gameId: string,
  inviteeId: string
): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');

  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to cancel game invites.');
  }

  const currentUserId = currentAuthUser.uid;
  const inviteDocRef = doc(dbInstance, 'games', gameId, 'invites', inviteeId);
  const gameDocRef = doc(dbInstance, 'games', gameId);

  try {
    const [gameSnap, inviteSnap] = await Promise.all([
      getDoc(gameDocRef),
      getDoc(inviteDocRef)
    ]);

    if (!gameSnap.exists()) {
      throw new Error('Game does not exist.');
    }

    const gameData = gameSnap.data();
    const organizerUid = gameData.organizerId || (gameData.organizer && gameData.organizer.id);
    if (organizerUid !== currentUserId) {
      throw new Error('Only the organizer can cancel invites for this game.');
    }
    if (gameData.status === 'Cancelled' || gameData.status === 'Completed' || gameData.moderated === true || isGameExpiredKuwait(gameData)) {
      throw new Error('This game has ended or was cancelled and invites can no longer be modified.');
    }

    if (!inviteSnap.exists()) {
      return;
    }

    const inviteData = inviteSnap.data();
    if (inviteData.status !== 'pending') {
      throw new Error('Only pending invites can be cancelled.');
    }

    // Atomically delete the invite document so 'Invite' becomes available again cleanly
    await deleteDoc(inviteDocRef);
  } catch (err: any) {
    console.error(`[Firestore Invites] Failed to cancel game invite for ${inviteeId}:`, err);
    handleFirestoreError(err, OperationType.DELETE, `games/${gameId}/invites/${inviteeId}`);
  }
}

/**
 * Declines an incoming game invite.
 * Updates invite status to 'declined' and sets respondedAt.
 */
export async function declineGameInviteInFirestore(
  gameId: string,
  inviteeId?: string
): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');

  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to decline game invites.');
  }

  const currentUserId = inviteeId || currentAuthUser.uid;
  const inviteDocRef = doc(dbInstance, 'games', gameId, 'invites', currentUserId);

  try {
    const inviteSnap = await getDoc(inviteDocRef);
    if (!inviteSnap.exists()) {
      return;
    }

    const nowISO = new Date().toISOString();
    await updateDoc(inviteDocRef, {
      status: 'declined',
      respondedAt: nowISO
    });
  } catch (err: any) {
    console.error(`[Firestore Invites] Failed to decline game invite for ${currentUserId}:`, err);
    handleFirestoreError(err, OperationType.UPDATE, `games/${gameId}/invites/${currentUserId}`);
  }
}

/**
 * Accepts an incoming game invite.
 * Atomically marks the invite as 'accepted', then uses the existing joinGameInFirestore()
 * transaction to safely add the player, update counts, and handle capacity guards.
 */
export async function acceptGameInviteInFirestore(
  gameId: string,
  participant: GameParticipant
): Promise<Game> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');

  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to accept game invites.');
  }

  const currentUserId = currentAuthUser.uid;
  const inviteDocRef = doc(dbInstance, 'games', gameId, 'invites', currentUserId);

  try {
    // Verify block status between organizer and current user
    const gameDocRef = doc(dbInstance, 'games', gameId);
    const gameSnap = await getDoc(gameDocRef);
    if (!gameSnap.exists()) throw new Error('Game not found.');
    const gData = gameSnap.data();
    if (gData.status === 'Cancelled' || gData.status === 'Completed' || gData.moderated === true || isGameExpiredKuwait(gData)) {
      throw new Error('This game has ended or was cancelled and can no longer be joined.');
    }
    const organizerId = gData.organizerId || (gData.organizer && gData.organizer.id);
    if (organizerId) {
      const [b1, b2] = await Promise.all([
        getDoc(doc(dbInstance, 'users', currentUserId, 'blocked', organizerId)),
        getDoc(doc(dbInstance, 'users', organizerId, 'blocked', currentUserId))
      ]);
      if (b1.exists() || b2.exists()) {
        throw new Error('Cannot accept game invite due to blocking restrictions.');
      }
    }

    // Verify invite exists and is pending
    const inviteSnap = await getDoc(inviteDocRef);
    if (!inviteSnap.exists()) {
      throw new Error('Game invite not found or has been removed.');
    }
    const inviteData = inviteSnap.data();
    if (inviteData.status !== 'pending') {
      throw new Error(`This invite is no longer pending (Status: ${inviteData.status}).`);
    }

    // 1. Join game using trusted atomic join logic
    const updatedGame = await joinGameInFirestore(gameId, participant);

    // 2. Mark invite status as accepted
    try {
      const nowISO = new Date().toISOString();
      await updateDoc(inviteDocRef, {
        status: 'accepted',
        respondedAt: nowISO
      });
    } catch (inviteErr) {
      console.warn('[Firestore Invites] Could not update invite status to accepted:', inviteErr);
    }

    return updatedGame;
  } catch (err: any) {
    console.error(`[Firestore Invites] Failed to accept game invite for game ${gameId}:`, err);
    throw err;
  }
}

/**
 * Subscribes to all invites for a specific game (used by the game organizer in Invite Players modal).
 * Path: games/{gameId}/invites
 */
export function subscribeToGameInvitesForGame(
  gameId: string,
  onInvites: (invites: Record<string, GameInvite>) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  if (!dbInstance || !gameId) {
    onInvites({});
    return () => {};
  }

  const invitesCol = collection(dbInstance, 'games', gameId, 'invites');

  return onSnapshot(
    invitesCol,
    (snap) => {
      const inviteMap: Record<string, GameInvite> = {};
      snap.forEach(docSnap => {
        inviteMap[docSnap.id] = {
          id: docSnap.id,
          ...docSnap.data()
        } as GameInvite;
      });
      onInvites(inviteMap);
    },
    (err) => {
      console.warn(`[Firestore Invites] Error subscribing to invites for game ${gameId}:`, err);
      if (onError) onError(err);
    }
  );
}

/**
 * Subscribes to incoming pending game invites for the current user across all games
 * using collectionGroup('invites') where inviteeId == userId.
 */
export function subscribeToIncomingGameInvites(
  userId: string,
  onInvites: (invites: GameInvite[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  if (!dbInstance || !userId) {
    onInvites([]);
    return () => {};
  }

  try {
    const q = query(
      collectionGroup(dbInstance, 'invites'),
      where('inviteeId', '==', userId),
      where('status', '==', 'pending')
    );

    return onSnapshot(
      q,
      (snap) => {
        const invites: GameInvite[] = [];
        snap.forEach(docSnap => {
          const data = docSnap.data();
          const gameDoc = docSnap.ref.parent.parent;
          const gameId = data.gameId || gameDoc?.id || '';

          invites.push({
            id: docSnap.id,
            gameId,
            inviterId: data.inviterId || '',
            inviteeId: data.inviteeId || userId,
            status: data.status || 'pending',
            createdAt: data.createdAt || new Date().toISOString(),
            gameTitle: data.gameTitle || 'Pickup Match',
            gameSport: data.gameSport || 'Football',
            gameDate: data.gameDate || '',
            gameStartTime: data.gameStartTime || '',
            gameCourtName: data.gameCourtName || '',
            gameArea: data.gameArea || 'Kuwait City',
            gamePricePerPlayerKWD: data.gamePricePerPlayerKWD || 0,
            inviterName: data.inviterName || 'Organizer',
            inviterAvatar: data.inviterAvatar || '',
            inviteeName: data.inviteeName || '',
            inviteeAvatar: data.inviteeAvatar || ''
          });
        });
        onInvites(invites);
      },
      (err) => {
        console.warn('[Firestore Invites] CollectionGroup incoming invites listener notice:', err);
        if (onError) onError(err);
      }
    );
  } catch (err) {
    console.warn('[Firestore Invites] Could not initialize incoming invites subscription:', err);
    return () => {};
  }
}

// =====================================================================
// BLOCKING & REPORTING SYSTEM (Step 6)
// Path: users/{userId}/blocked/{blockedUserId}
// Path: reports/{reportId}
// =====================================================================

/**
 * Blocks a player in Cloud Firestore.
 * Subcollection: users/{userId}/blocked/{blockedUserId}
 * Atomically creates block record and performs mutual cleanup of:
 * - Following relationships (both directions) and updates counters
 * - Friendships (both directions) and updates friend counts
 * - Pending friend requests (both directions)
 */
export async function blockPlayerInFirestore(blockedUserId: string): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');

  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to block players.');
  }

  const currentUserId = currentAuthUser.uid;
  if (currentUserId === blockedUserId) {
    throw new Error('You cannot block yourself.');
  }

  // 1. Fetch current user and check if target user doc exists in Firestore
  const targetUserRef = doc(dbInstance, 'users', blockedUserId);
  const currentUserRef = doc(dbInstance, 'users', currentUserId);
  const [currentUserSnap, targetSnap] = await Promise.all([
    getDoc(currentUserRef),
    getDoc(targetUserRef)
  ]);

  const targetUserExists = targetSnap.exists();
  const currentUserData = currentUserSnap.exists() ? currentUserSnap.data() : {};
  const targetUserData = targetUserExists ? (targetSnap.data() || {}) : {};

  const blockDocRef = doc(dbInstance, 'users', currentUserId, 'blocked', blockedUserId);
  const nowISO = new Date().toISOString();

  try {
    const batch = writeBatch(dbInstance);

    // 1. Write the block record with blockedUserId as document ID under the current user's blocked subcollection
    batch.set(blockDocRef, {
      id: blockedUserId,
      userId: currentUserId,
      blockedUserId,
      createdAt: nowISO
    });

    let myFollowingCount = Math.max(0, typeof currentUserData.followingCount === 'number' ? currentUserData.followingCount : 0);
    let myFollowerCount = Math.max(0, typeof currentUserData.followerCount === 'number' ? currentUserData.followerCount : 0);
    let myFriendCount = Math.max(0, typeof currentUserData.friendCount === 'number' ? currentUserData.friendCount : 0);

    let otherFollowingCount = Math.max(0, typeof targetUserData.followingCount === 'number' ? targetUserData.followingCount : 0);
    let otherFollowerCount = Math.max(0, typeof targetUserData.followerCount === 'number' ? targetUserData.followerCount : 0);
    let otherFriendCount = Math.max(0, typeof targetUserData.friendCount === 'number' ? targetUserData.friendCount : 0);

    // 2. Remove follow relationships if they exist:
    // A -> B
    const userFollowingRef = doc(dbInstance, 'users', currentUserId, 'following', blockedUserId);
    const snapFollow1 = await getDoc(userFollowingRef);
    if (snapFollow1.exists()) {
      batch.delete(userFollowingRef);
      myFollowingCount = Math.max(0, myFollowingCount - 1);
      if (targetUserExists) {
        const targetFollowerRef = doc(dbInstance, 'users', blockedUserId, 'followers', currentUserId);
        batch.delete(targetFollowerRef);
        otherFollowerCount = Math.max(0, otherFollowerCount - 1);
      }
    }

    // B -> A
    if (targetUserExists) {
      const targetFollowingRef = doc(dbInstance, 'users', blockedUserId, 'following', currentUserId);
      const userFollowerRef = doc(dbInstance, 'users', currentUserId, 'followers', blockedUserId);
      const snapFollow2 = await getDoc(targetFollowingRef);
      if (snapFollow2.exists()) {
        batch.delete(targetFollowingRef);
        batch.delete(userFollowerRef);
        otherFollowingCount = Math.max(0, otherFollowingCount - 1);
        myFollowerCount = Math.max(0, myFollowerCount - 1);
      }
    } else {
      const userFollowerRef = doc(dbInstance, 'users', currentUserId, 'followers', blockedUserId);
      const snapFollow2 = await getDoc(userFollowerRef);
      if (snapFollow2.exists()) {
        batch.delete(userFollowerRef);
        myFollowerCount = Math.max(0, myFollowerCount - 1);
      }
    }

    // 3. Remove mutual friend relationships if they exist:
    const myFriendRef = doc(dbInstance, 'users', currentUserId, 'friends', blockedUserId);
    const snapFriend = await getDoc(myFriendRef);
    if (snapFriend.exists()) {
      batch.delete(myFriendRef);
      myFriendCount = Math.max(0, myFriendCount - 1);
      if (targetUserExists) {
        const targetFriendRef = doc(dbInstance, 'users', blockedUserId, 'friends', currentUserId);
        batch.delete(targetFriendRef);
        otherFriendCount = Math.max(0, otherFriendCount - 1);
      }
    }

    // 4. Remove pending friend requests between the two users:
    if (targetUserExists) {
      const req1 = doc(dbInstance, 'users', blockedUserId, 'friendRequests', currentUserId);
      const req2 = doc(dbInstance, 'users', currentUserId, 'friendRequests', blockedUserId);
      const [snapReq1, snapReq2] = await Promise.all([getDoc(req1), getDoc(req2)]);
      if (snapReq1.exists()) {
        batch.delete(req1);
      }
      if (snapReq2.exists()) {
        batch.delete(req2);
      }
    } else {
      const req2 = doc(dbInstance, 'users', currentUserId, 'friendRequests', blockedUserId);
      const snapReq2 = await getDoc(req2);
      if (snapReq2.exists()) {
        batch.delete(req2);
      }
    }

    // 5. Invalidate / cancel pending game invites between the two users
    try {
      const incomingInvitesSnap = await getDocs(
        query(
          collectionGroup(dbInstance, 'invites'),
          where('inviteeId', '==', currentUserId),
          where('status', '==', 'pending')
        )
      );
      for (const d of incomingInvitesSnap.docs) {
        if (d.data().inviterId === blockedUserId) {
          batch.update(d.ref, {
            status: 'declined',
            respondedAt: nowISO
          });
        }
      }
    } catch (e) {
      console.warn('[Firestore Block] Could not clean incoming invites:', e);
    }

    try {
      const outgoingInvitesSnap = await getDocs(
        query(
          collectionGroup(dbInstance, 'invites'),
          where('inviteeId', '==', blockedUserId),
          where('status', '==', 'pending')
        )
      );
      for (const d of outgoingInvitesSnap.docs) {
        if (d.data().inviterId === currentUserId) {
          batch.update(d.ref, {
            status: 'cancelled',
            respondedAt: nowISO
          });
        }
      }
    } catch (e) {
      console.warn('[Firestore Block] Could not clean outgoing invites:', e);
    }

    // Update synchronized user counters with non-negative guarantee only if counters were affected
    const myCountsChanged = myFollowingCount !== (currentUserData.followingCount ?? 0) ||
      myFollowerCount !== (currentUserData.followerCount ?? 0) ||
      myFriendCount !== (currentUserData.friendCount ?? 0);

    if (myCountsChanged) {
      batch.set(currentUserRef, {
        followingCount: myFollowingCount,
        followerCount: myFollowerCount,
        friendCount: myFriendCount,
        lastSocialTargetId: blockedUserId,
        updatedAt: nowISO
      }, { merge: true });
    }

    if (targetUserExists) {
      const otherCountsChanged = otherFollowingCount !== (targetUserData.followingCount ?? 0) ||
        otherFollowerCount !== (targetUserData.followerCount ?? 0) ||
        otherFriendCount !== (targetUserData.friendCount ?? 0);

      if (otherCountsChanged) {
        const targetUpdate: Record<string, any> = { updatedAt: nowISO };
        if (otherFollowingCount !== (targetUserData.followingCount ?? 0)) {
          targetUpdate.followingCount = otherFollowingCount;
        }
        if (otherFollowerCount !== (targetUserData.followerCount ?? 0)) {
          targetUpdate.followerCount = otherFollowerCount;
        }
        if (otherFriendCount !== (targetUserData.friendCount ?? 0)) {
          targetUpdate.friendCount = otherFriendCount;
        }

        batch.set(targetUserRef, targetUpdate, { merge: true });
      }
    }

    await batch.commit();
    console.log(`[Firestore Block] Successfully blocked user ${blockedUserId} and committed mutual relationship cleanup`);
  } catch (err: any) {
    console.error(`[Firestore Block] Failed to block user ${blockedUserId}:`, err);
    handleFirestoreError(err, OperationType.WRITE, `users/${currentUserId}/blocked/${blockedUserId}`);
  }
}

/**
 * Unblocks a player in Cloud Firestore.
 * Subcollection: users/{userId}/blocked/{blockedUserId}
 * Relationships are NOT automatically restored; they start fresh.
 */
export async function unblockPlayerInFirestore(blockedUserId: string): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');

  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to unblock players.');
  }

  const currentUserId = currentAuthUser.uid;
  const blockDocRef = doc(dbInstance, 'users', currentUserId, 'blocked', blockedUserId);

  try {
    const snap = await getDoc(blockDocRef);
    if (!snap.exists()) {
      return;
    }

    await deleteDoc(blockDocRef);
    console.log(`[Firestore Block] Successfully unblocked user ${blockedUserId}`);
  } catch (err: any) {
    console.error(`[Firestore Block] Failed to unblock user ${blockedUserId}:`, err);
    handleFirestoreError(err, OperationType.DELETE, `users/${currentUserId}/blocked/${blockedUserId}`);
  }
}

/**
 * Subscribes to real-time updates of the current user's blocked users list.
 * Scalable approach: Returns a Set of blockedUserIds in a single real-time listener.
 * Path: users/{userId}/blocked
 */
export function subscribeToBlockedPlayers(
  userId: string,
  onBlockedIds: (ids: Set<string>) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  if (!dbInstance || !userId) {
    onBlockedIds(new Set());
    return () => {};
  }

  const blockedCol = collection(dbInstance, 'users', userId, 'blocked');

  return onSnapshot(
    blockedCol,
    (snap) => {
      const ids = new Set<string>();
      snap.forEach(docSnap => {
        ids.add(docSnap.id);
      });
      onBlockedIds(ids);
    },
    (err) => {
      console.error(`[Firestore Block] Snapshot error in subscribeToBlockedPlayers:`, err);
      if (onError) onError(err);
    }
  );
}

/**
 * Submits a community moderation report to Cloud Firestore.
 * Structure: reports/{reportId}
 * Enforces:
 * - Authenticated user
 * - Target player or target game must be present
 * - Valid reason
 * - Status initialized strictly to 'open'
 * - Prevents duplicate report spam for the same target
 */
export async function createReportInFirestore(report: {
  reportedUserId?: string;
  reportedGameId?: string;
  reason: ReportReason;
  details?: string;
}): Promise<string> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');

  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('You must be signed in to submit a report.');
  }

  const currentUserId = currentAuthUser.uid;
  if (!report.reportedUserId && !report.reportedGameId) {
    throw new Error('A report must specify either a reported player or a reported game.');
  }

  if (report.reportedUserId) {
    if (report.reportedUserId === currentUserId) {
      throw new Error('You cannot report yourself.');
    }
    if (report.reportedUserId === 'user-current') {
      throw new Error('Invalid report target: demo user profiles cannot be reported.');
    }
  }

  const validReasons: ReportReason[] = [
    'spam',
    'harassment',
    'inappropriate_behavior',
    'fake_profile',
    'scam_or_fraud',
    'unsafe_behavior',
    'other'
  ];
  if (!validReasons.includes(report.reason)) {
    throw new Error('Invalid report reason provided.');
  }

  // Deterministic report ID prevents spam duplicates from the same user for the same target
  const targetKey = report.reportedUserId ? `u_${report.reportedUserId}` : `g_${report.reportedGameId}`;
  const reportId = `rep_${currentUserId}_${targetKey}`;
  const reportDocRef = doc(dbInstance, 'reports', reportId);

  // Check if an existing open report already exists to prevent duplicate report spam
  try {
    const existingSnap = await getDoc(reportDocRef);
    if (existingSnap.exists()) {
      const existingData = existingSnap.data();
      if (existingData.status === 'open') {
        // Return existing report ID without duplicate error to the user
        return reportId;
      }
    }
  } catch (_readErr) {
    // If getDoc failed because the document does not exist yet, proceed to create it
  }

  try {

    const nowISO = new Date().toISOString();
    const payload: Record<string, any> = {
      id: reportId,
      reporterId: currentUserId,
      reason: report.reason,
      status: 'open' as ReportStatus,
      createdAt: nowISO,
      updatedAt: nowISO
    };

    if (report.reportedUserId) payload.reportedUserId = report.reportedUserId;
    if (report.reportedGameId) payload.reportedGameId = report.reportedGameId;
    if (report.details?.trim()) {
      payload.details = report.details.trim().slice(0, 1000);
    }

    await setDoc(reportDocRef, payload);
    console.log(`[Firestore Report] Report ${reportId} successfully submitted`);
    return reportId;
  } catch (err: any) {
    console.error(`[Firestore Report] Failed to create report:`, err);
    handleFirestoreError(err, OperationType.CREATE, `reports/${reportId}`);
  }
}

// =====================================================================
// ADMIN & MODERATION BACKEND
// Trusted authorization, moderation workflow, audit logs, and game actions
// =====================================================================

/**
 * Checks whether the currently authenticated user has active administrator privileges (SEC-06).
 * Strictly evaluates `/admins/{uid}` (active=true, role='admin', uid==auth.uid, revokedAt==null)
 * AND requires `emailVerified === true`.
 * ZERO hardcoded email grants, ZERO client auto-bootstrapping, ZERO profile field trust.
 */
export async function checkIsAdminInFirestore(): Promise<boolean> {
  if (!dbInstance || !authInstance) return false;
  const currentAuthUser = authInstance.currentUser;
  if (!currentAuthUser?.uid || !currentAuthUser.emailVerified) return false;

  try {
    const adminDocRef = doc(dbInstance, 'admins', currentAuthUser.uid);
    const snap = await getDoc(adminDocRef);
    if (!snap.exists()) return false;
    return isAdminRegistryRecordActive(snap.data(), currentAuthUser.uid, Boolean(currentAuthUser.emailVerified));
  } catch (err) {
    logAuthErrorSafely('admin_check', err);
    return false;
  }
}

/**
 * Checks whether a target UID is an active administrator in `/admins/{targetUid}`.
 * Used to protect fellow administrators from bans, hosting restrictions, and deletions.
 */
export async function isTargetUidActiveAdmin(targetUid: string): Promise<boolean> {
  if (!dbInstance || !targetUid) return false;
  try {
    const snap = await getDoc(doc(dbInstance, 'admins', targetUid));
    if (!snap.exists()) return false;
    return isAdminRegistryRecordActive(snap.data(), targetUid, true);
  } catch {
    return false;
  }
}

/**
 * Real-time listener for the authenticated user's authoritative `/admins/{uid}` record.
 * Ensures revoking an administrator immediately drops admin privileges in active browser sessions.
 */
export function subscribeToAdminStatus(
  uid: string,
  emailVerified: boolean,
  onChange: (isAdmin: boolean) => void
): Unsubscribe {
  if (!dbInstance || !uid || !emailVerified) {
    onChange(false);
    return () => {};
  }

  const adminDocRef = doc(dbInstance, 'admins', uid);
  return onSnapshot(
    adminDocRef,
    (snap) => {
      if (!snap.exists()) {
        onChange(false);
        return;
      }
      onChange(isAdminRegistryRecordActive(snap.data(), uid, emailVerified));
    },
    () => {
      onChange(false);
    }
  );
}

/**
 * Appends an immutable moderation audit log entry to `moderationLogs/{logId}`.
 * Strictly requires authorized moderator authentication and matching moderatorId.
 */
export async function logModerationAction(entry: {
  action: ModerationAction;
  targetType: ModerationTargetType;
  targetId: string;
  reportId?: string;
  reason?: string;
  resolution?: string;
  modifiedFields?: string[];
  details?: string;
  outcome?: 'success' | 'partial' | 'failed';
  previousState?: string;
  updatedState?: string;
}): Promise<string> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to log moderation actions.');
  }

  const logCol = collection(dbInstance, 'moderationLogs');
  const nowISO = new Date().toISOString();
  const logRef = doc(logCol);

  const payload: ModerationLogEntry = {
    id: logRef.id,
    moderatorId: currentAuthUser.uid,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId,
    createdAt: nowISO,
    createdAtISO: nowISO
  };

  if (entry.reportId) payload.reportId = entry.reportId;
  if (entry.reason) payload.reason = entry.reason.trim();
  if (entry.resolution) payload.resolution = entry.resolution.trim();
  if (entry.modifiedFields && Array.isArray(entry.modifiedFields)) payload.modifiedFields = entry.modifiedFields;
  if (entry.details) payload.details = entry.details.trim();
  if (entry.outcome) payload.outcome = entry.outcome;
  if (entry.previousState) payload.previousState = entry.previousState.slice(0, 500);
  if (entry.updatedState) payload.updatedState = entry.updatedState.slice(0, 500);

  try {
    await setDoc(logRef, sanitizeFirestoreData(payload));
    return logRef.id;
  } catch (err: any) {
    logAuthErrorSafely('moderation_log_create', err);
    handleFirestoreError(err, OperationType.CREATE, `moderationLogs/${logRef.id}`);
  }
}

/**
 * Fetches moderation reports from Firestore with status filtering and bounded limits.
 * Authorized for moderators and admins only.
 * Avoids unbounded collection queries and preserves newest-first ordering.
 */
export async function fetchReportsFromFirestore(options?: {
  status?: ReportStatus | 'all';
  limitCount?: number;
}): Promise<ReportDocument[]> {
  if (!dbInstance) return [];

  const maxLimit = Math.min(100, Math.max(1, options?.limitCount || 50));
  const reportsCol = collection(dbInstance, 'reports');

  try {
    let snap;
    try {
      let q;
      if (options?.status && options.status !== 'all') {
        q = query(
          reportsCol,
          where('status', '==', options.status),
          orderBy('createdAt', 'desc'),
          limit(maxLimit)
        );
      } else {
        q = query(
          reportsCol,
          orderBy('createdAt', 'desc'),
          limit(maxLimit)
        );
      }
      snap = await getDocs(q);
    } catch (queryErr) {
      console.warn('[Firestore Reports] Specific query failed, attempting unindexed fallback:', queryErr);
      const fallbackQ = query(reportsCol, limit(maxLimit));
      snap = await getDocs(fallbackQ);
    }

    const results: ReportDocument[] = [];
    snap.forEach(d => {
      const data = d.data();
      if (!options?.status || options.status === 'all' || data.status === options.status) {
        results.push({
          id: d.id,
          reporterId: data.reporterId || '',
          reportedUserId: data.reportedUserId || undefined,
          reportedGameId: data.reportedGameId || undefined,
          reason: data.reason || 'other',
          details: data.details || undefined,
          status: (data.status as ReportStatus) || 'open',
          createdAt: data.createdAt || new Date().toISOString(),
          updatedAt: data.updatedAt || undefined,
          moderatorId: data.moderatorId || undefined,
          resolution: data.resolution || undefined,
          dismissalReason: data.dismissalReason || undefined,
          resolvedAt: data.resolvedAt || undefined,
          dismissedAt: data.dismissedAt || undefined,
          reviewedAt: data.reviewedAt || undefined
        });
      }
    });

    results.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    return results;
  } catch (err: any) {
    console.error('[Firestore Reports] Failed to fetch reports:', err);
    handleFirestoreError(err, OperationType.LIST, 'reports');
  }
}

/**
 * Subscribes to real-time reports with optional status filtering for the admin queue.
 */
export function subscribeToReportsInFirestore(
  onReports: (reports: ReportDocument[]) => void,
  onError?: (err: Error) => void,
  statusFilter?: ReportStatus | 'all',
  limitCount = 50
): Unsubscribe {
  if (!dbInstance) {
    onReports([]);
    return () => {};
  }

  const reportsCol = collection(dbInstance, 'reports');
  const maxLimit = Math.min(100, Math.max(1, limitCount));

  const mapSnapshot = (snap: any) => {
    const items: ReportDocument[] = [];
    snap.forEach((d: any) => {
      const data = d.data();
      if (!statusFilter || statusFilter === 'all' || data.status === statusFilter) {
        items.push({
          id: d.id,
          reporterId: data.reporterId || '',
          reportedUserId: data.reportedUserId || undefined,
          reportedGameId: data.reportedGameId || undefined,
          reason: data.reason || 'other',
          details: data.details || undefined,
          status: (data.status as ReportStatus) || 'open',
          createdAt: data.createdAt || new Date().toISOString(),
          updatedAt: data.updatedAt || undefined,
          moderatorId: data.moderatorId || undefined,
          resolution: data.resolution || undefined,
          dismissalReason: data.dismissalReason || undefined,
          resolvedAt: data.resolvedAt || undefined,
          dismissedAt: data.dismissedAt || undefined,
          reviewedAt: data.reviewedAt || undefined
        });
      }
    });
    items.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    onReports(items);
  };

  try {
    const q = query(reportsCol, orderBy('createdAt', 'desc'), limit(maxLimit));
    return onSnapshot(
      q,
      mapSnapshot,
      (err) => {
        console.warn('[Firestore Reports] Primary snapshot listener error, attempting fallback query:', err);
        try {
          const fallbackQ = query(reportsCol, limit(maxLimit));
          return onSnapshot(
            fallbackQ,
            mapSnapshot,
            (fallbackErr) => {
              console.warn('[Firestore Reports] Fallback snapshot listener error:', fallbackErr);
              if (onError) onError(fallbackErr);
            }
          );
        } catch {
          if (onError) onError(err);
        }
      }
    );
  } catch {
    const fallbackQ = query(reportsCol, limit(maxLimit));
    return onSnapshot(
      fallbackQ,
      mapSnapshot,
      (err) => {
        console.warn('[Firestore Reports] Snapshot error in subscribeToReports:', err);
        if (onError) onError(err);
      }
    );
  }
}

/**
 * Validates whether a moderation report status transition is permitted.
 */
export function isValidReportStatusTransition(currentStatus: string, targetStatus: ReportStatus): boolean {
  if (targetStatus === 'reviewing') {
    return currentStatus === 'open';
  }
  if (targetStatus === 'resolved' || targetStatus === 'dismissed') {
    return currentStatus === 'open' || currentStatus === 'reviewing';
  }
  return false;
}

/**
 * Transitions a report from 'open' to 'reviewing'.
 * Records moderator attribution and timestamp.
 * Appends an immutable audit log.
 */
export async function reviewReportInFirestore(reportId: string): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to review reports.');
  }

  const moderatorId = currentAuthUser.uid;
  const reportDocRef = doc(dbInstance, 'reports', reportId);
  const nowISO = new Date().toISOString();

  try {
    const snap = await getDoc(reportDocRef);
    if (!snap.exists()) {
      throw new Error('Report not found or has been removed.');
    }

    const data = snap.data();
    if (data.status !== 'open') {
      throw new Error(`Report cannot be moved to reviewing from status: ${data.status}`);
    }

    // Atomic update adhering to firestore.rules
    await updateDoc(reportDocRef, {
      status: 'reviewing',
      moderatorId,
      reviewedAt: nowISO,
      updatedAt: nowISO
    });

    // Write immutable audit log
    await logModerationAction({
      action: 'review_report',
      targetType: 'report',
      targetId: reportId,
      reportId
    });

    console.log(`[Moderation] Report ${reportId} status moved to reviewing by ${moderatorId}`);
  } catch (err: any) {
    console.error(`[Moderation] Failed to review report ${reportId}:`, err);
    handleFirestoreError(err, OperationType.UPDATE, `reports/${reportId}`);
  }
}

/**
 * Resolves a report with a resolution summary.
 * Valid transition from 'open' or 'reviewing' to 'resolved'.
 * Records moderator attribution and timestamp.
 * Appends an immutable audit log.
 */
export async function resolveReportInFirestore(
  reportId: string,
  resolution: string,
  actionTaken?: string
): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to resolve reports.');
  }

  const moderatorId = currentAuthUser.uid;
  const reportDocRef = doc(dbInstance, 'reports', reportId);
  const nowISO = new Date().toISOString();

  try {
    const snap = await getDoc(reportDocRef);
    if (!snap.exists()) {
      throw new Error('Report not found or has been removed.');
    }

    const data = snap.data();
    if (data.status !== 'open' && data.status !== 'reviewing') {
      throw new Error(`Report cannot be resolved from status: ${data.status}`);
    }

    const trimmedResolution = (resolution || 'Report investigated and resolved.').trim();

    await updateDoc(reportDocRef, {
      status: 'resolved',
      moderatorId,
      resolution: trimmedResolution,
      resolvedAt: nowISO,
      updatedAt: nowISO
    });

    await logModerationAction({
      action: 'resolve_report',
      targetType: data.reportedUserId ? 'user' : (data.reportedGameId ? 'game' : 'report'),
      targetId: data.reportedUserId || data.reportedGameId || reportId,
      reportId,
      resolution: trimmedResolution,
      reason: actionTaken || data.reason
    });

    console.log(`[Moderation] Report ${reportId} successfully resolved by ${moderatorId}`);
  } catch (err: any) {
    console.error(`[Moderation] Failed to resolve report ${reportId}:`, err);
    handleFirestoreError(err, OperationType.UPDATE, `reports/${reportId}`);
  }
}

/**
 * Dismisses a report with an explanation reason.
 * Valid transition from 'open' or 'reviewing' to 'dismissed'.
 * Records moderator attribution and timestamp.
 * Appends an immutable audit log.
 */
export async function dismissReportInFirestore(
  reportId: string,
  dismissalReason?: string
): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to dismiss reports.');
  }

  const moderatorId = currentAuthUser.uid;
  const reportDocRef = doc(dbInstance, 'reports', reportId);
  const nowISO = new Date().toISOString();

  try {
    const snap = await getDoc(reportDocRef);
    if (!snap.exists()) {
      throw new Error('Report not found or has been removed.');
    }

    const data = snap.data();
    if (data.status !== 'open' && data.status !== 'reviewing') {
      throw new Error(`Report cannot be dismissed from status: ${data.status}`);
    }

    const trimmedReason = (dismissalReason || 'No violation found upon review.').trim();

    await updateDoc(reportDocRef, {
      status: 'dismissed',
      moderatorId,
      dismissalReason: trimmedReason,
      dismissedAt: nowISO,
      updatedAt: nowISO
    });

    await logModerationAction({
      action: 'dismiss_report',
      targetType: data.reportedUserId ? 'user' : (data.reportedGameId ? 'game' : 'report'),
      targetId: data.reportedUserId || data.reportedGameId || reportId,
      reportId,
      reason: trimmedReason
    });

    console.log(`[Moderation] Report ${reportId} dismissed by ${moderatorId}`);
  } catch (err: any) {
    console.error(`[Moderation] Failed to dismiss report ${reportId}:`, err);
    handleFirestoreError(err, OperationType.UPDATE, `reports/${reportId}`);
  }
}

/**
 * Moderates and force-cancels a problematic game in Firestore.
 * - Allowed only for authorized moderators/admins.
 * - Sets game status to 'Cancelled' with a moderation flag (`moderated: true`).
 * - Preserves historical game, participant, chat, and payment documents intact.
 * - Prevents the organizer from re-opening or modifying the game via firestore.rules.
 * - Appends an immutable moderation audit log.
 */
export async function moderateCancelGameInFirestore(
  gameId: string,
  moderationReason?: string,
  reportId?: string
): Promise<Game> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to perform game moderation.');
  }

  const moderatorId = currentAuthUser.uid;
  const gameDocRef = doc(dbInstance, 'games', gameId);
  const nowISO = new Date().toISOString();

  try {
    const gameSnap = await getDoc(gameDocRef);
    if (!gameSnap.exists()) {
      throw new Error('Game not found or already removed.');
    }

    const gData = gameSnap.data();
    const reasonText = moderationReason || 'Cancelled by La3ib Community Moderation for policy safety.';

    // Update game status to Cancelled with moderated metadata
    await updateDoc(gameDocRef, {
      status: 'Cancelled',
      moderated: true,
      moderatedAt: nowISO,
      moderatedBy: moderatorId,
      moderationReason: reasonText,
      description: gData.description 
        ? `${gData.description}\n[Moderated: ${reasonText}]`
        : `[Moderated: ${reasonText}]`,
      updatedAt: serverTimestamp(),
      updatedAtISO: nowISO
    });

    // Write immutable moderation audit log
    await logModerationAction({
      action: 'cancel_game',
      targetType: 'game',
      targetId: gameId,
      reportId,
      reason: reasonText
    });

    const updatedSnap = await getDoc(gameDocRef);
    return mapFirestoreDocToGame(gameId, updatedSnap.data() || {});
  } catch (err: any) {
    console.error(`[Moderation] Failed to moderate cancel game ${gameId}:`, err);
    handleFirestoreError(err, OperationType.UPDATE, `games/${gameId}`);
  }
}

/**
 * Fetches recent moderation audit logs for the admin dashboard.
 * Read access is restricted to authorized admins via firestore.rules.
 */
export async function fetchModerationLogsFromFirestore(limitCount = 50): Promise<ModerationLogEntry[]> {
  if (!dbInstance) return [];

  const maxLimit = Math.min(100, Math.max(1, limitCount));
  const logsCol = collection(dbInstance, 'moderationLogs');
  const q = query(logsCol, orderBy('createdAt', 'desc'), limit(maxLimit));

  try {
    const snap = await getDocs(q);
    const logs: ModerationLogEntry[] = [];
    snap.forEach(d => {
      const data = d.data();
      logs.push({
        id: d.id,
        moderatorId: data.moderatorId || '',
        action: data.action as ModerationAction,
        targetType: data.targetType as ModerationTargetType,
        targetId: data.targetId || '',
        reportId: data.reportId || undefined,
        reason: data.reason || undefined,
        resolution: data.resolution || undefined,
        createdAt: data.createdAt || new Date().toISOString(),
        createdAtISO: data.createdAtISO || data.createdAt || new Date().toISOString()
      });
    });
    return logs;
  } catch (err: any) {
    console.error('[Firestore Moderation] Failed to fetch moderation logs:', err);
    handleFirestoreError(err, OperationType.LIST, 'moderationLogs');
  }
}

/**
 * Fetches recent moderation audit logs specifically targeting a particular user or game.
 * Used in the Report Investigation Case File and Athlete Moderation History.
 */
export async function fetchTargetModerationHistory(
  targetId: string, 
  limitCount = 15
): Promise<ModerationLogEntry[]> {
  if (!dbInstance || !targetId) return [];

  const maxLimit = Math.min(50, Math.max(1, limitCount));
  const logsCol = collection(dbInstance, 'moderationLogs');
  
  try {
    const q = query(
      logsCol, 
      where('targetId', '==', targetId), 
      limit(maxLimit)
    );
    const snap = await getDocs(q);
    const logs: ModerationLogEntry[] = [];
    snap.forEach(d => {
      const data = d.data();
      logs.push({
        id: d.id,
        moderatorId: data.moderatorId || '',
        action: data.action as ModerationAction,
        targetType: data.targetType as ModerationTargetType,
        targetId: data.targetId || targetId,
        reportId: data.reportId || undefined,
        reason: data.reason || undefined,
        resolution: data.resolution || undefined,
        createdAt: data.createdAt || new Date().toISOString(),
        createdAtISO: data.createdAtISO || data.createdAt || new Date().toISOString()
      });
    });
    logs.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return logs;
  } catch (err: any) {
    console.warn(`[Firestore Moderation] Could not fetch target history for ${targetId}:`, err);
    return [];
  }
}

/**
 * Fetches public athlete profiles from Firestore for the admin player directory.
 * Bounded query prevents unbounded reads.
 */
export async function fetchAthleteDirectory(limitCount = 60): Promise<UserProfile[]> {
  if (!dbInstance) return [];

  const maxLimit = Math.min(100, Math.max(1, limitCount));
  const usersCol = collection(dbInstance, 'users');
  const q = query(usersCol, limit(maxLimit));

  try {
    const snap = await getDocs(q);
    const profiles: UserProfile[] = [];
    snap.forEach(d => {
      profiles.push(mapDocToPublicProfile(d.id, d.data()));
    });
    return profiles;
  } catch (err: any) {
    console.error('[Firestore Athlete Directory] Failed to fetch directory:', err);
    handleFirestoreError(err, OperationType.LIST, 'users');
  }
}

/**
 * Parses an ISO string into a JS Date object (serialized natively as Firestore Timestamp)
 * or null if permanent/unset. Throws if a non-empty string is unparseable.
 */
function parseModerationExpiryDate(iso?: string | null): Date | null {
  if (!iso || !String(iso).trim()) return null;
  const parsed = Date.parse(String(iso).trim());
  if (!Number.isFinite(parsed)) {
    throw new Error('Invalid moderation expiration timestamp format.');
  }
  return new Date(parsed);
}

function normalizeUserModerationDoc(userId: string, data: Record<string, any>): UserModerationRecord {
  const banTs = data.banExpiresAtTs;
  const banExpiresAtIso =
    typeof data.banExpiresAt === 'string' && data.banExpiresAt
      ? data.banExpiresAt
      : banTs && typeof banTs?.toDate === 'function'
      ? banTs.toDate().toISOString()
      : banTs instanceof Date
      ? banTs.toISOString()
      : null;

  const hostTs = data.hostingRestrictionExpiresAtTs;
  const hostExpiresAtIso =
    typeof data.hostingRestrictionExpiresAt === 'string' && data.hostingRestrictionExpiresAt
      ? data.hostingRestrictionExpiresAt
      : hostTs && typeof hostTs?.toDate === 'function'
      ? hostTs.toDate().toISOString()
      : hostTs instanceof Date
      ? hostTs.toISOString()
      : null;

  return {
    userId: data.userId || userId,
    isBanned: data.isBanned === true,
    isSuspended: data.isSuspended === true,
    banReason: typeof data.banReason === 'string' ? data.banReason : null,
    bannedAt: typeof data.bannedAt === 'string' ? data.bannedAt : null,
    banExpiresAt: banExpiresAtIso,
    banExpiresAtTs: banTs ?? null,
    bannedBy: typeof data.bannedBy === 'string' ? data.bannedBy : null,
    unbannedAt: typeof data.unbannedAt === 'string' ? data.unbannedAt : null,
    unbannedBy: typeof data.unbannedBy === 'string' ? data.unbannedBy : null,
    canOrganize: data.canOrganize !== false,
    hostingRestrictionReason: typeof data.hostingRestrictionReason === 'string' ? data.hostingRestrictionReason : null,
    hostingRestrictedAt: typeof data.hostingRestrictedAt === 'string' ? data.hostingRestrictedAt : null,
    hostingRestrictionExpiresAt: hostExpiresAtIso,
    hostingRestrictionExpiresAtTs: hostTs ?? null,
    hostingRestrictedBy: typeof data.hostingRestrictedBy === 'string' ? data.hostingRestrictedBy : null,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : new Date().toISOString(),
    updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : '',
    migratedFromLegacyUserDoc: Boolean(data.migratedFromLegacyUserDoc)
  };
}

/**
 * Fetches a single user's authoritative moderation record from `/userModeration/{userId}`.
 * Readable only by the user themselves (owner) or verified administrators.
 */
export async function fetchUserModerationRecord(userId: string): Promise<UserModerationRecord | null> {
  if (!dbInstance || !userId) return null;
  try {
    const snap = await getDoc(doc(dbInstance, 'userModeration', userId));
    if (!snap.exists()) return null;
    return normalizeUserModerationDoc(userId, snap.data() as Record<string, any>);
  } catch (err) {
    console.warn('[Moderation] Could not fetch userModeration record:', err);
    return null;
  }
}

/**
 * Real-time subscription to the signed-in user's authoritative `/userModeration/{userId}` document.
 */
export function subscribeToUserModeration(
  userId: string,
  onUpdate: (record: UserModerationRecord | null) => void,
  onError?: (err: any) => void
): Unsubscribe {
  if (!dbInstance || !userId) {
    onUpdate(null);
    return () => {};
  }
  const ref = doc(dbInstance, 'userModeration', userId);
  return onSnapshot(
    ref,
    (snap) => {
      if (!snap.exists()) {
        onUpdate(null);
        return;
      }
      onUpdate(normalizeUserModerationDoc(userId, snap.data() as Record<string, any>));
    },
    (err) => {
      if (onError) onError(err);
    }
  );
}

/**
 * Admin-only real-time subscription to `/userModeration` records (bounded query) so the Admin Panel
 * accurately displays private moderation reasons and authoritative restriction states without
 * storing sensitive moderation reasons on public `/users/{uid}` profiles.
 */
export function subscribeToAllUserModeration(
  onUpdate: (recordsByUserId: Record<string, UserModerationRecord>) => void,
  onError?: (err: any) => void,
  limitCount = 200
): Unsubscribe {
  if (!dbInstance) {
    onUpdate({});
    return () => {};
  }
  const q = query(collection(dbInstance, 'userModeration'), limit(Math.min(500, Math.max(1, limitCount))));
  return onSnapshot(
    q,
    (snap) => {
      const map: Record<string, UserModerationRecord> = {};
      snap.forEach((d) => {
        map[d.id] = normalizeUserModerationDoc(d.id, d.data() as Record<string, any>);
      });
      onUpdate(map);
    },
    (err) => {
      if (onError) onError(err);
    }
  );
}

/**
 * Sets an athlete's match-organizing privilege (`canOrganize`).
 * Writes authoritative state to `/userModeration/{userId}` and mirrors `canOrganize` on `/users/{userId}`.
 * Authorized for trusted administrators only.
 */
export async function setAthleteOrganizingStatus(
  userId: string, 
  canOrganize: boolean,
  reason?: string,
  expiresAt?: string | null
): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to update athlete privileges.');
  }

  const userDocRef = doc(dbInstance, 'users', userId);
  const modDocRef = doc(dbInstance, 'userModeration', userId);
  const nowISO = new Date().toISOString();
  const expiresDate = !canOrganize ? parseModerationExpiryDate(expiresAt) : null;

  try {
    const existingMod = await fetchUserModerationRecord(userId);
    const modPayload: Record<string, any> = sanitizeFirestoreData({
      userId,
      isBanned: existingMod?.isBanned === true,
      isSuspended: existingMod?.isSuspended === true,
      banReason: existingMod?.banReason ?? null,
      bannedAt: existingMod?.bannedAt ?? null,
      banExpiresAt: existingMod?.banExpiresAt ?? null,
      banExpiresAtTs: existingMod?.banExpiresAtTs ?? null,
      bannedBy: existingMod?.bannedBy ?? null,
      canOrganize,
      hostingRestrictionReason: canOrganize
        ? null
        : (reason?.trim() || 'Organizer privilege restricted due to policy violation'),
      hostingRestrictedAt: canOrganize ? null : nowISO,
      hostingRestrictionExpiresAt: !canOrganize && expiresDate ? expiresDate.toISOString() : null,
      hostingRestrictionExpiresAtTs: !canOrganize ? expiresDate : null,
      hostingRestrictedBy: canOrganize ? null : currentAuthUser.uid,
      updatedAt: nowISO,
      updatedBy: currentAuthUser.uid
    });

    await setDoc(modDocRef, modPayload, { merge: true });

    // SEC-14: Authoritative moderation state lives exclusively in `/userModeration/{userId}`.
    // Scrub legacy moderation fields off public `/users/{userId}` rather than mirroring them publicly.
    try {
      await updateDoc(userDocRef, {
        canOrganize: deleteField(),
        hostingRestrictionReason: deleteField(),
        hostingRestrictedAt: deleteField(),
        hostingRestrictionExpiresAt: deleteField(),
        hostingRestrictionExpiresAtTs: deleteField(),
        hostingRestrictedBy: deleteField(),
        updatedAt: nowISO
      });
    } catch (mirrorErr: any) {
      // If user profile doc is missing, authoritative /userModeration/{userId} is already enforced.
      const code = String(mirrorErr?.code || '');
      if (!code.includes('not-found')) {
        throw mirrorErr;
      }
    }

    await logModerationAction({
      action: canOrganize ? 'restore_organizer' : 'restrict_organizer',
      targetType: 'user',
      targetId: userId,
      reason: reason || (canOrganize ? 'Organizer privilege restored' : 'Organizer privilege restricted due to policy violation')
    });

    console.log(`[Moderation] Set canOrganize = ${canOrganize} for user ${userId} (authoritative userModeration updated)`);
  } catch (err: any) {
    console.error(`[Moderation] Failed to set organizing status for ${userId}:`, err);
    handleFirestoreError(err, OperationType.UPDATE, `userModeration/${userId}`);
  }
}

/**
 * Bans a player account with permanent or temporary expiration and audit logging.
 * Writes authoritative state (including Firestore Timestamp expiry & private banReason) to
 * `/userModeration/{userId}` and removes sensitive `banReason`/`bannedBy` from public `/users/{userId}`.
 * Admin-only operation. Prevents self-ban or banning fellow administrators.
 */
export async function banPlayerInFirestore(
  userId: string,
  params: {
    isPermanent: boolean;
    expiresAt?: string | null;
    reason?: string;
  }
): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to ban player accounts.');
  }

  if (userId === currentAuthUser.uid) {
    throw new Error('Administrators cannot ban their own account.');
  }

  const userDocRef = doc(dbInstance, 'users', userId);
  const modDocRef = doc(dbInstance, 'userModeration', userId);
  const nowISO = new Date().toISOString();
  const expiresDate = params.isPermanent ? null : parseModerationExpiryDate(params.expiresAt);
  const normalizedExpiresIso = expiresDate ? expiresDate.toISOString() : null;
  const cleanReason = params.reason?.trim() || 'Account suspended for policy violations';

  try {
    const [targetSnap, targetIsAdmin] = await Promise.all([
      getDoc(userDocRef),
      isTargetUidActiveAdmin(userId)
    ]);
    if (targetIsAdmin || (targetSnap.exists() && targetSnap.data()?.isAdmin)) {
      throw new Error('Cannot ban another administrator account.');
    }

    const existingMod = await fetchUserModerationRecord(userId);
    const modPayload: Record<string, any> = sanitizeFirestoreData({
      userId,
      isBanned: true,
      isSuspended: true,
      banReason: cleanReason,
      bannedAt: nowISO,
      banExpiresAt: normalizedExpiresIso,
      banExpiresAtTs: expiresDate,
      bannedBy: currentAuthUser.uid,
      unbannedAt: null,
      unbannedBy: null,
      canOrganize: false,
      hostingRestrictionReason: existingMod?.hostingRestrictionReason ?? null,
      hostingRestrictedAt: existingMod?.hostingRestrictedAt ?? null,
      hostingRestrictionExpiresAt: existingMod?.hostingRestrictionExpiresAt ?? null,
      hostingRestrictionExpiresAtTs: existingMod?.hostingRestrictionExpiresAtTs ?? null,
      hostingRestrictedBy: existingMod?.hostingRestrictedBy ?? null,
      updatedAt: nowISO,
      updatedBy: currentAuthUser.uid
    });

    // 1. Write authoritative moderation document first
    await setDoc(modDocRef, modPayload, { merge: true });

    // 2. SEC-14: Authoritative ban state lives exclusively in `/userModeration/{userId}`.
    //    Scrub all legacy moderation metadata from public `/users/{userId}` so private moderation state is never public.
    if (targetSnap.exists()) {
      await updateDoc(userDocRef, {
        isBanned: deleteField(),
        isSuspended: deleteField(),
        canOrganize: deleteField(),
        banReason: deleteField(),
        bannedAt: deleteField(),
        bannedBy: deleteField(),
        banExpiresAt: deleteField(),
        banExpiresAtTs: deleteField(),
        unbannedAt: deleteField(),
        unbannedBy: deleteField(),
        updatedAt: nowISO
      });
    }

    await logModerationAction({
      action: 'ban_user',
      targetType: 'user',
      targetId: userId,
      reason: `[${params.isPermanent ? 'Permanent' : 'Temporary until ' + normalizedExpiresIso}] ${cleanReason}`
    });

    console.log(`[Moderation] Banned user ${userId} (permanent=${params.isPermanent}, authoritative userModeration updated)`);
  } catch (err: any) {
    console.error(`[Moderation] Failed to ban user ${userId}:`, err);
    handleFirestoreError(err, OperationType.UPDATE, `userModeration/${userId}`);
  }
}

/**
 * Unbans a player account, clearing active ban restrictions in `/userModeration/{userId}`
 * and mirroring state onto `/users/{userId}` while preserving any independent hosting restriction.
 * Admin-only operation.
 */
export async function unbanPlayerInFirestore(
  userId: string,
  reason?: string
): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to unban player accounts.');
  }

  const userDocRef = doc(dbInstance, 'users', userId);
  const modDocRef = doc(dbInstance, 'userModeration', userId);
  const nowISO = new Date().toISOString();

  try {
    const existingMod = await fetchUserModerationRecord(userId);
    // Preserve an independent hosting restriction if one was explicitly applied separately from the ban
    const hasIndependentHostingRestriction = Boolean(
      existingMod && existingMod.canOrganize === false && existingMod.hostingRestrictedAt
    );
    const nextCanOrganize = !hasIndependentHostingRestriction;

    const modPayload: Record<string, any> = sanitizeFirestoreData({
      userId,
      isBanned: false,
      isSuspended: false,
      banReason: null,
      banExpiresAt: null,
      banExpiresAtTs: null,
      unbannedAt: nowISO,
      unbannedBy: currentAuthUser.uid,
      canOrganize: nextCanOrganize,
      updatedAt: nowISO,
      updatedBy: currentAuthUser.uid
    });

    await setDoc(modDocRef, modPayload, { merge: true });

    // SEC-14: Scrub any legacy moderation fields from public `/users/{userId}`
    try {
      await updateDoc(userDocRef, {
        isBanned: deleteField(),
        isSuspended: deleteField(),
        canOrganize: deleteField(),
        banReason: deleteField(),
        bannedAt: deleteField(),
        bannedBy: deleteField(),
        banExpiresAt: deleteField(),
        banExpiresAtTs: deleteField(),
        unbannedAt: deleteField(),
        unbannedBy: deleteField(),
        updatedAt: nowISO
      });
    } catch (mirrorErr: any) {
      const code = String(mirrorErr?.code || '');
      if (!code.includes('not-found')) {
        throw mirrorErr;
      }
    }

    await logModerationAction({
      action: 'unban_user',
      targetType: 'user',
      targetId: userId,
      reason: reason?.trim() || 'Account suspension lifted by administrator'
    });

    console.log(`[Moderation] Unbanned user ${userId} (authoritative userModeration updated)`);
  } catch (err: any) {
    console.error(`[Moderation] Failed to unban user ${userId}:`, err);
    handleFirestoreError(err, OperationType.UPDATE, `userModeration/${userId}`);
  }
}

/**
 * Permanently deletes a player account with resurrection prevention (SEC-11).
 * 1. Verifies target is not self and not an active administrator in `/admins/{userId}`.
 * 2. Invokes backend `/api/admin/delete-player` (which writes `/accountLifecycle/{userId}` tombstone,
 *    cleans up Firestore docs, invokes Identity Toolkit Admin API to disable/delete Firebase Auth
 *    when configured, and writes an immutable audit log).
 * 3. Falls back safely to direct Firestore tombstone + cleanup + audit log if backend route is unreachable,
 *    ensuring `/accountLifecycle/{userId}` = `deleted_by_admin` immediately blocks resurrection in Firestore.
 */
export async function deletePlayerInFirestore(
  userId: string,
  confirmation: string,
  reason?: string
): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('User must be authenticated to delete player accounts.');
  }

  if (userId === currentAuthUser.uid) {
    throw new Error('Administrators cannot delete their own account from player management.');
  }

  if (confirmation.trim() !== 'DELETE') {
    throw new Error('Confirmation string "DELETE" is required to delete player account.');
  }

  const cleanReason = reason?.trim() || 'Player account permanently deleted by administrator';

  // Protect active administrators via authoritative `/admins/{userId}` registry
  const targetIsAdmin = await isTargetUidActiveAdmin(userId);
  if (targetIsAdmin) {
    throw new Error('Cannot delete another administrator account. Revoke admin privileges first.');
  }

  // Preferred path: authoritative backend endpoint (performs real Firebase Auth deletion/disablement when configured)
  try {
    if (typeof fetch === 'function' && typeof currentAuthUser.getIdToken === 'function') {
      const idToken = await currentAuthUser.getIdToken();
      const apiRes = await fetch('/api/admin/delete-player', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`
        },
        body: JSON.stringify({
          targetUserId: userId,
          confirmation: 'DELETE',
          reason: cleanReason
        })
      });

      if (apiRes.ok) {
        return;
      }

      if (apiRes.status === 400 || apiRes.status === 401 || apiRes.status === 403) {
        const errJson = (await apiRes.json().catch(() => null)) as { error?: string } | null;
        throw new Error(errJson?.error || 'Administrator deletion request was rejected.');
      }
    }
  } catch (apiErr: any) {
    // Re-throw explicit authorization/validation rejections; fall back to Firestore tombstone on network unavailability
    if (apiErr?.message && !String(apiErr.message).toLowerCase().includes('fetch')) {
      throw apiErr;
    }
  }

  const userDocRef = doc(dbInstance, 'users', userId);
  const lifecycleRef = doc(dbInstance, 'accountLifecycle', userId);
  const nowISO = new Date().toISOString();

  try {
    const targetSnap = await getDoc(userDocRef);
    if (targetSnap.exists() && targetSnap.data()?.isAdmin) {
      throw new Error('Cannot delete another administrator account.');
    }

    const targetData = targetSnap.exists() ? targetSnap.data() : null;
    const username = targetData?.username;

    // 1. Write resurrection-prevention tombstone FIRST
    await setDoc(
      lifecycleRef,
      sanitizeFirestoreData({
        uid: userId,
        state: 'deleted_by_admin',
        deletionType: 'admin',
        authCleanupStatus: 'manual_required',
        authCleanupMessage:
          'Firestore profile removed and permanently locked against resurrection. Complete Firebase Auth deletion via backend service account or Firebase Console.',
        initiatedBy: currentAuthUser.uid,
        initiatedAt: nowISO,
        completedAt: nowISO,
        reason: cleanReason,
        cleanupSteps: {
          profileDeleted: false,
          privateDeleted: false,
          usernameReleased: false,
          authHandled: false
        },
        updatedAt: nowISO,
        version: 1
      })
    );

    // 2. Verify username ownership before deleting reservation
    let usernameReleased = true;
    if (username) {
      try {
        const norm = normalizeUsername(username);
        const uSnap = await getDoc(doc(dbInstance, 'usernames', norm));
        if (uSnap.exists() && isUsernameReservationOwnedBy(uSnap.data(), userId)) {
          await deleteDoc(doc(dbInstance, 'usernames', norm));
        }
      } catch (uErr) {
        usernameReleased = false;
        logAuthErrorSafely('admin_delete_username_release', uErr);
      }
    }

    // 3. Delete private account and profileDetails documents if present
    let privateDeleted = true;
    try {
      await deleteDoc(doc(dbInstance, 'users', userId, 'private', 'account'));
    } catch {
      privateDeleted = false;
    }
    try {
      await deleteDoc(doc(dbInstance, 'users', userId, 'profileDetails', 'details'));
    } catch {}

    // 4. Delete the public user profile document (preserving /userModeration/{userId} & historical games)
    await deleteDoc(userDocRef);

    // 5. Update tombstone cleanup steps
    try {
      await updateDoc(lifecycleRef, {
        cleanupSteps: {
          profileDeleted: true,
          privateDeleted,
          usernameReleased,
          authHandled: false
        },
        updatedAt: new Date().toISOString(),
        version: 2
      });
    } catch {}

    // 6. Record immutable audit trail
    await logModerationAction({
      action: 'delete_user',
      targetType: 'user',
      targetId: userId,
      reason: cleanReason,
      outcome: 'partial',
      previousState: targetSnap.exists() ? 'active' : 'missing_profile',
      updatedState: 'deleted_by_admin (auth:manual_required)'
    });
  } catch (err: any) {
    logAuthErrorSafely('admin_delete_player', err);
    handleFirestoreError(err, OperationType.DELETE, `users/${userId}`);
  }
}

// =====================================================================
// PAYMENT ARCHITECTURE (Step 1 - Provider-Agnostic Core)
// Path: games/{gameId}/payments/{userId}
// =====================================================================

/**
 * Validates allowed payment status transitions according to the state machine:
 * unpaid → pending | cancelled
 * pending → paid | failed | cancelled
 * paid → refunded
 * failed → pending
 * cancelled → pending
 */
export function canTransitionPayment(from: PaymentStatus, to: PaymentStatus): boolean {
  const normFrom = from.toLowerCase() as PaymentStatus;
  const normTo = to.toLowerCase() as PaymentStatus;

  const ALLOWED_TRANSITIONS: Record<string, string[]> = {
    unpaid: ['pending', 'cancelled'],
    pending: ['paid', 'failed', 'cancelled'],
    paid: ['refunded'],
    refunded: [],
    failed: ['pending'],
    cancelled: ['pending']
  };

  return ALLOWED_TRANSITIONS[normFrom]?.includes(normTo) ?? false;
}

/**
 * Fetches the payment record for a specific participant in a game.
 * Path: games/{gameId}/payments/{userId}
 */
export async function getGamePayment(gameId: string, userId: string): Promise<GamePayment | null> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  if (!gameId || !userId) return null;

  const paymentDocRef = doc(dbInstance, 'games', gameId, 'payments', userId);
  try {
    const snap = await getDoc(paymentDocRef);
    if (!snap.exists()) return null;
    const data = snap.data();
    return {
      id: snap.id,
      gameId: data.gameId || gameId,
      userId: data.userId || userId,
      organizerId: data.organizerId || '',
      amountKWD: Number(data.amountKWD || 0),
      currency: 'KWD',
      status: (data.status || 'unpaid').toLowerCase() as PaymentStatus,
      createdAt: data.createdAt || new Date().toISOString(),
      updatedAt: data.updatedAt,
      paidAt: data.paidAt,
      refundedAt: data.refundedAt,
      provider: data.provider,
      providerPaymentId: data.providerPaymentId,
      providerTransactionId: data.providerTransactionId
    };
  } catch (err: any) {
    console.error(`[Firestore Payments] Failed to get payment for user ${userId} in game ${gameId}:`, err);
    return null;
  }
}

/**
 * Subscribes to real-time updates of all participant payment records for a game.
 * Used by the game organizer to view collection status and by participants.
 * Path: games/{gameId}/payments
 */
export function subscribeToGamePayments(
  gameId: string,
  onPayments: (payments: Record<string, GamePayment>) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  if (!dbInstance || !gameId) {
    onPayments({});
    return () => {};
  }

  const paymentsCol = collection(dbInstance, 'games', gameId, 'payments');

  return onSnapshot(
    paymentsCol,
    (snap) => {
      const records: Record<string, GamePayment> = {};
      snap.forEach(docSnap => {
        const data = docSnap.data();
        records[docSnap.id] = {
          id: docSnap.id,
          gameId: data.gameId || gameId,
          userId: data.userId || docSnap.id,
          organizerId: data.organizerId || '',
          amountKWD: Number(data.amountKWD || 0),
          currency: 'KWD',
          status: (data.status || 'unpaid').toLowerCase() as PaymentStatus,
          createdAt: data.createdAt || new Date().toISOString(),
          updatedAt: data.updatedAt,
          paidAt: data.paidAt,
          refundedAt: data.refundedAt,
          provider: data.provider,
          providerPaymentId: data.providerPaymentId,
          providerTransactionId: data.providerTransactionId
        };
      });
      onPayments(records);
    },
    (err) => {
      console.warn(`[Firestore Payments] Subscription notice for game ${gameId}:`, err);
      if (onError) onError(err);
    }
  );
}

/**
 * Initializes a participant's payment record in Cloud Firestore if it does not already exist.
 * The amount is authoritative, retrieved directly from the game's pricePerPlayerKWD.
 */
export async function initializeGamePayment(gameId: string, userId: string): Promise<GamePayment> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  if (!gameId || !userId) throw new Error('gameId and userId are required to initialize payment.');

  const paymentDocRef = doc(dbInstance, 'games', gameId, 'payments', userId);
  const nowISO = new Date().toISOString();

  try {
    const existingSnap = await getDoc(paymentDocRef);
    if (existingSnap.exists()) {
      const d = existingSnap.data();
      return {
        id: existingSnap.id,
        gameId: d.gameId || gameId,
        userId: d.userId || userId,
        organizerId: d.organizerId || '',
        amountKWD: Number(d.amountKWD || 0),
        currency: 'KWD',
        status: (d.status || 'unpaid').toLowerCase() as PaymentStatus,
        createdAt: d.createdAt || nowISO,
        updatedAt: d.updatedAt,
        paidAt: d.paidAt,
        refundedAt: d.refundedAt,
        provider: d.provider,
        providerPaymentId: d.providerPaymentId,
        providerTransactionId: d.providerTransactionId
      };
    }

    // Retrieve authoritative game price and organizer
    const gameDocRef = doc(dbInstance, 'games', gameId);
    const gameSnap = await getDoc(gameDocRef);
    if (!gameSnap.exists()) {
      throw new Error('Game does not exist.');
    }

    const gData = gameSnap.data();
    // SEC-16: Reject payment initialization on expired, completed, cancelled, or moderated games
    if (isGameLockedForPaymentMutations(gData as any)) {
      throw new Error('This game has ended or was cancelled. New payment records cannot be initialized.');
    }

    const participantIds = Array.isArray(gData.participantIds) ? gData.participantIds : [];
    const participants = Array.isArray(gData.participants) ? gData.participants : [];
    const organizerUid = gData.organizerId || (gData.organizer && gData.organizer.id) || '';
    const isParticipant =
      organizerUid === userId ||
      participantIds.includes(userId) ||
      participants.some((p: any) => p?.userId === userId || p?.id === userId);
    if (!isParticipant) {
      throw new Error('Only joined participants can initialize a payment record for this match.');
    }

    const authoritativePrice = Number(gData.pricePerPlayerKWD ?? gData.pricePerPlayer ?? 0);
    const initialStatus: PaymentStatus = authoritativePrice > 0 ? 'unpaid' : 'paid';

    const newPayment: GamePayment = {
      id: userId,
      gameId,
      userId,
      organizerId: organizerUid,
      amountKWD: authoritativePrice,
      currency: 'KWD',
      status: initialStatus,
      verificationSource: authoritativePrice > 0 ? 'none' : 'free_game',
      createdAt: nowISO,
      updatedAt: nowISO
    };

    await setDoc(paymentDocRef, newPayment);
    console.log(`[Firestore Payments] Payment initialized for ${userId} in game ${gameId}:`, initialStatus);
    return newPayment;
  } catch (err: any) {
    console.error(`[Firestore Payments] Failed to initialize payment:`, err);
    handleFirestoreError(err, OperationType.CREATE, `games/${gameId}/payments/${userId}`);
    throw err;
  }
}

/**
 * Authoritative Admin Manual Payment Adjustment Helper (SEC-12 & SEC-16).
 * Routes verified administrator adjustments/refunds through POST /api/admin/update-payment
 * with the caller's Firebase ID token so non-admins can NEVER self-mark payments as paid/refunded.
 */
export async function adminUpdateGamePayment(params: {
  gameId: string;
  targetUserId: string;
  status: 'unpaid' | 'pending' | 'paid' | 'refunded' | 'cancelled';
  reason?: string;
}): Promise<GamePayment> {
  const currentUser = authInstance?.currentUser;
  if (!currentUser) {
    throw new Error('Administrator authentication is required to adjust payment status.');
  }
  const idToken = await currentUser.getIdToken();
  const res = await fetch('/api/admin/update-payment', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`
    },
    body: JSON.stringify({
      gameId: params.gameId,
      targetUserId: params.targetUserId,
      status: params.status,
      reason: params.reason
    })
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || !data.success) {
    throw new Error(data.error || 'Payment adjustment was rejected by the server.');
  }
  const refreshed = await getGamePayment(params.gameId, params.targetUserId);
  if (refreshed) return refreshed;
  return {
    id: params.targetUserId,
    gameId: params.gameId,
    userId: params.targetUserId,
    organizerId: '',
    amountKWD: 0,
    currency: 'KWD',
    status: params.status,
    verificationSource: 'admin_manual_adjustment',
    adjustedBy: data.adjustedBy,
    adjustmentReason: data.reason,
    createdAt: data.updatedAt || new Date().toISOString(),
    updatedAt: data.updatedAt || new Date().toISOString()
  };
}

/**
 * SEC-12: Direct client-side payment simulation (`paid`) is disabled in authenticated production mode.
 * Verified administrators performing manual reconciliations are routed through `/api/admin/update-payment`
 * with `verificationSource: 'admin_manual_adjustment'` (never claiming gateway-verified settlement).
 */
export async function simulateGamePayment(gameId: string, userId: string): Promise<GamePayment> {
  return adminUpdateGamePayment({
    gameId,
    targetUserId: userId,
    status: 'paid',
    reason: 'Administrator manual payment confirmation'
  });
}

/**
 * SEC-12: Direct client-side refund simulation (`refunded`) is disabled in authenticated production mode.
 * Verified administrators issuing manual refunds are routed through `/api/admin/update-payment`.
 */
export async function simulateGameRefund(gameId: string, userId: string): Promise<GamePayment> {
  return adminUpdateGamePayment({
    gameId,
    targetUserId: userId,
    status: 'refunded',
    reason: 'Administrator manual refund adjustment'
  });
}

/**
 * Submits a Payment Link Request from an eligible joined participant to the match host.
 * Enforces:
 * 1. Participant is authenticated and cannot be the host.
 * 2. Game exists with costSharing enabled and 'request_link' among selected methods.
 * 3. Requester is an active joined participant of the game.
 * 4. Atomic runTransaction prevents duplicate outstanding ('pending') requests.
 * 5. Dispatches a real-time notification to the host with participant and game details.
 */
export async function requestPaymentLinkInFirestore(params: {
  gameId: string;
  requesterId: string;
  requesterName: string;
  requesterAvatar?: string;
  hostId: string;
  gameTitle?: string;
}): Promise<PaymentLinkRequest> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  if (!params.gameId || !params.requesterId || !params.hostId) {
    throw new Error('Game ID, requester ID, and host ID are required.');
  }

  // Requester cannot be the host
  if (params.requesterId === params.hostId) {
    throw new Error('Match host cannot request a payment link from themselves.');
  }

  const gameDocRef = doc(dbInstance, 'games', params.gameId);
  const reqDocRef = doc(dbInstance, 'games', params.gameId, 'paymentLinkRequests', params.requesterId);
  const nowISO = new Date().toISOString();

  let resolvedTitle = params.gameTitle || 'Match';

  const newRequest: PaymentLinkRequest = await runTransaction(dbInstance, async (transaction) => {
    const gameSnap = await transaction.get(gameDocRef);
    if (!gameSnap.exists()) {
      throw new Error('Game not found.');
    }
    const gameData = gameSnap.data();
    resolvedTitle = gameData.title || resolvedTitle;

    // SEC-02: Expired, completed, cancelled, or moderated games cannot accept new payment link requests
    if (
      gameData.status === 'Cancelled' ||
      gameData.status === 'Completed' ||
      gameData.moderated === true ||
      isGameExpiredKuwait(gameData)
    ) {
      throw new Error('This game has ended or was cancelled. New payment link requests are disabled.');
    }

    // Verify host match
    const organizerId = gameData.organizerId || (gameData.organizer && gameData.organizer.id);
    if (organizerId !== params.hostId) {
      throw new Error('Host ID does not match the game organizer.');
    }

    // Verify cost sharing is enabled and request_link is among selected methods
    const costSharing = gameData.costSharing as GameCostSharing | undefined;
    if (!costSharing || !costSharing.enabled || !isCostSharingMethodSelected(costSharing, 'request_link')) {
      throw new Error('Payment link requests are not enabled for this match.');
    }

    // Verify requester is a joined participant
    const participantIds = Array.isArray(gameData.participantIds) ? gameData.participantIds : [];
    const participants = Array.isArray(gameData.participants) ? gameData.participants : [];
    const isParticipant = participantIds.includes(params.requesterId) || 
      participants.some((p: any) => p.userId === params.requesterId || p.id === params.requesterId);
    
    if (!isParticipant) {
      throw new Error('Only joined participants can request a payment link.');
    }

    // Atomic duplicate check: prevent duplicate outstanding requests
    const reqSnap = await transaction.get(reqDocRef);
    if (reqSnap.exists()) {
      const existing = reqSnap.data() as PaymentLinkRequest;
      if (existing.status === 'pending') {
        throw new Error('An outstanding payment link request already exists for this match.');
      }
    }

    const payload: PaymentLinkRequest = {
      id: params.requesterId,
      gameId: params.gameId,
      gameTitle: resolvedTitle,
      requesterId: params.requesterId,
      requesterName: params.requesterName,
      requesterAvatar: params.requesterAvatar || '',
      hostId: params.hostId,
      status: 'pending',
      createdAt: nowISO
    };

    transaction.set(reqDocRef, payload);
    return payload;
  });

  // Notify host with participant and game details using existing notification system
  try {
    await createNotification({
      id: `notif_paylink_${params.gameId}_${params.requesterId}`,
      userId: params.hostId,
      type: 'payment_link_request',
      title: 'Payment Link Request',
      body: `${params.requesterName} requested a payment link for "${resolvedTitle}".`,
      gameId: params.gameId,
      actorId: params.requesterId,
      actorName: params.requesterName,
      actorPhotoURL: params.requesterAvatar
    });
  } catch (notifErr) {
    console.warn('[Firestore] Notice during payment link request notification:', notifErr);
  }

  return newRequest;
}

/**
 * Marks an outstanding Payment Link Request as handled by the host.
 * Enforces:
 * 1. Caller is the host of the game.
 * 2. Request exists.
 * 3. Status transitions from 'pending' to 'handled'.
 */
export async function markPaymentLinkRequestHandledInFirestore(params: {
  gameId: string;
  requesterId: string;
  hostId: string;
  paymentLinkUrl?: string;
}): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  if (params.paymentLinkUrl !== undefined && params.paymentLinkUrl.trim() !== '') {
    if (!isValidPaymentLinkUrl(params.paymentLinkUrl.trim())) {
      throw new Error('Payment link URL must be a valid HTTPS link.');
    }
  }
  const firestore = dbInstance;
  const reqDocRef = doc(firestore, 'games', params.gameId, 'paymentLinkRequests', params.requesterId);
  const nowISO = new Date().toISOString();

  await runTransaction(firestore, async (transaction) => {
    const gameDocRef = doc(firestore, 'games', params.gameId);
    const gameSnap = await transaction.get(gameDocRef);
    if (!gameSnap.exists()) {
      throw new Error('Game not found.');
    }
    const gameData = gameSnap.data();
    // SEC-16: Lock payment link handling on expired, completed, cancelled, or moderated games
    if (isGameLockedForPaymentMutations(gameData as any)) {
      throw new Error('This game has ended or was cancelled. Payment link requests can no longer be updated.');
    }
    const organizerId = gameData.organizerId || (gameData.organizer && gameData.organizer.id);
    if (organizerId !== params.hostId) {
      throw new Error('Only the match host can mark payment link requests as handled.');
    }

    const reqSnap = await transaction.get(reqDocRef);
    if (!reqSnap.exists()) {
      throw new Error('Payment link request not found.');
    }

    const updatePayload: Record<string, any> = {
      status: 'handled',
      handledAt: nowISO,
      updatedAt: nowISO
    };
    if (params.paymentLinkUrl && params.paymentLinkUrl.trim()) {
      updatePayload.paymentLinkUrl = params.paymentLinkUrl.trim();
    }

    transaction.update(reqDocRef, updatePayload);
  });
}

/**
 * Real-time subscription to payment link requests for a game.
 */
export function subscribeToPaymentLinkRequestsForGame(
  gameId: string,
  onRequests: (requests: PaymentLinkRequest[]) => void,
  onError?: (err: Error) => void
): () => void {
  if (!dbInstance) {
    onRequests([]);
    return () => {};
  }

  const colRef = collection(dbInstance, 'games', gameId, 'paymentLinkRequests');
  const unsubscribe = onSnapshot(
    colRef,
    (snapshot) => {
      const requests: PaymentLinkRequest[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          gameId: data.gameId || gameId,
          gameTitle: data.gameTitle || '',
          requesterId: data.requesterId || d.id,
          requesterName: data.requesterName || 'Player',
          requesterAvatar: data.requesterAvatar || '',
          hostId: data.hostId || '',
          status: (data.status as PaymentLinkRequestStatus) || 'pending',
          createdAt: data.createdAt || '',
          handledAt: data.handledAt,
          paymentLinkUrl: data.paymentLinkUrl
        };
      });
      onRequests(requests);
    },
    (err) => {
      console.warn(`[Firestore] Payment link requests listener warning for ${gameId}:`, err);
      if (onError) onError(err);
    }
  );

  return unsubscribe;
}

/**
 * Saves private WAMD details to /games/{gameId}/costSharingDetails/wamd.
 * Accessible only by confirmed participants, organizer, or admin.
 */
export async function saveGameWamdDetailsInFirestore(params: {
  gameId: string;
  hostId: string;
  wamdPhoneNumber: string;
}): Promise<void> {
  if (!dbInstance) throw new Error('Firestore is not initialized.');
  const formattedPhone = formatKuwaitMobile(params.wamdPhoneNumber);
  const docRef = doc(dbInstance, 'games', params.gameId, 'costSharingDetails', 'wamd');
  const nowISO = new Date().toISOString();

  await setDoc(docRef, {
    gameId: params.gameId,
    organizerId: params.hostId,
    wamdPhoneNumber: formattedPhone,
    updatedAt: nowISO
  });
}

/**
 * Deletes private WAMD details document from /games/{gameId}/costSharingDetails/wamd.
 */
export async function deleteGameWamdDetailsInFirestore(gameId: string): Promise<void> {
  if (!dbInstance) return;
  const docRef = doc(dbInstance, 'games', gameId, 'costSharingDetails', 'wamd');
  try {
    await deleteDoc(docRef);
  } catch (err) {
    console.warn(`[Firestore] Notice deleting WAMD details for game ${gameId}:`, err);
  }
}

/**
 * Fetches private WAMD phone number for a game.
 * Protected by Firestore ABAC rules (only participants & host can read).
 */
export async function fetchGameWamdDetailsFromFirestore(gameId: string): Promise<string | null> {
  if (!dbInstance) return null;
  const docRef = doc(dbInstance, 'games', gameId, 'costSharingDetails', 'wamd');
  try {
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      return (snap.data()?.wamdPhoneNumber as string) || null;
    }
    return null;
  } catch (err) {
    // If user is not authorized (e.g. non-participant), returns null
    return null;
  }
}

/**
 * SEC-05 & SEC-21 (Option A): Uploads a private user booking confirmation document (JPEG, PNG, WebP, PDF <= 5MB)
 * through the Server-Brokered Cloudflare D1 Storage API (`POST /api/storage/upload`, category `booking`).
 * - Server verifies Firebase ID token, real-time named-DB moderation/lifecycle state, MIME, size, quotas, and magic bytes.
 * - Object is persisted privately (`is_private = 1`) under `bookings/{userId}/{safeFileName}`.
 * - NEVER returns a public URL; callers store ONLY `storagePath` and retrieve via authenticated
 *   `fetchPrivateBookingConfirmationBlob` (`/api/storage/download`).
 */
export async function uploadBookingConfirmation(
  file: File,
  userId: string
): Promise<{ storagePath: string; fileName: string; mimeType: string }> {
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('You must be signed in to upload a booking confirmation document.');
  }
  if (userId && currentAuthUser.uid !== userId) {
    throw new Error('Unauthorized: You can only upload booking documents under your own account.');
  }
  const effectiveUid = currentAuthUser.uid;

  const validation = validateUploadFile(file, 'booking');
  if (!validation.valid || !validation.normalizedMime) {
    throw new Error(
      validation.error || 'Unsupported booking format. Only JPEG, PNG, WebP, and PDF files up to 5MB are allowed.'
    );
  }

  // Compress large raster booking images to conserve D1 free-tier quota (leave PDFs untouched)
  let uploadBlob: Blob = file;
  let uploadMime = validation.normalizedMime;
  if (uploadMime !== 'application/pdf' && file.size > 1024 * 1024) {
    try {
      const optimized = await compressImageClient(file, 1600, 0.85);
      if (optimized.blob && optimized.blob.size > 0 && optimized.blob.size < file.size) {
        uploadBlob = optimized.blob;
        uploadMime = optimized.blob.type === 'image/jpeg' ? 'image/jpeg' : uploadMime;
      }
    } catch {
      // Fall back to original image if canvas compression is unavailable
    }
  }

  if (uploadBlob.size <= 0 || uploadBlob.size > UPLOAD_LIMITS_BYTES.booking.maxStoredBytes) {
    throw new Error('Booking document exceeds the 5MB storage limit. Please choose a smaller file.');
  }

  const idToken = await getBrokerIdToken(currentAuthUser);
  const uploaded = await brokerUploadBinary({
    category: 'booking',
    targetId: effectiveUid,
    fileName: file.name,
    contentType: uploadMime,
    payload: uploadBlob,
    idToken
  });

  if (!uploaded.storagePath || !isValidBookingStoragePath(uploaded.storagePath, effectiveUid)) {
    throw new Error('Server returned an unexpected private booking document path.');
  }

  return {
    storagePath: uploaded.storagePath,
    fileName: uploaded.fileName || sanitizeDisplayFileName(file.name, 'booking_confirmation'),
    mimeType: uploaded.mimeType || uploadMime
  };
}

/**
 * SEC-05 (Option A): Retrieves a private booking confirmation document through the authenticated
 * Server-Brokered Storage API (`GET /api/storage/download`), enforcing real-time owner/admin
 * authorization against the named Firestore database without ever exposing public URLs.
 * Callers MUST invoke `revoke()` when done rendering to free the temporary browser object URL.
 */
export async function fetchPrivateBookingConfirmationBlob(
  storagePath: string
): Promise<{ blob: Blob; objectUrl: string; revoke: () => void }> {
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('Authentication required to view private booking documents.');
  }
  if (!isValidBookingStoragePath(storagePath)) {
    throw new Error('Invalid private booking document storage path.');
  }

  const idToken = await getBrokerIdToken(currentAuthUser);
  return brokerDownloadPrivateBlob(storagePath, idToken);
}

/**
 * Deletes a private booking confirmation document through the Server-Brokered Storage API
 * (`POST /api/storage/delete`). Strictly validates the booking path before calling the server.
 */
export async function deleteBookingConfirmation(storagePath: string): Promise<void> {
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid || !storagePath) return;
  if (!isValidBookingStoragePath(storagePath)) {
    console.warn('[Storage] Rejected unsafe booking deletion path:', storagePath);
    return;
  }
  try {
    const idToken = await getBrokerIdToken(currentAuthUser);
    await brokerDeleteStoragePath(storagePath, idToken);
  } catch (err) {
    console.warn('[Storage] Notice deleting booking confirmation:', err);
  }
}

/**
 * SEC-15 (Option A): Securely uploads a private support ticket image attachment (JPEG, PNG, or WebP <= 5MB input,
 * compressed to <= 1MB stored) through the Server-Brokered Cloudflare D1 Storage API (`POST /api/storage/upload`,
 * category `support`), falling back cleanly to a bounded compressed raster data URI when offline.
 * Private support objects are retrieved strictly via authenticated `fetchPrivateSupportAttachmentBlob`
 * (`/api/storage/download`). Never accepts SVG, HTML, or untrusted external URLs.
 */
export async function uploadSupportAttachment(
  userId: string,
  file: File,
  index = 0
): Promise<SupportTicketAttachment> {
  const mimeType = (file.type || '').toLowerCase().trim();
  if (!ALLOWED_SUPPORT_IMAGE_MIMES.has(mimeType)) {
    throw new Error('Only JPEG, PNG, and WebP images are supported for ticket attachments.');
  }
  if (file.size <= 0 || file.size > MAX_SUPPORT_ATTACHMENT_BYTES) {
    throw new Error('Each support image attachment must be under 5MB.');
  }

  const currentAuthUser = authInstance?.currentUser;
  const effectiveUid = currentAuthUser?.uid || userId;
  const cleanName = (file.name || 'screenshot.jpg').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  const attId = `att_${Date.now()}_${index}_${Math.random().toString(36).substring(2, 6)}`;

  let resolvedUrl = '';
  let resolvedType = mimeType;
  let resolvedSize = file.size;

  if (currentAuthUser?.uid && effectiveUid && effectiveUid !== 'guest_user') {
    try {
      let uploadBlob: Blob = file;
      let uploadMime = mimeType;
      if (file.size > 400 * 1024) {
        try {
          const optimized = await compressImageClient(file, 1200, 0.82);
          if (optimized.blob && optimized.blob.size > 0 && optimized.blob.size < file.size) {
            uploadBlob = optimized.blob;
            uploadMime = optimized.blob.type === 'image/jpeg' ? 'image/jpeg' : uploadMime;
          }
        } catch {
          // Proceed with original if canvas compression is unavailable
        }
      }

      if (uploadBlob.size > 0 && uploadBlob.size <= UPLOAD_LIMITS_BYTES.support.maxStoredBytes) {
        const idToken = await getBrokerIdToken(currentAuthUser);
        const uploaded = await brokerUploadBinary({
          category: 'support',
          targetId: effectiveUid,
          fileName: cleanName,
          contentType: uploadMime,
          payload: uploadBlob,
          idToken
        });
        const candidateUrl = uploaded.attachmentUrl || '';
        const check = validateSupportAttachment(
          { id: attId, name: cleanName, url: candidateUrl, size: uploadBlob.size, type: uploadMime },
          effectiveUid
        );
        if (check.valid && candidateUrl) {
          resolvedUrl = candidateUrl;
          resolvedType = uploadMime;
          resolvedSize = uploadBlob.size;
        }
      }
    } catch (storageErr) {
      console.warn('[Storage] Support attachment broker upload fell back to compressed raster image:', storageErr);
    }
  }

  if (!resolvedUrl) {
    const compressed = await compressImageClient(file, 800, 0.82);
    if (!isSafeSupportImageDataUri(compressed.dataUrl)) {
      throw new Error('Compressed support attachment exceeded safe size or format limits.');
    }
    resolvedUrl = compressed.dataUrl;
    resolvedType = 'image/jpeg';
    resolvedSize = Math.min(file.size, MAX_SUPPORT_ATTACHMENT_BYTES);
  }

  const attachment: SupportTicketAttachment = {
    id: attId,
    name: cleanName,
    url: resolvedUrl,
    size: resolvedSize,
    type: resolvedType
  };

  const finalCheck = validateSupportAttachment(attachment, effectiveUid);
  if (!finalCheck.valid) {
    throw new Error(finalCheck.error || 'Support attachment failed security validation.');
  }

  return attachment;
}

/**
 * SEC-15 (Task 7C): Retrieves a private support ticket attachment image through the authenticated
 * Server-Brokered Storage API (`GET /api/storage/download`), enforcing real-time owner/admin
 * authorization against the named Firestore database without ever exposing public token URLs.
 * Callers MUST invoke `revoke()` when done rendering to free the temporary browser object URL.
 */
export async function fetchPrivateSupportAttachmentBlob(
  storagePathOrUrl: string
): Promise<{ blob: Blob; objectUrl: string; revoke: () => void }> {
  const currentAuthUser = authInstance?.currentUser;
  if (!currentAuthUser?.uid) {
    throw new Error('Authentication required to view private support attachments.');
  }
  const normalizedPath = isValidSupportAttachmentStoragePath(storagePathOrUrl)
    ? storagePathOrUrl
    : extractLa3ibStoragePathFromUrl(storagePathOrUrl);

  if (!normalizedPath || !isValidSupportAttachmentStoragePath(normalizedPath)) {
    throw new Error('Invalid private support attachment storage reference.');
  }

  const idToken = await getBrokerIdToken(currentAuthUser);
  return brokerDownloadPrivateBlob(normalizedPath, idToken);
}

