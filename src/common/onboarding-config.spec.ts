import { describe, expect, it } from '@jest/globals';
import { buildOnboardingConfig } from './onboarding-config';
import { AppController } from '../app.controller';
import { AppService } from '../app.service';

describe('public onboarding config', () => {
  it.each([
    [' autumnPark ', 'autumnPark'],
    ['neutral', 'neutral'],
    ['unknown', 'japaneseGarden'],
    ['', 'japaneseGarden'],
  ])('resolves starter theme %s', (value, expected) => {
    expect(
      buildOnboardingConfig({ ONBOARDING_STARTER_THEME: value }).starterTheme,
    ).toBe(expected);
  });
  it.each(['pastel-refined', 'quick-start'])(
    'serves %s under the compatible schema',
    (variant) => {
      expect(
        buildOnboardingConfig({ ONBOARDING_WELCOME_VARIANT: variant }),
      ).toEqual({
        schemaVersion: 1,
        variant,
        campaign: 'welcome-v1',
        showFirstEntry: true,
        starterTheme: 'japaneseGarden',
      });
      expect(
        buildOnboardingConfig({
          ONBOARDING_WELCOME_VARIANT: variant,
          ONBOARDING_SHOW_FIRST_ENTRY: 'false',
        }),
      ).toMatchObject({ variant, showFirstEntry: false });
    },
  );
  it('uses pastel for absent or unsupported server values', () => {
    expect(buildOnboardingConfig({})).toEqual({
      schemaVersion: 1,
      variant: 'pastel-refined',
      campaign: 'welcome-v1',
      showFirstEntry: true,
      starterTheme: 'japaneseGarden',
    });
    expect(
      buildOnboardingConfig({
        ONBOARDING_WELCOME_VARIANT: 'central-diary',
        ONBOARDING_WELCOME_CAMPAIGN: '<html>',
      }),
    ).toEqual(buildOnboardingConfig({}));
  });
  it.each(['journal-collage', 'direct-entry'])(
    'does not serve the retired %s flow',
    (variant) => {
      expect(
        buildOnboardingConfig({ ONBOARDING_WELCOME_VARIANT: variant }),
      ).toEqual(buildOnboardingConfig({}));
    },
  );
  it('allows the retained book and bounded campaign label', () => {
    expect(
      buildOnboardingConfig({
        ONBOARDING_WELCOME_VARIANT: 'pastel-refined',
        ONBOARDING_WELCOME_CAMPAIGN: 'book-20261008',
      }),
    ).toEqual({
      schemaVersion: 1,
      variant: 'pastel-refined',
      campaign: 'book-20261008',
      showFirstEntry: true,
      starterTheme: 'japaneseGarden',
    });
  });
  it('serves current environment without changing the old tooltip contract', () => {
    const controller = new AppController(new AppService());
    expect(controller.onboardingConfig()).toEqual(buildOnboardingConfig());
    expect(controller.isShowWelcomeTooltip()).toBe(false);
  });
});
