/**
 * Accessibility checks against the built site. Every route is scanned with
 * axe for WCAG 2.2 level A and AA, in both themes, at a desktop and a phone
 * size. Then the things a scanner cannot see: no page scrolls sideways at
 * any common width, and every control gives a finger at least 24 pixels.
 */

import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

import { ROUTES } from '../src/routes.ts';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const SIZES = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'phone', width: 390, height: 844 },
];

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    test.describe(`${theme} theme, ${size.name}`, () => {
      test.use({ colorScheme: theme, viewport: { width: size.width, height: size.height } });
      for (const route of ROUTES) {
        test(`${route.path} has no WCAG A or AA violation`, async ({ page }) => {
          await page.goto(route.path, { waitUntil: 'networkidle' });
          const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
          const found = result.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(' ')).join(', ')}`);
          expect(found).toEqual([]);
        });
      }
    });
  }
}

const WIDTHS = [320, 390, 768, 820, 1024, 1280, 1728];

for (const route of ROUTES) {
  test(`${route.path} never scrolls sideways and keeps its controls large enough`, async ({ page }) => {
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(route.path, { waitUntil: 'networkidle' });
      const measured = await page.evaluate(() => {
        const small: string[] = [];
        for (const control of document.querySelectorAll<HTMLElement>('a, button, input, select, [role="button"]')) {
          const box = control.getBoundingClientRect();
          if (box.width === 0 || box.height === 0) continue;
          // A link inside a sentence is exempt (WCAG 2.5.8, the inline exception).
          if (getComputedStyle(control).display === 'inline') continue;
          if (box.width < 24 || box.height < 24) small.push(`${control.tagName.toLowerCase()}.${control.className} ${Math.round(box.width)}x${Math.round(box.height)}`);
        }
        return { page: document.documentElement.scrollWidth, window: document.documentElement.clientWidth, small };
      });
      expect(measured.page, `${route.path} at ${width}px`).toBeLessThanOrEqual(measured.window);
      expect(measured.small, `${route.path} at ${width}px`).toEqual([]);
    }
  });
}
