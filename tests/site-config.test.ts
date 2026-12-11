import { describe, expect, it } from 'vitest';
import { getSiteConfig } from '../src/siteConfig.js';

describe('getSiteConfig (public page settings)', () => {
  it('hides the WhatsApp button when no number is set', () => {
    expect(getSiteConfig({})).toEqual({ whatsapp: null });
  });

  it('normalises a formatted number to digits and uses a default greeting', () => {
    const cfg = getSiteConfig({ WHATSAPP_CONTACT_NUMBER: '+91 (98765) 43210' });
    expect(cfg.whatsapp?.number).toBe('919876543210');
    expect(cfg.whatsapp?.message.length).toBeGreaterThan(0);
  });

  it('uses a custom greeting, trimmed and capped at 500 characters', () => {
    const cfg = getSiteConfig({
      WHATSAPP_CONTACT_NUMBER: '919876543210',
      WHATSAPP_CONTACT_MESSAGE: '  Hi DeepshiTech  ',
    });
    expect(cfg.whatsapp?.message).toBe('Hi DeepshiTech');
    const long = getSiteConfig({
      WHATSAPP_CONTACT_NUMBER: '919876543210',
      WHATSAPP_CONTACT_MESSAGE: 'x'.repeat(900),
    });
    expect(long.whatsapp?.message.length).toBe(500);
  });

  it.each(['12345', 'abc12345678', '0919876543210', '+91 98765 4321O', '1'.repeat(16)])(
    'rejects invalid number %s',
    (n) => {
      expect(getSiteConfig({ WHATSAPP_CONTACT_NUMBER: n }).whatsapp).toBeNull();
    },
  );
});
