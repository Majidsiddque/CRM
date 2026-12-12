import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * F-01 Stored XSS remediation.
 *
 * The CRM screens live in public/crm/ (ES modules) with a thin shell in public/crm.html.
 * The full proof, rendering every screen against the real API with hostile stored data
 * and checking that no element, inline handler or javascript: URL is created, is in
 * tests/crm-ui.test.ts. This file keeps the original F-01 static guarantees.
 */
describe('F-01 Stored XSS remediation in the CRM', () => {
  const crmHtml = readFileSync(resolve(process.cwd(), 'public/crm.html'), 'utf8');
  const moduleFiles = [
    ...readdirSync(resolve('public/crm')).filter((f) => f.endsWith('.js')).map((f) => join('public/crm', f)),
    ...readdirSync(resolve('public/crm/views')).map((f) => join('public/crm/views', f)),
  ];

  it('removes all .innerHTML assignments and inline onclick handlers from public/crm.html', () => {
    expect(crmHtml).not.toMatch(/\.innerHTML\s*=/);
    expect(crmHtml).not.toMatch(/onclick=/i);
  });

  it('has CRM screen modules to check', () => {
    expect(moduleFiles.length).toBeGreaterThanOrEqual(8);
  });

  it.each(moduleFiles)('%s builds the DOM without parsing HTML', (file) => {
    const src = readFileSync(resolve(file), 'utf8');
    expect(src).not.toMatch(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write/);
  });

  it('never exposes the access token to the page or logs it', () => {
    for (const file of ['public/crm.html', ...moduleFiles]) {
      const src = readFileSync(resolve(file), 'utf8');
      expect(src, file).not.toMatch(/console\.(log|info|debug)\s*\([^)]*(token|accessToken|refreshToken)/i);
      expect(src, file).not.toMatch(/window\.(accessToken|token)\s*=|localStorage\.setItem\([^)]*token/i);
    }
  });
});
