import { themeFamilies } from '../users/types/theme-selection';

/** Server-selected onboarding; older clients fall back for unknown variants. */
export function buildOnboardingConfig(env: NodeJS.ProcessEnv = process.env) {
  const variant = ['pastel-refined', 'quick-start'].includes(
    env.ONBOARDING_WELCOME_VARIANT ?? '',
  )
    ? env.ONBOARDING_WELCOME_VARIANT!
    : 'pastel-refined';
  const raw = env.ONBOARDING_WELCOME_CAMPAIGN?.trim();
  const campaign =
    raw && /^[a-zA-Z0-9_-]{1,64}$/.test(raw) ? raw : 'welcome-v1';
  const showFirstEntry =
    env.ONBOARDING_SHOW_FIRST_ENTRY?.trim().toLowerCase() !== 'false';
  const requested = env.ONBOARDING_STARTER_THEME?.trim();
  const starterTheme =
    themeFamilies.find((family) => family === requested) ?? 'japaneseGarden';
  return { schemaVersion: 1, variant, campaign, showFirstEntry, starterTheme };
}
