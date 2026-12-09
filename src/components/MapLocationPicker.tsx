import React, { useRef, useState, useEffect, useCallback } from 'react';
import {
  APIProvider,
  Map,
  AdvancedMarker,
  Pin,
  useMap,
  useMapsLibrary
} from '@vis.gl/react-google-maps';
import {
  latLngToCoordinates,
  getNearestKuwaitLocation,
  formatLatLngDisplay,
  resolveGameLocation
} from '../lib/location';
import { MapPin, Search, AlertCircle, Loader2, X, RefreshCw } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { getGoogleMapsApiKey } from '../lib/mapsConfig';
import {
  KUWAIT_CAMERA_BOUNDS,
  KUWAIT_MIN_ZOOM,
  KUWAIT_DEFAULT_CENTER,
  KUWAIT_DEFAULT_ZOOM,
  isLocationInKuwait
} from '../lib/kuwaitGeo';

export { KUWAIT_DEFAULT_CENTER, KUWAIT_DEFAULT_ZOOM, KUWAIT_CAMERA_BOUNDS, KUWAIT_MIN_ZOOM };

// Resolved strictly from VITE_GOOGLE_MAPS_API_KEY (never hardcoded).
export const GOOGLE_MAPS_API_KEY = getGoogleMapsApiKey();

const GoogleMapsAPIProvider = APIProvider as React.ComponentType<any>;
const GoogleMapComponent = Map as React.ComponentType<any>;
const GoogleAdvancedMarker = AdvancedMarker as React.ComponentType<any>;
const GooglePin = Pin as React.ComponentType<any>;

export interface MapLocationValue {
  coordinates: { x: number; y: number };
  latitude: number;
  longitude: number;
  locationLabel: string;
  area: string;
  placeName?: string;
  placeAddress?: string;
  placeId?: string;
  source?: 'search' | 'pin';
}

export interface MapLocationPickerProps {
  value?: {
    coordinates?: { x: number; y: number } | null;
    latitude?: number | null;
    longitude?: number | null;
    area?: string | null;
    address?: string | null;
    locationLabel?: string | null;
  } | null;
  onChange: (val: MapLocationValue) => void;
  isLocked?: boolean;
  lockReason?: string;
  venueName?: string;
  error?: string;
  requireSearchSelection?: boolean;
  hasSelectedVenue?: boolean;
  selectedVenueName?: string;
  selectedVenueAddress?: string;
  onClearVenue?: () => void;
}

interface AutocompleteSuggestionItem {
  id: string;
  mainText: string;
  secondaryText: string;
  fullText: string;
  raw: any;
}

interface SelectedPlaceResult {
  placeId?: string;
  name?: string;
  formatted_address?: string;
  lat: number;
  lng: number;
}

function hasExplicitValueCoordinates(
  val?: MapLocationPickerProps['value']
): boolean {
  if (!val) return false;
  const hasLatLng =
    typeof val.latitude === 'number' &&
    !isNaN(val.latitude) &&
    typeof val.longitude === 'number' &&
    !isNaN(val.longitude);
  const hasXY = Boolean(
    val.coordinates &&
      typeof val.coordinates.x === 'number' &&
      !isNaN(val.coordinates.x) &&
      typeof val.coordinates.y === 'number' &&
      !isNaN(val.coordinates.y)
  );
  return hasLatLng || hasXY;
}

/**
 * Places API (New) Autocomplete Search Bar restricted to Kuwait.
 * Uses AutocompleteSuggestion.fetchAutocompleteSuggestions with session tokens
 * and place.fetchFields on selection.
 */
function PlacesSearchBar({
  onSelectPlace,
  onClear,
  disabled,
  placeholder,
  selectedDisplayValue,
  inputRefExternal
}: {
  onSelectPlace: (place: SelectedPlaceResult) => void;
  onClear?: () => void;
  disabled?: boolean;
  placeholder?: string;
  selectedDisplayValue?: string;
  inputRefExternal?: React.RefObject<HTMLInputElement | null>;
}) {
  const internalInputRef = useRef<HTMLInputElement | null>(null);
  const inputRef = inputRefExternal || internalInputRef;
  const containerRef = useRef<HTMLDivElement>(null);
  const places = useMapsLibrary('places');

  let language: 'en' | 'ar' = 'en';
  let t: (en: string, ar: string) => string = (en) => en;
  try {
    const ctx = useApp();
    if (ctx?.language) language = ctx.language;
    if (ctx && typeof ctx.t === 'function') t = ctx.t;
  } catch {
    // Rendered outside AppProvider
  }
  const tRef = useRef(t);
  tRef.current = t;

  const [query, setQuery] = useState<string>(selectedDisplayValue || '');
  const [suggestions, setSuggestions] = useState<AutocompleteSuggestionItem[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isFetchingDetails, setIsFetchingDetails] = useState<boolean>(false);
  const [isOpen, setIsOpen] = useState<boolean>(false);
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState<boolean>(false);

  const sessionTokenRef = useRef<any>(null);
  const requestSeqRef = useRef<number>(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressNextFetchRef = useRef<boolean>(false);

  useEffect(() => {
    if (selectedDisplayValue !== undefined) {
      suppressNextFetchRef.current = true;
      setQuery(selectedDisplayValue);
    }
  }, [selectedDisplayValue]);

  useEffect(() => {
    const handlePointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, []);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    };
  }, []);

  const resetSession = useCallback(() => {
    sessionTokenRef.current = null;
    setSuggestions([]);
    setIsOpen(false);
    setActiveIndex(-1);
    setHasSearched(false);
  }, []);

  const fetchSuggestionsForQuery = useCallback(
    async (inputText: string) => {
      const trimmed = inputText.trim();
      if (!trimmed || trimmed.length < 2 || disabled) {
        setSuggestions([]);
        setIsLoading(false);
        setSearchError(null);
        setHasSearched(false);
        return;
      }

      if (!places) {
        setIsLoading(false);
        return;
      }

      const placesAny = places as any;
      if (!placesAny.AutocompleteSuggestion?.fetchAutocompleteSuggestions) {
        setSearchError(
          tRef.current(
            'Venue search is temporarily unavailable. Please try again shortly.',
            'البحث عن الملاعب غير متاح مؤقتاً. يرجى المحاولة لاحقاً.'
          )
        );
        setIsLoading(false);
        return;
      }

      const seq = ++requestSeqRef.current;
      setIsLoading(true);
      setSearchError(null);

      try {
        if (!sessionTokenRef.current && placesAny.AutocompleteSessionToken) {
          sessionTokenRef.current = new placesAny.AutocompleteSessionToken();
        }

        const request: Record<string, any> = {
          input: trimmed,
          includedRegionCodes: ['kw'],
          language: language === 'ar' ? 'ar' : 'en',
          region: 'kw'
        };
        if (sessionTokenRef.current) {
          request.sessionToken = sessionTokenRef.current;
        }

        const response =
          await placesAny.AutocompleteSuggestion.fetchAutocompleteSuggestions(request);

        if (seq !== requestSeqRef.current) return;

        const mapped: AutocompleteSuggestionItem[] = (response?.suggestions || [])
          .filter((s: any) => s?.placePrediction)
          .map((s: any, idx: number) => {
            const pred = s.placePrediction;
            const mainText = pred.mainText?.text || pred.text?.text || '';
            const secondaryText = pred.secondaryText?.text || '';
            const fullText =
              pred.text?.text || [mainText, secondaryText].filter(Boolean).join(', ');
            return {
              id: pred.placeId || `suggestion-${idx}`,
              mainText,
              secondaryText,
              fullText,
              raw: s
            };
          });

        setSuggestions(mapped);
        setHasSearched(true);
        setIsOpen(true);
        setActiveIndex(mapped.length > 0 ? 0 : -1);
      } catch (err: any) {
        if (seq !== requestSeqRef.current) return;
        console.warn('[Google Maps Places] Autocomplete fetch failed:', err);
        setSuggestions([]);
        setSearchError(
          tRef.current(
            'Could not load venue suggestions. Please check your connection and try again.',
            'تعذر تحميل اقتراحات الملاعب. يرجى التحقق من الاتصال والمحاولة مرة أخرى.'
          )
        );
        setIsOpen(true);
      } finally {
        if (seq === requestSeqRef.current) {
          setIsLoading(false);
        }
      }
    },
    [places, disabled, language]
  );

  useEffect(() => {
    if (disabled) return;
    if (suppressNextFetchRef.current) {
      suppressNextFetchRef.current = false;
      return;
    }

    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);

    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setSuggestions([]);
      setIsOpen(false);
      setIsLoading(false);
      setSearchError(null);
      setHasSearched(false);
      return;
    }

    setIsLoading(true);
    debounceTimerRef.current = setTimeout(() => {
      fetchSuggestionsForQuery(trimmed);
    }, 250);

    return () => {
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    };
  }, [query, disabled, fetchSuggestionsForQuery]);

  const handleSelectSuggestion = useCallback(
    async (item: AutocompleteSuggestionItem) => {
      if (disabled || isFetchingDetails) return;
      const prediction = item.raw?.placePrediction;
      if (!prediction || typeof prediction.toPlace !== 'function') return;

      setIsFetchingDetails(true);
      setSearchError(null);

      try {
        const place = prediction.toPlace();
        await place.fetchFields({
          fields: ['id', 'displayName', 'formattedAddress', 'location']
        });

        const loc = place.location;
        if (!loc) {
          setSearchError(
            tRef.current(
              'Selected venue does not have map coordinates. Please choose another result.',
              'الموقع المختار لا يحتوي على إحداثيات. يرجى اختيار نتيجة أخرى.'
            )
          );
          return;
        }

        const lat = typeof loc.lat === 'function' ? loc.lat() : Number(loc.lat);
        const lng = typeof loc.lng === 'function' ? loc.lng() : Number(loc.lng);

        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
          setSearchError(
            tRef.current(
              'Invalid coordinates returned for this venue. Please choose another result.',
              'تعذر قراءة إحداثيات هذا الموقع. يرجى اختيار نتيجة أخرى.'
            )
          );
          return;
        }

        const resolvedName =
          (typeof place.displayName === 'string' && place.displayName.trim()) ||
          item.mainText ||
          item.fullText;
        const resolvedAddress =
          (typeof place.formattedAddress === 'string' && place.formattedAddress.trim()) ||
          item.secondaryText ||
          item.fullText;
        const resolvedId = place.id || item.id;

        suppressNextFetchRef.current = true;
        setQuery(resolvedName);
        resetSession();

        onSelectPlace({
          placeId: resolvedId,
          name: resolvedName,
          formatted_address: resolvedAddress,
          lat,
          lng
        });
      } catch (err) {
        console.warn('[Google Maps Places] fetchFields failed:', err);
        setSearchError(
          tRef.current(
            'Could not load venue details. Please try selecting the venue again.',
            'تعذر تحميل تفاصيل الموقع. يرجى المحاولة مرة أخرى.'
          )
        );
      } finally {
        setIsFetchingDetails(false);
      }
    },
    [disabled, isFetchingDetails, onSelectPlace, resetSession]
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!isOpen || suggestions.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % suggestions.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = suggestions[activeIndex >= 0 ? activeIndex : 0];
      if (target) {
        void handleSelectSuggestion(target);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setIsOpen(false);
    }
  };

  const handleClearInput = () => {
    if (disabled) return;
    suppressNextFetchRef.current = true;
    setQuery('');
    setSearchError(null);
    resetSession();
    onClear?.();
    inputRef.current?.focus();
  };

  const listboxId = 'kuwait-venue-search-listbox';

  return (
    <div ref={containerRef} className="relative w-full">
      <div className="relative w-full">
        <div className="absolute inset-y-0 left-0 rtl:left-auto rtl:right-0 pl-3 rtl:pl-0 rtl:pr-3 flex items-center pointer-events-none text-slate-500 dark:text-slate-400">
          {isLoading || isFetchingDetails ? (
            <Loader2 className="w-4 h-4 animate-spin text-[#1246DF] dark:text-[#05BCD1]" />
          ) : (
            <Search className="w-4 h-4" />
          )}
        </div>
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={isOpen}
          aria-autocomplete="list"
          aria-controls={listboxId}
          aria-activedescendant={
            activeIndex >= 0 && suggestions[activeIndex]
              ? `venue-option-${suggestions[activeIndex].id}`
              : undefined
          }
          data-testid="venue-search-input"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            if (!isOpen && e.target.value.trim().length >= 2) {
              setIsOpen(true);
            }
          }}
          onFocus={() => {
            if (suggestions.length > 0 || searchError) {
              setIsOpen(true);
            }
          }}
          onKeyDown={handleKeyDown}
          disabled={disabled}
          autoComplete="off"
          placeholder={
            placeholder ||
            (language === 'ar'
              ? 'ابحث عن ملعب أو موقع في الكويت...'
              : 'Search for a venue in Kuwait...')
          }
          className={`w-full pl-9 rtl:pl-9 rtl:pr-9 pr-9 py-2.5 text-sm rounded-xl border focus:outline-none transition-colors ${
            disabled
              ? 'bg-slate-100 dark:bg-[#1B253D] border-slate-200 dark:border-[#22304E] text-slate-400 dark:text-slate-500 cursor-not-allowed select-none'
              : 'bg-white dark:bg-[#0B1120] border-slate-300 dark:border-[#2A3B61] text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:border-[#1246DF] dark:focus:border-[#05BCD1] focus:ring-2 focus:ring-[#1246DF]/15 dark:focus:ring-[#05BCD1]/20'
          }`}
        />
        {!disabled && query.length > 0 && (
          <button
            type="button"
            onClick={handleClearInput}
            aria-label={t('Clear venue search', 'مسح البحث')}
            data-testid="venue-search-clear-btn"
            className="absolute inset-y-0 right-0 rtl:right-auto rtl:left-0 pr-2.5 rtl:pr-0 rtl:pl-2.5 flex items-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Autocomplete Suggestions Dropdown */}
      {!disabled && isOpen && (
        <div
          id={listboxId}
          role="listbox"
          data-testid="venue-search-results"
          className="absolute z-40 mt-1.5 w-full rounded-xl bg-white dark:bg-[#131C31] border border-slate-200 dark:border-[#22304E] shadow-xl overflow-hidden max-h-64 overflow-y-auto"
        >
          {searchError ? (
            <div className="p-3 flex items-center justify-between gap-2 text-xs text-rose-700 dark:text-rose-300 bg-rose-50/70 dark:bg-rose-950/30">
              <div className="flex items-center gap-2 min-w-0">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span className="leading-snug">{searchError}</span>
              </div>
              <button
                type="button"
                onClick={() => void fetchSuggestionsForQuery(query)}
                className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white dark:bg-[#0B1120] border border-rose-200 dark:border-rose-800 font-semibold text-rose-700 dark:text-rose-200 hover:bg-rose-100/50 transition-colors"
              >
                <RefreshCw className="w-3 h-3" />
                {t('Retry', 'إعادة المحاولة')}
              </button>
            </div>
          ) : isLoading && suggestions.length === 0 ? (
            <div className="px-3.5 py-3 text-xs text-slate-500 dark:text-slate-400 flex items-center gap-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#1246DF] dark:text-[#05BCD1]" />
              <span>{t('Searching venues in Kuwait...', 'جاري البحث عن الملاعب في الكويت...')}</span>
            </div>
          ) : suggestions.length > 0 ? (
            suggestions.map((item, idx) => {
              const isActive = idx === activeIndex;
              return (
                <button
                  key={item.id}
                  id={`venue-option-${item.id}`}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  data-testid={`venue-search-option-${idx}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                  }}
                  onClick={() => void handleSelectSuggestion(item)}
                  className={`w-full text-left rtl:text-right px-3.5 py-2.5 flex items-start gap-2.5 border-b last:border-b-0 border-slate-100 dark:border-[#1E2A45] transition-colors ${
                    isActive
                      ? 'bg-[#1246DF]/8 dark:bg-[#05BCD1]/15'
                      : 'hover:bg-slate-50 dark:hover:bg-[#1B253D]'
                  }`}
                >
                  <MapPin className="w-4 h-4 text-[#1246DF] dark:text-[#05BCD1] shrink-0 mt-0.5" />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-bold text-slate-900 dark:text-white truncate">
                      {item.mainText}
                    </p>
                    {item.secondaryText && (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                        {item.secondaryText}
                      </p>
                    )}
                  </div>
                </button>
              );
            })
          ) : hasSearched ? (
            <div className="px-3.5 py-3 text-xs text-slate-500 dark:text-slate-400">
              {t(
                'No venues found in Kuwait. Try a different venue name or area.',
                'لم يتم العثور على ملاعب في الكويت. جرب اسماً أو منطقة أخرى.'
              )}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

/**
 * Map controller for panning and click-to-adjust pin
 */
function MapController({
  center,
  onClick,
  isLocked
}: {
  center: { lat: number; lng: number } | null;
  onClick: (lat: number, lng: number) => void;
  isLocked: boolean;
}) {
  const map = useMap();

  useEffect(() => {
    if (map && center) {
      map.panTo(center);
    }
  }, [map, center?.lat, center?.lng]);

  useEffect(() => {
    if (!map || isLocked) return;

    const clickListener = map.addListener('click', (e: google.maps.MapMouseEvent) => {
      if (e.latLng) {
        onClick(e.latLng.lat(), e.latLng.lng());
      }
    });

    return () => {
      if (typeof google !== 'undefined' && google.maps?.event?.removeListener) {
        google.maps.event.removeListener(clickListener);
      }
    };
  }, [map, isLocked, onClick]);

  return null;
}

export const MapLocationPicker: React.FC<MapLocationPickerProps> = ({
  value,
  onChange,
  isLocked = false,
  venueName,
  error,
  requireSearchSelection = false,
  hasSelectedVenue = false,
  selectedVenueName,
  selectedVenueAddress,
  onClearVenue
}) => {
  let language: 'en' | 'ar' = 'en';
  let t: (en: string, ar: string) => string = (en: string, _ar: string) => en;
  try {
    const ctx = useApp();
    if (ctx?.language) language = ctx.language;
    if (ctx && typeof ctx.t === 'function') t = ctx.t;
  } catch {
    // Rendered outside AppProvider
  }

  const effectiveApiKey = getGoogleMapsApiKey();
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const deriveLocationState = useCallback((val?: MapLocationPickerProps['value']) => {
    if (!hasExplicitValueCoordinates(val)) {
      return {
        selected: false,
        latitude: null as number | null,
        longitude: null as number | null,
        locationLabel: val?.locationLabel || ''
      };
    }
    const resolved = resolveGameLocation(val || {});
    return {
      selected: true,
      latitude: resolved.latitude,
      longitude: resolved.longitude,
      locationLabel: val?.locationLabel || resolved.locationLabel
    };
  }, []);

  const initialDerived = deriveLocationState(value);

  const [latLng, setLatLng] = useState<{ latitude: number | null; longitude: number | null }>({
    latitude: initialDerived.latitude,
    longitude: initialDerived.longitude
  });
  const [hasSelection, setHasSelection] = useState<boolean>(initialDerived.selected);
  const [locationLabel, setLocationLabel] = useState<string>(initialDerived.locationLabel);
  const [geoWarning, setGeoWarning] = useState<string | null>(null);
  const [searchRequiredNotice, setSearchRequiredNotice] = useState<string | null>(null);
  const warningTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const next = deriveLocationState(value);
    setHasSelection(next.selected);
    setLatLng({ latitude: next.latitude, longitude: next.longitude });
    setLocationLabel(next.locationLabel);
  }, [
    value?.latitude,
    value?.longitude,
    value?.coordinates?.x,
    value?.coordinates?.y,
    value?.locationLabel,
    deriveLocationState
  ]);

  useEffect(() => {
    if (hasSelectedVenue) {
      setSearchRequiredNotice(null);
    }
  }, [hasSelectedVenue]);

  useEffect(() => {
    return () => {
      if (warningTimerRef.current) clearTimeout(warningTimerRef.current);
    };
  }, []);

  const handleLocationUpdate = useCallback(
    (
      lat: number,
      lng: number,
      options: {
        source: 'search' | 'pin';
        placeName?: string;
        placeAddress?: string;
        placeId?: string;
      }
    ) => {
      if (isLocked) return;

      if (options.source === 'pin' && requireSearchSelection && !hasSelectedVenue) {
        setSearchRequiredNotice(
          t(
            'Search for and select a venue from the search bar first. Once selected, you can adjust the pin on the map.',
            'ابحث عن الملعب واختره من شريط البحث أولاً. بعد اختياره يمكنك تعديل موقع الدبوس على الخريطة.'
          )
        );
        searchInputRef.current?.focus();
        return;
      }

      if (!isLocationInKuwait(lat, lng)) {
        setGeoWarning(
          t(
            'Selected location must be within Kuwait. Previous location retained.',
            'يجب أن يكون الموقع المختار داخل دولة الكويت. تم الاحتفاظ بالموقع السابق.'
          )
        );
        if (warningTimerRef.current) clearTimeout(warningTimerRef.current);
        warningTimerRef.current = setTimeout(() => {
          setGeoWarning(null);
        }, 5000);
        return;
      }

      setGeoWarning(null);
      setSearchRequiredNotice(null);
      if (warningTimerRef.current) clearTimeout(warningTimerRef.current);

      const clampedLat = parseFloat(lat.toFixed(6));
      const clampedLng = parseFloat(lng.toFixed(6));
      const nearest = getNearestKuwaitLocation({ latitude: clampedLat, longitude: clampedLng });
      const coords = latLngToCoordinates(clampedLat, clampedLng);

      const resolvedPlaceName =
        options.source === 'search'
          ? options.placeName
          : hasSelectedVenue
            ? selectedVenueName || venueName
            : undefined;
      const resolvedPlaceAddress =
        options.source === 'search'
          ? options.placeAddress
          : hasSelectedVenue
            ? selectedVenueAddress
            : undefined;

      const resolvedLabel =
        resolvedPlaceAddress ||
        resolvedPlaceName ||
        `${venueName || nearest.name}, ${nearest.area}`;

      setHasSelection(true);
      setLatLng({ latitude: clampedLat, longitude: clampedLng });
      setLocationLabel(resolvedLabel);

      onChange({
        coordinates: coords,
        latitude: clampedLat,
        longitude: clampedLng,
        locationLabel: resolvedLabel,
        area: nearest.area,
        placeName: resolvedPlaceName,
        placeAddress: resolvedPlaceAddress,
        placeId: options.placeId,
        source: options.source
      });
    },
    [
      isLocked,
      requireSearchSelection,
      hasSelectedVenue,
      selectedVenueName,
      selectedVenueAddress,
      venueName,
      onChange,
      t
    ]
  );

  const selectedCenter =
    hasSelection && typeof latLng.latitude === 'number' && typeof latLng.longitude === 'number'
      ? { lat: latLng.latitude, lng: latLng.longitude }
      : null;

  const mapViewportCenter = selectedCenter || KUWAIT_DEFAULT_CENTER;

  return (
    <div
      className={`space-y-3 p-3.5 rounded-xl border transition-colors ${
        isLocked
          ? 'bg-slate-100 dark:bg-neutral-900 border-slate-200 dark:border-neutral-800'
          : error
            ? 'bg-rose-50/40 dark:bg-rose-950/10 border-rose-400 dark:border-rose-600'
            : 'bg-slate-50 dark:bg-[#0B1120] border-slate-200 dark:border-[#22304E]'
      }`}
    >
      {/* Header Readout */}
      <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
        <div className="flex items-center gap-1.5 font-bold text-slate-800 dark:text-slate-200">
          <MapPin className="w-3.5 h-3.5 text-[#1246DF] dark:text-[#05BCD1] shrink-0" />
          <span>{t('Location & Coordinates', 'الموقع والإحداثيات')} *</span>
        </div>
        <div
          className={`font-mono text-[11px] break-all ${
            selectedCenter
              ? 'text-slate-500 dark:text-slate-400'
              : 'text-amber-600 dark:text-amber-400 font-semibold'
          }`}
        >
          {selectedCenter
            ? formatLatLngDisplay(selectedCenter.lat, selectedCenter.lng)
            : t('No location selected', 'لم يتم تحديد الموقع بعد')}
        </div>
      </div>

      {!effectiveApiKey ? (
        <div
          data-testid="maps-unavailable-fallback"
          className="p-4 rounded-xl border border-amber-300/80 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/30 text-xs text-amber-900 dark:text-amber-200 space-y-1.5"
        >
          <div className="flex items-center gap-2 font-bold">
            <AlertCircle className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>{t('Google Maps is temporarily unavailable', 'خرائط جوجل غير متاحة مؤقتاً')}</span>
          </div>
          <p className="text-[11px] text-amber-800/90 dark:text-amber-200/80 leading-relaxed">
            {t(
              'Map search requires a configured Google Maps API key. Please contact the administrator or try again later.',
              'يتطلب البحث عن الملاعب مفتاح خرائط جوجل مفعلاً. يرجى المحاولة لاحقاً.'
            )}
          </p>
        </div>
      ) : (
        <GoogleMapsAPIProvider
          apiKey={effectiveApiKey}
          region="KW"
          language={language}
          internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
        >
          <PlacesSearchBar
            disabled={isLocked}
            inputRefExternal={searchInputRef}
            selectedDisplayValue={
              hasSelectedVenue && selectedVenueName ? selectedVenueName : undefined
            }
            onClear={onClearVenue}
            onSelectPlace={(place) => {
              handleLocationUpdate(place.lat, place.lng, {
                source: 'search',
                placeName: place.name,
                placeAddress: place.formatted_address,
                placeId: place.placeId
              });
            }}
            placeholder={
              isLocked
                ? locationLabel || t('Location locked', 'الموقع مقفل')
                : requireSearchSelection
                  ? t(
                      'Search for a venue in Kuwait (required)...',
                      'ابحث عن اسم الملعب أو النادي في الكويت (مطلوب)...'
                    )
                  : t('Search venue or area in Kuwait...', 'ابحث عن ملعب أو منطقة في الكويت...')
            }
          />

          {searchRequiredNotice && (
            <div
              role="alert"
              data-testid="map-search-required-notice"
              className="flex items-center gap-2 p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800/80 text-xs text-amber-900 dark:text-amber-200 animate-in fade-in duration-200 shadow-xs"
            >
              <AlertCircle className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="flex-1 font-medium leading-tight">{searchRequiredNotice}</span>
            </div>
          )}

          {geoWarning && (
            <div
              role="alert"
              className="flex items-center gap-2 p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800/80 text-xs text-amber-900 dark:text-amber-200 animate-in fade-in duration-200 shadow-xs"
            >
              <AlertCircle className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="flex-1 font-medium leading-tight">{geoWarning}</span>
            </div>
          )}

          <div className="relative w-full h-56 sm:h-64 rounded-xl overflow-hidden border border-slate-200 dark:border-[#22304E]">
            <GoogleMapComponent
              defaultCenter={mapViewportCenter}
              defaultZoom={selectedCenter ? 14 : KUWAIT_DEFAULT_ZOOM}
              minZoom={KUWAIT_MIN_ZOOM}
              restriction={{
                latLngBounds: KUWAIT_CAMERA_BOUNDS,
                strictBounds: true
              }}
              clickableIcons={false}
              streetViewControl={false}
              mapTypeControl={false}
              fullscreenControl={false}
              mapId="DEMO_MAP_ID"
              internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
              disableDefaultUI={false}
              gestureHandling={isLocked ? 'none' : 'greedy'}
              style={{ width: '100%', height: '100%' }}
            >
              <MapController
                center={selectedCenter}
                onClick={(lat, lng) => handleLocationUpdate(lat, lng, { source: 'pin' })}
                isLocked={isLocked}
              />

              {selectedCenter && (
                <GoogleAdvancedMarker
                  position={selectedCenter}
                  draggable={!isLocked}
                  title={selectedVenueName || venueName || t('Selected venue', 'الموقع المختار')}
                  onDragEnd={(e: any) => {
                    if (e?.latLng && !isLocked) {
                      const nextLat =
                        typeof e.latLng.lat === 'function' ? e.latLng.lat() : Number(e.latLng.lat);
                      const nextLng =
                        typeof e.latLng.lng === 'function' ? e.latLng.lng() : Number(e.latLng.lng);
                      if (Number.isFinite(nextLat) && Number.isFinite(nextLng)) {
                        handleLocationUpdate(nextLat, nextLng, { source: 'pin' });
                      }
                    }
                  }}
                >
                  <GooglePin
                    background="#1246DF"
                    glyphColor="#FFFFFF"
                    borderColor="#0B2E9E"
                  />
                </GoogleAdvancedMarker>
              )}
            </GoogleMapComponent>

            {!isLocked && (
              <div className="absolute bottom-2 left-2 right-2 bg-white/95 dark:bg-[#131C31]/95 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-[#22304E] text-[10px] text-slate-700 dark:text-slate-300 flex items-center justify-between pointer-events-none">
                <span>
                  {requireSearchSelection && !hasSelectedVenue
                    ? t(
                        'Search and select a venue above to place a pin',
                        'ابحث واختر ملعباً من الأعلى لتحديد موقعه'
                      )
                    : selectedCenter
                      ? t(
                          'Click map or drag pin to adjust location',
                          'انقر على الخريطة أو اسحب الدبوس لتعديل الموقع'
                        )
                      : t(
                          'Click anywhere on the Kuwait map to place a pin',
                          'انقر على خريطة الكويت لتحديد موقع الملعب'
                        )}
                </span>
                <span className="text-[#1246DF] dark:text-[#05BCD1] font-semibold">
                  {t('Kuwait WGS84', 'الكويت WGS84')}
                </span>
              </div>
            )}
          </div>
        </GoogleMapsAPIProvider>
      )}

      {!requireSearchSelection && locationLabel && (
        <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
          {locationLabel}
        </p>
      )}

      {error && (
        <p
          id="game-form-error-mapLocation"
          role="alert"
          className="text-xs font-semibold text-rose-600 dark:text-rose-400 flex items-center gap-1.5"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{error}</span>
        </p>
      )}
    </div>
  );
};
