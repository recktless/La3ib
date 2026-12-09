import React, { useState, useEffect, useRef } from 'react';
import { useApp } from '../context/AppContext';
import {
  SportType,
  SkillLevel,
  GenderPreference,
  GameVisibility,
  KuwaitArea,
  CostSharingMethod,
  getCostSharingMethods,
  isValidKuwaitMobile,
  formatKuwaitMobile,
  getTodayLocalDate,
  getKuwaitAreaLabel,
  ExtractedBookingData,
  formatTime12Hour,
  formatTimeRange12Hour
} from '../types';
import {
  X,
  Sparkles,
  Check,
  ShieldCheck,
  ShieldAlert,
  Calendar,
  Clock,
  MapPin,
  Lock,
  Unlock,
  DollarSign,
  Upload,
  FileText,
  Trash2,
  RefreshCw,
  File,
  AlertCircle,
  Loader2,
  Info,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Minus,
  Plus,
  CheckCircle2,
  Pencil,
  UserPlus
} from 'lucide-react';
import { MapLocationPicker, MapLocationValue } from './MapLocationPicker';
import {
  resolveGameLocation,
  getNearestKuwaitLocation
} from '../lib/location';
import { uploadBookingConfirmation, deleteBookingConfirmation } from '../lib/firebase';
import { isLocationInKuwait } from '../lib/kuwaitGeo';
import {
  calculateFlooredPerPlayerShareKWD,
  GameFieldErrors,
  hasExplicitLocationCoordinates,
  isEndTimeAfterStartTime,
  isOvernightTimeRange,
  validateCostSharing,
  validateGameInput
} from '../lib/gameValidation';
import {
  evaluateHostingLimitStatus,
  getCooldownCountdownText,
  getDailyLimitReachedText,
  getRemainingAllowanceText,
  isHostingLimitError,
  type HostingLimitErrorCode
} from '../config/hostingLimits';
import { WheelTimePickerModal, WheelTimePickerModalProps } from './WheelTimePickerModal';

// Apple-inspired Wheel Time Picker (Hours 1-12, Exact: 00-59, AM/PM)
export const ManualTimePickerModal = WheelTimePickerModal;
export type ManualTimePickerModalProps = WheelTimePickerModalProps;

type WizardStep = 1 | 2 | 3 | 4;

interface SportOption {
  value: SportType;
  labelEn: string;
  labelAr: string;
  placeholderEn: string;
  placeholderAr: string;
}

const SPORT_OPTIONS: SportOption[] = [
  {
    value: 'Football',
    labelEn: 'Football',
    labelAr: 'كرة القدم',
    placeholderEn: 'e.g. Friday Night 5v5',
    placeholderAr: 'مثال: سداسيات الجمعة المسائية'
  },
  {
    value: 'Padel',
    labelEn: 'Padel',
    labelAr: 'بادل',
    placeholderEn: 'e.g. Evening Padel Match',
    placeholderAr: 'مثال: مباراة بادل مسائية'
  },
  {
    value: 'Basketball',
    labelEn: 'Basketball',
    labelAr: 'كرة السلة',
    placeholderEn: 'e.g. Full Court 5v5 Run',
    placeholderAr: 'مثال: مباراة كرة سلة 5 ضد 5'
  },
  {
    value: 'Volleyball',
    labelEn: 'Volleyball',
    labelAr: 'كرة الطائرة',
    placeholderEn: 'e.g. Marina Beach Volleyball',
    placeholderAr: 'مثال: كرة طائرة شاطئية'
  },
  {
    value: 'Tennis',
    labelEn: 'Tennis',
    labelAr: 'تنس',
    placeholderEn: 'e.g. Singles Tennis Set',
    placeholderAr: 'مثال: مباراة تنس فردي'
  },
  {
    value: 'Badminton',
    labelEn: 'Badminton',
    labelAr: 'ريشة طائرة',
    placeholderEn: 'e.g. Doubles Badminton Session',
    placeholderAr: 'مثال: جلسة ريشة طائرة زوجي'
  },
  {
    value: 'Other',
    labelEn: 'Other',
    labelAr: 'أخرى',
    placeholderEn: 'e.g. Weekend Friendly Match',
    placeholderAr: 'مثال: مباراة ودية نهاية الأسبوع'
  }
];

const SKILL_LEVEL_OPTIONS: { value: SkillLevel; labelEn: string; labelAr: string }[] = [
  { value: 'Any level', labelEn: 'Any level', labelAr: 'كل المستويات' },
  { value: 'Beginner', labelEn: 'Beginner', labelAr: 'مبتدئ' },
  { value: 'Casual', labelEn: 'Casual', labelAr: 'ودي' },
  { value: 'Intermediate', labelEn: 'Intermediate', labelAr: 'متوسط' },
  { value: 'Advanced', labelEn: 'Advanced', labelAr: 'متقدم' },
  { value: 'Competitive', labelEn: 'Competitive', labelAr: 'تنافسي' }
];

const PLAYER_PRESETS: Record<SportType | '', number[]> = {
  Football: [10, 12, 14, 16, 22],
  Padel: [4, 6, 8],
  Basketball: [6, 8, 10, 12],
  Volleyball: [6, 8, 10, 12],
  Tennis: [2, 4],
  Badminton: [2, 4, 6],
  Other: [4, 6, 8, 10, 12],
  '': [4, 6, 8, 10, 12]
};

const WEEKDAY_LABELS_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAY_LABELS_AR = ['أحد', 'إثنين', 'ثلاثاء', 'أربعاء', 'خميس', 'جمعة', 'سبت'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function parseYMD(dateStr: string): { year: number; month: number; day: number } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const [year, month, day] = dateStr.split('-').map(Number);
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

function timeToMinutes(hhmm: string): number | null {
  if (!/^\d{2}:\d{2}$/.test(hhmm)) return null;
  const [h, m] = hhmm.split(':').map(Number);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

function formatReadableDate(dateStr: string, lang: 'en' | 'ar'): string {
  const parsed = parseYMD(dateStr);
  if (!parsed) return dateStr;
  const dt = new Date(parsed.year, parsed.month - 1, parsed.day);
  if (Number.isNaN(dt.getTime())) return dateStr;
  try {
    return dt.toLocaleDateString(lang === 'ar' ? 'ar-KW' : 'en-GB', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric'
    });
  } catch {
    return dateStr;
  }
}

function formatCalendarMonthTitle(year: number, monthIndex: number, lang: 'en' | 'ar'): string {
  const dt = new Date(year, monthIndex, 1);
  try {
    return dt.toLocaleDateString(lang === 'ar' ? 'ar-KW' : 'en-US', {
      month: 'long',
      year: 'numeric'
    });
  } catch {
    return `${year}-${pad2(monthIndex + 1)}`;
  }
}

interface CalendarDatePickerProps {
  value: string;
  minDate?: string;
  disabled?: boolean;
  language: 'en' | 'ar';
  onChange: (dateStr: string) => void;
}

const CalendarDatePicker: React.FC<CalendarDatePickerProps> = ({
  value,
  minDate,
  disabled = false,
  language,
  onChange
}) => {
  const todayStr = getTodayLocalDate();
  const initialRef = parseYMD(value) || parseYMD(todayStr) || { year: new Date().getFullYear(), month: new Date().getMonth() + 1, day: 1 };

  const [viewYear, setViewYear] = useState(initialRef.year);
  const [viewMonth, setViewMonth] = useState(initialRef.month - 1); // 0-indexed

  useEffect(() => {
    const parsed = parseYMD(value);
    if (parsed) {
      setViewYear(parsed.year);
      setViewMonth(parsed.month - 1);
    }
  }, [value]);

  const firstDayOfMonth = new Date(viewYear, viewMonth, 1).getDay(); // 0=Sun..6=Sat
  const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();

  const minParsed = minDate ? parseYMD(minDate) : null;
  const canGoPrevMonth =
    !minParsed ||
    viewYear > minParsed.year ||
    (viewYear === minParsed.year && viewMonth > minParsed.month - 1);

  const handlePrevMonth = () => {
    if (disabled || !canGoPrevMonth) return;
    if (viewMonth === 0) {
      setViewYear(y => y - 1);
      setViewMonth(11);
    } else {
      setViewMonth(m => m - 1);
    }
  };

  const handleNextMonth = () => {
    if (disabled) return;
    if (viewMonth === 11) {
      setViewYear(y => y + 1);
      setViewMonth(0);
    } else {
      setViewMonth(m => m + 1);
    }
  };

  const weekdays = language === 'ar' ? WEEKDAY_LABELS_AR : WEEKDAY_LABELS_EN;
  const cells: (number | null)[] = [
    ...Array.from({ length: firstDayOfMonth }, () => null),
    ...Array.from({ length: daysInMonth }, (_, i) => i + 1)
  ];

  return (
    <div
      data-testid="calendar-date-picker"
      className={`rounded-2xl border p-3.5 sm:p-4 transition-colors ${
        disabled
          ? 'bg-slate-100 dark:bg-[#1B253D]/60 border-slate-200 dark:border-[#22304E] opacity-75'
          : 'bg-slate-50 dark:bg-[#0B1120] border-slate-200 dark:border-[#22304E]'
      }`}
    >
      {/* Calendar Header: Month Navigation */}
      <div className="flex items-center justify-between gap-2 mb-3">
        <button
          type="button"
          data-testid="calendar-prev-month"
          disabled={disabled || !canGoPrevMonth}
          onClick={handlePrevMonth}
          aria-label={language === 'ar' ? 'الشهر السابق' : 'Previous month'}
          className="w-9 h-9 rounded-xl border border-slate-200 dark:border-[#22304E] bg-white dark:bg-[#131C31] hover:bg-slate-100 dark:hover:bg-[#1B253D] text-slate-700 dark:text-slate-200 flex items-center justify-center transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <ChevronLeft className="w-4 h-4 rtl:rotate-180" />
        </button>

        <span
          data-testid="calendar-month-label"
          className="text-sm font-bold text-slate-900 dark:text-white"
        >
          {formatCalendarMonthTitle(viewYear, viewMonth, language)}
        </span>

        <button
          type="button"
          data-testid="calendar-next-month"
          disabled={disabled}
          onClick={handleNextMonth}
          aria-label={language === 'ar' ? 'الشهر التالي' : 'Next month'}
          className="w-9 h-9 rounded-xl border border-slate-200 dark:border-[#22304E] bg-white dark:bg-[#131C31] hover:bg-slate-100 dark:hover:bg-[#1B253D] text-slate-700 dark:text-slate-200 flex items-center justify-center transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <ChevronRight className="w-4 h-4 rtl:rotate-180" />
        </button>
      </div>

      {/* Weekday Column Headers */}
      <div className="grid grid-cols-7 gap-1 mb-1.5 text-center">
        {weekdays.map((wd) => (
          <div
            key={wd}
            className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 py-1"
          >
            {wd}
          </div>
        ))}
      </div>

      {/* Days Grid */}
      <div className="grid grid-cols-7 gap-1" role="grid" aria-label={language === 'ar' ? 'تقويم التاريخ' : 'Date calendar'}>
        {cells.map((day, idx) => {
          if (day === null) {
            return <div key={`empty-${idx}`} className="h-9 sm:h-10" />;
          }
          const cellDateStr = `${viewYear}-${pad2(viewMonth + 1)}-${pad2(day)}`;
          const isSelected = value === cellDateStr;
          const isCurrentDay = todayStr === cellDateStr;
          const isPastDisabled = Boolean(minDate && cellDateStr < minDate);
          const isDayDisabled = disabled || isPastDisabled;

          return (
            <button
              key={cellDateStr}
              type="button"
              data-testid={`calendar-day-${cellDateStr}`}
              disabled={isDayDisabled}
              aria-pressed={isSelected}
              aria-label={formatReadableDate(cellDateStr, language)}
              onClick={() => {
                if (!isDayDisabled) onChange(cellDateStr);
              }}
              className={`h-9 sm:h-10 rounded-xl text-xs sm:text-sm font-semibold flex items-center justify-center transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#1246DF] dark:focus-visible:ring-[#05BCD1] ${
                isSelected
                  ? 'bg-[#1246DF] dark:bg-[#05BCD1] text-white dark:text-slate-950 font-bold shadow-xs cursor-pointer'
                  : isDayDisabled
                    ? 'text-slate-300 dark:text-slate-600 cursor-not-allowed'
                    : isCurrentDay
                      ? 'bg-white dark:bg-[#131C31] border border-slate-300 dark:border-slate-600 text-slate-900 dark:text-white font-bold hover:border-[#1246DF]/60 dark:hover:border-[#05BCD1]/60 cursor-pointer'
                      : 'text-slate-800 dark:text-slate-200 hover:bg-white dark:hover:bg-[#1B253D] cursor-pointer'
              }`}
            >
              {day}
            </button>
          );
        })}
      </div>
    </div>
  );
};

const SportIcon: React.FC<{ sport: SportType; className?: string }> = ({ sport, className = 'w-6 h-6' }) => {
  switch (sport) {
    case 'Football':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <circle cx="12" cy="12" r="9.5" />
          <polygon points="12,7.5 16,10.5 14.5,15.2 9.5,15.2 8,10.5" />
          <path d="M12 7.5V2.5M16 10.5l4.7-1.5M14.5 15.2l3 4.2M9.5 15.2l-3 4.2M8 10.5L3.3 9" />
        </svg>
      );
    case 'Padel':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <ellipse cx="13.5" cy="9.5" rx="6.2" ry="7" transform="rotate(35 13.5 9.5)" />
          <path d="M9.5 14.5L4.5 19.5" strokeWidth="2.2" />
          <circle cx="13" cy="8.5" r="0.7" fill="currentColor" stroke="none" />
          <circle cx="15.5" cy="10" r="0.7" fill="currentColor" stroke="none" />
          <circle cx="12" cy="11.2" r="0.7" fill="currentColor" stroke="none" />
          <circle cx="14.5" cy="6.8" r="0.7" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'Basketball':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <circle cx="12" cy="12" r="9.5" />
          <path d="M2.5 12h19" />
          <path d="M12 2.5v19" />
          <path d="M5.5 5.5c3.5 3 3.5 10 0 13" />
          <path d="M18.5 5.5c-3.5 3-3.5 10 0 13" />
        </svg>
      );
    case 'Volleyball':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <circle cx="12" cy="12" r="9.5" />
          <path d="M12 12c0-4.5 2.5-8 6-9" />
          <path d="M12 12c-4 2.2-7.5 1.5-9.5-1" />
          <path d="M12 12c3.2 2.5 4.5 6 3.5 9.2" />
          <path d="M8.5 4.2c1 2.8 1 5.5-.5 8" />
        </svg>
      );
    case 'Tennis':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <circle cx="12" cy="12" r="9.5" />
          <path d="M5.8 4.8c2.8 2.5 2.8 11.9 0 14.4" />
          <path d="M18.2 4.8c-2.8 2.5-2.8 11.9 0 14.4" />
        </svg>
      );
    case 'Badminton':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <path d="M6 18l3.5-3.5" />
          <circle cx="5.5" cy="18.5" r="2.2" />
          <path d="M8.5 13.5L13 3.5l7.5 7.5-10 4.5z" />
          <path d="M10.5 9.5l4 4" />
          <path d="M14.5 7l2.5 2.5" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <path d="M8 21h8" />
          <path d="M12 17v4" />
          <path d="M7 4h10v5a5 5 0 0 1-10 0V4z" />
          <path d="M7 6H4a2 2 0 0 0 0 4h3" />
          <path d="M17 6h3a2 2 0 0 1 0 4h-3" />
        </svg>
      );
  }
};

export const CreateGameModal: React.FC = () => {
  const {
    createGameModalOpen,
    setCreateGameModalOpen,
    createGamePrefill,
    setCreateGamePrefill,
    createGame,
    updateGame,
    players,
    currentUser,
    firebaseUser,
    authStatus,
    setAuthModalOpen,
    setAuthModalMode,
    language,
    t,
    hostingLimitRecord = null,
    serverTimeOffsetMs = 0,
    refreshServerTimeOffset
  } = useApp();

  const effectiveLanguage: 'en' | 'ar' = language === 'ar' ? 'ar' : 'en';
  const isEditingGame = Boolean(createGamePrefill?.id);
  const isRestricted = currentUser?.canOrganize === false;
  const isPrivilegeLoading = authStatus === 'loading';

  const hasPrefilledVenue = (prefill: typeof createGamePrefill): boolean => {
    if (!prefill) return false;
    return Boolean(
      typeof prefill.courtName === 'string' &&
      prefill.courtName.trim().length > 0 &&
      hasExplicitLocationCoordinates(prefill)
    );
  };

  const resolveInitialMapLocation = (prefill: typeof createGamePrefill): MapLocationValue | null => {
    if (!prefill || !hasExplicitLocationCoordinates(prefill)) {
      return null;
    }
    const res = resolveGameLocation(prefill);
    return {
      coordinates: res.coordinates,
      latitude: res.latitude,
      longitude: res.longitude,
      locationLabel: res.locationLabel,
      area: prefill.area || getNearestKuwaitLocation(res.coordinates).area,
      placeName: prefill.courtName || undefined,
      placeAddress: prefill.address || res.locationLabel || undefined
    };
  };

  const resolveInitialConfirmedCost = (prefill: typeof createGamePrefill): number | undefined => {
    if (!prefill) return undefined;
    if (
      typeof prefill.confirmedVenueCostKWD === 'number' &&
      Number.isFinite(prefill.confirmedVenueCostKWD) &&
      prefill.confirmedVenueCostKWD >= 0
    ) {
      return Number(prefill.confirmedVenueCostKWD.toFixed(3));
    }
    if (
      prefill.linkedBookingId &&
      typeof prefill.totalCourtCostKWD === 'number' &&
      Number.isFinite(prefill.totalCourtCostKWD) &&
      prefill.totalCourtCostKWD >= 0
    ) {
      return Number(prefill.totalCourtCostKWD.toFixed(3));
    }
    return undefined;
  };

  // Wizard step state (1 -> 2 -> 3 -> 4)
  const [currentStep, setCurrentStep] = useState<WizardStep>(1);

  // Page 1: Game basics
  const [sport, setSport] = useState<SportType | ''>(() => createGamePrefill?.sport || '');
  const [title, setTitle] = useState(() => createGamePrefill?.title || '');

  // Page 2: Date and time (start unselected — no default date or times)
  const [date, setDate] = useState<string>(() => createGamePrefill?.date || '');
  const [startTime, setStartTime] = useState(() => createGamePrefill?.startTime || '');
  const [endTime, setEndTime] = useState(() => createGamePrefill?.endTime || '');

  // Page 3: Location (Google Maps venue search required; pin adjustable after search; Indoor/Outdoor optional & neutral)
  const [courtName, setCourtName] = useState(() => createGamePrefill?.courtName || '');
  const [area, setArea] = useState<KuwaitArea | string>(() => createGamePrefill?.area || '');
  const [address, setAddress] = useState(() => createGamePrefill?.address || '');
  const [mapLocation, setMapLocation] = useState<MapLocationValue | null>(() => resolveInitialMapLocation(createGamePrefill));
  const [hasSelectedVenueFromSearch, setHasSelectedVenueFromSearch] = useState<boolean>(() =>
    hasPrefilledVenue(createGamePrefill)
  );
  const [selectedVenuePlaceId, setSelectedVenuePlaceId] = useState<string | null>(null);
  const [isIndoor, setIsIndoor] = useState<boolean | null>(() =>
    typeof createGamePrefill?.isIndoor === 'boolean' ? createGamePrefill.isIndoor : null
  );

  // Page 4: Players & preferences (required selections initialize empty — no defaults)
  const [maxPlayers, setMaxPlayers] = useState<number | ''>(() =>
    typeof createGamePrefill?.maxPlayers === 'number' && Number.isFinite(createGamePrefill.maxPlayers)
      ? createGamePrefill.maxPlayers
      : ''
  );
  const [skillLevel, setSkillLevel] = useState<SkillLevel | ''>(() => createGamePrefill?.skillLevel || '');
  const [gender, setGender] = useState<GenderPreference>(() => createGamePrefill?.gender || 'Everyone');
  const [visibility, setVisibility] = useState<GameVisibility>(() => createGamePrefill?.visibility || 'Public');
  const [description, setDescription] = useState(() => createGamePrefill?.description || '');
  const [selectedFriendIds, setSelectedFriendIds] = useState<string[]>([]);

  // Page 4 Optional Collapsible Dropdowns (strictly collapsed by default)
  const [invitePlayersOpen, setInvitePlayersOpen] = useState(false);
  const [shareBookingOpen, setShareBookingOpen] = useState(false);
  const [splitCostOpen, setSplitCostOpen] = useState(false);

  // Cost sharing state (disabled by default)
  const [costSharingEnabled, setCostSharingEnabled] = useState(() => Boolean(createGamePrefill?.costSharing?.enabled));
  const [totalCourtCostKWD, setTotalCourtCostKWD] = useState<number | ''>(() =>
    typeof createGamePrefill?.totalCourtCostKWD === 'number' && Number.isFinite(createGamePrefill.totalCourtCostKWD)
      ? createGamePrefill.totalCourtCostKWD
      : ''
  );
  const [confirmedVenueCostKWD, setConfirmedVenueCostKWD] = useState<number | undefined>(() =>
    resolveInitialConfirmedCost(createGamePrefill)
  );
  const [serverVerifiedBookingCostKWD, setServerVerifiedBookingCostKWD] = useState<number | undefined>(() =>
    resolveInitialConfirmedCost(createGamePrefill)
  );
  const [selectedCostSharingMethods, setSelectedCostSharingMethods] = useState<CostSharingMethod[]>(() => {
    const methods = getCostSharingMethods(createGamePrefill?.costSharing);
    return methods.length > 0 ? methods : ['cash'];
  });
  const [wamdPhoneNumber, setWamdPhoneNumber] = useState<string>(() => createGamePrefill?.costSharing?.wamdPhoneNumber || '');

  // Booking & extraction state
  const [isLinkedLi3ibBooking, setIsLinkedLi3ibBooking] = useState(() => Boolean(createGamePrefill?.linkedBookingId));
  const [uploadedFile, setUploadedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(() => (createGamePrefill as any)?.bookingConfirmationUrl || null);
  const [isExtracting, setIsExtracting] = useState<boolean>(false);
  const [extractionError, setExtractionError] = useState<string | null>(null);
  const [extractedData, setExtractedData] = useState<ExtractedBookingData | null>(null);
  const [confirmedBookingData, setConfirmedBookingData] = useState<ExtractedBookingData | null>(null);
  const [showReviewDialog, setShowReviewDialog] = useState<boolean>(false);
  const [reviewFormData, setReviewFormData] = useState<ExtractedBookingData | null>(null);
  const [lockedFields, setLockedFields] = useState<Record<string, boolean>>({});
  const [activeTimePicker, setActiveTimePicker] = useState<'start' | 'end' | null>(null);
  const [showUploadInfoModal, setShowUploadInfoModal] = useState<boolean>(false);
  const [attachedBookingRemoved, setAttachedBookingRemoved] = useState<boolean>(false);

  // Submission & validation state
  const [submitting, setSubmitting] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<GameFieldErrors>({});
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState<boolean>(false);

  // Hosting limit / cooldown clock
  const [clockTickMs, setClockTickMs] = useState<number>(() => Date.now());
  const [serverLimitBlock, setServerLimitBlock] = useState<{
    code: HostingLimitErrorCode;
    endsAtMs: number;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const contentScrollRef = useRef<HTMLDivElement>(null);
  const submitInFlightRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);

  const hasAttachedConfirmedBooking = !attachedBookingRemoved && Boolean(
    isLinkedLi3ibBooking ||
    confirmedBookingData ||
    (createGamePrefill && (createGamePrefill.linkedBookingId || (createGamePrefill as any).bookingConfirmationUrl))
  );
  const isDateTimeLocked = hasAttachedConfirmedBooking;

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  // Reset or initialize whenever modal opens or prefill changes
  useEffect(() => {
    if (!createGameModalOpen) {
      return;
    }

    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }

    submitInFlightRef.current = false;
    setCurrentStep(1);
    setSubmitting(false);
    setSuccessMessage(null);
    setErrorMessage(null);
    setFieldErrors({});
    setHasAttemptedSubmit(false);
    setInvitePlayersOpen(false);
    setShareBookingOpen(false);
    setSplitCostOpen(false);

    if (createGamePrefill) {
      setAttachedBookingRemoved(false);
      setTitle(createGamePrefill.title || '');
      setSport(createGamePrefill.sport || '');
      setDate(createGamePrefill.date || '');
      setStartTime(createGamePrefill.startTime || '');
      setEndTime(createGamePrefill.endTime || '');

      setCourtName(createGamePrefill.courtName || '');
      setArea(createGamePrefill.area || '');
      setAddress(createGamePrefill.address || '');
      setIsIndoor(typeof createGamePrefill.isIndoor === 'boolean' ? createGamePrefill.isIndoor : null);
      setMaxPlayers(
        typeof createGamePrefill.maxPlayers === 'number' && Number.isFinite(createGamePrefill.maxPlayers)
          ? createGamePrefill.maxPlayers
          : ''
      );
      setTotalCourtCostKWD(
        typeof createGamePrefill.totalCourtCostKWD === 'number' && Number.isFinite(createGamePrefill.totalCourtCostKWD)
          ? createGamePrefill.totalCourtCostKWD
          : ''
      );
      const initialConfirmedCost = resolveInitialConfirmedCost(createGamePrefill);
      setConfirmedVenueCostKWD(initialConfirmedCost);
      setServerVerifiedBookingCostKWD(initialConfirmedCost);
      setSkillLevel(createGamePrefill.skillLevel || '');
      setDescription(createGamePrefill.description || '');
      setGender(createGamePrefill.gender || 'Everyone');
      setVisibility(createGamePrefill.visibility || 'Public');
      setIsLinkedLi3ibBooking(Boolean(createGamePrefill.linkedBookingId));
      setPreviewUrl((createGamePrefill as any).bookingConfirmationUrl || null);
      setMapLocation(resolveInitialMapLocation(createGamePrefill));
      setHasSelectedVenueFromSearch(hasPrefilledVenue(createGamePrefill));
      setSelectedVenuePlaceId(null);

      if (createGamePrefill.costSharing !== undefined) {
        setCostSharingEnabled(Boolean(createGamePrefill.costSharing.enabled));
        const methods = getCostSharingMethods(createGamePrefill.costSharing);
        setSelectedCostSharingMethods(methods.length > 0 ? methods : ['cash']);
        setWamdPhoneNumber(createGamePrefill.costSharing.wamdPhoneNumber || '');
      } else {
        setCostSharingEnabled(false);
        setSelectedCostSharingMethods(['cash']);
        setWamdPhoneNumber('');
      }
    } else {
      setTitle('');
      setSport('');
      setDate('');
      setStartTime('');
      setEndTime('');
      setCourtName('');
      setArea('');
      setAddress('');
      setMapLocation(null);
      setHasSelectedVenueFromSearch(false);
      setSelectedVenuePlaceId(null);
      setIsIndoor(null);
      setMaxPlayers('');
      setTotalCourtCostKWD('');
      setConfirmedVenueCostKWD(undefined);
      setServerVerifiedBookingCostKWD(undefined);
      setSkillLevel('');
      setGender('Everyone');
      setVisibility('Public');
      setDescription('');
      setSelectedFriendIds([]);
      setCostSharingEnabled(false);
      setSelectedCostSharingMethods(['cash']);
      setWamdPhoneNumber('');
      setIsLinkedLi3ibBooking(false);
      setUploadedFile(null);
      setPreviewUrl(null);
      setIsExtracting(false);
      setExtractionError(null);
      setExtractedData(null);
      setConfirmedBookingData(null);
      setShowReviewDialog(false);
      setReviewFormData(null);
      setLockedFields({});
      setAttachedBookingRemoved(false);
    }
  }, [createGamePrefill, createGameModalOpen]);

  useEffect(() => {
    if (contentScrollRef.current && typeof contentScrollRef.current.scrollTo === 'function') {
      contentScrollRef.current.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, [currentStep]);

  useEffect(() => {
    if (!createGameModalOpen) {
      setServerLimitBlock(null);
    }
  }, [createGameModalOpen]);

  useEffect(() => {
    if (hostingLimitRecord) {
      setServerLimitBlock(null);
    }
  }, [hostingLimitRecord]);

  useEffect(() => {
    if (!createGameModalOpen || isEditingGame) {
      return;
    }
    setClockTickMs(Date.now());
    const intervalId = window.setInterval(() => {
      setClockTickMs(Date.now());
    }, 1000);
    return () => window.clearInterval(intervalId);
  }, [createGameModalOpen, isEditingGame]);

  const authoritativeNowMs = clockTickMs + (Number.isFinite(serverTimeOffsetMs) ? serverTimeOffsetMs : 0);
  const hostingStatus = evaluateHostingLimitStatus(hostingLimitRecord, authoritativeNowMs, {
    isAdmin: Boolean(currentUser?.isAdmin),
  });

  const activeServerBlock =
    serverLimitBlock && serverLimitBlock.endsAtMs > authoritativeNowMs ? serverLimitBlock : null;

  const effectiveDailyLimitReached =
    !isEditingGame &&
    (hostingStatus.isDailyLimitReached || activeServerBlock?.code === 'HOSTING_DAILY_LIMIT_REACHED');

  const effectiveCooldownRemainingMs =
    !isEditingGame && !effectiveDailyLimitReached
      ? Math.max(
          hostingStatus.cooldownRemainingMs,
          activeServerBlock?.code === 'HOSTING_COOLDOWN_ACTIVE'
            ? Math.max(0, activeServerBlock.endsAtMs - authoritativeNowMs)
            : 0
        )
      : 0;

  const effectiveCooldownActive =
    !isEditingGame && !effectiveDailyLimitReached && effectiveCooldownRemainingMs > 0;

  const isHostingLimitBlocked =
    !isEditingGame &&
    !isRestricted &&
    !isPrivilegeLoading &&
    (effectiveDailyLimitReached || effectiveCooldownActive);

  if (!createGameModalOpen) return null;

  const numericMaxPlayers =
    typeof maxPlayers === 'number'
      ? maxPlayers
      : maxPlayers === ''
        ? 0
        : parseInt(String(maxPlayers), 10);
  const hasValidMaxPlayers =
    maxPlayers !== '' &&
    Number.isInteger(numericMaxPlayers) &&
    numericMaxPlayers >= 2 &&
    numericMaxPlayers <= 30;
  const hasSelectedSkillLevel = Boolean(skillLevel);
  const hasRequiredPage4Selections = hasValidMaxPlayers && hasSelectedSkillLevel;

  const numericTotalCourtCost =
    totalCourtCostKWD === '' || totalCourtCostKWD === null || totalCourtCostKWD === undefined
      ? 0
      : Number(totalCourtCostKWD);
  const safeTotalCost = Number.isFinite(numericTotalCourtCost) && numericTotalCourtCost >= 0 ? numericTotalCourtCost : 0;
  const pricePerPlayer = calculateFlooredPerPlayerShareKWD(safeTotalCost, numericMaxPlayers);

  const hasRequiredSchedule = Boolean(date.trim() && startTime.trim() && endTime.trim());
  const hasInvalidTimeOrder = Boolean(
    startTime.trim() && endTime.trim() && !isEndTimeAfterStartTime(startTime, endTime)
  );
  const isOvernightSelection = isOvernightTimeRange(startTime, endTime);
  const hasValidSelectedVenue = Boolean(
    hasSelectedVenueFromSearch &&
    courtName.trim().length > 0 &&
    mapLocation &&
    isLocationInKuwait(mapLocation.latitude, mapLocation.longitude)
  );

  const isNextDisabled =
    (currentStep === 2 && !hasRequiredSchedule) ||
    (currentStep === 3 && !hasValidSelectedVenue);

  const isSubmitDisabled =
    isRestricted ||
    isPrivilegeLoading ||
    isHostingLimitBlocked ||
    submitting ||
    Boolean(successMessage) ||
    !hasRequiredSchedule ||
    !hasValidSelectedVenue ||
    !hasRequiredPage4Selections;

  const buildValidationSnapshot = () =>
    validateGameInput(
      {
        title,
        sport,
        skillLevel,
        date,
        startTime,
        endTime,
        area: String(mapLocation?.area || area || ''),
        courtName,
        latitude: mapLocation?.latitude,
        longitude: mapLocation?.longitude,
        coordinates: mapLocation?.coordinates,
        maxPlayers,
        costSharingEnabled,
        totalCourtCostKWD,
        confirmedVenueCostKWD,
        pricePerPlayerKWD: costSharingEnabled ? pricePerPlayer : 0,
        costSharingMethods: selectedCostSharingMethods,
        wamdPhoneNumber
      },
      { language: effectiveLanguage, maxPlayersUpperLimit: 30 }
    );

  const liveCostValidation = validateCostSharing(
    {
      enabled: costSharingEnabled,
      totalCourtCostKWD,
      confirmedVenueCostKWD,
      pricePerPlayerKWD: costSharingEnabled ? pricePerPlayer : 0,
      maxPlayers: numericMaxPlayers,
      methods: selectedCostSharingMethods,
      wamdPhoneNumber
    },
    effectiveLanguage
  );

  const liveEndTimeError = hasInvalidTimeOrder
    ? t(
        'End time must be after start time (overnight games past midnight are supported).',
        'يجب أن يكون وقت الانتهاء بعد وقت البدء (يدعم المباريات التي تستمر بعد منتصف الليل).'
      )
    : undefined;

  const liveMaxPlayersError =
    maxPlayers !== '' && !hasValidMaxPlayers
      ? numericMaxPlayers < 2
        ? t('Maximum players must be at least 2.', 'الحد الأدنى لعدد اللاعبين هو 2.')
        : numericMaxPlayers > 30
          ? t('Maximum players cannot exceed 30.', 'لا يمكن أن يتجاوز العدد الأقصى للاعبين 30.')
          : t('Maximum players must be a whole number.', 'يجب أن يكون العدد الأقصى للاعبين رقماً صحيحاً.')
      : undefined;

  const displayedErrors: GameFieldErrors = {
    ...fieldErrors,
    ...(hasAttemptedSubmit ? buildValidationSnapshot().errors : {}),
    ...(liveEndTimeError ? { endTime: liveEndTimeError } : {}),
    ...(liveMaxPlayersError ? { maxPlayers: liveMaxPlayersError } : {}),
    ...(costSharingEnabled && liveCostValidation.errors.totalCourtCostKWD
      ? { totalCourtCostKWD: liveCostValidation.errors.totalCourtCostKWD }
      : {}),
  };

  const clearFieldError = (key: keyof GameFieldErrors) => {
    setFieldErrors(prev => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const validateStep = (step: WizardStep): boolean => {
    const full = buildValidationSnapshot();
    const stepErrors: GameFieldErrors = {};

    if (step === 1) {
      if (full.errors.sport) stepErrors.sport = full.errors.sport;
      if (full.errors.title) stepErrors.title = full.errors.title;
    } else if (step === 2) {
      if (full.errors.date) stepErrors.date = full.errors.date;
      if (full.errors.startTime) stepErrors.startTime = full.errors.startTime;
      if (full.errors.endTime) stepErrors.endTime = full.errors.endTime;

      if (!stepErrors.date && !stepErrors.startTime && !stepErrors.endTime && !isDateTimeLocked && !isEditingGame) {
        const todayStr = getTodayLocalDate();
        if (date < todayStr) {
          stepErrors.date = t('Please choose today or a future date.', 'يرجى اختيار تاريخ اليوم أو تاريخ قادم.');
        } else if (date === todayStr && !isOvernightTimeRange(startTime, endTime)) {
          const endMins = timeToMinutes(endTime);
          const now = new Date();
          const nowMins = now.getHours() * 60 + now.getMinutes();
          if (endMins !== null && endMins <= nowMins) {
            stepErrors.startTime = t(
              'Please choose an upcoming game time.',
              'يرجى اختيار وقت مباراة قادم.'
            );
          }
        }
      }
    } else if (step === 3) {
      if (!hasValidSelectedVenue) {
        stepErrors.mapLocation = t(
          'Please search and select a specific venue using the Google Maps search bar before continuing.',
          'يرجى البحث عن ملعب محدد واختياره من شريط بحث خرائط جوجل قبل المتابعة.'
        );
      } else {
        if (full.errors.courtName) stepErrors.courtName = full.errors.courtName;
        if (full.errors.mapLocation) stepErrors.mapLocation = full.errors.mapLocation;
      }
    } else if (step === 4) {
      if (full.errors.maxPlayers) stepErrors.maxPlayers = full.errors.maxPlayers;
      if (full.errors.skillLevel) stepErrors.skillLevel = full.errors.skillLevel;
      if (full.errors.totalCourtCostKWD) stepErrors.totalCourtCostKWD = full.errors.totalCourtCostKWD;
      if (full.errors.costSharingMethods) stepErrors.costSharingMethods = full.errors.costSharingMethods;
      if (full.errors.wamdPhoneNumber) stepErrors.wamdPhoneNumber = full.errors.wamdPhoneNumber;
    }

    const keys = Object.keys(stepErrors) as (keyof GameFieldErrors)[];
    if (keys.length > 0) {
      setFieldErrors(stepErrors);
      setErrorMessage(stepErrors[keys[0]] || null);
      return false;
    }

    setFieldErrors({});
    setErrorMessage(null);
    return true;
  };

  const handleNextStep = (e?: React.MouseEvent<HTMLButtonElement>) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (currentStep >= 4) return;
    if (!validateStep(currentStep)) return;
    setCurrentStep((prev) => Math.min(4, prev + 1) as WizardStep);
  };

  const handleBackStep = (e?: React.MouseEvent<HTMLButtonElement>) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (currentStep <= 1) return;
    setErrorMessage(null);
    setCurrentStep((prev) => Math.max(1, prev - 1) as WizardStep);
  };

  const handleJumpToStep = (target: WizardStep) => {
    if (target === currentStep || submitting || successMessage) return;
    if (target < currentStep) {
      setErrorMessage(null);
      setCurrentStep(target);
      return;
    }
    for (let s = currentStep; s < target; s++) {
      if (!validateStep(s as WizardStep)) {
        setCurrentStep(s as WizardStep);
        return;
      }
    }
    setCurrentStep(target);
  };

  const handleCloseModal = () => {
    if (submitting) return;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setCreateGameModalOpen(false);
    setCreateGamePrefill(null);
    setErrorMessage(null);
    setSuccessMessage(null);
  };

  const handleSelectSport = (option: SportOption) => {
    if (isLinkedLi3ibBooking || lockedFields.sport) return;
    setSport(option.value);
    clearFieldError('sport');
    setErrorMessage(null);
  };

  const handleStartTimeChange = (newStart: string) => {
    if (isDateTimeLocked) return;
    setStartTime(newStart);
    clearFieldError('startTime');
    clearFieldError('endTime');
    setErrorMessage(null);
  };

  const handleEndTimeChange = (newEnd: string) => {
    if (isDateTimeLocked) return;
    setEndTime(newEnd);
    clearFieldError('endTime');
    setErrorMessage(null);
  };

  const toggleFriend = (id: string) => {
    setSelectedFriendIds(prev =>
      prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]
    );
  };

  const toggleCostSharingMethod = (method: CostSharingMethod) => {
    setSelectedCostSharingMethods(prev => {
      const willBeSelected = !prev.includes(method);
      if (method === 'wamd' && !willBeSelected) {
        setWamdPhoneNumber('');
        clearFieldError('wamdPhoneNumber');
      }
      clearFieldError('costSharingMethods');
      return willBeSelected ? [...prev, method] : prev.filter(item => item !== method);
    });
  };

  const fileToBase64 = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.readAsDataURL(file);
      reader.onload = () => {
        const result = reader.result as string;
        const base64 = result.includes(',') ? result.split(',')[1] : result;
        resolve(base64);
      };
      reader.onerror = (err) => reject(err);
    });
  };

  const handleFileSelect = async (file: File) => {
    if (!file) return;
    const validMimes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
    if (!validMimes.includes(file.type)) {
      setExtractionError(
        t('Unsupported format. Please upload JPG, PNG, WebP, or PDF.', 'صيغة غير مدعومة. يرجى رفع ملف JPG أو PNG أو WebP أو PDF.')
      );
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setExtractionError(t('File size exceeds 10MB limit.', 'حجم الملف يتجاوز الحد الأقصى 10 ميجابايت.'));
      return;
    }

    if (!firebaseUser) {
      setExtractionError(
        t('Please sign in to your account to upload and verify booking documents.', 'يرجى تسجيل الدخول إلى حسابك لرفع مستندات الحجز والتحقق منها.')
      );
      setAuthModalMode('login');
      setAuthModalOpen(true);
      return;
    }

    setUploadedFile(file);
    const objectUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : null;
    setPreviewUrl(objectUrl);
    setExtractionError(null);
    setIsExtracting(true);

    try {
      const idToken = await firebaseUser.getIdToken();
      const base64 = await fileToBase64(file);
      const res = await fetch('/api/extract-booking', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${idToken}`
        },
        body: JSON.stringify({ fileBase64: base64, mimeType: file.type, fileName: file.name })
      });

      if (!res.ok) {
        const errorResult = await res.json().catch(() => null);
        throw new Error(errorResult?.error || `Extraction failed: ${res.statusText}`);
      }
      const result = await res.json();
      const extracted = result.extraction || result.data;
      if (result?.success && extracted) {
        const verifiedCost =
          typeof extracted.totalPriceKWD === 'number' &&
          Number.isFinite(extracted.totalPriceKWD) &&
          extracted.totalPriceKWD >= 0
            ? Number(extracted.totalPriceKWD.toFixed(3))
            : undefined;
        setServerVerifiedBookingCostKWD(verifiedCost);
        setExtractedData(extracted);
        setReviewFormData({ ...extracted });
        setShowReviewDialog(true);
      } else {
        setExtractionError(
          result?.error ||
            t('Could not extract details automatically. You can enter them manually.', 'تعذر استخراج التفاصيل تلقائياً. يمكنك إدخالها يدوياً.')
        );
      }
    } catch (err: any) {
      console.error('Booking extraction error:', err);
      setExtractionError(
        err?.message ||
          t(
            'Automatic extraction was unable to read this document. You can still create your game manually.',
            'تعذر قراءة المستند تلقائياً. لا يزال بإمكانك إنشاء المباراة يدوياً.'
          )
      );
    } finally {
      setIsExtracting(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleApplyReviewedBooking = () => {
    if (!reviewFormData) return;
    const d = reviewFormData;
    if (d.courtName || d.venueName) {
      setCourtName(d.courtName || d.venueName || '');
    }
    if (d.sport) {
      setSport(d.sport as SportType);
    }
    if (d.date) {
      setDate(d.date);
    }
    if (d.startTime) {
      setStartTime(d.startTime);
    }
    if (d.endTime) {
      setEndTime(d.endTime);
    }

    const authoritativeVenueCost = serverVerifiedBookingCostKWD;
    setConfirmedVenueCostKWD(authoritativeVenueCost);

    if (typeof d.totalPriceKWD === 'number' && !Number.isNaN(d.totalPriceKWD) && d.totalPriceKWD >= 0) {
      setTotalCourtCostKWD(d.totalPriceKWD);
    } else if (authoritativeVenueCost !== undefined) {
      setTotalCourtCostKWD(authoritativeVenueCost);
    }
    if (d.address) {
      setAddress(d.address);
    }
    if (d.area) {
      setArea(d.area as KuwaitArea);
    }

    setConfirmedBookingData(d);
    setAttachedBookingRemoved(false);

    const newLocks: Record<string, boolean> = {};
    if (d.courtName || d.venueName) newLocks.courtName = true;
    if (d.sport) newLocks.sport = true;
    if (authoritativeVenueCost !== undefined) newLocks.totalCourtCostKWD = true;
    setLockedFields(newLocks);

    setShowReviewDialog(false);
  };

  const handleRemoveBooking = async () => {
    if (confirmedBookingData?.storagePath) {
      try {
        await deleteBookingConfirmation(confirmedBookingData.storagePath);
      } catch (e) {
        console.warn('Storage delete warning:', e);
      }
    }
    setAttachedBookingRemoved(true);
    setUploadedFile(null);
    setPreviewUrl(null);
    setExtractedData(null);
    setConfirmedBookingData(null);
    setConfirmedVenueCostKWD(undefined);
    setServerVerifiedBookingCostKWD(undefined);
    setReviewFormData(null);
    setLockedFields({});
    setIsLinkedLi3ibBooking(false);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    if (createGamePrefill) {
      (createGamePrefill as any).bookingConfirmationUrl = undefined;
      (createGamePrefill as any).bookingStoragePath = undefined;
      createGamePrefill.linkedBookingId = undefined;
      createGamePrefill.bookingRef = undefined;
      createGamePrefill.confirmedVenueCostKWD = undefined;
    }
  };

  const handleReplaceBooking = () => {
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
      fileInputRef.current.click();
    }
  };

  // Prevent accidental implicit form submission (e.g., pressing Enter in inputs or browser DOM button reuse).
  // Game creation is ONLY triggered by an explicit click on the final Create Game button on Step 4.
  const handleFormSubmitPrevent = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const handleExplicitSubmit = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();

    if (currentStep !== 4) {
      return;
    }

    if (submitInFlightRef.current || submitting || successMessage) {
      return;
    }

    if (isRestricted || isPrivilegeLoading) {
      if (isRestricted) {
        setErrorMessage(
          t(
            'Your account is currently not allowed to organize games or book pitches. Please contact an administrator for assistance.',
            'حسابك غير مصرح له حالياً بإنشاء مباريات أو حجز الملاعب. يرجى التواصل مع الإدارة للمساعدة.'
          )
        );
      }
      return;
    }

    if (isHostingLimitBlocked) {
      return;
    }

    if (!hasValidSelectedVenue) {
      const venueMsg = t(
        'Please search and select a specific venue using the Google Maps search bar before publishing.',
        'يرجى البحث عن ملعب محدد واختياره من شريط بحث خرائط جوجل قبل النشر.'
      );
      setFieldErrors(prev => ({ ...prev, mapLocation: venueMsg }));
      setErrorMessage(venueMsg);
      setCurrentStep(3);
      return;
    }

    setHasAttemptedSubmit(true);
    const validation = buildValidationSnapshot();
    setFieldErrors(validation.errors);

    if (!validation.valid) {
      if (
        validation.errors.totalCourtCostKWD ||
        validation.errors.costSharingMethods ||
        validation.errors.wamdPhoneNumber
      ) {
        setSplitCostOpen(true);
      }

      if (validation.errors.sport || validation.errors.title) {
        setCurrentStep(1);
      } else if (
        validation.errors.date ||
        validation.errors.startTime ||
        validation.errors.endTime
      ) {
        setCurrentStep(2);
      } else if (validation.errors.courtName || validation.errors.area || validation.errors.mapLocation) {
        setCurrentStep(3);
      }

      setErrorMessage(
        validation.firstError ||
          t('Please complete all required fields correctly.', 'يرجى استكمال جميع الحقول المطلوبة بشكل صحيح.')
      );
      return;
    }

    if (!currentUser || (!firebaseUser && authStatus === 'unauthenticated')) {
      setErrorMessage(t('Please sign in to your account to publish a game.', 'يرجى تسجيل الدخول لنشر المباراة.'));
      setAuthModalMode('login');
      setAuthModalOpen(true);
      return;
    }

    if (costSharingEnabled && selectedCostSharingMethods.length === 0) {
      setSplitCostOpen(true);
      setErrorMessage(
        t(
          'Please select at least one cost-sharing method (Cash, WAMD, or Request Link).',
          'يرجى اختيار طريقة واحدة على الأقل لتقاسم التكلفة (نقداً، ومض، أو طلب رابط).'
        )
      );
      return;
    }

    if (costSharingEnabled && selectedCostSharingMethods.includes('wamd')) {
      if (!wamdPhoneNumber.trim()) {
        setSplitCostOpen(true);
        setErrorMessage(
          t('Please enter a valid Kuwait mobile number for WAMD payments.', 'يرجى إدخال رقم هاتف كويتي صالح لمدفوعات ومض.')
        );
        return;
      }
      if (!isValidKuwaitMobile(wamdPhoneNumber)) {
        setSplitCostOpen(true);
        setErrorMessage(
          t(
            'Invalid Kuwait mobile number. Please enter a valid 8-digit Kuwait mobile number (+965 prefix supported).',
            'رقم الهاتف غير صالح. يرجى إدخال رقم هاتف كويتي صالح مكون من 8 أرقام (يدعم بادئة +965).'
          )
        );
        return;
      }
    }

    const formattedWamd =
      costSharingEnabled && selectedCostSharingMethods.includes('wamd')
        ? formatKuwaitMobile(wamdPhoneNumber)
        : undefined;

    // Authoritative booking date/time verification
    if (hasAttachedConfirmedBooking) {
      if (confirmedBookingData) {
        if (confirmedBookingData.date && date !== confirmedBookingData.date) {
          setErrorMessage(
            t('Submission rejected: Game date does not match the confirmed booking date.', 'تم رفض الحفظ: تاريخ المباراة لا يتطابق مع تاريخ الحجز المؤكد.')
          );
          return;
        }
        if (confirmedBookingData.startTime && startTime !== confirmedBookingData.startTime) {
          setErrorMessage(
            t('Submission rejected: Start time does not match the confirmed booking start time.', 'تم رفض الحفظ: وقت البداية لا يتطابق مع وقت بداية الحجز المؤكد.')
          );
          return;
        }
        if (confirmedBookingData.endTime && endTime !== confirmedBookingData.endTime) {
          setErrorMessage(
            t('Submission rejected: End time does not match the confirmed booking end time.', 'تم رفض الحفظ: وقت النهاية لا يتطابق مع وقت نهاية الحجز المؤكد.')
          );
          return;
        }
      } else if (createGamePrefill && (createGamePrefill.linkedBookingId || (createGamePrefill as any).bookingConfirmationUrl)) {
        if (createGamePrefill.date && date !== createGamePrefill.date) {
          setErrorMessage(
            t('Submission rejected: Game date does not match the attached booking date.', 'تم رفض الحفظ: تاريخ المباراة لا يتطابق مع تاريخ الحجز.')
          );
          return;
        }
        if (createGamePrefill.startTime && startTime !== createGamePrefill.startTime) {
          setErrorMessage(
            t('Submission rejected: Start time does not match the attached booking start time.', 'تم رفض الحفظ: وقت البداية لا يتطابق مع وقت بداية الحجز.')
          );
          return;
        }
        if (createGamePrefill.endTime && endTime !== createGamePrefill.endTime) {
          setErrorMessage(
            t('Submission rejected: End time does not match the attached booking end time.', 'تم رفض الحفظ: وقت النهاية لا يتطابق مع وقت نهاية الحجز.')
          );
          return;
        }
      }
    }

    submitInFlightRef.current = true;
    setErrorMessage(null);
    setSubmitting(true);

    try {
      let finalStoragePath = (createGamePrefill as any)?.bookingStoragePath || confirmedBookingData?.storagePath;

      if (uploadedFile) {
        const targetUid = firebaseUser?.uid || currentUser?.id;
        if (targetUid && targetUid !== 'guest') {
          try {
            const uploadRes = await uploadBookingConfirmation(uploadedFile, targetUid);
            finalStoragePath = uploadRes.storagePath;
          } catch (uploadErr: any) {
            console.error('Booking confirmation upload failed:', uploadErr);
            setErrorMessage(
              uploadErr?.message ||
                t(
                  'Could not upload your booking confirmation file. Please try again.',
                  'تعذر رفع ملف تأكيد الحجز. يرجى المحاولة مرة أخرى.'
                )
            );
            return;
          }
        }
      }

      const validatedSport = sport as SportType;
      const validatedSkillLevel = skillLevel as SkillLevel;
      const validatedMaxPlayers = Number(maxPlayers);
      const validatedTotalCost = costSharingEnabled ? safeTotalCost : 0;
      const validatedPricePerPlayer = costSharingEnabled ? pricePerPlayer : 0;

      const selectedLocation = mapLocation!;
      const finalCourtName = courtName.trim();
      const finalArea =
        selectedLocation.area ||
        area ||
        getNearestKuwaitLocation({
          latitude: selectedLocation.latitude,
          longitude: selectedLocation.longitude
        }).area;
      const finalAddress = address.trim() || selectedLocation.placeAddress || selectedLocation.locationLabel;
      const finalLocationLabel = finalAddress || selectedLocation.locationLabel;
      const finalCoordinates = selectedLocation.coordinates;
      const finalLatitude = selectedLocation.latitude;
      const finalLongitude = selectedLocation.longitude;

      if (createGamePrefill?.id) {
        await updateGame(createGamePrefill.id, {
          title: title.trim(),
          sport: validatedSport,
          date,
          startTime,
          endTime,
          courtName: finalCourtName,
          area: finalArea,
          address: finalAddress,
          coordinates: finalCoordinates,
          latitude: finalLatitude,
          longitude: finalLongitude,
          locationLabel: finalLocationLabel,
          ...(isIndoor !== null ? { isIndoor } : {}),
          maxPlayers: validatedMaxPlayers,
          totalCourtCostKWD: validatedTotalCost,
          confirmedVenueCostKWD: (attachedBookingRemoved && confirmedVenueCostKWD === undefined
            ? null
            : confirmedVenueCostKWD) as number | undefined,
          pricePerPlayerKWD: validatedPricePerPlayer,
          skillLevel: validatedSkillLevel,
          gender,
          visibility,
          description: description.trim() || undefined,
          bookingStoragePath: attachedBookingRemoved ? (null as unknown as string) : finalStoragePath,
          costSharing: {
            enabled: costSharingEnabled,
            methods: costSharingEnabled ? selectedCostSharingMethods : undefined,
            method: costSharingEnabled && selectedCostSharingMethods.length > 0 ? selectedCostSharingMethods[0] : undefined,
            estimatedShare: costSharingEnabled ? validatedPricePerPlayer : undefined,
            wamdPhoneNumber: formattedWamd
          }
        });
      } else {
        await createGame({
          title: title.trim(),
          sport: validatedSport,
          date,
          startTime,
          endTime,
          courtName: finalCourtName,
          area: finalArea,
          address: finalAddress,
          coordinates: finalCoordinates,
          latitude: finalLatitude,
          longitude: finalLongitude,
          locationLabel: finalLocationLabel,
          ...(isIndoor !== null ? { isIndoor } : {}),
          maxPlayers: validatedMaxPlayers,
          totalCourtCostKWD: validatedTotalCost,
          confirmedVenueCostKWD,
          pricePerPlayerKWD: validatedPricePerPlayer,
          skillLevel: validatedSkillLevel,
          gender,
          visibility,
          status: 'Open',
          description: description.trim() || undefined,
          linkedBookingId: createGamePrefill?.linkedBookingId,
          bookingRef: createGamePrefill?.bookingRef,
          bookingStoragePath: finalStoragePath,
          cancellationPolicy: 'Free cancellation up to 4 hours before kickoff.',
          costSharing: {
            enabled: costSharingEnabled,
            methods: costSharingEnabled ? selectedCostSharingMethods : undefined,
            method: costSharingEnabled && selectedCostSharingMethods.length > 0 ? selectedCostSharingMethods[0] : undefined,
            estimatedShare: costSharingEnabled ? validatedPricePerPlayer : undefined,
            wamdPhoneNumber: formattedWamd
          }
        });
      }

      setSuccessMessage(
        isEditingGame
          ? t('Game updated successfully!', 'تم تحديث المباراة بنجاح!')
          : t('Game created! Players can now discover and join.', 'تم إنشاء المباراة بنجاح! يمكن للاعبين الانضمام الآن.')
      );

      closeTimerRef.current = window.setTimeout(() => {
        setCreateGamePrefill(null);
        setCreateGameModalOpen(false);
        setSuccessMessage(null);
        closeTimerRef.current = null;
      }, 900);
    } catch (err: any) {
      if (isHostingLimitError(err)) {
        const nowSyncMs = Date.now() + (Number.isFinite(serverTimeOffsetMs) ? serverTimeOffsetMs : 0);
        setServerLimitBlock({
          code: err.code,
          endsAtMs:
            err.code === 'HOSTING_COOLDOWN_ACTIVE'
              ? nowSyncMs + Math.max(1000, err.cooldownRemainingMs)
              : err.nextResetAtMs || nowSyncMs + 60_000,
        });
        setErrorMessage(null);
        if (typeof refreshServerTimeOffset === 'function') {
          void refreshServerTimeOffset();
        }
        return;
      }

      console.error('[CreateGame] Failed to save game:', {
        code: err?.code,
        message: err?.message || String(err)
      });

      let friendlyMsg = t(
        'Failed to save game. Please check your connection and try again.',
        'فشل حفظ المباراة. يرجى التحقق من الاتصال والمحاولة مجدداً.'
      );
      if (err?.message?.includes('timed out') || err?.message?.includes('TIMEOUT')) {
        friendlyMsg = t('Operation timed out. Please check your connection and try again.', 'انتهت مهلة العملية. يرجى التحقق من الاتصال والمحاولة مجدداً.');
      } else if (err?.message?.includes('permission-denied') || err?.message?.includes('PERMISSION_DENIED')) {
        friendlyMsg = t('Permission denied: You must be signed in with a valid account to publish a game.', 'تم رفض الصلاحية: يجب تسجيل الدخول بحساب صالح لنشر المباراة.');
      } else if (err?.message) {
        try {
          const parsed = JSON.parse(err.message);
          if (parsed.error) friendlyMsg = parsed.error;
        } catch {
          friendlyMsg = err.message;
        }
      }
      setErrorMessage(friendlyMsg);
    } finally {
      submitInFlightRef.current = false;
      setSubmitting(false);
    }
  };

  const activeSportMeta = SPORT_OPTIONS.find(o => o.value === sport);
  const currentPlayerPresets = PLAYER_PRESETS[sport] || PLAYER_PRESETS[''];
  const inviteCandidates = players.filter(p => p.id !== currentUser?.id).slice(0, 6);

  const stepsMeta: {
    step: WizardStep;
    shortEn: string;
    shortAr: string;
    headingEn: string;
    headingAr: string;
    subEn: string;
    subAr: string;
  }[] = [
    {
      step: 1,
      shortEn: 'Basics',
      shortAr: 'الأساسيات',
      headingEn: 'Game basics',
      headingAr: 'أساسيات المباراة',
      subEn: 'Pick your sport and give the game a clear name.',
      subAr: 'اختر نوع الرياضة وأعطِ المباراة اسماً واضحاً.'
    },
    {
      step: 2,
      shortEn: 'Date & time',
      shortAr: 'التاريخ والوقت',
      headingEn: 'Date and time',
      headingAr: 'التاريخ والوقت',
      subEn: 'Select a date from the calendar, start time, and end time.',
      subAr: 'اختر التاريخ من التقويم، ووقت البداية، ووقت النهاية.'
    },
    {
      step: 3,
      shortEn: 'Location',
      shortAr: 'الموقع',
      headingEn: 'Location',
      headingAr: 'موقع المباراة',
      subEn: 'Search for a specific venue on Google Maps, select it, and adjust the pin if needed.',
      subAr: 'ابحث عن ملعب محدد في خرائط جوجل واختره، ثم عدّل الدبوس على الخريطة إذا لزم الأمر.'
    },
    {
      step: 4,
      shortEn: 'Players',
      shortAr: 'اللاعبون',
      headingEn: 'Players and preferences',
      headingAr: 'اللاعبون والتفضيلات',
      subEn: 'Set player count, preferences, and optional extras before creating.',
      subAr: 'حدد عدد اللاعبين والتفضيلات والخيارات الإضافية قبل النشر.'
    }
  ];

  const activeStepMeta = stepsMeta[currentStep - 1];
  const todayStr = getTodayLocalDate();

  const resolvedSummaryArea =
    (mapLocation?.area as KuwaitArea) ||
    area ||
    (mapLocation && isLocationInKuwait(mapLocation.latitude, mapLocation.longitude)
      ? getNearestKuwaitLocation({ latitude: mapLocation.latitude, longitude: mapLocation.longitude }).area
      : '');

  const skillLabel = (val: SkillLevel | '') => {
    const found = SKILL_LEVEL_OPTIONS.find(o => o.value === val);
    return found ? t(found.labelEn, found.labelAr) : val;
  };

  const genderLabel = (g: GenderPreference) =>
    g === 'Everyone' ? t('Everyone', 'الجميع') : g === 'Men' ? t('Men', 'رجال') : t('Women', 'نساء');

  const visibilityLabel = (v: GameVisibility) =>
    v === 'Public' ? t('Public', 'عام') : v === 'Private' ? t('Private', 'خاص') : t('Invite only', 'بدعوة فقط');

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-slate-950/75 backdrop-blur-[2px] overflow-y-auto animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-game-modal-title"
    >
      <div
        className="relative w-full max-w-2xl bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E] rounded-2xl shadow-2xl overflow-hidden flex flex-col my-auto max-h-[92dvh] animate-scale-in"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Header + Progress Indicator */}
        <div className="shrink-0 px-4 sm:px-6 pt-4 pb-3.5 border-b border-slate-200 dark:border-[#22304E] bg-slate-50/90 dark:bg-[#0B1120]">
          <div className="flex items-center justify-between gap-3 mb-3.5">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2
                  id="create-game-modal-title"
                  className="text-base sm:text-lg font-bold text-slate-900 dark:text-white tracking-tight truncate"
                >
                  {isEditingGame
                    ? t('Edit Game', 'تعديل المباراة')
                    : t('Create Game', 'إنشاء مباراة')}
                </h2>
                <span
                  data-testid="create-game-step-counter"
                  className="text-xs font-semibold text-slate-500 dark:text-slate-400 shrink-0"
                >
                  {t(`Step ${currentStep} of 4`, `الخطوة ${currentStep} من 4`)}
                </span>
              </div>
              {isLinkedLi3ibBooking && (
                <p className="text-[11px] text-[#1246DF] dark:text-[#05BCD1] font-medium flex items-center gap-1 mt-0.5">
                  <Sparkles className="w-3 h-3 shrink-0" />
                  <span>{t('Imported from your Li3ib booking', 'تم استيراد البيانات من حجز Li3ib')}</span>
                </p>
              )}
            </div>

            <button
              type="button"
              onClick={handleCloseModal}
              disabled={submitting}
              aria-label={t('Close', 'إغلاق')}
              className="w-10 h-10 rounded-xl flex items-center justify-center bg-slate-100 hover:bg-slate-200 dark:bg-[#1B253D] dark:hover:bg-[#22304E] text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer shrink-0 disabled:opacity-50"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* 4-Step Progress Bar & Step Indicators */}
          <div aria-label={t('Create game progress', 'تقدم إنشاء المباراة')}>
            <div className="h-1.5 w-full bg-slate-200 dark:bg-[#1B253D] rounded-full overflow-hidden mb-3">
              <div
                data-testid="create-game-progress-bar"
                className="h-full bg-[#1246DF] dark:bg-[#05BCD1] rounded-full transition-all duration-300 ease-out"
                style={{ width: `${(currentStep / 4) * 100}%` }}
              />
            </div>

            <ol className="grid grid-cols-4 gap-1.5 sm:gap-2">
              {stepsMeta.map((item) => {
                const isCompleted = item.step < currentStep;
                const isActive = item.step === currentStep;
                return (
                  <li key={item.step}>
                    <button
                      type="button"
                      onClick={() => handleJumpToStep(item.step)}
                      aria-current={isActive ? 'step' : undefined}
                      className={`w-full flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-start transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-[#1246DF]/10 dark:bg-[#05BCD1]/15 text-[#1246DF] dark:text-[#05BCD1]'
                          : isCompleted
                            ? 'text-slate-700 dark:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-[#1B253D]'
                            : 'text-slate-400 dark:text-slate-500 hover:text-slate-600 dark:hover:text-slate-300'
                      }`}
                    >
                      <span
                        className={`w-5 h-5 rounded-full text-[11px] font-bold flex items-center justify-center shrink-0 transition-colors ${
                          isCompleted
                            ? 'bg-emerald-600 dark:bg-emerald-500 text-white'
                            : isActive
                              ? 'bg-[#1246DF] dark:bg-[#05BCD1] text-white dark:text-slate-950'
                              : 'bg-slate-200 dark:bg-[#1B253D] text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {isCompleted ? <Check className="w-3 h-3 stroke-[2.5]" /> : item.step}
                      </span>
                      <span className="text-[11px] sm:text-xs font-semibold truncate">
                        {t(item.shortEn, item.shortAr)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
          </div>
        </div>

        {/* Form Body — native submit is strictly prevented; only explicit Create Game button click submits */}
        <form onSubmit={handleFormSubmitPrevent} noValidate className="flex-1 flex flex-col min-h-0">
          <div
            ref={contentScrollRef}
            className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 sm:py-6 space-y-5"
          >
            {/* Account Restriction Banner */}
            {isRestricted && (
              <div
                role="alert"
                className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-xs flex items-start gap-2.5"
              >
                <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                <p className="leading-relaxed font-medium">
                  {t(
                    'Your account is currently not allowed to organize games or book pitches. Please contact an administrator for assistance.',
                    'حسابك غير مصرح له حالياً بإنشاء مباريات أو حجز الملاعب. يرجى التواصل مع الإدارة للمساعدة.'
                  )}
                </p>
              </div>
            )}

            {/* Hosting Limit Blocked Banner */}
            {isHostingLimitBlocked && (
              <div
                role="alert"
                className="p-3.5 rounded-xl bg-slate-100 dark:bg-[#0B1120] border border-slate-200 dark:border-[#22304E] text-slate-700 dark:text-slate-200 text-xs flex items-start gap-2.5"
              >
                <Clock className="w-4 h-4 shrink-0 mt-0.5 text-[#1246DF] dark:text-[#05BCD1]" />
                <p className="leading-relaxed font-medium">
                  {effectiveDailyLimitReached
                    ? getDailyLimitReachedText(effectiveLanguage)
                    : getCooldownCountdownText(effectiveCooldownRemainingMs, effectiveLanguage)}
                </p>
              </div>
            )}

            {/* Step Heading */}
            <div>
              <h3 className="text-lg sm:text-xl font-bold text-slate-900 dark:text-white tracking-tight">
                {t(activeStepMeta.headingEn, activeStepMeta.headingAr)}
              </h3>
              <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-1">
                {t(activeStepMeta.subEn, activeStepMeta.subAr)}
              </p>
            </div>

            {/* ==============================================================
                PAGE 1 — GAME BASICS
               ============================================================== */}
            {currentStep === 1 && (
              <div data-testid="create-game-step-1" className="space-y-6">
                <div>
                  <div className="flex items-center justify-between mb-2.5">
                    <label className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                      {t('Choose a Sport', 'اختر الرياضة')} <span className="text-rose-500">*</span>
                    </label>
                    {lockedFields.sport && !isLinkedLi3ibBooking && (
                      <button
                        type="button"
                        onClick={() => setLockedFields(prev => ({ ...prev, sport: !prev.sport }))}
                        className="text-xs text-[#1246DF] dark:text-[#05BCD1] hover:underline flex items-center gap-1 cursor-pointer"
                      >
                        <Unlock className="w-3.5 h-3.5" />
                        <span>{t('Unlock', 'تعديل')}</span>
                      </button>
                    )}
                  </div>

                  <div
                    role="group"
                    aria-label={t('Sport selection', 'اختيار الرياضة')}
                    className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 sm:gap-3"
                  >
                    {SPORT_OPTIONS.map((opt) => {
                      const isSelected = sport === opt.value;
                      const isDisabled = isLinkedLi3ibBooking || Boolean(lockedFields.sport);
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          disabled={isDisabled}
                          aria-pressed={isSelected}
                          data-testid={`sport-card-${opt.value.toLowerCase()}`}
                          onClick={() => handleSelectSport(opt)}
                          className={`relative flex flex-col items-center justify-center gap-2 min-h-[92px] sm:min-h-[104px] p-3.5 rounded-2xl border-2 text-center transition-all cursor-pointer select-none focus:outline-none focus-visible:ring-2 focus-visible:ring-[#1246DF] dark:focus-visible:ring-[#05BCD1] ${
                            isSelected
                              ? 'border-[#1246DF] dark:border-[#05BCD1] bg-[#1246DF]/[0.06] dark:bg-[#05BCD1]/10 text-[#1246DF] dark:text-[#05BCD1] shadow-xs'
                              : displayedErrors.sport
                                ? 'border-rose-300 dark:border-rose-700 bg-white dark:bg-[#0B1120] text-slate-700 dark:text-slate-200 hover:border-[#1246DF]/50'
                                : 'border-slate-200 dark:border-[#22304E] bg-white dark:bg-[#0B1120] text-slate-700 dark:text-slate-200 hover:border-slate-300 dark:hover:border-slate-600 hover:bg-slate-50/70 dark:hover:bg-[#1B253D]/40'
                          } ${isDisabled ? 'opacity-65 cursor-not-allowed' : ''}`}
                        >
                          {isSelected && (
                            <span className="absolute top-2.5 end-2.5 w-5 h-5 rounded-full bg-[#1246DF] dark:bg-[#05BCD1] text-white dark:text-slate-950 flex items-center justify-center">
                              <Check className="w-3 h-3 stroke-[2.75]" />
                            </span>
                          )}
                          <div
                            className={`w-10 h-10 rounded-xl flex items-center justify-center transition-colors ${
                              isSelected
                                ? 'bg-[#1246DF] dark:bg-[#05BCD1] text-white dark:text-slate-950'
                                : 'bg-slate-100 dark:bg-[#1B253D] text-slate-600 dark:text-slate-300'
                            }`}
                          >
                            <SportIcon sport={opt.value} className="w-5 h-5" />
                          </div>
                          <span className="text-sm font-bold leading-tight">
                            {t(opt.labelEn, opt.labelAr)}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {displayedErrors.sport && (
                    <p
                      id="game-form-error-sport"
                      role="alert"
                      className="mt-2 text-xs font-semibold text-rose-600 dark:text-rose-400 flex items-center gap-1.5"
                    >
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>{displayedErrors.sport}</span>
                    </p>
                  )}
                </div>

                {/* Game Title */}
                <div>
                  <label
                    htmlFor="game-form-title"
                    className="block text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-2"
                  >
                    {t('Game Title', 'اسم المباراة')} <span className="text-rose-500">*</span>
                  </label>
                  <input
                    id="game-form-title"
                    type="text"
                    maxLength={150}
                    required
                    aria-invalid={Boolean(displayedErrors.title)}
                    aria-describedby={displayedErrors.title ? 'game-form-error-title' : undefined}
                    value={title}
                    onChange={(e) => {
                      setTitle(e.target.value);
                      clearFieldError('title');
                      setErrorMessage(null);
                    }}
                    placeholder={
                      activeSportMeta
                        ? t(activeSportMeta.placeholderEn, activeSportMeta.placeholderAr)
                        : t('e.g. Friday Night 5v5 or Evening Padel', 'مثال: سداسيات الجمعة أو بادل مسائي')
                    }
                    className={`w-full min-h-[48px] bg-slate-50 dark:bg-[#0B1120] border rounded-xl px-4 py-3 text-sm font-medium text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none transition-colors ${
                      displayedErrors.title
                        ? 'border-rose-400 dark:border-rose-600 focus:border-rose-500'
                        : 'border-slate-200 dark:border-[#22304E] focus:border-[#1246DF] dark:focus:border-[#05BCD1]'
                    }`}
                  />
                  {displayedErrors.title && (
                    <p
                      id="game-form-error-title"
                      role="alert"
                      className="mt-1.5 text-xs font-semibold text-rose-600 dark:text-rose-400 flex items-center gap-1.5"
                    >
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>{displayedErrors.title}</span>
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* ==============================================================
                PAGE 2 — DATE, TIME AND DURATION
               ============================================================== */}
            {currentStep === 2 && (
              <div data-testid="create-game-step-2" className="space-y-6">
                {isDateTimeLocked && (
                  <div className="p-3 rounded-xl bg-slate-100 dark:bg-[#0B1120] border border-slate-200 dark:border-[#22304E] flex items-center gap-2.5 text-xs text-slate-700 dark:text-slate-300">
                    <Lock className="w-4 h-4 shrink-0 text-[#1246DF] dark:text-[#05BCD1]" />
                    <span>
                      {t(
                        'Date and time are locked to match your attached booking confirmation.',
                        'التاريخ والوقت مقفلان لتطابق تأكيد الحجز المرفق.'
                      )}
                    </span>
                  </div>
                )}

                {/* Standard Calendar Date Picker (No Today/Tomorrow/This weekend shortcuts) */}
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="game-form-date"
                      className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300"
                    >
                      {t('Game Date', 'تاريخ المباراة')} <span className="text-rose-500">*</span>
                    </label>
                    {date ? (
                      <span
                        data-testid="selected-date-readout"
                        className="text-xs font-semibold text-[#1246DF] dark:text-[#05BCD1]"
                      >
                        {formatReadableDate(date, effectiveLanguage)}
                      </span>
                    ) : (
                      <span
                        data-testid="date-unselected-placeholder"
                        className="text-xs font-medium text-slate-400 dark:text-slate-500"
                      >
                        {t('No date selected', 'لم يتم اختيار تاريخ')}
                      </span>
                    )}
                  </div>

                  <CalendarDatePicker
                    value={date}
                    minDate={isEditingGame ? undefined : todayStr}
                    disabled={isDateTimeLocked}
                    language={effectiveLanguage}
                    onChange={(nextDate) => {
                      if (isDateTimeLocked) return;
                      setDate(nextDate);
                      clearFieldError('date');
                      setErrorMessage(null);
                    }}
                  />

                  {/* Accessible hidden/compact native date input kept synchronized for keyboard/assistive users */}
                  <input
                    id="game-form-date"
                    type="date"
                    min={isEditingGame ? undefined : todayStr}
                    disabled={isDateTimeLocked}
                    aria-label={t('Game Date', 'تاريخ المباراة')}
                    value={date}
                    onChange={(e) => {
                      if (isDateTimeLocked) return;
                      setDate(e.target.value);
                      clearFieldError('date');
                      setErrorMessage(null);
                    }}
                    className="sr-only"
                  />

                  {displayedErrors.date && (
                    <p
                      id="game-form-error-date"
                      role="alert"
                      className="text-xs font-semibold text-rose-600 dark:text-rose-400 flex items-center gap-1.5"
                    >
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>{displayedErrors.date}</span>
                    </p>
                  )}
                </div>

                {/* Independent Start Time & End Time Selection (No Duration UI) */}
                <div className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {/* Start Time */}
                    <div>
                      <label
                        htmlFor="game-form-start-time"
                        className="block text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-2"
                      >
                        {t('Start Time', 'وقت البداية')} <span className="text-rose-500">*</span>
                      </label>
                      <button
                        id="game-form-start-time"
                        data-testid="start-time-picker-btn"
                        type="button"
                        disabled={isDateTimeLocked}
                        onClick={() => {
                          if (!isDateTimeLocked) setActiveTimePicker('start');
                        }}
                        aria-invalid={Boolean(displayedErrors.startTime)}
                        aria-describedby={displayedErrors.startTime ? 'game-form-error-startTime' : undefined}
                        className={`w-full min-h-[52px] px-4 py-3 rounded-xl border flex items-center justify-between gap-2 text-sm transition-colors ${
                          isDateTimeLocked
                            ? 'bg-slate-100 dark:bg-[#1B253D] border-slate-200 dark:border-[#22304E] text-slate-500 font-bold cursor-not-allowed'
                            : displayedErrors.startTime
                              ? 'bg-slate-50 dark:bg-[#0B1120] border-rose-400 dark:border-rose-600 text-slate-900 dark:text-white cursor-pointer'
                              : 'bg-slate-50 dark:bg-[#0B1120] border-slate-200 dark:border-[#22304E] text-slate-900 dark:text-white hover:border-[#1246DF] dark:hover:border-[#05BCD1] cursor-pointer'
                        }`}
                      >
                        <span className="flex items-center gap-2.5 min-w-0">
                          <Clock className={`w-4 h-4 shrink-0 ${startTime ? 'text-[#1246DF] dark:text-[#05BCD1]' : 'text-slate-400 dark:text-slate-500'}`} />
                          <span
                            data-testid="selected-start-time"
                            className={`truncate ${startTime ? 'font-bold text-slate-900 dark:text-white' : 'font-medium text-slate-400 dark:text-slate-500'}`}
                          >
                            {startTime
                              ? formatTime12Hour(startTime, language)
                              : t('Select start time', 'اختر وقت البداية')}
                          </span>
                        </span>
                        {!isDateTimeLocked && (
                          <span className="text-xs font-semibold text-[#1246DF] dark:text-[#05BCD1] shrink-0">
                            {startTime ? t('Change', 'تغيير') : t('Select', 'اختر')}
                          </span>
                        )}
                      </button>
                      {displayedErrors.startTime && (
                        <p
                          id="game-form-error-startTime"
                          role="alert"
                          className="mt-1.5 text-xs font-semibold text-rose-600 dark:text-rose-400 flex items-center gap-1.5"
                        >
                          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                          <span>{displayedErrors.startTime}</span>
                        </p>
                      )}
                    </div>

                    {/* End Time */}
                    <div>
                      <label
                        htmlFor="game-form-end-time"
                        className="block text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-2"
                      >
                        {t('End Time', 'وقت النهاية')} <span className="text-rose-500">*</span>
                      </label>
                      <button
                        id="game-form-end-time"
                        data-testid="end-time-picker-btn"
                        type="button"
                        disabled={isDateTimeLocked}
                        onClick={() => {
                          if (!isDateTimeLocked) setActiveTimePicker('end');
                        }}
                        aria-invalid={Boolean(displayedErrors.endTime)}
                        aria-describedby={displayedErrors.endTime ? 'game-form-error-endTime' : undefined}
                        className={`w-full min-h-[52px] px-4 py-3 rounded-xl border flex items-center justify-between gap-2 text-sm transition-colors ${
                          isDateTimeLocked
                            ? 'bg-slate-100 dark:bg-[#1B253D] border-slate-200 dark:border-[#22304E] text-slate-500 font-bold cursor-not-allowed'
                            : displayedErrors.endTime
                              ? 'bg-slate-50 dark:bg-[#0B1120] border-rose-400 dark:border-rose-600 text-slate-900 dark:text-white cursor-pointer'
                              : 'bg-slate-50 dark:bg-[#0B1120] border-slate-200 dark:border-[#22304E] text-slate-900 dark:text-white hover:border-[#1246DF] dark:hover:border-[#05BCD1] cursor-pointer'
                        }`}
                      >
                        <span className="flex items-center gap-2.5 min-w-0">
                          <Clock className={`w-4 h-4 shrink-0 ${endTime ? 'text-[#1246DF] dark:text-[#05BCD1]' : 'text-slate-400 dark:text-slate-500'}`} />
                          <span
                            data-testid="selected-end-time"
                            className={`truncate ${endTime ? 'font-bold text-slate-900 dark:text-white' : 'font-medium text-slate-400 dark:text-slate-500'}`}
                          >
                            {endTime
                              ? formatTime12Hour(endTime, language)
                              : t('Select end time', 'اختر وقت النهاية')}
                          </span>
                        </span>
                        {!isDateTimeLocked && (
                          <span className="text-xs font-semibold text-[#1246DF] dark:text-[#05BCD1] shrink-0">
                            {endTime ? t('Change', 'تغيير') : t('Select', 'اختر')}
                          </span>
                        )}
                      </button>
                      {displayedErrors.endTime && (
                        <p
                          id="game-form-error-endTime"
                          role="alert"
                          className="mt-1.5 text-xs font-semibold text-rose-600 dark:text-rose-400 flex items-center gap-1.5"
                        >
                          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                          <span>{displayedErrors.endTime}</span>
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Overnight Next-Day Indicator */}
                  {isOvernightSelection && (
                    <div
                      data-testid="overnight-indicator"
                      className="px-3.5 py-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 text-amber-800 dark:text-amber-200 text-xs font-medium flex items-center gap-2"
                    >
                      <Clock className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
                      <span>
                        {t(
                          'This game continues past midnight and ends the next day.',
                          'هذه المباراة تستمر بعد منتصف الليل وتنتهي في اليوم التالي.'
                        )}
                      </span>
                    </div>
                  )}

                  {/* Required Schedule Prompt when any date/time field is unselected */}
                  {!hasRequiredSchedule && (
                    <div
                      data-testid="schedule-required-prompt"
                      className="p-3.5 rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-[#22304E] text-xs text-slate-600 dark:text-slate-300 flex items-start gap-2.5"
                    >
                      <Info className="w-4 h-4 shrink-0 mt-0.5 text-[#1246DF] dark:text-[#05BCD1]" />
                      <p className="leading-relaxed">
                        {t(
                          'Select a game date, start time, and end time to continue.',
                          'اختر تاريخ المباراة ووقت البداية ووقت النهاية للمتابعة.'
                        )}
                      </p>
                    </div>
                  )}

                  {/* Selected Date & Times Summary (No duration calculated or shown) */}
                  {date && startTime && endTime && !displayedErrors.endTime && (
                    <div
                      data-testid="selected-schedule-summary"
                      className="p-3.5 rounded-xl bg-[#1246DF]/[0.05] dark:bg-[#05BCD1]/10 border border-[#1246DF]/20 dark:border-[#05BCD1]/25 text-xs text-slate-700 dark:text-slate-200 flex items-center gap-2 flex-wrap"
                    >
                      <Calendar className="w-4 h-4 text-[#1246DF] dark:text-[#05BCD1] shrink-0" />
                      <span className="font-bold text-slate-900 dark:text-white">
                        {formatReadableDate(date, effectiveLanguage)}
                      </span>
                      <span className="text-slate-400">·</span>
                      <span className="font-semibold text-slate-900 dark:text-white">
                        {formatTimeRange12Hour(startTime, endTime, language)}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* ==============================================================
                PAGE 3 — LOCATION (Google Maps Search Required)
               ============================================================== */}
            {currentStep === 3 && (
              <div data-testid="create-game-step-3" className="space-y-4">
                <div data-testid="specific-location-section" className="space-y-4">
                  <MapLocationPicker
                    value={mapLocation}
                    isLocked={isLinkedLi3ibBooking}
                    venueName={courtName}
                    requireSearchSelection={!isLinkedLi3ibBooking}
                    hasSelectedVenue={hasSelectedVenueFromSearch}
                    selectedVenueName={courtName}
                    selectedVenueAddress={address}
                    error={displayedErrors.mapLocation || displayedErrors.courtName}
                    onClearVenue={() => {
                      if (isLinkedLi3ibBooking) return;
                      setHasSelectedVenueFromSearch(false);
                      setSelectedVenuePlaceId(null);
                      setMapLocation(null);
                      setCourtName('');
                      setAddress('');
                      setArea('');
                    }}
                    onChange={(val) => {
                      if (val.source === 'search') {
                        const resolvedVenueName = (val.placeName || val.locationLabel || '').trim();
                        const resolvedVenueAddress = (val.placeAddress || val.locationLabel || '').trim();
                        setMapLocation(val);
                        setHasSelectedVenueFromSearch(Boolean(resolvedVenueName));
                        setSelectedVenuePlaceId(val.placeId || null);
                        setCourtName(resolvedVenueName);
                        setAddress(resolvedVenueAddress);
                        if (val.area) {
                          setArea(val.area as KuwaitArea);
                        }
                        clearFieldError('mapLocation');
                        clearFieldError('courtName');
                        setErrorMessage(null);
                      } else {
                        // A map pin alone cannot satisfy the location requirement before a search result is selected
                        if (!hasSelectedVenueFromSearch && !isLinkedLi3ibBooking) {
                          const reqMsg = t(
                            'Please search for and select a venue from the search bar first before adjusting the pin.',
                            'يرجى البحث عن ملعب واختياره من شريط البحث أولاً قبل تعديل الدبوس على الخريطة.'
                          );
                          setFieldErrors(prev => ({ ...prev, mapLocation: reqMsg }));
                          return;
                        }
                        // Fine-tune pin position while preserving the selected venue name & address
                        setMapLocation({
                          ...val,
                          placeId: selectedVenuePlaceId || val.placeId,
                          placeName: courtName || val.placeName,
                          placeAddress: address || val.placeAddress
                        });
                        if (val.area) {
                          setArea(val.area as KuwaitArea);
                        }
                        clearFieldError('mapLocation');
                        setErrorMessage(null);
                      }
                    }}
                  />

                  {/* Selected Venue Card OR Required Search Prompt */}
                  {hasValidSelectedVenue ? (
                    <div
                      data-testid="selected-venue-card"
                      className="p-4 rounded-2xl bg-emerald-50/70 dark:bg-emerald-950/25 border border-emerald-200 dark:border-emerald-800/60 flex items-start justify-between gap-3"
                    >
                      <div className="flex items-start gap-3 min-w-0">
                        <div className="w-9 h-9 rounded-xl bg-emerald-600 dark:bg-emerald-500 text-white dark:text-slate-950 flex items-center justify-center shrink-0 mt-0.5">
                          <MapPin className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-300 block">
                            {t('Selected Venue', 'الملعب المحدد')}
                          </span>
                          <p
                            data-testid="selected-venue-name"
                            className="text-sm font-bold text-slate-900 dark:text-white mt-0.5 break-words"
                          >
                            {courtName}
                          </p>
                          <p
                            data-testid="selected-venue-address"
                            className="text-xs text-slate-600 dark:text-slate-300 mt-0.5 break-words"
                          >
                            {address || mapLocation?.locationLabel || getKuwaitAreaLabel(resolvedSummaryArea as any, language)}
                          </p>
                          {!isLinkedLi3ibBooking && (
                            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1.5">
                              {t(
                                'You can click or drag the pin on the map to fine-tune the exact entrance or court.',
                                'يمكنك النقر على الخريطة أو سحب الدبوس لتعديل الموقع الدقيق للملعب.'
                              )}
                            </p>
                          )}
                        </div>
                      </div>
                      {!isLinkedLi3ibBooking && (
                        <button
                          type="button"
                          data-testid="clear-selected-venue-btn"
                          onClick={() => {
                            setHasSelectedVenueFromSearch(false);
                            setSelectedVenuePlaceId(null);
                            setMapLocation(null);
                            setCourtName('');
                            setAddress('');
                            setArea('');
                          }}
                          className="text-xs font-semibold text-slate-600 dark:text-slate-300 hover:text-rose-600 dark:hover:text-rose-400 px-2.5 py-1.5 rounded-lg hover:bg-white/80 dark:hover:bg-[#131C31] transition-colors shrink-0 cursor-pointer"
                        >
                          {t('Change', 'تغيير')}
                        </button>
                      )}
                    </div>
                  ) : (
                    <div
                      data-testid="venue-search-required-prompt"
                      className="p-3.5 rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-[#22304E] text-xs text-slate-600 dark:text-slate-300 flex items-start gap-2.5"
                    >
                      <Info className="w-4 h-4 shrink-0 mt-0.5 text-[#1246DF] dark:text-[#05BCD1]" />
                      <p className="leading-relaxed">
                        {t(
                          'Search for a specific venue using the Google Maps search bar above and select a result to continue. Dropping a pin alone will not unlock the Next button.',
                          'ابحث عن ملعب محدد باستخدام شريط بحث خرائط جوجل أعلاه واختر نتيجة للمتابعة. وضع دبوس على الخريطة وحده لا يكفي للمتابعة.'
                        )}
                      </p>
                    </div>
                  )}
                </div>

                {/* Indoor / Outdoor Preference (Optional — neutral unselected initial state) */}
                <div>
                  <div className="flex items-center justify-between max-w-xs mb-1.5">
                    <span className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                      {t('Indoor / Outdoor', 'داخلي / خارجي')}
                    </span>
                    <span className="text-[11px] font-medium text-slate-400 dark:text-slate-500">
                      {t('Optional', 'اختياري')}
                    </span>
                  </div>
                  <div
                    role="group"
                    aria-label={t('Indoor or Outdoor preference', 'تفضيل الملعب الداخلي أو الخارجي')}
                    data-testid="indoor-outdoor-selector"
                    className="flex min-h-[44px] max-w-xs rounded-xl bg-slate-100 dark:bg-[#0B1120] p-1 border border-slate-200 dark:border-[#22304E]"
                  >
                    <button
                      type="button"
                      data-testid="court-type-outdoor"
                      aria-pressed={isIndoor === false}
                      onClick={() => setIsIndoor(prev => (prev === false ? null : false))}
                      className={`flex-1 py-1.5 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                        isIndoor === false
                          ? 'bg-[#1246DF] dark:bg-[#05BCD1] text-white dark:text-slate-950 font-bold'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      {t('Outdoor', 'خارجي')}
                    </button>
                    <button
                      type="button"
                      data-testid="court-type-indoor"
                      aria-pressed={isIndoor === true}
                      onClick={() => setIsIndoor(prev => (prev === true ? null : true))}
                      className={`flex-1 py-1.5 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                        isIndoor === true
                          ? 'bg-[#1246DF] dark:bg-[#05BCD1] text-white dark:text-slate-950 font-bold'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      {t('Indoor', 'داخلي')}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* ==============================================================
                PAGE 4 — PLAYERS AND PREFERENCES (FINAL PAGE)
               ============================================================== */}
            {currentStep === 4 && (
              <div data-testid="create-game-step-4" className="space-y-6">
                {/* Number of Players */}
                <div className="space-y-2.5">
                  <label
                    htmlFor="game-form-max-players"
                    className="block text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300"
                  >
                    {t('Number of Players', 'عدد اللاعبين')} <span className="text-rose-500">*</span>
                  </label>

                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      data-testid="decrease-players-btn"
                      aria-label={t('Decrease players', 'تقليل عدد اللاعبين')}
                      onClick={() => {
                        const next = maxPlayers === '' ? 2 : Math.max(2, numericMaxPlayers - 1);
                        setMaxPlayers(next);
                        clearFieldError('maxPlayers');
                        setErrorMessage(null);
                      }}
                      className="w-11 h-11 rounded-xl border border-slate-200 dark:border-[#22304E] bg-slate-50 dark:bg-[#0B1120] hover:bg-slate-100 dark:hover:bg-[#1B253D] text-slate-700 dark:text-slate-200 flex items-center justify-center transition-colors cursor-pointer shrink-0"
                    >
                      <Minus className="w-4 h-4" />
                    </button>

                    <input
                      id="game-form-max-players"
                      type="number"
                      min={2}
                      max={30}
                      required
                      placeholder="—"
                      aria-invalid={Boolean(displayedErrors.maxPlayers)}
                      aria-describedby={displayedErrors.maxPlayers ? 'game-form-error-maxPlayers' : undefined}
                      value={maxPlayers}
                      onChange={(e) => {
                        const raw = e.target.value;
                        clearFieldError('maxPlayers');
                        setErrorMessage(null);
                        if (raw === '') {
                          setMaxPlayers('');
                        } else {
                          const parsed = parseInt(raw, 10);
                          setMaxPlayers(Number.isNaN(parsed) ? '' : parsed);
                        }
                      }}
                      className={`w-24 min-h-[44px] text-center bg-slate-50 dark:bg-[#0B1120] border rounded-xl px-3 py-2 text-base font-bold text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none ${
                        displayedErrors.maxPlayers
                          ? 'border-rose-400 dark:border-rose-600'
                          : 'border-slate-200 dark:border-[#22304E] focus:border-[#1246DF] dark:focus:border-[#05BCD1]'
                      }`}
                    />

                    <button
                      type="button"
                      data-testid="increase-players-btn"
                      aria-label={t('Increase players', 'زيادة عدد اللاعبين')}
                      onClick={() => {
                        const next = maxPlayers === '' ? 2 : Math.min(30, numericMaxPlayers + 1);
                        setMaxPlayers(next);
                        clearFieldError('maxPlayers');
                        setErrorMessage(null);
                      }}
                      className="w-11 h-11 rounded-xl border border-slate-200 dark:border-[#22304E] bg-slate-50 dark:bg-[#0B1120] hover:bg-slate-100 dark:hover:bg-[#1B253D] text-slate-700 dark:text-slate-200 flex items-center justify-center transition-colors cursor-pointer shrink-0"
                    >
                      <Plus className="w-4 h-4" />
                    </button>

                    <div className="flex flex-wrap items-center gap-1.5 flex-1">
                      {currentPlayerPresets.map((count) => {
                        const isSelected = maxPlayers !== '' && numericMaxPlayers === count;
                        return (
                          <button
                            key={count}
                            type="button"
                            data-testid={`player-preset-${count}`}
                            aria-pressed={isSelected}
                            onClick={() => {
                              setMaxPlayers(count);
                              clearFieldError('maxPlayers');
                              setErrorMessage(null);
                            }}
                            className={`min-w-[40px] h-9 px-2.5 rounded-lg border text-xs font-semibold transition-colors cursor-pointer ${
                              isSelected
                                ? 'bg-[#1246DF]/10 dark:bg-[#05BCD1]/15 border-[#1246DF] dark:border-[#05BCD1] text-[#1246DF] dark:text-[#05BCD1] font-bold'
                                : 'bg-white dark:bg-[#0B1120] border-slate-200 dark:border-[#22304E] text-slate-600 dark:text-slate-300 hover:border-slate-300 dark:hover:border-slate-600'
                            }`}
                          >
                            {count}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {displayedErrors.maxPlayers && (
                    <p
                      id="game-form-error-maxPlayers"
                      role="alert"
                      className="text-xs font-semibold text-rose-600 dark:text-rose-400 flex items-center gap-1.5"
                    >
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>{displayedErrors.maxPlayers}</span>
                    </p>
                  )}
                </div>

                {/* Skill Level */}
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-2">
                    {t('Skill Level', 'مستوى اللعب')} <span className="text-rose-500">*</span>
                  </label>
                  <div
                    role="group"
                    aria-label={t('Skill level selection', 'اختيار مستوى اللعب')}
                    className="grid grid-cols-3 sm:grid-cols-6 gap-2"
                  >
                    {SKILL_LEVEL_OPTIONS.map((opt) => {
                      const isSelected = skillLevel === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          data-testid={`skill-level-${opt.value.toLowerCase().replace(/\s+/g, '-')}`}
                          aria-pressed={isSelected}
                          onClick={() => {
                            setSkillLevel(opt.value);
                            clearFieldError('skillLevel');
                            setErrorMessage(null);
                          }}
                          className={`min-h-[40px] px-2.5 py-2 rounded-xl border text-xs font-semibold transition-colors cursor-pointer ${
                            isSelected
                              ? 'bg-[#1246DF] dark:bg-[#05BCD1] border-[#1246DF] dark:border-[#05BCD1] text-white dark:text-slate-950 font-bold'
                              : 'bg-white dark:bg-[#0B1120] border-slate-200 dark:border-[#22304E] text-slate-700 dark:text-slate-300 hover:border-slate-300 dark:hover:border-slate-600'
                          }`}
                        >
                          {t(opt.labelEn, opt.labelAr)}
                        </button>
                      );
                    })}
                  </div>
                  {displayedErrors.skillLevel && (
                    <p
                      id="game-form-error-skillLevel"
                      role="alert"
                      className="mt-1.5 text-xs font-semibold text-rose-600 dark:text-rose-400 flex items-center gap-1.5"
                    >
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>{displayedErrors.skillLevel}</span>
                    </p>
                  )}
                </div>

                {/* Required Page 4 Prompt when player count or skill level is unselected */}
                {!hasRequiredPage4Selections && (
                  <div
                    data-testid="page4-required-prompt"
                    className="p-3.5 rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-[#22304E] text-xs text-slate-600 dark:text-slate-300 flex items-start gap-2.5"
                  >
                    <Info className="w-4 h-4 shrink-0 mt-0.5 text-[#1246DF] dark:text-[#05BCD1]" />
                    <p className="leading-relaxed">
                      {!hasValidMaxPlayers && !hasSelectedSkillLevel
                        ? t(
                            'Select the number of players and a skill level to create your game.',
                            'اختر عدد اللاعبين ومستوى اللعب لإنشاء المباراة.'
                          )
                        : !hasValidMaxPlayers
                          ? t(
                              'Select the number of players to create your game.',
                              'اختر عدد اللاعبين لإنشاء المباراة.'
                            )
                          : t(
                              'Select a skill level to create your game.',
                              'اختر مستوى اللعب لإنشاء المباراة.'
                            )}
                    </p>
                  </div>
                )}

                {/* Gender Preference & Visibility */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-2">
                      {t('Gender Preference', 'تفضيل الجنس')}
                    </label>
                    <div className="flex min-h-[44px] rounded-xl bg-slate-100 dark:bg-[#0B1120] p-1 border border-slate-200 dark:border-[#22304E]">
                      {(['Everyone', 'Men', 'Women'] as GenderPreference[]).map(g => (
                        <button
                          key={g}
                          type="button"
                          onClick={() => setGender(g)}
                          className={`flex-1 py-1.5 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                            gender === g
                              ? 'bg-[#1246DF] dark:bg-[#05BCD1] text-white dark:text-slate-950 font-bold'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                          }`}
                        >
                          {genderLabel(g)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-2">
                      {t('Visibility', 'خصوصية المباراة')}
                    </label>
                    <div className="flex min-h-[44px] rounded-xl bg-slate-100 dark:bg-[#0B1120] p-1 border border-slate-200 dark:border-[#22304E]">
                      {(['Public', 'Private', 'Invite only'] as GameVisibility[]).map(v => (
                        <button
                          key={v}
                          type="button"
                          onClick={() => setVisibility(v)}
                          className={`flex-1 py-1.5 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                            visibility === v
                              ? 'bg-[#1246DF] dark:bg-[#05BCD1] text-white dark:text-slate-950 font-bold'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                          }`}
                        >
                          {v === 'Public' ? t('Public', 'عام') : v === 'Private' ? t('Private', 'خاص') : t('Invite', 'دعوات')}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Additional Notes (Optional) */}
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label
                      htmlFor="game-form-description"
                      className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300"
                    >
                      {t('Additional Notes', 'ملاحظات إضافية')}
                    </label>
                    <span className="text-[11px] font-medium text-slate-400 dark:text-slate-500">
                      {t('Optional', 'اختياري')}
                    </span>
                  </div>
                  <textarea
                    id="game-form-description"
                    rows={2}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder={t('Bring dark and light shirts, arrive 10 mins early...', 'أحضر قميص فاتح وغامق، الحضور قبل 10 دقائق...')}
                    className="w-full bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-[#22304E] rounded-xl px-3.5 py-2.5 text-sm text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-[#1246DF] dark:focus:border-[#05BCD1] resize-none"
                  />
                </div>

                {/* ==========================================================
                    OPTIONAL COLLAPSIBLE DROPDOWNS (Collapsed by default)
                   ========================================================== */}
                <div className="space-y-3 pt-1">
                  {/* Collapsible #1: Invite Players (Optional, collapsed by default) */}
                  <div className="rounded-2xl border border-slate-200 dark:border-[#22304E] bg-slate-50/70 dark:bg-[#0B1120] overflow-hidden">
                    <button
                      type="button"
                      data-testid="toggle-invite-players"
                      aria-expanded={invitePlayersOpen}
                      aria-controls="invite-players-panel"
                      onClick={() => setInvitePlayersOpen(prev => !prev)}
                      className="w-full min-h-[54px] flex items-center justify-between gap-3 px-4 py-3.5 text-start hover:bg-slate-100/70 dark:hover:bg-[#131C31]/70 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-8 h-8 rounded-lg bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E] text-[#1246DF] dark:text-[#05BCD1] flex items-center justify-center shrink-0">
                          <UserPlus className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-bold text-slate-900 dark:text-white">
                              {t('Invite Players', 'دعوة لاعبين')}
                            </span>
                            <span className="text-[11px] font-medium text-slate-400 dark:text-slate-500">
                              {t('Optional', 'اختياري')}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                            {selectedFriendIds.length > 0
                              ? t(
                                  `${selectedFriendIds.length} player${selectedFriendIds.length === 1 ? '' : 's'} selected`,
                                  `تم اختيار ${selectedFriendIds.length} لاعب`
                                )
                              : t('Invite players to join your game', 'ادعُ لاعبين للانضمام إلى مباراتك')}
                          </p>
                        </div>
                      </div>
                      <ChevronDown
                        className={`w-4 h-4 text-slate-400 shrink-0 transition-transform duration-200 ${
                          invitePlayersOpen ? 'rotate-180' : 'rotate-0'
                        }`}
                      />
                    </button>

                    {invitePlayersOpen && (
                      <div
                        id="invite-players-panel"
                        data-testid="invite-players-panel"
                        className="px-4 pb-4 pt-3 border-t border-slate-200/80 dark:border-[#22304E]"
                      >
                        {inviteCandidates.length > 0 ? (
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                            {inviteCandidates.map(friend => {
                              const isSelected = selectedFriendIds.includes(friend.id);
                              return (
                                <button
                                  key={friend.id}
                                  type="button"
                                  data-testid={`invite-player-${friend.id}`}
                                  aria-pressed={isSelected}
                                  onClick={() => toggleFriend(friend.id)}
                                  className={`flex items-center gap-2 p-2 rounded-xl border text-start cursor-pointer transition-colors ${
                                    isSelected
                                      ? 'bg-[#1246DF]/[0.06] dark:bg-[#05BCD1]/10 border-[#1246DF] dark:border-[#05BCD1] text-slate-900 dark:text-white'
                                      : 'bg-white dark:bg-[#131C31] border-slate-200 dark:border-[#22304E] text-slate-700 dark:text-slate-300 hover:border-slate-300 dark:hover:border-slate-600'
                                  }`}
                                >
                                  <img
                                    src={friend.avatar}
                                    alt={friend.name}
                                    className="w-7 h-7 rounded-full object-cover shrink-0"
                                  />
                                  <div className="min-w-0 flex-1">
                                    <p className="text-xs font-bold text-slate-900 dark:text-white truncate">{friend.name.split(' ')[0]}</p>
                                    <p className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
                                      {getKuwaitAreaLabel(friend.area as any, language)}
                                    </p>
                                  </div>
                                  {isSelected && <Check className="w-3.5 h-3.5 text-[#1246DF] dark:text-[#05BCD1] shrink-0" />}
                                </button>
                              );
                            })}
                          </div>
                        ) : (
                          <p className="text-xs text-slate-500 dark:text-slate-400">
                            {t(
                              'No players available to invite right now. You can share your game link after creating it.',
                              'لا يوجد لاعبون متاحون للدعوة حالياً. يمكنك مشاركة رابط المباراة بعد إنشائها.'
                            )}
                          </p>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Collapsible #2: Share booking */}
                  <div className="rounded-2xl border border-slate-200 dark:border-[#22304E] bg-slate-50/70 dark:bg-[#0B1120] overflow-hidden">
                    <button
                      type="button"
                      data-testid="toggle-share-booking"
                      aria-expanded={shareBookingOpen}
                      aria-controls="share-booking-panel"
                      onClick={() => setShareBookingOpen(prev => !prev)}
                      className="w-full min-h-[54px] flex items-center justify-between gap-3 px-4 py-3.5 text-start hover:bg-slate-100/70 dark:hover:bg-[#131C31]/70 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-8 h-8 rounded-lg bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E] text-[#1246DF] dark:text-[#05BCD1] flex items-center justify-center shrink-0">
                          <FileText className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-bold text-slate-900 dark:text-white">
                              {t('Share booking', 'مشاركة تأكيد الحجز')}
                            </span>
                            <span className="text-[11px] font-medium text-slate-400 dark:text-slate-500">
                              {t('Optional', 'اختياري')}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                            {hasAttachedConfirmedBooking
                              ? t('Booking confirmation attached', 'تم إرفاق تأكيد الحجز')
                              : t('Upload a court receipt or confirmation screenshot', 'ارفع إيصال أو لقطة شاشة لتأكيد الحجز')}
                          </p>
                        </div>
                      </div>
                      <ChevronDown
                        className={`w-4 h-4 text-slate-400 shrink-0 transition-transform duration-200 ${
                          shareBookingOpen ? 'rotate-180' : 'rotate-0'
                        }`}
                      />
                    </button>

                    {shareBookingOpen && (
                      <div
                        id="share-booking-panel"
                        data-testid="share-booking-panel"
                        className="px-4 pb-4 pt-3 border-t border-slate-200/80 dark:border-[#22304E] space-y-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                            {t(
                              'Attach a confirmation from Li3ib, Playtomic, or any venue so players know the court is booked.',
                              'أرفق تأكيد الحجز من Li3ib أو Playtomic أو أي ملعب ليطمئن اللاعبون بأن الملعب محجوز.'
                            )}
                          </p>
                          <button
                            type="button"
                            onClick={() => setShowUploadInfoModal(true)}
                            aria-label={t('How booking upload works', 'كيف يعمل رفع الحجز')}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-[#1246DF] dark:hover:text-[#05BCD1] transition-colors cursor-pointer shrink-0"
                          >
                            <Info className="w-4 h-4" />
                          </button>
                        </div>

                        <input
                          ref={fileInputRef}
                          type="file"
                          accept="image/jpeg,image/png,image/webp,application/pdf"
                          className="hidden"
                          data-testid="booking-file-input"
                          onChange={(e) => {
                            const file = e.target.files?.[0];
                            if (file) handleFileSelect(file);
                          }}
                        />

                        {!uploadedFile && !previewUrl && !isExtracting && (
                          <div
                            onClick={() => fileInputRef.current?.click()}
                            onDragOver={(e) => e.preventDefault()}
                            onDrop={(e) => {
                              e.preventDefault();
                              const file = e.dataTransfer.files?.[0];
                              if (file) handleFileSelect(file);
                            }}
                            role="button"
                            tabIndex={0}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') fileInputRef.current?.click();
                            }}
                            className="border-2 border-dashed border-slate-300 dark:border-[#22304E] hover:border-[#1246DF] dark:hover:border-[#05BCD1] rounded-xl p-4 text-center cursor-pointer bg-white dark:bg-[#131C31] transition-colors"
                          >
                            <Upload className="w-5 h-5 text-[#1246DF] dark:text-[#05BCD1] mx-auto mb-1.5" />
                            <p className="text-xs font-bold text-slate-900 dark:text-white mb-0.5">
                              {t('Click or drag booking confirmation here', 'انقر أو اسحب تأكيد الحجز هنا')}
                            </p>
                            <p className="text-[11px] text-slate-500 dark:text-slate-400">
                              {t('JPG, PNG, WebP or PDF (Max 10MB)', 'JPG, PNG, WebP أو PDF (الحد الأقصى 10 ميجابايت)')}
                            </p>
                          </div>
                        )}

                        {isExtracting && (
                          <div className="flex items-center gap-3 p-3.5 rounded-xl bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E]">
                            <Loader2 className="w-5 h-5 text-[#1246DF] dark:text-[#05BCD1] animate-spin shrink-0" />
                            <div className="flex-1 min-w-0">
                              <p className="text-xs font-bold text-slate-900 dark:text-white truncate">
                                {t('Reading booking details...', 'جارٍ قراءة تفاصيل الحجز...')}
                              </p>
                              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                {uploadedFile?.name}
                              </p>
                            </div>
                          </div>
                        )}

                        {(uploadedFile || previewUrl) && !isExtracting && (
                          <div className="p-3 rounded-xl bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E] flex items-center justify-between gap-3">
                            <div className="flex items-center gap-2.5 min-w-0">
                              {previewUrl ? (
                                <img
                                  src={previewUrl}
                                  alt="Booking Confirmation Preview"
                                  className="w-10 h-10 object-cover rounded-lg border border-slate-200 dark:border-[#22304E] shrink-0"
                                />
                              ) : (
                                <div className="w-10 h-10 rounded-lg bg-slate-100 dark:bg-[#1B253D] text-[#1246DF] dark:text-[#05BCD1] flex items-center justify-center shrink-0">
                                  <File className="w-5 h-5" />
                                </div>
                              )}
                              <div className="min-w-0">
                                <p className="text-xs font-bold text-slate-900 dark:text-white truncate">
                                  {uploadedFile?.name || t('Booking Confirmation', 'مستند الحجز')}
                                </p>
                                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                                  {confirmedBookingData ? (
                                    <span className="text-emerald-600 dark:text-emerald-400 font-medium flex items-center gap-1">
                                      <Check className="w-3 h-3" />
                                      {t('Details verified and applied', 'تم التحقق والتطبيق')}
                                    </span>
                                  ) : (
                                    t('Attached to game', 'مرفق بالمباراة')
                                  )}
                                </p>
                              </div>
                            </div>

                            <div className="flex items-center gap-1 shrink-0">
                              {extractedData && (
                                <button
                                  type="button"
                                  onClick={() => setShowReviewDialog(true)}
                                  className="px-2.5 py-1.5 text-xs font-bold rounded-lg bg-[#1246DF] text-white hover:bg-[#0E38B5] transition-colors cursor-pointer"
                                >
                                  {t('Review', 'مراجعة')}
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={handleReplaceBooking}
                                title={t('Replace Booking', 'استبدال الحجز')}
                                className="p-2 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#1B253D] transition-colors cursor-pointer"
                              >
                                <RefreshCw className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={handleRemoveBooking}
                                title={t('Remove Booking', 'إزالة الحجز')}
                                className="p-2 rounded-lg text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                          </div>
                        )}

                        {extractionError && (
                          <div className="text-xs text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 p-2.5 rounded-lg flex items-start gap-2">
                            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                            <span className="flex-1">{extractionError}</span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Collapsible #2: Split cost */}
                  <div className="rounded-2xl border border-slate-200 dark:border-[#22304E] bg-slate-50/70 dark:bg-[#0B1120] overflow-hidden">
                    <button
                      type="button"
                      data-testid="toggle-split-cost"
                      aria-expanded={splitCostOpen}
                      aria-controls="split-cost-panel"
                      onClick={() => setSplitCostOpen(prev => !prev)}
                      className="w-full min-h-[54px] flex items-center justify-between gap-3 px-4 py-3.5 text-start hover:bg-slate-100/70 dark:hover:bg-[#131C31]/70 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-8 h-8 rounded-lg bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E] text-[#1246DF] dark:text-[#05BCD1] flex items-center justify-center shrink-0">
                          <DollarSign className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-bold text-slate-900 dark:text-white">
                              {t('Split cost', 'تقاسم التكلفة')}
                            </span>
                            <span className="text-[11px] font-medium text-slate-400 dark:text-slate-500">
                              {t('Optional', 'اختياري')}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                            {costSharingEnabled
                              ? t(
                                  `${pricePerPlayer.toFixed(3)} KWD / player`,
                                  `${pricePerPlayer.toFixed(3)} د.ك / لاعب`
                                )
                              : t('Off — free to join', 'معطل — مجاني للانضمام')}
                          </p>
                        </div>
                      </div>
                      <ChevronDown
                        className={`w-4 h-4 text-slate-400 shrink-0 transition-transform duration-200 ${
                          splitCostOpen ? 'rotate-180' : 'rotate-0'
                        }`}
                      />
                    </button>

                    {splitCostOpen && (
                      <div
                        id="split-cost-panel"
                        data-testid="split-cost-panel"
                        className="px-4 pb-4 pt-3.5 border-t border-slate-200/80 dark:border-[#22304E] space-y-4"
                      >
                        <div className="flex items-center justify-between gap-3">
                          <div className="space-y-0.5">
                            <span className="text-xs font-bold text-slate-900 dark:text-white block">
                              {t('Split the cost with players', 'تقاسم التكلفة مع اللاعبين')}
                            </span>
                            <p className="text-[11px] text-slate-500 dark:text-slate-400">
                              {t(
                                'Turn on to enter the total court cost and payment methods.',
                                'فعّل الخيار لإدخال إجمالي تكلفة الملعب وطرق الدفع.'
                              )}
                            </p>
                          </div>
                          <label className="relative inline-flex items-center cursor-pointer select-none shrink-0">
                            <input
                              type="checkbox"
                              checked={costSharingEnabled}
                              onChange={(e) => {
                                setCostSharingEnabled(e.target.checked);
                                if (!e.target.checked) {
                                  clearFieldError('totalCourtCostKWD');
                                  clearFieldError('costSharingMethods');
                                  clearFieldError('wamdPhoneNumber');
                                }
                              }}
                              className="sr-only peer"
                              aria-label="Split the cost with players"
                            />
                            <div className="w-11 h-6 bg-slate-300 dark:bg-slate-700 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full rtl:peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] rtl:after:left-auto rtl:after:right-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-[#1246DF] dark:peer-checked:bg-[#05BCD1]" />
                          </label>
                        </div>

                        {costSharingEnabled && (
                          <div data-testid="cost-sharing-inputs" className="space-y-4 pt-3 border-t border-slate-200/80 dark:border-[#22304E]">
                            {confirmedVenueCostKWD !== undefined && (
                              <div
                                data-testid="confirmed-venue-cost-banner"
                                className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/80 flex items-center justify-between gap-2 text-xs"
                              >
                                <div className="flex items-center gap-1.5 text-emerald-800 dark:text-emerald-200 font-semibold">
                                  <ShieldCheck className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                                  <span>{t('Confirmed Venue Cost (Max Limit):', 'تكلفة الملعب المؤكدة (الحد الأقصى):')}</span>
                                </div>
                                <span className="font-bold text-emerald-900 dark:text-emerald-100 shrink-0">
                                  {confirmedVenueCostKWD.toFixed(3)} {t('KWD', 'د.ك')}
                                </span>
                              </div>
                            )}

                            <div>
                              <div className="flex items-center justify-between mb-1.5">
                                <label
                                  htmlFor="game-form-total-cost"
                                  className="text-xs font-bold text-slate-700 dark:text-slate-300"
                                >
                                  {t('Total Court Cost (KWD)', 'إجمالي تكلفة الملعب (د.ك)')}
                                </label>
                                {lockedFields.totalCourtCostKWD && !isLinkedLi3ibBooking && (
                                  <button
                                    type="button"
                                    onClick={() => setLockedFields(prev => ({ ...prev, totalCourtCostKWD: !prev.totalCourtCostKWD }))}
                                    className="text-[11px] text-[#1246DF] dark:text-[#05BCD1] hover:underline flex items-center gap-1 cursor-pointer"
                                  >
                                    <Unlock className="w-3 h-3" />
                                    <span>{t('Unlock', 'تعديل')}</span>
                                  </button>
                                )}
                              </div>
                              <input
                                id="game-form-total-cost"
                                type="number"
                                step="0.500"
                                min="0"
                                aria-invalid={Boolean(displayedErrors.totalCourtCostKWD)}
                                aria-describedby={displayedErrors.totalCourtCostKWD ? 'game-form-error-totalCourtCostKWD' : undefined}
                                disabled={isLinkedLi3ibBooking || Boolean(lockedFields.totalCourtCostKWD)}
                                value={totalCourtCostKWD}
                                placeholder="0.000"
                                onChange={(e) => {
                                  const raw = e.target.value;
                                  clearFieldError('totalCourtCostKWD');
                                  if (raw === '') {
                                    setTotalCourtCostKWD('');
                                  } else {
                                    const parsed = parseFloat(raw);
                                    setTotalCourtCostKWD(Number.isNaN(parsed) ? '' : parsed);
                                  }
                                }}
                                className={`w-full min-h-[44px] rounded-xl px-3.5 py-2 text-sm font-bold focus:outline-none ${
                                  isLinkedLi3ibBooking || lockedFields.totalCourtCostKWD
                                    ? 'bg-slate-100 dark:bg-[#1B253D] border border-slate-200 dark:border-[#22304E] text-slate-500 cursor-not-allowed'
                                    : displayedErrors.totalCourtCostKWD
                                      ? 'bg-white dark:bg-[#131C31] border border-rose-400 dark:border-rose-600 text-slate-900 dark:text-white'
                                      : 'bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E] text-slate-900 dark:text-white focus:border-[#1246DF] dark:focus:border-[#05BCD1]'
                                }`}
                              />
                              {displayedErrors.totalCourtCostKWD && (
                                <p
                                  id="game-form-error-totalCourtCostKWD"
                                  role="alert"
                                  className="mt-1.5 text-xs font-semibold text-rose-600 dark:text-rose-400 flex items-center gap-1"
                                >
                                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                  <span>{displayedErrors.totalCourtCostKWD}</span>
                                </p>
                              )}
                            </div>

                            <div className="space-y-2">
                              <span className="block text-xs font-bold text-slate-700 dark:text-slate-300">
                                {t('Payment Methods', 'طرق الدفع')}
                              </span>
                              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                {[
                                  {
                                    key: 'cash' as CostSharingMethod,
                                    labelEn: 'Cash',
                                    labelAr: 'نقداً',
                                    descEn: 'Pay host in cash at the court.',
                                    descAr: 'دفع نقدي للمنظم في الملعب.'
                                  },
                                  {
                                    key: 'wamd' as CostSharingMethod,
                                    labelEn: 'WAMD',
                                    labelAr: 'ومض',
                                    descEn: 'Instant WAMD transfer.',
                                    descAr: 'تحويل فوري عبر ومض.'
                                  },
                                  {
                                    key: 'request_link' as CostSharingMethod,
                                    labelEn: 'Request Link',
                                    labelAr: 'طلب رابط',
                                    descEn: 'Request payment link from host.',
                                    descAr: 'طلب رابط دفع من المنظم.'
                                  }
                                ].map((method) => {
                                  const isSelected = selectedCostSharingMethods.includes(method.key);
                                  return (
                                    <button
                                      key={method.key}
                                      type="button"
                                      onClick={() => toggleCostSharingMethod(method.key)}
                                      className={`p-3 rounded-xl border text-start transition-colors cursor-pointer ${
                                        isSelected
                                          ? 'bg-[#1246DF]/[0.06] dark:bg-[#05BCD1]/10 border-[#1246DF] dark:border-[#05BCD1] text-slate-900 dark:text-white'
                                          : 'bg-white dark:bg-[#131C31] border-slate-200 dark:border-[#22304E] text-slate-700 dark:text-slate-300 hover:border-slate-300 dark:hover:border-slate-600'
                                      }`}
                                    >
                                      <div className="flex items-center justify-between mb-1">
                                        <span className="font-bold text-xs">
                                          {t(method.labelEn, method.labelAr)}
                                        </span>
                                        <input
                                          type="checkbox"
                                          readOnly
                                          checked={isSelected}
                                          aria-label={method.labelEn}
                                          className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 text-[#1246DF] pointer-events-none"
                                        />
                                      </div>
                                      <p className="text-[10px] text-slate-500 dark:text-slate-400 leading-snug">
                                        {t(method.descEn, method.descAr)}
                                      </p>
                                    </button>
                                  );
                                })}
                              </div>
                              {(selectedCostSharingMethods.length === 0 || displayedErrors.costSharingMethods) && (
                                <p
                                  id="game-form-error-costSharingMethods"
                                  role="alert"
                                  className="text-xs text-rose-600 dark:text-rose-400 font-semibold flex items-center gap-1"
                                >
                                  <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                                  <span>
                                    {displayedErrors.costSharingMethods ||
                                      t('Please select at least one method.', 'يرجى اختيار طريقة دفع واحدة على الأقل.')}
                                  </span>
                                </p>
                              )}
                            </div>

                            {selectedCostSharingMethods.includes('wamd') && (
                              <div className="p-3 bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E] rounded-xl space-y-1.5">
                                <div className="flex items-center justify-between">
                                  <label
                                    htmlFor="game-form-wamd-phone"
                                    className="text-xs font-bold text-slate-800 dark:text-slate-200"
                                  >
                                    {t('WAMD Phone Number', 'رقم هاتف ومض')} <span className="text-rose-500">*</span>
                                  </label>
                                  <span className="text-[10px] text-slate-500 dark:text-slate-400">
                                    {t('Kuwait mobile (8 digits)', 'رقم كويتي (8 أرقام)')}
                                  </span>
                                </div>
                                <input
                                  id="game-form-wamd-phone"
                                  type="tel"
                                  aria-invalid={Boolean(displayedErrors.wamdPhoneNumber)}
                                  aria-describedby={displayedErrors.wamdPhoneNumber ? 'game-form-error-wamdPhoneNumber' : undefined}
                                  value={wamdPhoneNumber}
                                  onChange={(e) => {
                                    setWamdPhoneNumber(e.target.value);
                                    clearFieldError('wamdPhoneNumber');
                                  }}
                                  placeholder={t('+965 XXXXXXXX or 8-digit mobile', '+965 XXXXXXXX أو رقم من 8 أرقام')}
                                  className={`w-full min-h-[42px] bg-slate-50 dark:bg-[#0B1120] border rounded-xl px-3 py-2 text-xs font-bold text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none ${
                                    displayedErrors.wamdPhoneNumber
                                      ? 'border-rose-400 dark:border-rose-600'
                                      : 'border-slate-200 dark:border-[#22304E] focus:border-[#1246DF] dark:focus:border-[#05BCD1]'
                                  }`}
                                />
                                {displayedErrors.wamdPhoneNumber && (
                                  <p
                                    id="game-form-error-wamdPhoneNumber"
                                    role="alert"
                                    className="text-xs font-semibold text-rose-600 dark:text-rose-400 flex items-center gap-1"
                                  >
                                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                    <span>{displayedErrors.wamdPhoneNumber}</span>
                                  </p>
                                )}
                              </div>
                            )}

                            <div className="bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E] rounded-xl p-3 flex items-center justify-between gap-2">
                              <div>
                                <span className="text-[10px] uppercase font-bold text-[#1246DF] dark:text-[#05BCD1] block">
                                  {t('Estimated Share per Player', 'الحصة التقديرية لكل لاعب')}
                                </span>
                                <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                                  {numericMaxPlayers > 0
                                    ? `${safeTotalCost.toFixed(3)} ${t('KWD', 'د.ك')} ÷ ${numericMaxPlayers} ${t('players', 'لاعبين')}`
                                    : t('Set players to calculate share', 'حدد عدد اللاعبين لحساب الحصة')}
                                </span>
                              </div>
                              <div className="flex items-baseline gap-1 shrink-0">
                                <span
                                  data-testid="estimated-share-value"
                                  className="text-lg font-bold text-slate-900 dark:text-white tabular-nums"
                                >
                                  {pricePerPlayer.toFixed(3)}
                                </span>
                                <span className="text-xs font-bold text-[#1246DF] dark:text-[#05BCD1]">
                                  {t('KWD', 'د.ك')}
                                </span>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* ==========================================================
                    INTEGRATED GAME SUMMARY (Directly on Page 4)
                   ========================================================== */}
                <div
                  data-testid="create-game-summary"
                  className="rounded-2xl border border-slate-200 dark:border-[#22304E] bg-slate-50 dark:bg-[#0B1120] p-4 space-y-3"
                >
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                      {t('Game Summary', 'ملخص المباراة')}
                    </h4>
                    <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      {t('Review before creating', 'مراجعة قبل النشر')}
                    </span>
                  </div>

                  <dl className="divide-y divide-slate-200/80 dark:divide-[#22304E] text-xs">
                    {/* Game basics */}
                    <div className="py-2 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <dt className="text-[11px] text-slate-500 dark:text-slate-400">
                          {t('Game', 'المباراة')}
                        </dt>
                        <dd className="font-bold text-slate-900 dark:text-white truncate mt-0.5">
                          {activeSportMeta ? t(activeSportMeta.labelEn, activeSportMeta.labelAr) : sport}
                          {' · '}
                          {title.trim() || t('Untitled', 'بدون اسم')}
                        </dd>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleJumpToStep(1)}
                        className="text-[11px] font-semibold text-[#1246DF] dark:text-[#05BCD1] hover:underline flex items-center gap-1 shrink-0 cursor-pointer"
                      >
                        <Pencil className="w-3 h-3" />
                        <span>{t('Edit', 'تعديل')}</span>
                      </button>
                    </div>

                    {/* Date & Time */}
                    <div className="py-2 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <dt className="text-[11px] text-slate-500 dark:text-slate-400">
                          {t('Date & Time', 'التاريخ والوقت')}
                        </dt>
                        <dd className="font-semibold text-slate-900 dark:text-white mt-0.5">
                          {formatReadableDate(date, effectiveLanguage)}
                          {' · '}
                          {startTime && endTime
                            ? formatTimeRange12Hour(startTime, endTime, language)
                            : `${startTime ? formatTime12Hour(startTime, language) : '—'} – ${endTime ? formatTime12Hour(endTime, language) : '—'}`}
                        </dd>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleJumpToStep(2)}
                        className="text-[11px] font-semibold text-[#1246DF] dark:text-[#05BCD1] hover:underline flex items-center gap-1 shrink-0 cursor-pointer"
                      >
                        <Pencil className="w-3 h-3" />
                        <span>{t('Edit', 'تعديل')}</span>
                      </button>
                    </div>

                    {/* Location */}
                    <div className="py-2 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <dt className="text-[11px] text-slate-500 dark:text-slate-400">
                          {t('Location', 'الموقع')}
                        </dt>
                        <dd className="font-semibold text-slate-900 dark:text-white truncate mt-0.5">
                          {courtName.trim() || t('Not set', 'غير محدد')}
                          {resolvedSummaryArea
                            ? ` · ${getKuwaitAreaLabel(resolvedSummaryArea as any, language)}`
                            : ''}
                          {isIndoor !== null
                            ? ` · ${isIndoor ? t('Indoor', 'داخلي') : t('Outdoor', 'خارجي')}`
                            : ''}
                        </dd>
                        {address.trim() && (
                          <dd className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                            {address.trim()}
                          </dd>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => handleJumpToStep(3)}
                        className="text-[11px] font-semibold text-[#1246DF] dark:text-[#05BCD1] hover:underline flex items-center gap-1 shrink-0 cursor-pointer"
                      >
                        <Pencil className="w-3 h-3" />
                        <span>{t('Edit', 'تعديل')}</span>
                      </button>
                    </div>

                    {/* Players, Preferences & Extras */}
                    <div className="pt-2 flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <dt className="text-[11px] text-slate-500 dark:text-slate-400">
                          {t('Players & Cost', 'اللاعبون والتكلفة')}
                        </dt>
                        <dd className="font-semibold text-slate-900 dark:text-white mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                          <span>
                            {hasValidMaxPlayers
                              ? `${numericMaxPlayers} ${t('players', 'لاعبين')}`
                              : t('Players not selected', 'لم يتم تحديد العدد')}
                          </span>
                          <span className="text-slate-400">·</span>
                          <span>
                            {hasSelectedSkillLevel
                              ? skillLabel(skillLevel)
                              : t('Skill not selected', 'لم يتم اختيار المستوى')}
                          </span>
                          <span className="text-slate-400">·</span>
                          <span>{genderLabel(gender)}</span>
                          <span className="text-slate-400">·</span>
                          <span>{visibilityLabel(visibility)}</span>
                          <span className="text-slate-400">·</span>
                          <span className="text-[#1246DF] dark:text-[#05BCD1] font-bold">
                            {costSharingEnabled
                              ? `${pricePerPlayer.toFixed(3)} ${t('KWD / player', 'د.ك / لاعب')}`
                              : t('Free to join', 'مجاني')}
                          </span>
                          {hasAttachedConfirmedBooking && (
                            <>
                              <span className="text-slate-400">·</span>
                              <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                                {t('Booking attached', 'الحجز مرفق')}
                              </span>
                            </>
                          )}
                        </dd>
                      </div>
                    </div>
                  </dl>
                </div>
              </div>
            )}

            {/* Inline Error Banner */}
            {errorMessage && (
              <div
                role="alert"
                data-testid="create-game-error-banner"
                className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-xs flex items-center justify-between gap-2.5"
              >
                <div className="flex items-start gap-2 min-w-0">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
                  <span className="leading-relaxed font-medium">{errorMessage}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setErrorMessage(null)}
                  aria-label={t('Dismiss error', 'إغلاق الخطأ')}
                  className="text-rose-600 dark:text-rose-400 hover:text-rose-800 dark:hover:text-rose-200 transition-colors shrink-0 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            {/* Inline Success Banner */}
            {successMessage && (
              <div
                role="status"
                data-testid="create-game-success-banner"
                className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-xs flex items-center gap-2.5 font-semibold"
              >
                <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <span>{successMessage}</span>
              </div>
            )}
          </div>

          {/* Sticky Footer Navigation */}
          <div className="shrink-0 px-4 sm:px-6 py-3.5 border-t border-slate-200 dark:border-[#22304E] bg-white dark:bg-[#131C31]">
            <div className="flex items-center justify-between gap-3">
              {currentStep === 1 ? (
                <button
                  type="button"
                  onClick={handleCloseModal}
                  disabled={submitting}
                  className="min-h-[44px] px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-[#1B253D] dark:hover:bg-[#22304E] text-slate-700 dark:text-slate-200 font-bold text-xs sm:text-sm transition-colors cursor-pointer disabled:opacity-50"
                >
                  {t('Cancel', 'إلغاء')}
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="create-game-back-btn"
                  onClick={handleBackStep}
                  disabled={submitting || Boolean(successMessage)}
                  className="min-h-[44px] px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-[#1B253D] dark:hover:bg-[#22304E] text-slate-700 dark:text-slate-200 font-bold text-xs sm:text-sm flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <ChevronLeft className="w-4 h-4 rtl:rotate-180" />
                  <span>{t('Back', 'السابق')}</span>
                </button>
              )}

              {currentStep < 4 ? (
                <button
                  key="create-game-next-action"
                  type="button"
                  data-testid="create-game-next-btn"
                  disabled={isNextDisabled}
                  onClick={handleNextStep}
                  className={`min-h-[44px] px-6 py-2.5 rounded-xl font-bold text-xs sm:text-sm flex items-center gap-1.5 transition-colors ${
                    isNextDisabled
                      ? 'bg-slate-200 dark:bg-slate-800 text-slate-400 dark:text-slate-500 cursor-not-allowed'
                      : 'bg-[#1246DF] hover:bg-[#0E38B5] dark:bg-[#05BCD1] dark:hover:bg-[#04A6B9] text-white dark:text-slate-950 cursor-pointer shadow-xs'
                  }`}
                >
                  <span>{t('Next', 'التالي')}</span>
                  <ChevronRight className="w-4 h-4 rtl:rotate-180" />
                </button>
              ) : (
                <button
                  key="create-game-submit-action"
                  type="button"
                  data-testid="create-game-submit-btn"
                  disabled={isSubmitDisabled}
                  onClick={handleExplicitSubmit}
                  onKeyDown={(e) => {
                    if (isSubmitDisabled) e.preventDefault();
                  }}
                  className={`min-h-[44px] px-6 py-2.5 rounded-xl font-bold text-xs sm:text-sm flex items-center justify-center gap-2 transition-colors ${
                    isSubmitDisabled
                      ? 'bg-slate-200 dark:bg-slate-800 text-slate-400 dark:text-slate-500 cursor-not-allowed'
                      : 'bg-[#1246DF] hover:bg-[#0E38B5] dark:bg-[#05BCD1] dark:hover:bg-[#04A6B9] text-white dark:text-slate-950 cursor-pointer shadow-xs'
                  }`}
                >
                  {submitting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>{t('Creating...', 'جارٍ الإنشاء...')}</span>
                    </>
                  ) : successMessage ? (
                    <>
                      <Check className="w-4 h-4" />
                      <span>{isEditingGame ? t('Saved', 'تم الحفظ') : t('Created', 'تم الإنشاء')}</span>
                    </>
                  ) : isEditingGame ? (
                    <span>{t('Save Changes', 'حفظ التعديلات')}</span>
                  ) : (
                    <span>{t('Create Game', 'إنشاء المباراة')}</span>
                  )}
                </button>
              )}
            </div>

            {currentStep === 4 &&
              !isRestricted &&
              !isPrivilegeLoading &&
              !isEditingGame &&
              (firebaseUser || authStatus !== 'unauthenticated') &&
              !hostingStatus.isExempt && (
                <div className="mt-2 flex justify-end">
                  <span
                    data-testid="hosting-limit-indicator"
                    data-hosting-state={
                      effectiveDailyLimitReached
                        ? 'daily-limit-reached'
                        : effectiveCooldownActive
                          ? 'cooldown-active'
                          : 'available'
                    }
                    aria-live="polite"
                    className="text-[11px] text-slate-500 dark:text-slate-400 font-medium leading-snug text-end"
                  >
                    {effectiveDailyLimitReached
                      ? getDailyLimitReachedText(effectiveLanguage)
                      : effectiveCooldownActive
                        ? getCooldownCountdownText(effectiveCooldownRemainingMs, effectiveLanguage)
                        : getRemainingAllowanceText(
                            hostingStatus.remainingToday,
                            hostingStatus.maxDailyPosts,
                            effectiveLanguage
                          )}
                  </span>
                </div>
              )}
          </div>
        </form>
      </div>

      {/* Extraction Review Dialog */}
      {showReviewDialog && reviewFormData && (
        <div
          className="fixed inset-0 z-60 flex items-center justify-center p-3 sm:p-4 bg-slate-950/80 backdrop-blur-xs overflow-y-auto"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="relative w-full max-w-lg bg-white dark:bg-[#06135B] border border-[#B9C9E0] dark:border-[#1F3590] rounded-2xl shadow-2xl overflow-hidden flex flex-col my-auto max-h-[90vh]">
            <div className="px-5 py-3.5 border-b border-[#B9C9E0] dark:border-[#1F3590] bg-[#EEF3F9] dark:bg-[#0D1C68] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-[#3A60AA] dark:text-[#B9C9E0]" />
                <h3 className="text-sm font-bold text-[#06135B] dark:text-white">
                  {t('Review Extracted Booking Details', 'مراجعة تفاصيل الحجز المستخرجة')}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowReviewDialog(false)}
                className="p-1 rounded-lg text-slate-500 hover:text-slate-800 dark:hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-3.5 text-xs">
              <p className="text-slate-600 dark:text-[#B9C9E0]/80">
                {t(
                  'Please confirm or correct the extracted values before applying them to your game.',
                  'يرجى تأكيد أو تعديل البيانات المستخرجة قبل تطبيقها على المباراة.'
                )}
              </p>

              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                  {t('Venue / Court Name', 'اسم الملعب أو المرفق')}
                </label>
                <input
                  type="text"
                  value={reviewFormData.courtName || reviewFormData.venueName || ''}
                  onChange={(e) => setReviewFormData({ ...reviewFormData, courtName: e.target.value, venueName: e.target.value })}
                  className="w-full bg-slate-50 dark:bg-[#0B1120] border border-[#B9C9E0] dark:border-[#1F3590] rounded-lg px-3 py-2 text-slate-900 dark:text-white focus:outline-none"
                />
              </div>

              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                  {t('Sport', 'الرياضة')}
                </label>
                <select
                  value={reviewFormData.sport || ''}
                  onChange={(e) => setReviewFormData({ ...reviewFormData, sport: (e.target.value || null) as SportType | null })}
                  className="w-full bg-slate-50 dark:bg-[#0B1120] border border-[#B9C9E0] dark:border-[#1F3590] rounded-lg px-3 py-2 text-slate-900 dark:text-white focus:outline-none"
                >
                  <option value="">{t('Select sport', 'اختر الرياضة')}</option>
                  {SPORT_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>{t(opt.labelEn, opt.labelAr)}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                  {t('Booking Date', 'تاريخ الحجز')}
                </label>
                <input
                  type="date"
                  value={reviewFormData.date || ''}
                  onChange={(e) => setReviewFormData({ ...reviewFormData, date: e.target.value })}
                  className="w-full bg-slate-50 dark:bg-[#0B1120] border border-[#B9C9E0] dark:border-[#1F3590] rounded-lg px-3 py-2 text-slate-900 dark:text-white focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {t('Start Time', 'وقت البداية')}
                  </label>
                  <input
                    type="time"
                    value={reviewFormData.startTime || ''}
                    onChange={(e) => setReviewFormData({ ...reviewFormData, startTime: e.target.value })}
                    className="w-full bg-slate-50 dark:bg-[#0B1120] border border-[#B9C9E0] dark:border-[#1F3590] rounded-lg px-3 py-2 text-slate-900 dark:text-white focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {t('End Time', 'وقت النهاية')}
                  </label>
                  <input
                    type="time"
                    value={reviewFormData.endTime || ''}
                    onChange={(e) => setReviewFormData({ ...reviewFormData, endTime: e.target.value })}
                    className="w-full bg-slate-50 dark:bg-[#0B1120] border border-[#B9C9E0] dark:border-[#1F3590] rounded-lg px-3 py-2 text-slate-900 dark:text-white focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {t('Area', 'المنطقة')}
                  </label>
                  <input
                    type="text"
                    value={reviewFormData.area || ''}
                    onChange={(e) => setReviewFormData({ ...reviewFormData, area: e.target.value })}
                    placeholder="e.g. Mishref"
                    className="w-full bg-slate-50 dark:bg-[#0B1120] border border-[#B9C9E0] dark:border-[#1F3590] rounded-lg px-3 py-2 text-slate-900 dark:text-white focus:outline-none"
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block font-bold text-slate-700 dark:text-slate-300">
                      {t('Court Cost (KWD)', 'التكلفة (د.ك)')}
                    </label>
                    {serverVerifiedBookingCostKWD !== undefined && (
                      <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                        {t('Verified:', 'مؤكد:')} {serverVerifiedBookingCostKWD.toFixed(3)}
                      </span>
                    )}
                  </div>
                  <input
                    type="number"
                    step="0.500"
                    min="0"
                    value={reviewFormData.totalPriceKWD ?? ''}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setReviewFormData({
                        ...reviewFormData,
                        totalPriceKWD: raw === '' ? null : Number.isNaN(parseFloat(raw)) ? null : parseFloat(raw)
                      });
                    }}
                    placeholder="0.000"
                    className="w-full bg-slate-50 dark:bg-[#0B1120] border border-[#B9C9E0] dark:border-[#1F3590] rounded-lg px-3 py-2 text-slate-900 dark:text-white focus:outline-none"
                  />
                </div>
              </div>
            </div>

            <div className="px-5 py-3 border-t border-[#B9C9E0] dark:border-[#1F3590] bg-[#EEF3F9] dark:bg-[#0D1C68] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowReviewDialog(false)}
                className="px-3.5 py-1.5 rounded-lg bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E] text-slate-700 dark:text-slate-200 text-xs font-semibold hover:bg-slate-50 transition-colors cursor-pointer"
              >
                {t('Cancel', 'إلغاء')}
              </button>
              <button
                type="button"
                onClick={handleApplyReviewedBooking}
                className="px-4 py-1.5 rounded-lg bg-[#1246DF] hover:bg-[#0E38B5] text-white text-xs font-bold transition-colors cursor-pointer flex items-center gap-1.5 shadow-xs"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{t('Apply to Game', 'تطبيق على المباراة')}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manual Time Selection Dialog for Start Time */}
      <ManualTimePickerModal
        isOpen={!isDateTimeLocked && activeTimePicker === 'start'}
        onClose={() => setActiveTimePicker(null)}
        value={startTime}
        onChange={handleStartTimeChange}
        title={t('Select Start Time', 'تحديد وقت البداية')}
        language={language}
        t={t}
      />

      {/* Manual Time Selection Dialog for End Time */}
      <ManualTimePickerModal
        isOpen={!isDateTimeLocked && activeTimePicker === 'end'}
        onClose={() => setActiveTimePicker(null)}
        value={endTime}
        onChange={handleEndTimeChange}
        title={t('Select End Time', 'تحديد وقت النهاية')}
        language={language}
        t={t}
      />

      {/* Upload Your Booking Info Modal */}
      {showUploadInfoModal && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center p-3 sm:p-4 bg-slate-950/70 backdrop-blur-xs"
          onClick={() => setShowUploadInfoModal(false)}
        >
          <div
            className="relative w-full max-w-md bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E] rounded-2xl overflow-hidden shadow-2xl flex flex-col max-h-[90dvh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200 dark:border-[#22304E] bg-slate-50 dark:bg-[#0B1120]">
              <div className="flex items-center gap-2">
                <Info className="w-4 h-4 text-[#1246DF] dark:text-[#05BCD1]" />
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  {t('How Booking Upload Works', 'كيف يعمل رفع تأكيد الحجز')}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowUploadInfoModal(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-[#1B253D] transition-colors cursor-pointer"
                aria-label={t('Close', 'إغلاق')}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 sm:p-5 overflow-y-auto space-y-4 text-xs">
              <div className="space-y-2.5">
                {[
                  {
                    n: 1,
                    titleEn: 'Upload',
                    titleAr: 'ارفع الحجز',
                    descEn: 'Select a screenshot, image, or PDF of your court booking confirmation from Li3ib, Playtomic, or any venue.',
                    descAr: 'ارفع لقطة شاشة أو صورة أو ملف PDF لتأكيد حجزك من Li3ib أو Playtomic أو أي ملعب.'
                  },
                  {
                    n: 2,
                    titleEn: 'Review',
                    titleAr: 'راجع التفاصيل',
                    descEn: 'La3ib automatically reads the booking details including venue, date, time, and cost.',
                    descAr: 'يستخرج لعيب تلقائياً تفاصيل الحجز بما فيها اسم المرفق، التاريخ، الوقت، والتكلفة.'
                  },
                  {
                    n: 3,
                    titleEn: 'Create',
                    titleAr: 'انشر مباراتك',
                    descEn: 'Confirm the details and publish your game so players can join with confidence.',
                    descAr: 'تحقق من البيانات ثم انشر مباراتك لينضم اللاعبون بثقة.'
                  }
                ].map((step) => (
                  <div
                    key={step.n}
                    className="flex items-start gap-3 p-2.5 rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-[#22304E]"
                  >
                    <div className="w-6 h-6 rounded-full bg-[#1246DF] dark:bg-[#05BCD1] text-white dark:text-slate-950 flex items-center justify-center font-bold text-xs shrink-0 mt-0.5">
                      {step.n}
                    </div>
                    <div>
                      <h4 className="font-bold text-slate-900 dark:text-white text-xs">
                        {t(step.titleEn, step.titleAr)}
                      </h4>
                      <p className="text-slate-600 dark:text-slate-400 mt-0.5 leading-relaxed">
                        {t(step.descEn, step.descAr)}
                      </p>
                    </div>
                  </div>
                ))}
              </div>

              <div className="space-y-1.5 pt-1">
                <div className="rounded-xl overflow-hidden border border-slate-200 dark:border-[#22304E] bg-slate-100 dark:bg-[#0B1120] flex items-center justify-center p-2">
                  <img
                    src="/assets/aistudio/Confirmed_Booking_App_Screen_df7a9ec3.png"
                    alt="Example Booking Confirmation"
                    className="w-full max-h-64 object-contain rounded-lg"
                  />
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 text-center font-medium">
                  {t('Example of a booking confirmation you can upload.', 'مثال على تأكيد الحجز الذي يمكنك رفعه.')}
                </p>
              </div>
            </div>

            <div className="px-4 py-3 border-t border-slate-200 dark:border-[#22304E] bg-slate-50 dark:bg-[#0B1120] flex justify-end">
              <button
                type="button"
                onClick={() => setShowUploadInfoModal(false)}
                className="px-4 py-2 rounded-xl bg-[#1246DF] hover:bg-[#0E38B5] text-white text-xs font-bold transition-colors cursor-pointer"
              >
                {t('Got It', 'فهمت')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
