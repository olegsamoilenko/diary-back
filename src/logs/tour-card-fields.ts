export type TourCardFields = {
  step: string | null;
  cardNumber: string | null;
  cardTotal: number | null;
};

// Keep admin summaries metadata-only, including for older or malformed payloads.
export const tourCardFieldsSql = `
  CASE WHEN starts_with(l.name, 'app_tour_') AND l.data->>'step' ~ '^[a-z0-9_]{1,64}$'
    THEN l.data->>'step' END AS step,
  CASE WHEN starts_with(l.name, 'app_tour_') AND l.data->>'cardNumber' ~ '^[0-9]{1,4}([.][0-9]{1,4}){0,3}$'
    THEN l.data->>'cardNumber' END AS "cardNumber",
  CASE WHEN starts_with(l.name, 'app_tour_') AND l.data->>'cardTotal' ~ '^[1-9][0-9]{0,3}$'
    THEN (l.data->>'cardTotal')::int END AS "cardTotal"`;
