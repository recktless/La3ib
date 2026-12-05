import type { BadgeCategory, BadgeDefinition } from '../types';

export const BUG_TESTER_BADGE_ID = 'bug_tester';
export const BUG_TESTER_ICON_PATH = '/assets/aistudio/Verified_Bug_Shield_Badge_839778cf.png';

/**
 * Extensible official badge catalog for La3ib.
 * Additional official badges can be registered here without rebuilding
 * admin award workflows, Firestore storage, or profile display components.
 */
export const OFFICIAL_BADGES: Record<string, BadgeDefinition> = {
  [BUG_TESTER_BADGE_ID]: {
    id: BUG_TESTER_BADGE_ID,
    name: 'Bug Tester',
    nameAr: 'مختبر الأخطاء',
    description:
      'Awarded to users who report genuine, reproducible bugs that help improve La3ib.',
    descriptionAr:
      'تُمنح للمستخدمين الذين يبلّغون عن أخطاء حقيقية وقابلة للتكرار تساعد في تحسين لعيب.',
    iconUrl: BUG_TESTER_ICON_PATH,
    category: 'testing',
    categoryLabel: 'Testing & QA',
    categoryLabelAr: 'الاختبار والجودة',
    awardCriteria:
      'Manual admin award only after reviewing a user bug report and confirming it is genuine and reproducible.',
    awardCriteriaAr:
      'تُمنح يدوياً من المسؤول فقط بعد مراجعة بلاغ الخطأ والتأكد من أنه حقيقي وقابل للتكرار.',
    manualOnly: true
  }
};

export function getAllBadgeDefinitions(): BadgeDefinition[] {
  return Object.values(OFFICIAL_BADGES);
}

export function getBadgeDefinition(badgeId: string | null | undefined): BadgeDefinition | null {
  if (!badgeId || typeof badgeId !== 'string') return null;
  const normalized = badgeId.trim();
  return OFFICIAL_BADGES[normalized] || null;
}

export function isValidBadgeId(badgeId: string | null | undefined): boolean {
  if (!badgeId || typeof badgeId !== 'string') return false;
  return /^[a-zA-Z0-9_-]{2,64}$/.test(badgeId.trim()) && Boolean(getBadgeDefinition(badgeId));
}

export function getBadgeCategoryLabel(
  category: BadgeCategory | string,
  lang: 'en' | 'ar'
): string {
  switch (category) {
    case 'testing':
      return lang === 'ar' ? 'الاختبار والجودة' : 'Testing & QA';
    case 'community':
      return lang === 'ar' ? 'مساهمة المجتمع' : 'Community';
    case 'fair_play':
      return lang === 'ar' ? 'اللعب النظيف' : 'Fair Play';
    case 'organizer':
      return lang === 'ar' ? 'تنظيم المباريات' : 'Organizer';
    case 'milestone':
      return lang === 'ar' ? 'إنجاز' : 'Milestone';
    default:
      return category;
  }
}

export function sanitizeBadgeReason(reason?: string | null): string | undefined {
  if (!reason || typeof reason !== 'string') return undefined;
  const trimmed = reason.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, 300);
}
