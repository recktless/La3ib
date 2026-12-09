// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MapLocationPicker } from '../src/components/MapLocationPicker';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { mapListeners, capturedMarkerProps, mockFetchSuggestions, mockFetchFields, mockAppCtx, mockMapInstance, mockPlacesLibrary } = vi.hoisted(() => {
  const fetchSuggestions = vi.fn();
  const fetchFields = vi.fn();
  const listeners = { click: null as ((e: any) => void) | null };
  return {
    mapListeners: listeners,
    capturedMarkerProps: { current: null as any },
    mockFetchSuggestions: fetchSuggestions,
    mockFetchFields: fetchFields,
    mockAppCtx: {
      language: 'en' as const,
      t: (en: string, _ar: string) => en
    },
    mockMapInstance: {
      panTo: vi.fn(),
      setZoom: vi.fn(),
      addListener: vi.fn((event: string, cb: (e: any) => void) => {
        if (event === 'click') {
          listeners.click = cb;
        }
        return { remove: vi.fn() };
      })
    },
    mockPlacesLibrary: {
      AutocompleteSessionToken: class MockSessionToken {},
      AutocompleteSuggestion: {
        fetchAutocompleteSuggestions: fetchSuggestions
      }
    }
  };
});

vi.mock('../src/context/AppContext', () => ({
  useApp: () => mockAppCtx
}));

vi.mock('@vis.gl/react-google-maps', () => ({
  APIProvider: ({ children }: any) => <div data-testid="mock-api-provider">{children}</div>,
  Map: ({ children }: any) => <div data-testid="mock-google-map">{children}</div>,
  AdvancedMarker: (props: any) => {
    capturedMarkerProps.current = props;
    return (
      <div
        data-testid="mock-advanced-marker"
        data-draggable={String(props.draggable)}
        onClick={() =>
          props.onDragEnd?.({
            latLng: { lat: () => 29.2775, lng: () => 48.0635 }
          })
        }
      >
        {props.children}
      </div>
    );
  },
  Pin: () => <span data-testid="mock-pin" />,
  useMap: () => mockMapInstance,
  useMapsLibrary: (lib: string) => (lib === 'places' ? mockPlacesLibrary : null)
}));

function setInputValue(input: HTMLInputElement, value: string) {
  const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  nativeSetter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('MapLocationPicker — Places API (New) Venue Search & Pin Adjustment', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('VITE_GOOGLE_MAPS_API_KEY', 'test-google-maps-api-key');
    mapListeners.click = null;
    capturedMarkerProps.current = null;

    mockFetchFields.mockImplementation(function (this: any) {
      this.id = 'ChIJ_MishrefPadel';
      this.displayName = 'Mishref Padel Club';
      this.formattedAddress = 'Block 4, Mishref, Kuwait';
      this.location = { lat: () => 29.275, lng: () => 48.061 };
      return Promise.resolve();
    });

    mockFetchSuggestions.mockResolvedValue({
      suggestions: [
        {
          placePrediction: {
            placeId: 'ChIJ_MishrefPadel',
            mainText: { text: 'Mishref Padel Club' },
            secondaryText: { text: 'Block 4, Mishref, Kuwait' },
            text: { text: 'Mishref Padel Club, Block 4, Mishref, Kuwait' },
            toPlace: () => {
              const placeObj: any = {
                fetchFields: mockFetchFields
              };
              return placeObj;
            }
          }
        }
      ]
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllEnvs();
  });

  it('blocks map click pin drops before a venue search result is selected when requireSearchSelection is true', async () => {
    const onChange = vi.fn();

    await act(async () => {
      root.render(
        <MapLocationPicker
          value={null}
          onChange={onChange}
          requireSearchSelection={true}
          hasSelectedVenue={false}
        />
      );
    });

    expect(mapListeners.click).not.toBeNull();

    await act(async () => {
      mapListeners.click?.({
        latLng: { lat: () => 29.333, lng: () => 48.077 }
      });
    });

    expect(onChange).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="map-search-required-notice"]')).not.toBeNull();
  });

  it('fetches Kuwait Places API (New) suggestions, emits source="search" with name/address on select, and allows pin drag adjustment afterwards', async () => {
    const onChange = vi.fn();

    await act(async () => {
      root.render(
        <MapLocationPicker
          value={null}
          onChange={onChange}
          requireSearchSelection={true}
          hasSelectedVenue={false}
        />
      );
    });

    const searchInput = container.querySelector('[data-testid="venue-search-input"]') as HTMLInputElement;
    expect(searchInput).not.toBeNull();

    await act(async () => {
      setInputValue(searchInput, 'Mishref Padel');
    });

    // Wait for real 250ms debounce to complete (no fake timers with React act)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 320));
    });

    expect(mockFetchSuggestions).toHaveBeenCalledTimes(1);
    expect(mockFetchSuggestions.mock.calls[0][0]).toMatchObject({
      input: 'Mishref Padel',
      includedRegionCodes: ['kw'],
      region: 'kw'
    });

    const firstOption = container.querySelector('[data-testid="venue-search-option-0"]') as HTMLButtonElement;
    expect(firstOption).not.toBeNull();
    expect(firstOption.textContent).toContain('Mishref Padel Club');

    await act(async () => {
      firstOption.click();
    });

    expect(mockFetchFields).toHaveBeenCalledWith({
      fields: ['id', 'displayName', 'formattedAddress', 'location']
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        source: 'search',
        placeId: 'ChIJ_MishrefPadel',
        placeName: 'Mishref Padel Club',
        placeAddress: 'Block 4, Mishref, Kuwait',
        latitude: 29.275,
        longitude: 48.061
      })
    );

    // Re-render with hasSelectedVenue=true and simulate dragging the pin to fine-tune coordinates
    await act(async () => {
      root.render(
        <MapLocationPicker
          value={{ latitude: 29.275, longitude: 48.061, locationLabel: 'Block 4, Mishref, Kuwait' }}
          onChange={onChange}
          requireSearchSelection={true}
          hasSelectedVenue={true}
          selectedVenueName="Mishref Padel Club"
          selectedVenueAddress="Block 4, Mishref, Kuwait"
        />
      );
    });

    const marker = container.querySelector('[data-testid="mock-advanced-marker"]') as HTMLDivElement;
    expect(marker).not.toBeNull();

    await act(async () => {
      marker.click();
    });

    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        source: 'pin',
        latitude: 29.2775,
        longitude: 48.0635,
        placeName: 'Mishref Padel Club',
        placeAddress: 'Block 4, Mishref, Kuwait'
      })
    );
  });
});
