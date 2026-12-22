import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

export const WORKSPACE_ROOT = process.cwd();
export const PROFILE_DIR = path.join(WORKSPACE_ROOT, '.playwright-profile');
export const LOG_FILE = path.join(WORKSPACE_ROOT, 'outreach-log.csv');

export const CSV_HEADERS = [
  'date',
  'niche',
  'region',
  'platform',
  'handle_or_page',
  'profile_url',
  'location',
  'status',
  'website_found',
  'hook_used',
  'message_sent',
];

const NON_WEBSITE_DOMAINS = [
  'instagram.com',
  'facebook.com',
  'fb.com',
  'fb.me',
  'm.me',
  'wa.me',
  'whatsapp.com',
  'api.whatsapp.com',
  'linktr.ee',
  'linktree.com',
  'beacons.ai',
  'bio.link',
  'campsite.bio',
  'taplink.cc',
  'solo.to',
  'carrd.co',
  'milkshake.app',
  'lnk.bio',
  'allmylinks.com',
  'yelp.com',
  'thumbtack.com',
  'nextdoor.com',
  'angi.com',
  'homeadvisor.com',
  'tiktok.com',
  'youtube.com',
  'youtu.be',
  'twitter.com',
  'x.com',
  'linkedin.com',
  'pinterest.com',
  'threads.net',
  'threads.com',
  'google.com',
  'goo.gl',
  'maps.app.goo.gl',
  'g.page',
  'bing.com',
  'forms.gle',
  'docs.google.com',
  'calendly.com',
  'square.site',
  'linktr.ee',
];

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function randBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

export function todayIso() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function csvEscape(val) {
  const s = String(val ?? '').replace(/\r?\n/g, ' ').trim();
  if (/[",\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function ensureLogFile() {
  if (!fs.existsSync(LOG_FILE)) {
    fs.writeFileSync(LOG_FILE, CSV_HEADERS.join(',') + '\n', 'utf8');
  }
}

export function appendLogRow(row) {
  ensureLogFile();
  const line = CSV_HEADERS.map((k) => csvEscape(row[k] ?? '')).join(',') + '\n';
  fs.appendFileSync(LOG_FILE, line, 'utf8');
}

export function loadLoggedKeys() {
  ensureLogFile();
  const raw = fs.readFileSync(LOG_FILE, 'utf8');
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const keys = new Set();
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const platform = (cols[3] || '').toLowerCase().trim();
    const handle = (cols[4] || '').toLowerCase().replace(/^@/, '').trim();
    const url = normalizeProfileUrl(cols[5] || '');
    if (handle) keys.add(`${platform}:${handle}`);
    if (url) keys.add(url.toLowerCase());
  }
  return keys;
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

export function normalizeProfileUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`);
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    const parts = u.pathname.split('/').filter(Boolean);
    if (host.includes('instagram.com') && parts.length >= 1) {
      return `https://www.instagram.com/${parts[0].toLowerCase()}/`;
    }
    if (host.includes('facebook.com')) {
      if (parts[0] === 'profile.php' && u.searchParams.get('id')) {
        return `https://www.facebook.com/profile.php?id=${u.searchParams.get('id')}`;
      }
      if (parts.length >= 1) {
        return `https://www.facebook.com/${parts[0]}/`;
      }
    }
    return rawUrl.trim();
  } catch {
    return rawUrl.trim();
  }
}

export function unwrapExternalUrl(rawHref) {
  if (!rawHref) return '';
  try {
    const u = new URL(rawHref);
    if (u.hostname.includes('l.instagram.com') || u.hostname.includes('l.facebook.com') || u.hostname.includes('lm.facebook.com')) {
      const inner = u.searchParams.get('u');
      if (inner) return decodeURIComponent(inner);
    }
    return rawHref;
  } catch {
    return rawHref;
  }
}

export function classifyLink(rawHref, bioText = '') {
  const candidates = [];
  if (rawHref) candidates.push(unwrapExternalUrl(rawHref));

  // Also detect plain-text website domains in bio (e.g. mylandscaping.com)
  const textMatches = (bioText || '').match(/\b(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|us|co|biz|io|ca|landscape|services|pro|site|online)\b/gi) || [];
  for (const m of textMatches) {
    // Skip email addresses like info@domain.com
    const idx = bioText.indexOf(m);
    if (idx > 0 && bioText[idx - 1] === '@') continue;
    candidates.push(m.startsWith('http') ? m : `https://${m}`);
  }

  let aggregatorUrl = '';
  for (const c of candidates) {
    try {
      const u = new URL(c);
      const host = u.hostname.replace(/^www\./, '').toLowerCase();
      const isNonWebsite = NON_WEBSITE_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
      if (!isNonWebsite) {
        return { status: 'has_website', url: c };
      }
      if (!aggregatorUrl) aggregatorUrl = c;
    } catch {
      // ignore invalid
    }
  }

  if (aggregatorUrl) {
    return { status: 'link_aggregator_or_whatsapp', url: aggregatorUrl };
  }
  return { status: 'none_found', url: '' };
}

export async function launchBrowser({ headless = true } = {}) {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: 'chrome',
    headless,
    viewport: { width: 1280, height: 860 },
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
    args: ['--disable-blink-features=AutomationControlled'],
  });
  return context;
}

export async function detectBlockOrLogin(page, platform) {
  const url = page.url().toLowerCase();
  const text = await page.evaluate(() => (document.body?.innerText || '').slice(0, 3000)).catch(() => '');
  const lower = text.toLowerCase();

  if (platform === 'instagram') {
    if (url.includes('/accounts/login') || url.includes('/challenge') || url.includes('/checkpoint')) {
      return url.includes('/accounts/login') ? 'login_required' : 'captcha_or_challenge';
    }
    if (
      lower.includes('try again later') ||
      lower.includes('tente novamente mais tarde') ||
      lower.includes('we restrict certain activity') ||
      lower.includes('restringimos determinadas atividades') ||
      lower.includes('confirm you\'re human') ||
      lower.includes('confirme que você é humano') ||
      lower.includes('suspicious login') ||
      lower.includes('log in to instagram')
    ) {
      if (lower.includes('log in to instagram') && !lower.includes('home')) {
        return 'login_required';
      }
      if (lower.includes('human') || lower.includes('captcha')) return 'captcha_or_challenge';
      return 'rate_limit_or_block';
    }
  }

  if (platform === 'facebook') {
    if (url.includes('/login') || url.includes('/checkpoint') || url.includes('two_step_verification')) {
      return url.includes('/login') ? 'login_required' : 'captcha_or_challenge';
    }
    if (
      lower.includes('you\'re temporarily blocked') ||
      lower.includes('você está temporariamente bloqueado') ||
      lower.includes('security check') ||
      lower.includes('verificação de segurança') ||
      lower.includes('log into facebook') ||
      lower.includes('entrar no facebook')
    ) {
      if ((lower.includes('log into facebook') || lower.includes('entrar no facebook')) && !lower.includes('messenger')) {
        return 'login_required';
      }
      return 'captcha_or_challenge';
    }
  }

  return null;
}

export function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    }
  }
  return args;
}
