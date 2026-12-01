import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('blank CRM layout shell (design tokens only)', () => {
  const layoutPath = resolve(process.cwd(), 'public/layout.html');
  const tokensPath = resolve(process.cwd(), 'public/tokens.css');
  const crmPath = resolve(process.cwd(), 'public/crm.html');

  const layoutHtml = readFileSync(layoutPath, 'utf8');
  const tokensCss = readFileSync(tokensPath, 'utf8');
  const crmHtml = readFileSync(crmPath, 'utf8');

  it('links shared /tokens.css and defines empty top bar, sidebar, and main content landmarks', () => {
    expect(layoutHtml).toContain('<link rel="stylesheet" href="/tokens.css">');
    expect(layoutHtml).toMatch(/<header[^>]*class="app-topbar"[^>]*><\/header>/);
    expect(layoutHtml).toMatch(/<aside[^>]*class="app-sidebar"[^>]*><\/aside>/);
    expect(layoutHtml).toMatch(/<main[^>]*class="app-main"[^>]*><\/main>/);
  });

  it('uses design tokens only in layout.html with zero hardcoded color values', () => {
    const styleMatch = layoutHtml.match(/<style>([\s\S]*?)<\/style>/);
    expect(styleMatch).not.toBeNull();
    const styleBody = styleMatch?.[1] ?? '';

    expect(styleBody).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(styleBody).not.toMatch(/\brgba?\s*\(/i);
    expect(styleBody).not.toMatch(/\bhsla?\s*\(/i);
    expect(styleBody).toContain('var(--bg)');
    expect(styleBody).toContain('var(--surf)');
    expect(styleBody).toContain('var(--line)');
    expect(styleBody).toContain('var(--topbar-h)');
    expect(styleBody).toContain('var(--sidebar-w)');
  });

  it('reuses the canonical CRM color tokens in public/tokens.css and preserves public/crm.html', () => {
    for (const token of ['--bg:', '--surf:', '--ink:', '--mute:', '--line:', '--pri:', '--acc:']) {
      expect(tokensCss).toContain(token);
      expect(crmHtml).toContain(token);
    }
    expect(crmHtml).toContain('id="auth-screen"');
    expect(crmHtml).toContain('id="track"');
  });
});
