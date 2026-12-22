import fs from 'node:fs';
import path from 'node:path';
import {
  launchBrowser,
  detectBlockOrLogin,
  loadLoggedKeys,
  appendLogRow,
  normalizeProfileUrl,
  classifyLink,
  sleep,
  randBetween,
  todayIso,
  parseArgs,
} from './lib.mjs';

const args = parseArgs(process.argv);
const singleUrl = args.url || '';
const platform = (args.platform || (singleUrl.includes('facebook.com') ? 'facebook' : 'instagram')).toLowerCase();
const niche = args.niche || 'Landscaping';
const region = args.region || 'California';
const cities = (args.cities || '').split(',').map((s) => s.trim()).filter(Boolean);
const target = Number(args.target || 10);
const maxInspect = Number(args.max || 30);
const outPath = args.out || path.join('.tmp', `scan-${platform}.json`);

const IG_IGNORE = new Set([
  'explore', 'direct', 'reels', 'stories', 'accounts', 'p', 'reel', 'tv', 'tags',
  'about', 'developer', 'legal', 'privacy', 'terms', 'directory', 'lite', 'nametag', 'popular',
]);

async function discoverInstagramCandidates(page, queryList, loggedKeys) {
  const candidates = [];
  const seen = new Set();

  await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(2500);

  const block = await detectBlockOrLogin(page, 'instagram');
  if (block) return { block, candidates };

  // Dismiss "Not Now" / "Agora não" modals if present
  const notNow = page.locator('button, div[role="button"]').filter({ hasText: /^(Not Now|Agora não)$/i }).first();
  if (await notNow.count()) {
    await notNow.click().catch(() => {});
    await sleep(800);
  }

  // Open Search drawer once
  const searchBtn = page.locator('a[href="#"] svg[aria-label="Search"], a[href="#"] svg[aria-label="Pesquisa"], svg[aria-label="Search"], svg[aria-label="Pesquisa"]').first();
  if (await searchBtn.count()) {
    await searchBtn.click({ force: true, timeout: 5000 }).catch(() => {});
    await sleep(1200);
  }

  for (const q of queryList) {
    const input = page.locator('input[aria-label="Search input"], input[aria-label="Entrada da pesquisa"], input[placeholder="Search"], input[placeholder="Pesquisar"]').first();
    if (!(await input.count())) {
      if (await searchBtn.count()) {
        await searchBtn.click({ force: true, timeout: 5000 }).catch(() => {});
        await sleep(1200);
      }
    }
    if (!(await input.count())) break;

    await input.click({ force: true });
    await sleep(250);
    await input.fill('');
    await sleep(250);
    await input.type(q, { delay: 25 });
    await sleep(2400);

    const found = await page.evaluate((ignoreArr) => {
      const ignore = new Set(ignoreArr);
      // Exclude sidebar navigation links (like user's own profile) by scanning inside the search panel or skipping nav links
      const navLinks = new Set(Array.from(document.querySelectorAll('nav a[href^="/"]')).map((a) => a.getAttribute('href')));
      const inputEl = document.querySelector('input[aria-label="Search input"], input[aria-label="Entrada da pesquisa"], input[placeholder="Search"], input[placeholder="Pesquisar"]');
      let root = document;
      if (inputEl) {
        let p = inputEl.parentElement;
        for (let depth = 0; depth < 8 && p; depth++) {
          if (p.querySelectorAll('a[href^="/"]').length >= 3) {
            root = p;
            break;
          }
          p = p.parentElement;
        }
      }
      const links = Array.from(root.querySelectorAll('a[href^="/"]'));
      const results = [];
      for (const a of links) {
        const href = a.getAttribute('href') || '';
        if (navLinks.has(href)) continue;
        const m = href.match(/^\/([a-zA-Z0-9._]{2,30})\/$/);
        if (!m) continue;
        const handle = m[1].toLowerCase();
        if (ignore.has(handle)) continue;
        const text = (a.innerText || '').trim();
        if (!text) continue;
        results.push({ handle, snippet: text.replace(/\s+/g, ' ').slice(0, 140) });
      }
      return results;
    }, Array.from(IG_IGNORE));

    for (const item of found) {
      const url = `https://www.instagram.com/${item.handle}/`;
      if (seen.has(item.handle)) continue;
      if (loggedKeys.has(`instagram:${item.handle}`) || loggedKeys.has(url)) continue;
      seen.add(item.handle);
      candidates.push({ handle: item.handle, profileUrl: url, query: q, snippet: item.snippet });
    }

    if (candidates.length >= maxInspect * 2) break;
    await sleep(randBetween(700, 1300));
  }

  return { block: null, candidates };
}

async function discoverFacebookCandidates(page, queryList, loggedKeys) {
  const candidates = [];
  const seen = new Set();

  for (const q of queryList) {
    const url = `https://www.facebook.com/search/pages/?q=${encodeURIComponent(q)}`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(2800);

    const block = await detectBlockOrLogin(page, 'facebook');
    if (block) return { block, candidates };

    // One gentle scroll to load more pages
    await page.mouse.wheel(0, 1200);
    await sleep(1500);

    const found = await page.evaluate(() => {
      const main = document.querySelector('div[role="main"]') || document;
      const anchors = Array.from(main.querySelectorAll('a[role="presentation"], a[href*="facebook.com/"]'));
      const results = [];
      const badPrefixes = ['search', 'groups', 'events', 'marketplace', 'watch', 'gaming', 'friends', 'bookmarks', 'notifications', 'messages', 'settings', 'help', 'policies', 'pages', 'hashtag', 'reel', 'stories', 'login', 'recover', 'engaged_followers', 'photo', 'videos', 'ads', 'business'];
      for (const a of anchors) {
        const href = a.href || '';
        if (!href.includes('facebook.com/')) continue;
        try {
          const u = new URL(href);
          const parts = u.pathname.split('/').filter(Boolean);
          if (parts.length === 0) continue;
          if (badPrefixes.includes(parts[0].toLowerCase())) continue;
          let clean = '';
          let handle = '';
          if (parts[0] === 'profile.php' && u.searchParams.get('id')) {
            handle = u.searchParams.get('id');
            clean = `https://www.facebook.com/profile.php?id=${handle}`;
          } else if (parts.length === 1) {
            handle = parts[0];
            clean = `https://www.facebook.com/${handle}/`;
          } else {
            continue;
          }
          const name = (a.innerText || '').trim();
          if (!name || name.length < 3 || name.length > 90) continue;
          if (/^(follow|seguir|like|curtir|message|enviar mensagem|see all|ver tudo)$/i.test(name)) continue;
          results.push({ handle, profileUrl: clean, snippet: name });
        } catch {
          // skip
        }
      }
      return results;
    });

    for (const item of found) {
      const norm = normalizeProfileUrl(item.profileUrl);
      if (seen.has(norm.toLowerCase())) continue;
      if (loggedKeys.has(`facebook:${item.handle.toLowerCase()}`) || loggedKeys.has(norm.toLowerCase())) continue;
      seen.add(norm.toLowerCase());
      candidates.push({ handle: item.handle, profileUrl: norm, query: q, snippet: item.snippet });
    }

    if (candidates.length >= maxInspect * 2) break;
    await sleep(randBetween(900, 1500));
  }

  return { block: null, candidates };
}

async function inspectInstagramBio(page, profileUrl, handle) {
  await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
  await sleep(randBetween(1400, 2100));

  const block = await detectBlockOrLogin(page, 'instagram');
  if (block) return { block };

  // Expand truncated bio ("more" / "mais") if present
  const moreBtn = page.locator('header span, header div[role="button"], header button').filter({ hasText: /^(more|mais)$/i }).first();
  if (await moreBtn.count()) {
    await moreBtn.click({ timeout: 2000 }).catch(() => {});
    await sleep(300);
  }

  const data = await page.evaluate(() => {
    const header = document.querySelector('header');
    if (!header) {
      const bodyText = (document.body?.innerText || '').slice(0, 500);
      return { missing: true, bodyText };
    }
    const headerText = header.innerText || '';
    const isPrivate = /this account is private|esta conta é privada/i.test(document.body?.innerText || '');

    // Extract external links inside header
    const links = Array.from(header.querySelectorAll('a[href]'))
      .map((a) => ({ href: a.href, text: (a.innerText || '').trim() }))
      .filter((l) =>
        l.href.includes('l.instagram.com') ||
        (!l.href.includes('instagram.com') && l.href.startsWith('http'))
      );

    const bioLines = headerText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    // Filter out obvious UI chrome and "Followed by ..." lines
    const uiSkip = new Set(['Follow', 'Seguir', 'Following', 'Seguindo', 'Message', 'Enviar mensagem', 'Email', 'Contact', 'Call', 'Ligar', 'Options', 'Opções', 'Similar accounts', 'Verified', 'Verificado', 'Threads', 'more', 'mais', 'Highlights', 'Destaques']);
    const cleaned = bioLines.filter((l) =>
      !uiSkip.has(l) &&
      !/^\d[\d,.KMkm]*\s+(posts?|publicações|followers|seguidores|following|seguindo)$/i.test(l) &&
      !/^(seguido\(a\) por|followed by)\b/i.test(l)
    );

    const hasMessageBtn = Boolean(
      Array.from(header.querySelectorAll('div[role="button"], button')).find((el) =>
        /^(message|enviar mensagem)$/i.test((el.innerText || '').trim())
      )
    );

    return {
      missing: false,
      isPrivate,
      hasMessageBtn,
      rawHeader: headerText.slice(0, 1200),
      cleanedLines: cleaned,
      externalLinks: links,
    };
  });

  if (data.missing) {
    return { status: 'skipped_insufficient_info', reason: 'profile_not_found' };
  }

  const rawBio = data.cleanedLines.slice(1).join(' | ');
  const firstLink = data.externalLinks[0]?.href || '';
  const linkInfo = classifyLink(firstLink, rawBio);

  return {
    block: null,
    handle,
    displayName: data.cleanedLines[0] || handle,
    profileUrl,
    bio: rawBio,
    rawHeader: data.rawHeader,
    isPrivate: data.isPrivate,
    hasMessageBtn: data.hasMessageBtn,
    externalLinks: data.externalLinks,
    websiteStatus: linkInfo.status,
    websiteFound: linkInfo.url,
  };
}

async function inspectFacebookBio(page, profileUrl, handle, fallbackName = '') {
  await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
  await sleep(randBetween(2200, 3000));

  const block = await detectBlockOrLogin(page, 'facebook');
  if (block) return { block };

  const data = await page.evaluate((fbName) => {
    const h1s = Array.from(document.querySelectorAll('h1'))
      .map((el) => (el.innerText || '').trim())
      .filter((t) => t && !/^(notifications|notificações|manage page|gerenciar página|facebook)$/i.test(t));
    const titleName = (document.title || '')
      .replace(/^\(\d+\)\s*/, '')
      .replace(/\s*\|\s*Facebook.*$/i, '')
      .trim();
    const displayName = h1s[0] || (titleName && !/^facebook$/i.test(titleName) ? titleName : '') || fbName || '';
    const rawBody = (document.body?.innerText || '').slice(0, 4500);

    const unavailable = /this content isn't available|este conteúdo não está disponível|page isn't available|página não está disponível/i.test(rawBody);
    const isOwnManagedPage = /switch into .* page to start managing|switch into .* page to take more actions/i.test(rawBody);

    // Collect external links visible on the page (ignore facebook internal & bing maps pins)
    const links = Array.from(document.querySelectorAll('a[href]'))
      .map((a) => ({ href: a.href, text: (a.innerText || '').trim() }))
      .filter((l) =>
        (l.href.includes('l.facebook.com') || l.href.includes('lm.facebook.com') || (!l.href.includes('facebook.com') && l.href.startsWith('http'))) &&
        !l.href.includes('bing.com') &&
        !l.href.includes('meta.com')
      )
      .slice(0, 8);

    const hasMessageBtn = Boolean(
      Array.from(document.querySelectorAll('div[role="button"], a[role="button"], button')).find((el) =>
        /^(message|enviar mensagem)$/i.test((el.innerText || '').trim())
      )
    );

    let cleaned = rawBody.replace(/^Number of unread notifications\s*\d*\s*/i, '').trim();
    if (displayName) {
      const nameIdx = cleaned.toLowerCase().indexOf(displayName.toLowerCase());
      if (nameIdx > 0 && nameIdx < 600) {
        cleaned = cleaned.slice(nameIdx);
      }
    }
    const postsIdx = cleaned.search(/\b(Posts|Publicações)\b/);
    const topSection = postsIdx > 60 ? cleaned.slice(0, Math.min(postsIdx, 1200)) : cleaned.slice(0, 1000);

    return {
      missing: unavailable || isOwnManagedPage || rawBody.trim().length < 80,
      displayName,
      hasMessageBtn,
      introSnippet: topSection,
      externalLinks: links,
    };
  }, fallbackName);

  if (data.missing) {
    return { status: 'skipped_insufficient_info', reason: 'page_not_found_or_own_page' };
  }

  // Classify ALL external links — if ANY is a real website, mark has_website
  let linkInfo = { status: 'none_found', url: '' };
  for (const l of data.externalLinks) {
    const c = classifyLink(l.href, '');
    if (c.status === 'has_website') {
      linkInfo = c;
      break;
    }
    if (c.status === 'link_aggregator_or_whatsapp' && linkInfo.status === 'none_found') {
      linkInfo = c;
    }
  }
  if (linkInfo.status === 'none_found') {
    linkInfo = classifyLink('', data.introSnippet);
  }

  return {
    block: null,
    handle,
    displayName: data.displayName,
    profileUrl,
    bio: data.introSnippet.replace(/\s+/g, ' ').trim(),
    hasMessageBtn: data.hasMessageBtn,
    externalLinks: data.externalLinks,
    websiteStatus: linkInfo.status,
    websiteFound: linkInfo.url,
  };
}

const context = await launchBrowser();
try {
  const page = context.pages()[0] || (await context.newPage());
  const loggedKeys = loadLoggedKeys();

  let candidates = [];
  let blockedReason = null;

  if (singleUrl) {
    const norm = normalizeProfileUrl(singleUrl);
    const u = new URL(norm);
    const handle = u.pathname.split('/').filter(Boolean)[0] || u.searchParams.get('id') || 'unknown';
    candidates = [{ handle, profileUrl: norm, query: 'single_url' }];
  } else {
    const queryList = (cities.length ? cities : [region]).map((c) => `${c} ${niche}`);
    const disc = platform === 'facebook'
      ? await discoverFacebookCandidates(page, queryList, loggedKeys)
      : await discoverInstagramCandidates(page, queryList, loggedKeys);
    blockedReason = disc.block;
    candidates = disc.candidates;
  }

  const qualified = [];
  const skipped = [];
  let inspected = 0;

  if (!blockedReason) {
    for (const c of candidates) {
      if (qualified.length >= target || inspected >= maxInspect) break;
      inspected++;

      const info = platform === 'facebook'
        ? await inspectFacebookBio(page, c.profileUrl, c.handle, c.snippet || '')
        : await inspectInstagramBio(page, c.profileUrl, c.handle);

      if (info.block) {
        blockedReason = info.block;
        break;
      }

      if (info.status === 'skipped_insufficient_info') {
        skipped.push({ ...c, status: 'skipped_insufficient_info', websiteFound: '' });
        appendLogRow({
          date: todayIso(), niche, region, platform, handle_or_page: c.handle,
          profile_url: c.profileUrl, location: '', status: 'skipped_insufficient_info',
          website_found: '', hook_used: '', message_sent: '',
        });
        continue;
      }

      if (info.websiteStatus === 'has_website') {
        skipped.push({ ...c, displayName: info.displayName, status: 'skipped_has_website', websiteFound: info.websiteFound });
        appendLogRow({
          date: todayIso(), niche, region, platform, handle_or_page: c.handle,
          profile_url: c.profileUrl, location: '', status: 'skipped_has_website',
          website_found: info.websiteFound, hook_used: '', message_sent: '',
        });
        continue;
      }

      if (info.isPrivate || !info.hasMessageBtn) {
        skipped.push({ ...c, displayName: info.displayName, status: 'skipped_dm_restricted', websiteFound: info.websiteFound || '' });
        appendLogRow({
          date: todayIso(), niche, region, platform, handle_or_page: c.handle,
          profile_url: c.profileUrl, location: '', status: 'skipped_dm_restricted',
          website_found: info.websiteFound || '', hook_used: '', message_sent: '',
        });
        continue;
      }

      if (!info.bio || info.bio.trim().length < 25) {
        skipped.push({ ...c, displayName: info.displayName, status: 'skipped_insufficient_info', websiteFound: info.websiteFound || '' });
        appendLogRow({
          date: todayIso(), niche, region, platform, handle_or_page: c.handle,
          profile_url: c.profileUrl, location: '', status: 'skipped_insufficient_info',
          website_found: info.websiteFound || '', hook_used: '', message_sent: '',
        });
        continue;
      }

      qualified.push({
        platform,
        handle: info.handle,
        displayName: info.displayName,
        profileUrl: info.profileUrl,
        bio: info.bio,
        websiteStatus: info.websiteStatus,
        websiteFound: info.websiteFound || '',
        hasMessageBtn: info.hasMessageBtn,
        query: c.query,
      });
    }
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const output = {
    platform,
    niche,
    region,
    cities,
    blockedReason,
    discoveredCount: candidates.length,
    inspected,
    qualifiedCount: qualified.length,
    skippedCount: skipped.length,
    qualified,
    skipped,
  };
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2), 'utf8');
  console.log(JSON.stringify(output, null, 2));

  if (blockedReason) process.exitCode = 2;
} finally {
  await context.close();
}
