import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { createCrmAuthClient } from '../public/auth-client.js';

/**
 * Minimal strict DOM harness that tracks every created element, text node,
 * attribute, and innerHTML assignment so we can execute the actual rendering
 * script from public/crm.html against malicious stored payloads.
 */
class FakeNode {
  tagName: string;
  children: (FakeNode | FakeText)[] = [];
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  className = '';
  value = '';
  disabled = false;
  open = false;
  title = '';
  listeners: Record<string, ((...args: unknown[]) => void)[]> = {};
  private _text = '';

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this.children.map((c) => c.textContent).join('');
  }

  set textContent(v: string) {
    this._text = String(v);
    this.children = [];
  }

  get innerHTML(): string {
    throw new Error('innerHTML read/write is forbidden in crm.html XSS regression harness');
  }

  set innerHTML(_v: string) {
    throw new Error('innerHTML write is forbidden — must use safe DOM construction / textContent');
  }

  setAttribute(k: string, v: string): void {
    this.attributes[k] = String(v);
  }

  getAttribute(k: string): string | null {
    return this.attributes[k] ?? null;
  }

  append(...nodes: (FakeNode | FakeText)[]): void {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes: (FakeNode | FakeText)[]): void {
    this._text = '';
    this.children = [...nodes];
  }

  addEventListener(type: string, fn: (...args: unknown[]) => void): void {
    (this.listeners[type] ??= []).push(fn);
  }

  classList = {
    add: () => undefined,
    remove: () => undefined,
    toggle: () => undefined,
  };

  showModal(): void {
    this.open = true;
  }

  close(): void {
    this.open = false;
  }

  focus(): void {
    // no-op
  }

  scrollBy(): void {
    // no-op
  }
}

class FakeText {
  textContent: string;
  constructor(text: string) {
    this.textContent = String(text);
  }
}

function collectTags(root: FakeNode): string[] {
  const tags: string[] = [];
  for (const child of root.children) {
    if (child instanceof FakeNode) {
      tags.push(child.tagName);
      tags.push(...collectTags(child));
    }
  }
  return tags;
}

function collectAttributes(root: FakeNode): Record<string, string>[] {
  const attrs: Record<string, string>[] = [{ ...root.attributes }];
  for (const child of root.children) {
    if (child instanceof FakeNode) {
      attrs.push(...collectAttributes(child));
    }
  }
  return attrs;
}

describe('F-01 Stored XSS remediation in public/crm.html', () => {
  const crmHtml = readFileSync(resolve(process.cwd(), 'public/crm.html'), 'utf8');

  it('removes all .innerHTML assignments and inline onclick template interpolations from public/crm.html', () => {
    expect(crmHtml).not.toMatch(/\.innerHTML\s*=/);
    expect(crmHtml).not.toMatch(/onclick="deleteStudent\(/);
    expect(crmHtml).not.toMatch(/onclick="moveEnquiry\(/);
  });

  it('renders malicious XSS payloads in students, courses, enquiries, and API errors as inert text without exposing JWTs', async () => {
    const xssPayload = '<img src=x onerror=alert(1)>';
    const scriptPayload = '<script>globalThis.__xssExecuted = true;</script>';
    const attrBreakout = '" onmouseover="globalThis.__xssExecuted=true';

    // Extract the module script body from public/crm.html and adapt the import line
    const scriptMatch = crmHtml.match(/<script type="module">([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    const rawScript = (scriptMatch?.[1] ?? '').replace(
      "import { createCrmAuthClient } from '/auth-client.js';",
      '',
    );

    const nodes = new Map<string, FakeNode>();
    for (const id of [
      'theme-toggle', 'auth-screen', 'login-form', 'institute-select-card', 'institute-list',
      'institute-select-error', 'login-error', 'auth-badge', 'logout-btn', 'user-avatar',
      'auth-role', 'auth-inst', 'login-email', 'login-password', 'login-submit',
      'institute-back-btn', 'nav', 'dots', 'track', 'pp', 'pn', 'live', 'stats', 'bars',
      'donut', 'legend', 'rows', 'q', 'st', 'info', 'prev', 'next', 'fn', 'fc', 'fco',
      'fs', 'dlg', 'car', 'kan', 'enqName', 'enqCourse', 'enqDlg', 'toast',
    ]) {
      nodes.set(id, new FakeNode('div'));
    }

    const fakeDocument = {
      documentElement: new FakeNode('html'),
      activeElement: new FakeNode('body'),
      getElementById: (id: string) => nodes.get(id) ?? new FakeNode('div'),
      querySelector: (sel: string) => {
        const clean = sel.startsWith('#') ? sel.slice(1) : sel;
        return nodes.get(clean) ?? new FakeNode('div');
      },
      querySelectorAll: () => [],
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (text: string) => new FakeText(text),
    };

    const secretJwt = 'header.payload.super-secret-jwt-signature-never-exposed';
    const mockFetch = async (url: string) => {
      if (url === '/api/auth/refresh') {
        return new Response(
          JSON.stringify({
            accessToken: secretJwt,
            user: {
              id: 'u-1',
              email: 'admin@inst.org',
              fullName: 'Admin User',
              instituteId: '11111111-1111-1111-1111-111111111111',
              role: 'ADMIN',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.startsWith('/api/students')) {
        return new Response(
          JSON.stringify({
            total: 1,
            rows: [
              {
                id: `11111111-1111-1111-1111-111111111111${attrBreakout}`,
                name: xssPayload,
                city: scriptPayload,
                course: attrBreakout,
                status: `${xssPayload} Active`,
                joined: '2026-12-01',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === '/api/courses') {
        return new Response(
          JSON.stringify({
            rows: [
              {
                id: 'c-1',
                icon: xssPayload,
                name: xssPayload,
                description: scriptPayload,
                fees: attrBreakout,
                seats_filled: 50,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === '/api/enquiries') {
        return new Response(
          JSON.stringify({
            rows: [
              {
                id: 'e-1',
                name: xssPayload,
                course: scriptPayload,
                stage: 0,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === '/api/dashboard') {
        return new Response(
          JSON.stringify({ error: `DB failure: ${xssPayload}` }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200 });
    };

    const win: Record<string, unknown> = {
      __xssExecuted: false,
      matchMedia: () => ({ matches: false }),
      localStorage: { getItem: () => null, setItem: () => undefined },
      document: fakeDocument,
      fetch: mockFetch,
      URLSearchParams,
      confirm: () => true,
      history: {},
      scrollTo: () => undefined,
      setTimeout: (fn: () => void) => {
        fn();
        return 1;
      },
      clearTimeout: () => undefined,
      addEventListener: () => undefined,
      createCrmAuthClient: (opts: Record<string, unknown>) =>
        createCrmAuthClient({ ...opts, fetchImpl: mockFetch }),
      dlg: nodes.get('dlg'),
      enqDlg: nodes.get('enqDlg'),
    };
    win.window = win;

    const context = vm.createContext(win);
    // Execute crm.html script inside isolated VM (no innerHTML allowed!)
    vm.runInContext(
      `${rawScript}\nwindow.__testHooks = { go, loadStudents, loadCourses, loadEnquiries, drawDash, openAdd, openEnquiryForm };`,
      context,
    );

    // Wait for initial refresh + admissions + courses
    await new Promise((r) => setTimeout(r, 30));

    const hooks = win.__testHooks as {
      loadStudents: () => Promise<void>;
      loadCourses: () => Promise<void>;
      loadEnquiries: () => Promise<void>;
      drawDash: () => Promise<void>;
      openAdd: () => void;
      openEnquiryForm: () => void;
    };

    await hooks.loadStudents();
    await hooks.loadCourses();
    await hooks.loadEnquiries();
    await hooks.drawDash();
    hooks.openAdd();
    hooks.openEnquiryForm();

    // 1. No injected <img> or <script> DOM elements exist anywhere
    for (const id of ['live', 'rows', 'car', 'kan', 'stats', 'fco', 'enqCourse']) {
      const container = nodes.get(id)!;
      const tags = collectTags(container);
      expect(tags).not.toContain('IMG');
      expect(tags).not.toContain('SCRIPT');

      // No inline event handler attributes (onerror/onclick/onmouseover)
      const allAttrs = collectAttributes(container);
      for (const attrMap of allAttrs) {
        for (const key of Object.keys(attrMap)) {
          expect(key.toLowerCase()).not.toMatch(/^on/);
        }
      }
    }

    // 2. Payloads are preserved literally as inert textContent
    expect(nodes.get('live')!.textContent).toContain(xssPayload);
    expect(nodes.get('rows')!.textContent).toContain(xssPayload);
    expect(nodes.get('rows')!.textContent).toContain(scriptPayload);
    expect(nodes.get('car')!.textContent).toContain(xssPayload);
    expect(nodes.get('car')!.textContent).toContain(scriptPayload);
    expect(nodes.get('kan')!.textContent).toContain(xssPayload);
    expect(nodes.get('kan')!.textContent).toContain(scriptPayload);
    expect(nodes.get('stats')!.textContent).toContain(`Error: DB failure: ${xssPayload}`);

    // 3. No XSS executed and access JWT is never leaked onto window or DOM
    expect(win.__xssExecuted).toBe(false);
    expect(JSON.stringify(Object.keys(win))).not.toContain(secretJwt);
    for (const node of nodes.values()) {
      expect(node.textContent).not.toContain(secretJwt);
    }
  });
});
