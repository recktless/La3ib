import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X, Calendar, ShieldCheck, Info } from 'lucide-react';
import type { AwardedUserBadge } from '../types';
import { getBadgeCategoryLabel, getBadgeDefinition } from '../config/badges';

interface BadgeIconProps {
  badgeId: string;
  iconUrl?: string;
  name: string;
  size?: 'xs' | 'profile' | 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
}

const SIZE_CLASSES: Record<NonNullable<BadgeIconProps['size']>, string> = {
  xs: 'w-6 h-6',      // 24px (compact profile display)
  profile: 'w-7 h-7', // 28px (standard profile display)
  sm: 'w-8 h-8',      // 32px
  md: 'w-10 h-10',    // 40px
  lg: 'w-14 h-14',    // 56px
  xl: 'w-16 h-16'     // 64px
};

function sanitizeBadgeImgSrc(url?: string): string {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (
    trimmed.startsWith('/assets/') ||
    trimmed.startsWith('https://')
  ) {
    return trimmed;
  }
  return '';
}

export const BadgeIcon: React.FC<BadgeIconProps> = ({
  badgeId,
  iconUrl,
  name,
  size = 'md',
  className = ''
}) => {
  const catalogDef = getBadgeDefinition(badgeId);
  const resolvedSrc = sanitizeBadgeImgSrc(iconUrl || catalogDef?.iconUrl);
  const sizeClass = SIZE_CLASSES[size];

  if (!resolvedSrc) {
    return null;
  }

  return (
    <img
      src={resolvedSrc}
      alt={name}
      className={`${sizeClass} object-contain shrink-0 select-none ${className}`}
      loading="lazy"
    />
  );
};

interface ProfileBadgesRowProps {
  badges: AwardedUserBadge[];
  language: 'en' | 'ar';
  t: (en: string, ar: string) => string;
  compact?: boolean;
  className?: string;
}

export const ProfileBadgesRow: React.FC<ProfileBadgesRowProps> = ({
  badges,
  language,
  t,
  compact = false,
  className = ''
}) => {
  const [selectedBadge, setSelectedBadge] = useState<AwardedUserBadge | null>(null);

  useEffect(() => {
    if (!selectedBadge) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setSelectedBadge(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [selectedBadge]);

  if (!badges || badges.length === 0) return null;

  const renderBadgeDetailsModal = () => {
    if (!selectedBadge) return null;
    const catalogDef = getBadgeDefinition(selectedBadge.badgeId);
    const displayName =
      language === 'ar'
        ? selectedBadge.nameAr || catalogDef?.nameAr || selectedBadge.name
        : selectedBadge.name || catalogDef?.name || selectedBadge.badgeId;
    const displayDescription =
      language === 'ar'
        ? selectedBadge.descriptionAr || catalogDef?.descriptionAr || selectedBadge.description
        : selectedBadge.description || catalogDef?.description || '';
    const formattedDate = selectedBadge.awardedAtISO
      ? new Date(selectedBadge.awardedAtISO).toLocaleDateString(
          language === 'ar' ? 'ar-KW' : 'en-US',
          { year: 'numeric', month: 'short', day: 'numeric' }
        )
      : '';

    const modalOverlay = (
      <div
        dir={language === 'ar' ? 'rtl' : 'ltr'}
        data-testid="badge-detail-backdrop"
        className={`fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/60 ${
          language === 'ar' ? 'font-cairo' : ''
        }`}
        onClick={() => setSelectedBadge(null)}
        role="dialog"
        aria-modal="true"
        aria-labelledby="badge-detail-title"
      >
        <div
          className="w-full max-w-sm bg-white dark:bg-[#131C31] border border-[#B9C9E0] dark:border-[#22304E] rounded-2xl p-5 space-y-4 shadow-2xl animate-scale-in"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-16 h-16 rounded-2xl bg-[#EEF3F9] dark:bg-[#0D1C68]/80 border border-[#B9C9E0] dark:border-[#1F3590] flex items-center justify-center shrink-0">
                <BadgeIcon
                  badgeId={selectedBadge.badgeId}
                  iconUrl={selectedBadge.iconUrl}
                  name={displayName}
                  size="lg"
                />
              </div>
              <div className="min-w-0">
                <span className="inline-block text-[10px] font-bold uppercase tracking-wider text-[#3A60AA] dark:text-[#B9C9E0]">
                  {getBadgeCategoryLabel(selectedBadge.category, language)}
                </span>
                <h4
                  id="badge-detail-title"
                  className="text-base font-extrabold text-[#06135B] dark:text-white leading-snug"
                >
                  {displayName}
                </h4>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSelectedBadge(null)}
              aria-label={t('Close badge details', 'إغلاق تفاصيل الشارة')}
              className="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-[#1B253D] dark:hover:bg-[#253452] text-slate-500 dark:text-slate-300 transition-colors cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="p-3.5 rounded-xl bg-[#EEF3F9]/60 dark:bg-[#1B253D] border border-[#B9C9E0]/60 dark:border-[#22304E] text-xs text-slate-700 dark:text-slate-200 leading-relaxed">
            {displayDescription}
          </div>

          <div className="space-y-2 text-xs text-slate-600 dark:text-slate-400">
            {formattedDate && (
              <div className="flex items-center gap-2">
                <Calendar className="w-3.5 h-3.5 text-[#3A60AA] dark:text-[#B9C9E0] shrink-0" />
                <span>
                  {t('Awarded on', 'تاريخ المنح')}:{' '}
                  <strong className="text-slate-900 dark:text-white">{formattedDate}</strong>
                </span>
              </div>
            )}

            {selectedBadge.reason && (
              <div className="flex items-start gap-2">
                <Info className="w-3.5 h-3.5 text-[#3A60AA] dark:text-[#B9C9E0] shrink-0 mt-0.5" />
                <span>
                  {t('Note', 'ملاحظة')}:{' '}
                  <span className="text-slate-800 dark:text-slate-200">{selectedBadge.reason}</span>
                </span>
              </div>
            )}

            <div className="flex items-center gap-2 pt-1 border-t border-slate-100 dark:border-[#22304E] text-[11px] text-slate-500 dark:text-slate-400">
              <ShieldCheck className="w-3.5 h-3.5 text-[#3A60AA] dark:text-[#B9C9E0] shrink-0" />
              <span>{t('Official La3ib verified badge', 'شارة رسمية معتمدة من لعيب')}</span>
            </div>
          </div>
        </div>
      </div>
    );

    return typeof document !== 'undefined' ? createPortal(modalOverlay, document.body) : modalOverlay;
  };

  return (
    <>
      <div
        className={`flex flex-wrap items-center gap-x-4 gap-y-2 ${className}`}
        aria-label={t('Official Profile Badges', 'الشارات الرسمية في الملف الشخصي')}
        data-testid="profile-badges-row"
      >
        {badges.map((badge) => {
          const catalogDef = getBadgeDefinition(badge.badgeId);
          const displayName =
            language === 'ar'
              ? badge.nameAr || catalogDef?.nameAr || badge.name
              : badge.name || catalogDef?.name || badge.badgeId;
          const displayDescription =
            language === 'ar'
              ? badge.descriptionAr || catalogDef?.descriptionAr || badge.description
              : badge.description || catalogDef?.description || '';

          return (
            <button
              key={badge.id || badge.badgeId}
              type="button"
              onClick={() => setSelectedBadge(badge)}
              title={displayDescription ? `${displayName} — ${displayDescription}` : displayName}
              aria-label={`${displayName}: ${displayDescription}`}
              data-testid={`profile-badge-${badge.badgeId}`}
              className={`group inline-flex items-center gap-2 bg-transparent border-0 p-0 shadow-none cursor-pointer transition-opacity hover:opacity-85 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3A60AA]/50 rounded-md ${
                language === 'ar' ? 'text-right font-cairo' : 'text-left'
              }`}
            >
              <BadgeIcon
                badgeId={badge.badgeId}
                iconUrl={badge.iconUrl}
                name={displayName}
                size={compact ? 'xs' : 'profile'}
              />
              <span className="flex flex-col leading-tight min-w-0">
                <span className="text-xs font-bold text-[#06135B] dark:text-white group-hover:text-[#3A60AA] dark:group-hover:text-[#B9C9E0] transition-colors leading-tight">
                  {displayName}
                </span>
                <span className="text-[10px] font-medium text-slate-500 dark:text-[#B9C9E0]/80 leading-tight">
                  {getBadgeCategoryLabel(badge.category, language)}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      {/* Badge Details Modal */}
      {renderBadgeDetailsModal()}
    </>
  );
};
