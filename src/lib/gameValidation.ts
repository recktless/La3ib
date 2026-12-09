import {
  CostSharingMethod,
  isValidKuwaitMobile,
  KuwaitArea,
  SkillLevel,
  SportType
} from '../types';
import { isLocationInKuwait } from './kuwaitGeo';
import { coordinatesToLatLng } from './location';

export const KUWAIT_AREAS: readonly KuwaitArea[] = [
  'Kuwait City',
  'Salmiya',
  'Shuwaikh',
  'Hawalli',
  'Mishref',
  'Yarmouk',
  'Jabriya',
  'Sabhan',
  'Mahboula',
  'Abu Hasaniya',
  'Jahra',
  'Ardhiya'
] as const;

export const SUPPORTED_SPORTS: readonly SportType[] = [
  'Football',
  'Padel',
  'Basketball',
  'Volleyball',
  'Tennis',
  'Badminton',
  'Other'
] as const;

export const SUPPORTED_SKILL_LEVELS: readonly SkillLevel[] = [
  'Beginner',
  'Casual',
  'Intermediate',
  'Advanced',
  'Competitive',
  'Any level'
] as const;

export type GameFormValidationField =
  | 'title'
  | 'sport'
  | 'skillLevel'
  | 'date'
  | 'startTime'
  | 'endTime'
  | 'durationMinutes'
  | 'courtName'
  | 'area'
  | 'mapLocation'
  | 'maxPlayers'
  | 'totalCourtCostKWD'
  | 'costSharingMethods'
  | 'wamdPhoneNumber';

export type GameFieldErrors = Partial<Record<GameFormValidationField, string>>;

/**
 * Parses a "HH:MM" 24-hour time string into total minutes since midnight.
 * Returns null if the string is empty or malformed.
 */
export function parseTimeToMinutes(timeStr?: string | null): number | null {
  if (!timeStr || typeof timeStr !== 'string') return null;
  const trimmed = timeStr.trim();
  const match = trimmed.match(/^(\d{1,2}):([0-5]\d)$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || hours < 0 || hours > 23) return null;
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

const MAX_OVERNIGHT_SPAN_MINUTES = 8 * 60; // Up to 8 hours overnight
const MAX_OVERNIGHT_END_MINUTES = 6 * 60; // Overnight games must finish by 06:00 AM next day

/**
 * Returns true if the start/end pair represents a valid overnight game continuing past midnight
 * (e.g. 23:00 -> 01:00 or 22:30 -> 00:30), while rejecting accidental earlier same-day entries
 * like 20:00 -> 18:00 or 14:00 -> 12:00.
 */
export function isOvernightTimeRange(
  startTime?: string | null,
  endTime?: string | null
): boolean {
  const startMin = parseTimeToMinutes(startTime);
  const endMin = parseTimeToMinutes(endTime);
  if (startMin === null || endMin === null) return false;
  if (endMin >= startMin) return false;
  const spanMinutes = endMin + 24 * 60 - startMin;
  return (
    endMin <= MAX_OVERNIGHT_END_MINUTES &&
    spanMinutes > 0 &&
    spanMinutes <= MAX_OVERNIGHT_SPAN_MINUTES
  );
}

/**
 * Returns true if both times are valid HH:MM strings and endTime is after startTime
 * (either later on the same day or a valid overnight time continuing past midnight).
 */
export function isEndTimeAfterStartTime(
  startTime?: string | null,
  endTime?: string | null
): boolean {
  const startMin = parseTimeToMinutes(startTime);
  const endMin = parseTimeToMinutes(endTime);
  if (startMin === null || endMin === null) return false;
  if (endMin > startMin) return true;
  return isOvernightTimeRange(startTime, endTime);
}

/**
 * Checks whether a calendar date string ("YYYY-MM-DD") represents a valid date.
 */
export function isValidCalendarDate(dateStr?: string | null): boolean {
  if (!dateStr || typeof dateStr !== 'string') return false;
  const trimmed = dateStr.trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Checks whether an object contains explicit map coordinates (either WGS84 lat/lng or legacy {x, y}).
 */
export function hasExplicitLocationCoordinates(input?: {
  latitude?: number | null;
  longitude?: number | null;
  coordinates?: { x?: number | null; y?: number | null } | null;
} | null): boolean {
  if (!input) return false;
  const hasLatLng =
    typeof input.latitude === 'number' &&
    Number.isFinite(input.latitude) &&
    typeof input.longitude === 'number' &&
    Number.isFinite(input.longitude);
  const hasXY = Boolean(
    input.coordinates &&
      typeof input.coordinates.x === 'number' &&
      Number.isFinite(input.coordinates.x) &&
      typeof input.coordinates.y === 'number' &&
      Number.isFinite(input.coordinates.y)
  );
  return hasLatLng || hasXY;
}

/**
 * Extracts numeric WGS84 latitude/longitude from explicit input (never falls back to a fake default).
 */
export function extractExplicitLatLng(input?: {
  latitude?: number | null;
  longitude?: number | null;
  coordinates?: { x?: number | null; y?: number | null } | null;
} | null): { latitude: number; longitude: number } | null {
  if (!input) return null;
  if (
    typeof input.latitude === 'number' &&
    Number.isFinite(input.latitude) &&
    typeof input.longitude === 'number' &&
    Number.isFinite(input.longitude)
  ) {
    return { latitude: input.latitude, longitude: input.longitude };
  }
  if (
    input.coordinates &&
    typeof input.coordinates.x === 'number' &&
    Number.isFinite(input.coordinates.x) &&
    typeof input.coordinates.y === 'number' &&
    Number.isFinite(input.coordinates.y)
  ) {
    return coordinatesToLatLng({ x: input.coordinates.x, y: input.coordinates.y });
  }
  return null;
}

/**
 * Checks whether explicit coordinates are present and lie strictly within Kuwait territory.
 */
export function hasValidKuwaitLocation(input?: {
  latitude?: number | null;
  longitude?: number | null;
  coordinates?: { x?: number | null; y?: number | null } | null;
} | null): boolean {
  const latLng = extractExplicitLatLng(input);
  if (!latLng) return false;
  return isLocationInKuwait(latLng.latitude, latLng.longitude);
}

/**
 * Calculates each player's share in KWD floored to 3 decimal places (1 fils precision).
 * Guarantees that `flooredShare * maxPlayers <= totalCostKWD` so collected player
 * shares never exceed the total or confirmed venue cost.
 */
export function calculateFlooredPerPlayerShareKWD(
  totalCostKWD: number | string | null | undefined,
  maxPlayers: number | string | null | undefined
): number {
  const numericCost = typeof totalCostKWD === 'string' ? parseFloat(totalCostKWD) : Number(totalCostKWD);
  const numericPlayers = typeof maxPlayers === 'string' ? parseInt(maxPlayers, 10) : Number(maxPlayers);

  if (
    !Number.isFinite(numericCost) ||
    numericCost <= 0 ||
    !Number.isFinite(numericPlayers) ||
    numericPlayers <= 0
  ) {
    return 0;
  }

  const playersCount = Math.floor(numericPlayers);
  if (playersCount <= 0) return 0;

  // Convert to integer fils without rounding up above totalCostKWD
  const totalFils = Math.floor(numericCost * 1000 + 1e-9);
  if (totalFils <= 0) return 0;

  const flooredFils = Math.floor(totalFils / playersCount);
  return Number((flooredFils / 1000).toFixed(3));
}

export interface ValidateCostSharingInput {
  enabled: boolean;
  totalCourtCostKWD?: number | string | null;
  confirmedVenueCostKWD?: number | null;
  pricePerPlayerKWD?: number | null;
  maxPlayers?: number | string | null;
  methods?: CostSharingMethod[];
  wamdPhoneNumber?: string | null;
}

export function validateCostSharing(
  input: ValidateCostSharingInput,
  language: 'en' | 'ar' = 'en'
): { valid: boolean; errors: GameFieldErrors } {
  const errors: GameFieldErrors = {};
  const msg = (en: string, ar: string) => (language === 'ar' ? ar : en);

  const rawCost = input.totalCourtCostKWD;
  const hasRawCost = rawCost !== '' && rawCost !== null && rawCost !== undefined;
  const numericCost = hasRawCost ? Number(rawCost) : 0;

  if (hasRawCost && (!Number.isFinite(numericCost) || numericCost < 0)) {
    errors.totalCourtCostKWD = msg(
      'Total court cost must be 0 or greater.',
      'يجب أن تكون تكلفة الملعب 0 أو أكثر.'
    );
  }

  if (!input.enabled) {
    return { valid: Object.keys(errors).length === 0, errors };
  }

  if (!hasRawCost || !Number.isFinite(numericCost)) {
    errors.totalCourtCostKWD = msg(
      'Please enter the total court cost in KWD.',
      'يرجى إدخال إجمالي تكلفة الملعب بالدينار الكويتي.'
    );
  } else if (numericCost < 0) {
    errors.totalCourtCostKWD = msg(
      'Total court cost cannot be negative.',
      'لا يمكن أن تكون تكلفة الملعب سالبة.'
    );
  } else if (
    typeof input.confirmedVenueCostKWD === 'number' &&
    Number.isFinite(input.confirmedVenueCostKWD) &&
    input.confirmedVenueCostKWD >= 0
  ) {
    const confirmedCost = Number(input.confirmedVenueCostKWD);
    if (numericCost > confirmedCost + 1e-6) {
      errors.totalCourtCostKWD = msg(
        `Cost-sharing total (${numericCost.toFixed(3)} KWD) cannot exceed the confirmed venue cost (${confirmedCost.toFixed(3)} KWD).`,
        `إجمالي تقاسم التكلفة (${numericCost.toFixed(3)} د.ك) لا يمكن أن يتجاوز تكلفة الملعب المؤكدة (${confirmedCost.toFixed(3)} د.ك).`
      );
    }
  }

  if (!errors.totalCourtCostKWD && typeof input.pricePerPlayerKWD === 'number') {
    const numericPlayers = Number(input.maxPlayers);
    if (!Number.isFinite(input.pricePerPlayerKWD) || input.pricePerPlayerKWD < 0) {
      errors.totalCourtCostKWD = msg(
        'Price per player cannot be negative.',
        'لا يمكن أن تكون الحصة لكل لاعب سالبة.'
      );
    } else if (Number.isFinite(numericPlayers) && numericPlayers > 0) {
      const totalCollected = input.pricePerPlayerKWD * numericPlayers;
      if (
        typeof input.confirmedVenueCostKWD === 'number' &&
        Number.isFinite(input.confirmedVenueCostKWD) &&
        totalCollected > input.confirmedVenueCostKWD + 1e-6
      ) {
        errors.totalCourtCostKWD = msg(
          `Total player shares (${totalCollected.toFixed(3)} KWD) cannot exceed the confirmed venue cost (${input.confirmedVenueCostKWD.toFixed(3)} KWD).`,
          `مجموع حصص اللاعبين (${totalCollected.toFixed(3)} د.ك) لا يمكن أن يتجاوز تكلفة الملعب المؤكدة (${input.confirmedVenueCostKWD.toFixed(3)} د.ك).`
        );
      } else if (hasRawCost && Number.isFinite(numericCost) && totalCollected > numericCost + 1e-6) {
        errors.totalCourtCostKWD = msg(
          `Total player shares (${totalCollected.toFixed(3)} KWD) cannot exceed the total court cost (${numericCost.toFixed(3)} KWD).`,
          `مجموع حصص اللاعبين (${totalCollected.toFixed(3)} د.ك) لا يمكن أن يتجاوز إجمالي تكلفة الملعب (${numericCost.toFixed(3)} د.ك).`
        );
      }
    }
  }

  const methods = Array.isArray(input.methods) ? input.methods : [];
  if (methods.length === 0) {
    errors.costSharingMethods = msg(
      'Please select at least one cost-sharing method (Cash, WAMD, or Request Link).',
      'يرجى اختيار طريقة واحدة على الأقل لتقاسم التكلفة (نقداً، ومض، أو طلب رابط).'
    );
  }

  if (methods.includes('wamd')) {
    const phone = (input.wamdPhoneNumber || '').trim();
    if (!phone) {
      errors.wamdPhoneNumber = msg(
        'Please enter a valid Kuwait mobile number for WAMD payments.',
        'يرجى إدخال رقم هاتف كويتي صالح لمدفوعات ومض.'
      );
    } else if (!isValidKuwaitMobile(phone)) {
      errors.wamdPhoneNumber = msg(
        'Invalid Kuwait mobile number. Enter a valid 8-digit Kuwait mobile number (+965 supported).',
        'رقم الهاتف غير صالح. أدخل رقم هاتف كويتي صالح مكون من 8 أرقام (يدعم +965).'
      );
    }
  }

  return { valid: Object.keys(errors).length === 0, errors };
}

export interface ValidateGameInputParams {
  title?: string | null;
  sport?: string | null;
  skillLevel?: string | null;
  date?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  durationMinutes?: number | string | null;
  locationType?: 'specific' | 'general' | null;
  area?: string | null;
  courtName?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  coordinates?: { x?: number | null; y?: number | null } | null;
  maxPlayers?: number | string | null;
  costSharingEnabled?: boolean;
  totalCourtCostKWD?: number | string | null;
  confirmedVenueCostKWD?: number | null;
  pricePerPlayerKWD?: number | null;
  costSharingMethods?: CostSharingMethod[];
  wamdPhoneNumber?: string | null;
}

export interface ValidateGameOptions {
  language?: 'en' | 'ar';
  maxPlayersUpperLimit?: number;
  requireLatLngNumbers?: boolean;
}

/**
 * Validates all required game creation/update fields, time ordering, duration,
 * specific venue or general area location, and cost-sharing constraints consistently
 * across UI, AppContext, and Firestore layers.
 */
export function validateGameInput(
  input: ValidateGameInputParams,
  options: ValidateGameOptions = {}
): { valid: boolean; errors: GameFieldErrors; firstError?: string } {
  const language: 'en' | 'ar' = options.language === 'ar' ? 'ar' : 'en';
  const maxPlayersUpper = options.maxPlayersUpperLimit ?? 50;
  const msg = (en: string, ar: string) => (language === 'ar' ? ar : en);
  const errors: GameFieldErrors = {};

  if (!input.title || !input.title.trim()) {
    errors.title = msg('Please enter a game name.', 'يرجى إدخال اسم المباراة.');
  }

  if (!input.sport || !SUPPORTED_SPORTS.includes(input.sport as SportType)) {
    errors.sport = msg('Please select a sport.', 'يرجى اختيار نوع الرياضة.');
  }

  if (!input.skillLevel || !SUPPORTED_SKILL_LEVELS.includes(input.skillLevel as SkillLevel)) {
    errors.skillLevel = msg('Please select a skill level.', 'يرجى اختيار المستوى الرياضي.');
  }

  if (!input.date || !isValidCalendarDate(input.date)) {
    errors.date = msg('Please select a valid game date.', 'يرجى تحديد تاريخ صحيح للمباراة.');
  }

  const startMinutes = parseTimeToMinutes(input.startTime);
  if (startMinutes === null) {
    errors.startTime = msg('Please select a start time.', 'يرجى تحديد وقت البدء.');
  }

  const endMinutes = parseTimeToMinutes(input.endTime);
  if (endMinutes === null) {
    errors.endTime = msg('Please select an end time.', 'يرجى تحديد وقت الانتهاء.');
  } else if (startMinutes !== null && !isEndTimeAfterStartTime(input.startTime, input.endTime)) {
    errors.endTime = msg(
      'End time must be after start time (overnight games past midnight are supported).',
      'يجب أن يكون وقت الانتهاء بعد وقت البدء (يدعم المباريات التي تستمر بعد منتصف الليل).'
    );
  }

  if (!input.courtName || !input.courtName.trim()) {
    errors.courtName = msg(
      'Please search for and select a venue from Google Maps.',
      'يرجى البحث عن ملعب واختياره من خرائط جوجل.'
    );
  }

  const explicitLatLng = options.requireLatLngNumbers
    ? typeof input.latitude === 'number' &&
      Number.isFinite(input.latitude) &&
      typeof input.longitude === 'number' &&
      Number.isFinite(input.longitude)
      ? { latitude: input.latitude, longitude: input.longitude }
      : null
    : extractExplicitLatLng({
        latitude: input.latitude,
        longitude: input.longitude,
        coordinates: input.coordinates
      });

  if (!explicitLatLng) {
    errors.mapLocation = msg(
      'Please search for and select a venue on the Kuwait map.',
      'يرجى البحث عن ملعب وتحديد موقعه على خريطة الكويت.'
    );
  } else if (!isLocationInKuwait(explicitLatLng.latitude, explicitLatLng.longitude)) {
    errors.mapLocation = msg(
      'Selected location must be within Kuwait. Please choose a venue inside Kuwait.',
      'يجب أن يكون الموقع المختار داخل دولة الكويت. يرجى اختيار ملعب داخل الكويت.'
    );
  }

  const rawMaxPlayers = input.maxPlayers;
  const hasMaxPlayers =
    rawMaxPlayers !== '' && rawMaxPlayers !== null && rawMaxPlayers !== undefined;
  const parsedMaxPlayers = hasMaxPlayers ? Number(rawMaxPlayers) : NaN;

  if (!hasMaxPlayers || !Number.isFinite(parsedMaxPlayers)) {
    errors.maxPlayers = msg(
      'Please select the maximum number of players.',
      'يرجى تحديد العدد الأقصى للاعبين.'
    );
  } else if (!Number.isInteger(parsedMaxPlayers)) {
    errors.maxPlayers = msg(
      'Maximum players must be a whole number.',
      'يجب أن يكون العدد الأقصى للاعبين رقماً صحيحاً.'
    );
  } else if (parsedMaxPlayers < 2) {
    errors.maxPlayers = msg(
      'Maximum players must be at least 2.',
      'الحد الأدنى لعدد اللاعبين هو 2.'
    );
  } else if (parsedMaxPlayers > maxPlayersUpper) {
    errors.maxPlayers = msg(
      `Maximum players cannot exceed ${maxPlayersUpper}.`,
      `لا يمكن أن يتجاوز العدد الأقصى للاعبين ${maxPlayersUpper}.`
    );
  }

  const costValidation = validateCostSharing(
    {
      enabled: Boolean(input.costSharingEnabled),
      totalCourtCostKWD: input.totalCourtCostKWD,
      confirmedVenueCostKWD: input.confirmedVenueCostKWD,
      pricePerPlayerKWD: input.pricePerPlayerKWD,
      maxPlayers: parsedMaxPlayers,
      methods: input.costSharingMethods,
      wamdPhoneNumber: input.wamdPhoneNumber
    },
    language
  );

  Object.assign(errors, costValidation.errors);

  const errorValues = Object.values(errors).filter((v): v is string => Boolean(v));
  return {
    valid: errorValues.length === 0,
    errors,
    firstError: errorValues[0]
  };
}
