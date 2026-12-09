import { clankerVenue } from "./venues/clanker";
import { bankrVenue } from "./venues/bankr";
import type { Venue, VenueAdapter } from "./types";
export const venueAdapters: Record<Venue, VenueAdapter> = { clanker: clankerVenue, bankr: bankrVenue };
export function venueAdapter(venue: Venue): VenueAdapter { return venueAdapters[venue]; }
// Compatibility for the retained standalone components; the active app selects at runtime.
export { clankerVenue as selectedVenueAdapter, resolveClankerAssetRoute as resolveAssetRoute } from "./venues/clanker";
export { searchClankerAssets as searchVenueAssets, readClankerLaunchEnrichment as readVenueEnrichment } from "./venues/clanker-index";
