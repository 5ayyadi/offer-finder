// Layer 2 of evaluation: exact, deterministic checks of the listing's facts
// against the buyer's spec. The LLM is handed these results and never redoes the
// arithmetic or geography itself.
import { plzDistanceKm, plzTable } from './distance.js';

export const locationLabel = (location) => location.name || `PLZ ${location.plz}`;

/** The searched location closest to a PLZ, with the distance in km, or null. */
export function nearestLocation(plz, locations, plzs = plzTable()) {
  if (!plz) return null;
  let best = null;
  for (const location of locations) {
    const km = plzDistanceKm(plz, location.plz, plzs);
    if (km !== null && (best === null || km < best.km)) best = { location, km };
  }
  return best;
}

const round1 = (x) => Math.round(x * 10) / 10;

export function computeChecks(facts, spec, plzs = plzTable()) {
  const nearest = nearestLocation(facts.plz.value, spec.locations, plzs);
  const distance = nearest ? round1(nearest.km) : null;
  const radius = spec.radius_km;
  const withinRadius = distance === null || radius === null ? null : distance <= radius;

  const price = facts.price_eur.value;
  const { min_price_eur: min, max_price_eur: max } = spec;
  const priceWithinBudget =
    price === null || (min === null && max === null) ? null : (min === null || price >= min) && (max === null || price <= max);
  const overBudget = price !== null && max !== null && price > max ? price - max : null;

  const hardFailReasons = [];
  if (overBudget !== null) hardFailReasons.push(`€${price} is €${overBudget} over the €${max} budget`);
  if (withinRadius === false) hardFailReasons.push(`${distance} km away, beyond the ${radius} km radius`);

  return {
    distance_km: distance,
    nearest_location: nearest ? locationLabel(nearest.location) : null,
    within_radius: withinRadius,
    price_within_budget: priceWithinBudget,
    over_budget_eur: overBudget,
    missing_fields: missingFields(facts),
    hard_fail_reasons: hardFailReasons,
  };
}

function missingFields(facts) {
  const unknown = {
    price: facts.price_eur.value === null,
    location: facts.plz.value === null,
    condition: facts.condition.value === null,
    'posting date': facts.posted_days_ago.value === null,
    description: !facts.description,
    photos: facts.image_count === 0,
  };
  return Object.keys(unknown).filter((name) => unknown[name]);
}
